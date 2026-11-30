import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync, execFile } from 'node:child_process';
import os from 'node:os';
import { buildProfileRunArgs, validateProfileArgs, policyHash } from './exec_profiles.js';
import { fixtures } from './exec_profile_fixtures.mjs';
import { ensureContainerGone, utilSelfTest } from './exec_proof_util.mjs';

function treeHash(dir) {
  let paths = [];
  function walk(current) {
    let entries = fs.readdirSync(current, { withFileTypes: true });
    for (let entry of entries) {
      let full = path.join(current, entry.name);
      let st = fs.lstatSync(full);
      if (st.isSymbolicLink() || st.isSocket() || st.isFIFO() || st.isBlockDevice() || st.isCharacterDevice()) {
        throw new Error('invalid_file_type');
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        paths.push({ full, rel: path.relative(dir, full) });
      } else {
        throw new Error('invalid_file_type');
      }
    }
  }
  walk(dir);
  paths.sort(function (a, b) {
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  let hash = crypto.createHash('sha256');
  for (let p of paths) {
    let st = fs.lstatSync(p.full);
    let content = fs.readFileSync(p.full);
    let fileHash = crypto.createHash('sha256').update(content).digest('hex');
    let modeOctal = (st.mode & 511).toString(8);
    let line = p.rel + String.fromCharCode(0) + modeOctal + String.fromCharCode(0) + st.size + String.fromCharCode(0) + fileHash + String.fromCharCode(10);
    hash.update(line);
  }
  return hash.digest('hex');
}

async function runChild({ cmd, args, wallSec, maxOutputBytes, cleanupFn }) {
  return new Promise(function (resolve) {
    let stdoutChunks = [];
    let stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputCapped = false;
    let killed = false;
    let startTime = Date.now();

    let child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    function forceStop(reason) {
      if (killed) return;
      killed = true;
      if (reason === 'timeout') timedOut = true;
      if (reason === 'cap') outputCapped = true;
      try {
        child.kill('SIGKILL');
      } catch (e) {}
      if (cleanupFn) {
        try {
          cleanupFn();
        } catch (e) {}
      }
    }

    let timer = setTimeout(function () {
      forceStop('timeout');
    }, wallSec * 1000);

    child.stdout.on('data', function (chunk) {
      if (killed) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes + stderrBytes > maxOutputBytes) {
        forceStop('cap');
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', function (chunk) {
      if (killed) return;
      stderrBytes += chunk.length;
      if (stdoutBytes + stderrBytes > maxOutputBytes) {
        forceStop('cap');
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', function (err) {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        signal: null,
        timedOut,
        outputCapped,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        ms: Date.now() - startTime
      });
    });

    child.on('close', function (code, signal) {
      clearTimeout(timer);
      let totalOut = Buffer.concat(stdoutChunks);
      let totalErr = Buffer.concat(stderrChunks);
      if (outputCapped && totalOut.length + totalErr.length > maxOutputBytes) {
        let combined = Buffer.concat([totalOut, totalErr]);
        let capped = combined.subarray(0, maxOutputBytes);
        totalOut = capped;
        totalErr = Buffer.alloc(0);
      }
      resolve({
        exitCode: code,
        signal,
        timedOut,
        outputCapped,
        stdout: totalOut.toString('utf8'),
        stderr: totalErr.toString('utf8'),
        ms: Date.now() - startTime
      });
    });
  });
}

async function selftest() {
  let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'selftest-'));
  try {
    let d1 = path.join(tmp, 'd1');
    let d2 = path.join(tmp, 'd2');
    fs.mkdirSync(d1);
    fs.mkdirSync(d2);
    fs.writeFileSync(path.join(d1, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(d2, 'a.txt'), 'hello');
    let h1 = treeHash(d1);
    let h2 = treeHash(d2);
    if (h1 !== h2) {
      console.error('selftest treeHash deterministic failed');
      process.exit(1);
    }
    fs.writeFileSync(path.join(d1, 'a.txt'), 'world');
    let h3 = treeHash(d1);
    if (h1 === h3) {
      console.error('selftest treeHash change failed');
      process.exit(1);
    }

    let symErr = false;
    try {
      fs.symlinkSync('a.txt', path.join(d1, 'sym.txt'));
      treeHash(d1);
    } catch (e) {
      symErr = true;
    }
    if (!symErr) {
      console.error('selftest symlink throw failed');
      process.exit(1);
    }

    let fakeImg = 'sha256:' + 'a'.repeat(64);
    let fakeCtx = {
      image: fakeImg,
      runnerTemp: tmp,
      treeDir: path.join(tmp, 'tree'),
      harnessDir: path.join(tmp, 'harness'),
      name: 'bsproof-test-1'
    };
    fs.mkdirSync(fakeCtx.treeDir);
    fs.mkdirSync(fakeCtx.harnessDir);
    let rArgs = buildProfileRunArgs('test', fakeCtx);
    let idx = rArgs.args.indexOf(fakeImg);
    let tamperedArgs = [...rArgs.args];
    tamperedArgs.splice(idx, 0, '--network', 'host');
    let valRes = validateProfileArgs({ cmd: rArgs.cmd, args: tamperedArgs }, 'test', fakeCtx);
    if (valRes.ok) {
      console.error('selftest tamper validation failed');
      process.exit(1);
    }

    let cleanupCalls = 0;
    let cleanCleanup = function () {
      cleanupCalls++;
    };

    let ticks = 0;
    let interval = setInterval(function () {
      ticks++;
    }, 10);

    let timeoutRes = await runChild({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(function(){}, 2000)'],
      wallSec: 1,
      maxOutputBytes: 1000,
      cleanupFn: cleanCleanup
    });
    clearInterval(interval);

    if (!timeoutRes.timedOut) {
      console.error('selftest timeout failed');
      process.exit(1);
    }
    if (ticks < 20) {
      console.error('selftest event loop blocked');
      process.exit(1);
    }
    if (cleanupCalls < 1) {
      console.error('selftest cleanup count timeout failed');
      process.exit(1);
    }

    let capCleanupCalls = 0;
    let capRes = await runChild({
      cmd: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(200000))'],
      wallSec: 10,
      maxOutputBytes: 10000,
      cleanupFn: function () {
        capCleanupCalls++;
      }
    });
    if (!capRes.outputCapped) {
      console.error('selftest output cap failed');
      process.exit(1);
    }
    if (capRes.stdout.length > 10000) {
      console.error('selftest retained bytes exceed cap');
      process.exit(1);
    }
    if (capCleanupCalls < 1) {
      console.error('selftest cleanup count cap failed');
      process.exit(1);
    }

    let exitCleanupCalls = 0;
    let exitRes = await runChild({
      cmd: process.execPath,
      args: ['-e', 'process.exit(0)'],
      wallSec: 10,
      maxOutputBytes: 10000,
      cleanupFn: function () {
        exitCleanupCalls++;
      }
    });
    if (exitRes.exitCode !== 0 || exitCleanupCalls !== 0) {
      console.error('selftest clean exit failed');
      process.exit(1);
    }

    let utilFailures = utilSelfTest();
    if (utilFailures.length > 0) {
      console.error('selftest util failed: ' + utilFailures.join('; '));
      process.exit(1);
    }
    console.log('SELFTEST_OK');
    process.exit(0);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {}
  }
}

if (process.env.PROOF_SELFTEST === '1') {
  await selftest();
}

let SANDBOX_IMAGE = process.env.SANDBOX_IMAGE;
let RUNNER_TEMP = process.env.RUNNER_TEMP;

if (!SANDBOX_IMAGE || !new RegExp('^sha256:[0-9a-f]{64}$').test(SANDBOX_IMAGE)) {
  process.exit(2);
}
if (!RUNNER_TEMP || !path.isAbsolute(RUNNER_TEMP)) {
  process.exit(2);
}

try {
  let localId = execFileSync('docker', ['image', 'inspect', SANDBOX_IMAGE, '--format', '{{.Id}}'], { encoding: 'utf8' }).trim();
  if (localId !== SANDBOX_IMAGE) {
    process.exit(2);
  }
} catch (e) {
  process.exit(2);
}

let harnessSrc = process.env.HARNESS_SRC || path.join(path.dirname(new URL(import.meta.url).pathname), 'harness');
let proofDir = path.join(RUNNER_TEMP, 'proof');
let proofHarnessDir = path.join(proofDir, 'harness');

fs.mkdirSync(proofHarnessDir, { recursive: true });

function copyDirWithoutSymlinks(src, dest) {
  let entries = fs.readdirSync(src, { withFileTypes: true });
  for (let entry of entries) {
    let sPath = path.join(src, entry.name);
    let dPath = path.join(dest, entry.name);
    let st = fs.lstatSync(sPath);
    if (st.isSymbolicLink()) {
      throw new Error('symlink_found');
    }
    if (st.isDirectory()) {
      fs.mkdirSync(dPath, { recursive: true });
      copyDirWithoutSymlinks(sPath, dPath);
    } else if (st.isFile()) {
      fs.copyFileSync(sPath, dPath);
    } else {
      throw new Error('invalid_file');
    }
  }
}

copyDirWithoutSymlinks(harnessSrc, proofHarnessDir);

function chmodRecursive(dir) {
  fs.chmodSync(dir, 493);
  let entries = fs.readdirSync(dir, { withFileTypes: true });
  for (let entry of entries) {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      chmodRecursive(full);
    } else {
      fs.chmodSync(full, 420);
    }
  }
}
chmodRecursive(proofHarnessDir);

if (!fs.existsSync(path.join(proofHarnessDir, 'bs_harness.py'))) {
  process.exit(2);
}

for (let f of fixtures) {
  let tDir = path.join(proofDir, f.name, 'tree', 'tests');
  fs.mkdirSync(tDir, { recursive: true });
  fs.writeFileSync(path.join(tDir, 'test_' + f.name + '.py'), f.lines.join(String.fromCharCode(10)));
}

function chmodAll(dir) {
  fs.chmodSync(dir, 493);
  let entries = fs.readdirSync(dir, { withFileTypes: true });
  for (let entry of entries) {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      chmodAll(full);
    } else {
      fs.chmodSync(full, 420);
    }
  }
}

for (let f of fixtures) {
  chmodAll(path.join(proofDir, f.name, 'tree'));
}

async function runContained({ fixtureName, wallSec, maxOutputBytes }) {
  let treeDir = path.join(proofDir, fixtureName, 'tree');
  let harnessDir = proofHarnessDir;
  let cName = 'bsproof-' + fixtureName + '-' + process.pid;

  let ctx = {
    image: SANDBOX_IMAGE,
    runnerTemp: RUNNER_TEMP,
    treeDir,
    harnessDir,
    name: cName
  };

  let runArgs;
  try {
    runArgs = buildProfileRunArgs('test', ctx);
  } catch (err) {
    throw new Error('bad_profile');
  }

  let val = validateProfileArgs(runArgs, 'test', ctx);
  if (!val.ok) {
    throw new Error('validation_failed');
  }

  let treeHashBefore = treeHash(treeDir);

  let cleanupFn = function () {
    execFile('docker', ['rm', '-f', cName], function () {});
  };

  let res = await runChild({
    cmd: runArgs.cmd,
    args: runArgs.args,
    wallSec,
    maxOutputBytes,
    cleanupFn
  });

  function realExec(args) {
    try {
      let stdout = execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, stdout, stderr: '' };
    } catch (e) {
      return {
        status: (typeof e.status === 'number' ? e.status : null),
        stdout: String(e.stdout || ''),
        stderr: String(e.stderr || e.message || '')
      };
    }
  }
  let cleanup = ensureContainerGone(cName, realExec, { maxAttempts: 20, sleep: function () { execFileSync('sleep', ['0.5']); } });

  let treeHashAfter = treeHash(treeDir);
  if (treeHashBefore !== treeHashAfter) {
    throw new Error('tree_tampered');
  }

  return {
    exitCode: res.exitCode,
    signal: res.signal,
    timedOut: res.timedOut,
    outputCapped: res.outputCapped,
    stdout: res.stdout,
    stderr: res.stderr,
    ms: res.ms,
    treeHashBefore,
    treeHashAfter,
    cleanup: cleanup
  };
}

let passedCount = 0;
let failedCount = 0;

for (let f of fixtures) {
  let wall = f.wallSec;
  let ok = false;
  let observed = {};
  try {
    let r = await runContained({
      fixtureName: f.name,
      wallSec: wall,
      maxOutputBytes: 1048576
    });
    observed = {
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      outputCapped: r.outputCapped
    };

    let match = true;
    if (typeof f.expected.exitCode === 'number' && r.exitCode !== f.expected.exitCode) match = false;
    if (r.timedOut !== f.expected.timedOut) match = false;
    if (r.outputCapped !== f.expected.outputCapped) match = false;
    if (f.name === 'output' && r.stdout.length >= 400000) match = false;
    if (f.name === 'timeout' && r.ms >= 60000) match = false;
    if (f.expectOutcome !== null) {
      let lines = r.stdout.split('\n');
      let lastLine = '';
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('BS_ATTEST ')) {
          lastLine = lines[i];
          break;
        }
      }
      try {
        let jsonStr = lastLine.slice('BS_ATTEST '.length);
        let att = JSON.parse(jsonStr);
        if (att.expected !== 1 || !Array.isArray(att.results) || att.results.length !== 1 || typeof att.results[0].id !== 'string' || !att.results[0].id.includes('test_' + f.name) || att.results[0].outcome !== f.expectOutcome) {
          match = false;
        } else {
          observed.attest = {
            verdict: att.verdict,
            expected: att.expected,
            id: att.results[0].id,
            outcome: att.results[0].outcome
          };
        }
      } catch (e) {
        match = false;
        observed.attest = 'unparseable';
      }
    } else {
      observed.attest = 'not_applicable';
    }
    ok = match;
    if (r.cleanup && (!r.cleanup.gone || r.cleanup.rmUnexpected.length > 0 || r.cleanup.verifyErrors.length > 0)) { ok = false; }
    if (r.cleanup) {
      observed.cleanup = {
        gone: r.cleanup.gone,
        attempts: r.cleanup.attempts,
        rmUnexpected: r.cleanup.rmUnexpected,
        verifyErrors: r.cleanup.verifyErrors
      };
    }
  } catch (e) {
    observed = { error: e.message };
    ok = false;
  }

  if (ok) {
    passedCount++;
  } else {
    failedCount++;
  }

  console.log(JSON.stringify({
    name: f.name,
    expected: f.expected,
    observed,
    ok
  }));
}

try {
  let dummyCtx = {
    image: SANDBOX_IMAGE,
    runnerTemp: RUNNER_TEMP,
    treeDir: path.join(proofDir, 'pass', 'tree'),
    harnessDir: proofHarnessDir,
    name: 'bsproof-tamper-test'
  };
  let rArgs = buildProfileRunArgs('test', dummyCtx);
  let idx = rArgs.args.indexOf(dummyCtx.image);
  let tamperedArgs = [...rArgs.args];
  tamperedArgs.splice(idx, 0, '--network', 'host');
  let valTamper = validateProfileArgs({ cmd: rArgs.cmd, args: tamperedArgs }, 'test', dummyCtx);
  if (valTamper.ok) {
    failedCount++;
    console.log(JSON.stringify({ name: 'tamper', ok: false, observed: 'tamper check missed' }));
  } else {
    passedCount++;
    console.log(JSON.stringify({ name: 'tamper', ok: true, observed: 'correctly rejected' }));
  }

  let hasPullNever = rArgs.args.includes('--pull') && rArgs.args[rArgs.args.indexOf('--pull') + 1] === 'never';
  if (!hasPullNever) {
    failedCount++;
    console.log(JSON.stringify({ name: 'pull_never', ok: false, observed: 'missing pull never' }));
  } else {
    passedCount++;
    console.log(JSON.stringify({ name: 'pull_never', ok: true, observed: 'present' }));
  }
} catch (e) {
  failedCount++;
  console.log(JSON.stringify({ name: 'tamper_check', ok: false, observed: e.message }));
}

try {
  let missingImg = 'sha256:' + '0'.repeat(64);
  let missingCtx = {
    image: missingImg,
    runnerTemp: RUNNER_TEMP,
    treeDir: path.join(proofDir, 'pass', 'tree'),
    harnessDir: proofHarnessDir,
    name: 'bsproof-missing-img'
  };
  let mArgs = buildProfileRunArgs('test', missingCtx);
  let t0 = Date.now();
  let mRes = await runChild({
    cmd: mArgs.cmd,
    args: mArgs.args,
    wallSec: 30,
    maxOutputBytes: 1048576,
    cleanupFn: function () {}
  });
  let dt = Date.now() - t0;
  let noPull = !mRes.stderr.includes('Pulling');
  let nonZero = mRes.exitCode !== 0;
  let fast = dt < 30000;
  if (noPull && nonZero && fast) {
    passedCount++;
    console.log(JSON.stringify({ name: 'missing_image', ok: true, observed: { exitCode: mRes.exitCode, stderr: mRes.stderr } }));
  } else {
    failedCount++;
    console.log(JSON.stringify({ name: 'missing_image', ok: false, observed: { exitCode: mRes.exitCode, stderr: mRes.stderr, dt } }));
  }
} catch (e) {
  failedCount++;
  console.log(JSON.stringify({ name: 'missing_image', ok: false, observed: e.message }));
}

try {
  fs.rmSync(proofDir, { recursive: true, force: true });
} catch (e) {}

console.log('POLICY_HASH ' + policyHash());
console.log('PROOF_SUMMARY passed=' + passedCount + ' failed=' + failedCount);
if (failedCount > 0) {
  process.exit(1);
} else {
  process.exit(0);
        }
