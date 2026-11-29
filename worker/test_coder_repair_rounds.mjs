import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CoderState } from './coder_core.js';

const WORKFLOW_SHA = 'a'.repeat(40);
const SHA_A = '1'.repeat(64);
const SHA_B = '2'.repeat(64);
const SHA_C = '3'.repeat(64);
const SHA_D = '4'.repeat(64);
const SHA_PATCH = '5'.repeat(64);
const SHA_LOG = '6'.repeat(64);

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

function setupState() {
  const { db, sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  state.claim(claimArgs());
  state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n2' });
  return { db, state };
}

test('CoderState repair rounds functionality', async (t) => {

  await t.test('1. first repair returns round 2, sets rounds=2 and repair_state reserved; bind sets new edits_sha256 and repair_state bound', () => {
    const { db, state } = setupState();
    const res = state.reserveRepair({
      task_id: 't_1',
      run_id: '777',
      prev_edits_sha256: SHA_A,
      day: '2026-11-28',
      maxPerDay: 5,
      now: 'n3',
    });
    assert.deepEqual(res, { ok: true, round: 2 });

    let row = db.prepare('SELECT rounds, repair_state, edits_sha256 FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 2);
    assert.equal(row.repair_state, 'reserved');
    assert.equal(row.edits_sha256, SHA_A);

    const bindRes = state.bindRepairEdits({
      task_id: 't_1',
      run_id: '777',
      round: 2,
      prev_edits_sha256: SHA_A,
      edits_sha256: SHA_B,
    });
    assert.deepEqual(bindRes, { ok: true });

    row = db.prepare('SELECT rounds, repair_state, edits_sha256 FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 2);
    assert.equal(row.repair_state, 'bound');
    assert.equal(row.edits_sha256, SHA_B);
  });

  await t.test('2. second repair returns round 3; third repair returns repair_cap and rounds stays 3', () => {
    const { db, state } = setupState();

    // Repair 1 (round 2)
    let r1 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(r1, { ok: true, round: 2 });
    state.bindRepairEdits({ task_id: 't_1', run_id: '777', round: 2, prev_edits_sha256: SHA_A, edits_sha256: SHA_B });

    // Repair 2 (round 3)
    let r2 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_B, day: '2026-11-28', maxPerDay: 5, now: 'n4'
    });
    assert.deepEqual(r2, { ok: true, round: 3 });
    state.bindRepairEdits({ task_id: 't_1', run_id: '777', round: 3, prev_edits_sha256: SHA_B, edits_sha256: SHA_C });

    // Repair 3 (should hit cap)
    let r3 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_C, day: '2026-11-28', maxPerDay: 5, now: 'n5'
    });
    assert.deepEqual(r3, { ok: false, error: 'repair_cap' });

    const row = db.prepare('SELECT rounds FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 3);
  });

  await t.test('3. second reserveRepair while one is open returns repair_in_progress and does not change rounds', () => {
    const { db, state } = setupState();
    state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });

    const r2 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n4'
    });
    assert.deepEqual(r2, { ok: false, error: 'repair_in_progress' });

    const row = db.prepare('SELECT rounds FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 2);
  });

  await t.test('4. reserve with a stale prev_edits_sha256 returns stale_edits and consumes nothing', () => {
    const { db, state } = setupState();
    const r = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_B, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(r, { ok: false, error: 'stale_edits' });

    const row = db.prepare('SELECT rounds, repair_state FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 1);
    assert.equal(row.repair_state, 'none');
  });

  await t.test('5. reserve with the wrong run_id returns run_mismatch', () => {
    const { state } = setupState();
    const r = state.reserveRepair({
      task_id: 't_1', run_id: '999', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(r, { ok: false, error: 'run_mismatch' });
  });

  await t.test('6. after releaseRepair the round stays consumed, repair_state failed, edits unchanged, later reserve consumes next round, cap enforced', () => {
    const { db, state } = setupState();

    // Open reservation for round 2
    state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });

    // Release it
    const rel = state.releaseRepair({ task_id: 't_1', run_id: '777', round: 2 });
    assert.deepEqual(rel, { ok: true });

    let row = db.prepare('SELECT rounds, repair_state, edits_sha256 FROM coder_claims WHERE task_id = ?').get('t_1');
    assert.equal(row.rounds, 2);
    assert.equal(row.repair_state, 'failed');
    assert.equal(row.edits_sha256, SHA_A);

    // Next reserve (round 3)
    let r2 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n4'
    });
    assert.deepEqual(r2, { ok: true, round: 3 });
    state.releaseRepair({ task_id: 't_1', run_id: '777', round: 3 });

    // Third attempt should hit repair_cap even though previous ones failed
    let r3 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n5'
    });
    assert.deepEqual(r3, { ok: false, error: 'repair_cap' });
  });

  await t.test('7. bindRepairEdits error cases', () => {
    const { state } = setupState();
    state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });

    // Wrong round
    const rWrongRound = state.bindRepairEdits({
      task_id: 't_1', run_id: '777', round: 3, prev_edits_sha256: SHA_A, edits_sha256: SHA_B
    });
    assert.deepEqual(rWrongRound, { ok: false, error: 'round_mismatch' });

    // Stale prev sha
    const rStaleSha = state.bindRepairEdits({
      task_id: 't_1', run_id: '777', round: 2, prev_edits_sha256: SHA_B, edits_sha256: SHA_B
    });
    assert.deepEqual(rStaleSha, { ok: false, error: 'stale_edits' });

    // Successful bind
    state.bindRepairEdits({
      task_id: 't_1', run_id: '777', round: 2, prev_edits_sha256: SHA_A, edits_sha256: SHA_B
    });

    // Replaying a successful bind (nothing reserved anymore)
    const rReplay = state.bindRepairEdits({
      task_id: 't_1', run_id: '777', round: 2, prev_edits_sha256: SHA_A, edits_sha256: SHA_C
    });
    assert.deepEqual(rReplay, { ok: false, error: 'not_reserved' });
  });

  await t.test('8. recordResult requires new edits_sha256 after repair', () => {
    const { state } = setupState();
    state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    state.bindRepairEdits({
      task_id: 't_1', run_id: '777', round: 2, prev_edits_sha256: SHA_A, edits_sha256: SHA_B
    });

    // Old sha fails
    const resOld = state.recordResult({
      task_id: 't_1',
      run_id: '777',
      result: validBoundResult({ edits_sha256: SHA_A })
    });
    assert.deepEqual(resOld, { ok: false, error: 'edits_mismatch' });

    // New sha succeeds
    const resNew = state.recordResult({
      task_id: 't_1',
      run_id: '777',
      result: validBoundResult({ edits_sha256: SHA_B })
    });
    assert.deepEqual(resNew, { ok: true });
  });

  await t.test('9. once a result is recorded, reserveRepair returns already_recorded', () => {
    const { state } = setupState();
    state.recordResult({
      task_id: 't_1',
      run_id: '777',
      result: validBoundResult({ edits_sha256: SHA_A })
    });

    const res = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(res, { ok: false, error: 'already_recorded' });
  });

  await t.test('10. quota limits and increments', () => {
    const { db, state } = setupState();

    // Claim already consumed 1 quota on 2026-11-28. Let maxPerDay = 1.
    const res = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 1, now: 'n3'
    });
    assert.deepEqual(res, { ok: false, error: 'quota_exceeded' });

    // Check quota table has count = 1
    const qRow = db.prepare('SELECT calls FROM coder_quota WHERE day = ?').get('2026-11-28');
    assert.equal(qRow.calls, 1);

    // Now reserve with maxPerDay = 2 should succeed and increment quota to 2
    const res2 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 2, now: 'n4'
    });
    assert.deepEqual(res2, { ok: true, round: 2 });

    const qRow2 = db.prepare('SELECT calls FROM coder_quota WHERE day = ?').get('2026-11-28');
    assert.equal(qRow2.calls, 2);
  });

  await t.test('11. two reserveRepair calls in sequence with same prev sha returns repair_in_progress on second', () => {
    const { state } = setupState();
    const r1 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(r1, { ok: true, round: 2 });

    const r2 = state.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n4'
    });
    assert.deepEqual(r2, { ok: false, error: 'repair_in_progress' });
  });

  await t.test('12. migration of old schema db and idempotent CoderState construction', () => {
    const { db, sql, txn } = makeDb();
    // Manually create old schema coder_claims and coder_quota without rounds/repair_state
    db.exec(`
      CREATE TABLE coder_quota (
        day TEXT PRIMARY KEY,
        calls INTEGER NOT NULL
      );
      CREATE TABLE coder_claims (
        task_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        edits_sha256 TEXT
      );
    `);
    db.prepare('INSERT INTO coder_quota (day, calls) VALUES (?, ?)').run('2026-11-28', 1);
    db.prepare('INSERT INTO coder_claims (task_id, run_id, state, claimed_at, edits_sha256) VALUES (?, ?, ?, ?, ?)').run('t_1', '777', 'edits_bound', 'n', SHA_A);

    // Constructing CoderState should migrate without error
    const state1 = new CoderState(sql, txn, { requireBinding: true });
    // Constructing a second time should be idempotent and not throw
    const state2 = new CoderState(sql, txn, { requireBinding: true });

    // Verify we can reserve repair now
    const res = state2.reserveRepair({
      task_id: 't_1', run_id: '777', prev_edits_sha256: SHA_A, day: '2026-11-28', maxPerDay: 5, now: 'n3'
    });
    assert.deepEqual(res, { ok: true, round: 2 });
  });

});
