export class SqlTaskStore {
  constructor(sql, txn) {
    this.sql = sql;
    this.txn = txn;

    // Synchronous table creation
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        idem_key TEXT UNIQUE NOT NULL,
        token_hash TEXT,
        status TEXT NOT NULL,
        workflow TEXT NOT NULL,
        json TEXT NOT NULL
      );
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_token_hash ON tasks (token_hash);`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_workflow_status ON tasks (workflow, status);`);
  }

  _deepCopy(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  async createTask({ id, idem_key, kind, title, workflow, now, spec }) {
    return this.txn(() => {
      const existing = this.sql.exec(
        `SELECT json FROM tasks WHERE idem_key = ?`,
        idem_key
      ).toArray()[0];

      if (existing) {
        return { created: false, task: this._deepCopy(JSON.parse(existing.json)) };
      }

      const task = {
        id,
        idem_key,
        kind,
        title,
        workflow,
        spec: spec || null,
        status: 'awaiting_approval',
        created_at: now,
        approval: null,
        dispatch: null,
        run_id: null,
        history: [{ status: 'awaiting_approval', at: now }],
      };

      this.sql.exec(
        `INSERT INTO tasks (id, idem_key, token_hash, status, workflow, json) VALUES (?, ?, ?, ?, ?, ?)`,
        task.id,
        task.idem_key,
        null, // token_hash initially null
        task.status,
        task.workflow,
        JSON.stringify(task)
      );

      return { created: true, task: this._deepCopy(task) };
    });
  }

  async getTaskSpec(task_id) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, task_id).toArray()[0];
      if (!row || !row.json) {
        return { ok: false, error: 'not_found' };
      }
      const task = typeof row.json === 'string' ? JSON.parse(row.json) : row.json;
      const allowedStatuses = ['dispatching', 'dispatched', 'dispatch_unknown'];
      if (
        task.kind !== 'coder_change' ||
        !task.spec ||
        typeof task.spec !== 'object' ||
        !allowedStatuses.includes(task.status)
      ) {
        return { ok: false, error: 'not_available' };
      }
      return {
        ok: true,
        title: task.title,
        spec: task.spec.goal,
        paths: Array.isArray(task.spec.paths) ? task.spec.paths.slice() : [],
      };
    });
  }

  async getTaskByTokenHash(token_hash) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE token_hash = ?`, token_hash).toArray()[0];
      return row ? this._deepCopy(JSON.parse(row.json)) : null;
    });
  }

  async getTask(id) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      return row ? this._deepCopy(JSON.parse(row.json)) : null;
    });
  }

  async requestApproval(id, { token_hash, expires_at, now }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }

      const task = JSON.parse(row.json);
      if (task.status !== 'awaiting_approval') {
        return { ok: false, error: 'invalid_state' };
      }

      task.approval = {
        token_hash,
        expires_at,
        requested_at: now,
        used: false,
      };

      this.sql.exec(
        `UPDATE tasks SET token_hash = ?, json = ? WHERE id = ?`,
        token_hash,
        JSON.stringify(task),
        id
      );

      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async approveByPolicy(id, { now, policy_id, policy_hash, task_binding, approved_by, requested_by, max_per_day }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }

      const task = JSON.parse(row.json);
      if (task.status !== 'awaiting_approval') {
        return { ok: false, error: 'invalid_state' };
      }

      const todayPrefix = now.slice(0, 10);
      const rows = this.sql.exec(`SELECT json FROM tasks`).toArray();
      let count = 0;
      for (const r of rows) {
        try {
          const t = JSON.parse(r.json);
          if (
            t.approval &&
            t.approval.mode === 'policy' &&
            typeof t.approval.approved_at === 'string' &&
            t.approval.approved_at.startsWith(todayPrefix)
          ) {
            count++;
          }
        } catch {}
      }

      if (count >= max_per_day) {
        return { ok: false, error: 'policy_quota' };
      }

      task.approval = {
        mode: 'policy',
        policy_id,
        policy_hash,
        task_binding,
        approved_by,
        requested_by,
        approved_at: now,
        used: true,
        token_hash: null,
      };
      task.status = 'approved';
      if (!Array.isArray(task.history)) {
        task.history = [];
      }
      task.history.push({
        status: 'approved',
        at: now,
        by: approved_by,
      });

      this.sql.exec(
        `UPDATE tasks SET status = ?, token_hash = NULL, json = ? WHERE id = ?`,
        'approved',
        JSON.stringify(task),
        id
      );

      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async approveByToken(token_hash, { now, actor }) {
    return this.txn(() => {
      const rows = this.sql.exec(
        `SELECT json FROM tasks WHERE token_hash = ? AND status = 'awaiting_approval'`,
        token_hash
      ).toArray();

      for (const row of rows) {
        const task = JSON.parse(row.json);
        // Additional checks not covered by SQL WHERE clause
        if (
          task.approval &&
          task.approval.token_hash === token_hash &&
          task.status === 'awaiting_approval'
        ) {
          if (task.approval.used) {
            return { ok: false, error: 'token_used' };
          }
          if (Date.parse(now) > Date.parse(task.approval.expires_at)) {
            return { ok: false, error: 'token_expired' };
          }

          task.approval.used = true;
          task.approval.approved_by = actor;
          task.approval.approved_at = now;
          task.status = 'approved';
          task.history.push({ status: 'approved', at: now });

          this.sql.exec(
            `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
            task.status,
            JSON.stringify(task),
            task.id
          );
          return { ok: true, task: this._deepCopy(task) };
        }
      }
      return { ok: false, error: 'invalid_token' };
    });
  }

  async beginDispatch(id, { now }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json, workflow FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      // Workflow busy check
      const busyWorkflows = this.sql.exec(
        `SELECT id FROM tasks WHERE workflow = ? AND status IN ('dispatching', 'dispatch_unknown', 'dispatched') AND id != ?`,
        task.workflow,
        task.id
      ).toArray();

      if (busyWorkflows.length > 0) {
        return { ok: false, error: 'workflow_busy', busy_task_id: busyWorkflows[0].id };
      }

      if (task.status === 'awaiting_approval') {
        return { ok: false, error: 'not_approved' };
      }
      if (['dispatching', 'dispatched', 'completed', 'failed', 'dispatch_unknown'].includes(task.status)) {
        return { ok: false, error: 'already_dispatched' };
      }
      if (task.status !== 'approved') {
        return { ok: false, error: 'invalid_state' };
      }

      task.status = 'dispatching';
      task.history.push({ status: 'dispatching', at: now });
      task.dispatch = { at: now, error: null };

      this.sql.exec(
        `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
        task.status,
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async finishDispatch(id, { now }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      if (task.status !== 'dispatching' && task.status !== 'dispatch_unknown') {
        return { ok: false, error: 'invalid_state' };
      }

      task.status = 'dispatched';
      task.history.push({ status: 'dispatched', at: now });

      this.sql.exec(
        `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
        task.status,
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async failDispatch(id, { now, error }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      if (
        task.status !== 'dispatching' &&
        task.status !== 'dispatch_unknown' &&
        task.status !== 'dispatched'
      ) {
        return { ok: false, error: 'invalid_state' };
      }

      task.status = 'failed';
      task.error = error;
      if (task.dispatch) {
        task.dispatch.error = error;
      }
      task.history.push({ status: 'failed', at: now, error });

      this.sql.exec(
        `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
        task.status,
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async markDispatchUnknown(id, { now, error }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      if (task.status !== 'dispatching') {
        return { ok: false, error: 'invalid_state' };
      }

      task.status = 'dispatch_unknown';
      task.dispatch = { at: now, error };
      task.history.push({ status: 'dispatch_unknown', at: now, error });

      this.sql.exec(
        `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
        task.status,
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async recordRun(id, { run_id, run_status, conclusion, html_url, now }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      if (
        !['dispatched', 'dispatch_unknown', 'dispatching'].includes(task.status)
      ) {
        return { ok: false, error: 'invalid_state' };
      }

      task.run = { run_id, run_status, conclusion, html_url };
      task.run_id = run_id; // For easy access

      let newStatus = task.status;
      if (run_status === 'completed') {
        newStatus = conclusion === 'success' ? 'completed' : 'failed';
      } else if (run_status === 'in_progress' || run_status === 'queued') {
        newStatus = 'dispatched';
      } else if (run_status === 'pending') {
        newStatus = 'dispatched';
      }

      if (task.status !== newStatus) {
        task.status = newStatus;
        task.history.push({ status: newStatus, at: now });
      }

      this.sql.exec(
        `UPDATE tasks SET status = ?, json = ? WHERE id = ?`,
        task.status,
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }

  async cancelTask(id, { now }) {
    return this.txn(() => {
      const row = this.sql.exec(`SELECT json FROM tasks WHERE id = ?`, id).toArray()[0];
      if (!row) {
        return { ok: false, error: 'not_found' };
      }
      const task = JSON.parse(row.json);

      if (!['awaiting_approval', 'approved'].includes(task.status)) {
        return { ok: false, error: 'invalid_state' };
      }

      task.status = 'cancelled';
      task.approval = null; // Clear any pending approval token
      task.history.push({ status: 'cancelled', at: now });

      this.sql.exec(
        `UPDATE tasks SET status = ?, token_hash = ?, json = ? WHERE id = ?`,
        task.status,
        null, // Clear token_hash column
        JSON.stringify(task),
        id
      );
      return { ok: true, task: this._deepCopy(task) };
    });
  }
      }
