import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { handleCoderRequest } from './coder_routes.js';
import { makeCoderDeps } from './coder_wiring.js';

const SECRET_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.super_secret_token_value_12345';
const WORKFLOW_SHA = '0123456789abcdef0123456789abcdef01234567';

const baseEnv = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'acme/widgets',
  GH_OWNER: 'octocat',
  CODER_WORKFLOW_SHA: WORKFLOW_SHA,
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash',
};

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function makeRequest(method, path, { headers = {}, body } = {}) {
  const normalizedHeaders = new Map();
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders.set(k.toLowerCase(), v);
  }
  const serialized =
    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    method,
    url: `https://coder.example.test${path}`,
    headers: {
      get(name) {
        return normalizedHeaders.has(name.toLowerCase()) ? normalizedHeaders.get(name.toLowerCase()) : null;
      },
    },
    body: serialized,
    async text() {
      return serialized ?? '';
    },
  };
}

function makeDeps(overrides = {}) {
  return {
    nowMs: () => 1764321600000,
    getJwks: async () => ({ keys: [{ kid: 'k1' }] }),
    verifyOidc: async () => ({
      ok: true,
      claims: { run_id: '99001', job_workflow_sha: WORKFLOW_SHA, actor: 'octocat', repository: 'acme/widgets' },
    }),
    coderClaim: async () => ({
      ok: true,
      claim: { task_id: 't_1', run_id: '99001', workflow_sha: WORKFLOW_SHA, claimed_at: '2025-11-28T09:20:00.000Z' },
    }),
    coderResult: async () => ({ ok: true }),
    coderReserveRepair: async () => ({ ok: true, round: 2 }),
    coderBindRepair: async () => ({ ok: true }),
    coderReleaseRepair: async () => ({ ok: true }),
    coderBind: async () => ({ ok: true }),
    sha256Hex,
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md'],
    }),
    getClaimSha: async () => '0123456789abcdef0123456789abcdef01234567',
    readRepoFiles: async () => ({
      ok: true,
      files: { 'docs/a.md': 'hello foo' },
    }),
    buildPrompt: () => ({ ok: true, prompt: 'PROMPT_TEXT' }),
    callModel: async () => ({
      ok: true,
      edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
    }),
    validateEdits: () => ({
      ok: true,
      files: { 'docs/a.md': 'hello bar' },
      summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }],
    }),
    ...overrides,
  };
}

test('1. POST /coder/claim happy path', async () => {
  const recordedFetches = [];
  const providerEnv = {
    GH_OWNER: 'octocat',
    GH_REPO: 'widgets',
    GH_READ_TOKEN: 'tok',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    GEMINI_API_KEY: 'GEMINI_SECRET_KEY',
    GEMINI_MODEL: 'gemini-2.5-flash',
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: 'https://llm.example.com/v1',
    MODEL_ALLOWED_HOST: 'llm.example.com',
    MODEL_API_KEY: 'PROVIDER_SECRET_KEY',
    MODEL_NAME: 'model-1',
  };

  const fakeFetch = async (url, opts) => {
    recordedFetches.push({ url, headers: opts?.headers, body: opts?.body });
    return {
      status: 200,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
            }),
          },
        }],
      }),
    };
  };

  const deps = makeDeps({
    callModel: makeCoderDeps({ env: providerEnv, fetchImpl: fakeFetch }).callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(recordedFetches.length, 1);
  assert.equal(recordedFetches[0].url, 'https://llm.example.com/v1/chat/completions');
  assert.equal(recordedFetches[0].headers['Authorization'], 'Bearer PROVIDER_SECRET_KEY');

  const serialized = JSON.stringify(recordedFetches);
  assert.equal(serialized.includes('GEMINI_SECRET_KEY'), false);
});

test('2. claim with bad edits retry', async () => {
  const recordedFetches = [];
  const providerEnv = {
    GH_OWNER: 'octocat',
    GH_REPO: 'widgets',
    GH_READ_TOKEN: 'tok',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    GEMINI_API_KEY: 'GEMINI_SECRET_KEY',
    GEMINI_MODEL: 'gemini-2.5-flash',
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: 'https://llm.example.com/v1',
    MODEL_ALLOWED_HOST: 'llm.example.com',
    MODEL_API_KEY: 'PROVIDER_SECRET_KEY',
    MODEL_NAME: 'model-1',
  };

  const fakeFetch = async (url, opts) => {
    recordedFetches.push({ url, headers: opts?.headers, body: opts?.body });
    return {
      status: 200,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
            }),
          },
        }],
      }),
    };
  };

  let validateCallCount = 0;
  const deps = makeDeps({
    callModel: makeCoderDeps({ env: providerEnv, fetchImpl: fakeFetch }).callModel,
    buildPrompt: (input) => ({
      ok: true,
      prompt: 'PROMPT_TEXT ' + (input && input.feedback ? input.feedback : ''),
    }),
    validateEdits: () => {
      validateCallCount++;
      if (validateCallCount === 1) {
        return { ok: false, error: 'no_match', detail: 'x' };
      }
      return {
        ok: true,
        files: { 'docs/a.md': 'hello bar' },
        summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }],
      };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(recordedFetches.length, 2);
  assert.equal(recordedFetches[0].url, recordedFetches[1].url);
  assert.equal(recordedFetches[0].headers['Authorization'], recordedFetches[1].headers['Authorization']);
  assert.ok(recordedFetches[1].body.includes('no_match'));
});

test('3. POST /coder/repair happy path', async () => {
  const recordedFetches = [];
  const providerEnv = {
    GH_OWNER: 'octocat',
    GH_REPO: 'widgets',
    GH_READ_TOKEN: 'tok',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    GEMINI_API_KEY: 'GEMINI_SECRET_KEY',
    GEMINI_MODEL: 'gemini-2.5-flash',
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: 'https://llm.example.com/v1',
    MODEL_ALLOWED_HOST: 'llm.example.com',
    MODEL_API_KEY: 'PROVIDER_SECRET_KEY',
    MODEL_NAME: 'model-1',
  };

  const fakeFetch = async (url, opts) => {
    recordedFetches.push({ url, headers: opts?.headers, body: opts?.body });
    return {
      status: 200,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
            }),
          },
        }],
      }),
    };
  };

  const deps = makeDeps({
    callModel: makeCoderDeps({ env: providerEnv, fetchImpl: fakeFetch }).callModel,
  });

  const prevEdits = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }];
  const req = makeRequest('POST', '/coder/repair', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: prevEdits,
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' },
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(recordedFetches.length, 1);
  assert.equal(recordedFetches[0].url, 'https://llm.example.com/v1/chat/completions');
});

test('4. invalid provider env on claim returns HTTP 502 with model_config_invalid', async () => {
  let fetchCalled = false;
  const invalidProviderEnv = {
    GH_OWNER: 'octocat',
    GH_REPO: 'widgets',
    GH_READ_TOKEN: 'tok',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: 'https://mismatch.com/v1',
    MODEL_ALLOWED_HOST: 'llm.example.com',
    MODEL_API_KEY: 'PROVIDER_SECRET_KEY',
    MODEL_NAME: 'model-1',
  };

  const fakeFetch = async () => {
    fetchCalled = true;
    return { status: 200, text: async () => '{}' };
  };

  const deps = makeDeps({
    callModel: makeCoderDeps({ env: invalidProviderEnv, fetchImpl: fakeFetch }).callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.equal(data.error, 'model_config_invalid');
  assert.equal(fetchCalled, false);
});

test('5. default env without MODEL_PROVIDER performs gemini fetch', async () => {
  const recordedFetches = [];
  const defaultEnv = {
    GH_OWNER: 'octocat',
    GH_REPO: 'widgets',
    GH_READ_TOKEN: 'tok',
    CODER_WORKFLOW_SHA: WORKFLOW_SHA,
    GEMINI_API_KEY: 'GEMINI_SECRET_KEY',
    GEMINI_MODEL: 'gemini-2.5-flash',
  };

  const fakeFetch = async (url, opts) => {
    recordedFetches.push({ url, headers: opts?.headers, body: opts?.body });
    return {
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
              }),
            }],
          },
        }],
      }),
    };
  };

  const deps = makeDeps({
    callModel: makeCoderDeps({ env: defaultEnv, fetchImpl: fakeFetch }).callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(recordedFetches.length, 1);
  assert.ok(recordedFetches[0].url.includes('generativelanguage.googleapis.com'));
  assert.equal(recordedFetches[0].headers['x-goog-api-key'], 'GEMINI_SECRET_KEY');
});
