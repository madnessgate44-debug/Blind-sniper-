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
    }),
    ...overrides,
  };
}

function setupTestScenario(scriptedReplies) {
  const fetchLog = [];
  let replyIndex = 0;

  const fakeFetch = async (url, opts) => {
    fetchLog.push({ url, body: opts?.body, signal: opts?.signal });
    
    if (url.includes('/git/ref/heads/main')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ object: { sha: WORKFLOW_SHA } });
        },
      };
    }

    if (url.includes('/git/trees/')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            truncated: false,
            tree: [
              { path: 'docs/a.md', type: 'blob', mode: '100644', size: 9 },
              { path: 'docs/notes.md', type: 'blob', mode: '100644', size: 20 },
              { path: 'scripts/x.js', type: 'blob', mode: '100644', size: 5 },
              { path: '.env', type: 'blob', mode: '100644', size: 5 },
              { path: '.claude/skills/demo/SKILL.md', type: 'blob', mode: '100644', size: 60 },
            ],
          });
        },
      };
    }

    if (url.includes('/contents/')) {
      if (url.includes('docs/a.md')) {
        return { ok: true, status: 200, async text() { return 'hello foo'; } };
      }
      if (url.includes('docs/notes.md')) {
        return { ok: true, status: 200, async text() { return 'NOTES: context text'; } };
      }
      if (url.includes('/SKILL.md')) {
        return { ok: true, status: 200, async text() { return '---\nname: demo\ndescription: Demo skill.\n---\nbody'; } };
      }
      return { ok: true, status: 200, async text() { return 'x'; } };
    }

    if (url.includes('llm.example.com')) {
      const reply = scriptedReplies[replyIndex];
      if (replyIndex < scriptedReplies.length) {
        replyIndex++;
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify(reply),
                },
              },
            ],
          });
        },
      };
    }

    return {
      ok: true,
      status: 200,
      async text() {
        return '{}';
      },
    };
  };

  return { fetchLog, fakeFetch };
}

const testEnv = {
  ...baseEnv,
  GH_REPO: 'widgets',
  GH_READ_TOKEN: 'tok',
  CODER_WORKFLOW_SHA: WORKFLOW_SHA,
  GEMINI_API_KEY: 'GK',
  GEMINI_MODEL: 'gemini-2.5-flash',
  MODEL_PROVIDER: 'openai-compatible',
  MODEL_BASE_URL: 'https://llm.example.com/v1',
  MODEL_ALLOWED_HOST: 'llm.example.com',
  MODEL_API_KEY: 'PK',
  MODEL_NAME: 'model-1',
  TOOL_LOOP_MODE: 'on',
  CATALOG_MODE: 'on',
};

test('owner path scope: TOOL_LOOP_PATHS tests/ only denies docs reads', async () => {
  const script = [
    { tool: 'read', path: 'docs/notes.md' },
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const env = { ...testEnv, TOOL_LOOP_PATHS: 'tests/' };
  const real = makeCoderDeps({ env, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
    callModelLoop: real.callModelLoop,
    validateEdits: real.validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.ok(llmRequests.length >= 2);
  const secondBodyText = JSON.parse(llmRequests[1].body).messages.map((m) => m.content).join(' ');
  assert.ok(secondBodyText.includes('denied'));
});

test('invalid TOOL_LOOP_PATHS is an explicit config failure not a silent default scope', async () => {
  const script = [
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const env = { ...testEnv, TOOL_LOOP_PATHS: '../etc/,.github/' };
  const real = makeCoderDeps({ env, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
    callModelLoop: real.callModelLoop,
    validateEdits: real.validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.loop_outcome, 'invalid');
  assert.equal(typeof responseBody.loop_failure, 'string');
  assert.ok(responseBody.loop_failure.includes('bad_loop_paths'));
  assert.deepEqual(responseBody.edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.equal(llmRequests.length, 1);
});

test('loop failure reason is visible when the route falls back to single-shot', async () => {
  const script = [
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fakeFetch } = setupTestScenario(script);
  const real = makeCoderDeps({ env: testEnv, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
    callModelLoop: real.callModelLoop,
    validateEdits: real.validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.ok, true);
  assert.notEqual(responseBody.loop_outcome, 'done');
  assert.equal(typeof responseBody.loop_failure, 'string');
  assert.ok(responseBody.loop_failure.length > 0);
  assert.deepEqual(responseBody.edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);
});

test('worst case fetch budget stays under 50 with catalog, exhausted loop, and fallback', async () => {
  const script = [
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { edits: [{ path: 'docs/a.md', oldText: 'nope', newText: 'bar' }] },
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const real = makeCoderDeps({ env: testEnv, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
    callModelLoop: real.callModelLoop,
    validateEdits: real.validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.ok(res.status === 200 || res.status === 422);
  assert.ok(fetchLog.length <= 50);
  assert.ok(fetchLog.length >= 8);
});

test('content reads receive an abort signal', async () => {
  const script = [
    { tool: 'read', path: 'docs/notes.md' },
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const real = makeCoderDeps({ env: testEnv, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
    callModelLoop: real.callModelLoop,
    validateEdits: real.validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);

  const contentReadEntry = fetchLog.find(
    (x) => x.url.includes('/contents/') && x.url.includes('docs/notes.md')
  );
  assert.ok(contentReadEntry);
  assert.equal(typeof contentReadEntry.signal, 'object');
  assert.notEqual(contentReadEntry.signal, null);
  assert.ok('aborted' in contentReadEntry.signal);
});
