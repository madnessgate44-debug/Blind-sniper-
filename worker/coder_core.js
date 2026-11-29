import { redactSecrets } from './redact_secrets.js';
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROUNDS = 3;
export const CODER_MAX_ROUNDS = MAX_ROUNDS;
const BRANCH_RE = /^bs\/[A-Za-z0-9_-]{1,80}$/;

function isPlainObject(val) {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isValidDay(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) {
    return false;
  }
  const [yStr, mStr, dStr] = day.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const date = Number(dStr);
  if (month < 1 || month > 12 || date < 1 || date > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, date));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === date
  );
}

function safeParseJson(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function validateTestSummary(ts) {
  if (!isPlainObject(ts)) {
    return false;
  }
  const expectedKeys = ['verdict', 'exit_code', 'tests_ran', 'attested', 'log_tail'];
  const keys = Object.keys(ts);
  if (keys.length !== expectedKeys.length || !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(ts, k))) {
    return false;
  }

  const validVerdicts = ['pass', 'fail', 'timeout', 'no_tests', 'infra_error'];
  if (typeof ts.verdict !== 'string' || !validVerdicts.includes(ts.verdict)) {
    return false;
  }

  if (ts.exit_code !== null && (typeof ts.exit_code !== 'number' || !Number.isInteger(ts.exit_code))) {
    return false;
  }

  if (typeof ts.tests_ran !== 'number' || !Number.isInteger(ts.tests_ran) || ts.tests_ran < 0 || ts.tests_ran > 100000) {
    return false;
  }

  if (typeof ts.attested !== 'boolean') {
    return false;
  }

  if (typeof ts.log_tail !== 'string' || ts.log_tail.length > 3000) {
    return false;
  }
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(ts.log_tail)) {
    return false;
  }

  return true;
}

export class CoderState {
  constructor(sql, txn, options = { requireBinding: false }) {
    this.sql = sql;
    this.txn = typeof txn === 'function' ? txn : (fn) => fn();
    const opts = isPlainObject(options) ? options : {};
    this.requireBinding = Boolean(opts.requireBinding);

    this.txn(() => {
      this.sql
        .exec(
          `CREATE TABLE IF NOT EXISTS coder_claims (
            task_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            workflow_sha TEXT NOT NULL,
            actor TEXT NOT NULL,
            claimed_at TEXT NOT NULL,
            state TEXT NOT NULL,
            result_json TEXT,
            edits_sha256 TEXT
          )`
        )
        .toArray();

      this.sql
        .exec(
          `CREATE TABLE IF NOT EXISTS coder_quota (
            day TEXT PRIMARY KEY,
            calls INTEGER NOT NULL
          )`
        )
        .toArray();

      try {
        this.sql.exec(`ALTER TABLE coder_claims ADD COLUMN rounds INTEGER NOT NULL DEFAULT 1`).toArray();
      } catch (err) {
        if (!err || typeof err.message !== 'string' || !err.message.includes('duplicate column')) {
          throw err;
        }
      }

      try {
        this.sql.exec(`ALTER TABLE coder_claims ADD COLUMN repair_state TEXT NOT NULL DEFAULT 'none'`).toArray();
      } catch (err) {
        if (!err || typeof err.message !== 'string' || !err.message.includes('duplicate column')) {
          throw err;
        }
      }
    });
  }

  claim(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, claims, expectedWorkflowSha, now, day, maxPerDay } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (!isPlainObject(claims)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof claims.run_id !== 'string' || claims.run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof expectedWorkflowSha !== 'string' || !SHA40_RE.test(expectedWorkflowSha)) {
        return { ok: false, error: 'bad_input' };
      }
      if (!isValidDay(day)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof maxPerDay !== 'number' || !Number.isInteger(maxPerDay) || maxPerDay <= 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (now !== undefined && (typeof now !== 'string' || now.length === 0)) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const taskRows = this.sql
          .exec('SELECT json FROM tasks WHERE id = ?', task_id)
          .toArray();

        if (!taskRows || taskRows.length === 0) {
          return { ok: false, error: 'not_found' };
        }

        const taskRow = taskRows[0];
        const parsedJson = safeParseJson(taskRow.json);

        if (!isPlainObject(parsedJson)) {
          return { ok: false, error: 'internal_error' };
        }

        if (parsedJson.kind !== 'coder_change') {
          return { ok: false, error: 'bad_kind' };
        }

        if (parsedJson.status !== 'dispatched') {
          return { ok: false, error: 'not_dispatched' };
        }

        const rawRunId = parsedJson.run_id !== undefined ? parsedJson.run_id : null;

        if (rawRunId === null || typeof rawRunId !== 'string' || rawRunId !== claims.run_id) {
          return { ok: false, error: 'run_not_associated' };
        }

        if (typeof claims.job_workflow_sha !== 'string' || claims.job_workflow_sha !== expectedWorkflowSha) {
          return { ok: false, error: 'bad_workflow_sha' };
        }

        const existingByTask = this.sql
          .exec('SELECT task_id FROM coder_claims WHERE task_id = ?', task_id)
          .toArray();
        if (existingByTask && existingByTask.length > 0) {
          return { ok: false, error: 'already_claimed' };
        }

        const existingByRun = this.sql
          .exec('SELECT task_id FROM coder_claims WHERE run_id = ?', claims.run_id)
          .toArray();
        if (existingByRun && existingByRun.length > 0) {
          return { ok: false, error: 'run_already_used' };
        }

        const quotaRows = this.sql
          .exec('SELECT calls FROM coder_quota WHERE day = ?', day)
          .toArray();
        const used = quotaRows && quotaRows.length > 0 ? Number(quotaRows[0].calls) || 0 : 0;

        if (used >= maxPerDay) {
          return { ok: false, error: 'quota_exceeded' };
        }

        const claimedAt = typeof now === 'string' && now.length > 0 ? now : new Date().toISOString();
        const actor = typeof claims.actor === 'string' ? claims.actor : '';

        this.sql
          .exec(
            `INSERT INTO coder_claims (task_id, run_id, workflow_sha, actor, claimed_at, state, result_json, edits_sha256)
             VALUES (?, ?, ?, ?, ?, 'claimed', NULL, NULL)`,
            task_id,
            claims.run_id,
            expectedWorkflowSha,
            actor,
            claimedAt
          )
          .toArray();

        if (quotaRows && quotaRows.length > 0) {
          this.sql
            .exec('UPDATE coder_quota SET calls = ? WHERE day = ?', used + 1, day)
            .toArray();
        } else {
          this.sql
            .exec('INSERT INTO coder_quota (day, calls) VALUES (?, ?)', day, 1)
            .toArray();
        }

        return {
          ok: true,
          claim: {
            task_id,
            run_id: claims.run_id,
            workflow_sha: expectedWorkflowSha,
            claimed_at: claimedAt,
          },
        };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  reserveRepair(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, run_id, prev_edits_sha256, day, maxPerDay, now } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof run_id !== 'string' || run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof prev_edits_sha256 !== 'string' || !SHA64_RE.test(prev_edits_sha256)) {
        return { ok: false, error: 'bad_input' };
      }
      if (!isValidDay(day)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof maxPerDay !== 'number' || !Number.isInteger(maxPerDay) || maxPerDay <= 0) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const claimRows = this.sql
          .exec(
            'SELECT task_id, run_id, state, repair_state, rounds, edits_sha256 FROM coder_claims WHERE task_id = ?',
            task_id
          )
          .toArray();

        if (!claimRows || claimRows.length === 0) {
          return { ok: false, error: 'no_claim' };
        }

        const row = claimRows[0];

        if (row.run_id !== run_id) {
          return { ok: false, error: 'run_mismatch' };
        }

        if (row.state === 'result_recorded') {
          return { ok: false, error: 'already_recorded' };
        }

        if (row.state !== 'edits_bound') {
          return { ok: false, error: 'not_bound' };
        }

        if (row.repair_state === 'reserved') {
          return { ok: false, error: 'repair_in_progress' };
        }

        if (Number(row.rounds) >= MAX_ROUNDS) {
          return { ok: false, error: 'repair_cap' };
        }

        if (row.edits_sha256 !== prev_edits_sha256) {
          return { ok: false, error: 'stale_edits' };
        }

        const quotaRows = this.sql
          .exec('SELECT calls FROM coder_quota WHERE day = ?', day)
          .toArray();
        const used = quotaRows && quotaRows.length > 0 ? Number(quotaRows[0].calls) || 0 : 0;

        if (used >= maxPerDay) {
          return { ok: false, error: 'quota_exceeded' };
        }

        this.sql
          .exec(
            `UPDATE coder_claims
             SET rounds = rounds + 1, repair_state = 'reserved'
             WHERE task_id = ? AND state = 'edits_bound'`,
            task_id
          )
          .toArray();

        if (quotaRows && quotaRows.length > 0) {
          this.sql
            .exec('UPDATE coder_quota SET calls = ? WHERE day = ?', used + 1, day)
            .toArray();
        } else {
          this.sql
            .exec('INSERT INTO coder_quota (day, calls) VALUES (?, ?)', day, 1)
            .toArray();
        }

        return { ok: true, round: Number(row.rounds) + 1 };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  bindEdits(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, run_id, edits_sha256, now } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof run_id !== 'string' || run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof edits_sha256 !== 'string' || !SHA64_RE.test(edits_sha256)) {
        return { ok: false, error: 'bad_input' };
      }
      if (now !== undefined && (typeof now !== 'string' || now.length === 0)) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const claimRows = this.sql
          .exec(
            'SELECT task_id, run_id, state, edits_sha256 FROM coder_claims WHERE task_id = ?',
            task_id
          )
          .toArray();

        if (!claimRows || claimRows.length === 0) {
          return { ok: false, error: 'no_claim' };
        }

        const claimRow = claimRows[0];

        if (claimRow.run_id !== run_id) {
          return { ok: false, error: 'run_mismatch' };
        }

        if (
          claimRow.edits_sha256 !== null &&
          claimRow.edits_sha256 !== undefined &&
          claimRow.edits_sha256 !== ''
        ) {
          return { ok: false, error: 'already_bound' };
        }

        if (claimRow.state !== 'claimed') {
          return { ok: false, error: 'already_bound' };
        }

        this.sql
          .exec(
            `UPDATE coder_claims
             SET edits_sha256 = ?, state = 'edits_bound'
             WHERE task_id = ?`,
            edits_sha256,
            task_id
          )
          .toArray();

        return { ok: true };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  bindRepairEdits(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, run_id, round, prev_edits_sha256, edits_sha256 } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof run_id !== 'string' || run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof round !== 'number' || !Number.isInteger(round)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof prev_edits_sha256 !== 'string' || !SHA64_RE.test(prev_edits_sha256)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof edits_sha256 !== 'string' || !SHA64_RE.test(edits_sha256)) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const claimRows = this.sql
          .exec(
            'SELECT task_id, run_id, state, repair_state, rounds, edits_sha256 FROM coder_claims WHERE task_id = ?',
            task_id
          )
          .toArray();

        if (!claimRows || claimRows.length === 0) {
          return { ok: false, error: 'no_claim' };
        }

        const row = claimRows[0];

        if (row.run_id !== run_id) {
          return { ok: false, error: 'run_mismatch' };
        }

        if (row.state !== 'edits_bound') {
          return { ok: false, error: 'not_bound' };
        }

        if (row.repair_state !== 'reserved') {
          return { ok: false, error: 'not_reserved' };
        }

        if (Number(row.rounds) !== round) {
          return { ok: false, error: 'round_mismatch' };
        }

        if (row.edits_sha256 !== prev_edits_sha256) {
          return { ok: false, error: 'stale_edits' };
        }

        this.sql
          .exec(
            `UPDATE coder_claims
             SET edits_sha256 = ?, repair_state = 'bound'
             WHERE task_id = ? AND repair_state = 'reserved' AND edits_sha256 = ?`,
            edits_sha256,
            task_id,
            prev_edits_sha256
          )
          .toArray();

        return { ok: true };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  releaseRepair(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, run_id, round } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof run_id !== 'string' || run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof round !== 'number' || !Number.isInteger(round)) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const claimRows = this.sql
          .exec(
            'SELECT task_id, run_id, repair_state, rounds FROM coder_claims WHERE task_id = ?',
            task_id
          )
          .toArray();

        if (!claimRows || claimRows.length === 0) {
          return { ok: false, error: 'not_reserved' };
        }

        const row = claimRows[0];

        if (row.run_id !== run_id || row.repair_state !== 'reserved' || Number(row.rounds) !== round) {
          return { ok: false, error: 'not_reserved' };
        }

        this.sql
          .exec(
            `UPDATE coder_claims
             SET repair_state = 'failed'
             WHERE task_id = ? AND run_id = ? AND repair_state = 'reserved' AND rounds = ?`,
            task_id,
            run_id,
            round
          )
          .toArray();

        return { ok: true };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  recordResult(input) {
    try {
      if (!isPlainObject(input)) {
        return { ok: false, error: 'bad_input' };
      }

      const { task_id, run_id, result } = input;

      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return { ok: false, error: 'bad_input' };
      }
      if (typeof run_id !== 'string' || run_id.length === 0) {
        return { ok: false, error: 'bad_input' };
      }

      return this.txn(() => {
        const claimRows = this.sql
          .exec(
            'SELECT task_id, run_id, workflow_sha, actor, claimed_at, state, result_json, edits_sha256 FROM coder_claims WHERE task_id = ?',
            task_id
          )
          .toArray();

        if (!claimRows || claimRows.length === 0) {
          return { ok: false, error: 'no_claim' };
        }

        const claimRow = claimRows[0];

        if (claimRow.run_id !== run_id) {
          return { ok: false, error: 'run_mismatch' };
        }

        if (this.requireBinding) {
          if (claimRow.state === 'result_recorded') {
            return { ok: false, error: 'already_recorded' };
          }
          if (claimRow.state !== 'edits_bound') {
            return { ok: false, error: 'not_bound' };
          }

          if (!isPlainObject(result)) {
            return { ok: false, error: 'bad_result' };
          }

          const keys = Object.keys(result);
          const expectedKeys = [
            'branch',
            'diff_stat',
            'tests_exit_code',
            'log_sha256',
            'edits_sha256',
            'patch_sha256',
          ];
          if (
            !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(result, k)) ||
            (keys.length !== 6 && !(keys.length === 7 && Object.prototype.hasOwnProperty.call(result, 'test_summary')))
          ) {
            return { ok: false, error: 'bad_result' };
          }

          const {
            branch,
            diff_stat,
            tests_exit_code,
            log_sha256,
            edits_sha256,
            patch_sha256,
          } = result;

          if (
            typeof branch !== 'string' ||
            !BRANCH_RE.test(branch) ||
            branch !== `bs/${task_id}`
          ) {
            return { ok: false, error: 'bad_result' };
          }
          if (typeof diff_stat !== 'string' || diff_stat.length > 2000) {
            return { ok: false, error: 'bad_result' };
          }
          if (typeof tests_exit_code !== 'number' || !Number.isInteger(tests_exit_code)) {
            return { ok: false, error: 'bad_result' };
          }
          if (typeof log_sha256 !== 'string' || !SHA64_RE.test(log_sha256)) {
            return { ok: false, error: 'bad_result' };
          }
          if (typeof edits_sha256 !== 'string' || !SHA64_RE.test(edits_sha256)) {
            return { ok: false, error: 'bad_result' };
          }
          if (typeof patch_sha256 !== 'string' || !SHA64_RE.test(patch_sha256)) {
            return { ok: false, error: 'bad_result' };
          }

          if (Object.prototype.hasOwnProperty.call(result, 'test_summary') && !validateTestSummary(result.test_summary)) {
            return { ok: false, error: 'bad_result' };
          }
          if (edits_sha256 !== claimRow.edits_sha256) {
            return { ok: false, error: 'edits_mismatch' };
          }

          const payload = {
            branch,
            diff_stat,
            tests_exit_code,
            log_sha256,
            edits_sha256,
            patch_sha256,
          };
          if (Object.prototype.hasOwnProperty.call(result, 'test_summary')) {
            payload.test_summary = { ...result.test_summary, log_tail: redactSecrets(result.test_summary.log_tail) };
          }

          this.sql
            .exec(
              `UPDATE coder_claims
               SET state = 'result_recorded', result_json = ?
               WHERE task_id = ?`,
              JSON.stringify(payload),
              task_id
            )
            .toArray();

          return { ok: true };
        }

        if (claimRow.state !== 'claimed') {
          return { ok: false, error: 'already_recorded' };
        }

        if (!isPlainObject(result)) {
          return { ok: false, error: 'bad_result' };
        }

        const keys = Object.keys(result);
        const expectedKeys = ['branch', 'diff_stat', 'tests_exit_code', 'log_sha256'];
        if (
          keys.length !== expectedKeys.length ||
          !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(result, k))
        ) {
          return { ok: false, error: 'bad_result' };
        }

        const { branch, diff_stat, tests_exit_code, log_sha256 } = result;

        if (
          typeof branch !== 'string' ||
          !BRANCH_RE.test(branch) ||
          branch !== `bs/${task_id}`
        ) {
          return { ok: false, error: 'bad_result' };
        }
        if (typeof diff_stat !== 'string' || diff_stat.length > 2000) {
          return { ok: false, error: 'bad_result' };
        }
        if (typeof tests_exit_code !== 'number' || !Number.isInteger(tests_exit_code)) {
          return { ok: false, error: 'bad_result' };
        }
        if (typeof log_sha256 !== 'string' || !SHA64_RE.test(log_sha256)) {
          return { ok: false, error: 'bad_result' };
        }

        const payload = {
          branch,
          diff_stat,
          tests_exit_code,
          log_sha256,
        };

        this.sql
          .exec(
            `UPDATE coder_claims
             SET state = 'result_recorded', result_json = ?
             WHERE task_id = ?`,
            JSON.stringify(payload),
            task_id
          )
          .toArray();

        return { ok: true };
      });
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  getClaim(task_id) {
    try {
      if (typeof task_id !== 'string' || !TASK_ID_RE.test(task_id)) {
        return null;
      }
      const rows = this.sql
        .exec(
          'SELECT task_id, run_id, workflow_sha, actor, claimed_at, state, result_json, edits_sha256 FROM coder_claims WHERE task_id = ?',
          task_id
        )
        .toArray();

      if (!rows || rows.length === 0) {
        return null;
      }

      const row = rows[0];
      return {
        task_id: row.task_id,
        run_id: row.run_id,
        workflow_sha: row.workflow_sha,
        actor: row.actor,
        claimed_at: row.claimed_at,
        state: row.state,
        result: row.result_json !== null && row.result_json !== undefined ? safeParseJson(row.result_json) : null,
        edits_sha256: row.edits_sha256 !== undefined ? row.edits_sha256 : null,
      };
    } catch {
      return null;
    }
  }

  quotaUsed(day) {
    try {
      if (!isValidDay(day)) {
        return 0;
      }
      const rows = this.sql
        .exec('SELECT calls FROM coder_quota WHERE day = ?', day)
        .toArray();

      if (!rows || rows.length === 0) {
        return 0;
      }
      return Number(rows[0].calls) || 0;
    } catch {
      return 0;
    }
  }
}
