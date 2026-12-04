// Receipt for requests the OAuth layer rejects with 401 on /mcp (no token or invalid token).
// Free-tier KV has a small daily write limit, so this writes at most one receipt per reason per 10 minutes.
// It never reads the request body and never stores the token.
import { buildReceipt, receiptLogLine } from './audit_receipt.js';
import { storeReceipt } from './dashboard.js';

const WINDOW_MS = 10 * 60 * 1000;

export async function recordRejection(request, response, env, now = () => new Date()) {
  let url;
  try { url = new URL(request.url); } catch { return false; }
  if (url.pathname !== '/mcp' || response.status !== 401) return false;
  const kv = env && env.OAUTH_KV;
  if (!kv) return false;
  const hasAuth = (request.headers.get('authorization') || '') !== '';
  const reason = hasAuth ? 'invalid_token' : 'no_token';
  const d = now();
  const marker = 'rejmark:' + reason + ':' + Math.floor(d.getTime() / WINDOW_MS);
  try {
    if ((await kv.get(marker)) !== null) return false;
    await kv.put(marker, '1', { expirationTtl: 900 });
  } catch (e) {
    return false;
  }
  const receipt = buildReceipt({
    requestId: crypto.randomUUID(),
    actor: null,
    scope: [],
    tool: 'mcp_request',
    outcome: 'error_unauthorized_' + reason,
    tsUtc: d.toISOString()
  });
  console.log(receiptLogLine(receipt));
  return storeReceipt(kv, receipt);
}
