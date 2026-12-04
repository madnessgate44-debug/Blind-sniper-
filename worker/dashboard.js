// Blind Sniper dashboard: durable receipts in KV, read API, and owner-only page.
// Receipts are stored as KV key metadata (no value), so one list call returns them newest first.

const PREFIX = 'rcpt:';
const MAX_TS = 9999999999999;
const TTL_SECONDS = 30 * 24 * 3600;
const SESSION_TTL = 12 * 3600;
const REPO_CACHE_SECONDS = 60;

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

export function receiptKey(receipt) {
  const ms = Date.parse(receipt.ts_utc);
  const rev = String(MAX_TS - (Number.isFinite(ms) ? ms : 0)).padStart(13, '0');
  return `${PREFIX}${rev}:${clip(receipt.request_id, 64)}`;
}

export function compactReceipt(r) {
  return {
    request_id: clip(r.request_id, 64),
    actor: clip(r.actor, 64),
    scope: Array.isArray(r.scope) ? r.scope.slice(0, 6).map((s) => clip(s, 32)) : [],
    tool: clip(r.tool, 64),
    outcome: clip(r.outcome, 96),
    ts_utc: clip(r.ts_utc, 32)
  };
}

export async function storeReceipt(kv, receipt) {
  if (!kv || typeof kv.put !== 'function') return false;
  try {
    await kv.put(receiptKey(receipt), '', { metadata: compactReceipt(receipt), expirationTtl: TTL_SECONDS });
    return true;
  } catch (e) {
    console.error('receipt_store_failed');
    return false;
  }
}

export async function listReceipts(kv, { tool, outcome, limit = 50 } = {}) {
  const max = Math.max(1, Math.min(Number(limit) || 50, 200));
  const out = [];
  let cursor;
  let scanned = 0;
  do {
    const page = await kv.list({ prefix: PREFIX, limit: 1000, cursor });
    for (const k of page.keys) {
      scanned += 1;
      const m = k.metadata;
      if (!m) continue;
      if (tool && m.tool !== tool) continue;
      if (outcome === 'failure' ? m.outcome === 'success' : outcome && m.outcome !== outcome) continue;
      out.push(m);
      if (out.length >= max) return { receipts: out, scanned, complete: false };
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && scanned < 1000);
  return { receipts: out, scanned, complete: !cursor };
}

export function summarize(receipts) {
  const perTool = {};
  const failures = [];
  for (const r of receipts) {
    const t = r.tool || '(unknown)';
    perTool[t] = perTool[t] || { total: 0, failed: 0 };
    perTool[t].total += 1;
    if (r.outcome !== 'success') {
      perTool[t].failed += 1;
      if (failures.length < 10) failures.push(r);
    }
  }
  return { total: receipts.length, per_tool: perTool, failures };
}

async function ghGet(env, fetchImpl, path) {
  const headers = { 'User-Agent': 'bs-mcp-dashboard', Accept: 'application/vnd.github+json' };
  if (env.GH_READ_TOKEN) headers.Authorization = `Bearer ${env.GH_READ_TOKEN}`;
  const res = await fetchImpl(`https://api.github.com${path}`, { headers });
  if (!res.ok) throw new Error(`github_${res.status}`);
  return res.json();
}

async function panel(fn) {
  try { return await fn(); } catch (e) { return { error: String(e.message || 'error').slice(0, 80) }; }
}

export async function fetchRepoState(env, fetchImpl, nowIso) {
  const repo = `${env.GH_OWNER}/${env.GH_REPO}`;
  const [deploy, open, closed, commit] = await Promise.all([
    panel(async () => {
      const d = await ghGet(env, fetchImpl, `/repos/${repo}/actions/workflows/deploy-worker.yml/runs?per_page=1`);
      const r = (d.workflow_runs || [])[0];
      return r ? { run_id: r.id, status: r.status, conclusion: r.conclusion, sha: String(r.head_sha).slice(0, 7), title: String(r.display_title).slice(0, 120), at: r.updated_at, url: r.html_url } : { none: true };
    }),
    panel(async () => {
      const d = await ghGet(env, fetchImpl, `/repos/${repo}/pulls?state=open&per_page=10`);
      return { count: d.length, items: d.slice(0, 5).map((p) => ({ number: p.number, title: String(p.title).slice(0, 100), draft: !!p.draft, url: p.html_url })) };
    }),
    panel(async () => {
      const d = await ghGet(env, fetchImpl, `/repos/${repo}/pulls?state=closed&per_page=30&sort=updated&direction=desc`);
      const merged = d.filter((p) => p.merged_at).slice(0, 5);
      return { items: merged.map((p) => ({ number: p.number, title: String(p.title).slice(0, 100), merged_at: p.merged_at, url: p.html_url })) };
    }),
    panel(async () => {
      const d = await ghGet(env, fetchImpl, `/repos/${repo}/commits?per_page=1`);
      const c = d[0];
      return c ? { sha: String(c.sha).slice(0, 7), message: String(c.commit.message).split('\n')[0].slice(0, 120), at: c.commit.committer.date, url: c.html_url } : { none: true };
    })
  ]);
  return { repo, fetched_at: nowIso, latest_deploy: deploy, open_prs: open, merged_prs: closed, last_commit: commit };
}

let repoCache = null;

export function resetRepoCache() { repoCache = null; }

// In-memory cache per Worker isolate: no KV writes, so the free write quota stays for receipts.
export async function getRepoState(env, fetchImpl, nowIso) {
  if (repoCache && Date.parse(nowIso) - Date.parse(repoCache.fetched_at) < REPO_CACHE_SECONDS * 1000) return repoCache;
  repoCache = await fetchRepoState(env, fetchImpl, nowIso);
  return repoCache;
}

const SEC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...SEC_HEADERS } });

function getCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export async function hasSession(request, env) {
  const id = getCookie(request, 'bs_dash');
  if (!id || !/^[0-9a-f]{32}$/.test(id)) return false;
  return (await env.OAUTH_KV.get('dash_session:' + id)) !== null;
}

export const DASH_PATHS = ['/dashboard', '/callback/approve', '/api/receipts', '/api/state'];
const CALLBACK = '/callback/approve'; // the only callback URL registered with the GitHub OAuth app

export async function handleDashboard(request, env, deps) {
  const { fetchImpl, now, randomHex } = deps;
  const url = new URL(request.url);
  const path = url.pathname;
  const base = env.PUBLIC_BASE;
  const ghBase = env.GITHUB_BASE || 'https://github.com';
  const ghApi = env.GITHUB_API_BASE || 'https://api.github.com';
  if (request.method !== 'GET' || !DASH_PATHS.includes(path)) return null;

  if (path === CALLBACK) {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    // Shared callback: only handle states this dashboard issued; task approvals fall through.
    if (!code || !state || (await env.OAUTH_KV.get('dash_state:' + state)) === null) return null;
    await env.OAUTH_KV.delete('dash_state:' + state);
    const tr = await fetchImpl(`${ghBase}/login/oauth/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'bs-mcp-status' },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: base + CALLBACK })
    });
    const td = tr.ok ? await tr.json() : {};
    if (!td.access_token) return new Response('Login failed', { status: 401 });
    const ur = await fetchImpl(`${ghApi}/user`, { headers: { Authorization: `Bearer ${td.access_token}`, 'User-Agent': 'bs-mcp-status' } });
    const ud = ur.ok ? await ur.json() : {};
    if (!ud.login || String(ud.login).toLowerCase() !== String(env.OWNER_LOGIN).toLowerCase()) {
      return new Response('Forbidden: owner only', { status: 403, headers: SEC_HEADERS });
    }
    const sid = randomHex(16);
    await env.OAUTH_KV.put('dash_session:' + sid, '1', { expirationTtl: SESSION_TTL });
    return new Response(null, {
      status: 302,
      headers: { Location: base + '/dashboard', 'Set-Cookie': `bs_dash=${sid}; Path=/; Max-Age=${SESSION_TTL}; HttpOnly; Secure; SameSite=Lax`, ...SEC_HEADERS }
    });
  }

  if (!(await hasSession(request, env))) {
    if (path !== '/dashboard') return json({ error: 'unauthorized' }, 401);
    const state = randomHex(16);
    await env.OAUTH_KV.put('dash_state:' + state, '1', { expirationTtl: 600 });
    const a = new URL(`${ghBase}/login/oauth/authorize`);
    a.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
    a.searchParams.set('redirect_uri', base + CALLBACK);
    a.searchParams.set('state', state);
    a.searchParams.set('scope', 'read:user');
    return Response.redirect(a.toString(), 302);
  }

  if (path === '/api/receipts') {
    const r = await listReceipts(env.OAUTH_KV, {
      tool: url.searchParams.get('tool') || undefined,
      outcome: url.searchParams.get('outcome') || undefined,
      limit: url.searchParams.get('limit') || 50
    });
    return json({ receipts: r.receipts, count: r.receipts.length, source: 'OAUTH_KV rcpt:* metadata' });
  }

  if (path === '/api/state') {
    const nowIso = now();
    const all = await listReceipts(env.OAUTH_KV, { limit: 200 });
    const repo = await getRepoState(env, fetchImpl, nowIso);
    return json({
      served_at: nowIso,
      worker: { service: 'bs-mcp-status', worker: 'not_activated', worker_note: 'no autonomous coding worker or daemon is running', task_backend: 'allowlisted_workflow_dispatcher_owner_approval_required_no_model_coder', dispatch_configured: Boolean(env.GH_ACTIONS_TOKEN && env.TASKS), receipt_store: 'KV (OAUTH_KV), 30 day expiry' },
      summary: summarize(all.receipts),
      recent: all.receipts,
      repo
    });
  }

  return new Response(DASHBOARD_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'", ...SEC_HEADERS } });
}

export const DASHBOARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Blind Sniper dashboard</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1218;color:#e6e9ef;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:0 0 6px;color:#9fb0c8;text-transform:uppercase;letter-spacing:.05em}
.src{font-size:11px;color:#6d7b90;margin-bottom:8px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin:12px 0}
.card{background:#171c26;border:1px solid #263041;border-radius:8px;padding:12px}
table{width:100%;border-collapse:collapse;font-size:12px}td,th{padding:4px 6px;border-bottom:1px solid #222b3a;text-align:left;vertical-align:top;word-break:break-all}
.ok{color:#5fd38d}.bad{color:#ff6b6b;font-weight:600}.muted{color:#6d7b90}.banner{background:#3a1519;border:1px solid #7a2a31;padding:8px;border-radius:6px;margin:8px 0}
select,button{background:#1e2533;color:#e6e9ef;border:1px solid #2f3b50;border-radius:4px;padding:3px 6px}a{color:#7cb7ff}
</style></head><body>
<h1>Blind Sniper</h1><div class="muted" id="stamp">loading...</div><button id="refresh">Refresh now</button>
<div id="failbanner"></div>
<div class="grid">
<div class="card"><h2>Worker</h2><div class="src">Source: /api/state, worker env flags</div><div id="worker"></div></div>
<div class="card"><h2>Repo</h2><div class="src">Source: /api/state, GitHub API (deploy-worker runs, pulls, commits), cached 60s</div><div id="repo"></div></div>
<div class="card"><h2>Calls per tool</h2><div class="src">Source: /api/state, KV receipts (last 200)</div><div id="tools"></div></div>
</div>
<div class="card"><h2>Failures</h2><div class="src">Source: KV receipts where outcome is not success</div><div id="fails"></div></div>
<div class="card" style="margin-top:12px"><h2>Live feed</h2><div class="src">Source: /api/state recent (KV receipts, newest first, last 200), refreshes every 45s while visible</div>
<div>tool <select id="ftool"><option value="">all</option></select> outcome <select id="fout"><option value="">all</option><option value="success">success</option><option value="failure">failure (any)</option></select></div>
<table id="feed"><thead><tr><th>time (UTC)</th><th>actor</th><th>tool</th><th>outcome</th><th>request id</th></tr></thead><tbody></tbody></table><div id="empty" class="muted"></div></div>
<script>
const $=id=>document.getElementById(id);
function el(tag,txt,cls){const e=document.createElement(tag);if(txt!=null)e.textContent=txt;if(cls)e.className=cls;return e}
function clear(n){while(n.firstChild)n.removeChild(n.firstChild)}
function line(parent,label,val,cls){const d=el('div');d.appendChild(el('span',label+': ','muted'));d.appendChild(el('span',val,cls));parent.appendChild(d)}
function link(parent,txt,href){const a=el('a',txt);a.href=href;a.target='_blank';a.rel='noreferrer';parent.appendChild(a)}
function renderRepo(r){const n=$('repo');clear(n);
const d=r.latest_deploy;if(d.error)line(n,'Latest deploy','unavailable ('+d.error+')','bad');else if(d.none)line(n,'Latest deploy','none');else{const x=el('div');x.appendChild(el('span','Latest deploy: ','muted'));link(x,d.status+'/'+(d.conclusion||'-')+' '+d.sha+' '+d.title,d.url);n.appendChild(x);line(n,'at',d.at)}
const o=r.open_prs;if(o.error)line(n,'Open PRs','unavailable ('+o.error+')','bad');else{line(n,'Open PRs',String(o.count)+(o.count>=10?'+':''));o.items.forEach(p=>{const x=el('div');link(x,'#'+p.number+' '+p.title+(p.draft?' (draft)':''),p.url);n.appendChild(x)})}
const m=r.merged_prs;if(m.error)line(n,'Merged PRs','unavailable ('+m.error+')','bad');else{line(n,'Recently merged','');m.items.forEach(p=>{const x=el('div');link(x,'#'+p.number+' '+p.title,p.url);x.appendChild(el('span',' '+p.merged_at,'muted'));n.appendChild(x)})}
const c=r.last_commit;if(c.error)line(n,'Last commit','unavailable ('+c.error+')','bad');else if(!c.none){const x=el('div');x.appendChild(el('span','Last commit: ','muted'));link(x,c.sha+' '+c.message,c.url);n.appendChild(x);line(n,'at',c.at)}}
async function state(){const res=await fetch('/api/state');if(!res.ok){$('stamp').textContent='state error '+res.status;return}const s=await res.json();last=s;
$('stamp').textContent='updated '+s.served_at;
const w=$('worker');clear(w);line(w,'service',s.worker.service);line(w,'worker (status tool)',s.worker.worker,'bad');line(w,'note',s.worker.worker_note);line(w,'task backend',s.worker.task_backend);line(w,'dispatch configured (credentials present, not a running coder)',String(s.worker.dispatch_configured));line(w,'receipt store',s.worker.receipt_store);line(w,'receipts in view',String(s.summary.total));
const t=$('tools');clear(t);const names=Object.keys(s.summary.per_tool).sort();if(!names.length)t.appendChild(el('div','No calls recorded yet.','muted'));
names.forEach(k=>{const v=s.summary.per_tool[k];const d=el('div');d.appendChild(el('span',k+': '+v.total+' calls'));if(v.failed)d.appendChild(el('span',' / '+v.failed+' failed','bad'));t.appendChild(d)});
const f=$('fails');clear(f);const fb=$('failbanner');clear(fb);
if(s.summary.failures.length){const b=el('div','Failures in view: '+s.summary.failures.length+' (latest: '+s.summary.failures[0].tool+' '+s.summary.failures[0].outcome+')','banner bad');fb.appendChild(b);s.summary.failures.forEach(r=>{const d=el('div');d.appendChild(el('span',r.ts_utc+' '+r.tool+' ','muted'));d.appendChild(el('span',r.outcome,'bad'));d.appendChild(el('span',' '+r.request_id,'muted'));f.appendChild(d)})}else f.appendChild(el('div','No failures in the last '+s.summary.total+' receipts.','ok'));
const sel=$('ftool');const have=new Set([...sel.options].map(o=>o.value));names.forEach(k=>{if(!have.has(k)){const o=el('option',k);o.value=k;sel.appendChild(o)}});
renderRepo(s.repo)}
let last=null;
function feed(){if(!last)return;const ft=$('ftool').value,fo=$('fout').value;
const rows=last.recent.filter(r=>(!ft||r.tool===ft)&&(!fo||(fo==='failure'?r.outcome!=='success':r.outcome===fo))).slice(0,50);
const tb=document.querySelector('#feed tbody');clear(tb);$('empty').textContent=rows.length?'':(last.recent.length?'Empty: no receipts match this filter.':'Empty: no tool calls recorded yet.');
rows.forEach(r=>{const tr=el('tr');tr.appendChild(el('td',r.ts_utc));tr.appendChild(el('td',r.actor||'-'));tr.appendChild(el('td',r.tool||'-'));tr.appendChild(el('td',r.outcome,r.outcome==='success'?'ok':'bad'));tr.appendChild(el('td',r.request_id,'muted'));tb.appendChild(tr)})}
$('ftool').onchange=feed;$('fout').onchange=feed;
async function tick(){try{await state();feed()}catch(e){$('stamp').textContent='error: '+e.message}}
tick();setInterval(()=>{if(!document.hidden)tick()},45000);$('refresh').onclick=tick;
</script></body></html>`;
