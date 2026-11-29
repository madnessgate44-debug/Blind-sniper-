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
  assert.strictEqual(res, null);
});


test('handleCoderRequest POST /coder/claim scope validation', async (t) => {

  const reqBody = { task_id: 't_1' };
  const reqHeaders = { 'Authorization': `Bearer ${SECRET_TOKEN}` };

  // Common overrides for all claim tests
  const commonDepsOverrides = {
    getTaskSpec: async () => ({
      ok: true,
      title: 'Fix typo',
      spec: 'Replace foo with bar',
      paths: ['docs/a.md'], // This is the spec path
    }),
    readRepoFiles: async () => ({
      ok: true,
      files: { 'docs/a.md': 'hello foo' }, // Only 'docs/a.md' is available
    }),
  };

  // 1 'edit to a path outside the spec is rejected with 422 path_outside_spec'
  await t.test('edit to a path outside the spec is rejected with 422 path_outside_spec', async () => {
    let callModelCalls = 0;
    const callModel = async () => {
      callModelCalls++;
      return { ok: true, edits: [{ path: 'scripts/other.py', oldText: '', newText: 'x' }] };
    };

    let validateEditsCalls = 0;
    const validateEdits = () => {
      validateEditsCalls++;
      return { ok: true, files: {}, summary: [] };
    };

    const deps = makeDeps({
      ...commonDepsOverrides,
      callModel,
      validateEdits,
    });

    const req = makeRequest('POST', '/coder/claim', { headers: reqHeaders, body: reqBody });
    const res = await handleCoderRequest(req, baseEnv, deps);

    assert.strictEqual(res.status, 422);
    const body = await res.json();
    assert.strictEqual(body.error, 'path_outside_spec');
    assert.strictEqual(callModelCalls, 2, 'callModel should be called twice (initial + retry)');
    assert.strictEqual(validateEditsCalls, 0, 'validateEdits should never be called');
  });

  // 2 'new file outside spec rejected even when allowed prefix'
  await t.test('new file outside spec rejected even when allowed prefix', async () => {
    let callModelCalls = 0;
    const callModel = async () => {
      callModelCalls++;
      // 'docs/' is an allowed prefix for the spec paths, but 'docs/b.md' is not in spec.
      return { ok: true, edits: [{ path: 'docs/b.md', oldText: '', newText: 'new content' }] };
    };

    let validateEditsCalls = 0;
    const validateEdits = () => {
      validateEditsCalls++;
      return { ok: true, files: {}, summary: [] };
    };

    const deps = makeDeps({
      ...commonDepsOverrides,
      callModel,
      validateEdits,
    });

    const req = makeRequest('POST', '/coder/claim', { headers: reqHeaders, body: reqBody });
    const res = await handleCoderRequest(req, baseEnv, deps);

    assert.strictEqual(res.status, 422);
    const body = await res.json();
    assert.strictEqual(body.error, 'path_outside_spec');
    assert.strictEqual(callModelCalls, 2, 'callModel should be called twice (initial + retry)');
    assert.strictEqual(validateEditsCalls, 0, 'validateEdits should never be called');
  });

  // 3 'in-scope edit passes'
  await t.test('in-scope edit passes', async () => {
    let callModelCalls = 0;
    const callModel = async () => {
      callModelCalls++;
      return { ok: true, edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] };
    };

    let validateEditsCalls = 0;
    const validateEdits = (edits, repoFiles) => {
      validateEditsCalls++;
      assert.deepStrictEqual(edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);
      assert.deepStrictEqual(repoFiles, { 'docs/a.md': 'hello foo' }); // Check input to validateEdits
      return {
        ok: true,
        files: { 'docs/a.md': 'hello bar' },
        summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }],
      };
    };

    const deps = makeDeps({
      ...commonDepsOverrides,
      callModel,
      validateEdits,
    });

    const req = makeRequest('POST', '/coder/claim', { headers: reqHeaders, body: reqBody });
    const res = await handleCoderRequest(req, baseEnv, deps);

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.edits) && body.edits.every((e) => e.path === 'docs/a.md'));
    assert.strictEqual(callModelCalls, 1, 'callModel should be called once');
    assert.strictEqual(validateEditsCalls, 1, 'validateEdits should be called once');
  });

  // 4 'retry that fixes the scope succeeds'
  await t.test('retry that fixes the scope succeeds', async () => {
    let callModelCalls = 0;
    const callModel = async () => {
      callModelCalls++;
      if (callModelCalls === 1) {
        return { ok: true, edits: [{ path: 'scripts/other.py', oldText: '', newText: 'x' }] }; // First call: outside spec
      }
      return { ok: true, edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] }; // Second call: in scope
    };

    let validateEditsCalls = 0;
    const validateEdits = (edits, repoFiles) => {
      validateEditsCalls++;
      return {
        ok: true,
        files: { 'docs/a.md': 'hello bar' },
        summary: [{ path: 'docs/a.md', replacements: 1, bytes_before: 9, bytes_after: 9 }],
      };
    };

    const buildPromptCalls = [];
    const buildPrompt = (input, feedback) => {
      buildPromptCalls.push({ input, feedback });
      return { ok: true, prompt: 'PROMPT_TEXT' };
    };

    const deps = makeDeps({
      ...commonDepsOverrides,
      callModel,
      validateEdits,
      buildPrompt,
    });

    const req = makeRequest('POST', '/coder/claim', { headers: reqHeaders, body: reqBody });
    const res = await handleCoderRequest(req, baseEnv, deps);

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.edits) && body.edits.every((e) => e.path === 'docs/a.md'));
    assert.strictEqual(callModelCalls, 2, 'callModel should be called twice');
    assert.strictEqual(validateEditsCalls, 1, 'validateEdits should be called once');
    assert.strictEqual(buildPromptCalls.length, 2, 'buildPrompt should be called twice');
    // Check feedback for the second prompt generation
    assert.ok(buildPromptCalls[1].input.feedback.includes('path_outside_spec'), 'Second prompt should include path_outside_spec feedback');
  });

  // 5 'mixed edits (one in scope, one outside) rejected'
  await t.test('mixed edits (one in scope, one outside) rejected', async () => {
    let callModelCalls = 0;
    const callModel = async () => {
      callModelCalls++;
      return {
        ok: true,
        edits: [
          { path: 'docs/a.md', oldText: 'foo', newText: 'bar' }, // In scope
          { path: 'scripts/other.py', oldText: '', newText: 'x' }, // Outside scope
        ],
      };
    };

    let validateEditsCalls = 0;
    const validateEdits = () => {
      validateEditsCalls++;
      return { ok: true, files: {}, summary: [] };
    };

    const deps = makeDeps({
      ...commonDepsOverrides,
      callModel,
      validateEdits,
    });

    const req = makeRequest('POST', '/coder/claim', { headers: reqHeaders, body: reqBody });
    const res = await handleCoderRequest(req, baseEnv, deps);

    assert.strictEqual(res.status, 422);
    const body = await res.json();
    assert.strictEqual(body.error, 'path_outside_spec');
    assert.strictEqual(callModelCalls, 2, 'callModel should be called twice (initial + retry)');
    assert.strictEqual(validateEditsCalls, 0, 'validateEdits should never be called');
  });

});
