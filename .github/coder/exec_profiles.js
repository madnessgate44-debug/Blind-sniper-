import crypto from 'node:crypto';

export const SANDBOX_IMAGE_RE = /^sha256:[0-9a-f]{64}$/;

function deepFreeze(obj) {
  if (obj && (typeof obj === 'object' || typeof obj === 'function') && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    Object.getOwnPropertyNames(obj).forEach(prop => {
      deepFreeze(obj[prop]);
    });
  }
  return obj;
}

export const ISOLATION_ARGS = deepFreeze([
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
  'PYTHONDONTWRITEBYTECODE=1'
]);

export const PROFILES = deepFreeze({
  test: {
    imageKind: 'test',
    argv: ['python3', '-I', '/harness/bs_harness.py', '--tests-root', '/work/tests', '--per-test-timeout', '30'],
    limits: { memory: '512m', pids: 256, cpus: '1', wallSec: 300 },
    output: false,
    enabled: true
  },
  'render-still': {
    imageKind: 'render',
    argv: ['node', '/work/core/render/still.mjs', '{PROJECT}', '{T}', '--out', '/out', '--size', '960x540'],
    limits: { memory: '2g', pids: 512, cpus: '2', wallSec: 600 },
    output: true,
    enabled: false
  }
});

function canonicalStringify(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalStringify).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(obj[k])).join(',') + '}';
}

export function policyHash() {
  const policy = { profiles: PROFILES, isolation: ISOLATION_ARGS };
  const str = canonicalStringify(policy);
  return crypto.createHash('sha256').update(str).digest('hex');
}

function validateStrictAbsolutePath(val) {
  if (typeof val !== 'string' || !val.startsWith('/') || val.includes(',') || val.includes('\n')) {
    return false;
  }
  const segments = val.split('/');
  if (segments[0] !== '') return false;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '' || seg === '.' || seg === '..') return false;
    if (!/^[A-Za-z0-9._-]+$/.test(seg)) return false;
  }
  return true;
}

export function buildProfileRunArgs(profileId, ctx) {
  if (!Object.prototype.hasOwnProperty.call(PROFILES, profileId)) {
    throw new Error('bad_profile');
  }
  const profile = PROFILES[profileId];

  if (!profile.enabled && (!ctx || ctx.allowDisabled !== true)) {
    throw new Error('profile_disabled');
  }

  if (!ctx || !SANDBOX_IMAGE_RE.test(ctx.image)) {
    throw new Error('bad_image');
  }

  if (
    typeof ctx.runnerTemp !== 'string' ||
    !validateStrictAbsolutePath(ctx.runnerTemp) ||
    typeof ctx.treeDir !== 'string' ||
    !validateStrictAbsolutePath(ctx.treeDir) ||
    typeof ctx.harnessDir !== 'string' ||
    !validateStrictAbsolutePath(ctx.harnessDir) ||
    (profile.output && (typeof ctx.outDir !== 'string' || !validateStrictAbsolutePath(ctx.outDir))) ||
    typeof ctx.name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(ctx.name)
  ) {
    throw new Error('bad_ctx');
  }

  const runnerTempNorm = ctx.runnerTemp;
  const treeDirNorm = ctx.treeDir;
  const harnessDirNorm = ctx.harnessDir;
  const outDirNorm = profile.output ? ctx.outDir : null;

  const isStrictInside = (p) => p.startsWith(runnerTempNorm + '/');

  if (!isStrictInside(treeDirNorm) || !isStrictInside(harnessDirNorm) || (outDirNorm && !isStrictInside(outDirNorm))) {
    throw new Error('bad_ctx');
  }

  const dirs = [treeDirNorm, harnessDirNorm];
  if (outDirNorm) dirs.push(outDirNorm);

  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      const a = dirs[i];
      const b = dirs[j];
      if (a === b || b.startsWith(a + '/') || a.startsWith(b + '/')) {
        throw new Error('bad_ctx');
      }
    }
  }

  const needsProject = profile.argv.includes('{PROJECT}');
  const needsT = profile.argv.includes('{T}');

  if (needsProject) {
    if (typeof ctx.project !== 'string') {
      throw new Error('bad_arg');
    }
    const segs = ctx.project.split('/');
    for (const seg of segs) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seg)) {
        throw new Error('bad_arg');
      }
    }
  }

  if (needsT) {
    if (typeof ctx.t !== 'string' || ctx.t.startsWith('-') || !/^[0-9]{1,4}(\.[0-9]{1,2})?$/.test(ctx.t)) {
      throw new Error('bad_arg');
    }
  }

  const limits = profile.limits;
  const args = [
    'run',
    ...ISOLATION_ARGS,
    '--name',
    ctx.name,
    '--pids-limit',
    String(limits.pids),
    '--memory',
    limits.memory,
    '--memory-swap',
    limits.memory,
    '--cpus',
    limits.cpus,
    '--mount',
    `type=bind,src=${treeDirNorm},dst=/work,readonly`,
    '--mount',
    `type=bind,src=${harnessDirNorm},dst=/harness,readonly`
  ];

  if (profile.output) {
    args.push('--mount', `type=bind,src=${outDirNorm},dst=/out`);
  }

  args.push(ctx.image);

  for (const arg of profile.argv) {
    if (arg === '{PROJECT}') {
      args.push(ctx.project);
    } else if (arg === '{T}') {
      args.push(ctx.t);
    } else {
      args.push(arg);
    }
  }

  return { cmd: 'docker', args };
}

export function validateProfileArgs(runArgs, profileId, ctx) {
  if (!runArgs || typeof runArgs !== 'object' || Array.isArray(runArgs) || runArgs.cmd !== 'docker' || !Array.isArray(runArgs.args)) {
    return { ok: false, error: 'invalid_cmd' };
  }

  let rebuilt;
  try {
    rebuilt = buildProfileRunArgs(profileId, ctx);
  } catch (err) {
    return { ok: false, error: 'rebuild_failed:' + (err && err.message ? err.message : String(err)) };
  }

  if (
    runArgs.cmd === rebuilt.cmd &&
    runArgs.args.length === rebuilt.args.length &&
    runArgs.args.every((val, idx) => val === rebuilt.args[idx])
  ) {
    return { ok: true };
  }

  return { ok: false, error: 'args_differ' };
}

export function checkPatchPaths(paths) {
  if (!Array.isArray(paths)) {
    return { ok: false, error: 'invalid_paths' };
  }

  for (let p of paths) {
    if (typeof p !== 'string') {
      return { ok: false, error: 'protected_path', path: p };
    }

    if (p.includes('\0')) {
      return { ok: false, error: 'protected_path', path: p };
    }

    for (let i = 0; i < p.length; i++) {
      const code = p.charCodeAt(i);
      if (code < 32 || code === 127) {
        return { ok: false, error: 'protected_path', path: p };
      }
    }

    let norm;
    try {
      norm = p.normalize('NFKC');
    } catch (e) {
      return { ok: false, error: 'protected_path', path: p };
    }

    norm = norm.replace(/\\/g, '/');
    while (norm.startsWith('./')) {
      norm = norm.slice(2);
    }
    const lower = norm.toLowerCase();

    if (lower.startsWith('.github/') || lower === '.github') {
      return { ok: false, error: 'protected_path', path: p };
    }

    const base = lower.split('/').pop();
    if (base === 'dockerfile' || base.startsWith('dockerfile')) {
      return { ok: false, error: 'protected_path', path: p };
    }

    if (lower.endsWith('exec_profiles.js') || lower.endsWith('coder_sandbox.js')) {
      return { ok: false, error: 'protected_path', path: p };
    }

    const segments = norm.split('/');
    if (segments.includes('..')) {
      return { ok: false, error: 'protected_path', path: p };
    }

    if (norm.startsWith('/') || norm.startsWith('\\')) {
      return { ok: false, error: 'protected_path', path: p };
    }
  }

  return { ok: true };
}
