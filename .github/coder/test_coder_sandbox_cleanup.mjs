import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { runSandboxed } from './coder_sandbox.js';

const NL = String.fromCharCode(10);

function createTempRepo(testFileBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cleanup-repo-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(testsDir, 'test_x.py'), testFileBody, 'utf8');
  return root;
}

describe('coder_sandbox asynchronous bounded cleanup tests', () => {
  it('a) async cleanup bounded timeout', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);

    const dockerExecStub = async () => {
      return new Promise(() => {});
    };

    const start = Date.now();
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64),
        timeoutMs: 5000,
        dockerExec: dockerExecStub,
        cleanupSleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        cleanupPerCallMs: 20,
        cleanupTotalMs: 100,
        cleanupNowMs: Date.now,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST ' + JSON.stringify({version:1,verdict:'pass',expected:1,ok:1,results:[{id:'a',outcome:'ok'}]}) + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 2000);
      assert.equal(res.cleanup.gone, false);
      assert.equal(res.cleanup.deadline_hit, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('b) dockerExec that rejects asynchronously', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);

    const dockerExecStub = async () => {
      throw new Error('async docker fail');
    };

    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64),
        timeoutMs: 5000,
        dockerExec: dockerExecStub,
        cleanupSleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST ' + JSON.stringify({version:1,verdict:'pass',expected:1,ok:1,results:[{id:'a',outcome:'ok'}]}) + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.cleanup.gone, false);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('c) plain-sync dockerExec reporting container removed on first ps', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);

    const dockerExecStub = (args) => {
      if (args[0] === 'rm') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'ps') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };

    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64),
        timeoutMs: 5000,
        dockerExec: dockerExecStub,
        cleanupSleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST ' + JSON.stringify({version:1,verdict:'pass',expected:1,ok:1,results:[{id:'a',outcome:'ok'}]}) + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.cleanup.gone, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('d) exact-name matching', async () => {
    const repoDir = createTempRepo('import unittest' + NL + 'class T(unittest.TestCase):' + NL + '    def test_a(self):' + NL + '        self.assertTrue(True)' + NL);

    let psCall = 0;
    const dockerExecStub = (args) => {
      if (args[0] === 'rm') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'ps') {
        psCall++;
        if (psCall === 1) {
          const fIdx = args.indexOf('--filter');
          let containerName = '';
          if (fIdx !== -1 && args[fIdx + 1]) {
            const m = new RegExp('^name=\^\/(.+)\$$').exec(args[fIdx + 1]);
            if (m) containerName = m[1];
          }
          return { status: 0, stdout: containerName + '-x' + NL, stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64),
        timeoutMs: 5000,
        dockerExec: dockerExecStub,
        cleanupSleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST ' + JSON.stringify({version:1,verdict:'pass',expected:1,ok:1,results:[{id:'a',outcome:'ok'}]}) + NL);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(res.cleanup.gone, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('e) source text checks', () => {
    const code = fs.readFileSync(new URL('./coder_sandbox.js', import.meta.url), 'utf8');
    assert.equal(code.includes('Atomics.wait'), false);
    assert.equal(code.includes('spawnSync'), false);
  });
});
