import test from 'node:test';
import assert from 'node:assert/strict';
import { withPlanProvider } from '../../worker/plan_wiring.js';
import { callTaskTool } from '../../worker/tools_task.js';

test('1. withPlanProvider returns new object without mutating original', () => {
  const env = { GH_TASK_REPO: 'taskrepo' };
  const tctx = {
    env,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
    otherKey: 'val'
  };

  const enhanced = withPlanProvider(tctx);
  assert.notEqual(enhanced, tctx);
  assert.equal(tctx.listRepoFiles, undefined);
  assert.equal(typeof enhanced.listRepoFiles, 'function');
  assert.equal(typeof enhanced.planModel, 'function');
  assert.equal(enhanced.otherKey, 'val');
});

test('1b. invalid tctx returns unchanged', () => {
  assert.equal(withPlanProvider(null), null);
  assert.deepEqual(withPlanProvider({}), {});
});

test('2. End to end task planning uses GH_TASK_REPO and filters files properly', async () => {
  const fetchedUrls = [];
  const fetchedBodies = [];
  const fetchedHeaders = [];

  const fakeFetch = async (url, options = {}) => {
    fetchedUrls.push(url);
    fetchedHeaders.push(options.headers || {});
    if (options.body) {
      fetchedBodies.push(options.body);
    }

    if (url.includes('/git/trees/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tree: [
            { path: 'tests/a.test.js', type: 'blob' },
            { path: 'scripts/a.mjs', type: 'blob' },
            { path: '.github/workflows/x.yml', type: 'blob' }
          ],
          truncated: false
        }),
        text: async () => ''
      };
    }

    if (url.includes('generativelanguage')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'T',
                      paths: ['scripts/new.mjs', 'tests/new.test.js'],
                      rationale: 'r'
                    })
                  }
                ]
              }
            }
          ]
        }),
        text: async () => ''
      };
    }

    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  const env = {
    GH_OWNER: 'o',
    GH_REPO: 'WRONG',
    GH_TASK_REPO: 'taskrepo',
    GH_READ_TOKEN: 'tok-READ',
    CODER_WORKFLOW_SHA: 'a'.repeat(40),
    GEMINI_API_KEY: 'KEY-SECRET',
    GEMINI_MODEL: 'gemini-test'
  };

  const tctx = {
    store: {
      createTask: async () => {
        throw new Error('must not create');
      }
    },
    env,
    fetchImpl: fakeFetch,
    scopes: ['mcp:task'],
    actor: 'owner',
    now: () => 1764321600000,
    randomHex: (n) => 'a'.repeat(n)
  };

  const res = await callTaskTool('plan_task', { goal: 'Add a new script and a test for it' }, withPlanProvider(tctx));

  assert.equal(res.ok, true);
  assert.equal(res.data.executed, false);
  assert.deepEqual(res.data.plan.paths, ['scripts/new.mjs', 'tests/new.test.js']);

  // Assert trees url contains correct repo
  const treeUrl = fetchedUrls.find(u => u.includes('/git/trees/'));
  assert.ok(treeUrl);
  assert.ok(treeUrl.includes('/repos/o/taskrepo/git/trees/'));
  assert.equal(treeUrl.includes('WRONG'), false);

  // Assert gemini request body contains allowed file and not workflow
  const geminiBody = fetchedBodies.find(b => typeof b === 'string' && b.includes('tests/a.test.js'));
  assert.ok(geminiBody);
  assert.equal(geminiBody.includes('.github/workflows/x.yml'), false);

  // Assert secrets not leaked in JSON stringified res or headers/urls
  const resJson = JSON.stringify(res);
  assert.equal(resJson.includes('KEY-SECRET'), false);
  assert.equal(resJson.includes('tok-READ'), false);

  for (const url of fetchedUrls) {
    assert.equal(url.includes('KEY-SECRET'), false);
    assert.equal(url.includes('tok-READ'), false);
  }
});

test('3. Without withPlanProvider the call returns res.ok false and error planner_unavailable', async () => {
  const env = {
    GH_OWNER: 'o',
    GH_TASK_REPO: 'taskrepo',
    GH_READ_TOKEN: 'tok-READ',
    CODER_WORKFLOW_SHA: 'a'.repeat(40),
    GEMINI_API_KEY: 'KEY-SECRET',
    GEMINI_MODEL: 'gemini-test'
  };
  const tctx = {
    store: {},
    env,
    fetchImpl: async () => ({ ok: true, json: async () => ({}), text: async () => '' }),
    scopes: ['mcp:task'],
    actor: 'owner',
    now: () => 1764321600000,
    randomHex: (n) => 'a'.repeat(n)
  };

  const res = await callTaskTool('plan_task', { goal: 'Add a new script and a test for it' }, tctx);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'planner_unavailable');
});

test('4. Gemini fake returns status 429: res.error === model_quota and fetched exactly once', async () => {
  let geminiCallCount = 0;
  const fakeFetch = async (url, options = {}) => {
    if (url.includes('/git/trees/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tree: [{ path: 'tests/a.test.js', type: 'blob' }],
          truncated: false
        }),
        text: async () => ''
      };
    }
    if (url.includes('generativelanguage')) {
      geminiCallCount++;
      return {
        ok: false,
        status: 429,
        json: async () => ({ error: { message: 'Quota exceeded' } }),
        text: async () => 'Quota exceeded'
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  const env = {
    GH_OWNER: 'o',
    GH_TASK_REPO: 'taskrepo',
    GH_READ_TOKEN: 'tok-READ',
    CODER_WORKFLOW_SHA: 'a'.repeat(40),
    GEMINI_API_KEY: 'KEY-SECRET',
    GEMINI_MODEL: 'gemini-test'
  };

  const tctx = {
    store: {},
    env,
    fetchImpl: fakeFetch,
    scopes: ['mcp:task'],
    actor: 'owner',
    now: () => 1764321600000,
    randomHex: (n) => 'a'.repeat(n)
  };

  const res = await callTaskTool('plan_task', { goal: 'Add a new script and a test for it' }, withPlanProvider(tctx));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'model_quota');
  assert.equal(geminiCallCount, 1);
});
