import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCoderRequest } from './coder_routes.js';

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
    nowMs: () => 1764321600000, // 2025-11-28T09:20:00.000Z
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
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md'],
    }),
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

test('returns null for unrelated paths', async () => {
  const req = makeRequest('POST', '/other/route');
  const res = await handleCoderRequest(req, baseEnv, makeDeps());
  assert.equal(res, null);
});

test('valid first edits: callModel called once, no retry', async () => {
  let callModelCount = 0;
  const deps = makeDeps({
    callModel: async () => {
      callModelCount++;
      return {
        ok: true,
        edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      };
    },
  });
  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(callModelCount, 1);
});

test('first validate fails then retry succeeds', async () => {
  let callModelCount = 0;
  let validateCount = 0;
  const buildPromptCalls = [];

  const editsA = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar1' }];
  const editsB = [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar2' }];

  const deps = makeDeps({
    buildPrompt: (input) => {
      buildPromptCalls.push(input);
      return { ok: true, prompt: 'P' };
    },
    callModel: async () => {
      callModelCount++;
      return {
        ok: true,
        edits: callModelCount === 1 ? editsA : editsB,
      };
    },
    validateEdits: () => {
      validateCount++;
      if (validateCount === 1) {
        return { ok: false, error: 'new_file_exists', detail: 'Edit 0: cannot create' };
      }
      return {
        ok: true,
        files: { 'docs/a.md': 'hello bar2' },
        summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 10 }],
      };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  assert.equal(callModelCount, 2);
  assert.ok(buildPromptCalls[1]?.feedback?.includes('new_file_exists'));
  const data = await res.json();
  assert.deepEqual(data.edits, editsB);
});

test('retry also invalid: 422 with the retry error and exactly two model calls', async () => {
  let callModelCount = 0;
  let validateCount = 0;

  const deps = makeDeps({
    callModel: async () => {
      callModelCount++;
      return {
        ok: true,
        edits: [{ path: 'docs/a.md', oldText: 'foo', newText: `bar${callModelCount}` }],
      };
    },
    validateEdits: () => {
      validateCount++;
      if (validateCount === 1) {
        return { ok: false, error: 'new_file_exists', detail: 'Edit 0: cannot create' };
      }
      return { ok: false, error: 'old_text_not_found', detail: 'Edit 0: old text not found' };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 422);
  assert.equal(callModelCount, 2);
  const data = await res.json();
  assert.equal(data.error, 'old_text_not_found');
});

test('retry model call fails: 422 with first error', async () => {
  let callModelCount = 0;

  const deps = makeDeps({
    callModel: async () => {
      callModelCount++;
      if (callModelCount === 1) {
        return {
          ok: true,
          edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
        };
      }
      return { ok: false, error: 'model_http_error' };
    },
    validateEdits: () => {
      return { ok: false, error: 'new_file_exists', detail: 'Edit 0: cannot create' };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 422);
  const data = await res.json();
  assert.equal(data.error, 'new_file_exists');
});

test('new paths passed to buildPrompt', async () => {
  const buildPromptCalls = [];

  const deps = makeDeps({
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md', 'docs/new.md'],
    }),
    readRepoFiles: async () => ({
      ok: true,
      files: { 'docs/a.md': 'hello foo' },
    }),
    buildPrompt: (input) => {
      buildPromptCalls.push(input);
      return { ok: true, prompt: 'PROMPT_TEXT' };
    },
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  await handleCoderRequest(req, baseEnv, deps);
  assert.ok(buildPromptCalls.length > 0);
  assert.deepEqual(buildPromptCalls[0].newPaths, ['docs/new.md']);
});
