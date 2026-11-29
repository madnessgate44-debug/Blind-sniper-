import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeCoderDeps, resetJwksCache } from './coder_wiring.js';

const SAMPLE_SHA = '0123456789abcdef0123456789abcdef01234567';
const SECRET_PAT = 'ghp_super_secret_pat_value_12345';
const SECRET_GEMINI_KEY = 'AIza_super_secret_gemini_key_98765';

function makeEnv(overrides = {}) {
  return {
    GH_OWNER: 'acme',
    GH_REPO: 'widget',
    GH_READ_TOKEN: SECRET_PAT,
    CODER_WORKFLOW_SHA: SAMPLE_SHA,
    GEMINI_API_KEY: SECRET_GEMINI_KEY,
    GEMINI_MODEL: 'gemini-2.5-pro',
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('makeCoderDeps', () => {
  beforeEach(() => {
    resetJwksCache();
  });

  it('exposes exact expected keys as functions and omits env and tokens', () => {
    const deps = makeCoderDeps({ env: makeEnv(), stub: {} });
    const expectedKeys = [
      'nowMs',
      'getJwks',
      'verifyOidc',
      'coderClaim',
      'coderBind',
      'coderBindRepair',
      'coderReserveRepair',
      'coderReleaseRepair',
      'coderResult',
      'getTaskSpec',
      'readRepoFiles',
      'getTrustedMainSha',
      'getClaimSha',
      'buildPrompt',
      'callModel',
      'callModelLoop',
      'validateEdits',
      'sha256Hex',
    ];
    assert.deepEqual(Object.keys(deps).sort(), [...expectedKeys].sort());
    for (const k of expectedKeys) {
      assert.equal(typeof deps[k], 'function');
    }
    const serialized = JSON.stringify(deps);
    assert.ok(!serialized.includes(SECRET_PAT));
    assert.ok(!serialized.includes(SECRET_GEMINI_KEY));
  });

  describe('getJwks', () => {
    it('filters invalid keys, caches within 600s, expires after 600s, and falls back to stale within 3600s', async () => {
      let currentTime = 1_000_000;
      let fetchCount = 0;

      const validRsaKey = {
        kid: 'key-1',
        kty: 'RSA',
        n: 'modulus-value',
        e: 'AQAB',
        alg: 'RS256',
      };
      const badKeys = [
        { kid: 'ec-key', kty: 'EC', crv: 'P-256', x: 'a', y: 'b' },
        { kid: 123, kty: 'RSA', n: 'n', e: 'e' },
        { kid: 'missing-e', kty: 'RSA', n: 'n' },
        { kid: 'missing-n', kty: 'RSA', e: 'e' },
        null,
      ];

      let nextBehavior = 'ok';
      const fakeFetch = async () => {
        fetchCount += 1;
        if (nextBehavior === 'ok') {
          return jsonResponse({ keys: [validRsaKey, ...badKeys] }, 200);
        }
        if (nextBehavior === 'non_200') {
          return jsonResponse({ keys: [validRsaKey] }, 503);
        }
        if (nextBehavior === 'non_json') {
          return {
            status: 200,
            ok: true,
            json: async () => {
              throw new SyntaxError('Unexpected token');
            },
            text: async () => 'not-json',
          };
        }
        throw new Error('network down');
      };

      const deps = makeCoderDeps({
        env: makeEnv(),
        stub: {},
        fetchImpl: fakeFetch,
        nowMs: () => currentTime,
      });

      const first = await deps.getJwks();
      assert.equal(fetchCount, 1);
      assert.deepEqual(first.keys, [validRsaKey]);

      // Cached within 600s -> no extra fetch
      currentTime += 300_000;
      const second = await deps.getJwks();
      assert.equal(fetchCount, 1);
      assert.deepEqual(second.keys, [validRsaKey]);

      // Expired after 600s -> attempts refresh; if fetch fails within 3600s, uses stale copy
      currentTime += 301_000;
      nextBehavior = 'fail';
      const stale = await deps.getJwks();
      assert.equal(fetchCount, 2);
      assert.deepEqual(stale.keys, [validRsaKey]);

      // Past 3600s from original fetch (1_000_000 + 3_600_001) -> fails closed with { keys: [] }
      currentTime = 4_600_001;
      const expiredStale = await deps.getJwks();
      assert.equal(fetchCount, 3);
      assert.deepEqual(expiredStale, { keys: [] });
    });

    it('returns { keys: [] } on failure with no cache and rejects non-200 or non-JSON', async () => {
      let mode = 'non_200';
      const deps = makeCoderDeps({
        env: makeEnv(),
        stub: {},
        fetchImpl: async () => {
          if (mode === 'non_200') {
            return jsonResponse({ keys: [{ kid: 'k1', kty: 'RSA', n: 'n1', e: 'AQAB' }] }, 404);
          }
          if (mode === 'non_json') {
            return {
              status: 200,
              ok: true,
              json: async () => {
                throw new Error('bad json');
              },
            };
          }
          throw new Error('boom');
        },
      });

      assert.deepEqual(await deps.getJwks(), { keys: [] });
      mode = 'non_json';
      assert.deepEqual(await deps.getJwks(), { keys: [] });
      mode = 'throw';
      assert.deepEqual(await deps.getJwks(), { keys: [] });
    });
  });

  describe('verifyOidc', () => {
    it('returns { ok: false } for a malformed token', async () => {
      const deps = makeCoderDeps({ env: makeEnv(), stub: {} });
      const res = await deps.verifyOidc('not-a-jwt', { audience: 'aud' });
      assert.equal(res.ok, false);
    });
  });

  describe('stub delegation', () => {
    it('delegates coderClaim, coderBind, coderResult, and getTaskSpec and catches exceptions as internal_error', async () => {
      const calls = [];
      const stub = {
        coderClaim: async (input) => {
          calls.push(['coderClaim', input]);
          return { ok: true, claimed: true };
        },
        coderBind: async (input) => {
          calls.push(['coderBind', input]);
          throw new Error('DO exploded');
        },
        coderResult: async (input) => {
          calls.push(['coderResult', input]);
          return { ok: true, stored: true };
        },
        getTaskSpec: async (input) => {
          calls.push(['getTaskSpec', input]);
          throw new Error('spec error');
        },
      };

      const deps = makeCoderDeps({ env: makeEnv(), stub });

      assert.deepEqual(await deps.coderClaim({ taskId: 't1' }), { ok: true, claimed: true });
      assert.deepEqual(await deps.coderBind({ taskId: 't1' }), { ok: false, error: 'internal_error' });
      assert.deepEqual(await deps.coderResult({ taskId: 't1' }), { ok: true, stored: true });
      assert.deepEqual(await deps.getTaskSpec({ taskId: 't1' }), { ok: false, error: 'internal_error' });

      assert.deepEqual(calls, [
        ['coderClaim', { taskId: 't1' }],
        ['coderBind', { taskId: 't1' }],
        ['coderResult', { taskId: 't1' }],
        ['getTaskSpec', { taskId: 't1' }],
      ]);
    });
  });

  describe('readRepoFiles', () => {
    it('validates invalid paths and path counts with bad_path', async () => {
      const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: async () => jsonResponse('x') });

      const badInputs = [
        [],
        Array.from({ length: 13 }, (_, i) => `tests/test_${i}.js`),
        'tests/a.js',
        ['/tests/a.js'],
        ['tests/../scripts/a.js'],
        ['.github/workflows/ci.yml'],
        ['tests\\a.js'],
        ['tests//a.js'],
        ['tests/bad\nname.js'],
      ];

      for (const bad of badInputs) {
        const res = await deps.readRepoFiles(bad);
        assert.deepEqual(res, { ok: false, error: 'bad_path' });
      }
    });

    it('returns misconfigured for invalid sha or missing token without leaking PAT', async () => {
      const badShaDeps = makeCoderDeps({
        env: makeEnv({ CODER_WORKFLOW_SHA: 'not-a-40-char-sha' }),
        stub: {},
        fetchImpl: async () => jsonResponse('ok'),
      });
      const res1 = await badShaDeps.readRepoFiles(['tests/sample.test.js']);
      assert.deepEqual(res1, { ok: false, error: 'misconfigured' });
      assert.ok(!JSON.stringify(res1).includes(SECRET_PAT));

      const missingTokenDeps = makeCoderDeps({
        env: makeEnv({ GH_READ_TOKEN: '' }),
        stub: {},
        fetchImpl: async () => jsonResponse('ok'),
      });
      const res2 = await missingTokenDeps.readRepoFiles(['tests/sample.test.js']);
      assert.deepEqual(res2, { ok: false, error: 'misconfigured' });
    });

    it('builds exact URL and headers, omits 404 files, and returns existing files', async () => {
      const seenRequests = [];
      const fakeFetch = async (url, init) => {
        seenRequests.push({ url, headers: init.headers });
        if (url.endsWith('/contents/tests/existing.js?ref=' + SAMPLE_SHA)) {
          return jsonResponse('export const x = 1;', 200);
        }
        if (url.endsWith('/contents/scripts/missing.sh?ref=' + SAMPLE_SHA)) {
          return jsonResponse('Not Found', 404);
        }
        return jsonResponse('unexpected', 500);
      };

      const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
      const res = await deps.readRepoFiles(['tests/existing.js', 'scripts/missing.sh'], SAMPLE_SHA);

      assert.deepEqual(res, {
        ok: true,
        files: {
          'tests/existing.js': 'export const x = 1;',
        },
        catalogText: '',
        catalogOutcome: 'disabled',
      });
      assert.equal(seenRequests.length, 2);
      assert.equal(
        seenRequests[0].url,
        `https://api.github.com/repos/acme/widget/contents/tests/existing.js?ref=${SAMPLE_SHA}`
      );
      assert.equal(seenRequests[0].headers.Authorization, `Bearer ${SECRET_PAT}`);
      assert.equal(seenRequests[0].headers.Accept, 'application/vnd.github.raw+json');
      assert.equal(seenRequests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
      assert.equal(seenRequests[0].headers['User-Agent'], 'blind-sniper-coder');
    });

    it('returns repo_read_failed on 500 and file_too_large when exceeding 65536 bytes', async () => {
      const errDeps = makeCoderDeps({
        env: makeEnv(),
        stub: {},
        fetchImpl: async () => jsonResponse('server error', 500),
      });
      const errRes = await errDeps.readRepoFiles(['docs/readme.md'], SAMPLE_SHA);
      assert.deepEqual(errRes, { ok: false, error: 'repo_read_failed' });
      assert.ok(!JSON.stringify(errRes).includes(SECRET_PAT));

      const bigContent = 'a'.repeat(65_537);
      const bigDeps = makeCoderDeps({
        env: makeEnv(),
        stub: {},
        fetchImpl: async () => jsonResponse(bigContent, 200),
      });
      const bigRes = await bigDeps.readRepoFiles(['docs/huge.md'], SAMPLE_SHA);
      assert.deepEqual(bigRes, { ok: false, error: 'file_too_large' });
      assert.ok(!JSON.stringify(bigRes).includes(SECRET_PAT));
    });
  });

  describe('buildPrompt and callModel', () => {
    it('builds prompt with valid input and calls model with Gemini response without leaking key', async () => {
      let fetchCalls = 0;
      const fakeFetch = async (_url, init) => {
        fetchCalls += 1;
        assert.ok(JSON.stringify(init).includes(SECRET_GEMINI_KEY));
        return jsonResponse({
          candidates: [{ content: { parts: [{ text: '[]' }] } }],
        }, 200);
      };

      const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
      const promptRes = deps.buildPrompt({ title: 't', spec: 's', files: {} });
      assert.equal(promptRes.ok, true);

      const modelRes = await deps.callModel(promptRes.prompt ?? promptRes);
      assert.equal(fetchCalls, 1);
      assert.ok(!JSON.stringify(modelRes).includes(SECRET_GEMINI_KEY));
    });

    it('returns ok:false on HTTP 500 from fetch without leaking key', async () => {
      let fetchCalls = 0;
      const fakeFetch = async (_url, init) => {
        fetchCalls += 1;
        assert.ok(JSON.stringify(init).includes(SECRET_GEMINI_KEY));
        return jsonResponse({ error: { message: 'Internal error' } }, 500);
      };

      const deps = makeCoderDeps({ env: makeEnv(), stub: {}, fetchImpl: fakeFetch });
      const modelRes = await deps.callModel('prompt');
      assert.equal(fetchCalls, 1);
      assert.equal(modelRes.ok, false);
      assert.ok(!JSON.stringify(modelRes).includes(SECRET_GEMINI_KEY));
    });
  });

  describe('sha256Hex and validateEdits', () => {
    it('computes known SHA-256 hex vector for "abc"', async () => {
      const deps = makeCoderDeps({ env: makeEnv(), stub: {} });
      const digest = await deps.sha256Hex('abc');
      assert.equal(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('rejects .github/ edits and accepts tests/ new-file edits', () => {
      const deps = makeCoderDeps({ env: makeEnv(), stub: {} });

      const rejected = deps.validateEdits(
        [{ path: '.github/workflows/x.yml', oldText: '', newText: 'bad' }],
        {}
      );
      assert.equal(rejected.ok, false);

      const accepted = deps.validateEdits(
        [{ path: 'tests/new.test.js', oldText: '', newText: 'ok' }],
        {}
      );
      assert.equal(accepted.ok, true);
    });
  });
});
