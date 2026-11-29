import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCoderRequest } from './coder_routes.js';

const env = {
  WORKER_URL: 'https://coder.example.test',
  GH_REPO: 'acme/widgets',
  GH_OWNER: 'octocat',
  CODER_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567',
  CODER_MAX_PER_DAY: '15',
  GEMINI_MODEL: 'gemini-2.5-flash'
};
const deps = {};

function makeReq(pathname, jsonBody) {
  const S = JSON.stringify(jsonBody);
  return {
    method: 'POST',
    url: `https://coder.example.test${pathname}`,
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
}

test('POST /coder/result with moderate payload does not return 413', async () => {
  const req = makeReq('/coder/result', { task_id: 'task_abc', result: { log_tail: 'x'.repeat(3500) } });
  let res;
  try {
    res = await handleCoderRequest(req, env, deps);
  } catch (e) {
    res = { status: 500, body: e.message };
  }
  assert.notEqual(res.status, 413);
});

test('POST /coder/result with large payload returns 413', async () => {
  const req = makeReq('/coder/result', { task_id: 'task_abc', result: { log_tail: 'x'.repeat(20000) } });
  let res;
  try {
    res = await handleCoderRequest(req, env, deps);
  } catch (e) {
    res = { status: 500, body: e.message };
  }
  assert.equal(res.status, 413);
});

test('POST /coder/claim with large payload returns 413', async () => {
  const req = makeReq('/coder/claim', { task_id: 'task_abc', pad: 'x'.repeat(2100) });
  let res;
  try {
    res = await handleCoderRequest(req, env, deps);
  } catch (e) {
    res = { status: 500, body: e.message };
  }
  assert.equal(res.status, 413);
});
