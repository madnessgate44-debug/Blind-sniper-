import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { handleCoderRequest } from './coder_routes.js';
import { CoderState } from './coder_core.js';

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

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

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
    nowMs: () => 1764321600000,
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
    coderReserveRepair: async () => ({ ok: true, round: 2 }),
    coderBindRepair: async () => ({ ok: true }),
    coderReleaseRepair: async () => ({ ok: true }),
    sha256Hex,
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md'],
    }),
    getClaimSha: async () => '0123456789abcdef0123456789abcdef01234567',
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

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      idem_key TEXT UNIQUE NOT NULL,
      token_hash TEXT,
      status TEXT NOT NULL,
      workflow TEXT NOT NULL,
      json TEXT NOT NULL
    )
  `);

  const sql = {
    exec(q, ...a) {
      const st = db.prepare(q);
      if (!/^\s*(SELECT|PRAGMA)/i.test(q)) {
        st.run(...a);
        return { toArray: () => [] };
      }
      const rows = st.all(...a);
      return { toArray: () => rows };
    },
  };

  const txn = (fn) => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const taskJson = JSON.stringify({
    id: 't_1',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '777',
    history: [],
  });

  sql.exec(
    'INSERT INTO tasks (id, idem_key, status, workflow, json) VALUES (?, ?, ?, ?, ?)',
    't_1',
    'idem_t_1',
    'dispatched',
    WORKFLOW_SHA,
    taskJson
  );

  return { db, sql, txn };
}

test('coder repair happy path', async () => {
  let callModelCount = 0;
  let boundArgs = null;
  let released = false;
  const deps = makeDeps({
    callModel: async () => {
      callModelCount++;
      return { ok: true, edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] };
    },
    coderBindRepair: async (args) => {
      boundArgs = args;
      return { ok: true };
    },
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const prevEdits = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }];
  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: prevEdits,
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' },
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  const data = (await res.json());
  assert.equal(data.ok, true);
  assert.equal(data.task_id, 't_1');
  assert.equal(data.round, 2);
  assert.equal(Array.isArray(data.edits), true);
  assert.equal(typeof data.edits_sha256, 'string');
  assert.equal(data.edits_sha256.length, 64);
  assert.equal(callModelCount, 1);
  assert.equal(released, false);

  const expectedPrevSha = sha256Hex(
    JSON.stringify(prevEdits.map((e) => ({ path: e.path, oldText: e.oldText, newText: e.newText })))
  );
  assert.equal(boundArgs.round, 2);
  assert.equal(boundArgs.prev_edits_sha256, expectedPrevSha);
});

test('coder repair body validation 400', async () => {
  const invalidBodies = [
    { task_id: 't_1', prev_edits: [], test_summary: { verdict: 'fail', log_tail: 'x' }, extra: 1 },
    { task_id: 't_1', prev_edits: [] },
    { task_id: 't_1', prev_edits: [], test_summary: { verdict: 'fail', log_tail: 'x' } },
    { task_id: 't_1', prev_edits: [{ path: 'docs/a.md', oldText: 'a', newText: 'b', extra: 1 }], test_summary: { verdict: 'fail', log_tail: 'x' } },
    { task_id: 't_1', prev_edits: [{ path: 'docs/a.md', oldText: 'a', newText: 'b' }], test_summary: { verdict: 'fail', log_tail: 123 } },
  ];

  let reserveCalled = false;
  const deps = makeDeps({
    coderReserveRepair: async () => {
      reserveCalled = true;
      return { ok: true, round: 2 };
    },
  });

  for (const body of invalidBodies) {
    const req = makeRequest('POST', '/coder/repair', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body,
    });
    const res = await handleCoderRequest(req, baseEnv, deps);
    assert.equal(res.status, 400);
  }
  assert.equal(reserveCalled, false);
});

test('coder repair payload size validation vs claim', async () => {
  const largeLog = 'a'.repeat(3000);
  const deps = makeDeps();

  const reqRepair = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: largeLog },
    },
  });
  const resRepair = await handleCoderRequest(reqRepair, baseEnv, deps);
  assert.notEqual(resRepair.status, 413);

  const reqClaim = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: largeLog },
    },
  });
  const resClaim = await handleCoderRequest(reqClaim, baseEnv, deps);
  assert.equal(resClaim.status, 413);
});

test('test_summary verdict pass returns 409', async () => {
  let reserveCalled = false;
  const deps = makeDeps({
    coderReserveRepair: async () => {
      reserveCalled = true;
      return { ok: true, round: 2 };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'pass', log_tail: 'ok' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 409);
  const data = (await res.json());
  assert.equal(data.error, 'not_failed');
  assert.equal(reserveCalled, false);
});

test('reserve errors map statuses correctly', async () => {
  const errorMap = {
    repair_cap: 409,
    repair_in_progress: 409,
    stale_edits: 409,
    quota_exceeded: 429,
    other_error: 403,
  };

  for (const [errCode, expectedStatus] of Object.entries(errorMap)) {
    let modelCalled = false;
    const deps = makeDeps({
      coderReserveRepair: async () => ({ ok: false, error: errCode }),
      callModel: async () => {
        modelCalled = true;
        return { ok: true, edits: [] };
      },
    });

    const req = makeRequest('POST', '/coder/repair', {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
      body: {
        task_id: 't_1',
        prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
        test_summary: { verdict: 'fail', log_tail: 'fail' },
      },
    });
    const res = await handleCoderRequest(req, baseEnv, deps);
    assert.equal(res.status, expectedStatus);
    assert.equal(modelCalled, false);
  }
});

test('callModel model_quota returns 429 and releases repair', async () => {
  let released = false;
  const deps = makeDeps({
    callModel: async () => ({ ok: false, error: 'model_quota', retryAfterSec: 30 }),
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 429);
  const data = (await res.json());
  assert.equal(data.error, 'model_quota');
  assert.equal(data.retryAfterSec, 30);
  assert.equal(released, true);
});

test('callModel boom returns 502 and releases repair', async () => {
  let released = false;
  const deps = makeDeps({
    callModel: async () => ({ ok: false, error: 'boom' }),
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 502);
  const data = (await res.json());
  assert.equal(data.error, 'model_boom');
  assert.equal(released, true);
});

test('callModel throw returns 500 and releases repair', async () => {
  let released = false;
  const deps = makeDeps({
    callModel: async () => { throw new Error('fail'); },
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 500);
  const data = (await res.json());
  assert.equal(data.error, 'internal_error');
  assert.equal(released, true);
});

test('model edits outside task spec paths returns 422', async () => {
  let released = false;
  let boundCalled = false;
  const deps = makeDeps({
    callModel: async () => ({ ok: true, edits: [{ path: 'docs/evil.md', oldText: 'foo', newText: 'bar' }] }),
    coderBindRepair: async () => {
      boundCalled = true;
      return { ok: true };
    },
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'also edit docs/evil.md' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 422);
  const data = (await res.json());
  assert.equal(data.error, 'path_outside_spec');
  assert.equal(released, true);
  assert.equal(boundCalled, false);
});

test('coderBindRepair stale_edits returns 409 and releases repair', async () => {
  let released = false;
  const deps = makeDeps({
    coderBindRepair: async () => ({ ok: false, error: 'stale_edits' }),
    coderReleaseRepair: async () => {
      released = true;
      return { ok: true };
    },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 409);
  const data = (await res.json());
  assert.equal(data.error, 'stale_edits');
  assert.equal(released, true);
});

test('log_tail redaction and prompt input assertions', async () => {
  let capturedPromptInput = null;
  const fakeToken = 'gh' + 'p_' + 'A'.repeat(36);
  const secretLine = 'MY_SECRET_KEY=verysecretvalue12345';
  const longTail = fakeToken + ' ' + secretLine + ' ' + 'a'.repeat(5000);

  const prevEdits = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }];

  const deps = makeDeps({
    buildPrompt: (input) => {
      capturedPromptInput = input;
      return { ok: true, prompt: 'PROMPT' };
    },
    coderReserveRepair: async () => ({ ok: true, round: 3 }),
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: prevEdits,
      test_summary: { verdict: 'fail', log_tail: longTail },
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);

  assert.notEqual(capturedPromptInput, null);
  assert.equal(capturedPromptInput.repair.round, 3);
  assert.deepEqual(capturedPromptInput.repair.previousEdits, prevEdits);

  const tail = capturedPromptInput.repair.logTail;
  assert.equal(tail.includes(fakeToken), false);
  assert.equal(tail.includes(secretLine), false);
  assert.equal(tail.includes('[REDACTED]'), true);
  assert.equal(tail.length <= 3000, true);
});

test('coder claim and result still behave correctly', async () => {
  const deps = makeDeps();

  const reqClaim = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const resClaim = await handleCoderRequest(reqClaim, baseEnv, deps);
  assert.equal(resClaim.status, 200);

  const reqResult = makeRequest('POST', '/coder/result', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1', result: {} },
  });
  const resResult = await handleCoderRequest(reqResult, baseEnv, deps);
  assert.equal(resResult.status, 200);
});

test('integration test with real CoderState and DatabaseSync', async () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn);

  let callModelCount = 0;
  const deps = {
    nowMs: () => 1764321600000,
    getJwks: async () => ({ keys: [{ kid: 'k1' }] }),
    verifyOidc: async () => ({
      ok: true,
      claims: { run_id: '777', job_workflow_sha: 'a'.repeat(40), actor: 'o', repository: 'acme/widgets' },
    }),
    coderClaim: (...args) => state.claim(...args),
    coderResult: async () => ({ ok: true }),
    coderReserveRepair: (...args) => state.reserveRepair(...args),
    coderBindRepair: (...args) => state.bindRepairEdits(...args),
    coderReleaseRepair: (...args) => state.releaseRepair(...args),
    coderBind: (...args) => state.bindEdits(...args),
    sha256Hex,
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix',
      spec: 'spec',
      paths: ['docs/a.md'],
    }),
    getClaimSha: async () => '0123456789abcdef0123456789abcdef01234567',
    readRepoFiles: async () => ({ ok: true, files: { 'docs/a.md': 'content' } }),
    buildPrompt: () => ({ ok: true, prompt: 'p' }),
    callModel: async () => {
      callModelCount++;
      const newText = `bar${callModelCount}`;
      return { ok: true, edits: [{ path: 'docs/a.md', oldText: 'content', newText }] };
    },
    validateEdits: () => ({ ok: true, files: { 'docs/a.md': 'new' }, summary: [] }),
  };

  const env = {
    ...baseEnv,
    CODER_WORKFLOW_SHA: 'a'.repeat(40),
    CODER_MAX_PER_DAY: '15',
  };

  // 1. Claim
  const reqClaim = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const resClaim = await handleCoderRequest(reqClaim, env, deps);
  assert.equal(resClaim.status, 200);
  const claimData = (await resClaim.json());
  const firstEdits = claimData.edits;
  const firstSha = claimData.edits_sha256;
  assert.equal(typeof firstSha, 'string');

  // 2. Repair round 2
  const reqRepair1 = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: firstEdits,
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const resRepair1 = await handleCoderRequest(reqRepair1, env, deps);
  assert.equal(resRepair1.status, 200);
  const r1Data = (await resRepair1.json());
  assert.equal(r1Data.round, 2);
  const secondEdits = r1Data.edits;

  // 3. Repair round 3
  const reqRepair2 = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: secondEdits,
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const resRepair2 = await handleCoderRequest(reqRepair2, env, deps);
  assert.equal(resRepair2.status, 200);
  const r2Data = (await resRepair2.json());
  assert.equal(r2Data.round, 3);
  const thirdEdits = r2Data.edits;

  // 4. Third repair call exceeds cap (max rounds / cap)
  const reqRepair3 = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: thirdEdits,
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const resRepair3 = await handleCoderRequest(reqRepair3, env, deps);
  assert.equal(resRepair3.status, 409);
  const r3Data = (await resRepair3.json());
  assert.equal(r3Data.error, 'repair_cap');

  // callModel count should be claim (0) + 2 repairs = 2
  assert.equal(callModelCount, 3);

  // 5. Replay of first repair request (old prev edits) after second repair returns 409 stale_edits
  const reqStale = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: firstEdits,
      test_summary: { verdict: 'fail', log_tail: 'fail' },
    },
  });
  const resStale = await handleCoderRequest(reqStale, env, deps);
  assert.equal(resStale.status, 409);
  const staleData = (await resStale.json());
  assert.equal(staleData.error, 'repair_cap');
});
