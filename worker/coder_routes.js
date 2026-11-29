import { redactSecrets } from './redact_secrets.js';
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function isPlainObject(val) {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function jsonResponse(status, bodyObj) {
  const ResponseCtor = typeof Response === 'function' ? Response : null;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  const payload = JSON.stringify(bodyObj);
  if (ResponseCtor) {
    return new ResponseCtor(payload, { status, headers });
  }
  return {
    status,
    headers,
    body: payload,
    async text() {
      return payload;
    },
    async json() {
      return JSON.parse(payload);
    },
  };
}

function extractPathname(request) {
  try {
    if (!request || typeof request.url !== 'string') return '';
    if (request.url.startsWith('http://') || request.url.startsWith('https://')) {
      return new URL(request.url).pathname;
    }
    return new URL(request.url, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function getHeader(request, name) {
  try {
    if (!request || !request.headers) return null;
    if (typeof request.headers.get === 'function') {
      return request.headers.get(name);
    }
    if (typeof request.headers === 'object') {
      const target = name.toLowerCase();
      for (const [k, v] of Object.entries(request.headers)) {
        if (String(k).toLowerCase() === target) {
          return typeof v === 'string' ? v : null;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function readBoundedBody(request, maxBytes) {
  try {
    if (!request) return { ok: false, status: 400, error: 'bad_request' };

    const contentLengthRaw = getHeader(request, 'content-length');
    if (contentLengthRaw !== null) {
      const len = Number(contentLengthRaw);
      if (Number.isFinite(len) && len > maxBytes) {
        return { ok: false, status: 413, error: 'payload_too_large' };
      }
    }

    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const byteLen = value.byteLength ?? value.length ?? 0;
          total += byteLen;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            return { ok: false, status: 413, error: 'payload_too_large' };
          }
          chunks.push(value);
        }
      }
      const decoder = new TextDecoder();
      let text = '';
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return { ok: true, text };
    }

    if (typeof request.text === 'function') {
      const text = await request.text();
      const byteLen = new TextEncoder().encode(text).byteLength;
      if (byteLen > maxBytes) {
        return { ok: false, status: 413, error: 'payload_too_large' };
      }
      return { ok: true, text };
    }

    if (typeof request.body === 'string') {
      const byteLen = new TextEncoder().encode(request.body).byteLength;
      if (byteLen > maxBytes) {
        return { ok: false, status: 413, error: 'payload_too_large' };
      }
      return { ok: true, text: request.body };
    }

    return { ok: false, status: 400, error: 'bad_request' };
  } catch {
    return { ok: false, status: 400, error: 'bad_request' };
  }
}

function parseBearerToken(request) {
  const auth = getHeader(request, 'authorization');
  if (typeof auth !== 'string') return null;
  const match = auth.match(/^Bearer\s+([^\s]+)$/i);
  if (!match || !match[1]) return null;
  return match[1];
}

function formatUtcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export async function handleCoderRequest(request, env, deps) {
  try {
    const pathname = extractPathname(request);
    if (pathname !== '/coder/claim' && pathname !== '/coder/result' && pathname !== '/coder/repair') {
      return null;
    }

    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
    if (method !== 'POST') {
      return jsonResponse(405, { ok: false, error: 'method_not_allowed' });
    }

    const safeEnv = env && typeof env === 'object' ? env : {};
    const safeDeps = deps && typeof deps === 'object' ? deps : {};

    // Step 1a: Authorization Bearer token
    const token = parseBearerToken(request);
    if (!token) {
      return jsonResponse(401, { ok: false, error: 'missing_token' });
    }

    // Step 1b: Body size (<= 2000 bytes => 413) & JSON object parsing
    const bodyRes = await readBoundedBody(request, (pathname === '/coder/repair') ? 131072 : (pathname === '/coder/result') ? 16384 : 2000);
    if (!bodyRes.ok) {
      return jsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(bodyRes.text);
    } catch {
      return jsonResponse(400, { ok: false, error: 'bad_request' });
    }

    if (!isPlainObject(parsedBody)) {
      return jsonResponse(400, { ok: false, error: 'bad_request' });
    }

    const keys = Object.keys(parsedBody);
    if (pathname === '/coder/claim') {
      if (
        keys.length !== 1 ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'task_id') ||
        typeof parsedBody.task_id !== 'string' ||
        !TASK_ID_RE.test(parsedBody.task_id)
      ) {
        return jsonResponse(400, { ok: false, error: 'bad_request' });
      }
    } else if (pathname === '/coder/result') {
      if (
        keys.length !== 2 ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'task_id') ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'result') ||
        typeof parsedBody.task_id !== 'string' ||
        !TASK_ID_RE.test(parsedBody.task_id) ||
        !isPlainObject(parsedBody.result)
      ) {
        return jsonResponse(400, { ok: false, error: 'bad_request' });
      }
    } else {
      if (
        keys.length !== 3 ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'task_id') ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'prev_edits') ||
        !Object.prototype.hasOwnProperty.call(parsedBody, 'test_summary') ||
        typeof parsedBody.task_id !== 'string' ||
        !TASK_ID_RE.test(parsedBody.task_id) ||
        !Array.isArray(parsedBody.prev_edits) ||
        parsedBody.prev_edits.length < 1 ||
        parsedBody.prev_edits.length > 20 ||
        !parsedBody.prev_edits.every(
          (e) =>
            isPlainObject(e) &&
            Object.keys(e).length === 3 &&
            typeof e.path === 'string' &&
            typeof e.oldText === 'string' &&
            typeof e.newText === 'string'
        ) ||
        !isPlainObject(parsedBody.test_summary) ||
        typeof parsedBody.test_summary.log_tail !== 'string' ||
        typeof parsedBody.test_summary.verdict !== 'string'
      ) {
        return jsonResponse(400, { ok: false, error: 'bad_request' });
      }
    }

    const task_id = parsedBody.task_id;

    // Step 2: OIDC verification
    const nowMsVal = typeof safeDeps.nowMs === 'function' ? safeDeps.nowMs() : Date.now();
    const nowSec = Math.floor(Number(nowMsVal) / 1000);
    const nowIso = new Date(Number(nowMsVal)).toISOString();
    const dayUtc = formatUtcDay(Number(nowMsVal));

    const jwks = typeof safeDeps.getJwks === 'function' ? await safeDeps.getJwks() : {};
    const ghRepo = typeof safeEnv.GH_REPO === 'string' ? safeEnv.GH_REPO : '';
    const oidcOpts = {
      audience: safeEnv.WORKER_URL,
      repository: ghRepo,
      ref: 'refs/heads/main',
      workflowRefPrefix: `${ghRepo}/.github/workflows/blind-sniper-coder.yml@`,
      actor: safeEnv.GH_OWNER,
      jwks,
      nowSec,
    };

    if (typeof safeDeps.verifyOidc !== 'function') {
      return jsonResponse(500, { ok: false, error: 'internal_error' });
    }

    const oidcResult = await safeDeps.verifyOidc(token, oidcOpts);
    if (!oidcResult || !oidcResult.ok || !oidcResult.claims) {
      const code = oidcResult && typeof oidcResult.error === 'string' && oidcResult.error.length > 0
        ? oidcResult.error
        : 'invalid';
      const prefixedError = code.startsWith('oidc_') ? code : `oidc_${code}`;
      return jsonResponse(401, { ok: false, error: prefixedError });
    }

    const claims = oidcResult.claims;

    if (pathname === '/coder/claim') {
      // Step 3: Claim
      if (typeof safeDeps.coderClaim !== 'function') {
        return jsonResponse(500, { ok: false, error: 'internal_error' });
      }

      const maxPerDay = Number.parseInt(String(safeEnv.CODER_MAX_PER_DAY ?? ''), 10);
      const claimRes = await safeDeps.coderClaim({
        task_id,
        claims,
        expectedWorkflowSha: typeof safeDeps.getTrustedMainSha === 'function' ? await safeDeps.getTrustedMainSha() : safeEnv.CODER_WORKFLOW_SHA,
        now: nowIso,
        day: dayUtc,
        maxPerDay,
      });

      if (!claimRes || !claimRes.ok) {
        const errCode = claimRes && typeof claimRes.error === 'string' ? claimRes.error : 'claim_failed';
        let status = 403;
        if (errCode === 'already_claimed' || errCode === 'run_already_used') {
          status = 409;
        } else if (errCode === 'quota_exceeded') {
          status = 429;
        }
        return jsonResponse(status, { ok: false, error: errCode });
      }

      // Step 4: Load spec, read files, build prompt, call model
      if (
        typeof safeDeps.getTaskSpec !== 'function' ||
        typeof safeDeps.readRepoFiles !== 'function' ||
        typeof safeDeps.buildPrompt !== 'function' ||
        typeof safeDeps.callModel !== 'function' ||
        typeof safeDeps.validateEdits !== 'function'
      ) {
        return jsonResponse(500, { ok: false, error: 'internal_error' });
      }

      const specRes = await safeDeps.getTaskSpec(task_id);
      if (!specRes || !specRes.ok) {
        const code = specRes && typeof specRes.error === 'string' ? specRes.error : 'spec_error';
        return jsonResponse(502, { ok: false, error: `model_${code}` });
      }

      const paths = specRes.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 8) {
        return jsonResponse(422, { ok: false, error: 'bad_paths' });
      }

      const claimedSha = claimRes.claim && claimRes.claim.workflow_sha;
      if (typeof claimedSha !== 'string' || !/^[0-9a-f]{40}$/.test(claimedSha)) {
        return jsonResponse(500, { ok: false, error: 'claim_sha_unavailable' });
      }
      const filesRes = await safeDeps.readRepoFiles(paths, claimedSha);
      if (!filesRes || !filesRes.ok || !isPlainObject(filesRes.files)) {
        const code = filesRes && typeof filesRes.error === 'string' ? filesRes.error : 'files_error';
        return jsonResponse(502, { ok: false, error: `model_${code}` });
      }

      const files = filesRes.files;
      const promptRes = await safeDeps.buildPrompt({
        title: specRes.title,
        spec: specRes.spec,
        files,
        catalog: filesRes.catalogText,
        newPaths: paths.filter((p) => !Object.prototype.hasOwnProperty.call(files, p)),
      });
      if (!promptRes || !promptRes.ok || typeof promptRes.prompt !== 'string') {
        const code = promptRes && typeof promptRes.error === 'string' ? promptRes.error : 'prompt_error';
        return jsonResponse(502, { ok: false, error: `model_${code}` });
      }

      let loopOutcome;
      let loopFailure;
      let loopModelRes = null;
      if (typeof safeDeps.callModelLoop === 'function') {
        const loopRes = await safeDeps.callModelLoop(promptRes.prompt, claimedSha);
        loopOutcome = loopRes && typeof loopRes.outcome === 'string' ? loopRes.outcome : 'invalid';
        if (loopRes && loopRes.ok !== true) {
          const parts = [typeof loopRes.error === 'string' ? loopRes.error : null, typeof loopRes.reason === 'string' ? loopRes.reason : null].filter(Boolean);
          if (parts.length > 0) loopFailure = parts.join(':').slice(0, 80);
        }
        if (loopRes && loopRes.ok === true && Array.isArray(loopRes.edits)) {
          loopModelRes = { ok: true, edits: loopRes.edits };
        }
      }
      const modelRes = loopModelRes || (await safeDeps.callModel(promptRes.prompt));
      if (!modelRes || !modelRes.ok) {
        const code = modelRes && typeof modelRes.error === 'string' ? modelRes.error : 'error';
        if (code === 'model_quota' || code === 'quota') {
          const out = { ok: false, error: 'model_quota' };
          if (typeof modelRes.retryAfterSec === 'number') {
            out.retryAfterSec = modelRes.retryAfterSec;
          }
          return jsonResponse(429, out);
        }
        const normalizedCode = code.startsWith('model_') ? code : `model_${code}`;
        const out = { ok: false, error: normalizedCode };
        if (typeof modelRes.retryAfterSec === 'number') {
          out.retryAfterSec = modelRes.retryAfterSec;
        }
        return jsonResponse(502, out);
      }

      // Step 5: Validate edits
      let finalModelRes = modelRes;
      const specPathSet = new Set(paths);
      const validateScoped = async (editsIn, filesIn) => {
        if (!Array.isArray(editsIn)) {
          return safeDeps.validateEdits(editsIn, filesIn);
        }
        for (let i = 0; i < editsIn.length; i += 1) {
          const ep = editsIn[i] && editsIn[i].path;
          if (typeof ep !== 'string' || !specPathSet.has(ep)) {
            return { ok: false, error: 'path_outside_spec', detail: 'Edit ' + i + ': path is not one of the task spec paths' };
          }
        }
        return safeDeps.validateEdits(editsIn, filesIn);
      };
      let valRes = await validateScoped(modelRes.edits, files);
      if (!valRes || !valRes.ok) {
        const firstErr = valRes && typeof valRes.error === 'string' ? valRes.error : 'invalid_edits';
        const firstDetail = valRes && typeof valRes.detail === 'string' ? valRes.detail : '';
        const retryPrompt = await safeDeps.buildPrompt({
          title: specRes.title,
          spec: specRes.spec,
          files,
          catalog: filesRes.catalogText,
          newPaths: paths.filter((p) => !Object.prototype.hasOwnProperty.call(files, p)),
          feedback: (firstErr + ' ' + firstDetail).trim(),
        });
        if (!retryPrompt || !retryPrompt.ok || typeof retryPrompt.prompt !== 'string') {
          return jsonResponse(422, { ok: false, error: firstErr });
        }
        const retryModel = await safeDeps.callModel(retryPrompt.prompt);
        if (!retryModel || !retryModel.ok) {
          return jsonResponse(422, { ok: false, error: firstErr });
        }
        finalModelRes = retryModel;
        valRes = await validateScoped(retryModel.edits, files);
        if (!valRes || !valRes.ok) {
          const errCode = valRes && typeof valRes.error === 'string' ? valRes.error : firstErr;
          return jsonResponse(422, { ok: false, error: errCode });
        }
      }

      if (typeof safeDeps.coderBind === 'function') {
        if (typeof safeDeps.sha256Hex !== 'function') {
          return jsonResponse(500, { ok: false, error: 'internal_error' });
        }
        const canonicalEdits = JSON.stringify(
          (Array.isArray(finalModelRes.edits) ? finalModelRes.edits : []).map((e) => ({
            path: e.path,
            oldText: e.oldText,
            newText: e.newText,
          }))
        );
        const edits_sha256 = await safeDeps.sha256Hex(canonicalEdits);
        const bindRes = await safeDeps.coderBind({
          task_id,
          run_id: claims.run_id,
          edits_sha256,
          now: nowIso,
        });
        if (!bindRes || !bindRes.ok) {
          const errCode = bindRes && typeof bindRes.error === 'string' ? bindRes.error : 'bind_failed';
          return jsonResponse(409, { ok: false, error: errCode });
        }

        return jsonResponse(200, {
          ok: true,
          task_id,
          edits: finalModelRes.edits,
          summary: valRes.summary,
          edits_sha256,
          catalog_outcome: filesRes.catalogOutcome,
          loop_outcome: loopOutcome,
          loop_failure: loopFailure,
        });
      }

      return jsonResponse(200, {
        ok: true,
        task_id,
        edits: finalModelRes.edits,
        summary: valRes.summary,
        catalog_outcome: filesRes.catalogOutcome,
        loop_outcome: loopOutcome,
        loop_failure: loopFailure,
      });
    }

    if (pathname === '/coder/repair') {
      if (parsedBody.test_summary.verdict !== 'fail') {
        return jsonResponse(409, { ok: false, error: 'not_failed' });
      }
      if (typeof safeDeps.coderReserveRepair !== 'function' || typeof safeDeps.coderReleaseRepair !== 'function' || typeof safeDeps.coderBindRepair !== 'function' || typeof safeDeps.sha256Hex !== 'function') {
        return jsonResponse(500, { ok: false, error: 'internal_error' });
      }
      const canonicalPrev = JSON.stringify(
        parsedBody.prev_edits.map((e) => ({
          path: e.path,
          oldText: e.oldText,
          newText: e.newText,
        }))
      );
      const prev_edits_sha256 = await safeDeps.sha256Hex(canonicalPrev);
      const maxPerDay = Number.parseInt(String(safeEnv.CODER_MAX_PER_DAY ?? ''), 10);
      const res = await safeDeps.coderReserveRepair({
        task_id,
        run_id: claims.run_id,
        prev_edits_sha256,
        day: dayUtc,
        maxPerDay,
        now: nowIso,
      });
      if (!res || !res.ok) {
        const errCode = res && typeof res.error === 'string' ? res.error : 'repair_failed';
        let status = 403;
        if (errCode === 'quota_exceeded') {
          status = 429;
        } else if (
          errCode === 'repair_cap' ||
          errCode === 'repair_in_progress' ||
          errCode === 'stale_edits' ||
          errCode === 'already_recorded' ||
          errCode === 'not_bound'
        ) {
          status = 409;
        }
        return jsonResponse(status, { ok: false, error: errCode });
      }
      const round = res.round;
      const fail = async (status, body) => {
        try {
          await safeDeps.coderReleaseRepair({ task_id, run_id: claims.run_id, round });
        } catch {
          // ignore
        }
        return jsonResponse(status, body);
      };
      try {
        if (
          typeof safeDeps.getTaskSpec !== 'function' ||
          typeof safeDeps.readRepoFiles !== 'function' ||
          typeof safeDeps.buildPrompt !== 'function' ||
          typeof safeDeps.callModel !== 'function' ||
          typeof safeDeps.validateEdits !== 'function'
        ) {
          return await fail(500, { ok: false, error: 'internal_error' });
        }
        const specRes = await safeDeps.getTaskSpec(task_id);
        if (!specRes || !specRes.ok) {
          const code = specRes && typeof specRes.error === 'string' ? specRes.error : 'spec_error';
          return await fail(502, { ok: false, error: `model_${code}` });
        }
        const paths = specRes.paths;
        if (!Array.isArray(paths) || paths.length === 0 || paths.length > 8) {
          return await fail(422, { ok: false, error: 'bad_paths' });
        }
        const claimedSha = typeof safeDeps.getClaimSha === 'function' ? await safeDeps.getClaimSha(task_id) : null;
        if (typeof claimedSha !== 'string' || !/^[0-9a-f]{40}$/.test(claimedSha)) {
          return await fail(500, { ok: false, error: 'claim_sha_unavailable' });
        }
        const filesRes = await safeDeps.readRepoFiles(paths, claimedSha);
        if (!filesRes || !filesRes.ok || !isPlainObject(filesRes.files)) {
          const code = filesRes && typeof filesRes.error === 'string' ? filesRes.error : 'files_error';
          return await fail(502, { ok: false, error: `model_${code}` });
        }
        const files = filesRes.files;
        const promptRes = await safeDeps.buildPrompt({
          title: specRes.title,
          spec: specRes.spec,
          files,
          catalog: filesRes.catalogText,
          newPaths: paths.filter((p) => !Object.prototype.hasOwnProperty.call(files, p)),
          repair: {
            logTail: redactSecrets(parsedBody.test_summary.log_tail).slice(0, 3000),
            previousEdits: parsedBody.prev_edits,
            round,
          },
        });
        if (!promptRes || !promptRes.ok || typeof promptRes.prompt !== 'string') {
          const code = promptRes && typeof promptRes.error === 'string' ? promptRes.error : 'prompt_error';
          return await fail(502, { ok: false, error: `model_${code}` });
        }
        let loopOutcome;
        let loopFailure;
        let loopModelRes = null;
        if (typeof safeDeps.callModelLoop === 'function') {
          const loopRes = await safeDeps.callModelLoop(promptRes.prompt, claimedSha);
          loopOutcome = loopRes && typeof loopRes.outcome === 'string' ? loopRes.outcome : 'invalid';
          if (loopRes && loopRes.ok !== true) {
            const parts = [typeof loopRes.error === 'string' ? loopRes.error : null, typeof loopRes.reason === 'string' ? loopRes.reason : null].filter(Boolean);
            if (parts.length > 0) loopFailure = parts.join(':').slice(0, 80);
          }
          if (loopRes && loopRes.ok === true && Array.isArray(loopRes.edits)) {
            loopModelRes = { ok: true, edits: loopRes.edits };
          }
        }
        const modelRes = loopModelRes || (await safeDeps.callModel(promptRes.prompt));
        if (!modelRes || !modelRes.ok) {
          const code = modelRes && typeof modelRes.error === 'string' ? modelRes.error : 'error';
          if (code === 'model_quota' || code === 'quota') {
            const out = { ok: false, error: 'model_quota' };
            if (typeof modelRes.retryAfterSec === 'number') {
              out.retryAfterSec = modelRes.retryAfterSec;
            }
            return await fail(429, out);
          }
          const normalizedCode = code.startsWith('model_') ? code : `model_${code}`;
          const out = { ok: false, error: normalizedCode };
          if (typeof modelRes.retryAfterSec === 'number') {
            out.retryAfterSec = modelRes.retryAfterSec;
          }
          return await fail(502, out);
        }
        const specPathSet = new Set(paths);
        const validateScoped = async (editsIn, filesIn) => {
          if (!Array.isArray(editsIn)) {
            return safeDeps.validateEdits(editsIn, filesIn);
          }
          for (let i = 0; i < editsIn.length; i += 1) {
            const ep = editsIn[i] && editsIn[i].path;
            if (typeof ep !== 'string' || !specPathSet.has(ep)) {
              return { ok: false, error: 'path_outside_spec', detail: 'Edit ' + i + ': path is not one of the task spec paths' };
            }
          }
          return safeDeps.validateEdits(editsIn, filesIn);
        };
        const valRes = await validateScoped(modelRes.edits, files);
        if (!valRes || !valRes.ok) {
          const errCode = valRes && typeof valRes.error === 'string' ? valRes.error : 'invalid_edits';
          return await fail(422, { ok: false, error: errCode });
        }
        const canonicalNew = JSON.stringify(
          (Array.isArray(modelRes.edits) ? modelRes.edits : []).map((e) => ({
            path: e.path,
            oldText: e.oldText,
            newText: e.newText,
          }))
        );
        const edits_sha256 = await safeDeps.sha256Hex(canonicalNew);
        const bindRes = await safeDeps.coderBindRepair({
          task_id,
          run_id: claims.run_id,
          round,
          prev_edits_sha256,
          edits_sha256,
        });
        if (!bindRes || !bindRes.ok) {
          const errCode = bindRes && typeof bindRes.error === 'string' ? bindRes.error : 'bind_failed';
          return await fail(409, { ok: false, error: errCode });
        }
        return jsonResponse(200, {
          ok: true,
          task_id,
          round,
          edits: modelRes.edits,
          summary: valRes.summary,
          edits_sha256,
          catalog_outcome: filesRes.catalogOutcome,
          ...(loopOutcome !== undefined ? { loop_outcome: loopOutcome } : {}),
          ...(loopFailure ? { loop_failure: loopFailure } : {}),
        });
      } catch {
        try {
          await safeDeps.coderReleaseRepair({ task_id, run_id: claims.run_id, round });
        } catch {
          // ignore
        }
        return jsonResponse(500, { ok: false, error: 'internal_error' });
      }
    }

    // POST /coder/result
    if (typeof safeDeps.coderResult !== 'function') {
      return jsonResponse(500, { ok: false, error: 'internal_error' });
    }

    const recRes = await safeDeps.coderResult({
      task_id,
      run_id: claims.run_id,
      result: parsedBody.result,
      now: nowIso,
    });

    if (!recRes || !recRes.ok) {
      const errCode = recRes && typeof recRes.error === 'string' ? recRes.error : 'result_failed';
      const status = errCode === 'already_recorded' ? 409 : 403;
      return jsonResponse(status, { ok: false, error: errCode });
    }

    return jsonResponse(200, { ok: true });
  } catch {
    return jsonResponse(500, { ok: false, error: 'internal_error' });
  }
}
