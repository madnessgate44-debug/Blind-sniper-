import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CoderState } from './coder_core.js';

const WORKFLOW_SHA = 'a'.repeat(40);
const SHA_A = '1'.repeat(64);
const SHA_PATCH = '3'.repeat(64);
const SHA_LOG = '4'.repeat(64);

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
  const { sql, txn } = makeDb();
  const state = new CoderState(sql, txn, { requireBinding: true });
  state.claim(claimArgs());
  state.bindEdits({ task_id: 't_1', run_id: '777', edits_sha256: SHA_A, now: 'n2' });
  return state;
}

test('CoderState result ingestion redacts secrets in test_summary.log_tail', async (t) => {
  await t.test('redacts secrets from log_tail while preserving benign lines and other fields, without mutating input', () => {
    const state = setupState();

    const fakeToken = 'gh' + 'p_' + 'A'.repeat(36);
    const secretLine = 'MY_SECRET_KEY=verysecretvalue12345';
    const benignLine = 'ok 1 - adds';

    const logTailInput = `${benignLine}\n${fakeToken}\n${secretLine}\n`;

    const summaryInput = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: logTailInput,
    };

    // Deep clone input to verify non-mutation
    const inputSnapshot = JSON.parse(JSON.stringify(summaryInput));
    const resultPayload = validBoundResult({ test_summary: summaryInput });

    const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
    assert.deepEqual(recordRes, { ok: true }, 'should accept result payload');

    // Verify original input object was not mutated
    assert.deepEqual(summaryInput, inputSnapshot, 'original input object must not be mutated');

    const claim = state.getClaim('t_1');
    const storedSummary = claim.result.test_summary;

    // Verify other fields are unchanged
    assert.equal(storedSummary.verdict, summaryInput.verdict);
    assert.equal(storedSummary.exit_code, summaryInput.exit_code);
    assert.equal(storedSummary.tests_ran, summaryInput.tests_ran);
    assert.equal(storedSummary.attested, summaryInput.attested);

    // Verify redaction inside stored log_tail
    const storedLogTail = storedSummary.log_tail;
    assert.equal(storedLogTail.includes(fakeToken), false, 'stored log_tail must not contain the fake GitHub token');
    assert.equal(storedLogTail.includes(secretLine), false, 'stored log_tail must not contain the secret key value');
    assert.equal(storedLogTail.includes('verysecretvalue12345'), false, 'stored log_tail must not contain the secret value');
    assert.equal(storedLogTail.includes('[REDACTED]'), true, 'stored log_tail must contain [REDACTED]');
    assert.equal(storedLogTail.includes(benignLine), true, 'stored log_tail must still contain benign line');
  });

  await t.test('log_tail with no secrets is stored byte-for-byte unchanged', () => {
    const state = setupState();

    const cleanLogTail = 'ok 1 - all tests passed\nall clean\n';
    const summaryInput = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 5,
      attested: true,
      log_tail: cleanLogTail,
    };

    const resultPayload = validBoundResult({ test_summary: summaryInput });

    const recordRes = state.recordResult({ task_id: 't_1', run_id: '777', result: resultPayload });
    assert.deepEqual(recordRes, { ok: true }, 'should accept result payload');

    const claim = state.getClaim('t_1');
    assert.equal(claim.result.test_summary.log_tail, cleanLogTail, 'clean log_tail must be stored byte-for-byte unchanged');
  });
});
