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
      const reply = scriptedReplies[replyIndex] ?? scriptedReplies[scriptedReplies.length - 1];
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

test('repair prompt reaches loop model request', async () => {
  let released = false;
  let bound = false;
  const script = [
    { final: { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] } }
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
    coderReleaseRepair: async () => { released = true; return { ok: true }; },
    coderBindRepair: async () => { bound = true; return { ok: true }; },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.loop_outcome, 'done');

  const llmEntry = fetchLog.find((x) => x.url.includes('llm.example.com'));
  assert.ok(llmEntry);
  assert.ok(llmEntry.body.includes('REPAIR ROUND: 2 of 3'));
  assert.ok(llmEntry.body.includes('not ok 1 - x'));
  assert.ok(llmEntry.body.includes('PREVIOUS EDITS'));

  assert.equal(bound, true);
  assert.equal(released, false);
});

test('repair: thrown loop releases and does not bind', async () => {
  let released = false;
  let bound = false;
  const script = [];
  const { fakeFetch } = setupTestScenario(script);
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
    callModelLoop: async () => { throw new Error('boom'); },
    validateEdits: real.validateEdits,
    coderReleaseRepair: async () => { released = true; return { ok: true }; },
    coderBindRepair: async () => { bound = true; return { ok: true }; },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 500);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.error, 'internal_error');
  assert.equal(released, true);
  assert.equal(bound, false);
});

test('repair: loop and single-shot both fail release and do not bind', async () => {
  let released = false;
  let bound = false;
  const script = [];
  const { fakeFetch } = setupTestScenario(script);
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
    callModel: async () => ({ ok: false, error: 'model_http_error' }),
    callModelLoop: async () => ({ ok: false, outcome: 'failed', error: 'loop_failed' }),
    validateEdits: real.validateEdits,
    coderReleaseRepair: async () => { released = true; return { ok: true }; },
    coderBindRepair: async () => { bound = true; return { ok: true }; },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 502);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.error, 'model_http_error');
  assert.equal(released, true);
  assert.equal(bound, false);
});

test('repair: out-of-spec edits from loop or single-shot never bind', async () => {
  // Sub-case (a)
  let releasedA = false;
  let boundA = false;
  {
    const script = [];
    const { fakeFetch } = setupTestScenario(script);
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
      callModelLoop: async () => ({ ok: true, outcome: 'done', edits: [{ path: 'docs/other.md', oldText: 'a', newText: 'b' }] }),
      validateEdits: real.validateEdits,
      coderReleaseRepair: async () => { releasedA = true; return { ok: true }; },
      coderBindRepair: async () => { boundA = true; return { ok: true }; },
    });

    const req = makeRequest('POST', '/coder/repair', {
      headers: { authorization: `Bearer ${SECRET_TOKEN}` },
      body: {
        task_id: 't_1',
        prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
        test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
      },
    });

    const res = await handleCoderRequest(req, baseEnv, deps);
    assert.equal(res.status, 422);
    const responseBody = JSON.parse(await res.text());
    assert.equal(responseBody.error, 'path_outside_spec');
    assert.equal(releasedA, true);
    assert.equal(boundA, false);
  }

  // Sub-case (b)
  let releasedB = false;
  let boundB = false;
  {
    const script = [];
    const { fakeFetch } = setupTestScenario(script);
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
      callModel: async () => ({ ok: true, edits: [{ path: 'docs/other.md', oldText: 'a', newText: 'b' }] }),
      callModelLoop: async () => ({ ok: false, outcome: 'failed', error: 'x' }),
      validateEdits: real.validateEdits,
      coderReleaseRepair: async () => { releasedB = true; return { ok: true }; },
      coderBindRepair: async () => { boundB = true; return { ok: true }; },
    });

    const req = makeRequest('POST', '/coder/repair', {
      headers: { authorization: `Bearer ${SECRET_TOKEN}` },
      body: {
        task_id: 't_1',
        prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
        test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
      },
    });

    const res = await handleCoderRequest(req, baseEnv, deps);
    assert.equal(res.status, 422);
    const responseBody = JSON.parse(await res.text());
    assert.equal(responseBody.error, 'path_outside_spec');
    assert.equal(releasedB, true);
    assert.equal(boundB, false);
  }
});

test('repair: small-case (1 spec path, list plus 3 reads, fallback) fetch count stays within 50', async () => {
  let released = false;
  let bound = false;
  const script = [
    { tool: 'list', path: 'docs' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { tool: 'read', path: 'docs/notes.md' },
    { edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] }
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
    coderReleaseRepair: async () => { released = true; return { ok: true }; },
    coderBindRepair: async () => { bound = true; return { ok: true }; },
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
      test_summary: { verdict: 'fail', log_tail: 'not ok 1 - x' }
    },
  });

  const res = await handleCoderRequest(req, baseEnv, deps);
  assert.equal(res.status, 200);
  const responseBody = JSON.parse(await res.text());
  assert.equal(responseBody.ok, true);
  assert.ok(fetchLog.length <= 50);
  assert.ok(fetchLog.length > 0);
  console.log('REPAIR_FETCH_COUNT', fetchLog.length);
});
