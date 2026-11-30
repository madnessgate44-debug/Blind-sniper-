import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeCoderDeps, resetKeyCooldowns } from './coder_wiring.js';

const SAMPLE_SHA = '0123456789abcdef0123456789abcdef01234567';
const KEY1 = 'k1';
const KEY2 = 'k2';

function makeEnv(overrides = {}) {
  return {
    GH_OWNER: 'acme',
    GH_REPO: 'widget',
    GH_READ_TOKEN: 'pat',
    CODER_WORKFLOW_SHA: SAMPLE_SHA,
    GEMINI_API_KEY: KEY1,
    GEMINI_API_KEY_2: KEY2,
    GEMINI_MODEL: 'gemini-2.5-pro',
    ...overrides,
  };
}

function geminiResponse(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function successModelResponse() {
  return geminiResponse({
    candidates: [{
      content: {
        parts: [{ text: JSON.stringify({ edits: [{ path: 'tests/example.test.js', oldText: 'a', newText: 'b' }] }) }],
      },
    }],
  }, 200);
}

describe('coder model key failover', () => {
  beforeEach(() => {
    resetKeyCooldowns();
  });

  it('(a) key1 429 then key2 success: result ok, fetch called twice, second with key2', async () => {
    const usedKeys = [];
    const fakeFetch = async (_url, init) => {
      const key = init && init.headers ? init.headers['x-goog-api-key'] : undefined;
      usedKeys.push(key);
      if (key === KEY1) {
        return geminiResponse('rate limit', 429);
      }
      return successModelResponse();
    };

    const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
    const res = await deps.callModel('test prompt');

    assert.equal(res.ok, true);
    assert.deepEqual(usedKeys, [KEY1, KEY2]);
    assert.ok(!JSON.stringify(res).includes(KEY1));
    assert.ok(!JSON.stringify(res).includes(KEY2));
  });

  it('(b) second call right after: key1 skipped until cooldown passes using controllable nowMs', async () => {
    let currentTime = 100000;
    const usedKeys = [];

    const fakeFetch = async (_url, init) => {
      const key = init && init.headers ? init.headers['x-goog-api-key'] : undefined;
      usedKeys.push(key);
      if (key === KEY1) {
        return geminiResponse('retry in 60s', 429);
      }
      return successModelResponse();
    };

    const deps = makeCoderDeps({
      env: makeEnv(),
      stub: {},
      fetchImpl: fakeFetch,
      nowMs: () => currentTime,
    });

    // First call: key1 429, failover to key2 success
    const res1 = await deps.callModel('prompt 1');
    assert.equal(res1.ok, true);
    assert.deepEqual(usedKeys, [KEY1, KEY2]);

    usedKeys.length = 0;

    // Second call right after (within 60s cooldown): key1 skipped, calls key2 directly
    currentTime += 10000;
    const res2 = await deps.callModel('prompt 2');
    assert.equal(res2.ok, true);
    assert.deepEqual(usedKeys, [KEY2]);

    usedKeys.length = 0;

    // Third call after advancing past 60s cooldown: key1 tried first again
    currentTime += 60000;
    const res3 = await deps.callModel('prompt 3');
    assert.equal(res3.ok, true);
    assert.deepEqual(usedKeys, [KEY1, KEY2]);
  });

  it('(c) both keys 429: result error model_quota, exactly two fetch calls, no more', async () => {
    const usedKeys = [];
    const fakeFetch = async (_url, init) => {
      const key = init && init.headers ? init.headers['x-goog-api-key'] : undefined;
      usedKeys.push(key);
      return geminiResponse('quota exceeded', 429);
    };

    const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
    const res = await deps.callModel('prompt');

    assert.equal(res.ok, false);
    assert.equal(res.error, 'model_quota');
    assert.deepEqual(usedKeys, [KEY1, KEY2]);
    assert.ok(!JSON.stringify(res).includes(KEY1));
    assert.ok(!JSON.stringify(res).includes(KEY2));
  });

  it('(d) only GEMINI_API_KEY set and 429: one fetch call, model_quota returned', async () => {
    const usedKeys = [];
    const fakeFetch = async (_url, init) => {
      const key = init && init.headers ? init.headers['x-goog-api-key'] : undefined;
      usedKeys.push(key);
      return geminiResponse('quota exceeded', 429);
    };

    const env = makeEnv({ GEMINI_API_KEY_2: undefined });
    delete env.GEMINI_API_KEY_2;

    const deps = makeCoderDeps({ env, stub: {}, fetchImpl: fakeFetch });
    const res = await deps.callModel('prompt');

    assert.equal(res.ok, false);
    assert.equal(res.error, 'model_quota');
    assert.deepEqual(usedKeys, [KEY1]);
  });

  it('(e) non-quota error from key1 (e.g. HTTP 500): no failover, one fetch call', async () => {
    const usedKeys = [];
    const fakeFetch = async (_url, init) => {
      const key = init && init.headers ? init.headers['x-goog-api-key'] : undefined;
      usedKeys.push(key);
      return geminiResponse('server error', 500);
    };

    const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
    const res = await deps.callModel('prompt');

    assert.equal(res.ok, false);
    assert.equal(res.error, 'model_http_error');
    assert.deepEqual(usedKeys, [KEY1]);
  });

  it('(f) the result JSON never contains the key text', async () => {
    const fakeFetch = async () => geminiResponse('rate limit', 429);
    const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
    const res = await deps.callModel('prompt');

    const jsonStr = JSON.stringify(res);
    assert.ok(!jsonStr.includes(KEY1));
    assert.ok(!jsonStr.includes(KEY2));
  });
});
