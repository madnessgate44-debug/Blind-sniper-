import test from 'node:test';
import assert from 'node:assert';
import { callModel } from './coder_model.js';

function makeFakeFetch(responseContent, status = 200) {
  return async function (url, options) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: responseContent
          }
        }]
      })
    };
  };
}

test('turn mode: list turn ok', async () => {
  const fetchImpl = makeFakeFetch(JSON.stringify({ tool: 'list', path: '.' }));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.turn, { tool: 'list', path: '.' });
});

test('turn mode: read turn ok', async () => {
  const fetchImpl = makeFakeFetch(JSON.stringify({ tool: 'read', path: 'file.js' }));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.turn, { tool: 'read', path: 'file.js' });
});

test('turn mode: final with valid edits ok', async () => {
  const payload = {
    final: {
      edits: [
        { path: 'a.js', oldText: 'foo', newText: 'bar' }
      ]
    }
  };
  const fetchImpl = makeFakeFetch(JSON.stringify(payload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.turn, payload);
});

test('turn mode: final with bad edits => ok false', async () => {
  const payload = {
    final: {
      edits: [
        { path: 'a.js' }
      ]
    }
  };
  const fetchImpl = makeFakeFetch(JSON.stringify(payload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
});

test('turn mode: edits-shape payload in turn mode => bad_shape', async () => {
  const payload = {
    edits: [{ path: 'a.js', oldText: 'foo', newText: 'bar' }]
  };
  const fetchImpl = makeFakeFetch(JSON.stringify(payload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_shape');
});

test('turn mode: extra keys => bad_shape', async () => {
  const payload = {
    tool: 'list',
    path: '.',
    extra: 'key'
  };
  const fetchImpl = makeFakeFetch(JSON.stringify(payload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_shape');
});

test('turn mode: tool exec => bad_shape', async () => {
  const payload = {
    tool: 'exec',
    path: 'rm -rf /'
  };
  const fetchImpl = makeFakeFetch(JSON.stringify(payload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'turn',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_shape');
});

test('turn mode: mode x => bad_input', async () => {
  const fetchImpl = makeFakeFetch('{}');
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    mode: 'x',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_input');
});

test('regression: default mode validates old edits payload and rejects tool payload', async () => {
  const toolPayload = { tool: 'list', path: '.' };
  const fetchImpl = makeFakeFetch(JSON.stringify(toolPayload));
  const res = await callModel({
    apiKey: 'KEY',
    model: 'model-1',
    prompt: 'p',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    fetchImpl
  });
  assert.strictEqual(res.ok, false);
});
