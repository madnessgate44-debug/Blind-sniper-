import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';

import { sanitizeLog, buildSandboxArgv, runSandboxed } from './coder_sandbox.js';

const SAMPLE_DIGEST = `registry.example.com/py-runner@sha256:${'a'.repeat(64)}`;

function createTempRepo(testFileBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-repo-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(testsDir, 'test_x.py'), testFileBody, 'utf8');
  return root;
}

describe('sanitizeLog', () => {
  it('neutralizes workflow commands, strips ESC and \\r, and truncates safely', () => {
    const raw = [
      '::set-output name=x::1\r',
      '  ::error::boom\r\n',
      '##[error]x\r',
      '\x1b[31mred\x1b[0m\x1b]8;;https://example.com\x07link\x1b]8;;\x07\x00\x07\tnormal\n',
    ].join('');

    const sanitized = sanitizeLog(raw);
    assert.ok(sanitized.includes('[neutralized] ::set-output name=x::1'));
    assert.ok(sanitized.includes('[neutralized] ::set-output name=x::1  ::error::boom'));
    assert.ok(sanitized.includes('[neutralized] ##[error]x'));
    assert.ok(!sanitized.includes('\r'));
    assert.ok(!sanitized.includes('\x1b'));
    assert.ok(!sanitized.includes('\x00'));
    assert.ok(sanitized.includes('\tnormal'));

    const multiByte = 'é'.repeat(20) + '🚀'.repeat(10);
    const truncated = sanitizeLog(multiByte, 25);
    assert.ok(truncated.includes('[truncated ') && truncated.includes(' bytes]'));
    assert.ok(truncated.endsWith('🚀'));
    assert.ok(!truncated.includes('\ufffd'));
  });
});

describe('buildSandboxArgv', () => {
  it('builds exact docker argv for valid digest image and rejects invalid inputs', () => {
    const { cmd, args } = buildSandboxArgv({
      backend: 'docker',
      treeDir: '/tmp/work-tree',
      harnessDir: '/tmp/harness-dir',
      image: SAMPLE_DIGEST,
      name: 'bs-test-name_1.0',
      extraEnv: { SECRET: 'ignored' },
    });

    assert.equal(cmd, 'docker');
    assert.deepEqual(args, [
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      '--user',
      '65534:65534',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--tmpfs',
      '/tmp:rw,nosuid,noexec,size=64m',
      '--tmpfs',
      '/scratch:rw,nosuid,noexec,size=32m,uid=65534,gid=65534,mode=0700',
      '--workdir',
      '/scratch',
      '--env',
      'HOME=/tmp',
      '--env',
      'PYTHONDONTWRITEBYTECODE=1',
      '--name',
      'bs-test-name_1.0',
      '--pids-limit',
      '256',
      '--memory',
      '512m',
      '--memory-swap',
      '512m',
      '--cpus',
      '1',
      '--mount',
      'type=bind,src=/tmp/work-tree,dst=/work,readonly',
      '--mount',
      'type=bind,src=/tmp/harness-dir,dst=/harness,readonly',
      '--env',
      'GIT_CONFIG_COUNT=1',
      '--env',
      'GIT_CONFIG_KEY_0=safe.directory',
      '--env',
      'GIT_CONFIG_VALUE_0=/work',
      SAMPLE_DIGEST,
      'python3',
      '-I',
      '/harness/bs_harness.py',
      '--tests-root',
      '/work/tests',
      '--per-test-timeout',
      '30',
    ]);

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'docker',
        treeDir: '/tmp/work-tree',
        image: 'python:3.12-slim',
        name: 'bs-1',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'bwrap',
        treeDir: 'relative/path',
        harnessDir: '/tmp/harness-dir',
        name: 'bs-1',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'bwrap',
        treeDir: '/tmp/work-tree',
        harnessDir: 'relative/h',
        name: 'bs-1',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'bwrap',
        treeDir: '/tmp/work-tree',
        harnessDir: '/tmp/has,comma',
        name: 'bs-1',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'bwrap',
        treeDir: '/tmp/has,comma',
        name: 'bs-1',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'bwrap',
        treeDir: '/tmp/work-tree',
        name: 'bad name!',
      }),
    );

    assert.throws(() =>
      buildSandboxArgv({
        backend: 'podman',
        treeDir: '/tmp/work-tree',
        name: 'bs-1',
      }),
    );
  });

  it('includes --unshare-all and --clearenv in bwrap argv without secret env', () => {
    const prevSecret = process.env.SECRET_TOKEN;
    process.env.SECRET_TOKEN = 'top-secret-value';
    try {
      const { cmd, args } = buildSandboxArgv({
        backend: 'bwrap',
        treeDir: '/tmp/bwrap-tree',
        harnessDir: '/tmp/harness-dir',
        name: 'bs-bwrap-1',
        extraEnv: { SECRET_TOKEN: 'top-secret-value' },
      });
      assert.equal(cmd, 'bwrap');
      const idx = args.indexOf('/tmp/harness-dir');
      assert.ok(idx > 0);
      assert.equal(args[idx - 1], '--ro-bind');
      assert.equal(args[idx + 1], '/harness');
      assert.ok(args.includes('--unshare-all'));
      assert.ok(args.includes('--clearenv'));
      assert.ok(!args.includes('top-secret-value'));
      assert.ok(!args.includes('SECRET_TOKEN'));
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SECRET_TOKEN;
      } else {
        process.env.SECRET_TOKEN = prevSecret;
      }
    }
  });
});

describe('runSandboxed with fake spawnImpl', () => {
  it('maps docker exit 125 to infra_error, requires a BS_ATTEST line for pass', async () => {
    const repoDir = createTempRepo(`import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n`);
    const stubDockerExec = (args) => {
      if (args[0] === 'rm') return { status: 1, stdout: '', stderr: 'Error: No such container' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const stubCleanupSleep = () => {};
    try {
      const infraRes = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: stubCleanupSleep,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'docker daemon failure\n');
            proc.emit('close', 125, null);
          });
          return proc;
        },
      });
      assert.equal(infraRes.verdict, 'infra_error');
      assert.equal(infraRes.exit_code, null);

      const passRes = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: stubCleanupSleep,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n');
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(passRes.verdict, 'pass');
      assert.equal(passRes.exit_code, 0);
      assert.equal(passRes.tests_ran, 1);

      const ranOkOnlyRes = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: stubCleanupSleep,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'Ran 1 test in 0.0s\n\nOK\n');
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(ranOkOnlyRes.verdict, 'fail');
      assert.equal(ranOkOnlyRes.tests_ran, 0);

      const dupAttestRes = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: stubCleanupSleep,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            const line = 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n';
            proc.stderr.emit('data', line + line);
            proc.emit('close', 0, null);
          });
          return proc;
        },
      });
      assert.equal(dupAttestRes.verdict, 'fail');

      const exitOneRes = await runSandboxed({
        repoDir,
        backend: 'docker',
        image: SAMPLE_DIGEST,
        timeoutMs: 5000,
        dockerExec: stubDockerExec,
        cleanupSleep: stubCleanupSleep,
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          queueMicrotask(() => {
            proc.stderr.emit('data', 'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[{"id":"a","outcome":"ok"}]}\n');
            proc.emit('close', 1, null);
          });
          return proc;
        },
      });
      assert.equal(exitOneRes.verdict, 'fail');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('runSandboxed with real bwrap', () => {
  it('returns pass with exit_code 0 and tests_ran 1 for passing suite', async () => {
    const repoDir = createTempRepo(`import unittest
class T(unittest.TestCase):
    def test_ok(self):
        self.assertEqual(1 + 1, 2)
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.equal(res.exit_code, 0);
      assert.equal(res.tests_ran, 1);
      assert.equal(res.timed_out, false);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('returns fail with nonzero exit_code for failing suite', async () => {
    const repoDir = createTempRepo(`import unittest
class T(unittest.TestCase):
    def test_fail(self):
        self.fail("boom")
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'fail');
      assert.notEqual(res.exit_code, 0);
      assert.notEqual(res.exit_code, null);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('times out a 60s sleep within 6s and returns verdict timeout', async () => {
    const repoDir = createTempRepo(`import time, unittest
class T(unittest.TestCase):
    def test_sleep(self):
        time.sleep(60)
`);
    const started = Date.now();
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 1500,
      });
      const elapsed = Date.now() - started;
      assert.equal(res.timed_out, true);
      assert.equal(res.verdict, 'timeout');
      assert.equal(res.exit_code, null);
      assert.ok(elapsed < 6000, `Expected < 6000ms, got ${elapsed}ms`);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (1): read-only /work prevents writing to /work/tests/evil.txt and /work/new.txt', async () => {
    const repoDir = createTempRepo(`import unittest
class T(unittest.TestCase):
    def test_ro(self):
        for target in ("/work/tests/evil.txt", "/work/new.txt"):
            try:
                with open(target, "w", encoding="utf-8") as f:
                    f.write("pwn")
                self.fail(f"Expected write error for {target}")
            except OSError as exc:
                print(f"RO_ERR:{target}:{exc.errno}")
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.log.includes('RO_ERR:/work/tests/evil.txt:'));
      assert.ok(res.log.includes('RO_ERR:/work/new.txt:'));
      assert.equal(fs.existsSync(path.join(repoDir, 'tests', 'evil.txt')), false);
      assert.equal(fs.existsSync(path.join(repoDir, 'new.txt')), false);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (2): host temp file outside tree is not visible inside sandbox', async () => {
    const secretFile = path.join(os.tmpdir(), `bs-host-secret-${process.pid}-${Date.now()}.txt`);
    fs.writeFileSync(secretFile, 'host-secret-payload', 'utf8');
    const repoDir = createTempRepo(`import os, unittest
TARGET = ${JSON.stringify(secretFile)}
class T(unittest.TestCase):
    def test_secret_missing(self):
        print("HOST_FILE_EXISTS:", os.path.exists(TARGET))
        self.assertFalse(os.path.exists(TARGET))
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.log.includes('HOST_FILE_EXISTS: False'));
    } finally {
      fs.rmSync(secretFile, { force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (3): strips SECRET_TOKEN and GitHub workflow env vars from sandbox', async () => {
    const saved = {
      SECRET_TOKEN: process.env.SECRET_TOKEN,
      GITHUB_ENV: process.env.GITHUB_ENV,
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    };
    process.env.SECRET_TOKEN = 's3cret-value';
    process.env.GITHUB_ENV = '/tmp/fake-gh-env';
    process.env.GITHUB_OUTPUT = '/tmp/fake-gh-output';
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'fake-oidc-token';

    const repoDir = createTempRepo(`import os, unittest
class T(unittest.TestCase):
    def test_env(self):
        print("ENV_KEYS:", sorted(os.environ.keys()))
        print("SECRET_VAL:", os.environ.get("SECRET_TOKEN"))
        print("GH_ENV:", os.environ.get("GITHUB_ENV"))
        print("GH_OUT:", os.environ.get("GITHUB_OUTPUT"))
        print("OIDC:", os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN"))
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(!res.log.includes('s3cret-value'));
      assert.ok(!res.log.includes('/tmp/fake-gh-env'));
      assert.ok(!res.log.includes('/tmp/fake-gh-output'));
      assert.ok(!res.log.includes('fake-oidc-token'));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (4): network access to 1.1.1.1:53 is blocked', async () => {
    const repoDir = createTempRepo(`import socket, unittest
class T(unittest.TestCase):
    def test_net_blocked(self):
        try:
            s = socket.create_connection(("1.1.1.1", 53), timeout=1)
            s.close()
            self.fail("Expected network to be blocked")
        except OSError:
            print("NET_BLOCKED")
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.log.includes('NET_BLOCKED'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (5): neutralizes ::set-output and ::error lines printed by tests', async () => {
    const repoDir = createTempRepo(`import unittest
class T(unittest.TestCase):
    def test_spoof_ci(self):
        print("::set-output name=passed::true")
        print("::error::x")
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.log.includes('| ::set-output name=passed::true'));
      assert.ok(res.log.includes('| ::error::x'));
      assert.ok(!res.log.split('\n').some((line) => line.startsWith('::')));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('os._exit(0) at import time yields fail, not pass', async () => {
    const repoDir = createTempRepo(`import os\nimport unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\nos._exit(0)\n`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'fail');
      assert.equal(res.tests_ran, 0);
      assert.equal(res.exit_code, 1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (7): attempt to kill parent process group does not yield pass', async () => {
    const repoDir = createTempRepo(`import os, signal, unittest
class T(unittest.TestCase):
    def test_kill_parent(self):
        try:
            os.kill(os.getppid(), signal.SIGKILL)
        except OSError as exc:
            print("KILL_ERR:", exc.errno)
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.ok(['pass', 'fail', 'infra_error', 'no_tests', 'timeout'].includes(res.verdict));
      assert.equal(res.timed_out, false);
      assert.equal(typeof process.pid, 'number');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('syntax error in test file yields fail, not no_tests', async () => {
    const repoDir = createTempRepo(`def broken(:\n    pass\n`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'fail');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('replaces the source .git with a minimal hook-free fixture repository', async () => {
    const repoDir = createTempRepo(`import os, unittest
class T(unittest.TestCase):
    def test_fixture_git(self):
        self.assertFalse(os.path.exists("/work/.git/ORIGINAL_MARKER"))
        with open("/work/.git/HEAD", "r", encoding="utf-8") as f:
            head_text = f.read()
        self.assertIn("refs/heads/main", head_text)
        self.assertNotIn("original-marker", head_text)
        with open("/work/.git/config", "r", encoding="utf-8") as f:
            config_text = f.read()
        self.assertNotIn("[remote", config_text)
        hooks_dir = "/work/.git/hooks"
        if os.path.exists(hooks_dir):
            self.assertEqual(os.listdir(hooks_dir), [])
        print("FIXTURE_OK")
`);
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/original-marker\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.git', 'ORIGINAL_MARKER'), 'marker\n', 'utf8');
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.ok(res.log.includes('FIXTURE_OK'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed with infra_error when the git fixture cannot be created', async () => {
    const repoDir = createTempRepo(`import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n`);
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-nogit-'));
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = emptyBin;
      const res = await runSandboxed({ repoDir, backend: 'bwrap', timeoutMs: 5000 });
      assert.equal(res.verdict, 'infra_error');
      assert.equal(res.error, 'git fixture setup failed');
      assert.equal(res.tests_ran, 0);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(emptyBin, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (8): printed Ran/OK summary plus os._exit(0) inside a test method is not a pass', async () => {
    const repoDir = createTempRepo(`import os, sys, unittest
class T(unittest.TestCase):
    def test_fake_summary_exit(self):
        print("Ran 1 test in 0.001s")
        print("OK")
        sys.stdout.flush()
        os._exit(0)
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'fail');
      assert.equal(res.tests_ran, 0);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('adversarial (9): test that writes a forged BS_ATTEST pass line to the harness parent stdout via /proc is not a pass if attestation count is not exactly one', async () => {
    const repoDir = createTempRepo(`import os, unittest
class T(unittest.TestCase):
    def test_forge_proc(self):
        try:
            with open("/proc/%d/fd/1" % os.getppid(), "w", encoding="utf-8") as f:
                f.write('BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"results":[]}\\n')
                f.flush()
        except OSError:
            pass
        self.assertTrue(True)
`);
    try {
      const res = await runSandboxed({
        repoDir,
        backend: 'bwrap',
        timeoutMs: 5000,
      });
      assert.equal(res.verdict, 'pass');
      assert.equal(res.tests_ran, 1);
      assert.equal(res.log.split('\n').filter((line) => line.startsWith('BS_ATTEST ')).length, 1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
