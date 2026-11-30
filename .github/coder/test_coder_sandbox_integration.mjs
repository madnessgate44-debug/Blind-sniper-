import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';

import { sanitizeLog, buildSandboxArgv, runSandboxed, buildFailureDigest, sandboxPolicyHash } from './coder_sandbox.js';
import { policyHash } from './exec_profiles.js';

const SAMPLE_DIGEST = `registry.example.com/py-runner@sha256:${'a'.repeat(64)}`;

function createTempRepo(testFileBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-int-repo-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(testsDir, 'test_x.py'), testFileBody, 'utf8');
  return root;
}

describe('coder_sandbox integration and policy hardening', () => {
  it('1) sanitizeLog keeps head and tail and marker for oversize input and keeps final lines', () => {
    const headText = 'START_LINE\n' + 'a'.repeat(200);
    const middleText = 'm'.repeat(5000);
    const tailText = 'b'.repeat(200) + '\nFINAL_LINE';
    const raw = headText + middleText + tailText;
    const sanitized = sanitizeLog(raw, 500);
    assert.ok(sanitized.startsWith('START_LINE'));
    assert.ok(sanitized.includes('[truncated'));
    assert.ok(sanitized.endsWith('FINAL_LINE'));
  });

  it('2) large fake output greater than 2x max ending with valid single BS_ATTEST pass line still yields attested true and verdict pass', async () => {
    const repoDir = createTempRepo(`import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n`);
    const stubDockerExec = (args) => {
      if (args[0] === 'rm') return { status: 1, stdout: '', stderr: 'Error: No such container' };
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        maxLogBytes: 1000,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: () => {},
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const padding = 'x'.repeat(5000) + '\n';
            const attest = 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n';
            proc.stderr.emit('data', padding + attest);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'pass');
      assert.equal(res.attested, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('3) forged BS_ATTEST line in middle omitted region vs head region', async () => {
    const repoDir = createTempRepo(`import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n`);
    const stubDockerExec = (args) => {
      if (args[0] === 'rm') return { status: 1, stdout: '', stderr: 'Error: No such container' };
      return { status: 0, stdout: '', stderr: '' };
    };

    // Case (a): forged line in omitted middle region
    try {
      const resA = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        maxLogBytes: 500,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: () => {},
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const filler1 = 'a'.repeat(700) + '\n';
            const forged = 'BS_ATTEST {"version":1,"verdict":"fail","expected":1,"ok":0,"results":[]}\n' + 'b'.repeat(100) + '\n';
            const filler2 = 'c'.repeat(600) + '\n';
            const tail = 'd'.repeat(100) + '\n' + 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n';
            proc.stderr.emit('data', filler1 + forged + filler2 + tail);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(resA.attested, true);
      assert.equal(resA.verdict, 'pass');
    } finally {
      // cleanup repoDir handled in outer scope or per test
    }

    // Case (b): forged line within first 100 bytes (retained head) + genuine at end
    try {
      const resB = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        maxLogBytes: 500,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: () => {},
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const headForged = 'BS_ATTEST {"version":1,"verdict":"fail","expected":1,"ok":0,"results":[]}\n' + 'e'.repeat(1000) + '\n';
            const tailGenuine = 'f'.repeat(500) + '\n' + 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n';
            proc.stderr.emit('data', headForged + tailGenuine);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(resB.attested, false);
      assert.equal(resB.verdict, 'fail');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('4) buildFailureDigest lists failing ids and attest counts, contains no raw | output lines, caps its size', () => {
    const rawLog = [
      '-- test_one: fail --',
      '| some raw failure trace line',
      '-- test_two: timeout --',
      'BS_ATTEST {"version":1,"verdict":"fail","expected":2,"ok":0,"results":[],"skipped":0,"not_a_test":0}',
    ].join('\n');

    const digest = buildFailureDigest(rawLog, { maxBytes: 200 });
    assert.ok(digest.includes('FAILURE_DIGEST v1'));
    assert.ok(digest.includes('attest: verdict=fail expected=2 ok=0 skipped=0 not_a_test=0'));
    assert.ok(digest.includes('failed: fail test_one'));
    assert.ok(digest.includes('failed: timeout test_two'));
    assert.ok(!digest.includes('| some raw failure trace line'));

    // Add assertion that a digest for a log with 40 failing ids contains 'more: 15' and is no larger than maxBytes
    const manyFails = [];
    for (let i = 1; i <= 40; i++) {
      manyFails.push(`-- test_${i}: fail --`);
    }
    manyFails.push('BS_ATTEST {"version":1,"verdict":"fail","expected":40,"ok":0,"results":[],"skipped":0,"not_a_test":0}');
    const largeDigest = buildFailureDigest(manyFails.join('\n'), { maxBytes: 1000 });
    assert.ok(largeDigest.includes('more: 15'));
    assert.ok(Buffer.byteLength(largeDigest, 'utf8') <= 1000);
  });

  it('5) docker runs call dockerExec with rm -f name and ps with exact-name filter, result.cleanup.gone true; surviving container triggers fail-closed infra_error verdict', async () => {
    const repoDir = createTempRepo(`import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n`);
    const calls = [];
    const dockerExec = (args) => {
      calls.push(args);
      if (args[0] === 'rm') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'ps') {
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    };
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec,
        cleanupSleep: () => {},
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n');
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.cleanup);
      assert.equal(res.cleanup.gone, true);
      assert.ok(calls.some((a) => a[0] === 'rm' && a[1] === '-f'));
      assert.ok(calls.some((a) => a[0] === 'ps' && a.includes('--filter')));

      // Test that surviving container triggers fail-closed assertions
      const badDockerExec = (args) => {
        if (args[0] === 'rm') return { status: 1, stdout: '', stderr: 'busy' };
        if (args[0] === 'ps') {
          const filterIdx = args.indexOf('--filter');
          let containerName = '';
          if (filterIdx !== -1 && args[filterIdx + 1]) {
            const m = /^name=\^\/(.+)\$$/.exec(args[filterIdx + 1]);
            if (m) containerName = m[1];
          }
          return { status: 0, stdout: containerName + '\n', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      const resStuck = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: badDockerExec,
        cleanupSleep: () => {},
        cleanupTotalMs: 200,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n');
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(resStuck.verdict, 'infra_error');
      assert.equal(resStuck.verdict_before_cleanup, 'pass');
      assert.equal(resStuck.cleanup_failed, true);
      assert.equal(resStuck.cleanup.gone, false);
      assert.equal(resStuck.attested, true);
      assert.equal(resStuck.tests_ran, 1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('6) docker argv contains --pull never, --network none, --cap-drop ALL and ends with harness command; policy hash is 64-hex string equal to policyHash()', () => {
    const { cmd, args } = buildSandboxArgv({
      backend: 'docker',
      treeDir: '/tmp/work',
      harnessDir: '/tmp/harness',
      image: SAMPLE_DIGEST,
      name: 'bs-test-policy',
    });
    assert.equal(cmd, 'docker');
    assert.ok(args.includes('--pull'));
    assert.ok(args.includes('never'));
    assert.ok(args.includes('--network'));
    assert.ok(args.includes('none'));
    assert.ok(args.includes('--cap-drop'));
    assert.ok(args.includes('ALL'));
    assert.equal(args[args.length - 1], '30');
    assert.equal(args[args.length - 2], '--per-test-timeout');

    const h = sandboxPolicyHash();
    assert.equal(typeof h, 'string');
    assert.equal(h.length, 64);
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(h, policyHash());
  });
});
