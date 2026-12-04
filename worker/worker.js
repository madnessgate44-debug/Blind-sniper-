import { OAuthProvider, AuthorizationError, CimdFetchError, insufficientScope } from '@cloudflare/workers-oauth-provider';
import { TOOLS, callTool } from './tools_gh.js';
import { TASK_TOOLS, callTaskTool } from './tools_task.js';
import { taskToolScopeOk } from './scope_step_up.js';
import { handleApprove } from './approve.js';
import { handleCoderRequest } from './coder_routes.js';
import { makeCoderDeps } from './coder_wiring.js';
import { withPlanProvider } from './plan_wiring.js';
import { buildReceipt, receiptLogLine, withReceipt } from './audit_receipt.js';
import { storeReceipt, handleDashboard } from './dashboard.js';
import { recordRejection } from './reject_receipt.js';
export { TaskStoreDO } from './do_entry.js';

const BASE = 'https://bs-mcp-status.madnessgate44.workers.dev';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

async function s256(verifier) {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const apiHandler = {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Method Not Allowed' },
        id: null
      }), { status: 405, headers: { 'Content-Type': 'application/json' } });
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null
      }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const { jsonrpc, id, method, params } = body || {};

    if (method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }

    if (method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'bs-mcp-status',
            version: '0.1.0'
          }
        }
      });
    }

    if (method === 'ping') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {}
      });
    }

    if (method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'blind_sniper_status',
              description: 'Get runtime status of the worker service',
              inputSchema: {
                type: 'object',
                properties: {}
              }
            },
            ...TOOLS, ...TASK_TOOLS
          ]
        }
      });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const requestId = crypto.randomUUID();
      const tsUtc = new Date().toISOString();
      const actor = ctx.props?.login ?? null;
      const scope = ctx.auth?.scope ?? [];

      if (toolName === 'blind_sniper_status') {
        const receipt = buildReceipt({ requestId, actor, scope, tool: toolName, outcome: 'success', tsUtc });
        console.log(receiptLogLine(receipt));
        await storeReceipt(env.OAUTH_KV, receipt);

        const statusData = {
          service: 'blind-sniper',
          worker: 'not_activated',
          worker_note: 'no autonomous coding worker or daemon is running',
          task_execution_enabled: Boolean(env.GH_ACTIONS_TOKEN && env.TASKS),
          task_backend: 'allowlisted_workflow_dispatcher_owner_approval_required_no_model_coder',
          request_id: requestId,
          ts_utc: tsUtc,
          actor,
          scope
        };

        return Response.json({
          jsonrpc: '2.0',
          id,
          result: withReceipt({
            content: [
              {
                type: 'text',
                text: JSON.stringify(statusData)
              }
            ]
          }, receipt)
        });
      }

      if (TASK_TOOLS.some(t => t.name === toolName)) {
        const store = env.TASKS.get(env.TASKS.idFromName('main'));
        const tctx = {store, env, fetchImpl: fetch, scopes: scope, actor, now: () => new Date().toISOString(), randomHex: (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2,'0')).join('')};
        if (!taskToolScopeOk(toolName, scope)) {
          const scopeReceipt = buildReceipt({ requestId, actor, scope, tool: toolName, outcome: 'error_insufficient_scope', tsUtc });
          console.log(receiptLogLine(scopeReceipt));
          await storeReceipt(env.OAUTH_KV, scopeReceipt);
          return insufficientScope(ctx.auth, ['mcp:read', 'mcp:task'], 'mcp:task scope required for this tool');
        }
        const res = await callTaskTool(toolName, params?.arguments ?? {}, withPlanProvider(tctx));
        const receipt = buildReceipt({ requestId, actor, scope, tool: toolName, outcome: res.ok ? 'success' : `error_${res.error}`, tsUtc });
        console.log(receiptLogLine(receipt));
        await storeReceipt(env.OAUTH_KV, receipt);

        const result = {
          content: [
            {
              type: 'text',
              text: JSON.stringify(res.ok ? res.data : res.error)
            }
          ]
        };
        if (!res.ok) {
          result.isError = true;
        }

        return Response.json({
          jsonrpc: '2.0',
          id,
          result: withReceipt(result, receipt)
        });
      }

      if (TOOLS.some(t => t.name === toolName)) {
        const res = await callTool(toolName, params?.arguments ?? {}, env, fetch);
        const receipt = buildReceipt({ requestId, actor, scope, tool: toolName, outcome: res.ok ? 'success' : `error_${res.error}`, tsUtc });
        console.log(receiptLogLine(receipt));
        await storeReceipt(env.OAUTH_KV, receipt);

        const result = {
          content: [
            {
              type: 'text',
              text: JSON.stringify(res.ok ? res.data : res.error)
            }
          ]
        };
        if (!res.ok) {
          result.isError = true;
        }

        return Response.json({
          jsonrpc: '2.0',
          id,
          result: withReceipt(result, receipt)
        });
      }

      const unknownReceipt = buildReceipt({ requestId, actor, scope, tool: toolName, outcome: 'error_unknown_tool', tsUtc });
      console.log(receiptLogLine(unknownReceipt));
      await storeReceipt(env.OAUTH_KV, unknownReceipt);
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Unknown tool: ${toolName}`
        }
      });
    }

    return Response.json({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`
      }
    });
  }
};

const defaultHandler = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const oauth = env.OAUTH_PROVIDER;

    const dashRes = await handleDashboard(request, { ...env, PUBLIC_BASE: BASE }, { fetchImpl: fetch, now: () => new Date().toISOString(), randomHex: (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2,'0')).join('') });
    if (dashRes) return dashRes;

    if (url.pathname === "/approve" || url.pathname === "/approve/confirm" || url.pathname === "/callback/approve") {
      const approveRes = await handleApprove(request, { ...env, PUBLIC_BASE: BASE }, { store: env.TASKS.get(env.TASKS.idFromName('main')), fetchImpl: fetch, now: () => new Date().toISOString(), randomHex: (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2,'0')).join('') });
      if (approveRes) return approveRes;
    }

    try {
    if (url.pathname === '/coder/claim' || url.pathname === '/coder/result' || url.pathname === '/coder/repair') {
      const stub = env.TASKS.get(env.TASKS.idFromName('main'));
      const routeEnv = { ...env, WORKER_URL: env.PUBLIC_BASE, GH_REPO: `${env.GH_OWNER}/${env.GH_TASK_REPO}` };
      const coderRes = await handleCoderRequest(request, routeEnv, makeCoderDeps({ env: { ...env, GH_REPO: env.GH_TASK_REPO }, stub, fetchImpl: fetch }));
      if (coderRes) return coderRes;
    }

      if (url.pathname === '/authorize') {
        if (request.method === 'GET') {
          const authRequest = await oauth.parseAuthRequest(request);
          const details = await oauth.describeConsent(authRequest);
          const consent = await oauth.beginConsent(authRequest);

          const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Authorize ${escapeHtml(details.clientName)}</title></head>
<body>
  <h1>Authorize ${escapeHtml(details.clientName)}</h1>
  <p>Redirect host: <strong>${escapeHtml(details.redirectHost)}</strong></p>
  <p>Requested scopes: ${escapeHtml((details.scope || []).join(', '))}</p>
  <form method="post">
    <input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
    ${(details.scope || []).map(s => `<label><input type="checkbox" name="scope" value="${escapeHtml(s)}" checked> ${escapeHtml(s)}</label>`).join('<br>')}
    <p>
      <button type="submit" name="decision" value="approve">Approve</button>
      <button type="submit" name="decision" value="deny">Deny</button>
    </p>
  </form>
</body>
</html>`;
          consent.headers.set('Content-Type', 'text/html; charset=utf-8');
          return new Response(html, { headers: consent.headers });
        }

        if (request.method === 'POST') {
          const form = await request.formData();
          const handle = String(form.get('handle') || '');
          const decision = String(form.get('decision') || '');

          if (decision !== 'approve') {
            const denied = await oauth.denyConsent(request, handle);
            console.log(JSON.stringify({
              audit: true,
              event: 'authorization_decision',
              request_id: crypto.randomUUID(),
              actor: null,
              scope: [],
              ts_utc: new Date().toISOString(),
              outcome: 'denied_by_user'
            }));
            return new Response(null, { status: 302, headers: denied.headers });
          }

          const selectedScopes = form.getAll('scope').map(String);
          const approved = await oauth.approveConsent(request, handle, { scope: selectedScopes });
          const verifier = crypto.randomUUID() + crypto.randomUUID();
          const { state, headers } = await oauth.beginUpstream(approved.request, {
            data: { verifier },
            headers: approved.headers,
          });

          const githubBase = env.GITHUB_BASE || 'https://github.com';
          const githubClientId = env.GITHUB_CLIENT_ID;
          const callbackUrl = new URL('/callback', request.url).href;
          const challenge = await s256(verifier);

          const upstreamUrl = new URL(githubBase + '/login/oauth/authorize');
          upstreamUrl.searchParams.set('client_id', githubClientId);
          upstreamUrl.searchParams.set('redirect_uri', callbackUrl);
          upstreamUrl.searchParams.set('state', state);
          upstreamUrl.searchParams.set('code_challenge', challenge);
          upstreamUrl.searchParams.set('code_challenge_method', 'S256');
          upstreamUrl.searchParams.set('scope', 'read:user');

          headers.set('Location', upstreamUrl.toString());
          return new Response(null, { status: 302, headers });
        }
      }

      if (url.pathname === '/callback') {
        const { request: original, data, headers: clearHeaders } = await oauth.finishUpstream(request);

        if (url.searchParams.get('error')) {
          console.log(JSON.stringify({
            audit: true,
            event: 'authorization_decision',
            request_id: crypto.randomUUID(),
            actor: null,
            scope: [],
            ts_utc: new Date().toISOString(),
            outcome: 'upstream_error'
          }));
          return new Response('Upstream authorization failed', { status: 400 });
        }

        const code = url.searchParams.get('code');
        const githubBase = env.GITHUB_BASE || 'https://github.com';
        const callbackUrl = new URL('/callback', request.url).href;

        const tokenRes = await fetch(githubBase + '/login/oauth/access_token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'bs-mcp-status'
          },
          body: JSON.stringify({
            client_id: env.GITHUB_CLIENT_ID,
            client_secret: env.GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: callbackUrl,
            code_verifier: data.verifier
          })
        });

        const tokenData = await tokenRes.json();
        const accessToken = tokenData.access_token;

        const githubApiBase = env.GITHUB_API_BASE || 'https://api.github.com';
        const userRes = await fetch(githubApiBase + '/user', {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': 'application/json',
            'User-Agent': 'bs-mcp-status'
          }
        });
        const user = await userRes.json();
        const login = user?.login;
        const ownerLogin = env.OWNER_LOGIN;

        const isAuthorized = Boolean(
          ownerLogin &&
          login &&
          login.toLowerCase() === ownerLogin.toLowerCase()
        );

        if (!isAuthorized) {
          console.log(JSON.stringify({
            audit: true,
            event: 'authorization_decision',
            request_id: crypto.randomUUID(),
            actor: login || null,
            scope: [],
            ts_utc: new Date().toISOString(),
            outcome: 'denied_not_owner'
          }));
          return new Response('Forbidden', { status: 403 });
        }

        const requestedScopes = Array.isArray(original.scope) ? original.scope : [];
        const grantedScopes = ['mcp:read','mcp:task'].filter(s => requestedScopes.includes(s));

        const { redirectTo } = await oauth.completeAuthorization({
          request: original,
          userId: String(user.id),
          metadata: {},
          scope: grantedScopes,
          props: { login: user.login }
        });

        console.log(JSON.stringify({
          audit: true,
          event: 'authorization_decision',
          request_id: crypto.randomUUID(),
          actor: user.login,
          scope: grantedScopes,
          ts_utc: new Date().toISOString(),
          outcome: 'approved'
        }));

        clearHeaders.set('Location', redirectTo);
        return new Response(null, { status: 302, headers: clearHeaders });
      }

      return new Response('Not Found', { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        return Response.redirect(error.redirectTo, 302);
      }
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        return new Response(error.description || 'Authorization Error', { status: 400 });
      }
      throw error;
    }
  }
};

const provider = new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler,
  defaultHandler,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/oauth/token',
  clientRegistrationEndpoint: '/oauth/register',
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ['mcp:read', 'mcp:task'],
  requiredScopes: ['mcp:read'],
  resourceMetadata: {
    resource: BASE + '/mcp',
    authorization_servers: [BASE]
  }
});

export default {
  async fetch(request, env, ctx) {
    const response = await provider.fetch(request, env, ctx);
    if (response.status === 401) {
      ctx.waitUntil(recordRejection(request, response, env));
    }
    return response;
  }
};
