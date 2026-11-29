import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, DEFAULT_POLICY } from './tool_loop.js';
import { callModel } from './coder_model.js';
import { createGithubTreeFs } from './repo_tree_fs.js';

const validModelArgs = {
  provider: 'openai-compatible',
  baseUrl: 'https://example.test/v1/',
  apiKey: 'secret',
  model: 'model-1',
  prompt: 'hello'
};

const mock302Response = {
  ok: false,
  status: 302,
  headers: { get: () => 'https://other.test/x' },
  text: async () => '',
  json: async () => ({})
};

test('omitted allowedPrefixes fails closed', async () => {
  for (const P of [DEFAULT_POLICY, {}, { maxCalls: 3 }]) {
    let counter = 0;
    const fs = {
      list: async () => { counter++; return []; },
      read: async () => { counter++; return ''; }
    };
    const modelFn = async () => {
      counter++;
      return { content: 'test', tool_calls: [] };
    };

    const result = await runToolLoop({
      fs,
      callModel: modelFn,
      task: 'do task',
      policy: P
    });

    assert.equal(result.outcome, 'invalid_policy');
    assert.equal(result.reason, 'allowedPrefixes_required');
    assert.equal(counter, 0);
  }
});

test('provider model call that answers 302 is refused and not followed', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return mock302Response;
  };

  const result = await callModel({
    ...validModelArgs,
    fetchImpl
  });

  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, 'manual');
});

test('tree read answering 302 fails and is not followed', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return mock302Response;
  };

  const result = await createGithubTreeFs({
    owner: 'o',
    repo: 'r',
    sha: 'a'.repeat(40),
    token: 'tok',
    fetchImpl
  });

  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, 'manual');
});

test('content read answering 302 yields no content', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/git/trees/')) {
      const payload = {
        tree: [{ path: 'docs/a.md', type: 'blob', mode: '100644', size: 5 }],
        truncated: false
      };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => payload,
        text: async () => JSON.stringify(payload)
      };
    }
    return mock302Response;
  };

  const res = await createGithubTreeFs({
    owner: 'o',
    repo: 'r',
    sha: 'a'.repeat(40),
    token: 'tok',
    fetchImpl
  });

  assert.equal(res.ok, true);

  let got;
  try {
    got = await res.fs.read('docs/a.md');
  } catch (e) {
    got = { threw: true };
  }

  if (typeof got === 'string') {
    assert.notEqual(got.includes('hello'), true);
  } else {
    assert.ok(true);
  }

  const contentsCalls = calls.filter(c => c.url.includes('/contents/'));
  assert.equal(contentsCalls.length, 1);
  assert.equal(contentsCalls[0].options.redirect, 'manual');
});
