import { verifyGithubOidc } from './oidc.js';
import { buildPrompt, callModel } from './coder_model.js';
import { buildRepoCatalog } from './catalog_step.js';
import { runToolStep } from './tool_step.js';
import { createGithubTreeFs } from './repo_tree_fs.js';

const LOOP_POLICY = Object.freeze({
  maxCalls: 4,
  maxListCalls: 3,
  maxReadCalls: 4,
  maxResultBytes: 6000,
  maxTotalBytes: 20000,
  maxPathLength: 200,
  maxTurns: 4,
  perCallTimeoutMs: 8000,
  totalTimeoutMs: 30000
});
const LOOP_RESERVE = 6;
const LOOP_DEFAULT_PATHS = Object.freeze(['docs/', 'tests/', 'scripts/']);
function resolveLoopPaths(env) {
  if (env && typeof env.TOOL_LOOP_PATHS === 'string') {
    const parts = env.TOOL_LOOP_PATHS.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length >= 1 && parts.length <= 8) {
      const valid = parts.every(p => /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\/$/.test(p) && !p.startsWith('.'));
      if (valid) {
        return [...parts];
      }
    }
  }
  if (env && env.TOOL_LOOP_PATHS !== undefined && env.TOOL_LOOP_PATHS !== null && env.TOOL_LOOP_PATHS !== '') {
    return null;
  }
  return [...LOOP_DEFAULT_PATHS];
}

const SUBREQUEST_LIMIT = 50;
const CATALOG_MAX_READS = 16;
const CATALOG_RESERVE = 22;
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

export function resetJwksCache() {
  jwksCache.clear();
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

export function resolveModelConfig(env) {
  if (!env || typeof env !== 'object') {
    return { ok: true, config: { apiKey: undefined, model: undefined } };
  }

  const provider = env.MODEL_PROVIDER;
  if (provider === undefined || provider === '' || provider === 'gemini') {
    return {
      ok: true,
      config: {
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
      },
    };
  }

  if (provider === 'openai-compatible') {
    const { MODEL_BASE_URL, MODEL_API_KEY, MODEL_NAME, MODEL_ALLOWED_HOST } = env;
    if (
      !isNonEmptyString(MODEL_BASE_URL) ||
      !isNonEmptyString(MODEL_API_KEY) ||
      !isNonEmptyString(MODEL_NAME) ||
      !isNonEmptyString(MODEL_ALLOWED_HOST)
    ) {
      return { ok: false };
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(MODEL_BASE_URL);
    } catch {
      return { ok: false };
    }

    if (parsedUrl.protocol !== 'https:') {
      return { ok: false };
    }

    if (
      isNonEmptyString(parsedUrl.username) ||
      isNonEmptyString(parsedUrl.password) ||
      isNonEmptyString(parsedUrl.search) ||
      isNonEmptyString(parsedUrl.hash)
    ) {
      return { ok: false };
    }

    if (parsedUrl.port !== '') {
      return { ok: false };
    }

    const hostname = parsedUrl.hostname;
    const allowedHost = MODEL_ALLOWED_HOST;

    if (hostname.endsWith('.') || allowedHost.endsWith('.')) {
      return { ok: false };
    }

    if (hostname.toLowerCase() !== allowedHost.toLowerCase()) {
      return { ok: false };
    }

    if (/^[0-9.]+$/.test(hostname) || hostname.includes(':') || hostname.startsWith('[')) {
      return { ok: false };
    }

    const lowerHost = hostname.toLowerCase();
    if (
      lowerHost === 'localhost' ||
      lowerHost.endsWith('.local') ||
      lowerHost.endsWith('.internal') ||
      lowerHost.endsWith('.localhost') ||
      lowerHost.endsWith('.lan')
    ) {
      return { ok: false };
    }

    if (!hostname.includes('.')) {
      return { ok: false };
    }

    return {
      ok: true,
      config: {
        provider: 'openai-compatible',
        baseUrl: MODEL_BASE_URL,
        apiKey: MODEL_API_KEY,
        model: MODEL_NAME,
      },
    };
  }

  return { ok: false };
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
  if (segments.some((seg) => seg.length === 0 || seg === '..')) {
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
  const rawFetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args);
  let externalFetches = 0;
  const doFetch = (...args) => {
    externalFetches += 1;
    return rawFetch(...args);
  };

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

    let catalogText = '';
    let catalogOutcome = 'disabled';
    if (env && env.CATALOG_MODE === 'on') {
      try {
        const maxReads = Math.max(0, Math.min(CATALOG_MAX_READS, SUBREQUEST_LIMIT - externalFetches - 1 - CATALOG_RESERVE));
        const cat = await buildRepoCatalog({
          owner: env.GH_OWNER,
          repo: env.GH_REPO,
          sha: ref,
          token: env.GH_READ_TOKEN,
          fetchImpl: doFetch,
          maxReads
        });
        catalogOutcome = cat && typeof cat.outcome === 'string' ? cat.outcome : 'invalid';
        if ((catalogOutcome === 'loaded' || catalogOutcome === 'truncated') && typeof cat.text === 'string') {
          catalogText = cat.text;
        }
      } catch {
        catalogOutcome = 'invalid';
        catalogText = '';
      }
    }
    return { ok: true, files, catalogText, catalogOutcome };
  };

  const wrappedCallModel = async (prompt) => {
    const resolved = resolveModelConfig(env);
    if (!resolved.ok) {
      return { ok: false, error: 'model_config_invalid' };
    }
    try {
      return await callModel({
        ...resolved.config,
        prompt,
        fetchImpl: doFetch,
      });
    } catch {
      return { ok: false, error: 'model_call_failed' };
    }
  };

  const callModelLoop = async (basePrompt, ref) => {
    if (!env || env.TOOL_LOOP_MODE !== 'on') {
      return { ok: false, error: 'loop_disabled', outcome: 'disabled' };
    }
    if (!hasValidRepoEnv(env) || typeof basePrompt !== 'string' || basePrompt === '' || typeof ref !== 'string' || !/^\b[0-9a-f]{40}\b$/.test(ref)) {
      return { ok: false, error: 'bad_input', outcome: 'invalid' };
    }
    const resolved = resolveModelConfig(env);
    if (!resolved.ok) {
      return { ok: false, error: 'model_config_invalid', outcome: 'invalid' };
    }
    const needed = 1 + LOOP_POLICY.maxReadCalls + LOOP_POLICY.maxTurns;
    const loopPaths = resolveLoopPaths(env);
    if (loopPaths === null) {
      return { ok: false, error: 'bad_loop_paths', outcome: 'invalid' };
    }
    const loopPolicy = Object.freeze({ ...LOOP_POLICY, allowedPrefixes: loopPaths });
    const loopStartedAt = clock();
    const loopController = new AbortController();
    let loopTimer;
    if (SUBREQUEST_LIMIT - externalFetches - needed < LOOP_RESERVE) {
      return { ok: false, error: 'budget', outcome: 'skipped_budget' };
    }
    loopTimer = setTimeout(() => loopController.abort(), LOOP_POLICY.totalTimeoutMs);
    let fsRes;
    try {
      fsRes = await createGithubTreeFs({
        owner: env.GH_OWNER,
        repo: env.GH_REPO,
        sha: ref,
        token: env.GH_READ_TOKEN,
        fetchImpl: doFetch,
        maxReads: LOOP_POLICY.maxReadCalls,
        signal: loopController.signal
      });
    } catch {
      clearTimeout(loopTimer);
      return { ok: false, error: 'tree_unavailable', outcome: 'unavailable' };
    }
    if (!fsRes.ok) {
      clearTimeout(loopTimer);
      return { ok: false, error: fsRes.error, outcome: 'unavailable' };
    }
    const callTurn = async (prompt) => {
      if (SUBREQUEST_LIMIT - externalFetches <= LOOP_RESERVE) {
        return { ok: false, error: 'budget' };
      }
      try {
        const remainingTotalMs = LOOP_POLICY.totalTimeoutMs - (clock() - loopStartedAt);
        if (remainingTotalMs <= 0) {
          return { ok: false, error: 'timeout' };
        }
        return await callModel({ ...resolved.config, prompt, mode: 'turn', fetchImpl: doFetch, timeoutMs: Math.max(1, Math.min(LOOP_POLICY.perCallTimeoutMs, remainingTotalMs)) });
      } catch {
        return { ok: false, error: 'model_call_failed' };
      };
    };
    let step;
    try {
      step = await runToolStep({
        fs: fsRes.fs,
        callTurn,
        policy: loopPolicy,
        basePrompt,
        task: 'repository tool loop'
      });
    } catch {
      clearTimeout(loopTimer);
      return { ok: false, error: 'loop_failed', outcome: 'invalid' };
    }
    clearTimeout(loopTimer);
    if (step.ok) {
      return {
        ok: true,
        edits: step.edits,
        outcome: 'done',
        loop: {
          calls: step.totals.calls,
          modelCalls: step.totals.modelCalls,
          fetchedBytes: step.totals.fetchedBytes,
          returnedBytes: step.totals.returnedBytes,
          reads: fsRes.stats().reads
        }
      };
    } else {
      return { ok: false, error: step.error, outcome: step.outcome, reason: typeof step.reason === 'string' ? step.reason : (typeof step.modelError === 'string' ? step.modelError : undefined) };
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
    callModelLoop,
    validateEdits: (edits, files) =>
      validateAndApplyEdits(edits, files, { allowedPrefixes: ALLOWED_EDIT_PREFIXES }),
    sha256Hex,
  };
}
