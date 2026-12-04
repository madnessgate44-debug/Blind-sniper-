import { test } from 'node:test';
import assert from 'node:assert';
import { receiptKey, storeReceipt, listReceipts, summarize, handleDashboard, hasSession, resetRepoCache, DASHBOARD_HTML } from './dashboard.js';

class FakeKV {
  constructor() { this.m = new Map(); this.lists = 0; }
  async put(k, v, o) { this.m.set(k, { v, metadata: o?.metadata }); }
  async get(k) { const e = this.m.get(k); return e ? e.v : null; }
  async delete(k) { this.m.delete(k); }
  async list({ prefix }) {
    this.lists += 1;
    const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name, metadata: this.m.get(name).metadata }));
    return { keys, list_complete: true };
  }
}
const rc = (i, tool, outcome) => ({ request_id: 'r' + i, actor: 'owner', scope: ['mcp:read'], tool, outcome, ts_utc: new Date(Date.UTC(2026, 11, 4, 11, 0, i)).toISOString() });

test('keys sort newest first', () => {
  assert.ok(receiptKey(rc(5, 't', 'success')) < receiptKey(rc(1, 't', 'success')));
});

test('store then list: newest first, filters by tool and outcome', async () => {
  const kv = new FakeKV();
  await storeReceipt(kv, rc(1, 'read_file', 'success'));
  await storeReceipt(kv, rc(2, 'read_file', 'error_not_found'));
  await storeReceipt(kv, rc(3, 'search_code', 'success'));
  const all = await listReceipts(kv, {});
  assert.deepEqual(all.receipts.map((r) => r.request_id), ['r3', 'r2', 'r1']);
  assert.deepEqual((await listReceipts(kv, { tool: 'read_file' })).receipts.map((r) => r.request_id), ['r2', 'r1']);
  assert.deepEqual((await listReceipts(kv, { outcome: 'failure' })).receipts.map((r) => r.request_id), ['r2']);
  assert.deepEqual((await listReceipts(kv, { outcome: 'error_not_found' })).receipts.map((r) => r.request_id), ['r2']);
  assert.equal((await listReceipts(kv, { limit: 1 })).receipts.length, 1);
});

test('stored receipt carries no extra fields and a failing store does not throw', async () => {
  const kv = new FakeKV();
  await storeReceipt(kv, { ...rc(1, 't', 'success'), arguments: { token: 'x' } });
  const meta = [...kv.m.values()][0].metadata;
  assert.equal('arguments' in meta, false);
  assert.equal(await storeReceipt({ put: async () => { throw new Error('quota'); } }, rc(1, 't', 'success')), false);
  assert.equal(await storeReceipt(undefined, rc(1, 't', 'success')), false);
});

test('summarize counts per tool and lists failures', () => {
  const s = summarize([rc(1, 'a', 'success'), rc(2, 'a', 'error_x'), rc(3, 'b', 'success')]);
  assert.deepEqual(s.per_tool, { a: { total: 2, failed: 1 }, b: { total: 1, failed: 0 } });
  assert.equal(s.failures.length, 1);
});

const mkEnv = (kv) => ({ OAUTH_KV: kv, PUBLIC_BASE: 'https://x.test', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 's', OWNER_LOGIN: 'owner', GH_OWNER: 'o', GH_REPO: 'r' });
const hex = (n) => 'a'.repeat(n * 2);
const deps = (fetchImpl) => ({ fetchImpl, now: () => '2026-12-04T11:00:00.000Z', randomHex: hex });
const req = (path, cookie) => new Request('https://x.test' + path, { headers: cookie ? { Cookie: cookie } : {} });

test('no session: page redirects to GitHub, API returns 401, other paths ignored', async () => {
  const kv = new FakeKV(); const env = mkEnv(kv);
  const page = await handleDashboard(req('/dashboard'), env, deps(fetch));
  assert.equal(page.status, 302);
  assert.ok(page.headers.get('Location').startsWith('https://github.com/login/oauth/authorize'));
  assert.equal((await handleDashboard(req('/api/receipts'), env, deps(fetch))).status, 401);
  assert.equal((await handleDashboard(req('/api/state'), env, deps(fetch))).status, 401);
  assert.equal(await handleDashboard(req('/other'), env, deps(fetch)), null);
});

test('callback: non-owner is refused, owner gets a session cookie', async () => {
  const kv = new FakeKV(); const env = mkEnv(kv);
  const f = (login) => async (u) => String(u).includes('access_token') ? Response.json({ access_token: 't' }) : Response.json({ login });
  await kv.put('dash_state:' + hex(16), '1');
  const bad = await handleDashboard(req('/callback/approve?code=c&state=' + hex(16)), env, deps(f('mallory')));
  assert.equal(bad.status, 403);
  await kv.put('dash_state:' + hex(16), '1');
  const good = await handleDashboard(req('/callback/approve?code=c&state=' + hex(16)), env, deps(f('Owner')));
  assert.equal(good.status, 302);
  assert.match(good.headers.get('Set-Cookie'), /bs_dash=a{32}; .*HttpOnly/);
  assert.equal((await handleDashboard(req('/callback/approve?code=c&state=zzz'), env, deps(f('owner')))), null);
});

test('with session: receipts API, state API, page', async () => {
  const kv = new FakeKV(); const env = mkEnv(kv); resetRepoCache();
  await kv.put('dash_session:' + hex(16), '1');
  await storeReceipt(kv, rc(1, 'read_file', 'success'));
  await storeReceipt(kv, rc(2, 'read_file', 'error_boom'));
  const cookie = 'bs_dash=' + hex(16);
  assert.equal(await hasSession(req('/x', cookie), env), true);
  assert.equal(await hasSession(req('/x', 'bs_dash=nope'), env), false);
  const r = await (await handleDashboard(req('/api/receipts?tool=read_file&outcome=failure', cookie), env, deps(fetch))).json();
  assert.deepEqual(r.receipts.map((x) => x.request_id), ['r2']);
  const gh = async (u) => {
    u = String(u);
    if (u.includes('/actions/')) return Response.json({ workflow_runs: [{ id: 9, status: 'completed', conclusion: 'success', head_sha: 'abcdef123', display_title: 'T', updated_at: 'z', html_url: 'h' }] });
    if (u.includes('state=open')) return Response.json([{ number: 7, title: 'P', draft: false, html_url: 'h' }]);
    if (u.includes('state=closed')) return Response.json([{ number: 6, title: 'M', merged_at: 'z', html_url: 'h' }, { number: 5, title: 'X', merged_at: null, html_url: 'h' }]);
    if (u.includes('/commits')) return Response.json([{ sha: 'deadbeef00', html_url: 'h', commit: { message: 'msg\nbody', committer: { date: 'z' } } }]);
    return new Response('no', { status: 404 });
  };
  const s = await (await handleDashboard(req('/api/state', cookie), env, deps(gh))).json();
  assert.equal(s.summary.per_tool.read_file.failed, 1);
  assert.equal(s.recent.length, 2);
  assert.equal(s.repo.latest_deploy.sha, 'abcdef1');
  assert.equal(s.repo.open_prs.count, 1);
  assert.deepEqual(s.repo.merged_prs.items.map((p) => p.number), [6]);
  assert.equal(s.repo.last_commit.message, 'msg');
  const failing = async () => new Response('no', { status: 500 });
  resetRepoCache();
  const s2 = await (await handleDashboard(req('/api/state', cookie), env, deps(failing))).json();
  assert.equal(s2.repo.latest_deploy.error, 'github_500');
  const page = await handleDashboard(req('/dashboard', cookie), env, deps(fetch));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Live feed/);
});

test('page inline script is valid JavaScript', () => {
  const m = DASHBOARD_HTML.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(m);
  new Function(m[1]);
});

test('dashboard worker truth matches the status tool, no execution claim', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  for (const lit of ["worker: 'not_activated'", "worker_note: 'no autonomous coding worker or daemon is running'", "task_backend: 'allowlisted_workflow_dispatcher_owner_approval_required_no_model_coder'"]) {
    assert.ok(src.includes(lit), 'status tool changed: ' + lit);
  }
  const dsrc = readFileSync(new URL('./dashboard.js', import.meta.url), 'utf8');
  for (const lit of ["worker: 'not_activated'", "worker_note: 'no autonomous coding worker or daemon is running'", "task_backend: 'allowlisted_workflow_dispatcher_owner_approval_required_no_model_coder'", 'dispatch_configured']) {
    assert.ok(dsrc.includes(lit), 'dashboard missing: ' + lit);
  }
  assert.ok(!dsrc.includes('task_execution_enabled'), 'old misleading flag still present');
});

test('401 on /mcp writes one rejection receipt per reason per window, no body or token stored', async () => {
  const { recordRejection } = await import('./reject_receipt.js');
  const kv = new FakeKV();
  const env = { OAUTH_KV: kv };
  const mk = (headers) => new Request('https://x.example/mcp', { method: 'POST', headers, body: '{"secret":"body"}' });
  const t0 = () => new Date(Date.UTC(2026, 11, 4, 12, 0, 0));
  assert.equal(await recordRejection(mk({}), new Response(null, { status: 401 }), env, t0), true);
  assert.equal(await recordRejection(mk({}), new Response(null, { status: 401 }), env, t0), false);
  assert.equal(await recordRejection(mk({ authorization: 'Bearer SECRETTOKEN' }), new Response(null, { status: 401 }), env, t0), true);
  assert.equal(await recordRejection(mk({}), new Response(null, { status: 200 }), env, t0), false);
  assert.equal(await recordRejection(new Request('https://x.example/other'), new Response(null, { status: 401 }), env, t0), false);
  const later = () => new Date(Date.UTC(2026, 11, 4, 12, 11, 0));
  assert.equal(await recordRejection(mk({}), new Response(null, { status: 401 }), env, later), true);
  const all = await listReceipts(kv, { limit: 50 });
  assert.equal(all.receipts.length, 3);
  assert.deepEqual(all.receipts.map((r) => r.outcome).sort(), ['error_unauthorized_invalid_token', 'error_unauthorized_no_token', 'error_unauthorized_no_token']);
  assert.ok(!JSON.stringify([...kv.m.entries()]).includes('SECRETTOKEN'));
  assert.ok(!JSON.stringify([...kv.m.entries()]).includes('secret'));
});

test('scope rejection writes a receipt before returning insufficient_scope', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const i = src.indexOf('if (!taskToolScopeOk(toolName, scope))');
  assert.ok(i > 0);
  const block = src.slice(i, i + 700);
  assert.ok(block.includes("outcome: 'error_insufficient_scope'"));
  assert.ok(block.indexOf('storeReceipt') < block.indexOf('return insufficientScope'));
});

test('get_task_result returns the draft PR for the coder branch, and null when none or lookup fails', async () => {
  const { callTaskTool } = await import('./tools_task.js');
  const task = { id: 'task_0123456789abcdef01234567', status: 'completed', run_id: '9', run: { conclusion: 'success', html_url: 'https://run' }, kind: 'coder_change' };
  const store = {
    getTask: async () => task,
    coderGetClaim: async () => ({ state: 'result_recorded', result: { branch: 'bs/task_0123456789abcdef01234567', diff_stat: 'd', tests_exit_code: 0, log_sha256: 'x' } }),
  };
  const env = { GH_ACTIONS_TOKEN: 't', GH_OWNER: 'own', GH_TASK_REPO: 'rep' };
  const mkFetch = (prs, prOk = true) => async (url) => {
    if (String(url).includes('/pulls?')) return prOk ? Response.json(prs) : new Response('no', { status: 500 });
    return Response.json({ jobs: [] });
  };
  const ctx = (f) => ({ store, env, fetchImpl: f, scopes: ['mcp:read', 'mcp:task'], actor: 'a', now: () => 'n', randomHex: () => 'ab' });
  const good = [{ number: 7, html_url: 'https://github.com/own/rep/pull/7', draft: true, state: 'open', merged_at: null, head: { ref: 'bs/task_0123456789abcdef01234567', repo: { full_name: 'own/rep' } } }];
  const r1 = await callTaskTool('get_task_result', { task_id: 'task_0123456789abcdef01234567' }, ctx(mkFetch(good)));
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.data.pull_request, { number: 7, html_url: 'https://github.com/own/rep/pull/7', draft: true, state: 'open', merged: false });
  const other = [{ number: 8, html_url: 'h', draft: true, state: 'open', head: { ref: 'bs/other', repo: { full_name: 'own/rep' } } }];
  assert.equal((await callTaskTool('get_task_result', { task_id: 'task_0123456789abcdef01234567' }, ctx(mkFetch(other)))).data.pull_request, null);
  assert.equal((await callTaskTool('get_task_result', { task_id: 'task_0123456789abcdef01234567' }, ctx(mkFetch([], false)))).data.pull_request, null);
});
