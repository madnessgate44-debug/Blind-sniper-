import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CoderState } from './coder_core.js';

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

const goodSummary = {verdict:'fail', exit_code:1, tests_ran:12, attested:true, log_tail:'not ok 3 - something\n  expected 1 got 2\n'};

// Helper function to setup state for each test
function setupState() {
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, {requireBinding:true});
  state.claim(claimArgs());
  state.bindEdits({task_id:'t_1', run_id:'777', edits_sha256: SHA_A, now:'n2'});
  return state;
}

test('CoderState.recordResult with test_summary', async (t) => {

  // (1) valid summary is accepted and getClaim(...).result.test_summary deep-equals goodSummary
  await t.test('1. accepts valid test_summary', () => {
    const state = setupState();
    const resultPayload = validBoundResult({ test_summary: goodSummary });
    const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
    assert.deepEqual(recordRes, { ok: true }, 'should accept valid test_summary');
    const claim = state.getClaim('t_1');
    assert.deepEqual(claim.result.test_summary, goodSummary, 'stored test_summary should deep-equal goodSummary');
    assert.equal(claim.state, 'result_recorded', 'state should be completed');
  });

  // (2) result without test_summary is accepted and stored result has no test_summary key
  await t.test('2. accepts result without test_summary', () => {
    const state = setupState();
    const resultPayload = validBoundResult(); // No test_summary
    const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
    assert.deepEqual(recordRes, { ok: true }, 'should accept result without test_summary');
    const claim = state.getClaim('t_1');
    assert.ok(!('test_summary' in claim.result), 'stored result should not have test_summary key');
    assert.equal(claim.state, 'result_recorded', 'state should be completed');
  });

  // (3) rejected with bad_result: various test_summary invalidations
  await t.test('3. rejects invalid test_summary values', async (st) => {

    const testCases = [
      // verdict 'weird'
      { name: 'verdict "weird"', summary: { ...goodSummary, verdict: 'weird' }, expectedError: { ok: false, error: 'bad_result' } },
      // verdict missing
      { name: 'verdict missing', summary: (() => { const s = { ...goodSummary }; delete s.verdict; return s; })(), expectedError: { ok: false, error: 'bad_result' } },
      // extra key inside test_summary
      { name: 'extra key inside test_summary', summary: { ...goodSummary, extra_key: 'oops' }, expectedError: { ok: false, error: 'bad_result' } },
      // exit_code '1' string
      { name: 'exit_code string', summary: { ...goodSummary, exit_code: '1' }, expectedError: { ok: false, error: 'bad_result' } },
      // tests_ran -1
      { name: 'tests_ran -1', summary: { ...goodSummary, tests_ran: -1 }, expectedError: { ok: false, error: 'bad_result' } },
      // tests_ran 100001
      { name: 'tests_ran 100001', summary: { ...goodSummary, tests_ran: 100001 }, expectedError: { ok: false, error: 'bad_result' } },
      // tests_ran 1.5
      { name: 'tests_ran 1.5', summary: { ...goodSummary, tests_ran: 1.5 }, expectedError: { ok: false, error: 'bad_result' } },
      // attested 'yes'
      { name: 'attested "yes"', summary: { ...goodSummary, attested: 'yes' }, expectedError: { ok: false, error: 'bad_result' } },
      // log_tail of 3001 chars
      { name: 'log_tail 3001 chars', summary: { ...goodSummary, log_tail: 'a'.repeat(3001) }, expectedError: { ok: false, error: 'bad_result' } },
      // log_tail containing '\u001b[31m' (escape char)
      { name: 'log_tail with escape char', summary: { ...goodSummary, log_tail: 'hello \u001b[31mworld' }, expectedError: { ok: false, error: 'bad_result' } },
      // test_summary null
      { name: 'test_summary null', summary: null, expectedError: { ok: false, error: 'bad_result' } },
      // test_summary an array
      { name: 'test_summary an array', summary: [], expectedError: { ok: false, error: 'bad_result' } },
      // test_summary a string
      { name: 'test_summary a string', summary: 'a string', expectedError: { ok: false, error: 'bad_result' } },
    ];

    for (const { name, summary, expectedError } of testCases) {
      await st.test(name, () => {
        const state = setupState();
        const resultPayload = validBoundResult({ test_summary: summary });
        const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
        assert.deepEqual(recordRes, expectedError, `should reject ${name}`);
        const claim = state.getClaim('t_1');
        assert.equal(claim.state, 'edits_bound', 'state should remain edits_bound after rejection');
      });
    }

    // ACCEPTED cases for (3)
    await st.test('accepted: exit_code null (implies no specific exit code)', () => {
      const state = setupState();
      const summary = { ...goodSummary, exit_code: null };
      const resultPayload = validBoundResult({ test_summary: summary });
      const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
      assert.deepEqual(recordRes, { ok: true }, 'should accept exit_code null');
      const claim = state.getClaim('t_1');
      assert.deepEqual(claim.result.test_summary.exit_code, null, 'stored exit_code should be null');
      assert.equal(claim.state, 'result_recorded', 'state should be completed');
    });

    await st.test('accepted: log_tail of exactly 3000 chars', () => {
      const state = setupState();
      const summary = { ...goodSummary, log_tail: 'b'.repeat(3000) };
      const resultPayload = validBoundResult({ test_summary: summary });
      const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
      assert.deepEqual(recordRes, { ok: true }, 'should accept log_tail of exactly 3000 chars');
      const claim = state.getClaim('t_1');
      assert.deepEqual(claim.result.test_summary.log_tail, 'b'.repeat(3000), 'stored log_tail should be 3000 chars');
      assert.equal(claim.state, 'result_recorded', 'state should be completed');
    });

    await st.test('accepted: log_tail with \\n and \\t', () => {
      const state = setupState();
      const summary = { ...goodSummary, log_tail: 'line1\n\tline2' };
      const resultPayload = validBoundResult({ test_summary: summary });
      const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
      assert.deepEqual(recordRes, { ok: true }, 'should accept log_tail with \\n and \\t');
      const claim = state.getClaim('t_1');
      assert.deepEqual(claim.result.test_summary.log_tail, 'line1\n\tline2', 'stored log_tail should contain \\n and \\t');
      assert.equal(claim.state, 'result_recorded', 'state should be completed');
    });
  });

  // (4) an unknown top-level key together with test_summary is rejected (8 keys);
  // 7 keys where the 7th is not test_summary is rejected.
  await t.test('4. rejects unknown top-level keys in result payload', async (st) => {
    // validBoundResult has 6 keys.
    // Allowed keys: branch, diff_stat, tests_exit_code, log_sha256, edits_sha256, patch_sha256, test_summary.

    await st.test('rejects unknown top-level key with test_summary (8 keys total)', () => {
      const state = setupState();
      const resultPayload = validBoundResult({ test_summary: goodSummary, unknown_key: 'value' }); // 6 + 1 + 1 = 8 keys
      const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
      assert.deepEqual(recordRes, { ok: false, error: 'bad_result' }, 'should reject unknown_key with test_summary');
      const claim = state.getClaim('t_1');
      assert.equal(claim.state, 'edits_bound', 'state should remain edits_bound after rejection');
    });

    await st.test('rejects unknown top-level key without test_summary (7 keys total)', () => {
      const state = setupState();
      const resultPayload = validBoundResult({ another_unknown_key: 'value' }); // 6 + 1 = 7 keys
      const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
      assert.deepEqual(recordRes, { ok: false, error: 'bad_result' }, 'should reject unknown_key without test_summary');
      const claim = state.getClaim('t_1');
      assert.equal(claim.state, 'edits_bound', 'state should remain edits_bound after rejection');
    });
  });

  // (5) after any rejected recordResult the claim state is still 'edits_bound'
  // and a following valid recordResult succeeds.
  await t.test('5. state consistency after rejected recordResult', async (st) => {
    const state = setupState();

    // 1. Perform a rejected recordResult
    const invalidSummary = { ...goodSummary, verdict: 'invalid' };
    const invalidPayload = validBoundResult({ test_summary: invalidSummary });
    const firstRecordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: invalidPayload });
    assert.deepEqual(firstRecordRes, { ok: false, error: 'bad_result' }, 'first recordResult should be rejected');

    // 2. Assert claim state is still 'edits_bound'
    const claimAfterRejection = state.getClaim('t_1');
    assert.equal(claimAfterRejection.state, 'edits_bound', 'claim state should still be "edits_bound" after rejected recordResult');
    assert.equal(claimAfterRejection.result, null, 'no result should be stored after rejection');


    // 3. Perform a following valid recordResult
    const validSummary = { ...goodSummary, verdict: 'pass' }; // Make it slightly different from original goodSummary
    const validPayload = validBoundResult({ test_summary: validSummary });
    const secondRecordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: validPayload });
    assert.deepEqual(secondRecordRes, { ok: true }, 'second recordResult with valid payload should succeed');

    // 4. Assert it succeeds and the result is stored
    const claimAfterSuccess = state.getClaim('t_1');
    assert.equal(claimAfterSuccess.state, 'result_recorded', 'claim state should be "completed" after successful recordResult');
    assert.deepEqual(claimAfterSuccess.result.test_summary, validSummary, 'correct summary should be stored');
  });

});
