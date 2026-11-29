import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCoderDeps } from '../../worker/coder_wiring.js';
import { handleCoderRequest } from '../../worker/coder_routes.js';

const MAIN = '1111111111111111111111111111111111111111';
const OLD = '2222222222222222222222222222222222222222';
const OFF = '3333333333333333333333333333333333333333';

const env = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'widgets',
  GH_OWNER: 'octocat',
  GH_READ_TOKEN: 'tok_read',
  CODER_WORKFLOW_SHA: OLD,
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash'
};

const fakeFetch = (status, payload, calls) => async (url, opts) => {
  calls.push({ url, opts });
  return {
    status,
    async json() {
      return payload;
    }
  };
};

test('getTrustedMainSha fetches successfully', async () => {
  const calls = [];
  const deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: fakeFetch(200, { ref: 'refs/heads/main', object: { sha: MAIN } }, calls)
  });

  const sha = await deps.getTrustedMainSha();
  assert.equal(sha, MAIN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/octocat/widgets/git/ref/heads/main');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok_read');
});

test('getTrustedMainSha handles failures and invalid responses', async () => {
  // status 404
  let calls = [];
  let deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: fakeFetch(404, {}, calls)
  });
  assert.equal(await deps.getTrustedMainSha(), null);

  // wrong ref
  calls = [];
  deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: fakeFetch(200, { ref: 'refs/heads/other', object: { sha: MAIN } }, calls)
  });
  assert.equal(await deps.getTrustedMainSha(), null);

  // invalid sha format
  calls = [];
  deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: fakeFetch(200, { ref: 'refs/heads/main', object: { sha: 'zzz' } }, calls)
  });
  assert.equal(await deps.getTrustedMainSha(), null);

  // object missing
  calls = [];
  deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: fakeFetch(200, { ref: 'refs/heads/main' }, calls)
  });
  assert.equal(await deps.getTrustedMainSha(), null);

  // fetch throws
  calls = [];
  deps = makeCoderDeps({
    env,
    stub: {},
    fetchImpl: async () => { throw new Error('network failure'); }
  });
  assert.equal(await deps.getTrustedMainSha(), null);

  // missing GH_READ_TOKEN
  calls = [];
  deps = makeCoderDeps({
    env: { ...env, GH_READ_TOKEN: '' },
    stub: {},
    fetchImpl: fakeFetch(200, { ref: 'refs/heads/main', object: { sha: MAIN } }, calls)
  });
  assert.equal(await deps.getTrustedMainSha(), null);
  assert.equal(calls.length, 0);
});

test('Route level claim uses getTrustedMainSha over old or claim sha', async () => {
  const S = JSON.stringify({ task_id: 'task_abc' });
  const request = {
    method: 'POST',
    url: 'https://coder.example.test/coder/claim',
    headers: {
      get(n) {
        return n.toLowerCase() === 'authorization' ? 'Bearer tok.en.value' : null;
      }
    },
    body: S,
    async text() {
      return S;
    }
  };

  const seen = [];
  const deps = {
    nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    getJwks: async () => ({}),
    verifyOidc: async () => ({ ok: true, claims: { run_id: '1', job_workflow_sha: OFF } }),
    getTrustedMainSha: async () => MAIN,
    coderClaim: async (input) => {
      seen.push(input);
      return { ok: false, error: 'bad_workflow_sha' };
    }
  };

  const res = await handleCoderRequest(request, env, deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].expectedWorkflowSha, MAIN);
  assert.equal(res.status, 403);
});

test('Route level claim fails closed when getTrustedMainSha returns null', async () => {
  const S = JSON.stringify({ task_id: 'task_abc' });
  const request = {
    method: 'POST',
    url: 'https://coder.example.test/coder/claim',
    headers: {
      get(n) {
        return n.toLowerCase() === 'authorization' ? 'Bearer tok.en.value' : null;
      }
    },
    body: S,
    async text() {
      return S;
    }
  };

  const seen = [];
  const deps = {
    nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    getJwks: async () => ({}),
    verifyOidc: async () => ({ ok: true, claims: { run_id: '1', job_workflow_sha: OFF } }),
    getTrustedMainSha: async () => null,
    coderClaim: async (input) => {
      seen.push(input);
      return { ok: false, error: 'bad_workflow_sha' };
    }
  };

  const res = await handleCoderRequest(request, env, deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].expectedWorkflowSha, null);
  assert.equal(res.status, 403);
});

test('Route level claim falls back to env if getTrustedMainSha is missing from deps', async () => {
  const S = JSON.stringify({ task_id: 'task_abc' });
  const request = {
    method: 'POST',
    url: 'https://coder.example.test/coder/claim',
    headers: {
      get(n) {
        return n.toLowerCase() === 'authorization' ? 'Bearer tok.en.value' : null;
      }
    },
    body: S,
    async text() {
      return S;
    }
  };

  const seen = [];
  const deps = {
    nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    getJwks: async () => ({}),
    verifyOidc: async () => ({ ok: true, claims: { run_id: '1', job_workflow_sha: OFF } }),
    coderClaim: async (input) => {
      seen.push(input);
      return { ok: false, error: 'bad_workflow_sha' };
    }
  };

  const res = await handleCoderRequest(request, env, deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].expectedWorkflowSha, OLD);
});
