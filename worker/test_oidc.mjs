import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyGithubOidc } from './oidc.js';

// Helper to base64url encode/decode
function toBase64Url(uint8) {
  return btoa(String.fromCharCode(...uint8))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function fromBase64Url(base64url) {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '==='.slice((base64.length + 3) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

// --- Test Setup: Generate Key Pair and Signing Helper ---
let privateKey, publicKeyJwk, jwks;

// Global setup for all tests
test.before(async () => {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: 'SHA-256',
    },
    true, // extractable
    ['sign', 'verify']
  );
  privateKey = keyPair.privateKey;
  publicKeyJwk = await globalThis.crypto.subtle.exportKey('jwk', keyPair.publicKey);
  publicKeyJwk.kid = 'k1';
  jwks = { keys: [publicKeyJwk] };

  console.log('Generated JWKS:', JSON.stringify(jwks, null, 2));
});

// Signing helper
async function signJwt(header, payload, privateKey) {
  const encodedHeader = toBase64Url(new TextEncoder().encode(JSON.stringify(header)));
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const dataToSign = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await globalThis.crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    privateKey,
    dataToSign
  );
  const encodedSignature = toBase64Url(new Uint8Array(signature));
  return `${encodedHeader}.${encodedPayload}.${encodedSignature}`;
}

// --- Common Options for Verification ---
const commonOptions = {
  audience: 'api://my-app-id',
  repository: 'madnessgate44-debug/Blind-sniper',
  ref: 'refs/heads/main',
  workflowRefPrefix: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@',
  actor: 'madnessgate44-debug',
  jwks: {}, // Will be set in individual tests or setup
  nowSec: Math.floor(Date.now() / 1000),
};

test('valid token returns ok and claims', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300, // +5 min
    nbf: now - 5, // -5 sec
    iat: now - 5, // -5 sec
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };

  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(result.ok, `Expected OK, got error: ${result.error}`);
  assert.deepStrictEqual(result.claims, payload);
});

test('audience as array of one string is ok', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };

  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now, audience: ['api://my-app-id'] });

  assert.ok(result.ok, `Expected OK, got error: ${result.error}`);
  assert.deepStrictEqual(result.claims, payload);
});

test('two-element aud array rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id', 'another-aud'], // Two elements
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };

  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_aud');
});

test('rejects malformed token (wrong number of segments)', async () => {
  const result = await verifyGithubOidc('abc.def', commonOptions);
  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'malformed');
});

test('rejects malformed token (invalid base64url)', async () => {
  const result = await verifyGithubOidc('a!.b$.c*', commonOptions);
  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'malformed');
});

test('rejects malformed token (invalid JSON)', async () => {
  const header = toBase64Url(new TextEncoder().encode('{invalid JSON'));
  const payload = toBase64Url(new TextEncoder().encode('{}'));
  const signature = toBase64Url(new Uint8Array(new ArrayBuffer(64)));
  const token = `${header}.${payload}.${signature}`;
  const result = await verifyGithubOidc(token, commonOptions);
  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'malformed');
});

test('rejects bad_alg (alg: none)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'none', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  // Signature doesn't matter much for alg check, but we'll generate one.
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_alg');
});

test('rejects bad_alg (alg: HS256)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_alg');
});

test('rejects unknown_kid', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k2' }; // Unknown KID
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'unknown_kid');
});

test('rejects bad_signature (tampered payload)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };

  const originalToken = await signJwt(header, payload, privateKey);
  const parts = originalToken.split('.');
  const tamperedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify({ ...payload, repository: 'tampered' })));
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

  const result = await verifyGithubOidc(tamperedToken, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_signature');
});

test('rejects bad_signature (signed by different key but same kid)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };

  // Generate a completely different key pair for signing
  const differentKeyPair = await globalThis.crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );

  const token = await signJwt(header, payload, differentKeyPair.privateKey);

  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now }); // jwks still contains original public key

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_signature');
});

test('rejects bad_iss', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://wrong-issuer.com', // Wrong issuer
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_iss');
});

test('rejects bad_aud (wrong audience string)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://wrong-app-id'], // Wrong audience
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_aud');
});

test('rejects expired token', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now - 100, // Expired 100 seconds ago
    nbf: now - 200,
    iat: now - 200,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'expired');
});

test('rejects nbf in future (beyond skew)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now + 70, // NBF 70 seconds in future (skew is 60s)
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'not_yet_valid');
});

test('rejects iat in future (beyond skew)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now + 70, // IAT 70 seconds in future (skew is 60s)
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'not_yet_valid');
});

test('rejects lifetime too long (> 3600s)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 3601, // Expiring > 3600s from iat
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'lifetime_too_long');
});

test('rejects bad_repository', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'wrong/repo', // Wrong repository
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_repository');
});

test('rejects bad_ref', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/wrong', // Wrong ref
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_ref');
});

test('rejects bad_actor', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'wrong-actor', // Wrong actor
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_actor');
});

test('rejects bad_workflow (prefix mismatch)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'wrong-prefix/workflow.yml@v1', // Wrong prefix
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_workflow');
});

test('rejects missing_run_id (empty string)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '', // Empty run_id
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'missing_run_id');
});

test('rejects missing_run_id (undefined)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    // run_id: undefined,
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'missing_run_id');
});

test('rejects bad_event', async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'k1' };
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: ['api://my-app-id'],
    exp: now + 300,
    nbf: now - 5,
    iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@v1',
    run_id: '1234567890',
    event_name: 'push', // Wrong event
  };
  const token = await signJwt(header, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });

  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'bad_event');
});

test('fuzz: garbage strings never throw and always return {ok:false}', async () => {
  const now = Math.floor(Date.now() / 1000);
  const fuzzOptions = { ...commonOptions, jwks, nowSec: now };

  for (let i = 0; i < 50; i++) {
    const randomString = Math.random().toString(36).substring(2, 15) + '.' + Math.random().toString(36).substring(2, 15) + '.' + Math.random().toString(36).substring(2, 15);
    let result;
    try {
      result = await verifyGithubOidc(randomString, fuzzOptions);
    } catch (e) {
      assert.fail(`Fuzz string '${randomString}' threw an error: ${e.message}`);
    }
    assert.ok(!result.ok, `Fuzz string '${randomString}' unexpectedly returned ok:true`);
  }
});

test('fuzz: empty string returns malformed', async () => {
  const result = await verifyGithubOidc('', commonOptions);
  assert.ok(!result.ok);
  assert.strictEqual(result.error, 'malformed');
});

test('audience as plain string (real GitHub shape) is ok', async () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'api://my-app-id',
    exp: now + 300, nbf: now - 5, iat: now - 5,
    repository: 'madnessgate44-debug/Blind-sniper',
    ref: 'refs/heads/main',
    actor: 'madnessgate44-debug',
    job_workflow_ref: 'madnessgate44-debug/Blind-sniper/.github/workflows/blind-sniper-coder.yml@refs/heads/main',
    run_id: '1234567890',
    event_name: 'workflow_dispatch',
  };
  const token = await signJwt({ alg: 'RS256', kid: 'k1' }, payload, privateKey);
  const result = await verifyGithubOidc(token, { ...commonOptions, jwks, nowSec: now });
  assert.ok(result.ok, `Expected OK, got error: ${result.error}`);
});
