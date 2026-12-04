import { test } from 'node:test';
import assert from 'node:assert';
import { buildReceipt, receiptLogLine, withReceipt } from './audit_receipt.js';

const base = { requestId: 'r-1', actor: 'madnessgate44-debug', scope: ['mcp:read'], tool: 'read_file', outcome: 'success', tsUtc: '2026-12-04T11:00:00.000Z' };

test('receipt has request id, actor, scope, outcome', () => {
  const r = buildReceipt(base);
  assert.equal(r.request_id, 'r-1');
  assert.equal(r.actor, 'madnessgate44-debug');
  assert.deepEqual(r.scope, ['mcp:read']);
  assert.equal(r.outcome, 'success');
  assert.equal(r.tool, 'read_file');
  assert.equal(r.ts_utc, '2026-12-04T11:00:00.000Z');
});

test('missing actor and scope are normalised, not invented', () => {
  const r = buildReceipt({ requestId: 'r-2', outcome: 'error_unknown_tool' });
  assert.equal(r.actor, null);
  assert.deepEqual(r.scope, []);
  assert.equal(r.tool, null);
});

test('receipt is frozen and drops extra fields such as arguments', () => {
  const r = buildReceipt({ ...base, arguments: { token: 'x' }, result: 'secret' });
  assert.ok(Object.isFrozen(r));
  assert.equal('arguments' in r, false);
  assert.equal('result' in r, false);
});

test('log line keeps the audit marker and all receipt fields', () => {
  const o = JSON.parse(receiptLogLine(buildReceipt(base)));
  assert.equal(o.audit, true);
  assert.equal(o.event, 'tools/call');
  assert.equal(o.request_id, 'r-1');
  assert.equal(o.outcome, 'success');
});

test('withReceipt appends a second content block and keeps the first', () => {
  const res = withReceipt({ content: [{ type: 'text', text: '{"a":1}' }], isError: true }, buildReceipt(base));
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0].text, '{"a":1}');
  assert.equal(res.isError, true);
  assert.equal(JSON.parse(res.content[1].text).audit_receipt.request_id, 'r-1');
});
