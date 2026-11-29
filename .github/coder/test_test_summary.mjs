import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTestSummary, readTestSummary } from './test_summary.js';

test('buildTestSummary', async (t) => {
  await t.test('normal values', () => {
    const summary = buildTestSummary({
      verdict: 'pass',
      exitCode: 0,
      testsRan: 10,
      attested: true,
      log: 'Test log output.',
    });
    assert.deepStrictEqual(summary, {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 10,
      attested: true,
      log_tail: 'Test log output.',
    });
  });

  await t.test('log longer than 3000 characters keeps only the last 3000 chars', () => {
    const longLog = 'a'.repeat(3001);
    const summary = buildTestSummary({
      verdict: 'pass',
      exitCode: 0,
      testsRan: 1,
      attested: true,
      log: longLog,
    });
    assert.strictEqual(summary.log_tail.length, 3000);
    assert.strictEqual(summary.log_tail, 'a'.repeat(3000));
    assert.strictEqual(summary.log_tail[0], 'a');
  });

  await t.test('control chars removed while \\n and \\t kept (ESC removed)', () => {
    // Per instruction "use the plain regex /[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]/g"
    // This regex does NOT remove ANSI escape codes.
    const logWithControlAndAnsi = 'Hello\x01\x02World\x1b[31mError\x1b[0m\n\tEnd\x7f';
    const summary = buildTestSummary({
      verdict: 'pass',
      exitCode: 0,
      testsRan: 1,
      attested: true,
      log: logWithControlAndAnsi,
    });
    // Expected output: control chars \x01, \x02, \x7f are removed. ANSI codes remain.
    assert.strictEqual(summary.log_tail, 'HelloWorld[31mError[0m\n\tEnd');
    // Ensure that the log_tail length is based on the cleaned string, and then sliced.
    const expectedLogTail = 'HelloWorld[31mError[0m\n\tEnd';
    assert.strictEqual(summary.log_tail.length, expectedLogTail.length);

    const longLogWithControl = 'a'.repeat(2990) + '\x01\x02' + 'b'.repeat(10); // 3002 total chars. After cleaning: 2990 'a's + 10 'b's = 3000 chars.
    const summaryLongCleaned = buildTestSummary({ log: longLogWithControl });
    assert.strictEqual(summaryLongCleaned.log_tail, 'a'.repeat(2990) + 'b'.repeat(10));
    assert.strictEqual(summaryLongCleaned.log_tail.length, 3000);

    const veryLongLogWithControl = 'a'.repeat(3000) + '\x01' + 'b'; // 3002 total chars. After cleaning: 'a'*3000 + 'b' = 3001 chars. Then sliced to 3000.
    const summaryVeryLongCleaned = buildTestSummary({ log: veryLongLogWithControl });
    assert.strictEqual(summaryVeryLongCleaned.log_tail, 'a'.repeat(2999) + 'b');
    assert.strictEqual(summaryVeryLongCleaned.log_tail.length, 3000);
  });

  await t.test('bad verdict becomes infra_error', () => {
    assert.strictEqual(buildTestSummary({ verdict: 'unknown' }).verdict, 'infra_error');
    assert.strictEqual(buildTestSummary({ verdict: null }).verdict, 'infra_error');
    assert.strictEqual(buildTestSummary({ verdict: 123 }).verdict, 'infra_error');
  });

  await t.test('non-integer exit code becomes null', () => {
    assert.strictEqual(buildTestSummary({ exitCode: 1.5 }).exit_code, null);
    assert.strictEqual(buildTestSummary({ exitCode: '0' }).exit_code, null);
    assert.strictEqual(buildTestSummary({ exitCode: null }).exit_code, null);
    assert.strictEqual(buildTestSummary({ exitCode: undefined }).exit_code, null);
    assert.strictEqual(buildTestSummary({ exitCode: 0 }).exit_code, 0);
  });

  await t.test('tests_ran negative, huge and NaN', () => {
    assert.strictEqual(buildTestSummary({ testsRan: -5 }).tests_ran, 0);
    assert.strictEqual(buildTestSummary({ testsRan: 100001 }).tests_ran, 100000);
    assert.strictEqual(buildTestSummary({ testsRan: NaN }).tests_ran, 0);
    assert.strictEqual(buildTestSummary({ testsRan: '10' }).tests_ran, 0);
    assert.strictEqual(buildTestSummary({ testsRan: 50000 }).tests_ran, 50000);
  });

  await t.test('attested truthy non-boolean becomes true, falsy non-boolean becomes false', () => {
    assert.strictEqual(buildTestSummary({ attested: 'true' }).attested, true);
    assert.strictEqual(buildTestSummary({ attested: 1 }).attested, true);
    assert.strictEqual(buildTestSummary({ attested: {} }).attested, true);
    assert.strictEqual(buildTestSummary({ attested: '' }).attested, false);
    assert.strictEqual(buildTestSummary({ attested: 0 }).attested, false);
    assert.strictEqual(buildTestSummary({ attested: null }).attested, false);
    assert.strictEqual(buildTestSummary({ attested: undefined }).attested, false);
    assert.strictEqual(buildTestSummary({ attested: true }).attested, true);
  });

  await t.test('non-string log gives empty log_tail', () => {
    assert.strictEqual(buildTestSummary({ log: null }).log_tail, '');
    assert.strictEqual(buildTestSummary({ log: 123 }).log_tail, '');
    assert.strictEqual(buildTestSummary({ log: {} }).log_tail, '');
    assert.strictEqual(buildTestSummary({ log: undefined }).log_tail, '');
  });
});

test('readTestSummary', async (t) => {
  let tempDir;
  let summaryFilePath;

  t.beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-summary-'));
    summaryFilePath = path.join(tempDir, 'summary.json');
  });

  t.afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await t.test('round trip of a built summary through a temp file', () => {
    const originalSummary = buildTestSummary({
      verdict: 'pass',
      exitCode: 0,
      testsRan: 5,
      attested: true,
      log: 'First line\nSecond line\tTab',
    });
    fs.writeFileSync(summaryFilePath, JSON.stringify(originalSummary), 'utf8');
    const readSummary = readTestSummary(summaryFilePath);
    assert.deepStrictEqual(readSummary, originalSummary);
  });

  await t.test('missing file returns null', () => {
    const nonExistentPath = path.join(tempDir, 'non_existent.json');
    assert.strictEqual(readTestSummary(nonExistentPath), null);
  });

  await t.test('invalid JSON returns null', () => {
    fs.writeFileSync(summaryFilePath, 'this is not valid json', 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('extra key returns null', () => {
    const summaryWithExtra = {
      verdict: 'pass', exit_code: 0, tests_ran: 1, attested: true, log_tail: 'ok', extra: 'bad'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWithExtra), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('missing key returns null', () => {
    const summaryMissingKey = {
      verdict: 'pass', exit_code: 0, tests_ran: 1, attested: true
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryMissingKey), 'utf8');
    assert.strictEqual(readTestSummary(summaryMissingKey), null);
  });


  await t.test('wrong type returns null (verdict)', () => {
    const summaryWrongType = {
      verdict: 123, exit_code: 0, tests_ran: 1, attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('wrong type returns null (exit_code)', () => {
    const summaryWrongType = {
      verdict: 'pass', exit_code: '0', tests_ran: 1, attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('wrong type returns null (tests_ran - string)', () => {
    const summaryWrongType = {
      verdict: 'pass', exit_code: 0, tests_ran: '1', attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('wrong type returns null (tests_ran - float)', () => {
    const summaryWrongType = {
      verdict: 'pass', exit_code: 0, tests_ran: 1.5, attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('wrong type returns null (attested)', () => {
    const summaryWrongType = {
      verdict: 'pass', exit_code: 0, tests_ran: 1, attested: 'true', log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('wrong type returns null (log_tail)', () => {
    const summaryWrongType = {
      verdict: 'pass', exit_code: 0, tests_ran: 1, attested: true, log_tail: 123
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(summaryWrongType), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('log_tail of 3001 chars null', () => {
    const longLogTailSummary = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: 'a'.repeat(3001),
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(longLogTailSummary), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('log_tail with invalid control chars returns null', () => {
    const badLogTailSummary = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: 'Valid\x01Invalid', // \x01 is a control char from the regex
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(badLogTailSummary), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('tests_ran out of range returns null (negative)', () => {
    const badTestsRanSummary = {
      verdict: 'pass', exit_code: 0, tests_ran: -1, attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(badTestsRanSummary), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

  await t.test('tests_ran out of range returns null (too high)', () => {
    const badTestsRanSummary = {
      verdict: 'pass', exit_code: 0, tests_ran: 100001, attested: true, log_tail: 'ok'
    };
    fs.writeFileSync(summaryFilePath, JSON.stringify(badTestsRanSummary), 'utf8');
    assert.strictEqual(readTestSummary(summaryFilePath), null);
  });

});
