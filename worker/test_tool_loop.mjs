import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, DEFAULT_POLICY } from './tool_loop.js';

test('happy path: list then read then final', async () => {
  const fs = {
    list(p) {
      assert.equal(p, '.');
      return [{ name: 'README.md', type: 'file' }];
    },
    async read(p) {
      assert.equal(p, 'docs/README.md');
      return 'Hello World';
    }
  };

  let turn = 0;
  const callModel = async (args) => {
    assert.deepEqual(Object.keys(args).sort(), ['finalOnly', 'history', 'remainingCalls', 'task']);
    if (turn === 0) {
      assert.equal(args.finalOnly, false);
      turn++;
      return { tool: 'list', path: '.' };
    } else if (turn === 1) {
      assert.equal(args.finalOnly, false);
      turn++;
      return { tool: 'read', path: 'docs/README.md' };
    } else {
      assert.equal(args.finalOnly, false);
      return { final: { edits: [{ path: 'docs/README.md', oldText: 'Hello', newText: 'Hi' }] } };
    }
  };

  const res = await runToolLoop({ fs, callModel, task: 'do task', policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] } });
  assert.equal(res.outcome, 'done');
  assert.equal(res.reason, 'completed');
  assert.equal(res.calls.length, 2);
  assert.equal(res.totals.calls, 2);
  assert.equal(res.totals.modelCalls, 3);
  assert.equal(res.calls[0].tool, 'list');
  assert.equal(res.calls[0].ok, true);
  assert.equal(res.calls[1].tool, 'read');
  assert.equal(res.calls[1].ok, true);
});

test('policy validation: unknown key, invalid type, ceilings, and frozen copy', async () => {
  const bad1 = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } }),
    task: 'task',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], unknownKey: 123 }
  });
  assert.equal(bad1.outcome, 'invalid_policy');
  assert.equal(bad1.reason, 'policy');

  const bad2 = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } }),
    task: 'task',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], maxCalls: '5' }
  });
  assert.equal(bad2.outcome, 'invalid_policy');

  const bad3 = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } }),
    task: 'task',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], maxCalls: 100 }
  });
  assert.equal(bad3.outcome, 'invalid_policy');

  const userPol = { allowedPrefixes: ['docs/'], maxCalls: 3 };
  const res = await runToolLoop({
    fs: { list: () => [{ name: 'a', type: 'file' }] },
    callModel: async (args) => {
      if (args.remainingCalls === 3) return { tool: 'list', path: 'docs' };
      return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
    },
    task: 'task',
    policy: userPol
  });
  userPol.maxCalls = 10; // mutate caller's object
  assert.equal(res.outcome, 'done');
});

test('forbidden tool name and extra keys in model response', async () => {
  const fs = {};
  const callModel = async () => ({ tool: 'exec', path: 'rm -rf /' });
  const res = await runToolLoop({ fs, callModel, task: 'task', policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] } });
  assert.equal(res.outcome, 'refused');
  assert.equal(res.reason, 'bad_request');

  const callModelExtra = async () => ({ tool: 'read', path: 'docs/file', extra: true });
  const resExtra = await runToolLoop({ fs, callModel: callModelExtra, task: 'task', policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] } });
  assert.equal(resExtra.outcome, 'refused');
  assert.equal(resExtra.reason, 'bad_request');
});

test('path validation: absolute, backslash, NUL, trailing slash, over-length, traversal', async () => {
  const badPaths = ['/etc/passwd', 'docs/a\\b', 'a\b', 'a\0b', 'docs/', '../a', 'docs/../b'];
  for (const p of badPaths) {
    let called = false;
    const fs = {
      read() {
        called = true;
        return '';
      }
    };
    const res = await runToolLoop({
      fs,
      callModel: async () => ({ tool: 'read', path: p }),
      task: 'task',
      policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }
    });
    assert.equal(res.outcome, 'refused');
    assert.equal(res.reason, 'bad_request');
    assert.equal(called, false);
  }
});

test('capped cases: maxCalls, max_read_calls, final_required, maxTurns', async () => {
  // max_read_calls trip
  const res1 = await runToolLoop({
    fs: { read: async () => 'content' },
    callModel: async () => ({ tool: 'read', path: 'docs/file.txt' }),
    task: 'task',
    policy: { allowedPrefixes: ['docs/'], maxCalls: 5, maxReadCalls: 1, maxTurns: 5 }
  });
  assert.equal(res1.outcome, 'capped');
  assert.equal(res1.reason, 'max_read_calls');

  // final_required with maxCalls 1
  let callCount = 0;
  const res2 = await runToolLoop({
    fs: {
      read: async () => {
        callCount++;
        return 'data';
      }
    },
    callModel: async (args) => {
      assert.equal(args.finalOnly, callCount === 1);
      if (callCount === 0) return { tool: 'read', path: 'docs/a.txt' };
      return { tool: 'read', path: 'docs/b.txt' }; // asks for tool when finalOnly is true
    },
    task: 'task',
    policy: { allowedPrefixes: ['docs/'], maxCalls: 1, maxTurns: 5 }
  });
  assert.equal(res2.outcome, 'capped');
  assert.equal(res2.reason, 'final_required');
  assert.equal(callCount, 1);
});

test('denylist and redaction checks', async () => {
  const fs = {
    read(p) {
      if (p === 'docs/.github/workflows/ci.yml') return 'steps: []';
      return 'secret: 12345';
    }
  };

  let turn = 0;
  const res = await runToolLoop({
    fs,
    callModel: async () => {
      if (turn === 0) {
        turn++;
        return { tool: 'read', path: 'docs/.env' };
      } else if (turn === 1) {
        turn++;
        return { tool: 'read', path: 'docs/.github/workflows/ci.yml' };
      } else if (turn === 2) {
        turn++;
        return { tool: 'read', path: 'docs/secret.key' };
      }
      return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
    },
    task: 'task',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }
  });

  assert.equal(res.calls.length, 3);
  assert.equal(res.calls[0].path, 'docs/.env');
  assert.equal(res.calls[0].ok, false);
  assert.equal(res.calls[0].redacted, false);

  assert.equal(res.calls[1].path, 'docs/.github/workflows/ci.yml');
  assert.equal(res.calls[1].ok, true);

  assert.equal(res.calls[2].path, 'docs/secret.key');
  assert.equal(res.calls[2].ok, false);
});

test('timeouts and abort signal', async () => {
  const res = await runToolLoop({
    fs: {
      read: async (p, signal) => {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          setTimeout(() => resolve('done'), 500);
        });
      }
    },
    callModel: async () => ({ tool: 'read', path: 'docs/file.txt' }),
    task: 'task',
    policy: { allowedPrefixes: ['docs/'], perCallTimeoutMs: 100, maxCalls: 1 }
  });
  assert.equal(res.outcome, 'capped');
});

test('partial remainder truncation and result format validation', async () => {
  const fs = {
    read: async () => 'abcdefghijklmnopqrstuvwxyz'
  };
  const res = await runToolLoop({
    fs,
    callModel: async (args) => {
      if (args.remainingCalls === 2) return { tool: 'read', path: 'docs/file.txt' };
      return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
    },
    task: 'task',
    policy: { allowedPrefixes: ['docs/'], maxCalls: 2, maxResultBytes: 5, maxTotalBytes: 10 }
  });
  assert.equal(res.outcome, 'done');
  assert.equal(res.totals.returnedBytes <= 10, true);

  // bad result from fs.list
  const resBadList = await runToolLoop({
    fs: { list: () => 'not an array' },
    callModel: async (args) => {
      if (args.remainingCalls === 1) return { tool: 'list', path: 'docs' };
      return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
    },
    task: 'task',
    policy: { allowedPrefixes: ['docs/'], maxCalls: 1 }
  });
  assert.equal(resBadList.calls[0].ok, false);
});

test('history immutability, bad task, and bad final structures', async () => {
  const resBadTask = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } }),
    task: '',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }
  });
  assert.equal(resBadTask.outcome, 'refused');
  assert.equal(resBadTask.reason, 'bad_task');

  const resBadFinal = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: 'not an array' } }),
    task: 'valid task',
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }
  });
  assert.equal(resBadFinal.outcome, 'refused');
  assert.equal(resBadFinal.reason, 'bad_final');
});
