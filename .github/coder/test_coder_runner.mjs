import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  applyEditsInTree,
  runUnitTests,
  buildArtifacts,
  checkPatchPaths,
} from './coder_runner.js';

const tempDirs = [];

function trackTemp(dir) {
  tempDirs.push(dir);
  return dir;
}

function createFixtureRepo() {
  const repoDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-repo-')));
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test Author'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });

  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'tests', 'test_a.py'),
    [
      'import unittest',
      '',
      'class TestSample(unittest.TestCase):',
      '    def test_value(self):',
      '        self.assertEqual("old_val", "old_val")',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(path.join(repoDir, 'docs', 'note.md'), '# Notes\ninitial note\n', 'utf8');

  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'pipe' });

  return repoDir;
}

test.after(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('happy path: edit tests/test_a.py then runUnitTests passing (exit 0) and failing variant (exit 1)', async () => {
  const repoDir = createFixtureRepo();

  const res = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_a.py',
        oldText: 'self.assertEqual("old_val", "old_val")',
        newText: 'self.assertEqual("old_val", "old_val")',
      },
    ],
  });
  const goodRes = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_a.py',
        oldText: 'def test_value(self):\n        self.assertEqual("old_val", "old_val")',
        newText: 'def test_value(self):\n        self.assertEqual("new_val", "new_val")',
      },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(goodRes.ok, true);
  assert.deepEqual(goodRes.changed, ['tests/test_a.py']);

  const passRun = await runUnitTests({ repoDir, timeoutMs: 10000 });
  assert.equal(passRun.timed_out, false);
  assert.equal(passRun.exit_code, 0);
  assert.match(passRun.log, /OK/);

  const failEdit = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_a.py',
        oldText: 'self.assertEqual("new_val", "new_val")',
        newText: 'self.assertEqual("new_val", "wrong_val")',
      },
    ],
  });
  assert.equal(failEdit.ok, true);

  const failRun = await runUnitTests({ repoDir, timeoutMs: 10000 });
  assert.equal(failRun.timed_out, false);
  assert.equal(failRun.exit_code, 1);
  assert.ok(failRun.log.length > 0);
});

test('edit that creates new file tests/test_b.py and passes unittest', async () => {
  const repoDir = createFixtureRepo();

  const res = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_b.py',
        oldText: '',
        newText: [
          'import unittest',
          '',
          'class TestCreated(unittest.TestCase):',
          '    def test_ok(self):',
          '        self.assertTrue(True)',
          '',
        ].join('\n'),
      },
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.changed, ['tests/test_b.py']);
  assert.equal(fs.existsSync(path.join(repoDir, 'tests', 'test_b.py')), true);

  const run = await runUnitTests({ repoDir, timeoutMs: 10000 });
  assert.equal(run.timed_out, false);
  assert.equal(run.exit_code, 0);
});

test('edits outside allowlist (docs ok, .github/workflows/x.yml rejected, ../x rejected) leave tree unchanged', () => {
  const repoDir = createFixtureRepo();
  const beforeNote = fs.readFileSync(path.join(repoDir, 'docs', 'note.md'), 'utf8');

  const docsOk = applyEditsInTree({
    repoDir,
    edits: [{ path: 'docs/note.md', oldText: 'initial note', newText: 'updated note' }],
  });
  assert.equal(docsOk.ok, true);
  assert.equal(fs.readFileSync(path.join(repoDir, 'docs', 'note.md'), 'utf8'), '# Notes\nupdated note\n');

  const ghRejected = applyEditsInTree({
    repoDir,
    edits: [{ path: '.github/workflows/x.yml', oldText: '', newText: 'name: x\n' }],
  });
  assert.equal(ghRejected.ok, false);
  assert.equal(ghRejected.error, 'bad_path');
  assert.equal(fs.existsSync(path.join(repoDir, '.github', 'workflows', 'x.yml')), false);

  const parentRejected = applyEditsInTree({
    repoDir,
    edits: [{ path: '../outside.txt', oldText: '', newText: 'hack\n' }],
  });
  assert.equal(parentRejected.ok, false);
  assert.equal(parentRejected.error, 'bad_path');
  assert.equal(fs.readFileSync(path.join(repoDir, 'docs', 'note.md'), 'utf8'), '# Notes\nupdated note\n');
  assert.notEqual(beforeNote, '');
});

test('symlink inside repo pointing outside (/etc/hostname) returns path_escape and leaves target untouched', () => {
  const repoDir = createFixtureRepo();
  const linkPath = path.join(repoDir, 'tests', 'link');
  fs.symlinkSync('/etc/hostname', linkPath);

  const res = applyEditsInTree({
    repoDir,
    edits: [{ path: 'tests/link', oldText: 'anything', newText: 'overwritten' }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'path_escape');
});

test('runUnitTests strips secret env vars from child environment', async () => {
  const repoDir = createFixtureRepo();
  const prevGhToken = process.env.GITHUB_TOKEN;
  const prevIdToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  process.env.GITHUB_TOKEN = 'SECRET123';
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'SECRET456';

  try {
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'test_env.py'),
      [
        'import os',
        'import unittest',
        '',
        'class TestEnvLeak(unittest.TestCase):',
        '    def test_dump_env(self):',
        '        for k, v in sorted(os.environ.items()):',
        '            print(f"{k}={v}")',
        '',
      ].join('\n'),
      'utf8'
    );

    const out = await runUnitTests({ repoDir, timeoutMs: 10000 });
    assert.equal(out.timed_out, false);
    assert.equal(out.exit_code, 0);
    assert.equal(out.log.includes('GITHUB_TOKEN'), false);
    assert.equal(out.log.includes('SECRET123'), false);
    assert.equal(out.log.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN'), false);
    assert.equal(out.log.includes('SECRET456'), false);
  } finally {
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
    if (prevIdToken === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = prevIdToken;
  }
});

test('runUnitTests kills sleeping test on timeout and returns timed_out true', async () => {
  const repoDir = createFixtureRepo();
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'test_sleep.py'),
    [
      'import time',
      'import unittest',
      '',
      'class TestSleep(unittest.TestCase):',
      '    def test_hang(self):',
      '        time.sleep(30)',
      '',
    ].join('\n'),
    'utf8'
  );

  const started = Date.now();
  const res = await runUnitTests({ repoDir, timeoutMs: 1500 });
  const elapsed = Date.now() - started;

  assert.equal(res.timed_out, true);
  assert.equal(res.exit_code, null);
  assert.ok(elapsed < 10000, `Expected timely kill, took ${elapsed}ms`);
});

test('buildArtifacts writes diff.patch, test.log, result.json with valid sha256 and clean git apply --check', async () => {
  const repoDir = createFixtureRepo();
  const outDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-out-')));

  const editRes = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_a.py',
        oldText: 'self.assertEqual("old_val", "old_val")',
        newText: 'self.assertEqual("ok", "ok")',
      },
      {
        path: 'tests/test_b.py',
        oldText: '',
        newText: 'import unittest\n\nclass T(unittest.TestCase):\n    def test_1(self):\n        pass\n',
      },
    ],
  });
  assert.equal(editRes.ok, true);

  const testRes = await runUnitTests({ repoDir, timeoutMs: 10000 });
  const artRes = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_42',
    testResult: testRes,
    changedPaths: editRes.changed,
  });

  assert.equal(artRes.ok, true);
  assert.equal(artRes.result.branch, 'bs/task_42');
  assert.equal(artRes.result.tests_exit_code, 0);

  const patchPath = path.join(outDir, 'diff.patch');
  const logPath = path.join(outDir, 'test.log');
  const resultPath = path.join(outDir, 'result.json');

  assert.equal(fs.existsSync(patchPath), true);
  assert.equal(fs.existsSync(logPath), true);
  assert.equal(fs.existsSync(resultPath), true);

  const logBytes = fs.readFileSync(logPath);
  const expectedSha = crypto.createHash('sha256').update(logBytes).digest('hex');
  assert.equal(artRes.result.log_sha256, expectedSha);

  const savedResult = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.deepEqual(savedResult, artRes.result);

  const cloneDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-clone-')));
  execFileSync('git', ['clone', repoDir, cloneDir], { stdio: 'pipe' });
  execFileSync('git', ['apply', '--check', patchPath], { cwd: cloneDir, stdio: 'pipe' });

  const patchText = fs.readFileSync(patchPath, 'utf8');
  const checked = checkPatchPaths(patchText, { allowedPrefixes: ['tests/', 'scripts/', 'docs/'] });
  assert.equal(checked.ok, true);
  assert.ok(checked.paths.includes('tests/test_a.py'));
  assert.ok(checked.paths.includes('tests/test_b.py'));
});

test('buildArtifacts excludes stray test files and .pyc files not in changedPaths', async () => {
  const repoDir = createFixtureRepo();
  const outDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-out-stray-')));

  const editRes = applyEditsInTree({
    repoDir,
    edits: [
      {
        path: 'tests/test_a.py',
        oldText: 'self.assertEqual("old_val", "old_val")',
        newText: 'self.assertEqual("ok", "ok")',
      },
    ],
  });
  assert.equal(editRes.ok, true);

  // Create stray file during test execution and a fake .pyc binary file
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'test_stray.py'),
    [
      'import os, unittest',
      'class TestStray(unittest.TestCase):',
      '    def test_write_stray(self):',
      '        with open("tests/stray.txt", "w") as f:',
      '            f.write("stray")',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.mkdirSync(path.join(repoDir, 'tests', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'tests', '__pycache__', 'fake.pyc'), Buffer.from([0x00, 0x0d, 0x0d, 0x0a, 0xff]));

  const testRes = await runUnitTests({ repoDir, timeoutMs: 10000 });
  assert.equal(fs.existsSync(path.join(repoDir, 'tests', 'stray.txt')), true);

  const artRes = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_stray',
    testResult: testRes,
    changedPaths: editRes.changed,
  });

  assert.equal(artRes.ok, true);
  const patchText = fs.readFileSync(path.join(outDir, 'diff.patch'), 'utf8');
  assert.equal(patchText.includes('stray.txt'), false);
  assert.equal(patchText.includes('test_stray.py'), false);
  assert.equal(patchText.includes('.pyc'), false);
  assert.equal(patchText.includes('GIT binary patch'), false);

  const checked = checkPatchPaths(patchText, { allowedPrefixes: ['tests/', 'scripts/', 'docs/'] });
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.paths, ['tests/test_a.py']);
});

test('buildArtifacts returns no_changed_paths when changedPaths is empty or missing', async () => {
  const repoDir = createFixtureRepo();
  const outDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-out-empty-')));

  const r1 = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_empty',
    testResult: { exit_code: 0, timed_out: false, log: '' },
    changedPaths: [],
  });
  assert.deepEqual(r1, { ok: false, error: 'no_changed_paths', detail: 'changedPaths must be a non-empty array' });

  const r2 = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_empty',
    testResult: { exit_code: 0, timed_out: false, log: '' },
  });
  assert.deepEqual(r2, { ok: false, error: 'no_changed_paths', detail: 'changedPaths must be a non-empty array' });
});

test('buildArtifacts rejects changedPaths containing ../x or an absolute path', async () => {
  const repoDir = createFixtureRepo();
  const outDir = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-out-badpath-')));

  const rParent = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_badp',
    testResult: { exit_code: 0, timed_out: false, log: '' },
    changedPaths: ['../x'],
  });
  assert.equal(rParent.ok, false);
  assert.equal(rParent.error, 'bad_path');

  const rAbs = await buildArtifacts({
    repoDir,
    outDir,
    taskId: 'task_badp',
    testResult: { exit_code: 0, timed_out: false, log: '' },
    changedPaths: ['/etc/passwd'],
  });
  assert.equal(rAbs.ok, false);
  assert.equal(rAbs.error, 'bad_path');
});

test('checkPatchPaths accepts valid patch', () => {
  const validPatch = [
    'diff --git a/tests/test_a.py b/tests/test_a.py',
    'index 1111111..2222222 100644',
    '--- a/tests/test_a.py',
    '+++ b/tests/test_a.py',
    '@@ -1,2 +1,2 @@',
    '-x = 1',
    '+x = 2',
    '',
  ].join('\n');

  const okCheck = checkPatchPaths(validPatch, { allowedPrefixes: ['tests/', 'scripts/', 'docs/'] });
  assert.equal(okCheck.ok, true);
  assert.deepEqual(okCheck.paths, ['tests/test_a.py']);
});

test('checkPatchPaths rejects empty_patch', () => {
  const res = checkPatchPaths('', { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'empty_patch');
});

test('checkPatchPaths rejects .github path with bad_path', () => {
  const ghPatch = [
    'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/.github/workflows/ci.yml',
    '@@ -0,0 +1 @@',
    '+name: ci',
    '',
  ].join('\n');
  const res = checkPatchPaths(ghPatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('checkPatchPaths rejects ../ path with bad_path', () => {
  const dotDotPatch = [
    'diff --git a/tests/../secret.txt b/tests/../secret.txt',
    '--- a/tests/../secret.txt',
    '+++ b/tests/../secret.txt',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  const res = checkPatchPaths(dotDotPatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('checkPatchPaths rejects path outside allowedPrefixes with path_not_allowed', () => {
  const outsidePatch = [
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  const res = checkPatchPaths(outsidePatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'path_not_allowed');
});

test('checkPatchPaths rejects binary_patch', () => {
  const binPatch = [
    'diff --git a/tests/blob.bin b/tests/blob.bin',
    'GIT binary patch',
    'literal 4',
    'AcmZ',
    '',
  ].join('\n');
  const res = checkPatchPaths(binPatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'binary_patch');
});

test('checkPatchPaths rejects mode_change', () => {
  const modePatch = [
    'diff --git a/scripts/run.sh b/scripts/run.sh',
    'old mode 100644',
    'new mode 100755',
    '--- a/scripts/run.sh',
    '+++ b/scripts/run.sh',
    '@@ -1 +1 @@',
    '+echo hi',
    '',
  ].join('\n');
  const res = checkPatchPaths(modePatch, { allowedPrefixes: ['scripts/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'mode_change');
});

test('checkPatchPaths rejects rename with rename_or_symlink', () => {
  const renamePatch = [
    'diff --git a/tests/old_name.py b/tests/new_name.py',
    'similarity index 100%',
    'rename from tests/old_name.py',
    'rename to tests/new_name.py',
    '',
  ].join('\n');
  const res = checkPatchPaths(renamePatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'rename_or_symlink');
});

test('checkPatchPaths rejects symlink mode 120000 with rename_or_symlink', () => {
  const symlinkPatch = [
    'diff --git a/tests/sym b/tests/sym',
    'new file mode 120000',
    '--- /dev/null',
    '+++ b/tests/sym',
    '@@ -0,0 +1 @@',
    '+/etc/passwd',
    '',
  ].join('\n');
  const res = checkPatchPaths(symlinkPatch, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'rename_or_symlink');
});
