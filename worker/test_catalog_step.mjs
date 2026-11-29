import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRepoCatalog } from './catalog_step.js';

function makeFakeFetch(treeResponse, fileMap = {}) {
  return async function (url, opts) {
    if (url.includes('api.github.com/repos/octocat/widgets/git/trees/')) {
      const status = treeResponse.status !== undefined ? treeResponse.status : 200;
      const bodyObj = treeResponse.body !== undefined ? treeResponse.body : treeResponse;
      const textVal = JSON.stringify(bodyObj);
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => textVal,
        json: async () => bodyObj
      };
    }
    
    for (const [key, val] of Object.entries(fileMap)) {
      if (url.includes(key)) {
        if (typeof val === 'function') {
          return val(url, opts);
        }
        if (val instanceof Error) {
          throw val;
        }
        if (val && typeof val === 'object' && val.status) {
          return {
            ok: val.status >= 200 && val.status < 300,
            status: val.status,
            text: async () => val.text || '',
            json: async () => JSON.parse(val.text || '{}')
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => val,
          json: async () => JSON.parse(val)
        };
      }
    }

    return {
      ok: false,
      status: 404,
      text: async () => 'Not Found'
    };
  };
}

const validSha = 'a'.repeat(40);
const token = 'tok-secret';

const standardFixtureTree = {
  truncated: false,
  tree: [
    { path: 'AGENTS.md', type: 'blob', mode: '100644', size: 10 },
    { path: '.claude/skills/demo/SKILL.md', type: 'blob', mode: '100644', size: 20 }
  ]
};

const standardFixtureFiles = {
  'AGENTS.md': '# Agents\nSome instructions.',
  '.claude/skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill.\n---\nbody'
};

test('1. loaded outcome with text containing demo and counts.skills 1', async () => {
  const fetchImpl = makeFakeFetch(standardFixtureTree, standardFixtureFiles);
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl,
    maxReads: 16,
    maxPromptChars: 6000
  });

  assert.equal(res.outcome, 'loaded');
  assert.equal(typeof res.text, 'string');
  assert.ok(res.text.includes('demo'));
  assert.equal(res.counts.skills, 1);
  assert.equal(res.token, undefined);
});

test('2. tree_truncated -> truncated and text empty', async () => {
  const treeResponse = { truncated: true, tree: [] };
  const fetchImpl = makeFakeFetch(treeResponse);
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl,
    maxReads: 16
  });

  assert.equal(res.outcome, 'truncated');
  assert.equal(res.text, '');
});

test('3. non-200 tree -> unavailable', async () => {
  const fetchImpl = makeFakeFetch({ status: 500, body: {} });
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl
  });

  assert.equal(res.outcome, 'unavailable');
  assert.equal(res.text, '');
});

test('4. bad sha -> invalid', async () => {
  const fetchImpl = makeFakeFetch({ status: 404 });
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: 'badsha',
    token,
    fetchImpl
  });

  assert.equal(res.outcome, 'invalid');
});

test('5. maxReads 0 -> unavailable with zero fetch calls', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called++;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tree: [] }),
      json: async () => ({ tree: [] })
    };
  };
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl,
    maxReads: 0
  });

  assert.equal(res.outcome, 'unavailable');
  assert.equal(called, 0);
});

test('6. read cap hit -> truncated with reads 1', async () => {
  const multiSkillTree = {
    truncated: false,
    tree: [
      { path: '.claude/skills/s1/SKILL.md', type: 'blob', mode: '100644', size: 10 },
      { path: '.claude/skills/s2/SKILL.md', type: 'blob', mode: '100644', size: 10 },
      { path: '.claude/skills/s3/SKILL.md', type: 'blob', mode: '100644', size: 10 }
    ]
  };
  const files = {
    's1': '---\nname: s1\ndescription: desc1\n---\n',
    's2': '---\nname: s2\ndescription: desc2\n---\n',
    's3': '---\nname: s3\ndescription: desc3\n---\n'
  };
  const fetchImpl = makeFakeFetch(multiSkillTree, files);
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl,
    maxReads: 1
  });

  assert.equal(res.outcome, 'truncated');
  assert.equal(res.reads, 1);
});

test('7. maxPromptChars small (500) with long description -> truncated and text length <= 500', async () => {
  const longDesc = 'A'.repeat(1000);
  const tree = {
    truncated: false,
    tree: [
      { path: '.claude/skills/long/SKILL.md', type: 'blob', mode: '100644', size: 1000 }
    ]
  };
  const files = {
    'long': `---\nname: long\ndescription: ${longDesc}\n---\n`
  };
  const fetchImpl = makeFakeFetch(tree, files);
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token,
    fetchImpl,
    maxPromptChars: 500
  });

  assert.equal(res.outcome, 'truncated');
  assert.ok(res.text.length <= 500);
});

test('8. invalid maxReads (41, -1, 1.5) -> invalid', async () => {
  const fetchImpl = makeFakeFetch(standardFixtureTree, standardFixtureFiles);
  for (const invalidReads of [41, -1, 1.5]) {
    const res = await buildRepoCatalog({
      owner: 'octocat',
      repo: 'widgets',
      sha: validSha,
      token,
      fetchImpl,
      maxReads: invalidReads
    });
    assert.equal(res.outcome, 'invalid', `Failed for maxReads=${invalidReads}`);
  }
});

test('9. every contents fetch throws -> unavailable and token absent', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('api.github.com/repos/octocat/widgets/git/trees/')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(standardFixtureTree),
        json: async () => standardFixtureTree
      };
    }
    throw new Error('Network failure on contents read');
  };

  const secretToken = 'SUPER_SECRET_TOKEN_999';
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token: secretToken,
    fetchImpl,
    maxReads: 5
  });

  assert.equal(res.outcome, 'unavailable');
  const jsonString = JSON.stringify(res);
  assert.equal(jsonString.includes(secretToken), false);
});

test('10. partial failure (one 500, one success) -> truncated with reads 2', async () => {
  const tree = {
    truncated: false,
    tree: [
      { path: '.claude/skills/s1/SKILL.md', type: 'blob', mode: '100644', size: 10 },
      { path: '.claude/skills/s2/SKILL.md', type: 'blob', mode: '100644', size: 10 }
    ]
  };
  const files = {
    's1': { status: 500, text: 'error' },
    's2': '---\nname: s2\ndescription: desc2\n---\n'
  };
  const fetchImpl = makeFakeFetch(tree, files);
  const secretToken = 'SECRET_TOKEN_PARTIAL';
  const res = await buildRepoCatalog({
    owner: 'octocat',
    repo: 'widgets',
    sha: validSha,
    token: secretToken,
    fetchImpl,
    maxReads: 5
  });

  assert.equal(res.outcome, 'truncated');
  assert.equal(res.reads, 2);
  const jsonString = JSON.stringify(res);
  assert.equal(jsonString.includes(secretToken), false);
});
