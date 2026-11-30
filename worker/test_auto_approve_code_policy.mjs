import test from 'node:test';
import assert from 'node:assert/strict';
import { codePolicyEligible, CODE_POLICY_RULES, callTaskTool } from './tools_task.js';
import { makeSql } from './sqladapter.mjs';
import { SqlTaskStore } from './store_core.js';

test('codePolicyEligible accepts valid task', () => {
  const task = {
    kind: 'coder_change',
    workflow: 'blind-sniper-coder.yml',
    spec: {
      goal: 'fix clamping bug',
      paths: ['scripts/bs_clamp.py', 'tests/test_bs_clamp.py']
    }
  };
  assert.equal(codePolicyEligible(task), true);
});

test('codePolicyEligible rejects various invalid tasks', () => {
  const base = {
    kind: 'coder_change',
    workflow: 'blind-sniper-coder.yml',
    spec: {
      goal: 'fix',
      paths: ['scripts/bs_clamp.py', 'tests/test_bs_clamp.py']
    }
  };

  // script without test
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/bs_clamp.py', 'scripts/other.py'] } }), false);
  // test without script
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['tests/test_a.py', 'tests/test_b.py'] } }), false);
  // path under worker/
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/bs_clamp.py', 'worker/test_x.py'] } }), false);
  // path under .github/
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/bs_clamp.py', '.github/workflows/x.py'] } }), false);
  // path under docs/
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/bs_clamp.py', 'docs/readme.md'] } }), false);
  // scripts/sub/dir.py
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/sub/dir.py', 'tests/test_bs_clamp.py'] } }), false);
  // scripts/../x.py
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/../x.py', 'tests/test_bs_clamp.py'] } }), false);
  // absolute path
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['/scripts/bs_clamp.py', 'tests/test_bs_clamp.py'] } }), false);
  // backslash path
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts\bs_clamp.py', 'tests/test_bs_clamp.py'] } }), false);
  // uppercase name
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/BS_clamp.py', 'tests/test_bs_clamp.py'] } }), false);
  // non .py extension
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/bs_clamp.txt', 'tests/test_bs_clamp.py'] } }), false);
  // 4 paths
  assert.equal(codePolicyEligible({ ...base, spec: { ...base.spec, paths: ['scripts/a.py', 'scripts/b.py', 'tests/test_a.py', 'tests/test_b.py'] } }), false);
  // wrong kind
  assert.equal(codePolicyEligible({ ...base, kind: 'run_tests' }), false);
  // wrong workflow
  assert.equal(codePolicyEligible({ ...base, workflow: 'other.yml' }), false);
  // missing spec
  assert.equal(codePolicyEligible({ ...base, spec: null }), false);
});

test('callTaskTool request_approval with stub store and policy', async () => {
  const task = {
    id: 'task_0123456789abcdef01234567',
    kind: 'coder_change',
    workflow: 'blind-sniper-coder.yml',
    status: 'awaiting_approval',
    spec: {
      goal: 'fix',
      paths: ['scripts/bs_clamp.py', 'tests/test_bs_clamp.py']
    }
  };

  let approveCalledWith = null;
  const stubStore = {
    getTask: async (id) => (id === task.id ? task : null),
    approveByPolicy: async (id, arg) => {
      approveCalledWith = { id, arg };
      return { ok: true, task: { ...task, status: 'approved', approval: { task_binding: 'b' } } };
    },
    requestApproval: async () => ({ ok: true, task })
  };

  const ctx = {
    store: stubStore,
    env: { AUTO_APPROVE_POLICY_CODE: 'tested-code-v1', PUBLIC_BASE: 'http://example.com' },
    scopes: ['mcp:task'],
    actor: 'owner',
    now: () => '2026-01-01T00:00:00.000Z',
    randomHex: () => 'ab',
    fetchImpl: null
  };

  // 1. With env flag set and eligible task
  const res = await callTaskTool('request_approval', { task_id: task.id }, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.data.approval_mode, 'policy');
  assert.equal(approveCalledWith.arg.approved_by, 'policy:tested-code-v1');
  assert.equal(approveCalledWith.arg.max_per_day, CODE_POLICY_RULES.maxPerDay);

  // 2. With env flag missing
  approveCalledWith = null;
  const ctxMissing = { ...ctx, env: {} };
  const resMissing = await callTaskTool('request_approval', { task_id: task.id }, ctxMissing);
  assert.equal(resMissing.ok, true);
  assert.equal(approveCalledWith, null);

  // 3. With ineligible task
  const ineligibleTask = {
    ...task,
    spec: { goal: 'fix', paths: ['worker/x.js', 'tests/test_bs_clamp.py'] }
  };
  const stubStoreIneligible = {
    getTask: async () => ineligibleTask,
    approveByPolicy: async () => { throw new Error('should not be called'); },
    requestApproval: async () => ({ ok: true, task: ineligibleTask })
  };
  const ctxIneligible = { ...ctx, store: stubStoreIneligible };
  const resIneligible = await callTaskTool('request_approval', { task_id: ineligibleTask.id }, ctxIneligible);
  assert.equal(resIneligible.ok, true);
  assert.equal(resIneligible.data.approval_url !== undefined, true);
});

test('daily quota test using real store', async () => {
  const { sql, txn } = makeSql();
  const store = new SqlTaskStore(sql, txn);

  const task1Id = 'task_111111111111111111111111';
  const task2Id = 'task_221111111111111111111111';

  await store.createTask({
    id: task1Id,
    idem_key: 'idem1',
    kind: 'coder_change',
    title: 'task 1',
    workflow: 'blind-sniper-coder.yml',
    spec: { goal: 'goal 1', paths: ['scripts/a.py', 'tests/test_a.py'] },
    now: '2026-01-01T00:00:00.000Z'
  });

  await store.createTask({
    id: task2Id,
    idem_key: 'idem2',
    kind: 'coder_change',
    title: 'task 2',
    workflow: 'blind-sniper-coder.yml',
    spec: { goal: 'goal 2', paths: ['scripts/b.py', 'tests/test_b.py'] },
    now: '2026-01-01T00:00:00.000Z'
  });

  const ctx = {
    store,
    env: {
      AUTO_APPROVE_POLICY_CODE: 'tested-code-v1',
      AUTO_APPROVE_MAX_PER_DAY: '1',
      PUBLIC_BASE: 'http://example.com'
    },
    scopes: ['mcp:task'],
    actor: 'owner',
    now: () => '2026-01-01T00:00:00.000Z',
    randomHex: () => 'ab',
    fetchImpl: null
  };

  // First request should be auto-approved
  const res1 = await callTaskTool('request_approval', { task_id: task1Id }, ctx);
  assert.equal(res1.ok, true);
  assert.equal(res1.data.status, 'approved');

  // Second request should exceed quota and fall back to manual approval URL
  const res2 = await callTaskTool('request_approval', { task_id: task2Id }, ctx);
  assert.equal(res2.ok, true);
  assert.equal(res2.data.status, 'awaiting_approval');
  assert.equal(typeof res2.data.approval_url, 'string');
});
