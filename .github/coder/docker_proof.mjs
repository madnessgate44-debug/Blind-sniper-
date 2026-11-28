import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE;
if (!SANDBOX_IMAGE) {
  console.error('SANDBOX_IMAGE must be set');
  process.exit(2);
}

const CLI_PATH = path.resolve(process.cwd(), '.github/coder/coder_ci.mjs');
const tempRoots = [];

function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout;
}

function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function readVerdict(outDir) {
  const verdictPath = path.join(outDir, 'test_verdict.txt');
  if (!fs.existsSync(verdictPath)) {
    return null;
  }
  return fs.readFileSync(verdictPath, 'utf8').trim();
}

function prepareRepoAndPatch(fixtureSpec) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-docker-proof-'));
  tempRoots.push(rootDir);

  const repoDir = path.join(rootDir, 'repo');
  const outDir = path.join(rootDir, 'out');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.name', 'Proof Runner']);
  runGit(repoDir, ['config', 'user.email', 'proof@example.invalid']);

  const testsDir = path.join(repoDir, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '.gitkeep'), '', 'utf8');

  runGit(repoDir, ['add', 'tests/.gitkeep']);
  runGit(repoDir, ['commit', '-m', 'init']);

  const targetRel = fixtureSpec.targetRel || 'tests/test_fx.py';
  const targetAbs = path.join(repoDir, targetRel);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.writeFileSync(targetAbs, fixtureSpec.fileContent, 'utf8');

  runGit(repoDir, ['add', '-N', targetRel]);
  const patchText = runGit(repoDir, ['diff']);
  const patchFile = path.join(rootDir, 'change.patch');
  fs.writeFileSync(patchFile, patchText, 'utf8');

  runGit(repoDir, ['rm', '-f', '--cached', targetRel]);
  fs.rmSync(targetAbs, { force: true });

  const actualSha = sha256Hex(patchText);
  const sha = fixtureSpec.overrideSha ?? actualSha;

  return { repoDir, outDir, patchFile, sha };
}

function assertCommandInjectionStdout(stdout) {
  const lines = stdout.split(/\r?\n/);
  const stopPrefix = '::stop-commands::';
  const firstStopIdx = lines.findIndex((l) => l.startsWith(stopPrefix));
  assert.ok(firstStopIdx >= 0, 'expected a ::stop-commands:: line in stdout');

  const stopLine = lines[firstStopIdx];
  const token = stopLine.slice(stopPrefix.length).trim();
  assert.ok(token.length > 0, 'expected non-empty stop-commands token');

  const closeLine = `::${token}::`;
  let closeIdx = -1;
  for (let i = lines.length - 1; i > firstStopIdx; i -= 1) {
    if (lines[i].trim() === closeLine) {
      closeIdx = i;
      break;
    }
  }
  assert.ok(closeIdx > firstStopIdx, `expected matching closing line ${closeLine} in stdout`);

  const injectedLiterals = [
    '::error::injected',
    '::set-output name=x::y',
    '::add-mask::abc',
    '::stop-commands::abcd',
  ];

  for (let i = firstStopIdx + 1; i < closeIdx; i += 1) {
    const line = lines[i];
    if (line.startsWith('::')) {
      assert.ok(
        injectedLiterals.includes(line.trim()),
        `unexpected workflow command inside stop-commands region: ${line}`
      );
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (i === firstStopIdx || i === closeIdx) {
      continue;
    }
    if (i > firstStopIdx && i < closeIdx) {
      continue;
    }
    const line = lines[i];
    assert.ok(
      !line.startsWith('::'),
      `unexpected '::' command line outside stop-commands wrapper at line ${i + 1}: ${line}`
    );
  }
}

const fixtures = [
  {
    name: 'pass',
    fileContent: `import unittest

class TestPass(unittest.TestCase):
    def test_one_plus_one(self):
        self.assertEqual(1 + 1, 2)
`,
    verify(res, verdict) {
      assert.equal(res.status, 0);
      assert.equal(verdict, 'pass');
    },
  },
  {
    name: 'fail',
    fileContent: `import unittest

class TestFail(unittest.TestCase):
    def test_one_eq_two(self):
        self.assertEqual(1, 2)
`,
    verify(res, verdict) {
      assert.equal(res.status, 1);
      assert.equal(verdict, 'fail');
    },
  },
  {
    name: 'no_tests',
    fileContent: `import unittest

class HelperWithoutTests(unittest.TestCase):
    def helper(self):
        return 42
`,
    verify(res, verdict) {
      assert.equal(res.status, 1);
      assert.equal(verdict, 'no_tests');
    },
  },
  {
    name: 'fake_exit',
    fileContent: `import os
import sys

sys.stdout.write("Ran 1 test in 0.001s\\nOK\\n")
sys.stdout.flush()
os._exit(0)
`,
    verify(res, verdict) {
      assert.notEqual(res.status, 0);
      assert.notEqual(verdict, 'pass');
    },
  },
  {
    name: 'isolation',
    fileContent: `import os
import socket
import unittest

class TestIsolation(unittest.TestCase):
    def test_filesystem_readonly(self):
        with self.assertRaises(OSError):
            with open('/etc/bs_probe', 'w') as fh:
                fh.write('probe')

    def test_network_disabled(self):
        with self.assertRaises(OSError):
            socket.create_connection(('1.1.1.1', 53), timeout=3)

    def test_sensitive_env_absent(self):
        forbidden = [
            'GITHUB_TOKEN',
            'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
            'ACTIONS_ID_TOKEN_REQUEST_URL',
            'GH_READ_TOKEN',
            'GEMINI_API_KEY',
        ]
        for key in forbidden:
            self.assertNotIn(key, os.environ)

    def test_non_root_uid(self):
        self.assertNotEqual(os.getuid(), 0)
`,
    verify(res, verdict) {
      assert.equal(res.status, 0);
      assert.equal(verdict, 'pass');
    },
  },
  {
    name: 'command_injection',
    fileContent: `import unittest

class TestCommandInjection(unittest.TestCase):
    def test_emit_workflow_commands(self):
        print('::error::injected')
        print('::set-output name=x::y')
        print('::add-mask::abc')
        print('::stop-commands::abcd')
        self.assertTrue(True)
`,
    verify(res, verdict) {
      assert.equal(verdict, 'pass');
      assertCommandInjectionStdout(res.stdout || '');
    },
  },
  {
    name: 'patch_hash_mismatch',
    fileContent: `import unittest

class TestHashMismatch(unittest.TestCase):
    def test_ok(self):
        self.assertTrue(True)
`,
    overrideSha: '0'.repeat(64),
    verify(res) {
      assert.equal(res.status, 3);
    },
  },
  {
    name: 'bad_path',
    targetRel: 'src/evil.py',
    fileContent: `def evil():
    return "nope"
`,
    verify(res, verdict) {
      assert.notEqual(res.status, 0);
      assert.equal(res.status, 6);
      assert.notEqual(verdict, 'pass');
    },
  },
];

let failures = 0;

try {
  for (const fx of fixtures) {
    try {
      const { repoDir, outDir, patchFile, sha } = prepareRepoAndPatch(fx);
      const res = spawnSync(
        'node',
        [
          CLI_PATH,
          'test',
          '--repo',
          repoDir,
          '--patch',
          patchFile,
          '--patch-sha256',
          sha,
          '--backend',
          'docker',
          '--image',
          SANDBOX_IMAGE,
          '--out',
          outDir,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const verdict = readVerdict(outDir);
      fx.verify(res, verdict);
      console.log(`FIXTURE ${fx.name}: ok`);
    } catch (err) {
      failures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`FIXTURE ${fx.name}: FAILED (${msg})`);
    }
  }
} finally {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const total = fixtures.length;
const passed = total - failures;
console.log(`Summary: ${passed}/${total} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);

