const DEFAULT_POLICY = Object.freeze({
  maxCalls: 6,
  maxListCalls: 6,
  maxReadCalls: 6,
  maxResultBytes: 8000,
  maxTotalBytes: 30000,
  maxPathLength: 200,
  maxTurns: 4,
  perCallTimeoutMs: 10000,
  totalTimeoutMs: 40000
});

function validatePolicy(userPolicy) {
  if (!userPolicy || typeof userPolicy !== 'object' || Array.isArray(userPolicy)) {
    return { ok: false, reason: 'policy' };
  }
  const allowedKeys = new Set([...Object.keys(DEFAULT_POLICY), 'allowedPrefixes']);
  const p = { ...DEFAULT_POLICY };
  
  let hasMaxCalls = false;
  for (const k of Object.keys(userPolicy)) {
    if (!allowedKeys.has(k)) {
      return { ok: false, reason: 'policy' };
    }
    const val = userPolicy[k];
    if (k === 'allowedPrefixes') {
      if (!Array.isArray(val) || val.length < 1 || val.length > 20) {
        return { ok: false, reason: 'policy' };
      }
      const cleanedPrefixes = [];
      for (const prefix of val) {
        if (typeof prefix !== 'string' || prefix.length < 1 || prefix.length > 100) {
          return { ok: false, reason: 'policy' };
        }
        if (prefix.startsWith('/') || prefix.includes('\\') || prefix.includes('\0')) {
          return { ok: false, reason: 'policy' };
        }
        if (!prefix.endsWith('/') || prefix.startsWith('./') || prefix.includes('//')) {
          return { ok: false, reason: 'policy' };
        }
        if (prefix.includes('..')) {
          return { ok: false, reason: 'policy' };
        }
        for (let i = 0; i < prefix.length; i++) {
          const code = prefix.charCodeAt(i);
          if (code < 32 || code === 127) return { ok: false, reason: 'policy' };
        }
        cleanedPrefixes.push(prefix);
      }
      p.allowedPrefixes = cleanedPrefixes;
      continue;
    }

    if (typeof val !== 'number' || !Number.isInteger(val)) {
      return { ok: false, reason: 'policy' };
    }
    p[k] = val;
    if (k === 'maxCalls') {
      hasMaxCalls = true;
    }
  }

  if (p.maxCalls < 1 || p.maxCalls > 12) return { ok: false, reason: 'policy' };

  if (!hasMaxCalls) {
    p.maxListCalls = p.maxCalls;
    p.maxReadCalls = p.maxCalls;
  } else {
    if (!('maxListCalls' in userPolicy)) {
      p.maxListCalls = p.maxCalls;
    }
    if (!('maxReadCalls' in userPolicy)) {
      p.maxReadCalls = p.maxCalls;
    }
  }

  if (p.maxListCalls < 0 || p.maxListCalls > p.maxCalls) return { ok: false, reason: 'policy' };
  if (p.maxReadCalls < 0 || p.maxReadCalls > p.maxCalls) return { ok: false, reason: 'policy' };
  if (p.maxResultBytes < 1 || p.maxResultBytes > 20000) return { ok: false, reason: 'policy' };
  if (p.maxTotalBytes < 1 || p.maxTotalBytes > 60000) return { ok: false, reason: 'policy' };
  if (p.maxPathLength < 1 || p.maxPathLength > 200) return { ok: false, reason: 'policy' };
  if (p.maxTurns < 1 || p.maxTurns > 8) return { ok: false, reason: 'policy' };
  if (p.perCallTimeoutMs < 100 || p.perCallTimeoutMs > 30000) return { ok: false, reason: 'policy' };
  if (p.totalTimeoutMs < 100 || p.totalTimeoutMs > 90000) return { ok: false, reason: 'policy' };

  return { ok: true, policy: Object.freeze(p) };
}

function validatePath(rawPath, maxPathLength) {
  if (typeof rawPath !== 'string') return false;
  if (rawPath.length === 0 || rawPath.length > maxPathLength) return false;
  if (rawPath.includes('\\') || rawPath.includes('\0')) return false;
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  if (rawPath.startsWith('/')) return false;
  if (rawPath.endsWith('/')) return false;

  const segments = rawPath.split('/');
  if (segments.length === 1 && segments[0] === '.') {
    return true;
  }
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      return false;
    }
  }
  return true;
}

function isPathDenylisted(rawPath) {
  if (rawPath === '.') return false;
  const segments = rawPath.split('/');
  for (const origSeg of segments) {
    const seg = origSeg.toLowerCase();
    if (seg.endsWith('.') || seg.endsWith(' ') || seg.includes('%')) {
      return true;
    }
    if (seg === '.git' || seg === '.ssh' || seg === '.aws' || seg === '.gnupg' || seg === '.kube' || seg === '.env' || seg.startsWith('.env.') || seg.startsWith('.dev.vars')) {
      return true;
    }
    if (seg === '.npmrc' || seg === '.netrc' || seg === '.pypirc' || seg === '.git-credentials' || seg === 'kubeconfig') {
      return true;
    }
    if (seg === '.envrc' || seg === '.htpasswd' || /^\.?tokens?(\.[a-z0-9]+)?$/.test(seg) || seg.endsWith('.token') || seg.endsWith('.tokens')) {
      return true;
    }
    if (seg.endsWith('.pem') || seg.endsWith('.key') || seg.endsWith('.p12') || seg.endsWith('.pfx') || seg.endsWith('.jks') || seg.endsWith('.keystore') || seg.endsWith('.tfstate') || seg.endsWith('.secret')) {
      return true;
    }
    if (seg.startsWith('id_rsa') || seg.startsWith('id_dsa') || seg.startsWith('id_ecdsa') || seg.startsWith('id_ed25519') || seg.startsWith('credentials') || seg.startsWith('secrets') || seg.startsWith('service-account')) {
      return true;
    }
  }
  return false;
}

function isPathInScope(tool, path, allowedPrefixes) {
  if (!allowedPrefixes) return true;
  if (tool === 'list' && path === '.') return true;

  for (const prefix of allowedPrefixes) {
    if (prefix.endsWith('/')) {
      const dirPrefix = prefix.slice(0, -1);
      if (tool === 'read') {
        if (path === dirPrefix || path.startsWith(prefix)) return true;
      } else if (tool === 'list') {
        if (path === '.' || path === dirPrefix || path.startsWith(prefix)) return true;
        if (dirPrefix.startsWith(path + '/')) return true;
      }
    } else {
      if (tool === 'read') {
        if (path === prefix) return true;
      } else if (tool === 'list') {
        if (path === '.') return true;
        if (prefix.startsWith(path + '/')) return true;
      }
    }
  }
  return false;
}

function filterListEntries(dirPath, entries, allowedPrefixes) {
  return entries.filter(entry => {
    const fullPath = dirPath === '.' ? entry.name : dirPath + '/' + entry.name;
    if (isPathDenylisted(fullPath)) return false;
    if (!isPathInScope('read', fullPath, allowedPrefixes)) {
      if (entry.type === 'directory') {
        let hasChildInScope = false;
        for (const prefix of allowedPrefixes) {
          if (prefix.startsWith(fullPath + '/')) {
            hasChildInScope = true;
            break;
          }
        }
        if (hasChildInScope) return true;
      }
      return false;
    }
    return true;
  });
}

function redactText(text) {
  if (typeof text !== 'string') return { text, redacted: false };
  let modified = false;
  let res = text;

  const bearerRegex = /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi;
  if (bearerRegex.test(res)) {
    modified = true;
    res = res.replace(bearerRegex, (match) => {
      const spaceIdx = match.indexOf(' ');
      return match.slice(0, spaceIdx + 1) + '[REDACTED]';
    });
  }

  const headerRegex = /^(authorization|cookie|set-cookie|proxy-authorization)\s*:\s*.*/gim;
  if (headerRegex.test(res)) {
    modified = true;
    res = res.replace(headerRegex, (match) => {
      const colonIdx = match.indexOf(':');
      return match.slice(0, colonIdx + 1) + ' [REDACTED]';
    });
  }

  const urlCredsRegex = /([a-z][a-z0-9+.-]*:\/\/)[^:@\s/]+:[^@\s/]+@/gi;
  if (urlCredsRegex.test(res)) {
    modified = true;
    res = res.replace(urlCredsRegex, '$1[REDACTED]@');
  }

  const jwtRegex = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
  if (jwtRegex.test(res)) {
    modified = true;
    res = res.replace(jwtRegex, '[REDACTED]');
  }

  const vendorTokenRegex = /\b(?:npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,})/g;
  if (vendorTokenRegex.test(res)) {
    modified = true;
    res = res.replace(vendorTokenRegex, '[REDACTED]');
  }
  const keyRegex = /((?:api[_-]?key|secret|token|password|passwd|pass|pwd|authorization|bearer|private[_-]?key|[a-z0-9_]*_(?:pass|pwd|secret|token|key))["']?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,";]+)/gi;
  res = res.replace(keyRegex, (match, keyName) => {
    modified = true;
    const quoteIndex = match.indexOf(':');
    const eqIndex = match.indexOf('=');
    const splitIdx = quoteIndex !== -1 && eqIndex !== -1 ? Math.min(quoteIndex, eqIndex) : (quoteIndex !== -1 ? quoteIndex : eqIndex);
    if (splitIdx !== -1) {
      return match.slice(0, splitIdx + 1) + ' [REDACTED]';
    }
    return keyName + ': [REDACTED]';
  });

  const tokenRegex = /\b(ghp_|gho_|ghs_|github_pat_|sk-|AIza|AKIA|xox[bap]-)[A-Za-z0-9_-]{8,}/g;
  if (tokenRegex.test(res)) {
    modified = true;
    res = res.replace(tokenRegex, '[REDACTED]');
  }

  const pemRegex = /-----BEGIN[A-Z\s]+PRIVATE KEY-----[\s\S]*?-----END[A-Z\s]+PRIVATE KEY-----/g;
  if (pemRegex.test(res)) {
    modified = true;
    res = res.replace(pemRegex, '[REDACTED]');
  }

  return { text: res, redacted: modified };
}

function truncateBytes(str, maxBytes) {
  const encoder = new TextEncoder();
  const fetchedBytes = encoder.encode(str).length;
  if (fetchedBytes <= maxBytes) {
    return { data: str, fetchedBytes, returnedBytes: fetchedBytes, truncated: false };
  }
  let cut = maxBytes;
  const bytes = encoder.encode(str);
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
    cut--;
  }
  const decoder = new TextDecoder();
  const sliced = bytes.subarray(0, cut);
  const data = decoder.decode(sliced);
  const returnedBytes = encoder.encode(data).length;
  return { data, fetchedBytes, returnedBytes, truncated: true };
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    Object.getOwnPropertyNames(obj).forEach((prop) => {
      deepFreeze(obj[prop]);
    });
  }
  return obj;
}

function clonePlain(obj) {
  return JSON.parse(JSON.stringify(obj));
}

async function withTimeout(promiseFn, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error('AbortError'));
    }, timeoutMs);
  });

  try {
    let res;
    try {
      res = promiseFn(controller.signal);
      if (res instanceof Promise) {
        res = await Promise.race([res, timeoutPromise]);
      }
    } catch (err) {
      if (timedOut || (err && err.name === 'AbortError')) {
        const error = new Error('AbortError');
        error.name = 'AbortError';
        throw error;
      }
      throw err;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function validateFinal(final) {
  if (!final || typeof final !== 'object' || Array.isArray(final)) return false;
  const keys = Object.keys(final);
  if (keys.length !== 1 || keys[0] !== 'edits') return false;
  const edits = final.edits;
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 10) return false;
  let totalSize = 0;
  const encoder = new TextEncoder();
  for (const edit of edits) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return false;
    const eKeys = Object.keys(edit);
    if (eKeys.length !== 3 || !eKeys.includes('path') || !eKeys.includes('oldText') || !eKeys.includes('newText')) {
      return false;
    }
    if (typeof edit.path !== 'string' || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
      return false;
    }
    totalSize += encoder.encode(edit.path).length;
    totalSize += encoder.encode(edit.oldText).length;
    totalSize += encoder.encode(edit.newText).length;
  }
  if (totalSize > 200000) return false;
  return true;
}

async function runToolLoop({ fs, callModel, policy: userPolicy, task }) {
  if (typeof task !== 'string' || task.length === 0 || task.length > 20000) {
    return {
      outcome: 'refused',
      reason: 'bad_task',
      calls: [],
      totals: { calls: 0, modelCalls: 0, fetchedBytes: 0, returnedBytes: 0, unconfirmedCalls: 0 }
    };
  }

  const polRes = validatePolicy(userPolicy);
  if (!polRes.ok) {
    return {
      outcome: 'invalid_policy',
      reason: polRes.reason,
      calls: [],
      totals: { calls: 0, modelCalls: 0, fetchedBytes: 0, returnedBytes: 0, unconfirmedCalls: 0 }
    };
  }
  const policy = polRes.policy;
  if (!Array.isArray(policy.allowedPrefixes)) {
    return {
      outcome: 'invalid_policy',
      reason: 'allowedPrefixes_required',
      calls: [],
      totals: { calls: 0, modelCalls: 0, fetchedBytes: 0, returnedBytes: 0, unconfirmedCalls: 0 }
    };
  }

  const startTime = Date.now();
  const history = [];
  const calls = [];
  let totalCalls = 0;
  let modelCallsCount = 0;
  let totalListCalls = 0;
  let totalReadCalls = 0;
  let totalFetchedBytes = 0;
  let totalReturnedBytes = 0;
  let totalUnconfirmedCalls = 0;

  for (let turn = 0; turn < policy.maxTurns; turn++) {
    const elapsed = Date.now() - startTime;
    const remainingTotalTime = policy.totalTimeoutMs - elapsed;
    if (remainingTotalTime <= 0) {
      return {
        outcome: 'capped',
        reason: 'total_timeout',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    const remainingCalls = policy.maxCalls - totalCalls;
    const finalOnly = remainingCalls === 0;

    let modelRes;
    try {
      modelCallsCount++;
      const modelArgs = {
        task,
        history: deepFreeze(clonePlain(history)),
        remainingCalls,
        finalOnly
      };
      const keys = Object.keys(modelArgs);
      if (
        keys.length !== 4 ||
        !keys.includes('task') ||
        !keys.includes('history') ||
        !keys.includes('remainingCalls') ||
        !keys.includes('finalOnly')
      ) {
        return {
          outcome: 'refused',
          reason: 'bad_request',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }

      const currentRemainingTotal = policy.totalTimeoutMs - (Date.now() - startTime);
      if (currentRemainingTotal <= 0) {
        return {
          outcome: 'capped',
          reason: 'total_timeout',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
      const currentTimeout = Math.min(policy.perCallTimeoutMs, currentRemainingTotal);

      modelRes = await withTimeout(
        (signal) => callModel(modelArgs, signal),
        currentTimeout
      );
    } catch (e) {
      if (e && e.name === 'AbortError') {
        const currentRemainingTotal = policy.totalTimeoutMs - (Date.now() - startTime);
        if (currentRemainingTotal <= 0) {
          return {
            outcome: 'capped',
            reason: 'total_timeout',
            calls,
            totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
          };
        }
        return {
          outcome: 'refused',
          reason: 'model_timeout',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
      return {
        outcome: 'refused',
        reason: 'model_error',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    if (!modelRes || typeof modelRes !== 'object' || Array.isArray(modelRes)) {
      return {
        outcome: 'refused',
        reason: 'bad_request',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    const keys = Object.keys(modelRes);
    if (keys.length === 1) {
      if (!('final' in modelRes)) {
        return {
          outcome: 'refused',
          reason: 'bad_request',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
      if (!validateFinal(modelRes.final)) {
        return {
          outcome: 'refused',
          reason: 'bad_final',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
      return {
        outcome: 'done',
        reason: 'completed',
        final: modelRes.final,
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    } else if (keys.length === 2) {
      if (!('tool' in modelRes) || !('path' in modelRes)) {
        return {
          outcome: 'refused',
          reason: 'bad_request',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
    } else {
      return {
        outcome: 'refused',
        reason: 'bad_request',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    if (finalOnly) {
      return {
        outcome: 'capped',
        reason: 'final_required',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    const { tool, path } = modelRes;
    if (tool !== 'list' && tool !== 'read') {
      return {
        outcome: 'refused',
        reason: 'bad_request',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    if (!validatePath(path, policy.maxPathLength)) {
      return {
        outcome: 'refused',
        reason: 'bad_request',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    const isDenied = isPathDenylisted(path);
    const inScope = isPathInScope(tool, path, policy.allowedPrefixes);

    if (isDenied || !inScope) {
      totalCalls++;
      if (tool === 'list') totalListCalls++;
      if (tool === 'read') totalReadCalls++;

      const receiptEntry = {
        n: totalCalls,
        tool,
        path,
        ok: false,
        error: 'denied',
        redacted: false,
        fetchedBytes: 0,
        returnedBytes: 0,
        truncated: false,
        settled: true,
        fetchedBytesKnown: true
      };
      calls.push(receiptEntry);

      const historyEntry = {
        tool,
        path,
        ok: false,
        error: 'denied',
        redacted: false,
        truncated: false,
        bytes: 0,
        data: JSON.stringify({ error: 'denied' })
      };
      history.push(historyEntry);
      continue;
    }

    if (totalCalls >= policy.maxCalls) {
      return {
        outcome: 'capped',
        reason: 'max_calls',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    if (tool === 'list') {
      if (totalListCalls >= policy.maxListCalls) {
        return {
          outcome: 'capped',
          reason: 'max_list_calls',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
    } else if (tool === 'read') {
      if (totalReadCalls >= policy.maxReadCalls) {
        return {
          outcome: 'capped',
          reason: 'max_read_calls',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
    }

    totalCalls++;
    if (tool === 'list') totalListCalls++;
    if (tool === 'read') totalReadCalls++;

    let rawResult;
    let ok = true;
    let errCode = null;
    let rawFetchedBytes = 0;
    let settled = true;
    let fetchedBytesKnown = true;
    const encoder = new TextEncoder();

    try {
      const currentRemainingTotal = policy.totalTimeoutMs - (Date.now() - startTime);
      if (currentRemainingTotal <= 0) {
        return {
          outcome: 'capped',
          reason: 'total_timeout',
          calls,
          totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
        };
      }
      const currentTimeout = Math.min(policy.perCallTimeoutMs, currentRemainingTotal);

      if (tool === 'list') {
        const listRes = await withTimeout(async (signal) => {
          const res = fs.list(path, signal);
          return res instanceof Promise ? await res : res;
        }, currentTimeout);

        if (!Array.isArray(listRes)) {
          ok = false;
          errCode = 'bad_result';
          rawResult = JSON.stringify({ error: 'bad_result' });
        } else {
          const filtered = filterListEntries(path, listRes, policy.allowedPrefixes);
          const validEntries = [];
          for (const entry of filtered) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            if (typeof entry.name !== 'string' || typeof entry.type !== 'string') continue;
            validEntries.push({ name: entry.name, type: entry.type });
            if (validEntries.length >= 200) break;
          }
          rawResult = JSON.stringify(validEntries);
          rawFetchedBytes = encoder.encode(rawResult).length;
          totalFetchedBytes += rawFetchedBytes;
        }
      } else {
        const readRes = await withTimeout((signal) => fs.read(path, signal), currentTimeout);
        if (typeof readRes !== 'string') {
          ok = false;
          errCode = 'bad_result';
          rawResult = JSON.stringify({ error: 'bad_result' });
        } else {
          rawResult = readRes;
          rawFetchedBytes = encoder.encode(rawResult).length;
          totalFetchedBytes += rawFetchedBytes;
        }
      }
    } catch (e) {
      ok = false;
      if (e && e.name === 'AbortError') {
        settled = false;
        fetchedBytesKnown = false;
        totalUnconfirmedCalls++;
        errCode = 'timeout';
        rawResult = JSON.stringify({ error: 'timeout' });

        const currentRemainingTotal = policy.totalTimeoutMs - (Date.now() - startTime);
        if (currentRemainingTotal <= 0) {
          return {
            outcome: 'capped',
            reason: 'total_timeout',
            calls,
            totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
          };
        }
      } else if (e && e.message === 'refused') {
        errCode = 'refused';
        rawResult = JSON.stringify({ error: 'refused' });
      } else {
        errCode = 'read_failed';
        rawResult = JSON.stringify({ error: 'read_failed' });
      }
    }

    const redRes = redactText(rawResult);
    const trunc = truncateBytes(redRes.text, policy.maxResultBytes);

    const remainingTotalBudget = policy.maxTotalBytes - totalReturnedBytes;
    if (remainingTotalBudget <= 0) {
      return {
        outcome: 'capped',
        reason: 'max_total_bytes',
        calls,
        totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
      };
    }

    const allowedReturnedBytes = Math.min(trunc.returnedBytes, remainingTotalBudget);
    let finalData = trunc.data;
    let finalReturnedBytes = trunc.returnedBytes;
    let finalTruncated = trunc.truncated;

    if (allowedReturnedBytes < trunc.returnedBytes) {
      const bytes = encoder.encode(trunc.data);
      let cut = allowedReturnedBytes;
      while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
        cut--;
      }
      const decoder = new TextDecoder();
      finalData = decoder.decode(bytes.subarray(0, cut));
      finalReturnedBytes = encoder.encode(finalData).length;
      finalTruncated = true;
    }

    totalReturnedBytes += finalReturnedBytes;

    const receiptEntry = {
      n: totalCalls,
      tool,
      path,
      ok,
      error: errCode,
      redacted: redRes.redacted,
      fetchedBytes: rawFetchedBytes,
      returnedBytes: finalReturnedBytes,
      truncated: finalTruncated,
      settled,
      fetchedBytesKnown
    };
    calls.push(receiptEntry);

    const historyEntry = {
      tool,
      path,
      ok,
      error: errCode,
      redacted: redRes.redacted,
      truncated: finalTruncated,
      bytes: finalReturnedBytes,
      data: finalData
    };
    history.push(historyEntry);
  }

  return {
    outcome: 'capped',
    reason: 'max_turns',
    calls,
    totals: { calls: totalCalls, modelCalls: modelCallsCount, fetchedBytes: totalFetchedBytes, returnedBytes: totalReturnedBytes, unconfirmedCalls: totalUnconfirmedCalls }
  };
}

export { runToolLoop, DEFAULT_POLICY };
