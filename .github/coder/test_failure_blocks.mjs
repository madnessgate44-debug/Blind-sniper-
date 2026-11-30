import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  createFailureCollector,
  extractFailureBlocks,
  appendFailureBlocks,
  sanitizeLog,
  runSandboxed
} from './coder_sandbox.js';
import { buildTestSummary } from './test_summary.js';

const NL = String.fromCharCode(10);

function makeOk(n) {
  const blocks = [];
  for (let i = 0; i < n; i++) {
    blocks.push('== test_' + i + ' ==' + NL + 'ok' + NL + '-- test_' + i + ': ok --');
  }
  return blocks.join(NL);
}

test('(a) no failing blocks: returns sanitizedLog unchanged, also when truncated', () => {
  const log = makeOk(5);
  const sanitized = sanitizeLog(log);
  const result = appendFailureBlocks(log, sanitized);
  assert.equal(result, sanitized);

  const longLog = makeOk(5000);
  const longSanitized = sanitizeLog(longLog, 100);
  const longResult = appendFailureBlocks(longLog, longSanitized);
  assert.equal(longResult, longSanitized);
});

test('(b) small log with failing block followed by 400 passing blocks', () => {
  const failBlock = '== test_fail ==' + NL + 'AssertionError: FAIL_LINE' + NL + '-- test_fail: fail --';
  const okBlocks = makeOk(400);
  const rawLog = failBlock + NL + okBlocks;
  const sanitized = sanitizeLog(rawLog);
  const result = appendFailureBlocks(rawLog, sanitized);

  assert.ok(result.startsWith(sanitized));
  const summary = buildTestSummary({
    verdict: 'fail',
    exitCode: 1,
    testsRan: 401,
    attested: true,
    log: result
  });
  assert.ok(summary.log_tail.includes('AssertionError: FAIL_LINE'));
  assert.ok(summary.log_tail.length <= 3000);
});

test('(c) 9000 passing blocks then a failing block', () => {
  const okBlocks = makeOk(9000);
  const failBlock = '== test_bad ==' + NL + 'AssertionError: LATE_FAIL' + NL + '-- test_bad: fail --';
  const rawLog = okBlocks + NL + failBlock;
  const sanitized = sanitizeLog(rawLog);
  const result = appendFailureBlocks(rawLog, sanitized);

  assert.ok(result.startsWith(sanitized));
  const summary = buildTestSummary({
    verdict: 'fail',
    exitCode: 1,
    testsRan: 9001,
    attested: true,
    log: result
  });
  assert.ok(summary.log_tail.includes('AssertionError: LATE_FAIL'));
  assert.ok(summary.log_tail.length <= 3000);
});

test('(d) wide traceback with END_ASSERT_9', () => {
  const bodyLines = [];
  for (let i = 0; i < 35; i++) {
    bodyLines.push('a'.repeat(90));
  }
  bodyLines.push('AssertionError: END_ASSERT_9');
  const failBlock = '== test_wide ==' + NL + bodyLines.join(NL) + NL + '-- test_wide: fail --';
  const sanitized = sanitizeLog(failBlock);
  const result = appendFailureBlocks(failBlock, sanitized);

  assert.ok(result.startsWith(sanitized));
  const summary = buildTestSummary({
    verdict: 'fail',
    exitCode: 1,
    testsRan: 1,
    attested: true,
    log: result
  });
  assert.ok(summary.log_tail.includes('END_ASSERT_9'));
});

test('(e) secret redaction via buildTestSummary', () => {
  const token = 'ghp_' + 'a'.repeat(30);
  const failBlock = '== test_sec ==' + NL + token + NL + 'AssertionError: SEC_ASSERT' + NL + '-- test_sec: fail --';
  const sanitized = sanitizeLog(failBlock);
  const result = appendFailureBlocks(failBlock, sanitized);

  assert.ok(result.startsWith(sanitized));
  const summary = buildTestSummary({
    verdict: 'fail',
    exitCode: 1,
    testsRan: 1,
    attested: true,
    log: result
  });
  assert.ok(!summary.log_tail.includes(token));
  assert.ok(summary.log_tail.includes('SEC_ASSERT'));
});

test('(f) multiple failures: 12 short vs 60 failing blocks', () => {
  let blocks12 = [];
  for (let i = 0; i < 12; i++) {
    blocks12.push('== t_' + i + ' ==' + NL + 'AssertionError: err_' + i + NL + '-- t_' + i + ': fail --');
  }
  const raw12 = blocks12.join(NL);
  const san12 = sanitizeLog(raw12);
  const res12 = appendFailureBlocks(raw12, san12);
  assert.ok(res12.startsWith(san12));
  for (let i = 0; i < 12; i++) {
    assert.ok(res12.includes('err_' + i));
  }

  let blocks60 = [];
  for (let i = 0; i < 60; i++) {
    blocks60.push('== x_' + i + ' ==' + NL + 'AssertionError: fail_' + i + NL + '-- x_' + i + ': fail --');
  }
  const raw60 = blocks60.join(NL);
  const san60 = sanitizeLog(raw60);
  const res60 = appendFailureBlocks(raw60, san60);
  assert.ok(res60.startsWith(san60));
  const appendedPart = res60.slice(san60.length);
  assert.ok(appendedPart.includes('omitted'));
  assert.ok(Buffer.byteLength(appendedPart, 'utf8') <= 2900);
});

test('(g) outcomes error, timeout, unattested included, skipped not', () => {
  const log = '== t_err ==\nerr\n-- t_err: error --\n' +
              '== t_to ==\ntimeout\n-- t_to: timeout --\n' +
              '== t_un ==\nunattested\n-- t_un: fail --\n' +
              '== t_sk ==\nskipped\n-- t_sk: skipped --';
  const san = sanitizeLog(log);
  const res = appendFailureBlocks(log, san);
  assert.ok(res.startsWith(san));
  const appended = res.slice(san.length);
  assert.ok(appended.includes('t_err'));
  assert.ok(appended.includes('t_to'));
  assert.ok(appended.includes('t_un'));
  assert.ok(!appended.includes('t_sk'));
});

test('(h) ESC character and lines starting with :: are neutralized', () => {
  const log = '== t_esc ==\n\u001b[31mcol\u001b[0m\n::co\n-- t_esc: fail --';
  const san = sanitizeLog(log);
  const res = appendFailureBlocks(log, san);
  assert.ok(res.startsWith(san));
  const appended = res.slice(san.length);
  assert.equal(appended.includes('\u001b'), false);
  const trimmedLines = appended.split('\n').map(l => l.trim());
  for (const line of trimmedLines) {
    assert.equal(line.startsWith('::'), false);
  }
});

test('(i) multibyte characters repeated 3000 times', () => {
  const euro = String.fromCharCode(8364);
  const body = euro.repeat(3000);
  const log = '== t_multi ==' + NL + body + NL + '-- t_multi: fail --';
  const san = sanitizeLog(log);
  const res = appendFailureBlocks(log, san);
  assert.ok(res.startsWith(san));
  assert.equal(res, res.toWellFormed());
  const appended = res.slice(san.length);
  assert.ok(Buffer.byteLength(appended, 'utf8') <= 2900);
});

test('(j) collector split across chunks of 7 bytes including multibyte', () => {
  const euro = String.fromCharCode(8364);
  const log = '== t_split ==' + NL + 'fail ' + euro + NL + '-- t_split: fail --';
  const buf = Buffer.from(log, 'utf8');

  const collector = createFailureCollector();
  for (let i = 0; i < buf.length; i += 7) {
    collector.write(buf.subarray(i, i + 7));
  }
  const collected = collector.finish();
  const direct = extractFailureBlocks(log);

  assert.deepEqual(collected, direct);
  assert.equal(collected.blocks.length, 1);
  assert.equal(collected.blocks[0].id, 't_split');
});

test('(k) maxBlocks limits collected blocks', () => {
  let log = '';
  for (let i = 0; i < 5; i++) {
    log += '== tb_' + i + ' ==' + NL + 'err' + NL + '-- tb_' + i + ': fail --' + NL;
  }
  const collector = createFailureCollector(3);
  collector.write(log);
  const res = collector.finish();
  assert.equal(res.blocks.length, 3);
  assert.equal(res.omitted, 2);
  assert.equal(res.omittedIds.length, 2);
});

test('(m) runSandboxed capture with 12000 passing blocks and one failing block', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'tests', 'test_a.py'), 'import unittest' + NL, 'utf8');

    const spawnImpl = () => {
      const p = new EventEmitter();
      p.stdout = new EventEmitter();
      p.stderr = new EventEmitter();
      queueMicrotask(() => {
        let chunks = [];
        for (let i = 0; i < 12000; i++) {
          chunks.push('== t_' + i + ' ==' + NL + 'ok' + NL + '-- t_' + i + ': ok --' + NL);
        }
        chunks.push('== t_bad ==' + NL + 'AssertionError: MIDDLE_FAIL' + NL + '-- t_bad: fail --' + NL);
        for (let i = 20000; i < 56000; i++) {
          chunks.push('== t_' + i + ' ==' + NL + 'ok' + NL + '-- t_' + i + ': ok --' + NL);
        }
        const attest = JSON.stringify({
          version: 1,
          verdict: 'fail',
          expected: 1,
          ok: 0,
          results: [{ id: 'a', outcome: 'fail' }]
        });
        chunks.push('BS_ATTEST ' + attest + NL);

        const fullStr = chunks.join('');
        const chunkSize = 500000;
        for (let i = 0; i < fullStr.length; i += chunkSize) {
          p.stdout.emit('data', Buffer.from(fullStr.slice(i, i + chunkSize), 'utf8'));
        }
        p.emit('close', 1, null);
      });
      return p;
    };

    const result = await runSandboxed({
      repoDir,
      backend: 'docker',
      image: 'sha256:' + 'a'.repeat(64),
      timeoutMs: 5000,
      spawnImpl
    });

    assert.ok(result.log.includes('== t_0 =='));
    assert.ok(result.log.includes('MIDDLE_FAIL'));
    assert.ok(result.log.slice(-3000).includes('MIDDLE_FAIL'));
    assert.equal(result.attested, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('(n) runSandboxed capture with SMALL_FAIL first and 400 passing blocks', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'tests', 'test_a.py'), 'import unittest' + NL, 'utf8');

    const spawnImpl = () => {
      const p = new EventEmitter();
      p.stdout = new EventEmitter();
      p.stderr = new EventEmitter();
      queueMicrotask(() => {
        let chunks = [];
        chunks.push('== t_0 ==' + NL + 'AssertionError: SMALL_FAIL' + NL + '-- t_0: fail --' + NL);
        for (let i = 1; i <= 400; i++) {
          chunks.push('== t_' + i + ' ==' + NL + 'ok' + NL + '-- t_' + i + ': ok --' + NL);
        }
        const attest = JSON.stringify({
          version: 1,
          verdict: 'fail',
          expected: 401,
          ok: 400,
          results: [{ id: 'a', outcome: 'fail' }]
        });
        chunks.push('BS_ATTEST ' + attest + NL);

        const fullStr = chunks.join('');
        p.stdout.emit('data', Buffer.from(fullStr, 'utf8'));
        p.emit('close', 1, null);
      });
      return p;
    };

    const result = await runSandboxed({
      repoDir,
      backend: 'docker',
      image: 'sha256:' + 'a'.repeat(64),
      timeoutMs: 5000,
      spawnImpl
    });

    assert.ok(result.log.includes('== t_0 =='));
    assert.ok(result.log.slice(-3000).includes('SMALL_FAIL'));
    assert.equal(result.attested, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
