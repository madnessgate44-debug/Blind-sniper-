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
    fetchLog.push({ url, body: opts?.body });
    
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

test('1. TOOL_LOOP_MODE on, successful tool interaction then final', async () => {
  const script = [
    { tool: 'list', path: 'docs' },
    { tool: 'read', path: 'docs/notes.md' },
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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
  assert.equal(responseBody.loop_outcome, 'done');
  assert.deepEqual(responseBody.edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.equal(llmRequests.length, 3);

  // 2nd request body text contains notes.md from list result but NOT 'NOTES: context text'
  const req2Body = JSON.parse(llmRequests[1].body).messages.map(m => m.content).join(' ');
  assert.ok(req2Body.includes('notes.md'));
  assert.ok(!req2Body.includes('NOTES: context text'));

  // 3rd request body text contains 'NOTES: context text' inside 'TOOL RESULTS (UNTRUSTED DATA)'
  const req3Body = JSON.parse(llmRequests[2].body).messages.map(m => m.content).join(' ');
  assert.ok(req3Body.includes('NOTES: context text'));
  assert.ok(req3Body.includes('TOOL RESULTS (UNTRUSTED DATA)'));

  const treeFetches = fetchLog.filter((x) => x.url.includes('/git/trees/'));
  assert.equal(treeFetches.length, 1);

  const contentFetches = fetchLog.filter((x) => x.url.includes('/contents/'));
  assert.equal(contentFetches.length, 2); // docs/a.md and docs/notes.md

  assert.ok(fetchLog.length <= 50);
});

test('2. TOOL_LOOP_MODE unset', async () => {
  const script = [
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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
  assert.equal(responseBody.loop_outcome, 'disabled');

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.equal(llmRequests.length, 1);

  const treeFetches = fetchLog.filter((x) => x.url.includes('/git/trees/'));
  assert.equal(treeFetches.length, 0);

  assert.deepEqual(responseBody.edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);
});

test('3. loop on but model first asks invalid tool call (refused)', async () => {
  const script = [
    { tool: 'exec', path: 'a' },
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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
  assert.equal(responseBody.loop_outcome, 'refused');

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.equal(llmRequests.length, 2);
  assert.deepEqual(responseBody.edits, [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }]);
});

test('4. loop final proposes edit outside spec paths, baseline retry', async () => {
  const script = [
    { final: { edits: [{ path: 'docs/notes.md', oldText: 'NOTES', newText: 'bad' }] } },
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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

  // Edits should only touch docs/a.md via baseline fallback
  for (const edit of responseBody.edits) {
    assert.equal(edit.path, 'docs/a.md');
  }
});

test('5. loop read of .env path', async () => {
  const script = [
    { tool: 'read', path: '.env' },
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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
  assert.equal(responseBody.loop_outcome, 'done');

  const envFetches = fetchLog.filter((x) => x.url.includes('/contents/') && x.url.includes('.env'));
  assert.equal(envFetches.length, 0);
});

test('6. budget exhaustion skipping loop', async () => {
  const script = [
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });

  // Burn 44 requests first
  for (let i = 0; i < 44; i++) {
    await real.getTrustedMainSha();
  }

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
  assert.equal(responseBody.loop_outcome, 'skipped_budget');

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.equal(llmRequests.length, 1);
});

test('7. CATALOG_MODE on and TOOL_LOOP_MODE on', async () => {
  const script = [
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } },
  ];
  const { fetchLog, fakeFetch } = setupTestScenario(script);
  const envDeps = {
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
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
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

  assert.equal(responseBody.catalog_outcome, 'loaded');
  assert.equal(responseBody.loop_outcome, 'done');
  assert.ok(fetchLog.length <= 50);

  const llmRequests = fetchLog.filter((x) => x.url.includes('llm.example.com'));
  assert.ok(llmRequests.length > 0);
  const firstReqBody = JSON.parse(llmRequests[0].body).messages.map(m => m.content).join(' ');
  assert.ok(firstReqBody.includes('REPOSITORY CATALOG (UNTRUSTED DATA'));
});
