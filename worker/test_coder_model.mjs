import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, callModel } from './coder_model.js';

const SECRET_KEY = 'AIzaSyTestSecretKey_DoNotLeak_999';
const MODEL = 'gemini-2.5-flash';

function makeGeminiResponse(innerPayload, usageMetadata) {
  const text = typeof innerPayload === 'string' ? innerPayload : JSON.stringify(innerPayload);
  return {
    status: 200,
    async text() {
      return JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text }],
            },
          },
        ],
        ...(usageMetadata !== undefined ? { usageMetadata } : {}),
      });
    },
  };
}

test('buildPrompt succeeds and includes untrusted-data instructions and all file paths', () => {
  const res = buildPrompt({
    title: 'Update greet helper',
    spec: 'Change greeting from hi to hello',
    files: {
      'src/greet.js': 'export const greet = () => "hi";',
      'tests/greet.test.mjs': 'import test from "node:test";',
    },
  });

  assert.equal(res.ok, true);
  assert.equal(typeof res.prompt, 'string');
  assert.match(res.prompt, /untrusted/i);
  assert.match(res.prompt, /secrets/i);
  assert.match(res.prompt, /network access/i);
  assert.match(res.prompt, /workflows/i);
  assert.match(res.prompt, /src\/greet\.js/);
  assert.match(res.prompt, /tests\/greet\.test\.mjs/);
  assert.match(res.prompt, /at most 10 edits/i);
});

test('buildPrompt bad_input variants', () => {
  assert.deepEqual(buildPrompt(null), { ok: false, error: 'bad_input' });
  assert.deepEqual(buildPrompt({ title: '', spec: 's', files: {} }), { ok: false, error: 'bad_input' });
  assert.deepEqual(buildPrompt({ title: 'x'.repeat(201), spec: 's', files: {} }), { ok: false, error: 'bad_input' });
  assert.deepEqual(buildPrompt({ title: 't', spec: '', files: {} }), { ok: false, error: 'bad_input' });
  assert.deepEqual(buildPrompt({ title: 't', spec: 'x'.repeat(4001), files: {} }), { ok: false, error: 'bad_input' });
  assert.deepEqual(buildPrompt({ title: 't', spec: 's', files: [] }), { ok: false, error: 'bad_input' });
  assert.deepEqual(
    buildPrompt({ title: 't', spec: 's', files: { 'a.js': 'x'.repeat(20001) } }),
    { ok: false, error: 'bad_input' }
  );

  const nineFiles = {};
  for (let i = 0; i < 9; i++) {
    nineFiles[`f${i}.js`] = 'ok';
  }
  assert.deepEqual(buildPrompt({ title: 't', spec: 's', files: nineFiles }), { ok: false, error: 'bad_input' });
});

test('callModel success with edits and usage', async () => {
  const fakeFetch = async () =>
    makeGeminiResponse(
      {
        edits: [{ path: 'src/a.js', oldText: 'foo', newText: 'bar' }],
      },
      { promptTokenCount: 12, candidatesTokenCount: 8 }
    );

  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'edit foo to bar',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.edits, [{ path: 'src/a.js', oldText: 'foo', newText: 'bar' }]);
  assert.deepEqual(res.usage, { promptTokenCount: 12, candidatesTokenCount: 8 });
});

test('header has x-goog-api-key and URL does not contain key', async () => {
  let seenUrl = '';
  let seenInit = null;

  const fakeFetch = async (url, init) => {
    seenUrl = String(url);
    seenInit = init;
    return makeGeminiResponse({ edits: [] });
  };

  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'hello',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(seenUrl, `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`);
  assert.equal(seenUrl.includes(SECRET_KEY), false);
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.headers['x-goog-api-key'], SECRET_KEY);

  const parsedBody = JSON.parse(seenInit.body);
  assert.equal(parsedBody.generationConfig.responseMimeType, 'application/json');
  assert.equal(parsedBody.generationConfig.temperature, 0);
});

test('apiKey never appears in any returned object', async () => {
  const cases = [
    async () => {
      throw new Error(`boom with ${SECRET_KEY}`);
    },
    async () => ({
      status: 429,
      async text() {
        return `quota exceeded for ${SECRET_KEY}, retry in 10s`;
      },
    }),
    async () => ({
      status: 500,
      async text() {
        return `server error leaking ${SECRET_KEY}`;
      },
    }),
    async () => makeGeminiResponse('{invalid json'),
  ];

  for (const fn of cases) {
    const out = await callModel({
      apiKey: SECRET_KEY,
      model: MODEL,
      prompt: 'test',
      fetchImpl: fn,
    });
    assert.equal(JSON.stringify(out).includes(SECRET_KEY), false);
  }
});

test('error: bad_input on invalid model name', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: 'Invalid_Model_Name!',
    prompt: 'test',
    fetchImpl: async () => makeGeminiResponse({ edits: [] }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_input');
});

test('error: network_error when fetch throws non-abort error', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => {
      throw new TypeError('socket hang up');
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'network_error');
});

test('error: timeout when fetch never resolves and honors abort signal', async () => {
  let signalAborted = false;
  const neverFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        signalAborted = true;
        reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
      });
    });

  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: neverFetch,
    timeoutMs: 25,
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'timeout');
  assert.equal(signalAborted, true);
});

test('error: model_quota with retry hint "17h56m21.35s" => retryAfterSec 64581', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => ({
      status: 429,
      async text() {
        return 'Quota exceeded, please retry in 17h56m21.35s.';
      },
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'model_quota');
  assert.equal(res.retryAfterSec, 64581);
});

test('error: model_quota without retry hint omits retryAfterSec', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => ({
      status: 429,
      async text() {
        return 'Rate limit exceeded';
      },
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'model_quota');
  assert.equal(res.retryAfterSec, undefined);
});

test('error: model_http_error on non-2xx status with status code detail', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => ({
      status: 503,
      async text() {
        return 'Service Unavailable';
      },
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'model_http_error');
  assert.equal(res.detail, '503');
});

test('error: empty_response when no candidate text exists', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => ({
      status: 200,
      async text() {
        return JSON.stringify({ candidates: [] });
      },
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'empty_response');
});

test('error: bad_json when candidate text is invalid JSON', async () => {
  const res = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => makeGeminiResponse('{not valid json'),
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_json');
});

test('bad_shape variants: extra key, non-string field, and more than 10 edits', async () => {
  const extraKeyRes = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () =>
      makeGeminiResponse({
        edits: [{ path: 'a.js', oldText: 'x', newText: 'y', extra: 1 }],
      }),
  });
  assert.equal(extraKeyRes.ok, false);
  assert.equal(extraKeyRes.error, 'bad_shape');

  const nonStringRes = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () =>
      makeGeminiResponse({
        edits: [{ path: 'a.js', oldText: 'x', newText: 42 }],
      }),
  });
  assert.equal(nonStringRes.ok, false);
  assert.equal(nonStringRes.error, 'bad_shape');

  const elevenEdits = Array.from({ length: 11 }, (_, i) => ({
    path: `f${i}.js`,
    oldText: 'a',
    newText: 'b',
  }));
  const tooManyRes = await callModel({
    apiKey: SECRET_KEY,
    model: MODEL,
    prompt: 'test',
    fetchImpl: async () => makeGeminiResponse({ edits: elevenEdits }),
  });
  assert.equal(tooManyRes.ok, false);
  assert.equal(tooManyRes.error, 'bad_shape');
});

test('fuzz of 50 garbage inputs never throws', async () => {
  const garbage = [
    undefined,
    null,
    0,
    -1,
    NaN,
    true,
    false,
    '',
    'bad',
    [],
    {},
    { apiKey: '' },
    { apiKey: SECRET_KEY, model: '' },
    { apiKey: SECRET_KEY, model: MODEL, prompt: '' },
    { apiKey: SECRET_KEY, model: MODEL, prompt: 'hi', timeoutMs: -1 },
  ];

  for (let i = 0; i < 50; i++) {
    const promptRes = buildPrompt(
      i < garbage.length
        ? garbage[i]
        : {
            title: i % 2 === 0 ? 'valid' : 123,
            spec: i % 3 === 0 ? 'spec' : null,
            files: i % 4 === 0 ? {} : 'not-an-object',
          }
    );
    assert.equal(typeof promptRes, 'object');
    assert.notEqual(promptRes, null);
    assert.equal(typeof promptRes.ok, 'boolean');

    const callRes = await callModel(
      i < garbage.length
        ? garbage[i]
        : {
            apiKey: i % 2 === 0 ? SECRET_KEY : '',
            model: i % 3 === 0 ? MODEL : 'BAD MODEL!',
            prompt: i % 4 === 0 ? 'p' : 999,
            fetchImpl: async () => ({
              status: 500,
              async text() {
                return 'err';
              },
            }),
          }
    );
    assert.equal(typeof callRes, 'object');
    assert.notEqual(callRes, null);
    assert.equal(callRes.ok, false);
    assert.equal(typeof callRes.error, 'string');
    assert.equal(JSON.stringify(callRes).includes(SECRET_KEY), false);
  }
});
