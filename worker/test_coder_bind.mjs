import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CoderState } from './coder_core.js';
import { handleCoderRequest } from './coder_routes.js';

const WORKFLOW_SHA = 'a'.repeat(40);
const SHA_A = '1'.repeat(64);
const SHA_B = '2'.repeat(64);
const SHA_PATCH = '3'.repeat(64);
const SHA_LOG = '4'.repeat(64);

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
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

  db.prepare(
    'INSERT INTO tasks (id, idem_key, token_hash, status, workflow, json) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('t_1', 'idem_1', null, 'dispatched', 'wf', taskJson);

  return { db, sql, txn };
}

function claimArgs(overrides = {}) {
  return {
    task_id: 't_1',
    claims: { run_id: '777', job_workflow_sha: WORKFLOW_SHA, actor: 'o' },
    expectedWorkflowSha: WORKFLOW_SHA,
    now: 'n',
    day: '2026-11-28',
    maxPerDay: 5,
    ...overrides,
  };
}

function validBoundResult(overrides = {}) {
  return {
    branch: 'bs/t_1',
    diff_stat: '1 file changed, 1 insertion(+)',
    tests_exit_code: 0,
    log_sha256: SHA_LOG,
    edits_sha256: SHA_A,
    patch_sha256: SHA_PATCH,
    ...overrides,
  };
}

test('bindEdits success sets edits_sha256, transitions state to edits_bound, and getClaim returns it', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });

  const claimed = state.claim(claimArgs());
  assert.equal(claimed.ok, true);
  assert.equal(state.getClaim('t_1').edits_sha256, null);

  const bound = state.bindEdits({
    task_id: 't_1',
    run_id: '777',
    edits_sha256: SHA_A,
    now: 'n2',
  });
  assert.deepEqual(bound, { ok: true });

  const row = state.getClaim('t_1');
  assert.equal(row.state, 'edits_bound');
  assert.equal(row.edits_sha256, SHA_A);
});

test('bindEdits error cases: bad_input, no_claim, run_mismatch, internal_error', () => {
  // bad_input
  {
    const { sql, txn } = makeDb();
    const state = new CoderState(sql, txn, { requireBinding: true });
    assert.deepEqual(
      state.bindEdits({ task_id: 'bad id!', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
      { ok: false, error: 'bad_input' }
    );
    assert.deepEqual(
      state.bindEdits({ task_id: 't_1', run_id: '', edits_sha256: SHA_A, now: 'n' }),
      { ok: false, error: 'bad_input' }
    );
    assert.deepEqual(
      state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: 'not-hex', now: 'n' }),
      { ok: false, error: 'bad_input' }
    );
    assert.deepEqual(
      state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: 'A'.repeat(64), now: 'n' }),
      { ok: false, error: 'bad_input' }
    );
  }

  // no_claim
  {
    const { sql, txn } = makeDb();
    const state = new CoderState(sql, txn, { requireBinding: true });
    assert.deepEqual(
      state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
      { ok: false, error: 'no_claim' }
    );
  }

  // run_mismatch
  {
    const { sql, txn } = makeDb();
    const state = new CoderState(sql, txn, { requireBinding: true });
    assert.equal(state.claim(claimArgs()).ok, true);
    assert.deepEqual(
      state.bindEdits({ task_id: 't_1', run_id: '999', edits_sha256: SHA_A, now: 'n' }),
      { ok: false, error: 'run_mismatch' }
    );
  }

  // internal_error
  {
    const { sql, txn } = makeDb();
    const state = new CoderState(sql, txn, { requireBinding: true });
    assert.equal(state.claim(claimArgs()).ok, true);
    const brokenSql = {
      exec() {
        throw new Error('db boom');
      },
    };
    const brokenState = new CoderState(sql, txn, { requireBinding: true });
    brokenState.sql = brokenSql;
    assert.deepEqual(
      brokenState.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
      { ok: false, error: 'internal_error' }
    );
  }
});

test('double bind returns already_bound', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  assert.equal(state.claim(claimArgs()).ok, true);

  assert.deepEqual(
    state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
    { ok: true }
  );
  assert.deepEqual(
    state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_B, now: 'n' }),
    { ok: false, error: 'already_bound' }
  );
});

test('requireBinding true: recordResult before bind => not_bound; different edits_sha256 => edits_mismatch', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  assert.equal(state.claim(claimArgs()).ok, true);

  const beforeBind = state.recordResult({
    task_id: 't_1',
    run_id: '777',
    result: validBoundResult(),
  });
  assert.deepEqual(beforeBind, { ok: false, error: 'not_bound' });

  assert.deepEqual(
    state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
    { ok: true }
  );

  const mismatch = state.recordResult({
    task_id: 't_1',
    run_id: '777',
    result: validBoundResult({ edits_sha256: SHA_B }),
  });
  assert.deepEqual(mismatch, { ok: false, error: 'edits_mismatch' });
});

test('requireBinding true: missing patch_sha256 or extra key => bad_result', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  assert.equal(state.claim(claimArgs()).ok, true);
  assert.deepEqual(
    state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
    { ok: true }
  );

  const missingPatch = validBoundResult();
  delete missingPatch.patch_sha256;
  assert.deepEqual(
    state.recordResult({ task_id: 't_1', run_id: '777', result: missingPatch }),
    { ok: false, error: 'bad_result' }
  );

  const extraKey = { ...validBoundResult(), extra: 'nope' };
  assert.deepEqual(
    state.recordResult({ task_id: 't_1', run_id: '777', result: extraKey }),
    { ok: false, error: 'bad_result' }
  );
});

test('requireBinding true: correct result => ok then already_recorded', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  assert.equal(state.claim(claimArgs()).ok, true);
  assert.deepEqual(
    state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n' }),
    { ok: true }
  );

  const first = state.recordResult({
    task_id: 't_1',
    run_id: '777',
    result: validBoundResult(),
  });
  assert.deepEqual(first, { ok: true });
  assert.equal(state.getClaim('t_1').state, 'result_recorded');

  const second = state.recordResult({
    task_id: 't_1',
    run_id: '777',
    result: validBoundResult(),
  });
  assert.deepEqual(second, { ok: false, error: 'already_recorded' });
});

test('requireBinding false preserves legacy flow', () => {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: false });
  assert.equal(state.claim(claimArgs()).ok, true);

  const rec = state.recordResult({
    task_id: 't_1',
    run_id: '777',
    result: {
      branch: 'bs/t_1',
      diff_stat: '1 file changed',
      tests_exit_code: 0,
      log_sha256: SHA_LOG,
    },
  });
  assert.deepEqual(rec, { ok: true });
  assert.equal(state.getClaim('t_1').state, 'result_recorded');
});

function baseRouteEnv() {
  return {
    WORKER_URL: 'https://worker.example',
    GH_REPO: 'owner/repo',
    GH_OWNER: 'o',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    CODER_MAX_PER_DAY: '5',
  };
}

function baseRouteDeps(overrides = {}) {
  return {
    nowMs: () => Date.UTC(2026, 10, 28, 12, 0, 0),
    getJwks: async () => ({}),
    verifyOidc: async () => ({
      ok: true,
      claims: { run_id: '777', job_workflow_sha: WORKFLOW_SHA, actor: 'o' },
    }),
    coderClaim: async () => ({ ok: true, claim: { workflow_sha: '0123456789abcdef0123456789abcdef01234567' } }),
    getTaskSpec: async () => ({
      ok: true,
      title: 'Title',
      spec: 'Spec',
      paths: ['src/app.js'],
    }),
    getClaimSha: async () => '0123456789abcdef0123456789abcdef01234567',
    readRepoFiles: async () => ({
      ok: true,
      files: { 'src/app.js': 'const x = 1;\n' },
    }),
    buildPrompt: async () => ({ ok: true, prompt: 'prompt' }),
    callModel: async () => ({
      ok: true,
      edits: [
        {
          path: 'src/app.js',
          oldText: 'const x = 1;',
          newText: 'const x = 2;',
          extraField: 'ignored-in-canonical',
        },
      ],
    }),
    validateEdits: async () => ({ ok: true, summary: 'updated x' }),
    sha256Hex: async (s) => sha256Hex(s),
    ...overrides,
  };
}

function claimReq() {
  return new Request('https://worker.example/coder/claim', {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ task_id: 't_1' }),
  });
}

test('routes: coderBind called with args incl. sha256 of canonical JSON and returned on 200', async () => {
  let bindArgs = null;
  const edits = [
    { path: 'src/app.js', oldText: 'const x = 1;', newText: 'const x = 2;', notes: 'x' },
  ];
  const expectedHash = sha256Hex(
    JSON.stringify(edits.map((e) => ({ path: e.path, oldText: e.oldText, newText: e.newText })))
  );

  const deps = baseRouteDeps({
    callModel: async () => ({ ok: true, edits }),
    coderBind: async (args) => {
      bindArgs = args;
      return { ok: true };
    },
  });

  const res = await handleCoderRequest(claimReq(), baseRouteEnv(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.edits_sha256, expectedHash);
  assert.deepEqual(body.edits, edits);
  assert.deepEqual(bindArgs, {
    task_id: 't_1',
    run_id: '777',
    edits_sha256: expectedHash,
    now: '2026-11-28T12:00:00.000Z',
  });
});

test('routes: coderBind failure => 409 and no edits in body', async () => {
  const deps = baseRouteDeps({
    coderBind: async () => ({ ok: false, error: 'already_bound' }),
  });

  const res = await handleCoderRequest(claimReq(), baseRouteEnv(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.deepEqual(body, { ok: false, error: 'already_bound' });
  assert.equal('edits' in body, false);
});

test('routes: absent coderBind preserves existing 200 response without edits_sha256', async () => {
  const deps = baseRouteDeps();
  delete deps.coderBind;

  const res = await handleCoderRequest(claimReq(), baseRouteEnv(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.task_id, 't_1');
  assert.equal('edits_sha256' in body, false);
});
