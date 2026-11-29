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

function createFakeFetch(treeStatus = 200, skillCount = 1, fetchLog = []) {
  return async (url, opts) => {
    fetchLog.push({ url, opts });
    if (url.includes('/git/trees/')) {
      if (treeStatus !== 200) {
        return {
          ok: false,
          status: treeStatus,
          async text() { return 'Error'; },
        };
      }
      const tree = [
        { path: 'AGENTS.md', type: 'blob', mode: '100644', size: 10 },
        { path: 'docs/a.md', type: 'blob', mode: '100644', size: 10 },
      ];
      for (let i = 1; i <= skillCount; i++) {
        const name = skillCount === 1 ? 'demo' : `skill_${i}`;
        tree.push({ path: `.claude/skills/${name}/SKILL.md`, type: 'blob', mode: '100644', size: 10 });
      }
      const jsonStr = JSON.stringify({ truncated: false, tree });
      return {
        ok: true,
        status: 200,
        async text() { return jsonStr; },
      };
    }
    if (url.includes('/contents/')) {
      if (url.includes('AGENTS.md')) {
        return {
          ok: true,
          status: 200,
          async text() { return '# Agents'; },
        };
      }
      if (url.includes('/SKILL.md')) {
        const match = url.match(/\.claude\/skills\/([^\/]+)\/SKILL\.md/);
        const skillName = match ? match[1] : (skillCount === 1 ? 'demo' : 'skill_1');
        return {
          ok: true,
          status: 200,
          async text() { return `---\nname: ${skillName}\ndescription: Demo skill ${skillName}.\n---\nbody`; },
        };
      }
      if (url.includes('docs/a.md')) {
        return {
          ok: true,
          status: 200,
          async text() { return 'hello foo'; },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() { return 'file content'; },
      };
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      const jsonStr = JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: JSON.stringify({ edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }] }) },
              ],
            },
          },
        ],
      });
      return {
        ok: true,
        status: 200,
        async text() {
          return jsonStr;
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async text() { return '{}'; },
    };
  };
}

test('1. CATALOG_MODE unset', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(200, 1, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  let capturedPrompt = '';
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: (input) => {
      capturedPrompt = real.buildPrompt(input).prompt;
      return { ok: true, prompt: capturedPrompt };
    },
    callModel: real.callModel,
    validateEdits: makeDeps().validateEdits,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.catalog_outcome, 'disabled');
  assert.equal(fetchLog.some((f) => f.url.includes('/git/trees/')), false);
  assert.equal(capturedPrompt.includes('REPOSITORY CATALOG'), false);
});

test('2. CATALOG_MODE on with skill demo', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(200, 1, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', CATALOG_MODE: 'on', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  let capturedPrompt = '';
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: (input) => {
      capturedPrompt = real.buildPrompt(input).prompt;
      return { ok: true, prompt: capturedPrompt };
    },
    callModel: real.callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.catalog_outcome, 'loaded');
  assert.equal(capturedPrompt.includes('REPOSITORY CATALOG (UNTRUSTED DATA'), true);
  assert.equal(capturedPrompt.includes('demo'), true);

  const filesIdx = capturedPrompt.indexOf('FILES (UNTRUSTED DATA):');
  const catalogIdx = capturedPrompt.indexOf('REPOSITORY CATALOG (UNTRUSTED DATA');
  assert.ok(catalogIdx > filesIdx);
});

test('3. tree call returns status 500', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(500, 1, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', CATALOG_MODE: 'on', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  let capturedPrompt = '';
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: (input) => {
      capturedPrompt = real.buildPrompt(input).prompt;
      return { ok: true, prompt: capturedPrompt };
    },
    callModel: real.callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.catalog_outcome, 'unavailable');
  assert.equal(capturedPrompt.includes('REPOSITORY CATALOG'), false);
});

test('4. repo with 20 skills and maxReads limit', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(200, 20, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', CATALOG_MODE: 'on', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.catalog_outcome, 'truncated');
  assert.ok(fetchLog.length <= 40);
});

test('5. counter reserve limit check', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(200, 20, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', CATALOG_MODE: 'on', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: real.buildPrompt,
    callModel: real.callModel,
  });

  const req = makeRequest('POST', '/coder/claim', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: { task_id: 't_1' },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.ok(fetchLog.length <= 34);
});

test('6. repair route /coder/repair with CATALOG_MODE on', async () => {
  const fetchLog = [];
  const fakeFetch = createFakeFetch(200, 1, fetchLog);
  const envRoutes = { ...baseEnv };
  const envDeps = { ...baseEnv, GH_REPO: 'widgets', GH_READ_TOKEN: 'tok', CATALOG_MODE: 'on', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env: envDeps, fetchImpl: fakeFetch });
  let capturedPrompt = '';
  const deps = makeDeps({
    readRepoFiles: real.readRepoFiles,
    buildPrompt: (input) => {
      capturedPrompt = real.buildPrompt(input).prompt;
      return { ok: true, prompt: capturedPrompt };
    },
    callModel: real.callModel,
    getClaimSha: async () => WORKFLOW_SHA,
  });

  const req = makeRequest('POST', '/coder/repair', {
    headers: { authorization: `Bearer ${SECRET_TOKEN}` },
    body: {
      task_id: 't_1',
      test_summary: { verdict: 'fail', log_tail: 'x' },
      prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
    },
  });
  const res = await handleCoderRequest(req, envRoutes, deps);
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.catalog_outcome, 'loaded');
  assert.equal(capturedPrompt.includes('REPOSITORY CATALOG'), true);
});

test('7. buildPrompt unit: empty or absent catalog produces identical prompt', async () => {
  const env = { ...baseEnv, GH_REPO: 'widgets', GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-2.5-flash' };
  const real = makeCoderDeps({ env });
  const inputBase = {
    task: { title: 'T', spec: 'S' },
    files: { 'a.md': 'content' },
    newPaths: [],
  };

  const res1 = real.buildPrompt(inputBase);
  const res2 = real.buildPrompt({ ...inputBase, catalog: '' });

  assert.equal(res1.prompt, res2.prompt);
});
