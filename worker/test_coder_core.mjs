import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CoderState } from './coder_core.js';

const VALID_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const LOG_SHA = 'a'.repeat(64);

let idemCounter = 0;

function createRealDb() {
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

  const insertTask = ({
    id,
    kind = 'coder_change',
    status = 'dispatched',
    run_id = '777',
    history = [],
    idem_key,
    token_hash = null,
    workflow = 'coder.yml',
    rowStatus,
  }) => {
    const taskJson = JSON.stringify({
      id,
      kind,
      status,
      run_id,
      history,
    });
    const key = idem_key ?? `idem_${id}_${++idemCounter}`;
    const colStatus = rowStatus ?? status;
    db.prepare(
      'INSERT INTO tasks (id, idem_key, token_hash, status, workflow, json) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, key, token_hash, colStatus, workflow, taskJson);
  };

  return { db, sql, txn, insertTask };
}

function makeClaims(overrides = {}) {
  return {
    run_id: '777',
    job_workflow_sha: VALID_SHA,
    actor: 'octocat',
    repository: 'org/repo',
    ...overrides,
  };
}

test('real schema columns only: claim succeeds without referencing nonexistent task columns', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 't_real_schema', kind: 'coder_change', status: 'dispatched', run_id: '777' });
  const state = new CoderState(sql, txn);

  const res = state.claim({
    task_id: 't_real_schema',
    claims: makeClaims({ run_id: '777' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.claim, {
    task_id: 't_real_schema',
    run_id: '777',
    workflow_sha: VALID_SHA,
    claimed_at: '2026-11-28T10:00:00.000Z',
  });
});

test('internal_error when sql.exec throws unexpectedly', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 't_boom', kind: 'coder_change', status: 'dispatched', run_id: '777' });
  const state = new CoderState(sql, txn);

  const brokenSql = {
    exec() {
      throw new Error('simulated sqlite I/O failure');
    },
  };

  const resClaim = state.claim.call(
    { sql: brokenSql, txn: (fn) => fn() },
    {
      task_id: 't_boom',
      claims: makeClaims({ run_id: '777' }),
      expectedWorkflowSha: VALID_SHA,
      now: '2026-11-28T10:00:00.000Z',
      day: '2026-11-28',
      maxPerDay: 5,
    }
  );
  assert.deepEqual(resClaim, { ok: false, error: 'internal_error' });

  const resRecord = state.recordResult.call(
    { sql: brokenSql, txn: (fn) => fn() },
    {
      task_id: 't_boom',
      run_id: '777',
      result: {
        branch: 'bs/t_boom',
        diff_stat: '1 file',
        tests_exit_code: 0,
        log_sha256: LOG_SHA,
      },
    }
  );
  assert.deepEqual(resRecord, { ok: false, error: 'internal_error' });
});

test('claim error: bad_input on invalid task_id', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: '../bad id!',
    claims: makeClaims(),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: bad_input on non-object claims', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'task_1',
    claims: null,
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: bad_input on empty run_id', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'task_1',
    claims: makeClaims({ run_id: '' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: bad_input on invalid expectedWorkflowSha', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'task_1',
    claims: makeClaims(),
    expectedWorkflowSha: VALID_SHA.toUpperCase(),
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: bad_input on invalid day format', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'task_1',
    claims: makeClaims(),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026/11/28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: bad_input on non-positive maxPerDay', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'task_1',
    claims: makeClaims(),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 0,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_input' });
});

test('claim error: not_found when task does not exist', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 'missing_task',
    claims: makeClaims(),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'not_found' });
});

test('claim error: bad_kind when task.kind in json is not coder_change', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_doc',
    kind: 'docs_only',
    status: 'dispatched',
    run_id: '9001',
    history: [],
  });
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 't_doc',
    claims: makeClaims({ run_id: '9001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'bad_kind' });
});

test('claim error: not_dispatched when task.status in json is not dispatched', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_pending',
    kind: 'coder_change',
    status: 'approved',
    run_id: '9001',
    history: [],
    rowStatus: 'dispatched',
  });
  const state = new CoderState(sql, txn);
  const res = state.claim({
    task_id: 't_pending',
    claims: makeClaims({ run_id: '9001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(res, { ok: false, error: 'not_dispatched' });
});

test('claim error: run_not_associated when task.run_id in json is null or mismatches', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_null_run',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: null,
    history: [],
  });
  insertTask({
    id: 't_other_run',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '1111',
    history: [],
  });
  const state = new CoderState(sql, txn);

  const r1 = state.claim({
    task_id: 't_null_run',
    claims: makeClaims({ run_id: '9001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(r1, { ok: false, error: 'run_not_associated' });

  const r2 = state.claim({
    task_id: 't_other_run',
    claims: makeClaims({ run_id: '9001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(r2, { ok: false, error: 'run_not_associated' });
});

test('claim error: bad_workflow_sha on mismatch or case mismatch', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_sha',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '9001',
    history: [],
  });
  const state = new CoderState(sql, txn);

  const r1 = state.claim({
    task_id: 't_sha',
    claims: makeClaims({ run_id: '9001', job_workflow_sha: OTHER_SHA }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(r1, { ok: false, error: 'bad_workflow_sha' });

  const r2 = state.claim({
    task_id: 't_sha',
    claims: makeClaims({ run_id: '9001', job_workflow_sha: VALID_SHA.toUpperCase() }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });
  assert.deepEqual(r2, { ok: false, error: 'bad_workflow_sha' });
});

test('claim success path and getClaim', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_ok',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '5555',
    history: [],
  });
  const state = new CoderState(sql, txn);

  const res = state.claim({
    task_id: 't_ok',
    claims: makeClaims({ run_id: '5555', job_workflow_sha: VALID_SHA, actor: 'dev-bot' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T12:30:00.000Z',
    day: '2026-11-28',
    maxPerDay: 10,
  });

  assert.deepEqual(res, {
    ok: true,
    claim: {
      task_id: 't_ok',
      run_id: '5555',
      workflow_sha: VALID_SHA,
      claimed_at: '2026-11-28T12:30:00.000Z',
    },
  });

  assert.deepEqual(state.getClaim('t_ok'), {
    task_id: 't_ok',
    run_id: '5555',
    workflow_sha: VALID_SHA,
    actor: 'dev-bot',
    claimed_at: '2026-11-28T12:30:00.000Z',
    state: 'claimed',
    result: null,
    edits_sha256: null,
  });
  assert.equal(state.quotaUsed('2026-11-28'), 1);
});

test('single-use: second claim for same task and same run returns already_claimed', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_once',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '7777',
    history: [],
  });
  const state = new CoderState(sql, txn);

  const first = state.claim({
    task_id: 't_once',
    claims: makeClaims({ run_id: '7777' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 10,
  });
  assert.equal(first.ok, true);

  const second = state.claim({
    task_id: 't_once',
    claims: makeClaims({ run_id: '7777' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:01:00.000Z',
    day: '2026-11-28',
    maxPerDay: 10,
  });
  assert.deepEqual(second, { ok: false, error: 'already_claimed' });
});

test('single-use: second task with same run_id returns run_already_used', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({
    id: 't_first',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '8888',
    history: [],
  });
  insertTask({
    id: 't_second',
    kind: 'coder_change',
    status: 'dispatched',
    run_id: '8888',
    history: [],
  });
  const state = new CoderState(sql, txn);

  const first = state.claim({
    task_id: 't_first',
    claims: makeClaims({ run_id: '8888' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 10,
  });
  assert.equal(first.ok, true);

  const second = state.claim({
    task_id: 't_second',
    claims: makeClaims({ run_id: '8888' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:01:00.000Z',
    day: '2026-11-28',
    maxPerDay: 10,
  });
  assert.deepEqual(second, { ok: false, error: 'run_already_used' });
});

test('quota boundary: maxPerDay 2 allows two, third returns quota_exceeded, failed claims do not consume quota', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'q_bad', kind: 'coder_change', status: 'approved', run_id: '900', history: [] });
  insertTask({ id: 'q_1', kind: 'coder_change', status: 'dispatched', run_id: '901', history: [] });
  insertTask({ id: 'q_2', kind: 'coder_change', status: 'dispatched', run_id: '902', history: [] });
  insertTask({ id: 'q_3', kind: 'coder_change', status: 'dispatched', run_id: '903', history: [] });

  const state = new CoderState(sql, txn);

  const failed = state.claim({
    task_id: 'q_bad',
    claims: makeClaims({ run_id: '900' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 2,
  });
  assert.deepEqual(failed, { ok: false, error: 'not_dispatched' });
  assert.equal(state.quotaUsed('2026-11-28'), 0);

  const c1 = state.claim({
    task_id: 'q_1',
    claims: makeClaims({ run_id: '901' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:01:00.000Z',
    day: '2026-11-28',
    maxPerDay: 2,
  });
  assert.equal(c1.ok, true);
  assert.equal(state.quotaUsed('2026-11-28'), 1);

  const c2 = state.claim({
    task_id: 'q_2',
    claims: makeClaims({ run_id: '902' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:02:00.000Z',
    day: '2026-11-28',
    maxPerDay: 2,
  });
  assert.equal(c2.ok, true);
  assert.equal(state.quotaUsed('2026-11-28'), 2);

  const c3 = state.claim({
    task_id: 'q_3',
    claims: makeClaims({ run_id: '903' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:03:00.000Z',
    day: '2026-11-28',
    maxPerDay: 2,
  });
  assert.deepEqual(c3, { ok: false, error: 'quota_exceeded' });
  assert.equal(state.quotaUsed('2026-11-28'), 2);
});

test('day rollover resets quota for new day', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'd_1', kind: 'coder_change', status: 'dispatched', run_id: '1001', history: [] });
  insertTask({ id: 'd_2', kind: 'coder_change', status: 'dispatched', run_id: '1002', history: [] });

  const state = new CoderState(sql, txn);

  const r1 = state.claim({
    task_id: 'd_1',
    claims: makeClaims({ run_id: '1001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T23:59:00.000Z',
    day: '2026-11-28',
    maxPerDay: 1,
  });
  assert.equal(r1.ok, true);
  assert.equal(state.quotaUsed('2026-11-28'), 1);
  assert.equal(state.quotaUsed('2026-11-29'), 0);

  const r2 = state.claim({
    task_id: 'd_2',
    claims: makeClaims({ run_id: '1002' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-29T00:01:00.000Z',
    day: '2026-11-29',
    maxPerDay: 1,
  });
  assert.equal(r2.ok, true);
  assert.equal(state.quotaUsed('2026-11-29'), 1);
});

test('atomicity: claim failing on quota leaves no claim row', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'a_1', kind: 'coder_change', status: 'dispatched', run_id: '2001', history: [] });
  insertTask({ id: 'a_2', kind: 'coder_change', status: 'dispatched', run_id: '2002', history: [] });

  const state = new CoderState(sql, txn);
  assert.equal(
    state.claim({
      task_id: 'a_1',
      claims: makeClaims({ run_id: '2001' }),
      expectedWorkflowSha: VALID_SHA,
      now: '2026-11-28T10:00:00.000Z',
      day: '2026-11-28',
      maxPerDay: 1,
    }).ok,
    true
  );

  const failed = state.claim({
    task_id: 'a_2',
    claims: makeClaims({ run_id: '2002' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:01:00.000Z',
    day: '2026-11-28',
    maxPerDay: 1,
  });

  assert.deepEqual(failed, { ok: false, error: 'quota_exceeded' });
  assert.equal(state.getClaim('a_2'), null);
});

test('recordResult error: bad_input', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  assert.deepEqual(
    state.recordResult({
      task_id: 'bad task',
      run_id: '9001',
      result: {
        branch: 'bs/bad task',
        diff_stat: '1 file changed',
        tests_exit_code: 0,
        log_sha256: LOG_SHA,
      },
    }),
    { ok: false, error: 'bad_input' }
  );
});

test('recordResult error: no_claim', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);
  assert.deepEqual(
    state.recordResult({
      task_id: 'unclaimed_task',
      run_id: '9001',
      result: {
        branch: 'bs/unclaimed_task',
        diff_stat: '1 file changed',
        tests_exit_code: 0,
        log_sha256: LOG_SHA,
      },
    }),
    { ok: false, error: 'no_claim' }
  );
});

test('recordResult error: run_mismatch', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'rm_1', kind: 'coder_change', status: 'dispatched', run_id: '3001', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'rm_1',
    claims: makeClaims({ run_id: '3001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const res = state.recordResult({
    task_id: 'rm_1',
    run_id: 'wrong_run',
    result: {
      branch: 'bs/rm_1',
      diff_stat: '1 file changed',
      tests_exit_code: 0,
      log_sha256: LOG_SHA,
    },
  });
  assert.deepEqual(res, { ok: false, error: 'run_mismatch' });
});

test('recordResult success then already_recorded on second call', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'rec_1', kind: 'coder_change', status: 'dispatched', run_id: '4001', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'rec_1',
    claims: makeClaims({ run_id: '4001' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const validResult = {
    branch: 'bs/rec_1',
    diff_stat: '2 files changed, 10 insertions(+)',
    tests_exit_code: 0,
    log_sha256: LOG_SHA,
  };

  const first = state.recordResult({
    task_id: 'rec_1',
    run_id: '4001',
    result: validResult,
    now: '2026-11-28T10:05:00.000Z',
  });
  assert.deepEqual(first, { ok: true });

  const claimAfter = state.getClaim('rec_1');
  assert.equal(claimAfter.state, 'result_recorded');
  assert.deepEqual(claimAfter.result, validResult);

  const second = state.recordResult({
    task_id: 'rec_1',
    run_id: '4001',
    result: validResult,
    now: '2026-11-28T10:06:00.000Z',
  });
  assert.deepEqual(second, { ok: false, error: 'already_recorded' });
});

test('bad_result variant: extra key rejected', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'br_extra', kind: 'coder_change', status: 'dispatched', run_id: '4101', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'br_extra',
    claims: makeClaims({ run_id: '4101' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const res = state.recordResult({
    task_id: 'br_extra',
    run_id: '4101',
    result: {
      branch: 'bs/br_extra',
      diff_stat: 'ok',
      tests_exit_code: 0,
      log_sha256: LOG_SHA,
      extra_field: 'not allowed',
    },
  });
  assert.deepEqual(res, { ok: false, error: 'bad_result' });
});

test('bad_result variant: branch not equal to bs/<task_id>', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'br_branch', kind: 'coder_change', status: 'dispatched', run_id: '4102', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'br_branch',
    claims: makeClaims({ run_id: '4102' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const res = state.recordResult({
    task_id: 'br_branch',
    run_id: '4102',
    result: {
      branch: 'bs/other_task',
      diff_stat: 'ok',
      tests_exit_code: 0,
      log_sha256: LOG_SHA,
    },
  });
  assert.deepEqual(res, { ok: false, error: 'bad_result' });
});

test('bad_result variant: invalid log_sha256 hash', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'br_hash', kind: 'coder_change', status: 'dispatched', run_id: '4103', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'br_hash',
    claims: makeClaims({ run_id: '4103' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const res = state.recordResult({
    task_id: 'br_hash',
    run_id: '4103',
    result: {
      branch: 'bs/br_hash',
      diff_stat: 'ok',
      tests_exit_code: 0,
      log_sha256: 'not-a-valid-sha256',
    },
  });
  assert.deepEqual(res, { ok: false, error: 'bad_result' });
});

test('bad_result variant: non-integer tests_exit_code', () => {
  const { sql, txn, insertTask } = createRealDb();
  insertTask({ id: 'br_code', kind: 'coder_change', status: 'dispatched', run_id: '4104', history: [] });
  const state = new CoderState(sql, txn);
  state.claim({
    task_id: 'br_code',
    claims: makeClaims({ run_id: '4104' }),
    expectedWorkflowSha: VALID_SHA,
    now: '2026-11-28T10:00:00.000Z',
    day: '2026-11-28',
    maxPerDay: 5,
  });

  const res = state.recordResult({
    task_id: 'br_code',
    run_id: '4104',
    result: {
      branch: 'bs/br_code',
      diff_stat: 'ok',
      tests_exit_code: 1.5,
      log_sha256: LOG_SHA,
    },
  });
  assert.deepEqual(res, { ok: false, error: 'bad_result' });
});

test('bad_input fuzz of 50 garbage values never throws', () => {
  const { sql, txn } = createRealDb();
  const state = new CoderState(sql, txn);

  const garbageValues = [
    undefined,
    null,
    0,
    1,
    -1,
    NaN,
    Infinity,
    true,
    false,
    '',
    'garbage',
    [],
    {},
    { task_id: null },
    { task_id: '' },
    { task_id: 'a'.repeat(81), claims: makeClaims(), expectedWorkflowSha: VALID_SHA, day: '2026-11-28', maxPerDay: 1 },
    { task_id: 't1', claims: [], expectedWorkflowSha: VALID_SHA, day: '2026-11-28', maxPerDay: 1 },
    { task_id: 't1', claims: { run_id: 123 }, expectedWorkflowSha: VALID_SHA, day: '2026-11-28', maxPerDay: 1 },
    { task_id: 't1', claims: makeClaims(), expectedWorkflowSha: 'short', day: '2026-11-28', maxPerDay: 1 },
    { task_id: 't1', claims: makeClaims(), expectedWorkflowSha: VALID_SHA, day: '2026-13-45', maxPerDay: 1 },
    { task_id: 't1', claims: makeClaims(), expectedWorkflowSha: VALID_SHA, day: '2026-11-28', maxPerDay: -5 },
    { task_id: 't1', claims: makeClaims(), expectedWorkflowSha: VALID_SHA, day: '2026-11-28', maxPerDay: 2.5 },
  ];

  for (let i = 0; i < 50; i++) {
    const val =
      i < garbageValues.length
        ? garbageValues[i]
        : {
            task_id: i % 2 === 0 ? `bad_${i}` : null,
            claims: i % 3 === 0 ? 'bad_claims' : { run_id: i % 4 === 0 ? '' : `run_${i}` },
            expectedWorkflowSha: i % 5 === 0 ? 'xyz' : VALID_SHA,
            day: i % 6 === 0 ? 'invalid-day' : '2026-11-28',
            maxPerDay: i % 7 === 0 ? 0 : 5,
          };

    const claimOut = state.claim(val);
    assert.equal(typeof claimOut, 'object');
    assert.notEqual(claimOut, null);
    assert.equal(claimOut.ok, false);
    assert.equal(typeof claimOut.error, 'string');

    const recOut = state.recordResult(val);
    assert.equal(typeof recOut, 'object');
    assert.notEqual(recOut, null);
    assert.equal(recOut.ok, false);
    assert.equal(typeof recOut.error, 'string');
  }
});
