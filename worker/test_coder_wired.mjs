import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { handleCoderRequest } from './coder_routes.js';
import { verifyGithubOidc } from './oidc.js';
import { SqlTaskStore } from './store_core.js';
import { CoderState } from './coder_core.js';
import { validateAndApplyEdits } from './edits.js';
import { buildPrompt, callModel } from './coder_model.js';

const { subtle } = webcrypto;

const WORKFLOW_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const GEMINI_API_KEY = 'GEMINI_TEST_KEY_NOT_FOR_LEAK_98765';
const NOW_MS = 1764321600000; // 2025-11-28T09:20:00.000Z
const NOW_SEC = Math.floor(NOW_MS / 1000);

const baseEnv = {
  WORKER_URL: 'https://worker.example.test',
  GH_REPO: 'acme/repo',
  GH_OWNER: 'octocat',
  CODER_WORKFLOW_SHA: WORKFLOW_SHA,
  CODER_MAX_PER_DAY: '10',
  GEMINI_MODEL: 'gemini-2.5-flash',
};

function base64UrlEncode(input) {
  const bytes =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createSigningKey(kid = 'test-kid-1') {
  const pair = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const publicJwk = await subtle.exportKey('jwk', pair.publicKey);
  const jwks = {
    keys: [
      {
        ...publicJwk,
        kty: 'RSA',
        kid,
        alg: 'RS256',
        use: 'sig',
      },
    ],
  };

  async function signJwt(payload, headerOverrides = {}) {
    const header = { alg: 'RS256', typ: 'JWT', kid, ...headerOverrides };
    const encodedHeader = base64UrlEncode(JSON.stringify(header));
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = await subtle.sign(
      'RSASSA-PKCS1-v1_5',
      pair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  return { privateKey: pair.privateKey, publicKey: pair.publicKey, jwks, signJwt };
}

function makeClaimsPayload(overrides = {}) {
  return {
    iss: 'https://token.actions.githubusercontent.com',
    aud: baseEnv.WORKER_URL,
    exp: NOW_SEC + 600,
    nbf: NOW_SEC - 10,
    iat: NOW_SEC - 10,
    repository: baseEnv.GH_REPO,
    ref: 'refs/heads/main',
    actor: baseEnv.GH_OWNER,
    job_workflow_ref: `${baseEnv.GH_REPO}/.github/workflows/blind-sniper-coder.yml@refs/heads/main`,
    run_id: '777',
    event_name: 'workflow_dispatch',
    job_workflow_sha: WORKFLOW_SHA,
    ...overrides,
  };
}

function makeGeminiFakeFetch(innerObjOrText, status = 200, rawOverride = null) {
  return async () => {
    const bodyText =
      rawOverride !== null
        ? rawOverride
        : JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text:
                        typeof innerObjOrText === 'string'
                          ? innerObjOrText
                          : JSON.stringify(innerObjOrText),
                    },
                  ],
                },
              },
            ],
          });
    return {
      status,
      async text() {
        return bodyText;
      },
    };
  };
}

async function setupWiredEnv(options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      idem_key TEXT UNIQUE NOT NULL,
      token_hash TEXT,
      status TEXT NOT NULL,
      workflow TEXT NOT NULL,
      json TEXT NOT NULL
    )
  `);

  const sql = {
    exec(q, ...a) {
      const st = db.prepare(q);
      if (!/^\s*(SELECT|PRAGMA)/i.test(q)) {
        st.run(...a);
        return { toArray: () => [] };
      }
      const rows = st.all(...a);
      return { toArray: () => rows };
    },
  };

  const txn = (fn) => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const signer = options.signer || (await createSigningKey('kid-main'));
  const store = new SqlTaskStore(sql, txn);
  const state = new CoderState(sql, txn);

  const initialFiles = options.files || {
    'tests/a.py': 'def greet():\n    return "hi"\n',
  };

  const fakeFetch =
    options.fakeFetch ||
    makeGeminiFakeFetch({
      edits: [{ path: 'tests/a.py', oldText: 'return "hi"', newText: 'return "hello"' }],
    });

  const deps = {
    nowMs: () => options.nowMs ?? NOW_MS,
    getJwks: async () => signer.jwks,
    verifyOidc: (token, opts) => verifyGithubOidc(token, opts),
    coderClaim: (input) => state.claim(input),
    coderResult: (input) => state.recordResult(input),
    getTaskSpec: async (taskId) => ({
      ok: true,
      title: `Task ${taskId}`,
      spec: 'Update greet return value to hello',
      paths: options.specPaths || ['tests/a.py'],
    }),
    readRepoFiles: async () => ({
      ok: true,
      files: { ...initialFiles },
    }),
    buildPrompt: (pInput) => buildPrompt(pInput),
    callModel: async (prompt) =>
      callModel({
        apiKey: GEMINI_API_KEY,
        model: baseEnv.GEMINI_MODEL,
        prompt,
        fetchImpl: fakeFetch,
      }),
    validateEdits: (edits, files) =>
      validateAndApplyEdits(edits, files, { allowedPrefixes: ['tests/', 'scripts/', 'docs/'] }),
  };

  function makeHttpRequest(method, path, token, bodyObj) {
    const bodyStr = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token !== null && token !== undefined) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return new Request(`https://worker.example.test${path}`, {
      method,
      headers,
      body: bodyStr,
    });
  }

  async function assertNoSecrets(res, jwt) {
    const text = await res.clone().text();
    if (jwt) {
      assert.equal(text.includes(jwt), false, 'Response body must not contain bearer token');
    }
    assert.equal(text.includes(GEMINI_API_KEY), false, 'Response body must not contain GEMINI key');
    assert.equal(text.includes('GEMINI'), false, 'Response body must not contain GEMINI marker');
    return text;
  }

  return { db, sql, txn, signer, store, state, deps, makeHttpRequest, assertNoSecrets };
}

test('happy path: claim -> 200 with validated edits then result -> 200 and DB row state is result_recorded', async () => {
  const { db, signer, store, state, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_happy',
    idem_key: 'idem_happy',
    kind: 'coder_change',
    title: 'Happy task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_happy');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const claimRes = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_happy' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(claimRes, jwt);
  assert.equal(claimRes.status, 200);
  const claimJson = await claimRes.json();
  assert.equal(claimJson.ok, true);
  assert.equal(claimJson.task_id, 'task_happy');
  assert.deepEqual(claimJson.edits, [
    { path: 'tests/a.py', oldText: 'return "hi"', newText: 'return "hello"' },
  ]);
  assert.equal(Array.isArray(claimJson.summary), true);
  assert.equal(claimJson.summary.length, 1);

  const resultPayload = {
    branch: 'bs/task_happy',
    diff_stat: '1 file changed, 1 insertion(+), 1 deletion(-)',
    tests_exit_code: 0,
    log_sha256: 'c'.repeat(64),
  };

  const resultRes = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/result', jwt, {
      task_id: 'task_happy',
      result: resultPayload,
    }),
    baseEnv,
    deps
  );
  await assertNoSecrets(resultRes, jwt);
  assert.equal(resultRes.status, 200);
  assert.deepEqual(await resultRes.json(), { ok: true });

  const claimRow = state.getClaim('task_happy');
  assert.equal(claimRow.state, 'result_recorded');
  assert.deepEqual(claimRow.result, resultPayload);
});

test('second claim on same task returns 409', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_dup',
    idem_key: 'idem_dup',
    kind: 'coder_change',
    title: 'Dup task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_dup');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const first = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_dup' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(first, jwt);
  assert.equal(first.status, 200);

  const second = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_dup' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(second, jwt);
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { ok: false, error: 'already_claimed' });
});

test('token signed by a different key returns 401', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_bad_sig',
    idem_key: 'idem_bad_sig',
    kind: 'coder_change',
    title: 'Bad sig task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_bad_sig');

  const otherSigner = await createSigningKey(signer.jwks.keys[0].kid);
  const badJwt = await otherSigner.signJwt(makeClaimsPayload({ run_id: '777' }));

  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', badJwt, { task_id: 'task_bad_sig' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, badJwt);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.startsWith('oidc_'), true);
});

test('wrong job_workflow_sha claim returns 403 bad_workflow_sha', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_bad_sha',
    idem_key: 'idem_bad_sha',
    kind: 'coder_change',
    title: 'Bad sha task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_bad_sha');

  const jwt = await signer.signJwt(
    makeClaimsPayload({ run_id: '777', job_workflow_sha: OTHER_SHA })
  );
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_bad_sha' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { ok: false, error: 'bad_workflow_sha' });
});

test('run_id in token not equal to task recorded run_id returns 403 run_not_associated', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_run_mismatch',
    idem_key: 'idem_run_mismatch',
    kind: 'coder_change',
    title: 'Run mismatch task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_run_mismatch');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '888' }));
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_run_mismatch' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { ok: false, error: 'run_not_associated' });
});

test('task not dispatched (awaiting_approval) returns 403 not_dispatched', async () => {
  const { signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_awaiting',
    idem_key: 'idem_awaiting',
    kind: 'coder_change',
    title: 'Awaiting task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_awaiting' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { ok: false, error: 'not_dispatched' });
});

test('expired token returns 401', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_exp',
    idem_key: 'idem_exp',
    kind: 'coder_change',
    title: 'Expired task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_exp');

  const jwt = await signer.signJwt(
    makeClaimsPayload({ run_id: '777', exp: NOW_SEC - 10, iat: NOW_SEC - 300, nbf: NOW_SEC - 300 })
  );
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_exp' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.startsWith('oidc_'), true);
});

test('wrong actor in token returns 401', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();

  await store.createTask({
    id: 'task_actor',
    idem_key: 'idem_actor',
    kind: 'coder_change',
    title: 'Actor task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_actor');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777', actor: 'mallory' }));
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_actor' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.startsWith('oidc_'), true);
});

test('model edit to .github/workflows/x.yml or outside allowlist returns 422 and claim remains single-use consumed', async () => {
  const badWorkflowFetch = makeGeminiFakeFetch({
    edits: [{ path: '.github/workflows/x.yml', oldText: 'old', newText: 'new' }],
  });
  const { db, signer, store, state, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv({
    fakeFetch: badWorkflowFetch,
    files: { '.github/workflows/x.yml': 'old', 'src/outside.js': 'old' },
  });

  await store.createTask({
    id: 'task_bad_edit',
    idem_key: 'idem_bad_edit',
    kind: 'coder_change',
    title: 'Bad edit task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_bad_edit');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const res1 = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_bad_edit' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res1, jwt);
  assert.equal(res1.status, 422);

  // Claim was consumed on first attempt
  assert.notEqual(state.getClaim('task_bad_edit'), null);
  const res2 = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_bad_edit' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res2, jwt);
  assert.equal(res2.status, 409);

  // Also test path outside allowlist on a fresh setup
  const outsideSetup = await setupWiredEnv({
    fakeFetch: makeGeminiFakeFetch({
      edits: [{ path: 'src/outside.js', oldText: 'old', newText: 'new' }],
    }),
    files: { 'src/outside.js': 'old' },
  });
  await outsideSetup.store.createTask({
    id: 'task_outside',
    idem_key: 'idem_outside',
    kind: 'coder_change',
    title: 'Outside task',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  outsideSetup.db
    .prepare(
      "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
    )
    .run('778', 'task_outside');

  const jwtOutside = await outsideSetup.signer.signJwt(makeClaimsPayload({ run_id: '778' }));
  const resOutside = await handleCoderRequest(
    outsideSetup.makeHttpRequest('POST', '/coder/claim', jwtOutside, { task_id: 'task_outside' }),
    baseEnv,
    outsideSetup.deps
  );
  await outsideSetup.assertNoSecrets(resOutside, jwtOutside);
  assert.equal(resOutside.status, 422);
});

test('quota: CODER_MAX_PER_DAY=1 allows first task and returns 429 on second task', async () => {
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv();
  const singleQuotaEnv = { ...baseEnv, CODER_MAX_PER_DAY: '1' };

  await store.createTask({
    id: 'task_q1',
    idem_key: 'idem_q1',
    kind: 'coder_change',
    title: 'Quota 1',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_q1');

  await store.createTask({
    id: 'task_q2',
    idem_key: 'idem_q2',
    kind: 'coder_change',
    title: 'Quota 2',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:01:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('778', 'task_q2');

  const jwt1 = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const r1 = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt1, { task_id: 'task_q1' }),
    singleQuotaEnv,
    deps
  );
  await assertNoSecrets(r1, jwt1);
  assert.equal(r1.status, 200);

  const jwt2 = await signer.signJwt(makeClaimsPayload({ run_id: '778' }));
  const r2 = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt2, { task_id: 'task_q2' }),
    singleQuotaEnv,
    deps
  );
  await assertNoSecrets(r2, jwt2);
  assert.equal(r2.status, 429);
  assert.deepEqual(await r2.json(), { ok: false, error: 'quota_exceeded' });
});

test('model 429 returns 429 model_quota', async () => {
  const quotaFetch = makeGeminiFakeFetch(
    null,
    429,
    'Quota exceeded, please retry in 17h56m21.35s.'
  );
  const { db, signer, store, deps, makeHttpRequest, assertNoSecrets } = await setupWiredEnv({
    fakeFetch: quotaFetch,
  });

  await store.createTask({
    id: 'task_m429',
    idem_key: 'idem_m429',
    kind: 'coder_change',
    title: 'Model 429',
    workflow: 'blind-sniper-coder.yml',
    now: '2025-11-28T09:00:00.000Z',
  });
  db.prepare(
    "UPDATE tasks SET status='dispatched', json=json_set(json,'$.status','dispatched','$.run_id',?) WHERE id=?"
  ).run('777', 'task_m429');

  const jwt = await signer.signJwt(makeClaimsPayload({ run_id: '777' }));
  const res = await handleCoderRequest(
    makeHttpRequest('POST', '/coder/claim', jwt, { task_id: 'task_m429' }),
    baseEnv,
    deps
  );
  await assertNoSecrets(res, jwt);
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'model_quota');
  assert.equal(body.retryAfterSec, 64581);
});
