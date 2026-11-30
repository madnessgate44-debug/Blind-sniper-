import test from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { ensureContainerGoneAsync } from './coder_sandbox.js';

test('a) cancellable fake exec whose rm blocks forever honors deadline and cancels', async () => {
  let cancelCalled = false;
  const fakeExec = (args) => {
    let cancelled = false;
    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    const cancel = async () => {
      cancelCalled = true;
      if (!cancelled) {
        cancelled = true;
        resolvePromise({ status: null, stdout: '', stderr: 'cancelled', timedOut: true });
      }
    };
    return { promise, cancel };
  };

  const start = Date.now();
  const result = await ensureContainerGoneAsync('test-box', fakeExec, {
    totalMs: 300,
    perCallMs: 5000,
    sleep: () => new Promise((r) => setTimeout(r, 50)),
    nowMs: Date.now,
  });
  const duration = Date.now() - start;

  assert.strictEqual(cancelCalled, true, 'cancel() should have been called');
  assert.strictEqual(result.deadline_hit, true, 'deadline_hit should be true');
  assert.strictEqual(result.gone, false, 'gone should be false');
  assert.ok(duration < 300 + 2500, 'wall time should be under totalMs + 2500ms');
});

test('b) real child cancellation kills the process group/child process', async () => {
  let spawnedPid = null;
  const fakeExec = (args) => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    spawnedPid = child.pid;
    let resolvePromise;
    const promise = new Promise((resolve) => {
      child.on('close', (code) => {
        resolve({ status: code, stdout: '', stderr: '' });
      });
    });
    const cancel = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        let closed = new Promise((r) => child.on('close', r));
        child.kill('SIGTERM');
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 100);
        await closed;
      }
    };
    return { promise, cancel };
  };

  const result = await ensureContainerGoneAsync('test-box-real', fakeExec, {
    totalMs: 200,
    perCallMs: 5000,
    sleep: () => new Promise((r) => setTimeout(r, 50)),
    nowMs: Date.now,
  });

  assert.strictEqual(result.deadline_hit, true);
  assert.ok(spawnedPid, 'a PID should have been recorded');

  let alive = true;
  try {
    process.kill(spawnedPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') {
      alive = false;
    }
  }
  assert.strictEqual(alive, false, 'spawned sleep process should no longer exist');
});

test('c) legacy plain-Promise stub still works', async () => {
  let calls = 0;
  const legacyExec = async (args) => {
    calls++;
    if (args[0] === 'ps') {
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const result = await ensureContainerGoneAsync('test-box-legacy', legacyExec, {
    totalMs: 5000,
    perCallMs: 1000,
    sleep: () => new Promise((r) => setTimeout(r, 10)),
    nowMs: Date.now,
  });

  assert.strictEqual(result.gone, true);
  assert.strictEqual(result.deadline_hit, false);
  assert.ok(calls > 0);
});
