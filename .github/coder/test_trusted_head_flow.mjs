import test from 'node:test';
import assert from 'node:assert';
import { handleCoderRequest } from '../../worker/coder_routes.js';

const env = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'widgets',
  GH_OWNER: 'octocat',
  GH_READ_TOKEN: 'tok_read',
  CODER_WORKFLOW_SHA: '2222222222222222222222222222222222222222',
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash'
};

test('handleCoderRequest passes workflow_sha to readRepoFiles', async () => {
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
    async text() { return S; }
  };

  const calls = [];
  const deps = {
    nowMs: () => Date.parse('2026-01-01T00:00:00Z'),
    getJwks: async () => ({}),
    verifyOidc: async () => ({
      ok: true,
      claims: { run_id: '1', job_workflow_sha: '1111111111111111111111111111111111111111' }
    }),
    getTrustedMainSha: async () => '1111111111111111111111111111111111111111',
    coderClaim: async () => ({
      ok: true,
      claim: {
        task_id: 'task_abc',
        run_id: '1',
        workflow_sha: '1111111111111111111111111111111111111111',
        claimed_at: '2026-01-01T00:00:00.000Z'
      }
    }),
    getTaskSpec: async () => ({ ok: true, paths: ['tests/a.py'] }),
    readRepoFiles: async (paths, ref) => {
      calls.push({ paths, ref });
      return { ok: false, error: 'stop' };
    },
    buildPrompt: () => '',
    callModel: async () => ({ ok: false }),
    validateEdits: () => ({ ok: false })
  };

  await handleCoderRequest(request, env, deps);

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].ref, '1111111111111111111111111111111111111111');
  assert.deepStrictEqual(calls[0].paths, ['tests/a.py']);
});
