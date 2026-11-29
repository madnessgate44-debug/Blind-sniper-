import test from 'node:test';
import assert from 'node:assert';
import { makeCoderDeps } from '../../worker/coder_wiring.js';
import { makePlanProvider } from '../../worker/plan_provider.js';

test('trusted head reads and getClaimSha validation', async (t) => {
  const SHA1 = '1111111111111111111111111111111111111111';
  const env = {
    WORKER_URL: 'https://coder.example.test',
    GH_REPO: 'widgets',
    GH_OWNER: 'octocat',
    GH_READ_TOKEN: 'tok_read',
    CODER_WORKFLOW_SHA: '2222222222222222222222222222222222222222',
    CODER_MAX_PER_DAY: '15',
    GEMINI_MODEL: 'gemini-2.5-flash'
  };

  await t.test('A) readRepoFiles with valid sha requests exact url', async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      return {
        status: 200,
        ok: true,
        async text() { return 'hello'; },
        async arrayBuffer() { return new TextEncoder().encode('hello'); },
        async json() { return {}; }
      };
    };
    const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
    const res = await deps.readRepoFiles(['tests/a.py'], SHA1);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(urls.length, 1);
    assert.strictEqual(urls[0], `https://api.github.com/repos/octocat/widgets/contents/tests/a.py?ref=${SHA1}`);
  });

  await t.test('B) readRepoFiles fails closed on bad refs', async () => {
    let fetchCalled = false;
    const fetchImpl = async () => {
      fetchCalled = true;
      return { status: 200, ok: true };
    };
    const deps = makeCoderDeps({ env, stub: {}, fetchImpl });
    for (const badRef of [undefined, null, 'main', 'main; evil', 'refs/heads/other', 'abc']) {
      const res = await deps.readRepoFiles(['tests/a.py'], badRef);
      assert.deepStrictEqual(res, { ok: false, error: 'bad_ref' });
    }
    assert.strictEqual(fetchCalled, false);
  });

  await t.test('C) getClaimSha behavior under various conditions', async () => {
    const fetchImpl = async () => ({ status: 200, ok: true, async json() { return {}; } });
    
    // returns SHA1 when valid
    let deps = makeCoderDeps({ env, stub: { coderGetClaim: async () => ({ workflow_sha: SHA1 }) }, fetchImpl });
    assert.strictEqual(await deps.getClaimSha('t_1'), SHA1);

    // returns null when stub is null or missing coderGetClaim
    deps = makeCoderDeps({ env, stub: null, fetchImpl });
    assert.strictEqual(await deps.getClaimSha('t_1'), null);
    deps = makeCoderDeps({ env, stub: {}, fetchImpl });
    assert.strictEqual(await deps.getClaimSha('t_1'), null);

    // returns null when workflow_sha is missing, 'main', or invalid
    for (const invalidSha of [undefined, null, 'main', '2222', 'not-a-sha']) {
      deps = makeCoderDeps({ env, stub: { coderGetClaim: async () => ({ workflow_sha: invalidSha }) }, fetchImpl });
      assert.strictEqual(await deps.getClaimSha('t_1'), null);
    }

    // returns null when coderGetClaim throws
    deps = makeCoderDeps({ env, stub: { coderGetClaim: async () => { throw new Error('fail'); } }, fetchImpl });
    assert.strictEqual(await deps.getClaimSha('t_1'), null);
  });

  await t.test('D) makePlanProvider listRepoFiles uses main tree', async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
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
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.paths, ['tests/a.py']);
    assert.strictEqual(urls.length, 1);
    assert.strictEqual(urls[0], 'https://api.github.com/repos/octocat/widgets/git/trees/main?recursive=1');
  });
});
