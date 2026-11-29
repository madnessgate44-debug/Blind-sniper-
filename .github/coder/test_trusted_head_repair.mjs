import test from 'node:test';
import assert from 'node:assert';
import { handleCoderRequest } from '../../worker/coder_routes.js';

test('trusted head repair and claim route strict checks', async (t) => {
  const SHA1 = '1111111111111111111111111111111111111111';
  const env = {
    WORKER_URL: 'https://coder.example.test',
    GH_REPO: 'acme/widgets',
    GH_OWNER: 'octocat',
    CODER_WORKFLOW_SHA: SHA1,
    CODER_MAX_PER_DAY: '15',
    GEMINI_MODEL: 'gemini-2.5-flash'
  };

  const makeRequest = (path, body) => {
    const S = JSON.stringify(body);
    return {
      method: 'POST',
      url: 'https://coder.example.test' + path,
      headers: {
        get(n) {
          return n.toLowerCase() === 'authorization' ? 'Bearer tok.en.value' : null;
        }
      },
      body: S,
      async text() { return S; }
    };
  };

  const makeDeps = (overrides, calls) => ({
    nowMs: () => 1764321600000,
    getJwks: async () => ({ keys: [{ kid: 'k1' }] }),
    verifyOidc: async () => ({
      ok: true,
      claims: {
        run_id: '99001',
        job_workflow_sha: SHA1,
        actor: 'octocat',
        repository: 'acme/widgets'
      }
    }),
    sha256Hex: async () => 'a'.repeat(64),
    coderReserveRepair: async () => ({ ok: true, round: 2 }),
    coderBindRepair: async () => ({ ok: true }),
    coderReleaseRepair: async () => {
      calls.released++;
      return { ok: true };
    },
    coderClaim: async () => ({
      ok: true,
      claim: {
        task_id: 't_1',
        run_id: '99001',
        workflow_sha: SHA1,
        claimed_at: '2025-11-28T09:20:00.000Z'
      }
    }),
    coderResult: async () => ({ ok: true }),
    getTaskSpec: async () => ({ ok: true, title: 'T', spec: 'S', paths: ['docs/a.md'] }),
    readRepoFiles: async (paths, ref) => {
      calls.reads.push(ref);
      return { ok: false, error: 'stop' };
    },
    buildPrompt: () => ({ ok: true, prompt: 'P' }),
    callModel: async () => ({ ok: false, error: 'x' }),
    validateEdits: () => ({ ok: false }),
    ...overrides
  });

  const repairBody = {
    task_id: 't_1',
    prev_edits: [{ path: 'docs/a.md', oldText: 'foo', newText: 'bar' }],
    test_summary: { verdict: 'fail', log_tail: 'x' }
  };

  await t.test('1) repair route with valid getClaimSha uses claimed sha', async () => {
    const calls = { reads: [], released: 0 };
    const deps = makeDeps({ getClaimSha: async () => SHA1 }, calls);
    const req = makeRequest('/coder/repair', repairBody);
    const res = await handleCoderRequest(req, env, deps);
    assert.strictEqual(res.status, 502);
    assert.deepStrictEqual(calls.reads, [SHA1]);
  });

  await t.test('2) repair route with null getClaimSha fails closed and releases repair', async () => {
    const calls = { reads: [], released: 0 };
    const deps = makeDeps({ getClaimSha: async () => null }, calls);
    const req = makeRequest('/coder/repair', repairBody);
    const res = await handleCoderRequest(req, env, deps);
    assert.strictEqual(res.status, 500);
    assert.deepStrictEqual(calls.reads, []);
    assert.strictEqual(calls.released, 1);
  });

  await t.test('3) repair route with missing getClaimSha fails closed and releases repair', async () => {
    const calls = { reads: [], released: 0 };
    const deps = makeDeps({ getClaimSha: undefined }, calls);
    const req = makeRequest('/coder/repair', repairBody);
    const res = await handleCoderRequest(req, env, deps);
    assert.strictEqual(res.status, 500);
    assert.deepStrictEqual(calls.reads, []);
    assert.strictEqual(calls.released, 1);
  });

  await t.test('4) repair route with non-sha getClaimSha fails closed', async () => {
    const calls = { reads: [], released: 0 };
    const deps = makeDeps({ getClaimSha: async () => 'main' }, calls);
    const req = makeRequest('/coder/repair', repairBody);
    const res = await handleCoderRequest(req, env, deps);
    assert.strictEqual(res.status, 500);
    assert.deepStrictEqual(calls.reads, []);
  });

  await t.test('5) claim route enforces valid workflow_sha', async () => {
    const claimReq = makeRequest('/coder/claim', { task_id: 't_1' });

    // with workflow_sha 'main', claim fails with 500
    let calls = { reads: [], released: 0 };
    let deps = makeDeps({
      getTrustedMainSha: async () => SHA1,
      coderClaim: async () => ({
        ok: true,
        claim: {
          task_id: 't_1',
          run_id: '99001',
          workflow_sha: 'main',
          claimed_at: '2025-11-28T09:20:00.000Z'
        }
      })
    }, calls);
    let res = await handleCoderRequest(claimReq, env, deps);
    assert.strictEqual(res.status, 500);
    assert.deepStrictEqual(calls.reads, []);

    // with valid workflow_sha SHA1, claim succeeds and reads using SHA1
    calls = { reads: [], released: 0 };
    deps = makeDeps({
      getTrustedMainSha: async () => SHA1,
      coderClaim: async () => ({
        ok: true,
        claim: {
          task_id: 't_1',
          run_id: '99001',
          workflow_sha: SHA1,
          claimed_at: '2025-11-28T09:20:00.000Z'
        }
      })
    }, calls);
    res = await handleCoderRequest(claimReq, env, deps);
    assert.strictEqual(res.status, 502); // readRepoFiles returns stop
    assert.deepStrictEqual(calls.reads, [SHA1]);
  });
});
