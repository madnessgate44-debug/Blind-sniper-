import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, DEFAULT_POLICY } from './tool_loop.js';

test('invalid allowedPrefixes are refused at the loop boundary with no fs or model calls', async () => {
  const invalidValues = [
    [],
    [''],
    [''],
    ['/'],
    ['docs'],
    ['./docs/'],
    ['docs//x/'],
    ['../'],
    ['docs/', 'src'],
    'docs/'
  ];

  for (const value of invalidValues) {
    let fsCalls = 0;
    let modelCalls = 0;
    const fs = {
      list: () => {
        fsCalls++;
        return [];
      },
      read: async () => {
        fsCalls++;
        return '';
      }
    };
    const callModel = async () => {
      modelCalls++;
      return { final: { edits: [] } };
    };

    const policy = { ...DEFAULT_POLICY, allowedPrefixes: value };
    const result = await runToolLoop({ fs, callModel, policy, task: 'test' });

    assert.equal(result.outcome, 'invalid_policy');
    assert.equal(fsCalls, 0);
    assert.equal(modelCalls, 0);
  }

  // Assert one valid value ['docs/'] runs
  let validFsCalls = 0;
  let validModelCalls = 0;
  const validFs = {
    list: () => {
      validFsCalls++;
      return [{ name: 'a.txt', type: 'file' }];
    },
    read: async () => {
      validFsCalls++;
      return 'content';
    }
  };
  const validCallModel = async () => {
    validModelCalls++;
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const validResult = await runToolLoop({
    fs: validFs,
    callModel: validCallModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] },
    task: 'test'
  });

  assert.notEqual(validResult.outcome, 'invalid_policy');
  assert.ok(validModelCalls > 0);
});

test('secret-bearing names are denied even inside an allowed prefix', async () => {
  const secretPaths = [
    'docs/.envrc',
    'docs/token',
    'docs/api.token',
    'docs/Tokens.json',
    'docs/.ENV'
  ];

  let readCalled = false;
  const makeFs = () => ({
    list: () => [{ name: 'dir', type: 'directory' }],
    read: async () => {
      readCalled = true;
      return 'secret content';
    }
  });

  let callIndex = 0;
  const callModel = async () => {
    if (callIndex < secretPaths.length) {
      const path = secretPaths[callIndex++];
      return { tool: 'read', path };
    }
    return { final: { edits: [{ path: 'docs/a.txt', oldText: 'a', newText: 'b' }] } };
  };

  const result1 = await runToolLoop({
    fs: makeFs(),
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], maxCalls: 6, maxTurns: 8, maxReadCalls: 6 },
    task: 'test'
  });

  assert.equal(readCalled, false);
  assert.equal(result1.calls.length, 5);
  for (const receipt of result1.calls) {
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error, 'denied');
  }

  // Second run with fresh fs for allowed file
  let secondReadCalled = false;
  const secondFs = {
    list: () => [{ name: 'tokenizer.md', type: 'file' }],
    read: async () => {
      secondReadCalled = true;
      return 'safe content';
    }
  };

  let secondCalled = false;
  const secondCallModel = async () => {
    if (!secondCalled) {
      secondCalled = true;
      return { tool: 'read', path: 'docs/tokenizer.md' };
    }
    return { final: { edits: [{ path: 'docs/tokenizer.md', oldText: 'a', newText: 'b' }] } };
  };

  const result2 = await runToolLoop({
    fs: secondFs,
    callModel: secondCallModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'], maxCalls: 6, maxTurns: 8, maxReadCalls: 6 },
    task: 'test'
  });

  assert.equal(secondReadCalled, true);
  const lastReceipt = result2.calls[result2.calls.length - 1];
  assert.equal(lastReceipt.ok, true);
});

test('quoted and structured secrets are redacted before the model sees them', async () => {
  const npmToken = 'npm_' + 'a'.repeat(30);
  const glpatToken = 'glpat-' + 'b'.repeat(20);

  const fileContent = [
    '{"password": "synthpassword1"}',
    'AWS_SECRET_ACCESS_KEY=wJalr/XUtnFEMI/K7MDENG/bPxRfiCYSYNTHETIC',
    'DB_PASS=synthdbpass2',
    npmToken,
    glpatToken
  ].join('\n');

  const fs = {
    list: () => [{ name: 'c.txt', type: 'file' }],
    read: async () => fileContent
  };

  let recordedHistory = '';
  let turns = 0;
  const callModel = async (args) => {
    turns++;
    if (turns === 1) {
      return { tool: 'read', path: 'docs/c.txt' };
    }
    recordedHistory = JSON.stringify(args.history);
    return { final: { edits: [{ path: 'docs/c.txt', oldText: 'a', newText: 'b' }] } };
  };

  await runToolLoop({
    fs,
    callModel,
    policy: { ...DEFAULT_POLICY, allowedPrefixes: ['docs/'] },
    task: 'test'
  });

  assert.notEqual(recordedHistory, '');
  assert.equal(recordedHistory.includes('synthpassword1'), false);
  assert.equal(recordedHistory.includes('wJalr/XUtnFEMI'), false);
  assert.equal(recordedHistory.includes('synthdbpass2'), false);
  assert.equal(recordedHistory.includes(npmToken), false);
  assert.equal(recordedHistory.includes(glpatToken), false);
  assert.equal(recordedHistory.includes('[REDACTED]'), true);
});
