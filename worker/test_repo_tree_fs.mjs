import test from 'node:test';
import assert from 'node:assert/strict';
import { createGithubTreeFs } from './repo_tree_fs.js';
import { discoverBody, buildCatalog, renderCatalogPrompt } from '../.github/coder/body_compat.js';

const TOKEN = 'secret-gh-token-123';

function makeFakeFetch(treeResponse) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/git/trees/')) {
      if (treeResponse.error) {
        throw new Error('Network error');
      }
      if (treeResponse.customFetchTree) {
        return treeResponse.customFetchTree();
      }
      return {
        status: treeResponse.status || 200,
        headers: {
          get: (name) => {
            if (name === 'content-length') return treeResponse.contentLength || null;
            return null;
          }
        },
        text: async () => treeResponse.rawText || JSON.stringify(treeResponse.body || { tree: [] })
      };
    } else if (url.includes('/contents/')) {
      if (treeResponse.contentError) {
        throw new Error('Read error');
      }
      const pathMatch = url.match(/contents\/([^?]+)/);
      let path = '';
      if (pathMatch) {
        path = decodeURIComponent(pathMatch[1]);
      }
      const content = treeResponse.contents && treeResponse.contents[path];
      if (content === undefined) {
        return { status: treeResponse.defaultStatus || 404, text: async () => 'Not Found' };
      }
      if (typeof content === 'object' && content.customResponse) {
        return content.customResponse();
      }
      if (typeof content === 'object' && content.status) {
        return {
          status: content.status,
          text: async () => content.text || 'Error'
        };
      }
      return {
        status: 200,
        text: async () => content
      };
    }
    return { status: 404, text: async () => 'Not Found' };
  };
  return { fetchImpl, calls };
}

test('bad input variants', async () => {
  const { fetchImpl } = makeFakeFetch({ body: { tree: [] } });
  const res1 = await createGithubTreeFs({ owner: '', repo: 'repo', sha: 'a'.repeat(40), token: TOKEN, fetchImpl });
  assert.equal(res1.ok, false);
  assert.equal(res1.error, 'bad_input');

  const res2 = await createGithubTreeFs({ owner: 'owner', repo: 'repo', sha: 'short', token: TOKEN, fetchImpl });
  assert.equal(res2.ok, false);
  assert.equal(res2.error, 'bad_input');

  const res3 = await createGithubTreeFs({ owner: 'owner', repo: 'repo', sha: 'a'.repeat(40), token: '', fetchImpl });
  assert.equal(res3.ok, false);
  assert.equal(res3.error, 'bad_input');

  const res4 = await createGithubTreeFs({ owner: 'owner', repo: 'repo', sha: 'a'.repeat(40), token: TOKEN, fetchImpl: 'not-a-func' });
  assert.equal(res4.ok, false);
  assert.equal(res4.error, 'bad_input');
});

test('success list root and nested dir with sorted children and implied parent dirs', async () => {
  const tree = [
    { path: 'src/b.js', type: 'blob', mode: '100644', size: 10 },
    { path: 'src/a.js', type: 'blob', mode: '100644', size: 10 },
    { path: 'README.md', type: 'blob', mode: '100644', size: 5 }
  ];
  const { fetchImpl } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);

  const rootList = res.fs.list('.');
  assert.deepEqual(rootList, [
    { name: 'README.md', type: 'file' },
    { name: 'src', type: 'dir' }
  ]);

  const srcList = res.fs.list('src');
  assert.deepEqual(srcList, [
    { name: 'a.js', type: 'file' },
    { name: 'b.js', type: 'file' }
  ]);
});

test('symlink and submodule typed symlink', async () => {
  const tree = [
    { path: 'link.txt', type: 'blob', mode: '120000', size: 0 },
    { path: 'submod', type: 'commit', mode: '160000', size: 0 }
  ];
  const { fetchImpl } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);

  const list = res.fs.list('.');
  assert.deepEqual(list, [
    { name: 'link.txt', type: 'symlink' },
    { name: 'submod', type: 'symlink' }
  ]);
});

test('unsafe paths skipped', async () => {
  const tree = [
    { path: '/absolute', type: 'blob', mode: '100644', size: 10 },
    { path: 'dir/../escape', type: 'blob', mode: '100644', size: 10 },
    { path: 'normal.txt', type: 'blob', mode: '100644', size: 10 }
  ];
  const { fetchImpl } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);
  const list = res.fs.list('.');
  assert.deepEqual(list, [{ name: 'normal.txt', type: 'file' }]);
});

test('truncated tree refused', async () => {
  const { fetchImpl } = makeFakeFetch({ body: { truncated: true, tree: [] } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_truncated');
});

test('oversize tree refused', async () => {
  const { fetchImpl } = makeFakeFetch({ body: { tree: [{ path: 'a.txt', type: 'blob', mode: '100644', size: 1 }] } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxEntries: 0
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_truncated');
});

test('non-200 tree', async () => {
  const { fetchImpl } = makeFakeFetch({ status: 403, body: { tree: [] } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_unavailable');
});

test('tree text over maxTreeBytes returns tree_truncated and JSON.parse is not reached', async () => {
  let jsonParseCalled = false;
  const hugeString = 'a'.repeat(2000000);
  const { fetchImpl } = makeFakeFetch({
    rawText: hugeString,
    customFetchTree: () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => {
        return hugeString;
      }
    })
  });

  const originalParse = JSON.parse;
  JSON.parse = (val, ...args) => {
    jsonParseCalled = true;
    return originalParse(val, ...args);
  };

  try {
    const res = await createGithubTreeFs({
      owner: 'owner',
      repo: 'repo',
      sha: 'a'.repeat(40),
      token: TOKEN,
      fetchImpl,
      maxTreeBytes: 1000000
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'tree_truncated');
    assert.equal(jsonParseCalled, false);
  } finally {
    JSON.parse = originalParse;
  }
});

test('content-length header over limit refused', async () => {
  const { fetchImpl } = makeFakeFetch({
    contentLength: '2000000',
    rawText: '{}'
  });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxTreeBytes: 1000000
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_truncated');
});

test('read happy path asserts exact URL, headers, and ONE tree call total across several list calls', async () => {
  const sha = '1'.repeat(40);
  const tree = [{ path: 'file.txt', type: 'blob', mode: '100644', size: 4 }];
  const { fetchImpl, calls } = makeFakeFetch({
    body: { tree },
    contents: { 'file.txt': 'hello' }
  });

  const res = await createGithubTreeFs({
    owner: 'myowner',
    repo: 'myrepo',
    sha,
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);

  res.fs.list('.');
  res.fs.list('.');

  const content = await res.fs.read('file.txt');
  assert.equal(content, 'hello');

  const treeCalls = calls.filter(c => c.url.includes('/git/trees/'));
  assert.equal(treeCalls.length, 1);

  const readCall = calls.find(c => c.url.includes('/contents/'));
  assert.ok(readCall);
  assert.equal(readCall.url, `https://api.github.com/repos/myowner/myrepo/contents/file.txt?ref=${sha}`);
  assert.equal(readCall.options.redirect, 'manual');
  assert.equal(readCall.options.headers['Authorization'], `Bearer ${TOKEN}`);
  assert.equal(readCall.options.headers['Accept'], 'application/vnd.github.raw+json');
});

test('read refuses oversize by tree size without fetching', async () => {
  const tree = [{ path: 'big.txt', type: 'blob', mode: '100644', size: 200 }];
  const { fetchImpl, calls } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxFileBytes: 100
  });

  assert.equal(res.stats().capped, false);
  await assert.rejects(async () => {
    await res.fs.read('big.txt');
  }, /refused/);

  assert.equal(res.stats().capped, true);

  const contentsCalls = calls.filter(c => c.url.includes('/contents/'));
  assert.equal(contentsCalls.length, 0);
});

test('reading a path that is not in the tree throws refused and leaves stats().capped false', async () => {
  const tree = [{ path: 'file.txt', type: 'blob', mode: '100644', size: 10 }];
  const { fetchImpl } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });

  assert.equal(res.stats().capped, false);
  await assert.rejects(async () => {
    await res.fs.read('missing.txt');
  }, /refused/);

  assert.equal(res.stats().capped, false);
  assert.equal(res.stats().refused, 1);
});

test('read refuses when body bytes exceed max', async () => {
  const tree = [{ path: 'file.txt', type: 'blob', mode: '100644', size: 10 }];
  const { fetchImpl } = makeFakeFetch({
    body: { tree },
    contents: { 'file.txt': 'a'.repeat(200) }
  });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxFileBytes: 50
  });

  await assert.rejects(async () => {
    await res.fs.read('file.txt');
  }, /refused/);
  assert.equal(res.stats().capped, true);
});

test('maxReads cap and token absent from error messages', async () => {
  const tree = [{ path: 'file.txt', type: 'blob', mode: '100644', size: 3 }];
  const { fetchImpl } = makeFakeFetch({
    body: { tree },
    contents: { 'file.txt': 'abc' }
  });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxReads: 1
  });

  const r1 = await res.fs.read('file.txt');
  assert.equal(r1, 'abc');
  assert.equal(res.stats().capped, false);

  await assert.rejects(async () => {
    await res.fs.read('file.txt');
  }, err => {
    assert.equal(err.message, 'refused');
    assert.equal(err.message.includes(TOKEN), false);
    return true;
  });
  assert.equal(res.stats().capped, true);
});

test('default maxReads is 10 and 11th read refused', async () => {
  const tree = [];
  const contents = {};
  for (let i = 1; i <= 11; i++) {
    const path = `file${i}.txt`;
    tree.push({ path, type: 'blob', mode: '100644', size: 1 });
    contents[path] = 'x';
  }
  const { fetchImpl } = makeFakeFetch({ body: { tree }, contents });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });

  for (let i = 1; i <= 10; i++) {
    const val = await res.fs.read(`file${i}.txt`);
    assert.equal(val, 'x');
  }

  await assert.rejects(async () => {
    await res.fs.read('file11.txt');
  }, /refused/);

  assert.equal(res.stats().reads, 10);
  assert.equal(res.stats().refused, 1);
  assert.equal(res.stats().capped, true);
});

test('total byte budget refused with a small maxTotalBytes', async () => {
  const tree = [
    { path: 'file1.txt', type: 'blob', mode: '100644', size: 10 },
    { path: 'file2.txt', type: 'blob', mode: '100644', size: 10 }
  ];
  const contents = {
    'file1.txt': '1234567890',
    'file2.txt': '1234567890'
  };
  const { fetchImpl } = makeFakeFetch({ body: { tree }, contents });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxTotalBytes: 15
  });

  const r1 = await res.fs.read('file1.txt');
  assert.equal(r1, '1234567890');

  await assert.rejects(async () => {
    await res.fs.read('file2.txt');
  }, /refused/);

  assert.equal(res.stats().totalBytes, 10);
  assert.equal(res.stats().refused, 1);
  assert.equal(res.stats().capped, true);
});

test('fetch that throws on tree yields tree_unavailable', async () => {
  const { fetchImpl } = makeFakeFetch({ error: true });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_unavailable');
});

test('failed fetches consume read attempt count toward maxReads', async () => {
  const tree = [{ path: 'file.txt', type: 'blob', mode: '100644', size: 5 }];
  const { fetchImpl, calls } = makeFakeFetch({
    body: { tree },
    defaultStatus: 500
  });

  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxReads: 3
  });

  for (let i = 0; i < 3; i++) {
    await assert.rejects(async () => {
      await res.fs.read('file.txt');
    }, /read_failed/);
  }

  await assert.rejects(async () => {
    await res.fs.read('file.txt');
  }, /refused/);

  const contentsCalls = calls.filter(c => c.url.includes('/contents/'));
  assert.equal(contentsCalls.length, 3);
  assert.equal(res.stats().reads, 3);
});

test('list() on a fixture with 3000 files at the root performs consistently', async () => {
  const tree = [];
  for (let i = 0; i < 3000; i++) {
    tree.push({ path: `file${i}.txt`, type: 'blob', mode: '100644', size: 1 });
  }
  const { fetchImpl } = makeFakeFetch({ body: { tree } });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxEntries: 5000
  });
  assert.equal(res.ok, true);

  const firstResult = res.fs.list('.');
  for (let i = 0; i < 10; i++) {
    const subsequent = res.fs.list('.');
    assert.deepEqual(subsequent, firstResult);
  }
  assert.equal(firstResult.length, 3000);
});

test('tree served via res.body stream parses OK', async () => {
  const jsonStr = JSON.stringify({ tree: [{ path: 'streamed.txt', type: 'blob', mode: '100644', size: 3 }] });
  const encoder = new TextEncoder();
  const encoded = encoder.encode(jsonStr);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoded);
      controller.close();
    }
  });

  const { fetchImpl } = makeFakeFetch({
    customFetchTree: () => ({
      status: 200,
      headers: { get: () => null },
      body: stream
    })
  });

  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.fs.list('.'), [{ name: 'streamed.txt', type: 'file' }]);
});

test('streamed tree larger than maxTreeBytes is cancelled early and returns tree_truncated', async () => {
  let cancelCalled = false;
  let chunksPulled = 0;
  const chunk = new TextEncoder().encode('a'.repeat(100));

  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelCalled = true;
    }
  });

  const { fetchImpl } = makeFakeFetch({
    customFetchTree: () => ({
      status: 200,
      headers: { get: () => null },
      body: stream
    })
  });

  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxTreeBytes: 150
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'tree_truncated');
  assert.equal(cancelCalled, true);
  assert.ok(chunksPulled < 5);
});

test('streamed file larger than maxFileBytes is cancelled early and read refused and capped true', async () => {
  let cancelCalled = false;
  let chunksPulled = 0;
  const chunk = new TextEncoder().encode('a'.repeat(100));

  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelCalled = true;
    }
  });

  const tree = [{ path: 'bigstream.txt', type: 'blob', mode: '100644', size: 10 }];
  const contents = {
    'bigstream.txt': {
      customResponse: () => ({
        status: 200,
        body: stream
      })
    }
  };

  const { fetchImpl } = makeFakeFetch({ body: { tree }, contents });

  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxFileBytes: 120
  });

  assert.equal(res.ok, true);

  await assert.rejects(async () => {
    await res.fs.read('bigstream.txt');
  }, /refused/);

  assert.equal(cancelCalled, true);
  assert.equal(res.stats().capped, true);
  assert.ok(chunksPulled < 5);
});

test('stats().failed counts a 500 contents read and a throwing fetch', async () => {
  const tree = [
    { path: 'err500.txt', type: 'blob', mode: '100644', size: 5 },
    { path: 'throw.txt', type: 'blob', mode: '100644', size: 5 }
  ];
  const contents = {
    'err500.txt': { status: 500, text: 'Internal Server Error' },
    'throw.txt': {
      customResponse: () => {
        throw new Error('Network error');
      }
    }
  };

  const { fetchImpl } = makeFakeFetch({ body: { tree }, contents });

  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl,
    maxReads: 5
  });

  assert.equal(res.ok, true);
  assert.equal(res.stats().failed, 0);

  await assert.rejects(async () => {
    await res.fs.read('err500.txt');
  }, /read_failed/);

  assert.equal(res.stats().failed, 1);

  await assert.rejects(async () => {
    await res.fs.read('throw.txt');
  }, /read_failed/);

  assert.equal(res.stats().failed, 2);
});

test('integration test with discoverBody, buildCatalog, renderCatalogPrompt', async () => {
  const tree = [
    { path: 'CLAUDE.md', type: 'blob', mode: '100644', size: 10 },
    { path: '.claude/skills/demo/SKILL.md', type: 'blob', mode: '100644', size: 50 }
  ];
  const contents = {
    'CLAUDE.md': 'Project instructions',
    '.claude/skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill.\---'
  };
  const { fetchImpl } = makeFakeFetch({ body: { tree }, contents });
  const res = await createGithubTreeFs({
    owner: 'owner',
    repo: 'repo',
    sha: 'a'.repeat(40),
    token: TOKEN,
    fetchImpl
  });
  assert.equal(res.ok, true);

  const body = await discoverBody(res.fs);
  const catalog = buildCatalog(body);
  const prompt = renderCatalogPrompt(catalog);

  assert.ok(catalog);
  assert.equal(prompt.includes('demo'), true);
});
