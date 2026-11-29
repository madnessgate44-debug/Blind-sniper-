import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTestSummary, readTestSummary, redactSecrets } from './test_summary.js';

const FAKE_GITHUB_TOKEN = "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; // 40 chars, 20+ alphanumerics
const FAKE_GITHUB_PAT = "github_pat_xxxxxxxxxxxxxxxxxxxx_xxxxxxxx"; // 40 chars, 20+ word chars
const FAKE_AWS_KEY = "AKIAIOSFODNN7EXAMPLE"; // 16 uppercase alphanumerics
const FAKE_GOOGLE_API_KEY = "AIzaSyB-C1D2E3F4G5H6I7J8K9L0M1N2O3P4Q5R6S7"; // 38 chars, 30+ word/dash chars
const FAKE_OPENAI_KEY = "sk-proj-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; // 36 chars, 20+ word/dash chars
const FAKE_SLACK_TOKEN = "xox" + "b-1234567890-abcdefghijklmnop"; // 16 chars, 10+ chars of [A-Za-z0-9-]
const FAKE_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const FAKE_PEM_KEY_BLOCK = `-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDhgI9f...\n-----END PRIVATE KEY-----`;
const FAKE_BEARER_TOKEN_VALUE = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/="; // 34 chars, 16+ token chars
const FAKE_BEARER_AUTH = `Authorization: Bearer ${FAKE_BEARER_TOKEN_VALUE}`;
const FAKE_URL_WITH_CRED = "https://user:password@example.com:8080/path?query#fragment";
const FAKE_GENERIC_SECRET_ASSIGNMENT = "MY_SECRET_KEY=" + "verysecretvalue12345"; // 20 chars
const FAKE_GENERIC_APIKEY_ASSIGNMENT = "API_KEY: " + "long_api_key_0123456789"; // 25 chars
const FAKE_GENERIC_TOKEN_ASSIGNMENT = "SOME_TOKEN = " + "mytokenvalue1234567890"; // 24 chars

// A short token that should NOT be redacted
const SHORT_TOKEN = "ghp_abc";

test('redactSecrets function', async (t) => {
  await t.test('redacts GitHub tokens', () => {
    assert.strictEqual(redactSecrets(`My token is ${FAKE_GITHUB_TOKEN} and another is ${FAKE_GITHUB_PAT}.`), `My token is [REDACTED] and another is [REDACTED].`);
    assert.strictEqual(redactSecrets(`A short token ${SHORT_TOKEN} should be ignored.`), `A short token ${SHORT_TOKEN} should be ignored.`);
  });

  await t.test('redacts AWS Access Key IDs', () => {
    assert.strictEqual(redactSecrets(`AWS_ACCESS_KEY_ID=${FAKE_AWS_KEY}`), `AWS_ACCESS_KEY_ID=[REDACTED]`);
  });

  await t.test('redacts Google API Keys', () => {
    assert.strictEqual(redactSecrets(`Key: ${FAKE_GOOGLE_API_KEY}`), `Key: [REDACTED]`);
  });

  await t.test('redacts OpenAI-style Keys', () => {
    assert.strictEqual(redactSecrets(`OpenAI API Key: ${FAKE_OPENAI_KEY}`), `OpenAI API Key: [REDACTED]`);
  });

  await t.test('redacts Slack Tokens', () => {
    assert.strictEqual(redactSecrets(`Slack Hook: ${FAKE_SLACK_TOKEN}`), `Slack Hook: [REDACTED]`);
  });

  await t.test('redacts JWTs', () => {
    assert.strictEqual(redactSecrets(`Auth token: ${FAKE_JWT}.`), `Auth token: [REDACTED].`);
  });

  await t.test('redacts PEM Private Key Blocks', () => {
    assert.strictEqual(redactSecrets(`My key is:\n${FAKE_PEM_KEY_BLOCK}\nEnd of keys.`), `My key is:\n[REDACTED]\nEnd of keys.`);
    // Test a PEM block that doesn't end
    const partialPem = `-----BEGIN RSA PRIVATE KEY-----\nMIIEogIBAAKCAQEAwLgK8x...`;
    assert.strictEqual(redactSecrets(`Key block:\n${partialPem}`), `Key block:\n[REDACTED]`);
  });

  await t.test('redacts HTTP Authorization Bearer values', () => {
    assert.strictEqual(redactSecrets(FAKE_BEARER_AUTH), `Authorization: Bearer [REDACTED]`);
    assert.strictEqual(redactSecrets(`bearer ${FAKE_BEARER_TOKEN_VALUE} other text`), `bearer [REDACTED] other text`);
  });

  await t.test('redacts URL credentials', () => {
    assert.strictEqual(redactSecrets(FAKE_URL_WITH_CRED), `https://user:[REDACTED]@example.com:8080/path?query#fragment`);
    assert.strictEqual(redactSecrets(`ftp://anon:pass@ftp.example.org`), `ftp://anon:[REDACTED]@ftp.example.org`);
    assert.strictEqual(redactSecrets(`http://user:longpassword@localhost`), `http://user:[REDACTED]@localhost`);
  });

  await t.test('redacts generic assignments', () => {
    assert.strictEqual(redactSecrets(FAKE_GENERIC_SECRET_ASSIGNMENT), `MY_SECRET_KEY=[REDACTED]`);
    assert.strictEqual(redactSecrets(FAKE_GENERIC_APIKEY_ASSIGNMENT), `API_KEY: [REDACTED]`);
    assert.strictEqual(redactSecrets(FAKE_GENERIC_TOKEN_ASSIGNMENT), `SOME_TOKEN = [REDACTED]`);
    assert.strictEqual(redactSecrets(`another_password = ${'a'.repeat(8)}`), `another_password = [REDACTED]`);
    assert.strictEqual(redactSecrets(`another_password = ${'a'.repeat(7)}`), `another_password = ${'a'.repeat(7)}`); // Too short, not redacted
    assert.strictEqual(redactSecrets(`APIKEY ${'A'.repeat(10)}`), `APIKEY ${'A'.repeat(10)}`); // No separator
    assert.strictEqual(redactSecrets(`SECRET=` + ' '.repeat(5) + 'myvalue'), `SECRET=     myvalue`); // Value has leading spaces, not matched by \S
  });

  await t.test('redacts secrets even if interleaved with control characters', () => {
    const ghpWithControl = `ghp_AAAA\x01AAAA\x02BBBB\x03CCCCDDDD\x04EEEEFFFF\x05GGGGHHHH`; // Original length 4 + 36 + 5 control chars = 45
    // After stripping: ghp_AAAAAAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH (40 chars)
    // This should be redacted by buildTestSummary
    const logWithControl = `Prefix...\n${ghpWithControl}\n...Suffix`;
    const summary = buildTestSummary({ log: logWithControl });
    assert.notStrictEqual(summary.log_tail, logWithControl); // Should be changed
    assert.ok(summary.log_tail.includes('[REDACTED]'), 'Log tail should contain [REDACTED]');
    assert.ok(!summary.log_tail.includes('ghp_AAAA'), 'Original token should not be present');
  });

  await t.test('does not modify ordinary log text', () => {
    const ordinaryLog = 'ok 1 - adds numbers\n# pass 3\n  This is some normal output.';
    assert.strictEqual(redactSecrets(ordinaryLog), ordinaryLog);
    const summary = buildTestSummary({ log: ordinaryLog });
    assert.strictEqual(summary.log_tail, ordinaryLog.slice(-3000));
  });
});

test('buildTestSummary redaction and slicing order', async (t) => {
  await t.test('redacts before slicing, preventing partial token leaks', () => {
    const longPrefix = 'x'.repeat(2990);
    const token = FAKE_GITHUB_TOKEN; // 40 chars
    const longSuffix = ' ' + 'y'.repeat(99);
    const originalLog = longPrefix + token + longSuffix;
    // Total length: 2990 (prefix) + 40 (token) + 100 (suffix) = 3130 chars

    const summary = buildTestSummary({ log: originalLog });
    // After redaction (before slicing): 2990 ('x') + 10 ('[REDACTED]') + 100 ('y') = 3100 chars
    // Slicing last 3000 chars means starting from char 100 (3100 - 3000)
    // Expected: x.repeat(10) + [REDACTED] + y.repeat(100)

    assert.strictEqual(summary.log_tail.length, 3000, 'Log tail length should be 3000');
    assert.ok(summary.log_tail.includes('[REDACTED]'), 'Log tail should contain [REDACTED]');
    assert.ok(!summary.log_tail.includes(token), 'Original token should not be present');
    assert.ok(!/[A-Z0-9]{8}/.test(summary.log_tail.replace(/\[REDACTED\]/g, '')), 'No part of the token should be visible outside [REDACTED]');
    assert.strictEqual(summary.log_tail, 'x'.repeat(2890) + '[REDACTED]' + ' ' + 'y'.repeat(99));
  });
});

test('readTestSummary rejects unredacted logs', async (t) => {
  const tempDir = os.tmpdir();
  const filePath = path.join(tempDir, `test-summary-unredacted-${process.pid}.json`);

  await t.test('returns null if log_tail contains a GitHub token', () => {
    const summaryWithSecret = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: `Test output with an unredacted token: ${FAKE_GITHUB_TOKEN}`,
    };

    fs.writeFileSync(filePath, JSON.stringify(summaryWithSecret), 'utf8');
    const result = readTestSummary(filePath);
    assert.strictEqual(result, null, 'readTestSummary should return null for a file with unredacted token');
  });

  await t.test('returns null if log_tail contains an AWS key', () => {
    const summaryWithSecret = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: `Test output with an unredacted AWS key: ${FAKE_AWS_KEY}`,
    };

    fs.writeFileSync(filePath, JSON.stringify(summaryWithSecret), 'utf8');
    const result = readTestSummary(filePath);
    assert.strictEqual(result, null, 'readTestSummary should return null for a file with unredacted AWS key');
  });

  await t.test('returns null if log_tail contains a generic secret assignment', () => {
    const summaryWithSecret = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: `Log contains ${FAKE_GENERIC_SECRET_ASSIGNMENT}`,
    };

    fs.writeFileSync(filePath, JSON.stringify(summaryWithSecret), 'utf8');
    const result = readTestSummary(filePath);
    assert.strictEqual(result, null, 'readTestSummary should return null for a file with unredacted generic secret');
  });

  await t.test('successfully reads a properly redacted log', () => {
    const redactedLog = `Test output with a [REDACTED] token.`
    const summaryRedacted = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: redactedLog,
    };

    fs.writeFileSync(filePath, JSON.stringify(summaryRedacted), 'utf8');
    const result = readTestSummary(filePath);
    assert.deepStrictEqual(result, summaryRedacted, 'readTestSummary should successfully read a properly redacted log');
  });

  await t.test('returns null if log_tail exceeds 3000 chars', () => {
    const longLog = 'a'.repeat(3001);
    const summaryTooLong = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: longLog,
    };
    fs.writeFileSync(filePath, JSON.stringify(summaryTooLong), 'utf8');
    const result = readTestSummary(filePath);
    assert.strictEqual(result, null, 'readTestSummary should reject log_tail > 3000 chars');
  });

  await t.test('returns null if log_tail contains control chars', () => {
    const logWithControl = `clean\nlog\x01text`;
    const summaryWithControl = {
      verdict: 'pass',
      exit_code: 0,
      tests_ran: 1,
      attested: true,
      log_tail: logWithControl,
    };
    fs.writeFileSync(filePath, JSON.stringify(summaryWithControl), 'utf8');
    const result = readTestSummary(filePath);
    assert.strictEqual(result, null, 'readTestSummary should reject log_tail with control chars');
  });

  t.after(() => {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      // Ignore if file doesn't exist
    }
  });
});
