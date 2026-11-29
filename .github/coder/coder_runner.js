import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { validateAndApplyEdits } from './edits.js';

const DEFAULT_ALLOWED_PREFIXES = ['tests/', 'scripts/', 'docs/'];
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function isPlainObject(val) {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p.startsWith('/') || p.includes('\\') || p.trim() !== p) return false;
  for (let i = 0; i < p.length; i++) {
    const code = p.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) return false;
  }
  const parts = p.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      return false;
    }
  }
  if (p === '.github' || p.startsWith('.github/')) return false;
  return true;
}

function resolveInsideRealRepo(repoRealPath, relPath) {
  let cur = repoRealPath;
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const candidate = path.join(cur, seg);
    let lst;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const curReal = fs.realpathSync(cur);
        if (curReal !== repoRealPath && !curReal.startsWith(repoRealPath + path.sep)) {
          return { ok: false, error: 'path_escape', detail: `Ancestor escapes repo for '${relPath}'` };
        }
        return { ok: true, resolvedPath: path.join(curReal, ...parts.slice(i)), exists: false };
      }
      return { ok: false, error: 'path_escape', detail: `Cannot inspect '${relPath}'` };
    }

    if (lst.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(candidate);
      } catch {
        return { ok: false, error: 'path_escape', detail: `Broken or unresolvable symlink at '${relPath}'` };
      }
      if (targetReal !== repoRealPath && !targetReal.startsWith(repoRealPath + path.sep)) {
        return { ok: false, error: 'path_escape', detail: `Symlink escapes repo at '${relPath}'` };
      }
      cur = targetReal;
    } else {
      cur = candidate;
    }
  }

  const finalReal = fs.realpathSync(cur);
  if (finalReal !== repoRealPath && !finalReal.startsWith(repoRealPath + path.sep)) {
    return { ok: false, error: 'path_escape', detail: `Resolved path escapes repo for '${relPath}'` };
  }
  return { ok: true, resolvedPath: finalReal, exists: true };
}

function normalizeOpts(opts) {
  const safe = isPlainObject(opts) ? opts : {};
  return {
    allowedPrefixes: Array.isArray(safe.allowedPrefixes)
      ? safe.allowedPrefixes
      : DEFAULT_ALLOWED_PREFIXES,
    deniedPrefixes: Array.isArray(safe.deniedPrefixes)
      ? safe.deniedPrefixes
      : ['.git/', '.github/'],
    maxEdits: typeof safe.maxEdits === 'number' ? safe.maxEdits : 20,
    maxEditBytes: typeof safe.maxEditBytes === 'number' ? safe.maxEditBytes : 20000,
    maxTotalBytes: typeof safe.maxTotalBytes === 'number' ? safe.maxTotalBytes : 60000,
    maxFileBytes: typeof safe.maxFileBytes === 'number' ? safe.maxFileBytes : 200000,
  };
}

export function applyEditsInTree(input) {
  try {
    if (!isPlainObject(input)) {
      return { ok: false, error: 'bad_input', detail: 'Input must be an object' };
    }

    const { repoDir, edits, opts } = input;
    if (typeof repoDir !== 'string' || repoDir.length === 0) {
      return { ok: false, error: 'bad_input', detail: 'repoDir must be a non-empty string' };
    }
    if (!Array.isArray(edits)) {
      return { ok: false, error: 'not_array', detail: 'edits must be an array' };
    }

    let repoRealPath;
    try {
      repoRealPath = fs.realpathSync(repoDir);
    } catch {
      return { ok: false, error: 'bad_input', detail: 'repoDir does not exist' };
    }

    const effectiveOpts = normalizeOpts(opts);
    const existingFilesMap = {};
    const resolvedByPath = new Map();

    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      if (!isPlainObject(e) || typeof e.path !== 'string') {
        return { ok: false, error: 'bad_shape', detail: `Edit ${i} invalid` };
      }
      if (!isSafeRelativePath(e.path)) {
        return { ok: false, error: 'bad_path', detail: `Invalid path '${e.path}'` };
      }

      const loc = resolveInsideRealRepo(repoRealPath, e.path);
      if (!loc.ok) {
        return { ok: false, error: loc.error, detail: loc.detail };
      }
      resolvedByPath.set(e.path, loc);

      if (loc.exists && !Object.prototype.hasOwnProperty.call(existingFilesMap, e.path)) {
        const st = fs.lstatSync(loc.resolvedPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: 'path_escape', detail: `'${e.path}' is not a regular file` };
        }
        existingFilesMap[e.path] = fs.readFileSync(loc.resolvedPath, 'utf8');
      }
    }

    const valRes = validateAndApplyEdits(edits, existingFilesMap, effectiveOpts);
    if (!valRes.ok) {
      return { ok: false, error: valRes.error, detail: valRes.detail };
    }

    const changedPaths = [];
    for (const item of valRes.summary) {
      const p = item.path;
      const loc = resolvedByPath.get(p) || resolveInsideRealRepo(repoRealPath, p);
      if (!loc.ok) {
        return { ok: false, error: loc.error, detail: loc.detail };
      }
      const parentDir = path.dirname(loc.resolvedPath);
      fs.mkdirSync(parentDir, { recursive: true });
      const parentReal = fs.realpathSync(parentDir);
      if (parentReal !== repoRealPath && !parentReal.startsWith(repoRealPath + path.sep)) {
        return { ok: false, error: 'path_escape', detail: `Parent directory escapes repo for '${p}'` };
      }
      const finalWritePath = path.join(parentReal, path.basename(loc.resolvedPath));
      fs.writeFileSync(finalWritePath, valRes.files[p], 'utf8');
      changedPaths.push(p);
    }

    return {
      ok: true,
      changed: changedPaths,
      summary: valRes.summary,
    };
  } catch (err) {
    return {
      ok: false,
      error: 'internal_error',
      detail: err && err.message ? String(err.message) : 'Unexpected error',
    };
  }
}

export function runUnitTests(options = {}) {
  const safe = isPlainObject(options) ? options : {};
  const repoDir = typeof safe.repoDir === 'string' ? safe.repoDir : process.cwd();
  const timeoutMs =
    typeof safe.timeoutMs === 'number' && Number.isFinite(safe.timeoutMs) && safe.timeoutMs > 0
      ? safe.timeoutMs
      : 120000;
  const maxLogBytes =
    typeof safe.maxLogBytes === 'number' && Number.isFinite(safe.maxLogBytes) && safe.maxLogBytes >= 0
      ? safe.maxLogBytes
      : 200000;

  return new Promise((resolve) => {
    let tempHome = '';
    try {
      tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coder-home-'));
    } catch {
      tempHome = os.tmpdir();
    }

    const minimalEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: tempHome,
      LANG: process.env.LANG || 'C.UTF-8',
      PYTHONDONTWRITEBYTECODE: '1',
    };

    let chunks = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendOutput = (buf) => {
      if (!buf || buf.length === 0 || maxLogBytes === 0) return;
      if (totalBytes >= maxLogBytes) return;
      const remaining = maxLogBytes - totalBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      totalBytes += slice.length;
    };

    const cleanupHome = () => {
      if (tempHome && tempHome !== os.tmpdir()) {
        try {
          fs.rmSync(tempHome, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    };

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupHome();
      const combined = Buffer.concat(chunks, totalBytes);
      resolve({
        exit_code: exitCode,
        timed_out: timedOut,
        log: combined.toString('utf8'),
      });
    };

    let child;
    try {
      child = spawn('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], {
        cwd: repoDir,
        env: minimalEnv,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      timedOut = false;
      finish(-1);
      return;
    }

    const killGroup = () => {
      if (!child || !child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    child.stdout.on('data', (d) => appendOutput(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stderr.on('data', (d) => appendOutput(Buffer.isBuffer(d) ? d : Buffer.from(d)));

    child.on('error', () => {
      finish(null);
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(null);
        return;
      }
      if (typeof code === 'number') {
        finish(code);
      } else if (signal) {
        finish(null);
      } else {
        finish(null);
      }
    });
  });
}

export async function buildArtifacts(input) {
  try {
    if (!isPlainObject(input)) {
      return { ok: false, error: 'bad_input', detail: 'Input must be an object' };
    }

    const { repoDir, outDir, taskId, testResult, changedPaths } = input;
    if (typeof repoDir !== 'string' || repoDir.length === 0) {
      return { ok: false, error: 'bad_input', detail: 'repoDir is required' };
    }
    if (typeof outDir !== 'string' || outDir.length === 0) {
      return { ok: false, error: 'bad_input', detail: 'outDir is required' };
    }
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
      return { ok: false, error: 'bad_task_id', detail: 'Invalid taskId' };
    }
    if (!Array.isArray(changedPaths) || changedPaths.length === 0) {
      return { ok: false, error: 'no_changed_paths', detail: 'changedPaths must be a non-empty array' };
    }

    const uniquePaths = [];
    const seen = new Set();
    for (const p of changedPaths) {
      if (!isSafeRelativePath(p)) {
        return { ok: false, error: 'bad_path', detail: `Unsafe path in changedPaths: '${p}'` };
      }
      if (!seen.has(p)) {
        seen.add(p);
        uniquePaths.push(p);
      }
    }

    const safeTest = isPlainObject(testResult) ? testResult : {};
    const logStr = typeof safeTest.log === 'string' ? safeTest.log : '';
    const wasTimedOut = Boolean(safeTest.timed_out);
    const rawExit = safeTest.exit_code;
    const testsExitCode =
      wasTimedOut || typeof rawExit !== 'number' || !Number.isInteger(rawExit) ? -1 : rawExit;

    fs.mkdirSync(outDir, { recursive: true });

    execFileSync('git', ['add', '-N', '--', ...uniquePaths], { cwd: repoDir, stdio: 'pipe' });
    const diffBuf = execFileSync('git', ['diff', '--binary', '--', ...uniquePaths], {
      cwd: repoDir,
      maxBuffer: 10 * 1024 * 1024,
    });
    const statRaw = execFileSync('git', ['diff', '--stat', '--', ...uniquePaths], {
      cwd: repoDir,
      encoding: 'utf8',
    });

    const diffStat = statRaw.length > 2000 ? statRaw.slice(0, 2000) : statRaw;
    const logBytes = Buffer.from(logStr, 'utf8');
    const logSha256 = crypto.createHash('sha256').update(logBytes).digest('hex');

    const branch = `bs/${taskId}`;
    const resultObj = {
      branch,
      diff_stat: diffStat,
      tests_exit_code: testsExitCode,
      log_sha256: logSha256,
    };

    fs.writeFileSync(path.join(outDir, 'diff.patch'), diffBuf);
    fs.writeFileSync(path.join(outDir, 'test.log'), logBytes);
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(resultObj, null, 2) + '\n', 'utf8');

    return {
      ok: true,
      result: resultObj,
    };
  } catch (err) {
    return {
      ok: false,
      error: 'artifact_error',
      detail: err && err.message ? String(err.message) : 'Failed to build artifacts',
    };
  }
}

function stripGitPrefix(p, prefix) {
  if (p === '/dev/null') return null;
  if (p.startsWith(prefix)) return p.slice(prefix.length);
  return p;
}

function validatePatchTargetPath(relPath, allowedPrefixes) {
  if (!isSafeRelativePath(relPath)) {
    return { ok: false, error: 'bad_path', detail: `Unsafe patch path '${relPath}'` };
  }
  if (Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0) {
    const allowed = allowedPrefixes.some(
      (pref) => typeof pref === 'string' && relPath.startsWith(pref)
    );
    if (!allowed) {
      return { ok: false, error: 'path_not_allowed', detail: `Path '${relPath}' outside allowedPrefixes` };
    }
  }
  return { ok: true };
}

export function checkPatchPaths(patchText, opts = {}) {
  try {
    if (typeof patchText !== 'string' || patchText.trim().length === 0) {
      return { ok: false, error: 'empty_patch', detail: 'Patch is empty' };
    }

    const allowedPrefixes =
      isPlainObject(opts) && Array.isArray(opts.allowedPrefixes)
        ? opts.allowedPrefixes
        : DEFAULT_ALLOWED_PREFIXES;

    if (/^GIT binary patch\b/m.test(patchText)) {
      return { ok: false, error: 'binary_patch', detail: 'Binary patch is not allowed' };
    }

    const lines = patchText.split(/\r?\n/);
    const collectedPaths = new Set();
    let sawAnyFileHeader = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        return { ok: false, error: 'binary_patch', detail: 'Binary patch detected' };
      }

      if (
        line.startsWith('rename from ') ||
        line.startsWith('rename to ') ||
        line.startsWith('copy from ') ||
        line.startsWith('copy to ')
      ) {
        return { ok: false, error: 'rename_or_symlink', detail: `Forbidden header: ${line}` };
      }

      if (/^(old mode|new mode) 120000\b/.test(line) || /^new file mode 120000\b/.test(line)) {
        return { ok: false, error: 'rename_or_symlink', detail: `Symlink mode detected: ${line}` };
      }

      if (/^old mode \d+/.test(line) || /^new mode \d+/.test(line)) {
        return { ok: false, error: 'mode_change', detail: `File mode change not allowed: ${line}` };
      }

      if (/^new file mode (\d+)/.test(line)) {
        const m = line.match(/^new file mode (\d+)/);
        if (m && m[1] === '120000') {
          return { ok: false, error: 'rename_or_symlink', detail: 'Symlink new file mode not allowed' };
        }
        if (m && m[1] !== '100644') {
          return { ok: false, error: 'mode_change', detail: `Unsupported new file mode ${m[1]}` };
        }
      }

      if (line.startsWith('diff --git ')) {
        sawAnyFileHeader = true;
        const m = line.match(/^diff --git\s+a\/(.+?)\s+b\/(.+?)$/);
        if (!m) {
          return { ok: false, error: 'bad_path', detail: `Malformed diff header: ${line}` };
        }
        const aPath = m[1];
        const bPath = m[2];
        if (aPath !== bPath) {
          return { ok: false, error: 'rename_or_symlink', detail: `Path mismatch in diff header: ${line}` };
        }
        const check = validatePatchTargetPath(bPath, allowedPrefixes);
        if (!check.ok) return check;
        collectedPaths.add(bPath);
      } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const rawTarget = line.slice(4).trim().split('\t')[0];
        if (rawTarget === '/dev/null') continue;
        const prefix = line.startsWith('--- ') ? 'a/' : 'b/';
        const clean = stripGitPrefix(rawTarget, prefix);
        if (clean) {
          sawAnyFileHeader = true;
          const check = validatePatchTargetPath(clean, allowedPrefixes);
          if (!check.ok) return check;
          collectedPaths.add(clean);
        }
      }
    }

    if (!sawAnyFileHeader || collectedPaths.size === 0) {
      return { ok: false, error: 'empty_patch', detail: 'No valid file diff headers found' };
    }

    return {
      ok: true,
      paths: Array.from(collectedPaths),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'bad_path',
      detail: err && err.message ? String(err.message) : 'Failed to parse patch',
    };
  }
}
