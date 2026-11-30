import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { formatCleanupLine } from './cleanup_line.mjs';
import { runSandboxed } from './coder_sandbox.js';

const SAMPLE_DIGEST = 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64);
const NL = String.fromCharCode(10);

function createTempRepo(testFileBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cleanup-repo-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(testsDir, 'test_x.py'), testFileBody, 'utf8');
  return root;
}

describe('formatCleanupLine and sandbox cleanup reporting', () => {
  it('formats basic clean cleanup object correctly', () => {
    const cleanup = {
      gone: true,
      attempts: 1,
      rmUnexpected: [],
      verifyErrors: [],
      deadline_hit: false,
      total_ms: 12
    };
    const line = formatCleanupLine(cleanup);
    assert.equal(line, 'SANDBOX_CLEANUP gone=true attempts=1 deadline_hit=false rm_unexpected=0 verify_errors=0 total_ms=12');
  });

  it('reports non-zero array lengths for rmUnexpected and verifyErrors', () => {
    const cleanup = {
      gone: false,
      attempts: 3,
      rmUnexpected: ['a', 'b'],
      verifyErrors: ['err1'],
      deadline_hit: true,
      total_ms: 500
    };
    const line = formatCleanupLine(cleanup);
    assert.equal(line, 'SANDBOX_CLEANUP gone=false attempts=3 deadline_hit=true rm_unexpected=2 verify_errors=1 total_ms=500');
  });

  it('integration check with runSandboxed and docker backend stub', async () => {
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

      const line = formatCleanupLine(res.cleanup);
      assert.ok(line.includes('gone=false'));
      const match = line.match(/rm_unexpected=(\d+)/);
      assert.ok(match);
      const rmCount = Number(match[1]);
      assert.ok(rmCount > 0);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
