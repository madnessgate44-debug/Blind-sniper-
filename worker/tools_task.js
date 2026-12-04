import { buildPlanPrompt, parsePlanText, validatePlan, filterPlannableFiles, planSha256 } from './plan_core.js';

export const WORKFLOWS = {
  run_tests: [
    'blind-sniper-runtime.yml',
    'blind-sniper-environment-validation.yml',
    'engineering-execution-os-compliance.yml',
  ],
  coder_change: ['blind-sniper-coder.yml'],
};

export const AUTO_APPROVE_POLICY_ID = 'docs-only-v1';
export const AUTO_APPROVE_POLICY_RULES = Object.freeze({
  id: 'docs-only-v1',
  kind: 'coder_change',
  workflow: 'blind-sniper-coder.yml',
  pathPattern: '^docs/[A-Za-z0-9._/-]+\\.md$',
  maxPaths: 3,
  maxPerDay: 20,
});

export const CODE_POLICY_ID = 'tested-code-v1';
export const CODE_POLICY_RULES = Object.freeze({
  id: 'tested-code-v1',
  kind: 'coder_change',
  workflow: 'blind-sniper-coder.yml',
  scriptPattern: '^scripts/[a-z0-9_]+\\.py$',
  testPattern: '^tests/test_[a-z0-9_]+\\.py$',
  maxPaths: 3,
  minScripts: 1,
  minTests: 1,
  maxPerDay: 20,
});

export function codePolicyEligible(task) {
  try {
    if (!task || typeof task !== 'object') return false;
    if (task.kind !== CODE_POLICY_RULES.kind) return false;
    if (task.workflow !== CODE_POLICY_RULES.workflow) return false;
    const spec = task.spec;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    if (typeof spec.goal !== 'string') return false;
    if (!Array.isArray(spec.paths)) return false;
    if (spec.paths.length < 2 || spec.paths.length > CODE_POLICY_RULES.maxPaths) return false;
    const scriptRe = new RegExp(CODE_POLICY_RULES.scriptPattern);
    const testRe = new RegExp(CODE_POLICY_RULES.testPattern);
    let scripts = 0;
    let tests = 0;
    for (const p of spec.paths) {
      if (typeof p !== 'string') return false;
      if (p.includes('\\') || p.startsWith('/')) return false;
      for (const seg of p.split('/')) {
        if (seg === '' || seg === '..') return false;
      }
      if (scriptRe.test(p)) scripts++;
      else if (testRe.test(p)) tests++;
      else return false;
    }
    return scripts >= CODE_POLICY_RULES.minScripts && tests >= CODE_POLICY_RULES.minTests;
  } catch {
    return false;
  }
}

function sortKeys(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(sortKeys);
  const sorted = {};
  for (const k of Object.keys(val).sort()) {
    sorted[k] = sortKeys(val[k]);
  }
  return sorted;
}

async function canonicalSha256(value) {
  const jsonStr = JSON.stringify(sortKeys(value));
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jsonStr));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function policyEligible(task) {
  try {
    if (!task || typeof task !== 'object') return false;
    if (task.kind !== AUTO_APPROVE_POLICY_RULES.kind) return false;
    if (task.workflow !== AUTO_APPROVE_POLICY_RULES.workflow) return false;
    const spec = task.spec;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    if (typeof spec.goal !== 'string') return false;
    if (!Array.isArray(spec.paths)) return false;
    if (spec.paths.length < 1 || spec.paths.length > AUTO_APPROVE_POLICY_RULES.maxPaths) return false;

    const regex = new RegExp(AUTO_APPROVE_POLICY_RULES.pathPattern);
    for (const p of spec.paths) {
      if (typeof p !== 'string') return false;
      if (!regex.test(p)) return false;
      if (p.includes('\\')) return false;
      if (p.startsWith('/')) return false;
      const segs = p.split('/');
      for (const seg of segs) {
        if (seg === '' || seg === '..') return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function taskBinding(task) {
  const picked = {
    id: task?.id,
    kind: task?.kind,
    title: task?.title,
    workflow: task?.workflow,
    spec: task?.spec,
  };
  return canonicalSha256(picked);
}
export const TASK_TOOLS = [
  {
    name: 'create_task',
    description: 'Creates a new task. Tasks run existing allowlisted GitHub Actions workflows on ref main of one repository; no code is written by this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        kind: { type: 'string', enum: ['run_tests', 'coder_change'] },
        spec_goal: { type: 'string', maxLength: 4000, optional: true },
        spec_paths: { type: 'string', maxLength: 1200, optional: true },
        plan_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', optional: true },
        idempotency_key: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$' },
        workflow: { type: 'string', optional: true },
      },
      required: ['title', 'kind', 'idempotency_key'],
    },
  },
  {
    name: 'plan_task',
    description: 'Plans a coding task from a goal only. Reads the allowlisted repo file list, asks the model to propose at most 3 paths, and validates them with fixed rules (roots tests, scripts, docs only; at least one script and one test). It creates, approves and runs nothing. Pass spec_goal, spec_paths and plan_sha256 from the result to create_task to bind the plan.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', minLength: 10, maxLength: 4000 },
      },
      required: ['goal'],
    },
  },
  {
    name: 'request_approval',
    description: 'Requests approval for a task, returning a URL. This tool cannot approve tasks directly.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', pattern: '^task_[0-9a-f]{24}$' } },
      required: ['task_id'],
    },
  },
  {
    name: 'dispatch_agent',
    description: 'Allowlisted workflow dispatcher (NOT an autonomous model coder): dispatches an owner-approved task to run one allowlisted GitHub Actions workflow on ref main. No code is written or changed by this tool. Requires an approved task (owner approval, or the docs-only policy for coder tasks). If another task on the same workflow is stuck in flight, its status is refreshed once and dispatch is retried once.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', pattern: '^task_[0-9a-f]{24}$' } },
      required: ['task_id'],
    },
  },
  {
    name: 'get_task_status',
    description: 'Retrieves the current status of a task.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', pattern: '^task_[0-9a-f]{24}$' } },
      required: ['task_id'],
    },
  },
  {
    name: 'get_task_result',
    description: 'Retrieves the detailed results of a completed or failed task, including job and step conclusions.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', pattern: '^task_[0-9a-f]{24}$' } },
      required: ['task_id'],
    },
  },
  {
    name: 'run_tests',
    description: 'Creates a \'run_tests\' task and immediately requests approval for it. It does NOT dispatch the task.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        idempotency_key: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$' },
        workflow: { type: 'string', optional: true },
      },
      required: ['title', 'idempotency_key'],
    },
  },
];

async function sha256Hex(text) {
  const textEncoder = new TextEncoder();
  const data = textEncoder.encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hexHash = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  return hexHash;
}

function validateArgs(toolName, args) {
  const toolDef = TASK_TOOLS.find((t) => t.name === toolName);
  if (!toolDef) {
    return { ok: false, error: 'unknown_tool' };
  }

  const schema = toolDef.inputSchema;
  for (const key of schema.required || []) {
    if (args[key] === undefined) {
      return { ok: false, error: `invalid_args: missing required field '${key}'` };
    }
  }

  for (const [key, propSchema] of Object.entries(schema.properties)) {
    const value = args[key];
    if (value === undefined) continue;

    if (propSchema.type && typeof value !== propSchema.type) {
      return { ok: false, error: `invalid_args: field '${key}' must be of type '${propSchema.type}'` };
    }

    if (propSchema.pattern && !new RegExp(propSchema.pattern).test(value)) {
      return { ok: false, error: `invalid_args: field '${key}' has invalid format` };
    }

    if (propSchema.enum && !propSchema.enum.includes(value)) {
      return { ok: false, error: `invalid_args: field '${key}' has invalid value` };
    }

    if (propSchema.minLength && value.length < propSchema.minLength) {
      return { ok: false, error: `invalid_args: field '${key}' too short` };
    }

    if (propSchema.maxLength && value.length > propSchema.maxLength) {
      return { ok: false, error: `invalid_args: field '${key}' too long` };
    }
  }
  return { ok: true };
}

function hasScope(scopes, requiredScope) {
  return scopes.includes(requiredScope);
}

// Finds the draft pull request that the coder workflow opened for this task's branch.
// Read-only. Returns null when there is no coder branch, no matching PR, or the lookup fails.
async function lookupDraftPr({ store, task, env, fetchImpl, timeoutMs }) {
  try {
    if (typeof store.coderGetClaim !== 'function') return null;
    const claim = await store.coderGetClaim(task.id);
    const branch = claim && claim.result && claim.result.branch;
    if (typeof branch !== 'string' || branch !== `bs/${task.id}`) return null;
    const owner = env.GH_OWNER;
    const repo = env.GH_TASK_REPO;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(
        `https://api.github.com/repos/${owner}/${repo}/pulls?state=all&per_page=5&head=${encodeURIComponent(owner + ':' + branch)}`,
        {
          headers: {
            Authorization: `Bearer ${env.GH_ACTIONS_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'bs-mcp',
          },
          signal: controller.signal,
        }
      );
      if (!response || !response.ok) return null;
      const list = await response.json();
      if (!Array.isArray(list)) return null;
      const pr = list.find(
        (x) => x && x.head && x.head.ref === branch && x.head.repo && String(x.head.repo.full_name).toLowerCase() === `${owner}/${repo}`.toLowerCase()
      );
      if (!pr) return null;
      return {
        number: pr.number,
        html_url: pr.html_url,
        draft: Boolean(pr.draft),
        state: pr.state,
        merged: Boolean(pr.merged_at),
      };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch {
    return null;
  }
}

export async function callTaskTool(name, args, ctx) {
  const { store, env, fetchImpl, scopes, actor, now, randomHex } = ctx;
  const timeoutMs = ctx.timeoutMs || 8000;

  const validation = validateArgs(name, args);
  if (!validation.ok) {
    return validation;
  }

  const needsTaskScope = [
    'create_task',
    'plan_task',
    'request_approval',
    'dispatch_agent',
    'run_tests',
  ].includes(name);
  const needsReadScope = ['get_task_status', 'get_task_result'].includes(name);

  if (
    (needsTaskScope && !hasScope(scopes, 'mcp:task')) ||
    (needsReadScope && !hasScope(scopes, 'mcp:read') && !hasScope(scopes, 'mcp:task'))
  ) {
    return { ok: false, error: 'insufficient_scope' };
  }

  try {
    switch (name) {
      case 'create_task': {
        const taskId = 'task_' + randomHex(12);
        const workflowList = WORKFLOWS[args.kind];
        if (!workflowList) {
          return { ok: false, error: 'invalid_args: unknown task kind' };
        }
        const workflow = args.workflow || workflowList[0];
        let spec = null;
        if (args.kind === 'coder_change') {
          if (typeof args.spec_goal !== 'string' || typeof args.spec_paths !== 'string') {
            return { ok: false, error: 'invalid_args: bad coder_change spec' };
          }
          const goal = args.spec_goal.trim();
          if (goal.length < 10 || goal.length > 4000) {
            return { ok: false, error: 'invalid_args: bad coder_change spec' };
          }
          const paths = args.spec_paths
            .split(/\r?\n/)
            .map((p) => p.trim())
            .filter((p) => p.length > 0);
          if (paths.length < 1 || paths.length > 12) {
            return { ok: false, error: 'invalid_args: bad coder_change spec' };
          }
          const allowedRoots = new Set(['tests', 'scripts', 'docs']);
          for (const p of paths) {
            if (p.length > 200 || p.startsWith('/') || p.includes('\\')) {
              return { ok: false, error: 'invalid_args: bad coder_change spec' };
            }
            const segs = p.split('/');
            if (segs.length === 0 || segs.some((s) => s === '' || s === '..')) {
              return { ok: false, error: 'invalid_args: bad coder_change spec' };
            }
            if (!allowedRoots.has(segs[0])) {
              return { ok: false, error: 'invalid_args: bad coder_change spec' };
            }
          }
          if (args.plan_sha256 !== undefined) {
            const planCheck = validatePlan({ title: 'plan', paths, rationale: '' });
            if (!planCheck.ok) {
              return { ok: false, error: 'invalid_args: plan outside scope' };
            }
            const expected = await planSha256(goal, paths);
            if (expected !== args.plan_sha256) {
              return { ok: false, error: 'invalid_args: plan_sha256 mismatch' };
            }
            spec = { goal, paths, plan_sha256: args.plan_sha256 };
          } else {
            spec = { goal, paths };
          }
        } else if (args.spec_goal !== undefined || args.spec_paths !== undefined) {
          return { ok: false, error: 'invalid_args: spec only allowed for coder_change' };
        }
        if (!workflowList.includes(workflow)) {
          return { ok: false, error: 'invalid_args: workflow not allowed for this kind' };
        }
        const result = await store.createTask({
          id: taskId,
          idem_key: args.idempotency_key,
          kind: args.kind,
          title: args.title,
          workflow,
          spec,
          now: now(),
        });
        return { ok: true, data: { task_id: result.task.id, created: result.created, status: result.task.status } };
      }

      case 'plan_task': {
        if (typeof ctx.listRepoFiles !== 'function' || typeof ctx.planModel !== 'function') {
          return { ok: false, error: 'planner_unavailable' };
        }
        const goal = args.goal.trim();
        const listed = await ctx.listRepoFiles();
        if (!listed || !listed.ok || !Array.isArray(listed.paths)) {
          return { ok: false, error: 'planner_unavailable' };
        }
        const files = filterPlannableFiles(listed.paths);
        const promptRes = buildPlanPrompt({ goal, files });
        if (!promptRes.ok) {
          return { ok: false, error: 'invalid_args: bad goal' };
        }
        const modelRes = await ctx.planModel(promptRes.prompt);
        if (!modelRes || !modelRes.ok || typeof modelRes.text !== 'string') {
          return { ok: false, error: modelRes && modelRes.error === 'model_quota' ? 'model_quota' : 'planner_failed' };
        }
        const parsed = parsePlanText(modelRes.text);
        if (!parsed.ok) {
          return { ok: false, error: 'plan_invalid: ' + parsed.error };
        }
        const valid = validatePlan(parsed.plan);
        if (!valid.ok) {
          return { ok: false, error: 'plan_invalid: ' + valid.error };
        }
        const sha = await planSha256(goal, valid.plan.paths);
        return {
          ok: true,
          data: {
            plan: valid.plan,
            spec_goal: goal,
            spec_paths: valid.plan.paths.join('\n'),
            plan_sha256: sha,
            executed: false,
            approved: false,
          },
        };
      }

      case 'request_approval': {
        const task = await store.getTask(args.task_id);
        if (!task) {
          return { ok: false, error: 'not_found' };
        }

        if (
          env.AUTO_APPROVE_POLICY_CODE === CODE_POLICY_ID &&
          task.status === 'awaiting_approval' &&
          codePolicyEligible(task)
        ) {
          const codeMaxRaw = Number(env.AUTO_APPROVE_MAX_PER_DAY);
          const code_max_per_day = codeMaxRaw > 0 ? Math.min(codeMaxRaw, CODE_POLICY_RULES.maxPerDay) : CODE_POLICY_RULES.maxPerDay;
          const codeResult = await store.approveByPolicy(args.task_id, {
            now: now(),
            policy_id: CODE_POLICY_ID,
            policy_hash: await canonicalSha256(CODE_POLICY_RULES),
            task_binding: await taskBinding(task),
            approved_by: 'policy:' + CODE_POLICY_ID,
            requested_by: actor,
            max_per_day: code_max_per_day,
          });
          if (codeResult.ok) {
            return {
              ok: true,
              data: {
                task_id: args.task_id,
                status: 'approved',
                approval_mode: 'policy',
                policy_id: CODE_POLICY_ID,
                approved_by: 'policy:' + CODE_POLICY_ID,
                task_binding: codeResult.task.approval.task_binding,
                note: 'Auto-approved by the tested-code policy (code change must include a test). No human approval click happened. Audit record stored on the task.',
              },
            };
          }
        }
        if (
          env.AUTO_APPROVE_POLICY === AUTO_APPROVE_POLICY_ID &&
          task.status === 'awaiting_approval' &&
          policyEligible(task)
        ) {
          const maxPerDayRaw = Number(env.AUTO_APPROVE_MAX_PER_DAY);
          const max_per_day =
            maxPerDayRaw > 0
              ? Math.min(maxPerDayRaw, AUTO_APPROVE_POLICY_RULES.maxPerDay)
              : AUTO_APPROVE_POLICY_RULES.maxPerDay;

          const result = await store.approveByPolicy(args.task_id, {
            now: now(),
            policy_id: AUTO_APPROVE_POLICY_ID,
            policy_hash: await canonicalSha256(AUTO_APPROVE_POLICY_RULES),
            task_binding: await taskBinding(task),
            approved_by: 'policy:' + AUTO_APPROVE_POLICY_ID,
            requested_by: actor,
            max_per_day,
          });

          if (result.ok) {
            return {
              ok: true,
              data: {
                task_id: args.task_id,
                status: 'approved',
                approval_mode: 'policy',
                policy_id: AUTO_APPROVE_POLICY_ID,
                approved_by: 'policy:' + AUTO_APPROVE_POLICY_ID,
                requested_by: actor,
                note: 'Auto-approved by the owner-enabled docs-only policy. No human approval click happened. Audit record stored on the task.',
              },
            };
          }
        }

        const token = randomHex(32);
        const token_hash = await sha256Hex(token);
        const expires_at = new Date(Date.parse(now()) + 15 * 60 * 1000).toISOString();

        const result = await store.requestApproval(args.task_id, {
          token_hash,
          expires_at,
          now: now(),
        });
        if (!result.ok) {
          return { ok: false, error: result.error };
        }

        const approval_url = `${env.PUBLIC_BASE}/approve?t=${token}`;
        return {
          ok: true,
          data: {
            task_id: args.task_id,
            status: result.task.status,
            approval_url,
            expires_at,
            note: 'Only the owner can approve, in a browser; this tool cannot approve.',
          },
        };
      }

      case 'dispatch_agent': {
        if (!env.GH_ACTIONS_TOKEN || !env.GH_OWNER || !env.GH_TASK_REPO) {
          return { ok: false, error: 'actions_token_unavailable' };
        }
        const owner = env.GH_OWNER;
        const repo = env.GH_TASK_REPO;

        const task = await store.getTask(args.task_id);
        if (!task) {
          return { ok: false, error: 'not_found' };
        }

        const workflowList = WORKFLOWS[task.kind];
        if (!workflowList || !workflowList.includes(task.workflow)) {
          await store.failDispatch(args.task_id, { now: now(), error: 'invalid_workflow_config_at_dispatch' });
          return { ok: false, error: 'invalid_workflow_config_at_dispatch' };
        }

        if (task.approval && task.approval.mode === 'policy') {
          const binding = await taskBinding(task);
          const eligibleNow = task.approval.policy_id === CODE_POLICY_ID ? codePolicyEligible(task) : policyEligible(task);
          if (binding !== task.approval.task_binding || !eligibleNow) {
            return { ok: false, error: 'policy_binding_mismatch' };
          }
        }

        let beginDispatchResult = await store.beginDispatch(args.task_id, { now: now() });
        if (!beginDispatchResult.ok && beginDispatchResult.error === 'workflow_busy' && beginDispatchResult.busy_task_id) {
          // one bounded reconcile of the blocking task via the status tool, then exactly one retry
          await callTaskTool('get_task_status', { task_id: beginDispatchResult.busy_task_id }, ctx);
          beginDispatchResult = await store.beginDispatch(args.task_id, { now: now() });
        }
        if (!beginDispatchResult.ok) {
          return { ok: false, error: beginDispatchResult.error };
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const response = await fetchImpl(
            `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${task.workflow}/dispatches`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.GH_ACTIONS_TOKEN}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'bs-mcp',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(task.kind === 'coder_change' ? { ref: 'main', return_run_details: true, inputs: { task_id: task.id } } : { ref: 'main', return_run_details: true }),
              signal: controller.signal,
            }
          );
          clearTimeout(timeoutId);

          if (response.status === 200) {
            const data = await response.json();
            const runId = data.workflow_run_id || data.run_id;
            if (runId && (typeof runId === 'number' || (typeof runId === 'string' && !isNaN(parseInt(runId, 10)) && parseInt(runId, 10) > 0))) {
              await store.recordRun(args.task_id, {
                run_id: String(runId),
                run_status: 'queued',
                conclusion: null,
                html_url: data.html_url || data.run_url || null,
                now: now(),
              });
              return {
                ok: true,
                data: {
                  task_id: args.task_id,
                  status: 'dispatched',
                  workflow: task.workflow,
                  run_id: String(runId)
                },
              };
            } else {
              await store.markDispatchUnknown(args.task_id, { now: now(), error: 'dispatch_run_unidentified' });
              return { ok: false, error: 'dispatch_run_unidentified_manual_reconcile' };
            }
          } else if (response.status === 204) {
            await store.markDispatchUnknown(args.task_id, { now: now(), error: 'dispatch_run_unidentified' });
            return { ok: false, error: 'dispatch_run_unidentified_manual_reconcile' };
          } else {
            const errorText = await response.text();
            await store.failDispatch(args.task_id, { now: now(), error: `dispatch_failed_http_${response.status}_${errorText.substring(0, 100)}` });
            return { ok: false, error: `dispatch_failed_http_${response.status}` };
          }
        } catch (e) {
          clearTimeout(timeoutId);
          const errorMsg = e.name === 'AbortError' ? 'timeout' : e.message;
          await store.markDispatchUnknown(args.task_id, { now: now(), error: `dispatch_network_error_${errorMsg}` });
          return { ok: false, error: 'dispatch_unknown_check_status' };
        }
      }

      case 'get_task_status': {
        const task = await store.getTask(args.task_id);
        if (!task) {
          return { ok: false, error: 'not_found' };
        }

        let currentTask = task;

        // Auto-refresh logic for 'dispatched' status when run_id is known
        if (
          currentTask.run &&
          currentTask.run.run_id &&
          currentTask.status === 'dispatched' &&
          env.GH_ACTIONS_TOKEN &&
          env.GH_OWNER &&
          env.GH_TASK_REPO
        ) {
          const owner = env.GH_OWNER;
          const repo = env.GH_TASK_REPO;
          const runId = currentTask.run.run_id;

          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

          try {
            const response = await fetchImpl(
              `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`,
              {
                headers: {
                  Authorization: `Bearer ${env.GH_ACTIONS_TOKEN}`,
                  Accept: 'application/vnd.github+json',
                  'X-GitHub-Api-Version': '2022-11-28',
                  'User-Agent': 'bs-mcp',
                },
                signal: controller.signal,
              }
            );
            clearTimeout(timeoutId);

            if (response.ok) {
              const data = await response.json();
              const repoFullNameMatch = data.repository && typeof data.repository.full_name === 'string' && data.repository.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase();
              const headBranchMatch = data.head_branch === 'main';
              const eventMatch = data.event === 'workflow_dispatch';
              const headShaMatch = typeof data.head_sha === 'string' && /^[0-9a-f]{40}$/.test(data.head_sha);
              const actorMatch = data.actor?.login && typeof env.GH_OWNER === 'string' && data.actor.login.toLowerCase() === env.GH_OWNER.toLowerCase();

              if (
                String(data.id) === runId &&
                data.path.endsWith('/' + currentTask.workflow) &&
                repoFullNameMatch &&
                headBranchMatch &&
                eventMatch &&
                headShaMatch &&
                actorMatch
              ) {

                const recordResult = await store.recordRun(args.task_id, {
                  run_id: String(data.id),
                  run_status: data.status,
                  conclusion: data.conclusion,
                  html_url: data.html_url,
                  now: now(),
                });
                if (recordResult.ok) {
                  currentTask = recordResult.task; // Update task with new state
                }
              } else {
                console.warn(`Run validation failed for task ${args.task_id}, run ${runId}. Data: ${JSON.stringify(data)}`);
                // Add a note to the current task about validation failure, without changing status
                currentTask.notes = { ...currentTask.notes, run_validation_failed: true, validation_data: data };
              }
            } else {
              console.error(`GitHub API error fetching run ${runId}: ${response.status} ${await response.text()}`);
            }
          } catch (e) {
            clearTimeout(timeoutId);
            console.error(`Network error fetching GitHub run ${runId}: ${e.message}`);
          }
        } else if (currentTask.status === 'dispatch_unknown') {
          // Do nothing automatic for 'dispatch_unknown'. Manual reconcile required.
        }

        const runInfo = currentTask.run
          ? {
              run_id: currentTask.run.run_id,
              run_status: currentTask.run.run_status,
              conclusion: currentTask.run.conclusion,
              html_url: currentTask.run.html_url,
            }
          : null;

        return {
          ok: true,
          data: {
            task_id: currentTask.id,
            kind: currentTask.kind,
            title: currentTask.title,
            workflow: currentTask.workflow,
            status: currentTask.status,
            created_at: currentTask.created_at,
            history: currentTask.history,
            run: runInfo,
            ...(currentTask.status === 'dispatch_unknown' && { note: 'run could not be identified; manual reconcile required, no automatic re-dispatch' })
          },
        };
      }

      case 'get_task_result': {
        let task = await store.getTask(args.task_id);
        if (!task) {
          return { ok: false, error: 'not_found' };
        }

        // Attempt to refresh status first, similar to get_task_status
        if (
          (task.status === 'dispatched' || task.status === 'dispatch_unknown') &&
          env.GH_ACTIONS_TOKEN &&
          env.GH_OWNER &&
          env.GH_TASK_REPO &&
          task.dispatch?.at
        ) {
          const statusRefreshResult = await callTaskTool(
            'get_task_status',
            { task_id: args.task_id },
            ctx
          );
          if (statusRefreshResult.ok) {
            task = await store.getTask(args.task_id); // Re-fetch updated task
          } else {
            console.warn(`Failed to refresh status for ${args.task_id}: ${statusRefreshResult.error}`);
          }
        }

        if (!['completed', 'failed'].includes(task.status)) {
          return { ok: false, error: 'not_finished' };
        }
        if (!task.run_id) {
          return { ok: false, error: 'no_run_information' };
        }

        if (!env.GH_ACTIONS_TOKEN || !env.GH_OWNER || !env.GH_TASK_REPO) {
          return { ok: false, error: 'actions_token_unavailable' };
        }
        const owner = env.GH_OWNER;
        const repo = env.GH_TASK_REPO;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const response = await fetchImpl(
            `https://api.github.com/repos/${owner}/${repo}/actions/runs/${task.run_id}/jobs?per_page=30`,
            {
              headers: {
                Authorization: `Bearer ${env.GH_ACTIONS_TOKEN}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'bs-mcp',
              },
              signal: controller.signal,
            }
          );
          clearTimeout(timeoutId);

          if (response.ok) {
            const data = await response.json();
            const jobs = (data.jobs || []).map((job) => ({
              name: job.name,
              status: job.status,
              conclusion: job.conclusion,
              steps: (job.steps || []).map((step) => ({
                name: step.name,
                conclusion: step.conclusion,
              })),
            }));
            return {
              ok: true,
              data: {
                task_id: task.id,
                status: task.status,
                conclusion: task.run?.conclusion || null,
                html_url: task.run?.html_url || null,
                jobs,
                pull_request: await lookupDraftPr({ store, task, env, fetchImpl, timeoutMs }),
                coder: await (async () => {
                  let coder = null;
                  if (typeof store.coderGetClaim === 'function') {
                    try {
                      const claim = await store.coderGetClaim(task.id);
                      if (claim && claim.result && typeof claim.result === 'object') {
                        coder = {
                          state: claim.state,
                          branch: claim.result.branch ?? null,
                          diff_stat: claim.result.diff_stat ?? null,
                          tests_exit_code: claim.result.tests_exit_code ?? null,
                          log_sha256: claim.result.log_sha256 ?? null,
                          test_summary: claim.result.test_summary ?? null,
                          test_summary_untrusted: true,
                        };
                      } else if (claim) {
                        coder = {
                          state: claim.state,
                          branch: null,
                          diff_stat: null,
                          tests_exit_code: null,
                          log_sha256: null,
                        };
                      }
                    } catch {
                      coder = null;
                    }
                  }
                  return coder;
                })(),
              },
            };
          } else {
            const errorText = await response.text();
            return { ok: false, error: `github_jobs_fetch_failed_http_${response.status}_${errorText.substring(0, 100)}` };
          }
        } catch (e) {
          clearTimeout(timeoutId);
          const errorMsg = e.name === 'AbortError' ? 'timeout' : e.message;
          return { ok: false, error: `github_jobs_fetch_network_error_${errorMsg}` };
        }
      }

      case 'run_tests': {
        const taskId = 'task_' + randomHex(12);
        const workflowList = WORKFLOWS['run_tests'];
        if (!workflowList) {
          return { ok: false, error: 'internal_error: run_tests workflow list missing' };
        }
        const workflow = args.workflow || workflowList[0];
        if (!workflowList.includes(workflow)) {
          return { ok: false, error: 'invalid_args: workflow not allowed for run_tests kind' };
        }

        const createTaskResult = await store.createTask({
          id: taskId,
          idem_key: args.idempotency_key,
          kind: 'run_tests',
          title: args.title,
          workflow,
          now: now(),
        });
        if (!createTaskResult.ok && !createTaskResult.created) {
          // If task already exists, reuse it for approval request
          const existingTask = createTaskResult.task;
          if (existingTask.status !== 'awaiting_approval' && existingTask.status !== 'approved') {
             return { ok: false, error: 'task_already_in_progress_or_finished' };
          }
          const requestApprovalResult = await callTaskTool(
            'request_approval',
            { task_id: existingTask.id },
            ctx
          );
          return requestApprovalResult;
        }

        const requestApprovalResult = await callTaskTool(
          'request_approval',
          { task_id: taskId },
          ctx
        );
        return requestApprovalResult;
      }

      default:
        return { ok: false, error: 'unknown_tool' };
    }
  } catch (e) {
    console.error(`Internal error in callTaskTool for ${name}:`, e);
    return { ok: false, error: 'internal_error' };
  }
}
