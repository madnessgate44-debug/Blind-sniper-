function ctEq(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let acc = 0;
  for (let i = 0; i < a.length; i++) {
    acc |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return acc === 0;
}

async function handleApprove(request, env, deps) {
  const { store, fetchImpl, now, randomHex } = deps;
  const { OAUTH_KV, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, OWNER_LOGIN, PUBLIC_BASE, GITHUB_BASE = 'https://github.com', GITHUB_API_BASE = 'https://api.github.com' } = env;

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  const REDIRECT_URI = PUBLIC_BASE + '/callback/approve';

  const commonHeaders = {
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"
  };

  const renderHtml = (title, body) => {
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(title)}</title><style>body{font-family:sans-serif;margin:2em;line-height:1.6;}pre{background:#eee;padding:1em;border-radius:4px;}</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
      { headers: { 'Content-Type': 'text/html; charset=utf-8', ...commonHeaders } }
    );
  };

  const escapeHtml = (unsafe) => {
    return unsafe
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  };

  // Step 1: GET /approve?t=<token>
  if (method === 'GET' && path === '/approve') {
    const token = url.searchParams.get('t');
    if (!token || !/^[0-9a-f]{64}$/.test(token)) {
      return new Response('Bad Request: Invalid token format', { status: 400 });
    }

    let tokenHash;
    try {
      const textEncoder = new TextEncoder();
      const data = textEncoder.encode(token);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      tokenHash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {
      console.error('SHA-256 hashing failed:', e);
      return new Response('Internal Server Error', { status: 500 });
    }

    const task = await store.getTaskByTokenHash(tokenHash);

    if (!task || task.status !== 'awaiting_approval' || !task.approval || !task.approval.expires_at) {
      return renderHtml('Link Invalid or Expired', '<p>This approval link is invalid or has expired.</p>');
    }

    const nowIso = now();
    if (Date.parse(nowIso) > Date.parse(task.approval.expires_at)) {
      return renderHtml('Link Invalid or Expired', '<p>This approval link is invalid or has expired.</p>');
    }

    const state = randomHex(16);
    const csrf = randomHex(16);
    const kvValue = JSON.stringify({ hash: tokenHash, csrf: csrf, authed: false });
    await OAUTH_KV.put('approve_state:' + state, kvValue, { expirationTtl: 600 });

    const authorizeUrl = new URL(`${GITHUB_BASE}/login/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', GITHUB_CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('scope', 'read:user');

    return Response.redirect(authorizeUrl.toString(), 302);
  }

  // Step 2: GET /callback/approve?code&state
  if (method === 'GET' && path === '/callback/approve') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    if (!code || !state) {
      return new Response('Bad Request: Missing code or state', { status: 400 });
    }

    const kvStateString = await OAUTH_KV.get('approve_state:' + state);
    if (!kvStateString) {
      return new Response('Bad Request: Invalid or expired state', { status: 400 });
    }
    let kvState;
    try {
      kvState = JSON.parse(kvStateString);
    } catch (e) {
      return new Response('Internal Server Error: Malformed state', { status: 500 });
    }

    // Exchange code for access token
    const tokenUrl = `${GITHUB_BASE}/login/oauth/access_token`;
    const tokenResponse = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'bs-mcp-status'
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code: code,
        redirect_uri: REDIRECT_URI
      })
    });

    if (!tokenResponse.ok) {
      await OAUTH_KV.delete('approve_state:' + state);
      return renderHtml('Error', '<p>Failed to get access token from GitHub.</p>');
    }

    const tokenData = await tokenResponse.json();
    const accessToken = tokenData.access_token;

    if (!accessToken) {
      await OAUTH_KV.delete('approve_state:' + state);
      return renderHtml('Error', '<p>Access token not found in GitHub response.</p>');
    }

    // Get user info
    const userResponse = await fetchImpl(`${GITHUB_API_BASE}/user`, {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'User-Agent': 'bs-mcp-status'
      }
    });

    if (!userResponse.ok) {
      await OAUTH_KV.delete('approve_state:' + state);
      return renderHtml('Error', '<p>Failed to fetch user information from GitHub.</p>');
    }

    const userData = await userResponse.json();
    if (userData.login.toLowerCase() !== OWNER_LOGIN.toLowerCase()) {
      await OAUTH_KV.delete('approve_state:' + state);
      return new Response('Forbidden: Only the owner can approve this task.', { status: 403, headers: commonHeaders });
    }

    // Update KV state to mark as authed
    const kvValueAuthed = JSON.stringify({ ...kvState, authed: true });
    // TTL is already 600, just update value
    await OAUTH_KV.put('approve_state:' + state, kvValueAuthed, { expirationTtl: 600 });

    const task = await store.getTaskByTokenHash(kvState.hash);
    if (!task) {
      return renderHtml('Error', '<p>Task not found or expired during approval process.</p>');
    }

    const confirmationHtml = `
      <p>Please confirm approval for the following task:</p>
      <ul>
        <li><strong>Title:</strong> ${escapeHtml(task.title || 'N/A')}</li>
        <li><strong>Kind:</strong> ${escapeHtml(task.kind || 'N/A')}</li>
        <li><strong>Workflow:</strong> ${escapeHtml(task.workflow || 'N/A')}</li>
        <li><strong>Task ID:</strong> ${escapeHtml(task.id || 'N/A')}</li>
      </ul>
      <form action="${PUBLIC_BASE}/approve/confirm" method="POST">
        <input type="hidden" name="state" value="${escapeHtml(state)}">
        <input type="hidden" name="csrf" value="${escapeHtml(kvState.csrf)}">
        <button type="submit">Approve this task</button>
      </form>
    `;

    return renderHtml('Confirm Task Approval', confirmationHtml);
  }

  // Step 3: POST /approve/confirm
  if (method === 'POST' && path === '/approve/confirm') {
    const formData = await request.formData();
    const state = formData.get('state');
    const csrf = formData.get('csrf');

    if (!state || !csrf) {
      return new Response('Bad Request: Missing state or CSRF token', { status: 400 });
    }

    const kvStateString = await OAUTH_KV.get('approve_state:' + state);
    if (!kvStateString) {
      return new Response('Forbidden: Invalid or expired approval session.', { status: 403, headers: commonHeaders });
    }
    let kvState;
    try {
      kvState = JSON.parse(kvStateString);
    } catch (e) {
      return new Response('Internal Server Error: Malformed state', { status: 500 });
    }

    if (!kvState.authed || !ctEq(kvState.csrf, csrf)) {
      await OAUTH_KV.delete('approve_state:' + state); // Delete on failed CSRF or auth check
      return new Response('Forbidden: Invalid CSRF token or not authenticated.', { status: 403, headers: commonHeaders });
    }

    await OAUTH_KV.delete('approve_state:' + state); // Single use - delete immediately after checks

    let resultHtml;
    try {
      await store.approveByToken(kvState.hash, { now: now(), actor: OWNER_LOGIN });
      resultHtml = '<p>Approved. Return to ChatGPT and ask it to dispatch the task.</p>';
    } catch (error) {
      console.error('Approval failed:', error);
      resultHtml = `<p>Not approved: ${escapeHtml(error.message || 'An unknown error occurred.')}</p>`;
    }

    return renderHtml('Task Approval Status', resultHtml);
  }

  return null; // Not matching any handled path
}

export { handleApprove };
