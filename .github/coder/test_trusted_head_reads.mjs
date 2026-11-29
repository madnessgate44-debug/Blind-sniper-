import test from 'node:test';
import assert from 'node:assert';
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

test('Test A: readRepoFiles defaults to main ref without sha', async () => {
  let requestedUrl = '';
  const fetchImpl = async (url) => {
    requestedUrl = url;
    return {
      status: 200,
      ok: true,
      async text() { return 'hello'; },
      async arrayBuffer() { return new TextEncoder().encode('hello'); },
      async json() { return {}; }
    };
  };
  const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
  await deps.readRepoFiles(['tests/a.py']);
  assert.strictEqual(requestedUrl, 'https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=main');
  assert.ok(!requestedUrl.includes('2222222222222222222222222222222222222222'));
});

test('Test B: readRepoFiles uses provided 40-hex sha ref', async () => {
  let requestedUrl = '';
  const fetchImpl = async (url) => {
    requestedUrl = url;
    return {
      status: 200,
      ok: true,
      async text() { return 'hello'; },
      async arrayBuffer() { return new TextEncoder().encode('hello'); },
      async json() { return {}; }
    };
  };
  const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
  await deps.readRepoFiles(['tests/a.py'], '1111111111111111111111111111111111111111');
  assert.strictEqual(requestedUrl, 'https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=1111111111111111111111111111111111111111');
});

test('Test C: invalid ref falls back to main', async () => {
  let requestedUrl = '';
  const fetchImpl = async (url) => {
    requestedUrl = url;
    return {
      status: 200,
      ok: true,
      async text() { return 'hello'; },
      async arrayBuffer() { return new TextEncoder().encode('hello'); },
      async json() { return {}; }
    };
  };
  const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
  await deps.readRepoFiles(['tests/a.py'], 'main; evil');
  assert.strictEqual(requestedUrl, 'https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=main');
  
  await deps.readRepoFiles(['tests/a.py'], 'refs/heads/other');
  assert.strictEqual(requestedUrl, 'https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=main');
});

test('Test D: makePlanProvider listRepoFiles', async () => {
  let requestedUrl = '';
  const fetchImpl = async (url) => {
    requestedUrl = url;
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
  const planProvider = makePlanProvider(env, fetchImpl);
  const res = await planProvider.listRepoFiles();
  assert.strictEqual(requestedUrl, 'https://api.github.com/repos/octocat/widgets/git/trees/main?recursive=1');
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.paths, ['tests/a.py']);
});
