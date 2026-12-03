import { verifyGithubOidc } from './oidc.js';
import { buildPrompt, callModel } from './coder_model.js';
import { validateAndApplyEdits } from './edits.js';

const JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks';
const JWKS_CACHE_KEY = 'default';
const JWKS_FRESH_MS = 600_000;
const JWKS_MAX_STALE_MS = 3_600_000;
const JWKS_TIMEOUT_MS = 5_000;
const MAX_FILE_BYTES = 65_536;
const MAX_PATHS = 12;
const MAX_PATH_LEN = 200;
const ALLOWED_FIRST_SEGMENTS = new Set(['tests', 'scripts', 'docs']);
const ALLOWED_EDIT_PREFIXES = ['tests/', 'scripts/', 'docs/'];

const jwksCache = new Map();
const keyCooldowns = new Map();

export function resetJwksCache() {
  jwksCache.clear();
}

export function resetKeyCooldowns() {
  keyCooldowns.clear();
}

function isValidRsaJwk(key) {
  return (
    typeof key === 'object' &&
    key !== null &&
    typeof key.kid === 'string' &&
    key.kid.length > 0 &&
    key.kty === 'RSA' &&
    typeof key.n === 'string' &&
    key.n.length > 0 &&
    typeof key.e === 'string' &&
    key.e.length > 0
  );
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.length > 0;
}

function isValidRepoPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LEN) {
    return false;
  }
  if (p.startsWith('/') || p.includes('\\')) {
    return false;
  }
  for (let i = 0; i < p.length; i += 1) {
    const code = p.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  const segments = p.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith('.git'))) {
    return false;
  }
  return ALLOWED_FIRST_SEGMENTS.has(segments[0]);
}

function hasValidRepoEnv(env) {
  if (!env || typeof env !== 'object') {
    return false;
  }
  if (typeof env.CODER_WORKFLOW_SHA !== 'string' || !/^[0-9a-f]{40}$/.test(env.CODER_WORKFLOW_SHA)) {
    return false;
  }
  return (
    isNonEmptyString(env.GH_OWNER) &&
    isNonEmptyString(env.GH_REPO) &&
    isNonEmptyString(env.GH_READ_TOKEN)
  );
}

function encodeRepoPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

function makeStubMethod(stub, methodName) {
  return async (input) => {
    try {
      if (!stub || typeof stub[methodName] !== 'function') {
        return { ok: false, error: 'internal_error' };
      }
      return await stub[methodName](input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  };
}

export function makeCoderDeps({ env, stub, fetchImpl, nowMs }) {
  const clock = typeof nowMs === 'function' ? nowMs : () => Date.now();
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args);

  const getJwks = async () => {
    const now = clock();
    const cached = jwksCache.get(JWKS_CACHE_KEY);
    if (cached && now - cached.fetchedAt <= JWKS_FRESH_MS) {
      return { keys: cached.keys.map((k) => ({ ...k })) };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JWKS_TIMEOUT_MS);

    try {
      const response = await doFetch(JWKS_URL, { signal: controller.signal });
      if (!response || response.status !== 200) {
        throw new Error('bad_status');
      }
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.keys)) {
        throw new Error('invalid_jwks');
      }
      const validKeys = payload.keys.filter(isValidRsaJwk).map((k) => ({ ...k }));
      if (validKeys.length === 0) {
        throw new Error('empty_jwks');
      }

      jwksCache.set(JWKS_CACHE_KEY, { keys: validKeys, fetchedAt: now });
      return { keys: validKeys.map((k) => ({ ...k })) };
    } catch {
      if (cached && now - cached.fetchedAt <= JWKS_MAX_STALE_MS) {
        return { keys: cached.keys.map((k) => ({ ...k })) };
      }
      return { keys: [] };
    } finally {
      clearTimeout(timer);
    }
  };

  const verifyOidc = async (token, opts) => {
    try {
      return await verifyGithubOidc(token, opts);
    } catch {
      return { ok: false, error: 'oidc_verification_failed' };
    }
  };

  const readRepoFiles = async (paths, ref) => {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_PATHS) {
      return { ok: false, error: 'bad_path' };
    }
    for (const p of paths) {
      if (!isValidRepoPath(p)) {
        return { ok: false, error: 'bad_path' };
      }
    }
    if (!hasValidRepoEnv(env)) {
      return { ok: false, error: 'misconfigured' };
    }
    if (!/^[0-9a-f]{40}$/.test(String(ref))) {
      return { ok: false, error: 'bad_ref' };
    }

    const files = {};
    const encoder = new TextEncoder();

    for (const path of paths) {
      const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${encodeRepoPath(path)}?ref=${ref}`;
      try {
        const res = await doFetch(url, {
          headers: {
            Authorization: `Bearer ${env.GH_READ_TOKEN}`,
            Accept: 'application/vnd.github.raw+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'blind-sniper-coder',
          },
        });
        if (!res) {
          return { ok: false, error: 'repo_read_failed' };
        }
        if (res.status === 404) {
          continue;
        }
        if (res.status !== 200) {
          return { ok: false, error: 'repo_read_failed' };
        }
        const text = await res.text();
        if (encoder.encode(text).byteLength > MAX_FILE_BYTES) {
          return { ok: false, error: 'file_too_large' };
        }
        files[path] = text;
      } catch {
        return { ok: false, error: 'repo_read_failed' };
      }
    }

    return { ok: true, files };
  };

  const wrappedCallModel = async (prompt) => {
    try {
      const keys = [];
      if (isNonEmptyString(env?.GEMINI_API_KEY)) {
        keys.push(env.GEMINI_API_KEY);
      }
      if (isNonEmptyString(env?.GEMINI_API_KEY_2)) {
        keys.push(env.GEMINI_API_KEY_2);
      }

      if (keys.length === 0) {
        return await callModel({
          apiKey: undefined,
          model: env?.GEMINI_MODEL,
          prompt,
          fetchImpl: doFetch,
        });
      }

      const currentTime = clock();
      const indexedKeys = keys.map((key, idx) => ({
        key,
        idx,
        exhaustedUntil: keyCooldowns.get(idx) || 0,
      }));

      indexedKeys.sort((a, b) => {
        const aExhausted = a.exhaustedUntil > currentTime ? 1 : 0;
        const bExhausted = b.exhaustedUntil > currentTime ? 1 : 0;
        if (aExhausted !== bExhausted) {
          return aExhausted - bExhausted;
        }
        return a.idx - b.idx;
      });

      let lastQuotaResult = null;

      for (const item of indexedKeys) {
        const res = await callModel({
          apiKey: item.key,
          model: env?.GEMINI_MODEL,
          prompt,
          fetchImpl: doFetch,
        });

        if (res.ok) {
          return res;
        }

        if (res.error === 'model_quota') {
          lastQuotaResult = res;
          const rawSec = res.retryAfterSec;
          const finiteSec = typeof rawSec === 'number' && Number.isFinite(rawSec) && rawSec > 0 ? rawSec : 60;
          const delayMs = Math.min(finiteSec * 1000, 24 * 3600 * 1000);
          keyCooldowns.set(item.idx, clock() + delayMs);
          continue;
        }

        return res;
      }

      if (lastQuotaResult) {
        const now = clock();
        let minRemaining = Infinity;
        for (let i = 0; i < keys.length; i += 1) {
          const until = keyCooldowns.get(i) || 0;
          const rem = until - now;
          if (rem > 0 && rem < minRemaining) {
            minRemaining = rem;
          }
        }
        if (minRemaining !== Infinity && minRemaining > 0) {
          return {
            ...lastQuotaResult,
            retryAfterSec: Math.ceil(minRemaining / 1000),
          };
        }
        return lastQuotaResult;
      }

      return { ok: false, error: 'model_call_failed' };
    } catch {
      return { ok: false, error: 'model_call_failed' };
    }
  };

  const getTrustedMainSha = async () => {
    if (!hasValidRepoEnv(env)) return null;
    const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/git/ref/heads/main`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await doFetch(url, {
        headers: {
          Authorization: `Bearer ${env.GH_READ_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'blind-sniper-coder'
        },
        signal: controller.signal
      });
      if (!res || res.status !== 200) return null;
      const payload = await res.json();
      if (payload && payload.ref === 'refs/heads/main' && payload.object && typeof payload.object.sha === 'string' && /^[0-9a-f]{40}$/.test(payload.object.sha)) {
        return payload.object.sha;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const getClaimSha = async (task_id) => { try { if (!stub || typeof stub.coderGetClaim !== 'function') return null; const claim = await stub.coderGetClaim(task_id); const sha = claim && claim.workflow_sha; return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) ? sha : null; } catch { return null; } };

  const sha256Hex = async (text) => {
    const encoded = new TextEncoder().encode(String(text));
    const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
    const bytes = new Uint8Array(hashBuffer);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  };

  return {
    nowMs: () => clock(),
    getJwks,
    verifyOidc,
    coderClaim: makeStubMethod(stub, 'coderClaim'),
    coderBind: makeStubMethod(stub, 'coderBind'),
    coderResult: makeStubMethod(stub, 'coderResult'),
    coderReserveRepair: makeStubMethod(stub, 'coderReserveRepair'),
    coderBindRepair: makeStubMethod(stub, 'coderBindRepair'),
    coderReleaseRepair: makeStubMethod(stub, 'coderReleaseRepair'),
    getTaskSpec: makeStubMethod(stub, 'getTaskSpec'),
    readRepoFiles,
    getTrustedMainSha,
    getClaimSha,
    buildPrompt: (input) => buildPrompt(input),
    callModel: wrappedCallModel,
    validateEdits: (edits, files) =>
      validateAndApplyEdits(edits, files, { allowedPrefixes: ALLOWED_EDIT_PREFIXES }),
    sha256Hex,
  };
}
