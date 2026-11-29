import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, DEFAULT_POLICY } from './tool_loop.js';

test('fs.read hanging with perCallTimeoutMs times out and loop continues', async () => {
  let calls = 0;
  const fs = {
    list: () => [{ name: 'docs/a.txt', type: 'file' }],
    read: async (path, signal) => {
      calls++;
      if (calls === 1) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('AbortError')));
        });
      }
      return 'hello secret api_key: sk-1234567890abcdef';
    }
  };

  let modelCalls = 0;
  const callModel = async () => {
    modelCalls++;
    if (modelCalls === 1) {
      return { tool: 'read', path: 'docs/a.txt' };
    }
    if (modelCalls === 2) {
      return { tool: 'read', path: 'docs/a.txt' };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], perCallTimeoutMs: 100, maxCalls: 5, maxListCalls: 5, maxReadCalls: 5 },
    task: 'test hang'
  });

  assert.equal(res.outcome, 'done');
  assert.equal(res.calls[0].ok, false);
  assert.equal(res.calls[0].fetchedBytes, 0);
  assert.equal(res.calls[1].ok, true);
  assert.equal(res.totals.fetchedBytes, res.calls[1].fetchedBytes);
});

test('fs.list hanging with perCallTimeoutMs times out', async () => {
  const fs = {
    list: (path, signal) => {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('AbortError')));
      });
    },
    read: async () => 'content'
  };

  const callModel = async () => {
    return { tool: 'list', path: '.' };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], perCallTimeoutMs: 100, maxCalls: 2, maxListCalls: 2, maxReadCalls: 2 },
    task: 'test list hang'
  });

  assert.equal(res.outcome, 'capped');
  assert.equal(res.calls[0].ok, false);
  assert.equal(res.calls[0].fetchedBytes, 0);
  assert.equal(res.totals.fetchedBytes, 0);
});

test('callModel hanging gives model_timeout', async () => {
  const fs = {
    list: () => [],
    read: async () => ''
  };

  const callModel = async (_, signal) => {
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('AbortError')));
    });
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], perCallTimeoutMs: 100 },
    task: 'test model hang'
  });

  assert.equal(res.outcome, 'refused');
  assert.equal(res.reason, 'model_timeout');
});

test('totalTimeoutMs capping works with perCallTimeoutMs', async () => {
  const fs = {
    list: () => [],
    read: async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
      return 'data';
    }
  };

  const callModel = async () => {
    return { tool: 'read', path: 'docs/file.txt' };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], totalTimeoutMs: 200, perCallTimeoutMs: 150, maxCalls: 10, maxListCalls: 10, maxReadCalls: 10 },
    task: 'total timeout test'
  });

  assert.equal(res.outcome, 'capped');
  assert.equal(res.reason, 'total_timeout');
  assert.equal(res.calls[0].ok, true);
  assert.equal(res.calls[0].fetchedBytes, 4);
  assert.equal(res.totals.fetchedBytes, 4);
});

test('fetchedBytes equals raw length before redaction', async () => {
  const fs = {
    list: () => [],
    read: async () => 'my api_key is sk-1234567890abcdef extra text'
  };

  const callModel = async ({ history }) => {
    if (history.length === 0) {
      return { tool: 'read', path: 'docs/secret.txt' };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] },
    task: 'fetched bytes test'
  });

  assert.equal(res.outcome, 'done');
  const call = res.calls[0];
  assert.equal(call.redacted, true);
  assert.equal(call.fetchedBytes, 44);
  assert.equal(call.returnedBytes < call.fetchedBytes, true);
  assert.equal(res.totals.fetchedBytes, 44);
});

test('late resolving read does not change totals or corrupt state', async () => {
  let resolveRead;
  const fs = {
    list: () => [],
    read: async () => {
      return new Promise(res => {
        resolveRead = res;
      });
    }
  };

  let callCount = 0;
  const callModel = async () => {
    callCount++;
    if (callCount === 1) {
      return { tool: 'read', path: 'docs/late.txt' };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], perCallTimeoutMs: 100 },
    task: 'late resolve'
  });

  assert.equal(res.outcome, 'done');
  assert.equal(res.totals.fetchedBytes, 0);

  resolveRead('this is a very long late resolved string containing secret sk-1234567890abcdef');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(res.totals.fetchedBytes, 0);
});

test('synchronous throw from fs.read or callModel is handled', async () => {
  const fs = {
    list: () => [],
    read: () => {
      throw new Error('sync fs error');
    }
  };

  const callModel = async ({ history }) => {
    if (history.length === 0) {
      return { tool: 'read', path: 'docs/throw.txt' };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] },
    task: 'sync throw'
  });

  assert.equal(res.outcome, 'done');
  assert.equal(res.calls[0].ok, false);
  assert.equal(res.calls[0].fetchedBytes, 0);
});

test('denied path has receipt fetchedBytes 0 and totals.fetchedBytes 0', async () => {
  const fs = {
    list: () => [],
    read: async () => 'should not be read'
  };

  const callModel = async ({ history }) => {
    if (history.length === 0) {
      return { tool: 'read', path: '.env' };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const res = await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] },
    task: 'denied path test'
  });

  assert.equal(res.outcome, 'done');
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0].ok, false);
  assert.equal(res.calls[0].fetchedBytes, 0);
  assert.equal(res.totals.fetchedBytes, 0);
});
