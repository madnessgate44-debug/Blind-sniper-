import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCoderRequest } from '../../worker/coder_routes.js';

const env = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'acme/widgets',
  GH_OWNER: 'octocat',
  CODER_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567',
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash'
};
const deps = {};

function bodyOfExactBytes(path, targetBytes) {
  let obj;
  if (path === '/coder/result') {
    const baseObj = { task_id: 'task_abc', result: { pad: '' } };
    const baseLen = Buffer.byteLength(JSON.stringify(baseObj));
    const needed = targetBytes - baseLen;
    const padStr = 'x'.repeat(Math.max(0, needed));
    obj = { task_id: 'task_abc', result: { pad: padStr } };
  } else {
    const baseObj = { task_id: 'task_abc', pad: '' };
    const baseLen = Buffer.byteLength(JSON.stringify(baseObj));
    const needed = targetBytes - baseLen;
    const padStr = 'x'.repeat(Math.max(0, needed));
    obj = { task_id: 'task_abc', pad: padStr };
  }

  const S = JSON.stringify(obj);
  assert.equal(Buffer.byteLength(S), targetBytes, `Body byte length mismatch for path ${path}`);
  return S;
}

async function statusOf(path, S) {
  const req = {
    method: 'POST',
    url: 'https://coder.example.test' + path,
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

  try {
    const res = await handleCoderRequest(req, env, deps);
    return res.status;
  } catch (err) {
    return 500;
  }
}

test('/coder/result length tests', async () => {
  const s16384 = bodyOfExactBytes('/coder/result', 16384);
  const status16384 = await statusOf('/coder/result', s16384);
  assert.notEqual(status16384, 413);

  const s16385 = bodyOfExactBytes('/coder/result', 16385);
  const status16385 = await statusOf('/coder/result', s16385);
  assert.equal(status16385, 413);

  const s3600 = bodyOfExactBytes('/coder/result', 3600);
  const status3600 = await statusOf('/coder/result', s3600);
  assert.notEqual(status3600, 413);
});

test('/coder/claim length tests', async () => {
  const s2000 = bodyOfExactBytes('/coder/claim', 2000);
  const status2000 = await statusOf('/coder/claim', s2000);
  assert.notEqual(status2000, 413);

  const s2001 = bodyOfExactBytes('/coder/claim', 2001);
  const status2001 = await statusOf('/coder/claim', s2001);
  assert.equal(status2001, 413);
});
