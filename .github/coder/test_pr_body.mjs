import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeText, buildPrBody } from './pr_body.mjs';

test('sanitizeText basic cases', () => {
  assert.equal(sanitizeText('hello\u0000world', 20), 'hello world');
  assert.equal(sanitizeText('contact @domain for info', 50), 'contact (at)domain for info');
  assert.equal(sanitizeText('code `block` here', 50), 'code block here');
  assert.equal(sanitizeText('visit http://example.com', 50), 'visit http:/ /example.com');
  assert.equal(sanitizeText('   too   much   space   ', 50), 'too much space');
  assert.equal(sanitizeText('short', 3), 'sho');
  assert.equal(sanitizeText(12345, 10), '');
});

test('happy path builds correct pr body', () => {
  const input = {
    taskId: 'task-123_abc',
    branch: 'bs/task-123_abc',
    paths: ['tests/foo.js', 'scripts/bar.sh'],
    round: 1,
    diffStat: ' 1 file changed ',
    testSummary: {
      verdict: 'pass',
      tests_ran: 10,
      exit_code: 0,
      log_tail: 'SECRET-LOG-LINE should not appear'
    },
    editsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    patchSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  };

  const res = buildPrBody(input);
  assert.equal(res.ok, true);
  assert.equal(res.title, 'Blind Sniper: task-123_abc');

  const body = res.body;
  assert.equal(body.includes('SECRET-LOG-LINE'), false);
  
  const sections = body.split('\n\n');
  assert.equal(sections.length, 5);
  assert.equal(sections[0].startsWith('## Plan'), true);
  assert.equal(sections[1].startsWith('## Test counts'), true);
  assert.equal(sections[2].startsWith('## Diff stat'), true);
  assert.equal(sections[3].startsWith('## Provenance'), true);
  assert.equal(sections[4], 'Draft opened by automation. Not reviewed by a human.');

  assert.equal(body.includes('- Verdict: pass'), true);
  assert.equal(body.includes('- Tests ran: 10'), true);
  assert.equal(body.includes('- Exit code: 0'), true);
  assert.equal(body.includes('- Repair rounds used: 1 of 3'), true);
  assert.equal(body.includes('- WARNING:'), false);
});

test('verdict fail adds warning line and handles non-pass correctly', () => {
  const input = {
    taskId: 'task-fail',
    branch: 'bs/task-fail',
    paths: ['tests/fail.js'],
    round: 2,
    diffStat: 'changes',
    testSummary: {
      verdict: 'fail',
      tests_ran: 5,
      exit_code: 1,
      log_tail: 'FAIL LOG'
    },
    editsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    patchSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  };

  const res = buildPrBody(input);
  assert.equal(res.ok, true);
  assert.equal(res.body.includes('- WARNING: tests did not pass.'), true);
  assert.equal(res.body.includes('- Verdict: fail'), true);
  assert.equal(res.body.includes('FAIL LOG'), false);
});

test('diffStat sanitization handles backticks, @someone, and fence breakout attempts', () => {
  const maliciousDiff = 'line with `backtick`\n@someone mentioned\n~~~~\nattempt to break fence';
  const input = {
    taskId: 'task-sec',
    branch: 'bs/task-sec',
    paths: ['tests/sec.js'],
    round: 1,
    diffStat: maliciousDiff,
    testSummary: {
      verdict: 'pass',
      tests_ran: 1,
      exit_code: 0
    },
    editsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    patchSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  };

  const res = buildPrBody(input);
  assert.equal(res.ok, true);
  const diffBlock = res.body.split('\n~~~~\n')[1] || '';
  assert.equal(diffBlock.includes('`'), false);
  assert.ok(diffBlock.includes('backtick'));

  const lines = res.body.split('\n');
  const fenceLines = lines.filter(l => l === '~~~~');
  assert.equal(fenceLines.length, 2);
});

test('invalid inputs produce expected error codes', () => {
  const baseInput = {
    taskId: 'task-val',
    branch: 'bs/task-val',
    paths: ['tests/val.js'],
    round: 1,
    diffStat: 'diff',
    testSummary: { verdict: 'pass', tests_ran: 1, exit_code: 0 },
    editsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    patchSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  };

  // bad task id
  assert.deepEqual(buildPrBody({ ...baseInput, taskId: 'bad@id', branch: 'bs/bad@id' }), { ok: false, error: 'bad_task_id' });
  
  // bad branch
  assert.deepEqual(buildPrBody({ ...baseInput, branch: 'wrong/branch' }), { ok: false, error: 'bad_branch' });

  // bad paths (not array, empty, too many, traversal, invalid format)
  assert.deepEqual(buildPrBody({ ...baseInput, paths: 'tests/a.js' }), { ok: false, error: 'bad_paths' });
  assert.deepEqual(buildPrBody({ ...baseInput, paths: [] }), { ok: false, error: 'bad_paths' });
  assert.deepEqual(buildPrBody({ ...baseInput, paths: ['tests/../foo.js'] }), { ok: false, error: 'bad_paths' });
  assert.deepEqual(buildPrBody({ ...baseInput, paths: ['invalid/foo.js'] }), { ok: false, error: 'bad_paths' });

  // bad round
  assert.deepEqual(buildPrBody({ ...baseInput, round: 0 }), { ok: false, error: 'bad_round' });
  assert.deepEqual(buildPrBody({ ...baseInput, round: 4 }), { ok: false, error: 'bad_round' });

  // bad sha
  assert.deepEqual(buildPrBody({ ...baseInput, editsSha256: 'short' }), { ok: false, error: 'bad_sha' });
  assert.deepEqual(buildPrBody({ ...baseInput, patchSha256: 'not-hex' }), { ok: false, error: 'bad_sha' });

  // bad summary
  assert.deepEqual(buildPrBody({ ...baseInput, testSummary: null }), { ok: false, error: 'bad_summary' });
  assert.deepEqual(buildPrBody({ ...baseInput, testSummary: { verdict: 'unknown', tests_ran: 1, exit_code: 0 } }), { ok: false, error: 'bad_summary' });
  assert.deepEqual(buildPrBody({ ...baseInput, testSummary: { verdict: 'pass', tests_ran: -1, exit_code: 0 } }), { ok: false, error: 'bad_summary' });
  assert.deepEqual(buildPrBody({ ...baseInput, testSummary: { verdict: 'pass', tests_ran: 1, exit_code: 'zero' } }), { ok: false, error: 'bad_summary' });
});

test('body length <= 6000 with huge diffStat', () => {
  const hugeDiff = 'a'.repeat(20000);
  const input = {
    taskId: 'task-huge',
    branch: 'bs/task-huge',
    paths: ['tests/huge.js'],
    round: 1,
    diffStat: hugeDiff,
    testSummary: {
      verdict: 'pass',
      tests_ran: 100,
      exit_code: 0
    },
    editsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    patchSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  };

  const res = buildPrBody(input);
  assert.equal(res.ok, true);
  assert.ok(res.body.length <= 6000);
});
