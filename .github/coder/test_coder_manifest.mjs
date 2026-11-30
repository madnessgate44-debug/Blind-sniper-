import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';

import {
  buildSandboxArgv,
  runSandboxed,
  enumerateBaseline,
} from './coder_sandbox.js';

const SAMPLE_DIGEST = `registry.example.com/py-runner@sha256:${'a'.repeat(64)}`;

const tempDirs = [];

function createTempRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coder-manifest-repo-'));
  tempDirs.push(dir);
  const testsDir = path.join(dir, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, '__init__.py'), '', 'utf8');
  for (const [name, body] of Object.entries(files)) {
    const fullPath = path.join(testsDir, name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, body, 'utf8');
  }
  return dir;
}

test.after(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeProc({ stdoutLines = [], stderrLines = [], exitCode = 0 } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {};
  proc.stdin = {
    write: () => {},
    end: () => {},
    destroy: () => {},
    on: () => {},
  };

  setImmediate(() => {
    for (const line of stderrLines) {
      proc.stderr.emit('data', Buffer.from(`${line}\n`, 'utf8'));
    }
    for (const line of stdoutLines) {
      proc.stdout.emit('data', Buffer.from(`${line}\n`, 'utf8'));
    }
    proc.emit('close', exitCode, null);
  });

  return proc;
}

function findConsecutivePair(arr, first, second) {
  for (let i = 0; i < arr.length - 1; i += 1) {
    if (arr[i] === first && arr[i + 1] === second) {
      return i;
    }
  }
  return -1;
}

test('1) buildSandboxArgv docker and bwrap manifest options and validation', () => {
  const { args: dockerArgs } = buildSandboxArgv({
    backend: 'docker',
    harnessDir: '/tmp/h',
    treeDir: '/tmp/t',
    manifestDir: '/tmp/m',
    name: 'n1',
    image: SAMPLE_DIGEST,
  });

  const harnessMount = 'type=bind,src=/tmp/h,dst=/harness,readonly';
  const manifestMount = 'type=bind,src=/tmp/m,dst=/manifest,readonly';
  const hIdx = dockerArgs.indexOf(harnessMount);
  assert.notEqual(hIdx, -1, 'expected harness mount in docker argv');
  assert.equal(
    dockerArgs[hIdx + 2],
    manifestMount,
    'expected --mount manifest mount immediately after harness mount (with --mount flag between)',
  );

  const bmIdx = dockerArgs.indexOf('--baseline-manifest');
  assert.notEqual(bmIdx, -1, 'expected --baseline-manifest in docker tail');
  assert.equal(dockerArgs[bmIdx + 1], '/manifest/manifest.json');

  const { args: enumArgs } = buildSandboxArgv({
    backend: 'docker',
    harnessDir: '/tmp/h',
    treeDir: '/tmp/t',
    name: 'n1',
    image: SAMPLE_DIGEST,
    mode: 'enumerate',
  });
  assert.ok(
    enumArgs.includes('--enumerate-only'),
    'expected --enumerate-only in enumerate mode tail',
  );
  assert.ok(
    !enumArgs.includes('--baseline-manifest'),
    'did not expect --baseline-manifest in enumerate mode tail',
  );

  assert.throws(() =>
    buildSandboxArgv({
      backend: 'docker',
      harnessDir: '/tmp/h',
      treeDir: '/tmp/t',
      manifestDir: '/tmp/m',
      name: 'n1',
      image: SAMPLE_DIGEST,
      mode: 'enumerate',
    }),
  );

  assert.throws(() =>
    buildSandboxArgv({
      backend: 'docker',
      harnessDir: '/tmp/h',
      treeDir: '/tmp/t',
      manifestDir: '/tmp/m',
      name: 'n1',
      image: SAMPLE_DIGEST,
      mode: 'bogus',
    }),
  );

  assert.throws(
    () =>
      buildSandboxArgv({
        backend: 'docker',
        harnessDir: '/tmp/h',
        treeDir: '/tmp/t',
        manifestDir: 'relative/manifest',
        name: 'n1',
        image: SAMPLE_DIGEST,
      }),
    /Invalid manifestDir/,
  );

  assert.throws(
    () =>
      buildSandboxArgv({
        backend: 'docker',
        harnessDir: '/tmp/h',
        treeDir: '/tmp/t',
        manifestDir: '/tmp/has,comma',
        name: 'n1',
        image: SAMPLE_DIGEST,
      }),
    /Invalid manifestDir/,
  );

  const { args: bwrapArgs } = buildSandboxArgv({
    backend: 'bwrap',
    harnessDir: '/tmp/h',
    treeDir: '/tmp/t',
    manifestDir: '/tmp/m',
    name: 'n1',
  });
  const roBindIdx = findConsecutivePair(bwrapArgs, '--ro-bind', '/tmp/m');
  assert.notEqual(roBindIdx, -1, 'expected --ro-bind /tmp/m in bwrap args');
  assert.equal(bwrapArgs[roBindIdx + 2], '/manifest');
});

test('2) enumerateBaseline with fake spawn across manifest cases', async () => {
  const repoDir = createTempRepo({
    'test_sample.py': 'def test_ok():\n    assert True\n',
  });

  const cases = [
    {
      name: 'valid single manifest line',
      stdoutLines: [
        'BS_MANIFEST {"version":1,"ids":["a.B.test_x","a.B.test_y"],"errors":[]}',
      ],
      stderrLines: ['collecting ...'],
      exitCode: 0,
      assertFn: (res) => {
        assert.equal(res.ok, true);
        assert.deepEqual(res.ids, ['a.B.test_x', 'a.B.test_y']);
      },
    },
    {
      name: 'no manifest line',
      stdoutLines: ['no manifest here'],
      stderrLines: ['err'],
      exitCode: 0,
      assertFn: (res) => {
        assert.equal(res.ok, false);
      },
    },
    {
      name: 'two manifest lines',
      stdoutLines: [
        'BS_MANIFEST {"version":1,"ids":["a.B.test_x"],"errors":[]}',
        'BS_MANIFEST {"version":1,"ids":["a.B.test_y"],"errors":[]}',
      ],
      stderrLines: ['err'],
      exitCode: 0,
      assertFn: (res) => {
        assert.equal(res.ok, false);
      },
    },
    {
      name: 'errors non-empty',
      stdoutLines: [
        'BS_MANIFEST {"version":1,"ids":["a.B.test_x"],"errors":["boom"]}',
      ],
      stderrLines: ['err'],
      exitCode: 0,
      assertFn: (res) => {
        assert.equal(res.ok, false);
      },
    },
    {
      name: 'exit code 1 with valid line',
      stdoutLines: [
        'BS_MANIFEST {"version":1,"ids":["a.B.test_x"],"errors":[]}',
      ],
      stderrLines: ['err'],
      exitCode: 1,
      assertFn: (res) => {
        assert.equal(res.ok, false);
      },
    },
    {
      name: 'empty ids with no errors is a valid empty baseline',
      stdoutLines: ['BS_MANIFEST {"version":1,"ids":[],"errors":[]}'],
      stderrLines: ['err'],
      exitCode: 0,
      assertFn: (res) => {
        assert.equal(res.ok, true);
        assert.deepEqual(res.ids, []);
      },
    },
  ];

  for (const c of cases) {
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'docker' && args[0] === 'kill') {
        assert.fail('docker kill should not be called when not timed out');
      }
      return makeFakeProc({
        stdoutLines: c.stdoutLines,
        stderrLines: c.stderrLines,
        exitCode: c.exitCode,
      });
    };

    const result = await enumerateBaseline({
      backend: 'docker',
      image: SAMPLE_DIGEST,
      repoDir,
      spawnImpl: fakeSpawn,
    });

    assert.ok(calls.length >= 1, `expected spawn call for ${c.name}`);
    assert.equal(calls[0].cmd, 'docker');
    c.assertFn(result);
  }
});

test('3) runSandboxed with fake spawn verifies manifest mount and attestation verdicts', async () => {
  const repoDir = createTempRepo({
    'test_sample.py': 'def test_x():\n    assert True\n',
  });
  const manifestIds = ['a.B.test_x'];

  function extractManifestSrc(args) {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--mount' && typeof args[i + 1] === 'string') {
        const mountSpec = args[i + 1];
        if (mountSpec.endsWith('dst=/manifest,readonly')) {
          const parts = mountSpec.split(',');
          const srcPart = parts.find((p) => p.startsWith('src='));
          if (srcPart) {
            return srcPart.slice('src='.length);
          }
        }
      }
    }
    return null;
  }

  const scenarios = [
    {
      attest:
        'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"skipped":0,"not_a_test":0,"manifest":false,"missing":0,"added":0,"results":[]}',
      exitCode: 0,
      expectedVerdict: 'fail',
    },
    {
      attest:
        'BS_ATTEST {"version":1,"verdict":"pass","expected":1,"ok":1,"skipped":0,"not_a_test":0,"manifest":true,"missing":0,"added":0,"results":[]}',
      exitCode: 0,
      expectedVerdict: 'pass',
    },
    {
      attest:
        'BS_ATTEST {"version":1,"verdict":"fail","expected":1,"ok":1,"skipped":0,"not_a_test":0,"manifest":true,"missing":2,"added":0,"results":[]}',
      exitCode: 0,
      expectedVerdict: 'fail',
    },
  ];

  for (const sc of scenarios) {
    let observedManifestData = null;
    let sawBaselineFlag = false;

    const fakeSpawn = (cmd, args, opts) => {
      void cmd;
      void opts;
      sawBaselineFlag = args.includes('--baseline-manifest');
      const manifestDir = extractManifestSrc(args);
      assert.ok(manifestDir, 'expected mounted manifest directory in argv');
      const raw = fs.readFileSync(
        path.join(manifestDir, 'manifest.json'),
        'utf8',
      );
      observedManifestData = JSON.parse(raw);
      const dirMode = fs.statSync(manifestDir).mode & 0o777;
      assert.equal(dirMode & 0o055, 0o055, 'manifest dir must be readable and traversable by the sandbox user');
      const fileMode = fs.statSync(path.join(manifestDir, 'manifest.json')).mode & 0o777;
      assert.equal(fileMode & 0o044, 0o044, 'manifest.json must be readable by the sandbox user');

      return makeFakeProc({
        stdoutLines: [sc.attest],
        stderrLines: ['running'],
        exitCode: sc.exitCode,
      });
    };

    const res = await runSandboxed({
      backend: 'docker',
      image: SAMPLE_DIGEST,
      repoDir,
      manifestIds,
      spawnImpl: fakeSpawn,
      dockerExec: async () => ({ status: 0, stdout: '', stderr: '' }),
      cleanupSleep: () => {},
    });

    assert.equal(sawBaselineFlag, true);
    assert.deepEqual(observedManifestData.ids, manifestIds);
    assert.equal(res.verdict, sc.expectedVerdict);
  }
});

const bwrapCheck = spawnSync('bwrap', ['--version'], { stdio: 'ignore' });
const hasRunnableBwrap = !bwrapCheck.error && bwrapCheck.status === 0;

test(
  '4) real bwrap end to end enumerateBaseline and runSandboxed manifest checks',
  { skip: hasRunnableBwrap ? false : 'bwrap is not runnable in this environment' },
  async () => {
    const repoDir = createTempRepo({
      'test_a.py': [
        'import unittest',
        '',
        'class A(unittest.TestCase):',
        '    def test_one(self):',
        '        self.assertTrue(True)',
        '    def test_two(self):',
        '        self.assertTrue(True)',
        '',
      ].join('\n'),
    });

    const enumerated = await enumerateBaseline({
      backend: 'bwrap',
      repoDir,
    });
    assert.equal(enumerated.ok, true);
    assert.ok(
      enumerated.ids.some((id) => id.includes('test_a.A.test_one')),
      `expected test_a.A.test_one in ${JSON.stringify(enumerated.ids)}`,
    );
    assert.ok(
      enumerated.ids.some((id) => id.includes('test_a.A.test_two')),
      `expected test_a.A.test_two in ${JSON.stringify(enumerated.ids)}`,
    );

    const testAPath = path.join(repoDir, 'tests', 'test_a.py');
    fs.writeFileSync(
      testAPath,
      [
        'import unittest',
        '',
        'class A(unittest.TestCase):',
        '    def test_one(self):',
        '        self.assertTrue(True)',
        '',
      ].join(
        '\n',
      ),
      'utf8',
    );

    const missingRun = await runSandboxed({
      backend: 'bwrap',
      repoDir,
      manifestIds: enumerated.ids,
    });
    assert.equal(missingRun.verdict, 'fail');

    fs.writeFileSync(
      testAPath,
      [
        'import unittest',
        '',
        'class A(unittest.TestCase):',
        '    def test_one(self):',
        '        self.assertTrue(True)',
        '    def test_two(self):',
        '        self.assertTrue(True)',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'test_b.py'),
      [
        'import unittest',
        '',
        'class B(unittest.TestCase):',
        '    def test_added(self):',
        '        self.assertTrue(True)',
        '',
      ].join('\n'),
      'utf8',
    );

    const addedRun = await runSandboxed({
      backend: 'bwrap',
      repoDir,
      manifestIds: enumerated.ids,
    });
    assert.equal(addedRun.verdict, 'pass');
  },
);
