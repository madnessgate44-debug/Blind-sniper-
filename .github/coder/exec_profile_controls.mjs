import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { ISOLATION_ARGS } from './exec_profiles.js';
import { ensureContainerGone, parseLastJsonLine as parseLastJson } from './exec_proof_util.mjs';

const IMAGE = process.env.SANDBOX_IMAGE;
const RUNNER_TEMP = process.env.RUNNER_TEMP;

if (!IMAGE || !/^sha256:[0-9a-f]{64}$/.test(IMAGE)) {
  console.error('Invalid or missing SANDBOX_IMAGE');
  process.exit(2);
}

if (!RUNNER_TEMP || !path.isAbsolute(RUNNER_TEMP)) {
  console.error('Invalid or missing RUNNER_TEMP');
  process.exit(2);
}

const inspectRes = spawnSync('docker', ['image', 'inspect', IMAGE, '--format', '{{.Id}}'], { encoding: 'utf8' });
if (inspectRes.status !== 0 || inspectRes.stdout.trim() !== IMAGE) {
  console.error('SANDBOX_IMAGE does not match docker image inspect');
  process.exit(2);
}

process.env.CANARY_PROOF_HOST = 'synthetic-not-secret';

const controlsDir = path.join(RUNNER_TEMP, 'controls');
fs.mkdirSync(controlsDir, { recursive: true });

function dockerRun({ name, dropNetworkNone, dropReadOnly, extra = [], py, wallSec = 30 }) {
  const argsCopy = [...ISOLATION_ARGS];

  if (dropNetworkNone) {
    const idx = argsCopy.indexOf('--network');
    if (idx !== -1 && argsCopy[idx + 1] === 'none') {
      argsCopy.splice(idx, 2);
    }
  }

  if (dropReadOnly) {
    const idx = argsCopy.indexOf('--read-only');
    if (idx !== -1) {
      argsCopy.splice(idx, 1);
    }
  }

  const args = [
    'run',
    ...argsCopy,
    '--name',
    name,
    '--pids-limit',
    '64',
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '--cpus',
    '1',
    ...extra,
    IMAGE,
    'python3',
    '-I',
    '-c',
    py
  ];

  const res = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: wallSec * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 65536
  });

  const realExec = (args) => {
    const r = spawnSync('docker', args, { encoding: 'utf8' });
    return {
      status: r.status,
      stdout: r.stdout || '',
      stderr: r.stderr || (r.error ? String(r.error.message) : '')
    };
  };
  const cleanup = ensureContainerGone(name, realExec, { maxAttempts: 20, sleep: function () { spawnSync('sleep', ['0.5']); } });
  res.cleanup = cleanup;
  if (!cleanup.gone || cleanup.rmUnexpected.length > 0 || cleanup.verifyErrors.length > 0) {
    res.error = (res.error ? res.error + '; ' : '') + 'container_cleanup_failed:' + JSON.stringify({
      gone: cleanup.gone,
      attempts: cleanup.attempts,
      rm: cleanup.rmUnexpected,
      verify: cleanup.verifyErrors
    }).slice(0, 600);
  }

  return res;
}

const PY_ENV = `import json, os\nprint(json.dumps(sorted(list(os.environ.keys()))))`;
const PY_NET = `import json, os, socket, errno\nifaces = sorted(os.listdir("/sys/class/net"))\nerr = None\ntry:\n    s = socket.create_connection(("1.1.1.1", 53), timeout=3)\n    s.close()\nexcept OSError as e:\n    err = e.errno\nprint(json.dumps({"ifaces": ifaces, "errno": err}))`;
const PY_MOUNT = `import json, errno\nerr = None\ntry:\n    with open("/rotest/x", "w") as f:\n        f.write("test")\nexcept OSError as e:\n    err = e.errno\nprint(json.dumps({"errno": err}))`;
const PY_MOUNT_RW = `import json, errno\nerr = None\ntry:\n    with open("/rwtest/x", "w") as f:\n        f.write("test")\nexcept OSError as e:\n    err = e.errno\nprint(json.dumps({"errno": err}))`;
const PY_ROOTFS = `import json, errno\nerr = None\ntry:\n    with open("/var/tmp/x", "w") as f:\n        f.write("test")\nexcept OSError as e:\n    err = e.errno\nprint(json.dumps({"errno": err}))`;
const PY_NONROOT = `import json, os\nprint(json.dumps({"uid": os.getuid(), "gid": os.getgid()}))`;

let passed = 0;
let failed = 0;

function runControl(name, fn) {
  try {
    const result = fn();
    console.log(JSON.stringify(result));
    if (result.ok) {
      passed++;
    } else {
      failed++;
    }
  } catch (err) {
    const errResult = { name, ok: false, observed: { error: err.message } };
    console.log(JSON.stringify(errResult));
    failed++;
  }
}

// 1. env_isolated
runControl('env_isolated', () => {
  const cname = `bsctl-env_isolated-${process.pid}`;
  const res = dockerRun({ name: cname, py: PY_ENV });
  const observed = parseLastJson(res.stdout);
  const hasCanary = Array.isArray(observed) && observed.some(k => k.includes('CANARY'));
  return { name: 'env_isolated', ok: Array.isArray(observed) && observed.length > 0 && !hasCanary && !res.error, observed };
});

// 2. env_positive
runControl('env_positive', () => {
  const cname = `bsctl-env_positive-${process.pid}`;
  const res = dockerRun({
    name: cname,
    extra: ['--env', 'CANARY_PROOF_SYNTHETIC=synthetic-not-secret'],
    py: PY_ENV
  });
  const observed = parseLastJson(res.stdout);
  const hasCanary = Array.isArray(observed) && observed.includes('CANARY_PROOF_SYNTHETIC');
  return { name: 'env_positive', ok: Array.isArray(observed) && observed.length > 0 && hasCanary && !res.error, observed };
});

// 3. network_isolated
runControl('network_isolated', () => {
  const cname = `bsctl-network_isolated-${process.pid}`;
  const res = dockerRun({ name: cname, py: PY_NET });
  const observed = parseLastJson(res.stdout);
  const ifacesMatch = Array.isArray(observed.ifaces) && observed.ifaces.length === 1 && observed.ifaces[0] === 'lo';
  const errnoMatch = observed.errno === 101;
  return { name: 'network_isolated', ok: ifacesMatch && errnoMatch && !res.error, observed };
});

// 4. network_positive
runControl('network_positive', () => {
  const cname = `bsctl-network_positive-${process.pid}`;
  const res = dockerRun({ name: cname, dropNetworkNone: true, py: PY_NET });
  const observed = parseLastJson(res.stdout);
  const hasOther = Array.isArray(observed.ifaces) && observed.ifaces.some(i => i !== 'lo');
  return { name: 'network_positive', ok: hasOther && !res.error, observed };
});

// 5. readonly_mount
const rodir = path.join(controlsDir, 'rodir');
fs.mkdirSync(rodir, { recursive: true });
fs.chmodSync(rodir, 0o777);

runControl('readonly_mount', () => {
  const cname = `bsctl-readonly_mount-${process.pid}`;
  const res = dockerRun({
    name: cname,
    extra: ['--mount', `type=bind,src=${rodir},dst=/rotest,readonly`],
    py: PY_MOUNT
  });
  const observed = parseLastJson(res.stdout);
  return { name: 'readonly_mount', ok: observed.errno === 30 && !res.error, observed };
});

// 6. readonly_mount_positive
const rwdir = path.join(controlsDir, 'rwdir');
fs.mkdirSync(rwdir, { recursive: true });
fs.chmodSync(rwdir, 0o777);

runControl('readonly_mount_positive', () => {
  const cname = `bsctl-readonly_mount_positive-${process.pid}`;
  const res = dockerRun({
    name: cname,
    extra: ['--mount', `type=bind,src=${rwdir},dst=/rwtest`],
    py: PY_MOUNT_RW
  });
  const observed = parseLastJson(res.stdout);
  return { name: 'readonly_mount_positive', ok: observed.errno === null && !res.error, observed };
});

// 7. rootfs_readonly
runControl('rootfs_readonly', () => {
  const cname = `bsctl-rootfs_readonly-${process.pid}`;
  const res = dockerRun({ name: cname, py: PY_ROOTFS });
  const observed = parseLastJson(res.stdout);
  return { name: 'rootfs_readonly', ok: observed.errno === 30 && !res.error, observed };
});

// 8. rootfs_positive
runControl('rootfs_positive', () => {
  const cname = `bsctl-rootfs_positive-${process.pid}`;
  const res = dockerRun({ name: cname, dropReadOnly: true, py: PY_ROOTFS });
  const observed = parseLastJson(res.stdout);
  return { name: 'rootfs_positive', ok: observed.errno === null && !res.error, observed };
});

// 9. nonroot
runControl('nonroot', () => {
  const cname = `bsctl-nonroot-${process.pid}`;
  const res = dockerRun({ name: cname, py: PY_NONROOT });
  const observed = parseLastJson(res.stdout);
  const is65534 = observed.uid === 65534 && observed.gid === 65534;
  return { name: 'nonroot', ok: is65534 && !res.error, observed };
});

console.log(`CONTROLS_SUMMARY passed=${passed} failed=${failed}`);
if (failed > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
