import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const WORKER_ORIGIN = 'https://bs-mcp-status.madnessgate44.workers.dev';

function base64UrlEncode(buffer) {
  return buffer
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest();
}

async function main() {
  let passed = 0;
  let failed = 0;

  function pass(name) {
    passed++;
    console.log(`PASS ${name}`);
  }

  function fail(name, reason) {
    failed++;
    console.log(`FAIL ${name}: ${reason}`);
  }

  // 1. Bundle worker/worker.js with esbuild
  const workerDir = path.resolve(process.cwd(), 'worker');
  const result = await build({
    absWorkingDir: workerDir,
    entryPoints: ['worker.js'],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    external: ['cloudflare:workers', 'node:*'],
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    write: false,
  });

  const bundledText = result.outputFiles[0].text;

  // 2. Start a fake GitHub on 127.0.0.1 with an ephemeral port using node:http
  const ghServer = http.createServer((req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'POST' && urlObj.pathname === '/login/oauth/access_token') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'fake-gh-token' }));
      return;
    }
    if (req.method === 'GET' && urlObj.pathname === '/user') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ login: 'owner-test', id: 4242 }));
      return;
    }
    res.statusCode = 404;
    res.end('Not Found');
  });

  await new Promise((resolve) => ghServer.listen(0, '127.0.0.1', resolve));
  const ghPort = ghServer.address().port;
  const ghOrigin = `http://127.0.0.1:${ghPort}`;

  // 3. Create Miniflare
  const mf = new Miniflare({
    modules: true,
    script: bundledText,
    scriptPath: 'worker.mjs',
    modulesRoot: '/',
    compatibilityDate: '2026-08-06',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    kvNamespaces: ['OAUTH_KV'],
    durableObjects: {
      TASKS: { className: 'TaskStoreDO', useSQLite: true }
    },
    bindings: {
      OWNER_LOGIN: 'owner-test',
      GH_OWNER: 'owner-test',
      GH_REPO: 'repo',
      GH_TASK_REPO: 'repo',
      GH_REPO_ALLOWLIST: 'repo',
      GITHUB_CLIENT_ID: 'fake-client',
      GITHUB_CLIENT_SECRET: 'fake-secret',
      GITHUB_BASE: ghOrigin,
      GITHUB_API_BASE: ghOrigin,
      PUBLIC_BASE: 'http://localhost',
      CODER_MAX_PER_DAY: '20',
      AUTO_APPROVE_POLICY: 'docs-only-v1',
      AUTO_APPROVE_POLICY_CODE: 'tested-code-v1',
      CODER_WORKFLOW_SHA: '0000000'
    }
  });

  const cookieJar = new Map();

  function extractCookies(res) {
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') {
      setCookies = res.headers.getSetCookie();
    } else {
      const sc = res.headers.get('set-cookie');
      if (sc) setCookies = [sc];
    }
    for (const cookieStr of setCookies) {
      const parts = cookieStr.split(';')[0].split('=');
      if (parts.length >= 2) {
        cookieJar.set(parts[0].trim(), parts.slice(1).join('=').trim());
      }
    }
  }

  function getCookieHeader() {
    if (cookieJar.size === 0) return '';
    return Array.from(cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async function dispatch(pathOrUrl, init = {}) {
    const fullUrl = pathOrUrl.startsWith('http') ? pathOrUrl : `${WORKER_ORIGIN}${pathOrUrl}`;
    const headers = new Headers(init.headers || {});
    const cookieStr = getCookieHeader();
    if (cookieStr && !headers.has('cookie')) {
      headers.set('cookie', cookieStr);
    }
    init.headers = headers;
    init.redirect = 'manual';

    const res = await mf.dispatchFetch(fullUrl, init);
    extractCookies(res);
    return res;
  }

  // 4. Helper getToken
  async function getToken(scopeList) {
    // (a) POST /oauth/register
    const regRes = await dispatch('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'probe',
        redirect_uris: ['http://localhost:9/cb'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code']
      })
    });
    if (regRes.status !== 201 && regRes.status !== 200) {
      throw new Error(`getToken: /oauth/register failed with status ${regRes.status}`);
    }
    const regJson = await regRes.json();
    const clientId = regJson.client_id;

    // (b) PKCE
    const verifier = base64UrlEncode(crypto.randomBytes(32));
    const challenge = base64UrlEncode(sha256(verifier));

    // (c) GET /authorize
    let authUrl = `/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://localhost:9/cb')}&scope=${encodeURIComponent(scopeList.join(' '))}&state=s1&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(WORKER_ORIGIN + '/mcp')}`;
    
    let authRes = await dispatch(authUrl);
    if (authRes.status === 400) {
      // Try without resource param if rejected
      authUrl = `/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://localhost:9/cb')}&scope=${encodeURIComponent(scopeList.join(' '))}&state=s1&code_challenge=${challenge}&code_challenge_method=S256`;
      authRes = await dispatch(authUrl);
    }
    if (authRes.status !== 200) {
      throw new Error(`getToken: /authorize failed with status ${authRes.status}`);
    }

    const html = await authRes.text();
    const handleMatch = html.match(/name="handle"[^>]*value="([^"]+)"/);
    if (!handleMatch) {
      throw new Error('getToken: could not parse handle from authorize HTML');
    }
    const handle = handleMatch[1];

    // (d) POST /authorize approval
    const bodyParams = new URLSearchParams();
    bodyParams.append('handle', handle);
    bodyParams.append('decision', 'approve');
    for (const s of scopeList) {
      bodyParams.append('scope', s);
    }

    const approveRes = await dispatch('/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams.toString()
    });
    if (approveRes.status !== 302) {
      throw new Error(`getToken: /authorize POST failed with status ${approveRes.status}`);
    }
    const loc1 = approveRes.headers.get('location');
    const loc1Url = new URL(loc1);
    const ghState = loc1Url.searchParams.get('state');

    // (e) GET /callback
    const cbRes = await dispatch(`/callback?code=fakecode&state=${ghState}`);
    if (cbRes.status !== 302) {
      throw new Error(`getToken: /callback failed with status ${cbRes.status}`);
    }
    const loc2 = cbRes.headers.get('location');
    const loc2Url = new URL(loc2);
    const authCode = loc2Url.searchParams.get('code');

    // (f) POST /oauth/token
    const tokenParams = new URLSearchParams();
    tokenParams.append('grant_type', 'authorization_code');
    tokenParams.append('code', authCode);
    tokenParams.append('redirect_uri', 'http://localhost:9/cb');
    tokenParams.append('client_id', clientId);
    tokenParams.append('code_verifier', verifier);

    const tokenRes = await dispatch('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString()
    });
    if (tokenRes.status !== 200) {
      throw new Error(`getToken: /oauth/token failed with status ${tokenRes.status}`);
    }
    const tokenJson = await tokenRes.json();
    return { access_token: tokenJson.access_token, scope: tokenJson.scope };
  }

  async function callMcp(token, jsonRpcBody) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return await dispatch('/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify(jsonRpcBody)
    });
  }

  try {
    // Check (a)
    try {
      const res = await callMcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const wwwAuth = res.headers.get('www-authenticate') || '';
      if (res.status === 401 && wwwAuth.includes('scope="mcp:read"')) {
        pass('a');
      } else {
        fail('a', `Expected status 401 with scope="mcp:read", got status ${res.status}, www-auth: ${wwwAuth}`);
      }
    } catch (e) {
      fail('a', e.message);
    }

    // Check (b)
    let readTokenObj;
    try {
      readTokenObj = await getToken(['mcp:read']);
      if (readTokenObj.scope === 'mcp:read') {
        const res = await callMcp(readTokenObj.access_token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'blind_sniper_status', arguments: {} }
        });
        const body = await res.json();
        if (res.status === 200 && !body.error) {
          pass('b');
        } else {
          fail('b', `tools/call failed: status ${res.status}, body ${JSON.stringify(body)}`);
        }
      } else {
        fail('b', `Expected scope 'mcp:read', got '${readTokenObj.scope}'`);
      }
    } catch (e) {
      fail('b', e.message);
    }

    // Check (c)
    try {
      const res = await callMcp(readTokenObj.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_task', arguments: {} }
      });
      const wwwAuth = res.headers.get('www-authenticate') || '';
      if (res.status === 403 && wwwAuth.includes('error="insufficient_scope"') && wwwAuth.includes('mcp:task') && wwwAuth.includes('resource_metadata')) {
        pass('c');
      } else {
        fail('c', `Expected status 403 with insufficient_scope & mcp:task, got status ${res.status}, www-auth: ${wwwAuth}`);
      }
    } catch (e) {
      fail('c', e.message);
    }

    // Check (d)
    try {
      const res = await callMcp(readTokenObj.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_task_status', arguments: { task_id: 'task_none' } }
      });
      if (res.status === 200) {
        pass('d');
      } else {
        fail('d', `Expected status 200, got ${res.status}`);
      }
    } catch (e) {
      fail('d', e.message);
    }

    // Check (e)
    try {
      const fullTokenObj = await getToken(['mcp:read', 'mcp:task']);
      if (fullTokenObj.scope.includes('mcp:read') && fullTokenObj.scope.includes('mcp:task')) {
        const res = await callMcp(fullTokenObj.access_token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'create_task', arguments: {} }
        });
        if (res.status !== 403 && res.status !== 401) {
          pass('e');
        } else {
          fail('e', `Expected non-403/401 status, got ${res.status}`);
        }
      } else {
        fail('e', `Scope did not include both, got '${fullTokenObj.scope}'`);
      }
    } catch (e) {
      fail('e', e.message);
    }

    // Check (f)
    try {
      const res = await callMcp(readTokenObj.access_token, {
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      });
      if (res.status === 202) {
        pass('f');
      } else {
        fail('f', `Expected status 202, got ${res.status}`);
      }
    } catch (e) {
      fail('f', e.message);
    }

    // Check (g)
    try {
      const initRes = await callMcp(readTokenObj.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
      });
      const listRes = await callMcp(readTokenObj.access_token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list'
      });
      if (initRes.status === 200 && listRes.status === 200) {
        pass('g');
      } else {
        fail('g', `Expected status 200 for both, got init=${initRes.status}, list=${listRes.status}`);
      }
    } catch (e) {
      fail('g', e.message);
    }

  } finally {
    await mf.dispose();
    ghServer.close();
  }

  console.log(`SUMMARY ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled error in probe:', err);
  process.exit(1);
});
