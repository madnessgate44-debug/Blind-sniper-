import test from 'node:test';
import assert from 'node:assert/strict';
import { createFailureCollector, extractFailureBlocks, appendFailureBlocks, sanitizeLog } from './coder_sandbox.js';
import { buildTestSummary } from './test_summary.js';

const NL = String.fromCharCode(10);

test('failing block with long ASCII line keeps assertion and fits bounds', () => {
  const longLine = 'x'.repeat(5000) + 'AssertionError: LONG_END';
  const log = '== test_long_ascii ==' + NL + longLine + NL + '-- test_long_ascii: fail --' + NL;
  const res = extractFailureBlocks(log);
  assert.strictEqual(res.blocks.length, 1);
  const block = res.blocks[0];
  assert.ok(block.text.includes('AssertionError: LONG_END'), 'includes LONG_END');
  const bytes = Buffer.byteLength(block.text, 'utf8');
  assert.ok(bytes <= 1400, 'block bytes at most 1400: ' + bytes);
  assert.strictEqual(block.text, block.text.toWellFormed(), 'is well formed');
});

test('failing block with long unicode line keeps assertion without U+FFFD at body start', () => {
  const euroLine = '€'.repeat(3000) + 'END_EURO';
  const log = '== test_long_euro ==' + NL + euroLine + NL + '-- test_long_euro: fail --' + NL;
  const res = extractFailureBlocks(log);
  assert.strictEqual(res.blocks.length, 1);
  const block = res.blocks[0];
  assert.ok(block.text.includes('END_EURO'), 'includes END_EURO');
  const bytes = Buffer.byteLength(block.text, 'utf8');
  assert.ok(bytes <= 1400, 'block bytes at most 1400: ' + bytes);
  const bodyPart = block.text.slice(block.text.indexOf(NL) + 1);
  assert.notStrictEqual(bodyPart.charCodeAt(0), 0xfffd, 'does not start with U+FFFD');
});

test('appendFailureBlocks and buildTestSummary integration with long failure block', () => {
  const longLine = 'a'.repeat(5000) + 'AssertionError: LONG_END';
  const rawLog = '== t1 ==' + NL + longLine + NL + '-- t1: fail --' + NL;
  const collected = extractFailureBlocks(rawLog);
  const sanitized = sanitizeLog('short raw log', 20000);
  const appended = appendFailureBlocks(rawLog, sanitized, 2900, collected);
  const summary = buildTestSummary({
    verdict: 'fail',
    exitCode: 1,
    testsRan: 1,
    attested: true,
    log: appended,
  });
  assert.ok(summary.log_tail.includes('AssertionError: LONG_END'), 'log_tail includes LONG_END');
});

test('large input without newline bounds pending chars and finishes quickly', () => {
  const c = createFailureCollector(40, 1400);
  const chunk = 'x'.repeat(30000);
  const start = Date.now();
  for (let i = 0; i < 100; i++) {
    c.write(chunk);
    assert.ok(c.pendingChars() <= 1400 * 4, 'pending chars bounded');
  }
  c.write(NL + '== test_after ==' + NL + 'AssertionError: AFTER_LONG' + NL + '-- test_after: fail --' + NL);
  const res = c.finish();
  const duration = Date.now() - start;
  assert.ok(duration < 5000, 'takes under 5000ms: ' + duration);
  assert.strictEqual(res.blocks.length, 1);
  assert.ok(res.blocks[0].text.includes('AssertionError: AFTER_LONG'));
});

test('many passing blocks followed by a failing block finishes quickly', () => {
  const c = createFailureCollector(40, 1400);
  const blockStr = '== t_i ==' + NL + 'ok' + NL + '-- t_i: ok --' + NL;
  const hugeChunk = blockStr.repeat(300000);
  const start = Date.now();
  c.write(hugeChunk);
  c.write('== test_fail ==' + NL + 'AssertionError: FAIL_PASS' + NL + '-- test_fail: fail --' + NL);
  const res = c.finish();
  const duration = Date.now() - start;
  assert.ok(duration < 5000, 'takes under 5000ms: ' + duration);
  assert.ok(res.blocks.some(b => b.text.includes('AssertionError: FAIL_PASS')));
});

test('unterminated final line behavior and closing line without trailing newline', () => {
  const c1 = createFailureCollector();
  c1.write('== t_x ==' + NL + 'AssertionError: LAST');
  const res1 = c1.finish();
  assert.strictEqual(res1.blocks.length, 0, 'unterminated final line without close produces no blocks');

  const c2 = createFailureCollector();
  c2.write('== t_y ==' + NL + '-- t_y: fail --');
  const res2 = c2.finish();
  assert.strictEqual(res2.blocks.length, 1, 'failing block whose closing line is last without newline is found');
});

test('chunk split equivalence', () => {
  const failingLog = '== t_split ==' + NL + 'some output' + NL + 'AssertionError: SPLIT_END' + NL + '-- t_split: fail --' + NL;
  const wholeRes = extractFailureBlocks(failingLog);

  const c = createFailureCollector();
  const buf = Buffer.from(failingLog, 'utf8');
  for (let i = 0; i < buf.length; i += 5) {
    c.write(buf.subarray(i, i + 5));
  }
  const splitRes = c.finish();

  assert.deepEqual(splitRes, wholeRes, 'chunk split equals whole string extraction');
});
