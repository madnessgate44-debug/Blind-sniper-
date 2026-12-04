// Unified audit receipt for every MCP tools/call.
// A receipt holds: request id, actor, scope, outcome (plus tool name and UTC time).
// It never holds tool arguments, tool results or credentials.

export function buildReceipt({ requestId, actor, scope, tool, outcome, tsUtc }) {
  return Object.freeze({
    receipt_version: 1,
    request_id: String(requestId ?? ''),
    actor: actor == null ? null : String(actor),
    scope: Array.isArray(scope) ? scope.map((s) => String(s)) : [],
    tool: tool == null ? null : String(tool),
    outcome: String(outcome ?? 'unknown'),
    ts_utc: String(tsUtc ?? '')
  });
}

export function receiptLogLine(receipt) {
  return JSON.stringify({ audit: true, event: 'tools/call', ...receipt });
}

export function withReceipt(result, receipt) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return {
    ...result,
    content: [...content, { type: 'text', text: JSON.stringify({ audit_receipt: receipt }) }]
  };
}
