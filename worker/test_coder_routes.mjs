import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCoderRequest } from './coder_routes.js';

const SECRET_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.super_secret_token_value_12345';
const WORKFLOW_SHA = '0123456789abcdef0123456789abcdef01234567';

const baseEnv = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'acme/widgets',
  GH_OWNER: 'octocat',
  CODER_WORKFLOW_SHA: WORKFLOW_SHA,
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash',
};

function makeRequest(method, path, { headers = {}, body } = {}) {
  const normalizedHeaders = new Map();
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders.set(k.toLowerCase(), v);
  }
  const serialized =
    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    method,
    url: `https://coder.example.test${path}`,
    headers: {
      get(name) {
        return normalizedHeaders.has(name.toLowerCase()) ? normalizedHeaders.get(name.toLowerCase()) : null;
      },
    },
    body: serialized,
    async text() {
      return serialized ?? '';
    },
  };
}

function makeDeps(overrides = {}) {
  return {
    nowMs: () => 1764321600000, // 2025-11-28T09:20:00.000Z
    getJwks: async () => ({ keys: [{ kid: 'k1' }] }),
    verifyOidc: async () => ({
      ok: true,
      claims: { run_id: '99001', job_workflow_sha: WORKFLOW_SHA, actor: 'octocat', repository: 'acme/widgets' },
    }),
    coderClaim: async () => ({
      ok: true,
      claim: { task_id: 't_1', run_id: '99001', workflow_sha: WORKFLOW_SHA, claimed_at: '2025-11-28T09:20:00.000Z' },
    }),
    coderResult: async () => ({ ok: true }),
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md'],
    }),
    readRepoFiles: async () => ({
      ok: true,
      files: { 'docs/a.md': 'hello foo' },
    }),
    buildPrompt: () => ({ ok: true, prompt: 'PROMPT_TEXT' }),
    callModel: async () => ({
      ok: true,
      edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
    }),
    validateEdits: () => ({
      ok: true,
      files: { 'docs/a.md': 'hello bar' },
      summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }],
    }),
    ...overrides,
  };
}

test('returns null for unrelated paths', async () => {
  const req = makeRequest('POST', '/other/route');
  const res = await handleCoderRequest(req, baseEnv, makeDeps());
  assert.equal(res, null);
});

test('returns 405 for non-POST methods on /coder/claim and /coder/result', async () => {
  const r1 = await handleCoderRequest(makeRequest('GET', '/coder/claim'), baseEnv, makeDeps());
  assert.equal(r1.status, 405);
  assert.deepEqual(await r1.json(), { ok: false, error: 'method_not_allowed' });

  const r2 = await handleCoderRequest(makeRequest('PUT', '/coder/result'), baseEnv, makeDeps());
  assert.equal(r2.status, 405);
  assert.deepEqual(await r2.json(), { ok: false, error: 'method_not_allowed' });
});

test('401 missing_token when Authorization header is absent and does not call verifyOidc', async () => {
  let oidcCalled = false;
  const deps = makeDeps({
    verifyOidc: async () => {
      oidcCalled = true;
      return { ok: true, claims: { run_id: '1' } };
    },
  });
  const req = makeRequest('POST', '/coder/claim', { body: { task_id: 't_1' } });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { ok: false, error: 'missing_token' });
  assert.equal(oidcCalled, false);
});

test('413 when request body exceeds 2000 bytes', async () => {
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: JSON.stringify({ task_id: 't_1', pad: 'x'.repeat(2100) }),
  });
  const res = await handleCoderRequest(req, baseEnv, makeDeps());
  assert.equal(res.status, 413);
  const data = await res.json();
  assert.equal(data.ok, false);
});

test('400 bad_request when JSON body is malformed or wrong shape', async () => {
  const reqBadJson = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: '{not-json',
  });
  const resBadJson = await handleCoderRequest(reqBadJson, baseEnv, makeDeps());
  assert.equal(resBadJson.status, 400);
  assert.deepEqual(await resBadJson.json(), { ok: false, error: 'bad_request' });

  const reqExtraKey = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1', extra: 'bad' },
  });
  const resExtraKey = await handleCoderRequest(reqExtraKey, baseEnv, makeDeps());
  assert.equal(resExtraKey.status, 400);
  assert.deepEqual(await resExtraKey.json(), { ok: false, error: 'bad_request' });
});

test('401 oidc_<code > on OIDC verification failure and does not call coderClaim', async () => {
  let claimCalled = false;
  const deps = makeDeps({
    verifyOidc: async () => ({ ok: false, error: 'bad_audience' }),
    coderClaim: async () => {
      claimCalled = true;
      return { ok: true };
    },
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { ok: false, error: 'oidc_bad_audience' });
  assert.equal(claimCalled, false);
});

test('claim receives exact expected args including expectedWorkflowSha and day', async () => {
  let capturedArg = null;
  let capturedOidcOpts = null;
  const fixedMs = Date.UTC(2026, 10, 28, 23, 55, 10); // 2026-11-28T23:55:10.000Z
  const deps = makeDeps({
    nowMs: () => fixedMs,
    verifyOidc: async (_tok, opts) => {
      capturedOidcOpts = opts;
      return { ok: true, claims: { run_id: '555', job_workflow_sha: WORKFLOW_SHA, actor: 'octocat' } };
    },
    coderClaim: async (arg) => {
      capturedArg = arg;
      return { ok: true, claim: { task_id: 'task_9', run_id: '555', workflow_sha: WORKFLOW_SHA, claimed_at: new Date(fixedMs).toISOString() } };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 'task_9' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);

  assert.equal(capturedOidcOpts.audience, baseEnv.WORKER_URL);
  assert.equal(capturedOidcOpts.repository, baseEnv.GH_REPO);
  assert.equal(capturedOidcOpts.ref, 'refs/heads/main');
  assert.equal(capturedOidcOpts.workflowRefPrefix, 'acme/widgets/.github/workflows/blind-sniper-coder.yml@');
  assert.equal(capturedOidcOpts.actor, baseEnv.GH_OWNER);
  assert.equal(capturedOidcOpts.nowSec, Math.floor(fixedMs / 1000));

  assert.deepEqual(capturedArg, {
    task_id: 'task_9',
    claims: { run_id: '555', job_workflow_sha: WORKFLOW_SHA, actor: 'octocat' },
    expectedWorkflowSha: WORKFLOW_SHA,
    now: '2026-11-28T23:55:10.000Z',
    day: '2026-11-28',
    maxPerDay: 15,
  });
});

test('claim failure status mapping: 409 for already_claimed/run_already_used, 429 for quota_exceeded, 403 otherwise, without calling callModel', async () => {
  for (const [errCode, expectedStatus] of [
    ['already_claimed', 409],
    ['run_already_used', 409],
    ['quota_exceeded', 429],
    ['bad_workflow_sha', 403],
  ]) {
    let modelCalled = false;
    const deps = makeDeps({
      coderClaim: async () => ({ ok: false, error: errCode }),
      callModel: async () => {
        modelCalled = true;
        return { ok: true, edits: [] };
      },
    });
    const req = makeRequest('POST', '/coder/claim', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1' },
    });
    const res = await handleCoderRequest(req, baseEnv, deps);
    assert.equal(res.status, expectedStatus);
    assert.deepEqual(await res.json(), { ok: false, error: errCode });
    assert.equal(modelCalled, false);
  }
});

test('422 bad_paths when paths is empty or exceeds 8', async () => {
  const depsEmpty = makeDeps({
    getTaskSpec: async () => ({ ok: true, title: 'T', spec: 'S', paths: [] }),
  });
  const resEmpty = await handleCoderRequest(
    makeRequest('POST', '/coder/claim', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1' },
    }),
    baseEnv,
    depsEmpty
  );
  assert.equal(resEmpty.status, 422);
  assert.deepEqual(await resEmpty.json(), { ok: false, error: 'bad_paths' });

  const depsTooMany = makeDeps({
    getTaskSpec: async () => ({
      ok: true,
      title: 'T',
      spec: 'S',
      paths: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9'],
    }),
  });
  const resTooMany = await handleCoderRequest(
    makeRequest('POST', '/coder/claim', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1' },
    }),
    baseEnv,
    depsTooMany
  );
  assert.equal(resTooMany.status, 422);
  assert.deepEqual(await resTooMany.json(), { ok: false, error: 'bad_paths' });
});

test('model failure after successful claim returns error and does not call coderResult', async () => {
  let resultCalled = false;
  const deps = makeDeps({
    callModel: async () => ({ ok: false, error: 'network_error' }),
    coderResult: async () => {
      resultCalled = true;
      return { ok: true };
    },
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'model_network_error' });
  assert.equal(resultCalled, false);
});

test('model_quota returns 429 with retryAfterSec when provided', async () => {
  const deps = makeDeps({
    callModel: async () => ({ ok: false, error: 'model_quota', retryAfterSec: 120 }),
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { ok: false, error: 'model_quota', retryAfterSec: 120 });
});

test('422 when validateEdits fails', async () => {
  const deps = makeDeps({
    validateEdits: () => ({ ok: false, error: 'old_text_not_found' }),
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { ok: false, error: 'old_text_not_found' });
});

test('200 success on POST /coder/claim returns task_id, edits, and summary', async () => {
  const edits = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }];
  const summary = [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }];
  const deps = makeDeps({
    callModel: async () => ({ ok: true, edits }),
    validateEdits: () => ({ ok: true, files: { 'docs/a.md': 'hello bar' }, summary }),
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    task_id: 't_1',
    edits,
    summary,
  });
});

test('POST /coder/result success (200), already_recorded (409), and other failure (403)', async () => {
  let capturedResultArg = null;
  const resultPayload = {
    branch: 'bs/t_1',
    diff_stat: '1 file changed',
    tests_exit_code: 0,
    log_sha256: 'b'.repeat(64),
  };

  const depsOk = makeDeps({
    coderResult: async (arg) => {
      capturedResultArg = arg;
      return { ok: true };
    },
  });
  const resOk = await handleCoderRequest(
    makeRequest('POST', '/coder/result', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1', result: resultPayload },
    }),
    baseEnv,
    depsOk
  );
  assert.equal(resOk.status, 200);
  assert.deepEqual(await resOk.json(), { ok: true });
  assert.deepEqual(capturedResultArg, {
    task_id: 't_1',
    run_id: '99001',
    result: resultPayload,
    now: '2025-11-28T09:20:00.000Z',
  });

  const depsConflict = makeDeps({
    coderResult: async () => ({ ok: false, error: 'already_recorded' }),
  });
  const resConflict = await handleCoderRequest(
    makeRequest('POST', '/coder/result', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1', result: resultPayload },
    }),
    baseEnv,
    depsConflict
  );
  assert.equal(resConflict.status, 409);
  assert.deepEqual(await resConflict.json(), { ok: false, error: 'already_recorded' });

  const depsForbidden = makeDeps({
    coderResult: async () => ({ ok: false, error: 'run_mismatch' }),
  });
  const resForbidden = await handleCoderRequest(
    makeRequest('POST', '/coder/result', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: { task_id: 't_1', result: resultPayload },
    }),
    baseEnv,
    depsForbidden
  );
  assert.equal(resForbidden.status, 403);
  assert.deepEqual(await resForbidden.json(), { ok: false, error: 'run_mismatch' });
});

test('thrown dependency returns 500 internal_error and never leaks token or env values', async () => {
  const deps = makeDeps({
    coderClaim: async () => {
      throw new Error(`boom ${SECRET_TOKEN} ${baseEnv.CODER_WORKFLOW_SHA}`);
    },
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 500);
  const rawBody = await res.text();
  const parsed = JSON.parse(rawBody);
  assert.deepEqual(parsed, { ok: false, error: 'internal_error' });
  assert.equal(rawBody.includes(SECRET_TOKEN), false);
  assert.equal(rawBody.includes(baseEnv.CODER_WORKFLOW_SHA), false);
  assert.equal(rawBody.includes(baseEnv.WORKER_URL), false);
  assert.equal(rawBody.includes(baseEnv.GH_REPO), false);
});
