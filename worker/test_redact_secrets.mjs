import test from 'node:test';
import assert from 'node:assert';
import { redactSecrets } from './redact_secrets.js';

test('redactSecrets comprehensive tests', async (t) => {
  await t.test('non-string input returns empty string', () => {
    assert.strictEqual(redactSecrets(null), '');
    assert.strictEqual(redactSecrets(123), '');
    assert.strictEqual(redactSecrets(undefined), '');
  });

  await t.test('benign log text unchanged', () => {
    const text = 'ok 1 - adds\n# pass 3';
    assert.strictEqual(redactSecrets(text), text);
  });

  await t.test('existing [REDACTED] unchanged', () => {
    const text = 'MY_SECRET_KEY=[REDACTED]';
    assert.strictEqual(redactSecrets(text), text);
  });

  await t.test('GitHub token', () => {
    const token = 'ghp_' + 'A'.repeat(36);
    assert.strictEqual(redactSecrets(`Token: ${token}`), 'Token: [REDACTED]');
  });

  await t.test('AWS AKIA key', () => {
    const key = 'AKIA' + '1234567890ABCDEF';
    assert.strictEqual(redactSecrets(`Key: ${key}`), 'Key: [REDACTED]');
  });

  await t.test('Google AIza key', () => {
    const key = 'AIza' + 'a'.repeat(32);
    assert.strictEqual(redactSecrets(`Key: ${key}`), 'Key: [REDACTED]');
  });

  await t.test('sk- key', () => {
    const key = 'sk-' + 'a'.repeat(24);
    assert.strictEqual(redactSecrets(`Key: ${key}`), 'Key: [REDACTED]');
  });

  await t.test('Slack xoxb token', () => {
    const token = 'xoxb-' + '1234567890';
    assert.strictEqual(redactSecrets(`Token: ${token}`), 'Token: [REDACTED]');
  });

  await t.test('JWT', () => {
    const jwt = 'eyJ' + 'a'.repeat(10) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10);
    assert.strictEqual(redactSecrets(`JWT: ${jwt}`), 'JWT: [REDACTED]');
  });

  await t.test('PEM private key block', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\n' + 'abc\n' + '-----END PRIVATE KEY-----';
    assert.strictEqual(redactSecrets(pem), '[REDACTED]');
  });

  await t.test('Bearer token', () => {
    const bearer = 'Bearer ' + 'a'.repeat(16);
    assert.strictEqual(redactSecrets(bearer), 'Bearer [REDACTED]');
  });

  await t.test('URL credentials', () => {
    const url = 'https://user:password123@example.com/path';
    assert.strictEqual(redactSecrets(url), 'https://user:[REDACTED]@example.com/path');
  });

  await t.test('MY_SECRET_KEY assignment', () => {
    const line = 'MY_SECRET_KEY=verysecretvalue12345';
    assert.strictEqual(redactSecrets(line), 'MY_SECRET_KEY=[REDACTED]');
  });

  await t.test('db_password assignment', () => {
    const line = 'db_password: hunter2hunter2';
    assert.strictEqual(redactSecrets(line), 'db_password: [REDACTED]');
  });
});
