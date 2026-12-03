import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlanProvider } from './plan_provider.js';

test('tree success filters to allowed roots, drops other paths and non-blobs, correct url and headers', async () => {
  let requestedUrl = null;
  let requestedHeaders = null;

  const fakeFetch = async (url, opts) => {
    requestedUrl = url;
    requestedHeaders = opts.headers;
    return {
      ok: true,
      json: async () => ({
        truncated: false,
        tree: [
          { path: 'tests/foo.test.js', type: 'blob' },
          { path: 'scripts/build.js', type: 'blob' },
          { path: 'docs/readme.md', type: 'blob' },
          { path: 'src/index.js', type: 'blob' },
          { path: 'tests/dir', type: 'tree' },
          { path: 'other/file.js', type: 'blob' }
        ]
      })
    };
  };

  const env = {
    GH_OWNER: 'owner',
    GH_REPO: 'repo',
    GH_READ_TOKEN: 'secret_token',
    CODER_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.listRepoFiles();

  assert.equal(result.ok, true);
  assert.deepEqual(result.paths, [
    'docs/readme.md',
    'scripts/build.js',
    'tests/foo.test.js'
  ]);
  assert.equal(requestedUrl, 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1');
  assert.equal(requestedHeaders['Authorization'], 'Bearer secret_token');
  assert.equal(requestedHeaders['Accept'], 'application/vnd.github+json');
  assert.equal(requestedHeaders['User-Agent'], 'bs-planner');
});

test('truncated tree returns planner_unavailable', async () => {
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({ truncated: true, tree: [] })
  });

  const env = {
    GH_OWNER: 'owner',
    GH_REPO: 'repo',
    GH_READ_TOKEN: 'token',
    CODER_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.listRepoFiles();
  assert.deepEqual(result, { ok: false, error: 'planner_unavailable' });
});

test('non-2xx tree returns planner_unavailable', async () => {
  const fakeFetch = async () => ({ ok: false, status: 404 });
  const env = {
    GH_OWNER: 'owner',
    GH_REPO: 'repo',
    GH_READ_TOKEN: 'token',
    CODER_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.listRepoFiles();
  assert.deepEqual(result, { ok: false, error: 'planner_unavailable' });
});

test('missing env returns planner_unavailable', async () => {
  const provider = makePlanProvider({}, async () => {});
  const result1 = await provider.listRepoFiles();
  const result2 = await provider.planModel('prompt');
  assert.deepEqual(result1, { ok: false, error: 'planner_unavailable' });
  assert.deepEqual(result2, { ok: false, error: 'planner_unavailable' });
});

test('Gemini success returns text, key not in URL and x-goog-api-key header equals it', async () => {
  let requestedUrl = null;
  let requestedHeaders = null;

  const fakeFetch = async (url, opts) => {
    requestedUrl = url;
    requestedHeaders = opts.headers;
    return {
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                { text: 'planned output' }
              ]
            }
          }
        ]
      })
    };
  };

  const env = {
    GEMINI_API_KEY: 'my-super-secret-key',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: true, text: 'planned output' });
  assert.equal(requestedUrl.includes('my-super-secret-key'), false);
  assert.equal(requestedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent');
  assert.equal(requestedHeaders['x-goog-api-key'], 'my-super-secret-key');
});

test('Gemini 429 returns model_quota and fetch called exactly once', async () => {
  let callCount = 0;
  const fakeFetch = async () => {
    callCount++;
    return { ok: false, status: 429 };
  };

  const env = {
    GEMINI_API_KEY: 'key',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'model_quota' });
  assert.equal(callCount, 1);
});

test('Gemini 500 returns model_http_error', async () => {
  const fakeFetch = async () => ({ ok: false, status: 500 });
  const env = {
    GEMINI_API_KEY: 'key',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'model_http_error' });
});

test('fetch throwing error with key returns planner_failed and stringify does not leak key', async () => {
  const secret = 'super-secret-gemini-key-123';
  const fakeFetch = async () => {
    throw new Error(`Failed with key ${secret}`);
  };

  const env = {
    GEMINI_API_KEY: secret,
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'planner_failed' });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
});

test('bad model name returns planner_unavailable and fetch not called', async () => {
  let called = false;
  const fakeFetch = async () => {
    called = true;
  };

  const env = {
    GEMINI_API_KEY: 'key',
    GEMINI_MODEL: 'bad model name with spaces'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'planner_unavailable' });
  assert.equal(called, false);
});

test('empty text returns planner_failed', async () => {
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              { text: '' }
            ]
          }
        }
      ]
    })
  });

  const env = {
    GEMINI_API_KEY: 'key',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'planner_failed' });
});

test('Gemini 429 on first key fails over to GEMINI_API_KEY_2 and returns text', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push(opts.headers['x-goog-api-key']);
    if (calls.length === 1) return { ok: false, status: 429 };
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'second-key-plan' }] } }] })
    };
  };

  const env = {
    GEMINI_API_KEY: 'key-one',
    GEMINI_API_KEY_2: 'key-two',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: true, text: 'second-key-plan' });
  assert.deepEqual(calls, ['key-one', 'key-two']);
});

test('Gemini 429 on both keys returns model_quota after two calls', async () => {
  let callCount = 0;
  const fakeFetch = async () => {
    callCount++;
    return { ok: false, status: 429 };
  };

  const env = {
    GEMINI_API_KEY: 'key-one',
    GEMINI_API_KEY_2: 'key-two',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'model_quota' });
  assert.equal(callCount, 2);
});

test('non-quota error on first key does not fail over', async () => {
  let callCount = 0;
  const fakeFetch = async () => {
    callCount++;
    return { ok: false, status: 500 };
  };

  const env = {
    GEMINI_API_KEY: 'key-one',
    GEMINI_API_KEY_2: 'key-two',
    GEMINI_MODEL: 'gemini-pro'
  };

  const provider = makePlanProvider(env, fakeFetch);
  const result = await provider.planModel('hello');

  assert.deepEqual(result, { ok: false, error: 'model_http_error' });
  assert.equal(callCount, 1);
});
