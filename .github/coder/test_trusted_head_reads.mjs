import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCoderDeps } from '../../worker/coder_wiring.js';
import { makePlanProvider } from '../../worker/plan_provider.js';

const env = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'widgets',
  GH_OWNER: 'octocat',
  GH_READ_TOKEN: 'tok_read',
  CODER_WORKFLOW_SHA: '2222222222222222222222222222222222222222',
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash'
};

test('readRepoFiles uses main ref instead of CODER_WORKFLOW_SHA', async () => {
  const requestedUrls = [];
  const fetchImpl = async (url) => {
    requestedUrls.push(url);
    return {
      status: 200,
      ok: true,
      async text() {
        return 'hello';
      },
      async arrayBuffer() {
        return new TextEncoder().encode('hello');
      },
      async json() {
        return {};
      }
    };
  };

  const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
  await deps.readRepoFiles(['tests/a.py']);

  assert.equal(requestedUrls.length, 1);
  assert.equal(
    requestedUrls[0],
    'https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=main'
  );
  assert.equal(requestedUrls[0].includes('2222222222222222222222222222222222222222'), false);
});

test('planProvider listRepoFiles uses main ref for git trees', async () => {
  const requestedUrls = [];
  const fetchImpl = async (url) => {
    requestedUrls.push(url);
    return {
      ok: true,
      async json() {
        return {
          truncated: false,
          tree: [{ type: 'blob', path: 'tests/a.py' }]
        };
      }
    };
  };

  const provider = makePlanProvider(env, fetchImpl);
  const result = await provider.listRepoFiles();

  assert.equal(requestedUrls.length, 1);
  assert.equal(
    requestedUrls[0],
    'https://api.github.com/repos/octocat/widgets/git/trees/main?recursive=1'
  );
  assert.deepEqual(result, {
    ok: true,
    paths: ['tests/a.py']
  });
});
