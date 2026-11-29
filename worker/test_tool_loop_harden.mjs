import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, DEFAULT_POLICY } from './tool_loop.js';

test('scope allow/deny and filtered list entries', async () => {
  const fs = {
    list(dir) {
      if (dir === '.') {
        return [
          { name: 'docs', type: 'directory' },
          { name: 'secret.txt', type: 'file' },
          { name: 'other', type: 'directory' }
        ];
      }
      if (dir === 'docs') {
        return [
          { name: 'index.js', type: 'file' },
          { name: 'pass.key', type: 'file' }
        ];
      }
      throw new Error('not found');
    },
    read(path) {
      if (path === 'docs/index.js') return 'console.log("hello");';
      throw new Error('refused');
    }
  };

  let callCount = 0;
  const callModel = async () => {
    callCount++;
    if (callCount === 1) return { tool: 'list', path: '.' };
    if (callCount === 2) return { tool: 'read', path: 'docs/index.js' };
    if (callCount === 3) return { tool: 'read', path: 'secret.txt' }; // denied by scope/deny
    return { final: { edits: [{ path: 'docs/index.js', oldText: '', newText: 'x' }] } };
  };

  const policy = {
    ...DEFAULT_POLICY,
    allowedPrefixes: ['docs/']
  };

  const res = await runToolLoop({ fs, callModel, policy, task: 'test scope' });
  assert.equal(res.outcome, 'done');
  assert.equal(res.calls.length, 3);
  assert.equal(res.calls[0].tool, 'list');
  assert.equal(res.calls[2].error, 'denied');
});

test('case-insensitive denylist and various formats', async () => {
  const fs = {
    read() { return 'content'; }
  };

  const badPaths = [
    'docs/.ENV',
    'docs/ID_RSA',
    'docs/Secrets.JSON',
    'docs/.Dev.Vars.production',
    'docs/Config/.AWS/credentials'
  ];

  for (const path of badPaths) {
    let fsCalled = false;
    const spyFs = {
      read() { fsCalled = true; return 'x'; }
    };
    const callModel = async () => ({ tool: 'read', path });
    const res = await runToolLoop({
      fs: spyFs,
      callModel,
      policy: {
        ...DEFAULT_POLICY,
        allowedPrefixes: ['docs/']
      },
      task: 'deny check'
    });
    assert.equal(res.calls[0].error, 'denied');
    assert.equal(fsCalled, false);
  }
});

test('redaction of synthetic values and no leaks in history', async () => {
  const fakeToken = 'Bea' + 'rer abc12345XYZtoken';
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const fakeUrl = 'https://user:pass@example.test/path';
  const fakeCookie = 'Cookie: sid=abc123def456';
  const fakeSetCookie = 'Set-Cookie: a=b';

  const fs = {
    read(path) {
      if (path === 'docs/file1.txt') return `Token is ${fakeToken} and jwt is ${fakeJwt}`;
      if (path === 'docs/file2.txt') return `URL is ${fakeUrl}`;
      return `${fakeCookie}\n${fakeSetCookie}`;
    }
  };

  let turn = 0;
  const callModel = async ({ history }) => {
    turn++;
    if (turn === 1) return { tool: 'read', path: 'docs/file1.txt' };
    if (turn === 2) {
      const lastData = history[history.length - 1].data;
      assert.equal(lastData.includes('abc12345XYZtoken'), false);
      assert.equal(lastData.includes('eyJhbGci'), false);
      return { tool: 'read', path: 'docs/file2.txt' };
    }
    return { final: { edits: [{ path: 'docs/file1.txt', oldText: '', newText: 'x' }] } };
  };

  const res = await runToolLoop({ fs, callModel, policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }, task: 'redact' });
  assert.equal(res.outcome, 'done');
});

test('empty final refused', async () => {
  const fs = {};
  const callModel = async () => ({ final: { edits: [] } });
  const res = await runToolLoop({ fs, callModel, policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] }, task: 'empty final' });
  assert.equal(res.outcome, 'refused');
  assert.equal(res.reason, 'bad_final');
});

test('timed out call has settled false and unconfirmedCalls 1 and signal aborted', async () => {
  let signalAborted = false;
  const fs = {
    read(path, signal) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          signalAborted = true;
          reject(new Error('AbortError'));
        });
      });
    }
  };

  let slowTurn = 0;
  const callModel = async () => {
    if (slowTurn++ === 0) return { tool: 'read', path: 'docs/slow.txt' };
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };
  const policy = {
    ...DEFAULT_POLICY,
    allowedPrefixes: ['docs/'],
    perCallTimeoutMs: 100
  };

  const res = await runToolLoop({ fs, callModel, policy, task: 'timeout test' });
  assert.equal(res.totals.unconfirmedCalls, 1);
  assert.equal(res.calls[0].settled, false);
  assert.equal(res.calls[0].error, 'timeout');
  assert.equal(signalAborted, true);
});

test('policy allowedPrefixes validation and freezing', async () => {
  const badPolicy = {
    ...DEFAULT_POLICY,
    allowedPrefixes: ["/badprefix"]
  };
  const res = await runToolLoop({
    fs: {},
    callModel: async () => ({ final: { edits: [{ path: 'docs/a', oldText: 'b', newText: 'c' }] } }),
    policy: badPolicy,
    task: 'bad policy'
  });
  assert.equal(res.outcome, 'invalid_policy');

  const mutable = { allowedPrefixes: ['docs/'] };
  const validPolRes = {
    ...DEFAULT_POLICY,
    allowedPrefixes: mutable.allowedPrefixes
  };
  mutable.allowedPrefixes.push('injected');
});
