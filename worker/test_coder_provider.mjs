import test from 'node:test';
import assert from 'node:assert';
import { callModel } from './coder_model.js';

test('openai-compatible success returns edits and usage', async () => {
  let requestedUrl = '';
  let requestedHeaders = {};
  let requestedBody = '';
  let requestedOpts = null;

  const fakeFetch = async (url, opts) => {
    requestedUrl = url;
    requestedHeaders = opts.headers;
    requestedBody = opts.body;
    requestedOpts = opts;
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  edits: [
                    {
                      path: 'test.js',
                      oldText: 'old',
                      newText: 'new',
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, api_key: 'secret-leak' },
        }),
    };
  };

  const res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/v1/',
    apiKey: 'secret-key-123',
    model: 'gpt-4o',
    prompt: 'do something',
    fetchImpl: fakeFetch,
  });

  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.edits, [
    { path: 'test.js', oldText: 'old', newText: 'new' },
  ]);
  assert.deepStrictEqual(res.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  assert.strictEqual(requestedUrl, 'https://example.test/v1/chat/completions');
  assert.strictEqual(requestedHeaders['Authorization'], 'Bearer secret-key-123');
  assert.strictEqual(requestedHeaders['x-goog-api-key'], undefined);
  assert.strictEqual(requestedOpts.redirect, 'manual');

  const parsedBody = JSON.parse(requestedBody);
  assert.strictEqual(parsedBody.model, 'gpt-4o');
  assert.deepStrictEqual(parsedBody.messages, [
    { role: 'user', content: 'do something' },
  ]);
  assert.strictEqual(parsedBody.temperature, 0);
  assert.deepStrictEqual(parsedBody.response_format, { type: 'json_object' });
});

test('openai-compatible baseUrl formatting cases', async () => {
  const testCases = [
    { baseUrl: 'https://example.test', expected: 'https://example.test/chat/completions' },
    { baseUrl: 'https://example.test/', expected: 'https://example.test/chat/completions' },
    { baseUrl: 'https://example.test/v1//', expected: 'https://example.test/v1/chat/completions' },
    { baseUrl: 'https://example.test/v1', expected: 'https://example.test/v1/chat/completions' },
  ];

  for (const tc of testCases) {
    let requestedUrl = '';
    const fakeFetch = async (url) => {
      requestedUrl = url;
      return {
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: [] }) } }] }),
      };
    };

    const res = await callModel({
      provider: 'openai-compatible',
      baseUrl: tc.baseUrl,
      apiKey: 'key',
      model: 'gpt-4o',
      prompt: 'test',
      fetchImpl: fakeFetch,
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(requestedUrl, tc.expected);
  }
});

test('gemini default still calls generativelanguage URL with x-goog-api-key', async () => {
  let requestedUrl = '';
  let requestedHeaders = {};

  const fakeFetch = async (url, opts) => {
    requestedUrl = url;
    requestedHeaders = opts.headers;
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      edits: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
    };
  };

  const res = await callModel({
    apiKey: 'gemini-key',
    model: 'gemini-pro',
    prompt: 'hello',
    fetchImpl: fakeFetch,
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(
    requestedUrl,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent'
  );
  assert.strictEqual(requestedHeaders['x-goog-api-key'], 'gemini-key');
  assert.strictEqual(requestedHeaders['Authorization'], undefined);
});

test('bad baseUrl cases return bad_input and fake fetch is never called', async () => {
  const badBaseUrls = [
    'http://example.test/v1',
    'https://user:pw@example.test/v1',
    'https://example.test/v1?x=1',
    'not a url',
    undefined,
  ];

  for (const baseUrl of badBaseUrls) {
    let fetchCalled = false;
    const fakeFetch = async () => {
      fetchCalled = true;
      return { status: 200, text: async () => '{}' };
    };

    const res = await callModel({
      provider: 'openai-compatible',
      baseUrl,
      apiKey: 'key',
      model: 'gpt-4o',
      prompt: 'test',
      fetchImpl: fakeFetch,
    });

    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'bad_input');
    assert.strictEqual(fetchCalled, false);
  }

  // Also test unknown provider
  let fetchCalled = false;
  const fakeFetch = async () => {
    fetchCalled = true;
    return { status: 200, text: async () => '{}' };
  };
  const res = await callModel({
    provider: 'foo',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: fakeFetch,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_input');
  assert.strictEqual(fetchCalled, false);
});

test('429, 302 and 500 error handling', async () => {
  const fakeFetch429 = async () => ({
    status: 429,
    text: async () => 'retry in 10s',
  });
  const res429 = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: fakeFetch429,
  });
  assert.strictEqual(res429.ok, false);
  assert.strictEqual(res429.error, 'model_quota');
  assert.strictEqual(res429.retryAfterSec, 10);

  const fakeFetch302 = async () => ({
    status: 302,
    text: async () => 'Found',
  });
  const res302 = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: fakeFetch302,
  });
  assert.strictEqual(res302.ok, false);
  assert.strictEqual(res302.error, 'model_http_error');
  assert.strictEqual(res302.detail, '302');

  const fakeFetch500 = async () => ({
    status: 500,
    text: async () => 'Internal Server Error',
  });
  const res500 = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: fakeFetch500,
  });
  assert.strictEqual(res500.ok, false);
  assert.strictEqual(res500.error, 'model_http_error');
  assert.strictEqual(res500.detail, '500');
});

test('bad shape, empty content, and bad json handling', async () => {
  // Bad shape (two keys)
  let res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: [], other: 1 }) } }] }),
    }),
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_shape');

  // Bad shape (11 edits)
  const manyEdits = Array.from({ length: 11 }, () => ({ path: 'a.js', oldText: 'x', newText: 'y' }));
  res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: manyEdits }) } }] }),
    }),
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_shape');

  // Empty content
  res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '   ' } }] }),
    }),
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'empty_response');

  // Non-JSON content
  res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: 'key',
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'not json' } }] }),
    }),
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'bad_json');
});

test('API key string never appears in JSON.stringify of any result', async () => {
  const secretKey = 'super-secret-api-key-999';

  const fakeFetch = async () => {
    throw new Error('Connection failed with key ' + secretKey);
  };

  const res = await callModel({
    provider: 'openai-compatible',
    baseUrl: 'https://example.test/',
    apiKey: secretKey,
    model: 'gpt-4o',
    prompt: 'test',
    fetchImpl: fakeFetch,
  });

  assert.strictEqual(res.ok, false);
  const jsonStr = JSON.stringify(res);
  assert.strictEqual(jsonStr.includes(secretKey), false);
});
