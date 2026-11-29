import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const CLI_PATH = path.join(__dirname, 'coder_ci.mjs');

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function canonicalEditsSha(edits) {
  const canonical = JSON.stringify(
    edits.map((e) => ({
      path: e && typeof e === 'object' ? e.path : undefined,
      oldText: e && typeof e === 'object' ? e.oldText : undefined,
      newText: e && typeof e === 'object' ? e.newText : undefined,
    }))
  );
  return sha256Hex(canonical);
}

function runCli(args, cwd = process.cwd()) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
  });
}

function runGit(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function setupGitFixture() {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coder-ci-test-'));
  const bareDir = path.join(workRoot, 'origin.git');
  const cloneDir = path.join(workRoot, 'clone');

  fs.mkdirSync(bareDir, { recursive: true });
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'pipe' });

  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'pipe' });
  runGit(cloneDir, ['config', 'user.name', 'Test Author']);
  runGit(cloneDir, ['config', 'user.email', 'test@example.com']);
  runGit(cloneDir, ['checkout', '-b', 'main']);

  fs.mkdirSync(path.join(cloneDir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(cloneDir, 'docs'), { recursive: true });

  fs.writeFileSync(
    path.join(cloneDir, 'tests', 'test_a.py'),
    [
      'import unittest',
      '',
      'class TestSample(unittest.TestCase):',
      '    def test_initial(self):',
      '        self.assertEqual(1 + 1, 2)',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(path.join(cloneDir, 'docs', 'note.md'), '# Initial Note\n', 'utf8');

  runGit(cloneDir, ['add', '.']);
  runGit(cloneDir, ['commit', '-m', 'initial commit']);
  runGit(cloneDir, ['push', '-u', 'origin', 'main']);

  const baseSha = runGit(cloneDir, ['rev-parse', 'HEAD']);

  return {
    workRoot,
    bareDir,
    cloneDir,
    baseSha,
    cleanup() {
      fs.rmSync(workRoot, { recursive: true, force: true });
    },
  };
}

function makePassingEdits() {
  return [
    {
      path: 'tests/test_a.py',
      oldText: '        self.assertEqual(1 + 1, 2)',
      newText: '        self.assertEqual(1 + 1, 2)\n        self.assertTrue(True)',
    },
    {
      path: 'docs/note.md',
      oldText: '# Initial Note\n',
      newText: '# Initial Note\nUpdated by coder.\n',
    },
  ];
}

function makeFailingEdits() {
  return [
    {
      path: 'tests/test_a.py',
      oldText: '        self.assertEqual(1 + 1, 2)',
      newText: '        self.assertEqual(1 + 1, 999)',
    },
  ];
}

function makeValidTestJobJson({ runId = 101, runAttempt = 1, headSha }) {
  return JSON.stringify(
    {
      id: 9001,
      name: 'test',
      status: 'completed',
      conclusion: 'success',
      run_id: runId,
      run_attempt: runAttempt,
      head_sha: headSha,
      steps: [
        { name: 'Checkout', status: 'completed', conclusion: 'success' },
        { name: 'Run untrusted tests in sandbox', status: 'completed', conclusion: 'success' },
        { name: 'Cleanup', status: 'completed', conclusion: 'skipped' },
      ],
    },
    null,
    2
  );
}

describe('coder_ci CLI', () => {
  let fx;

  beforeEach(() => {
    fx = setupGitFixture();
  });

  afterEach(() => {
    fx.cleanup();
  });

  describe('prepare subcommand', () => {
    it('prepares diff.patch and patch_sha256.txt and restores clean tree', () => {
      const edits = makePassingEdits();
      const editsFile = path.join(fx.workRoot, 'edits.json');
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const editsSha = canonicalEditsSha(edits);
      const outDir = path.join(fx.workRoot, 'prepare_out');

      const res = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--task-id',
        'task-1',
        '--base-sha',
        fx.baseSha,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      const patchPath = path.join(outDir, 'diff.patch');
      const shaPath = path.join(outDir, 'patch_sha256.txt');
      assert.ok(fs.existsSync(patchPath));
      assert.ok(fs.existsSync(shaPath));

      const entries = fs.readdirSync(outDir).sort();
      assert.deepEqual(entries, ['diff.patch', 'patch_sha256.txt']);

      const patchBytes = fs.readFileSync(patchPath);
      const recordedSha = fs.readFileSync(shaPath, 'utf8').trim();
      assert.equal(recordedSha, sha256Hex(patchBytes));
      assert.equal(runGit(fx.cloneDir, ['status', '--porcelain']), '');
      assert.equal(runGit(fx.cloneDir, ['rev-parse', 'HEAD']), fx.baseSha);
    });

    it('exits 8 on base_mismatch', () => {
      const edits = makePassingEdits();
      const editsFile = path.join(fx.workRoot, 'edits.json');
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const outDir = path.join(fx.workRoot, 'prepare_out');

      const wrongSha = 'f'.repeat(40);
      const res = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        canonicalEditsSha(edits),
        '--task-id',
        'task-1',
        '--base-sha',
        wrongSha,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 8);
      assert.match(res.stderr, /base_mismatch/);
    });

    it('exits 8 on dirty tree', () => {
      fs.writeFileSync(path.join(fx.cloneDir, 'docs', 'note.md'), '# Dirty\n', 'utf8');
      const edits = makePassingEdits();
      const editsFile = path.join(fx.workRoot, 'edits.json');
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const outDir = path.join(fx.workRoot, 'prepare_out');

      const res = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        canonicalEditsSha(edits),
        '--task-id',
        'task-1',
        '--base-sha',
        fx.baseSha,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 8);
    });

    it('exits 3 on edits hash mismatch with no patch written', () => {
      const edits = makePassingEdits();
      const editsFile = path.join(fx.workRoot, 'edits.json');
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const outDir = path.join(fx.workRoot, 'prepare_out');

      const res = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        '0'.repeat(64),
        '--task-id',
        'task-1',
        '--base-sha',
        fx.baseSha,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 3);
      assert.match(res.stderr, /edits_hash_mismatch/);
      assert.equal(fs.existsSync(path.join(outDir, 'diff.patch')), false);
    });

    it('exits 4 when edits touch .github/workflows/x.yml or ../x', () => {
      for (const badPath of ['.github/workflows/x.yml', '../x']) {
        const edits = [{ path: badPath, oldText: '', newText: 'bad\n' }];
        const editsFile = path.join(fx.workRoot, 'bad_edits.json');
        fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
        const outDir = path.join(fx.workRoot, 'bad_out');

        const res = runCli([
          'prepare',
          '--repo',
          fx.cloneDir,
          '--edits',
          editsFile,
          '--edits-sha256',
          canonicalEditsSha(edits),
          '--task-id',
          'task-1',
          '--base-sha',
          fx.baseSha,
          '--out',
          outDir,
        ]);

        assert.equal(res.status, 4, `expected exit 4 for path ${badPath}: ${res.stderr}`);
        assert.equal(runGit(fx.cloneDir, ['status', '--porcelain']), '');
      }
    });
  });

  describe('test subcommand with bwrap', () => {
    function preparePatch(edits, label = 'p1') {
      const editsFile = path.join(fx.workRoot, `${label}_edits.json`);
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const prepOut = path.join(fx.workRoot, `${label}_prep`);
      const prepRes = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        canonicalEditsSha(edits),
        '--task-id',
        'task-test',
        '--base-sha',
        fx.baseSha,
        '--out',
        prepOut,
      ]);
      assert.equal(prepRes.status, 0, prepRes.stderr);
      const patchFile = path.join(prepOut, 'diff.patch');
      const patchSha = fs.readFileSync(path.join(prepOut, 'patch_sha256.txt'), 'utf8').trim();
      return { patchFile, patchSha };
    }

    it('exits 0 on passing patch with out/test.log and test_verdict.txt pass', () => {
      const { patchFile, patchSha } = preparePatch(makePassingEdits(), 'pass');
      const outDir = path.join(fx.workRoot, 'test_out_pass');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, `stderr: ${res.stderr}, stdout: ${res.stdout}`);
      assert.ok(fs.existsSync(path.join(outDir, 'test.log')));
      assert.equal(fs.readFileSync(path.join(outDir, 'test_verdict.txt'), 'utf8').trim(), 'pass');
    });

    it('exits 1 on failing test patch', () => {
      const { patchFile, patchSha } = preparePatch(makeFailingEdits(), 'fail');
      const outDir = path.join(fx.workRoot, 'test_out_fail');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 1);
      assert.equal(fs.readFileSync(path.join(outDir, 'test_verdict.txt'), 'utf8').trim(), 'fail');
    });

    it('exits 3 on patch hash mismatch', () => {
      const { patchFile } = preparePatch(makePassingEdits(), 'badsha');
      const outDir = path.join(fx.workRoot, 'test_out_badsha');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        'a'.repeat(64),
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 3);
      assert.match(res.stderr, /patch_hash_mismatch/);
    });

    it('exits 5 on bad patch that fails git apply', () => {
      const badPatchFile = path.join(fx.workRoot, 'corrupt.patch');
      fs.writeFileSync(badPatchFile, 'diff --git a/tests/test_a.py b/tests/test_a.py\n--- a/tests/test_a.py\n+++ b/tests/test_a.py\n@@ -1,1 +1,1 @@\n-this line does not exist in the file\n+replacement\n', 'utf8');
      const badSha = sha256Hex(fs.readFileSync(badPatchFile));
      const outDir = path.join(fx.workRoot, 'test_out_badpatch');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        badPatchFile,
        '--patch-sha256',
        badSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 5);
    });

    it('exits 6 on disallowed path patch', () => {
      const disallowedPatch = [
        'diff --git a/README.md b/README.md',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/README.md',
        '@@ -0,0 +1 @@',
        '+hello\n',
      ].join('\n');
      const patchFile = path.join(fx.workRoot, 'disallowed.patch');
      fs.writeFileSync(patchFile, disallowedPatch, 'utf8');
      const patchSha = sha256Hex(fs.readFileSync(patchFile));
      const outDir = path.join(fx.workRoot, 'test_out_disallowed');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 6);
    });

    it('exits 2 when docker backend is used without --image', () => {
      const { patchFile, patchSha } = preparePatch(makePassingEdits(), 'docker_noimg');
      const outDir = path.join(fx.workRoot, 'test_out_docker');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'docker',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 2);
    });

    it('adversarial os._exit(0) at import after a TestCase exits 1 with verdict fail', () => {
      const edits = [
        {
          path: 'tests/test_exit_import.py',
          oldText: '',
          newText: 'import os\nimport unittest\nclass TestForge(unittest.TestCase):\n    def test_forge(self):\n        pass\nos._exit(0)\n',
        },
      ];
      const { patchFile, patchSha } = preparePatch(edits, 'adv_exit');
      const outDir = path.join(fx.workRoot, 'test_out_adv_exit');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 1);
      assert.equal(fs.readFileSync(path.join(outDir, 'test_verdict.txt'), 'utf8').trim(), 'fail');
    });

    it('adversarial test trying to write outside sandbox does not create host files', () => {
      const outDir = path.join(fx.workRoot, 'test_out_write_escape');
      const siblingHostFile = path.join(fx.workRoot, 'escaped_sibling.txt');
      const repoRootHostFile = path.join(fx.cloneDir, 'escaped_repo_root.txt');

      const edits = [
        {
          path: 'tests/test_escape.py',
          oldText: '',
          newText: [
            'import unittest',
            'class TestEscape(unittest.TestCase):',
            '    def test_try_write(self):',
            `        for p in [${JSON.stringify(siblingHostFile)}, ${JSON.stringify(repoRootHostFile)}, "/tmp/sandbox_escape_probe.txt"]:`,
            '            try:',
            '                with open(p, "w") as f:',
            '                    f.write("pwned")',
            '            except Exception:',
            '                pass',
            '        self.assertTrue(True)',
            '',
          ].join('\n'),
        },
      ];
      const { patchFile, patchSha } = preparePatch(edits, 'adv_write');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      assert.ok(res.status === 0 || res.status === 1);
      assert.equal(fs.existsSync(siblingHostFile), false);
      assert.equal(fs.existsSync(repoRootHostFile), false);
      assert.equal(fs.existsSync('/tmp/sandbox_escape_probe.txt'), false);
    });

    it('redacts credentials from test.log, stdout and summary.json', () => {
      const edits = [
        {
          path: 'tests/test_secret_print.py',
          oldText: '',
          newText: 'import unittest\nclass TestSecretPrint(unittest.TestCase):\n    def test_print(self):\n        secret1 = "gh" + "p_" + "B" * 36\n        print(f"Found secret: {secret1}")\n        print("MY_SECRET_KEY=verysecretvalue12345")\n        self.assertTrue(True)\n'
        }
      ];
      const { patchFile, patchSha } = preparePatch(edits, 'redact_log');
      const outDir = path.join(fx.workRoot, 'test_out_redact_log');
      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);
      assert.equal(res.status, 0, res.stderr);

      const testLogPath = path.join(outDir, 'test.log');
      const testLogContent = fs.readFileSync(testLogPath, 'utf8');
      assert.equal(testLogContent.includes('B'.repeat(36)), false);
      assert.equal(testLogContent.includes('verysecretvalue12345'), false);
      assert.equal(testLogContent.includes('[REDACTED]'), true);

      assert.equal(res.stdout.includes('B'.repeat(36)), false);
      assert.equal(res.stdout.includes('verysecretvalue12345'), false);
      assert.equal(res.stdout.includes('[REDACTED]'), true);

      const summaryPath = path.join(outDir, 'summary.json');
      const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      assert.equal(summary.log_tail.includes('B'.repeat(36)), false);
      assert.equal(summary.log_tail.includes('verysecretvalue12345'), false);
      assert.equal(summary.log_tail.includes('[REDACTED]'), true);
    });

    it('adversarial test printing ::error:: and ::set-output:: is framed in stop-commands token', () => {
      const edits = [
        {
          path: 'tests/test_cmd_inject.py',
          oldText: '',
          newText: [
            'import unittest',
            'class TestCmdInject(unittest.TestCase):',
            '    def test_inject(self):',
            '        print("::error::x")',
            '        print("::set-output name=x::1")',
            '        self.assertTrue(True)',
            '',
          ].join('\n'),
        },
      ];
      const { patchFile, patchSha } = preparePatch(edits, 'adv_cmd');
      const outDir = path.join(fx.workRoot, 'test_out_adv_cmd');

      const res = runCli([
        'test',
        '--repo',
        fx.cloneDir,
        '--patch',
        patchFile,
        '--patch-sha256',
        patchSha,
        '--backend',
        'bwrap',
        '--out',
        outDir,
      ]);

      const lines = res.stdout.split('\n');
      const stopLine = lines.find((l) => l.startsWith('::stop-commands::'));
      assert.ok(stopLine, 'missing ::stop-commands:: line');
      const token = stopLine.slice('::stop-commands::'.length);
      assert.match(token, /^[0-9a-f]{32}$/);
      const closeLine = `::${token}::`;
      assert.ok(lines.includes(closeLine), 'missing closing token line');

      const outsideLines = [];
      let inside = false;
      for (const line of lines) {
        if (line === stopLine) {
          inside = true;
          continue;
        }
        if (line === closeLine) {
          inside = false;
          continue;
        }
        if (!inside && line.length > 0) {
          outsideLines.push(line);
        }
      }

      for (const line of outsideLines) {
        assert.equal(line.startsWith('::'), false, `unexpected command outside token block: ${line}`);
      }
    });
  });

  describe('publish subcommand', () => {
    function setupPublishInputs(edits, taskId = 'task-pub-1') {
      const editsFile = path.join(fx.workRoot, `${taskId}_edits.json`);
      fs.writeFileSync(editsFile, JSON.stringify(edits), 'utf8');
      const editsSha = canonicalEditsSha(edits);

      const prepOut = path.join(fx.workRoot, `${taskId}_prep`);
      const prepRes = runCli([
        'prepare',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--task-id',
        taskId,
        '--base-sha',
        fx.baseSha,
        '--out',
        prepOut,
      ]);
      assert.equal(prepRes.status, 0, prepRes.stderr);
      const patchSha = fs.readFileSync(path.join(prepOut, 'patch_sha256.txt'), 'utf8').trim();

      const jobJsonFile = path.join(fx.workRoot, `${taskId}_job.json`);
      fs.writeFileSync(jobJsonFile, makeValidTestJobJson({ runId: 101, runAttempt: 1, headSha: fx.baseSha }), 'utf8');

      const logFile = path.join(fx.workRoot, `${taskId}_test.log`);
      fs.writeFileSync(logFile, 'test log output\n', 'utf8');

      return { editsFile, editsSha, patchSha, jobJsonFile, logFile };
    }

    it('writes pr_body.md with real counts and the actual round', () => {
      const taskId = 'task-prbody-1';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      fs.writeFileSync(path.join(path.dirname(logFile), 'summary.json'), JSON.stringify({ verdict: 'pass', exit_code: 0, tests_ran: 7, attested: true, log_tail: 'SECRET-LOG-LINE' }));
      const outDir = path.join(fx.workRoot, 'pub_out_prbody');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--test-job-name',
        'test',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      const body = fs.readFileSync(path.join(outDir, 'pr_body.md'), 'utf8');
      assert.ok(body.includes('- Tests ran: 7'));
      assert.ok(body.includes('- Verdict: pass'));
      assert.ok(body.includes('Repair rounds used: 1 of 3'));
      assert.ok(body.includes('bs/task-prbody-1'));
      assert.ok(!body.includes('SECRET-LOG-LINE'));
      assert.match(body, /`(tests|scripts|docs)\//);
    });

    it('writes no pr_body.md when there is no test summary', () => {
      const taskId = 'task-prbody-2';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_prbody2');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--test-job-name',
        'test',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.existsSync(path.join(outDir, 'pr_body.md')), false);
    });

    it('publishes bs/<task-id> on valid job JSON without altering origin main', () => {
      const taskId = 'task-ok-1';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_ok');

      const originMainBefore = runGit(fx.bareDir, ['rev-parse', 'refs/heads/main']);

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'yes');

      const resultObj = JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'));
      assert.deepEqual(Object.keys(resultObj).sort(), [
        'branch',
        'diff_stat',
        'edits_sha256',
        'log_sha256',
        'patch_sha256',
        'tests_exit_code',
      ]);
      assert.equal(resultObj.branch, `bs/${taskId}`);
      assert.equal(resultObj.tests_exit_code, 0);

      const originMainAfter = runGit(fx.bareDir, ['rev-parse', 'refs/heads/main']);
      assert.equal(originMainAfter, originMainBefore);

      const branchSha = runGit(fx.bareDir, ['rev-parse', `refs/heads/bs/${taskId}`]);
      assert.match(branchSha, /^[0-9a-f]{40}$/);
      assert.notEqual(branchSha, originMainBefore);

      const noteInBranch = execFileSync('git', ['show', `refs/heads/bs/${taskId}:docs/note.md`], {
        cwd: fx.bareDir,
        encoding: 'utf8',
      });
      assert.match(noteInBranch, /Updated by coder\./);
    });

    it('source head binding: (i) matching --source-head-sha publishes', () => {
      const sourceHead = 'a'.repeat(40);
      const taskId = 'task-src-head-match';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_src_head_match');

      const jobObj = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobObj.head_sha = sourceHead;
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobObj));

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--source-head-sha',
        sourceHead,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'yes');
    });

    it('source head binding: (ii) job head equal to checkout but different --source-head-sha is rejected', () => {
      const sourceHead = 'a'.repeat(40);
      const taskId = 'task-src-head-mismatch-flag';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_src_head_mismatch_flag');

      const jobObj = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobObj.head_sha = fx.baseSha;
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobObj));

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--source-head-sha',
        sourceHead,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'no');
      const resultObj = JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'));
      assert.equal(resultObj.rejection_reason, 'head_sha_mismatch');
    });

    it('source head binding: (iii) job head differing from checkout without --source-head-sha is rejected', () => {
      const sourceHead = 'a'.repeat(40);
      const taskId = 'task-src-head-no-flag';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_src_head_no_flag');

      const jobObj = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobObj.head_sha = sourceHead;
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobObj));

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'no');
      const resultObj = JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'));
      assert.equal(resultObj.rejection_reason, 'head_sha_mismatch');
    });

    it('does not push when job JSON fails any condition, and ignores forged files/logs', () => {
      const baseCases = [
        ['conclusion failure', (j) => { j.conclusion = 'failure'; }],
        ['conclusion cancelled', (j) => { j.conclusion = 'cancelled'; }],
        ['conclusion skipped', (j) => { j.conclusion = 'skipped'; }],
        ['status in_progress', (j) => { j.status = 'in_progress'; }],
        ['wrong name build', (j) => { j.name = 'build'; }],
        ['wrong run_id', (j) => { j.run_id = 999; }],
        ['wrong run_attempt', (j) => { j.run_attempt = 2; }],
        ['wrong head_sha', (j) => { j.head_sha = '0'.repeat(40); }],
        [
          'sandbox step conclusion failure',
          (j) => { j.steps[1].conclusion = 'failure'; },
        ],
        [
          'missing sandbox step',
          (j) => { j.steps = [{ name: 'Checkout', status: 'completed', conclusion: 'success' }]; },
        ],
        [
          'step with conclusion failure elsewhere',
          (j) => { j.steps.push({ name: 'Lint', status: 'completed', conclusion: 'failure' }); },
        ],
      ];

      for (const [label, mutate] of baseCases) {
        const taskId = `task-no-${label.replace(/[^a-z0-9]/gi, '_')}`;
        const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
        const jobObj = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
        mutate(jobObj);
        fs.writeFileSync(jobJsonFile, JSON.stringify(jobObj), 'utf8');

        // Forged artifacts in outDir and log claiming Ran 5 tests OK
        const outDir = path.join(fx.workRoot, `out_${taskId}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'test_exit_code.txt'), '0\n', 'utf8');
        fs.writeFileSync(logFile, 'Ran 5 tests OK\n', 'utf8');

        const res = runCli([
          'publish',
          '--repo',
          fx.cloneDir,
          '--edits',
          editsFile,
          '--edits-sha256',
          editsSha,
          '--patch-sha256',
          patchSha,
          '--base-sha',
          fx.baseSha,
          '--task-id',
          taskId,
          '--run-id',
          '101',
          '--run-attempt',
          '1',
          '--test-job-json',
          jobJsonFile,
          '--test-log',
          logFile,
          '--out',
          outDir,
        ]);

        assert.equal(res.status, 0, `case ${label}: ${res.stderr}`);
        assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'no', label);
        const resultObj = JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'));
        assert.equal(resultObj.tests_exit_code, 1, label);
        assert.equal(typeof resultObj.rejection_reason, 'string', label);
        assert.ok(resultObj.rejection_reason.length > 0, label);

        const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/'], {
          cwd: fx.bareDir,
          encoding: 'utf8',
        });
        assert.equal(refs.includes(`refs/heads/bs/${taskId}`), false, `branch pushed on ${label}`);
      }

      // Malformed JSON case
      const taskIdMalformed = 'task-malformed-json';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(
        makePassingEdits(),
        taskIdMalformed
      );
      fs.writeFileSync(jobJsonFile, '{not valid json', 'utf8');
      const outDir = path.join(fx.workRoot, 'out_malformed');
      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskIdMalformed,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);
      assert.equal(res.status, 0);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'no');
    });

    it('exits 3 when edits file is tampered', () => {
      const taskId = 'task-tampered-edits';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const tampered = makePassingEdits();
      tampered[0].newText += '\n# tampered';
      fs.writeFileSync(editsFile, JSON.stringify(tampered), 'utf8');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        path.join(fx.workRoot, 'out_tampered'),
      ]);

      assert.equal(res.status, 3);
    });

    it('exits 3 and pushes nothing when --patch-sha256 is for a different patch', () => {
      const taskId = 'task-diff-patch';
      const { editsFile, editsSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const otherSha = sha256Hex('different patch content');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        otherSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        path.join(fx.workRoot, 'out_diff_patch'),
      ]);

      assert.equal(res.status, 3);
      const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/'], {
        cwd: fx.bareDir,
        encoding: 'utf8',
      });
      assert.equal(refs.includes(`refs/heads/bs/${taskId}`), false);
    });

    it('exits 8 on base mismatch during publish', () => {
      const taskId = 'task-pub-base';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        '1'.repeat(40),
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        path.join(fx.workRoot, 'out_pub_base'),
      ]);

      assert.equal(res.status, 8);
    });

    it('exits 7 on second publish for the same task', () => {
      const taskId = 'task-dup-pub';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'out_dup');

      const first = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);
      assert.equal(first.status, 0);

      // Reset clone working tree/branch back to clean main at baseSha for second attempt
      runGit(fx.cloneDir, ['checkout', 'main']);
      runGit(fx.cloneDir, ['reset', '--hard', fx.baseSha]);

      const second = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(second.status, 7);
    });

    it('exits 2 on unknown flag or invalid task id', () => {
      const taskId = 'task-flag-check';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);

      const unknownFlagRes = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        path.join(fx.workRoot, 'out_unk'),
        '--bogus-flag',
        '1',
      ]);
      assert.equal(unknownFlagRes.status, 2);

      const badTaskIdRes = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        'invalid/task!id',
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        path.join(fx.workRoot, 'out_badid'),
      ]);
      assert.equal(badTaskIdRes.status, 2);
    });

    it('accepts --test-job-name test-r2 when the job record is named test-r2', () => {
      const taskId = 'task-jn-1';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const jobData = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobData.name = 'test-r2';
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobData, null, 2), 'utf8');
      const outDir = path.join(fx.workRoot, 'pub_out_jn1');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--test-job-name',
        'test-r2',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'yes');
    });

    it('pr_body.md reports round 2 and real tests_ran when published from test-r2', () => {
      const taskId = 'task-prbody-r2';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const jobData = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobData.name = 'test-r2';
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobData, null, 2), 'utf8');
      const outDir = path.join(fx.workRoot, 'pub_out_prbody_r2');

      fs.writeFileSync(
        path.join(path.dirname(logFile), 'summary.json'),
        JSON.stringify({ verdict: 'pass', exit_code: 0, tests_ran: 12, attested: true, log_tail: 'x' }),
        'utf8'
      );

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--test-job-name',
        'test-r2',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      const body = fs.readFileSync(path.join(outDir, 'pr_body.md'), 'utf8');
      assert.ok(body.includes('Repair rounds used: 2 of 3'));
      assert.ok(body.includes('- Tests ran: 12'));
    });

    it('rejects a job record named test-r2 when no --test-job-name is given', () => {
      const taskId = 'task-jn-2';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const jobData = JSON.parse(fs.readFileSync(jobJsonFile, 'utf8'));
      jobData.name = 'test-r2';
      fs.writeFileSync(jobJsonFile, JSON.stringify(jobData, null, 2), 'utf8');
      const outDir = path.join(fx.workRoot, 'pub_out_jn2');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(outDir, 'published.txt'), 'utf8').trim(), 'no');
      const resultObj = JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'));
      assert.equal(resultObj.rejection_reason, 'job_name_not_test');
    });

    it('exits 2 on an invalid --test-job-name', () => {
      const taskId = 'task-jn-3';
      const { editsFile, editsSha, patchSha, jobJsonFile, logFile } = setupPublishInputs(makePassingEdits(), taskId);
      const outDir = path.join(fx.workRoot, 'pub_out_jn3');

      const res = runCli([
        'publish',
        '--repo',
        fx.cloneDir,
        '--edits',
        editsFile,
        '--edits-sha256',
        editsSha,
        '--patch-sha256',
        patchSha,
        '--base-sha',
        fx.baseSha,
        '--task-id',
        taskId,
        '--run-id',
        '101',
        '--run-attempt',
        '1',
        '--test-job-json',
        jobJsonFile,
        '--test-log',
        logFile,
        '--test-job-name',
        'test-r4',
        '--out',
        outDir,
      ]);

      assert.equal(res.status, 2);
    });
  });
});
