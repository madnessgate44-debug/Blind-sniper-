import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { runSandboxed } from './coder_sandbox.js';

const SAMPLE_DIGEST = 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64);
const NL = String.fromCharCode(10);

function createTempRepo(testFileBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-fail-repo-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(testsDir, 'test_x.py'), testFileBody, 'utf8');
  return root;
}

describe('coder_sandbox fail-closed cleanup enforcement', () => {
  it('surviving container triggers fail-closed infra_error verdict with verdict_before_cleanup pass', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);
    const dockerExec = async (args) => {
      if (args[0] === 'rm') {
        return { status: 1, stdout: '', stderr: 'busy' };
      }
      if (args[0] === 'ps') {
        const filterArg = args[args.indexOf('--filter') + 1];
        const nameVal = filterArg.slice('name=^/'.length, -1);
        return { status: 0, stdout: nameVal + NL, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec,
        cleanupSleep: () => {},
        cleanupTotalMs: 200,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const payload = JSON.stringify({ version: 1, verdict: 'pass', expected: 1, ok: 1, results: [{ id: 'a', outcome: 'ok' }] });
            proc.stderr.emit('data', 'BS_ATTEST ' + payload + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'infra_error');
      assert.equal(res.verdict_before_cleanup, 'pass');
      assert.equal(res.cleanup_failed, true);
      assert.equal(res.attested, true);
      assert.equal(res.tests_ran, 1);
      assert.equal(res.cleanup.gone, false);
      assert.ok(res.failure_digest.includes('cleanup: container_not_removed'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('dockerExec throwing synchronously sets cleanup.gone false and verdict infra_error', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);
    const dockerExec = async () => {
      throw new Error('docker crashed');
    };
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec,
        cleanupSleep: () => {},
        cleanupTotalMs: 200,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const payload = JSON.stringify({ version: 1, verdict: 'pass', expected: 1, ok: 1, results: [{ id: 'a', outcome: 'ok' }] });
            proc.stderr.emit('data', 'BS_ATTEST ' + payload + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'infra_error');
      assert.equal(res.cleanup.gone, false);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('normal gone case yields verdict pass without cleanup_failed property or container_not_removed digest', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);
    const dockerExec = async (args) => {
      if (args[0] === 'rm') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'ps') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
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
            const payload = JSON.stringify({ version: 1, verdict: 'pass', expected: 1, ok: 1, results: [{ id: 'a', outcome: 'ok' }] });
            proc.stderr.emit('data', 'BS_ATTEST ' + payload + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'pass');
      assert.equal(res.cleanup_failed, undefined);
      assert.ok(!res.failure_digest.includes('container_not_removed'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('failing-test attestation plus surviving container yields verdict infra_error and verdict_before_cleanup fail', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(False)' + NL);
    const dockerExec = async (args) => {
      if (args[0] === 'rm') return { status: 1, stdout: '', stderr: 'busy' };
      if (args[0] === 'ps') {
        const filterArg = args[args.indexOf('--filter') + 1];
        const nameVal = filterArg.slice('name=^/'.length, -1);
        return { status: 0, stdout: nameVal + NL, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec,
        cleanupSleep: () => {},
        cleanupTotalMs: 200,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const payload = JSON.stringify({ version: 1, verdict: 'fail', expected: 1, ok: 0, results: [{ id: 'a', outcome: 'fail' }] });
            proc.stderr.emit('data', 'BS_ATTEST ' + payload + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.verdict, 'infra_error');
      assert.equal(res.verdict_before_cleanup, 'fail');
      assert.equal(res.cleanup_failed, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
