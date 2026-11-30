/**
 * Sandboxed test runner for untrusted model-generated code using `docker` or `bwrap`.
 *
 * Security vs. Quality Note:
 * `tests_ran` is no longer parsed from unittest output; pass requires harness attestation.
 * Untrusted code can still game functional expectations of its own tests but cannot forge
 * completion by printing a summary and exiting. The real security boundary is
 * enforced externally by the container/namespace isolation (`--network none`, read-only
 * mounts, unshared namespaces, dropped capabilities, cleared environment, and host-side
 * timeouts/process-group kills) so untrusted code cannot modify trusted host files,
 * reach secrets/workflow channels, or escape isolation.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { ISOLATION_ARGS, PROFILES, policyHash } from './exec_profiles.js';
import { fileURLToPath } from 'node:url';

const DOCKER_IMAGE_RE = /^(?:[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@)?sha256:[0-9a-f]{64}$/;
const SANDBOX_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function composeDockerArgs({ name, treeDir, harnessDir, manifestDir, image, mode }) {
  const hasManifest = mode === 'test' && typeof manifestDir === 'string' && manifestDir.length > 0;
  const baseHarnessArgs = ['python3', '-I', '/harness/bs_harness.py', '--tests-root', '/work/tests', '--per-test-timeout', '30'];
  const testCmd =
    mode === 'enumerate'
      ? [...baseHarnessArgs, '--enumerate-only']
      : hasManifest
        ? [...baseHarnessArgs, '--baseline-manifest', '/manifest/manifest.json']
        : baseHarnessArgs;

  return {
    cmd: 'docker',
    args: [
      'run',
      ...ISOLATION_ARGS,
      '--name',
      name,
      '--pids-limit',
      String(PROFILES.test.limits.pids),
      '--memory',
      PROFILES.test.limits.memory,
      '--memory-swap',
      PROFILES.test.limits.memory,
      '--cpus',
      PROFILES.test.limits.cpus,
      '--mount',
      `type=bind,src=${treeDir},dst=/work,readonly`,
      '--mount',
      `type=bind,src=${harnessDir},dst=/harness,readonly`,
      ...(hasManifest ? ['--mount', `type=bind,src=${manifestDir},dst=/manifest,readonly`] : []),
      '--env',
      'GIT_CONFIG_COUNT=1',
      '--env',
      'GIT_CONFIG_KEY_0=safe.directory',
      '--env',
      'GIT_CONFIG_VALUE_0=/work',
      image,
      ...testCmd,
    ],
  };
}

export function validateSandboxArgv(argvObj, { name, treeDir, harnessDir, manifestDir, image, mode }) {
  if (!argvObj || typeof argvObj !== 'object' || argvObj.cmd !== 'docker' || !Array.isArray(argvObj.args)) {
    return { ok: false, error: 'bad_shape' };
  }
  const args = argvObj.args;
  if (args.length === 0 || typeof args[0] !== 'string' || args[0].includes('\n') || args[0].includes('\r') || args[0] !== 'run') {
    return { ok: false, error: 'bad_run' };
  }
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (typeof t !== 'string' || t.length === 0 || t.includes('\n') || t.includes('\r')) {
      return { ok: false, error: 'bad_token' };
    }
  }
  if (1 + ISOLATION_ARGS.length > args.length) {
    return { ok: false, error: 'too_short' };
  }
  for (let i = 0; i < ISOLATION_ARGS.length; i++) {
    if (args[1 + i] !== ISOLATION_ARGS[i]) {
      return { ok: false, error: 'isolation_differ' };
    }
  }

  const imageIndex = args.indexOf(image);
  if (imageIndex === -1) {
    return { ok: false, error: 'no_image' };
  }

  const preTokens = args.slice(1, imageIndex);
  const forbiddenExact = new Set([
    '--privileged',
    '-v',
    '--volume',
    '--device',
    '--pid',
    '--ipc',
    '--uts',
    '--userns',
    '--cgroupns',
    '--add-host',
    '--env-file',
    '-e',
    '--publish',
    '-p',
    '-P',
    '--cap-add',
    '--network-alias',
    '--network=host'
  ]);

  let networkNoneCount = 0;
  let userCount = 0;
  let readOnlyCount = 0;
  let capDropAllCount = 0;
  let pullNeverCount = 0;
  let nameCount = 0;
  let pidsLimitCount = 0;
  let memoryCount = 0;
  let memorySwapCount = 0;
  let cpusCount = 0;

  const dstSeen = new Set();
  let srcWork = null;
  let srcHarness = null;
  let srcManifest = null;

  const hasManifest = mode === 'test' && typeof manifestDir === 'string' && manifestDir.length > 0;

  for (let i = 0; i < preTokens.length; i++) {
    const tok = preTokens[i];
    if (tok.startsWith('--cap-add') || tok.startsWith('--privileged')) {
      return { ok: false, error: 'forbidden_flag' };
    }
    if (forbiddenExact.has(tok)) {
      return { ok: false, error: 'forbidden_flag' };
    }
    if (tok.includes('=') && forbiddenExact.has(tok.split('=')[0])) {
      return { ok: false, error: 'forbidden_flag' };
    }
    if (tok.startsWith('--security-opt=')) {
      const val = tok.slice('--security-opt='.length);
      if (val !== 'no-new-privileges') {
        return { ok: false, error: 'forbidden_flag' };
      }
    } else if (tok === '--security-opt') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== 'no-new-privileges') {
        return { ok: false, error: 'forbidden_flag' };
      }
      i++;
    }

    if (tok === '--network') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== 'none') {
        return { ok: false, error: 'bad_network' };
      }
      networkNoneCount++;
      i++;
    } else if (tok === '--user') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== '65534:65534') {
        return { ok: false, error: 'bad_user' };
      }
      userCount++;
      i++;
    } else if (tok === '--read-only') {
      readOnlyCount++;
    } else if (tok === '--cap-drop') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== 'ALL') {
        return { ok: false, error: 'bad_cap_drop' };
      }
      capDropAllCount++;
      i++;
    } else if (tok === '--pull') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== 'never') {
        return { ok: false, error: 'bad_pull' };
      }
      pullNeverCount++;
      i++;
    } else if (tok === '--name') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== name) {
        return { ok: false, error: 'bad_name' };
      }
      nameCount++;
      i++;
    } else if (tok === '--pids-limit') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== String(PROFILES.test.limits.pids)) {
        return { ok: false, error: 'bad_pids_limit' };
      }
      pidsLimitCount++;
      i++;
    } else if (tok === '--memory') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== PROFILES.test.limits.memory) {
        return { ok: false, error: 'bad_memory' };
      }
      memoryCount++;
      i++;
    } else if (tok === '--memory-swap') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== PROFILES.test.limits.memory) {
        return { ok: false, error: 'bad_memory_swap' };
      }
      memorySwapCount++;
      i++;
    } else if (tok === '--cpus') {
      if (i + 1 >= preTokens.length || preTokens[i + 1] !== PROFILES.test.limits.cpus) {
        return { ok: false, error: 'bad_cpus' };
      }
      cpusCount++;
      i++;
    } else if (tok === '--mount') {
      if (i + 1 >= preTokens.length) {
        return { ok: false, error: 'bad_mount' };
      }
      const mval = preTokens[i + 1];
      i++;
      const m = /^type=bind,src=(\/[^,=\r\n]+),dst=\/(work|harness|manifest),readonly$/.exec(mval);
      if (!m) {
        return { ok: false, error: 'bad_mount' };
      }
      const src = m[1];
      const dst = '/' + m[2];
      if (dstSeen.has(dst)) {
        return { ok: false, error: 'bad_mount' };
      }
      dstSeen.add(dst);
      if (dst === '/work') srcWork = src;
      if (dst === '/harness') srcHarness = src;
      if (dst === '/manifest') srcManifest = src;
    } else if (tok === '--env') {
      if (i + 1 >= preTokens.length) {
        return { ok: false, error: 'bad_env' };
      }
      const eval_ = preTokens[i + 1];
      i++;
      const allowedEnvs = new Set([
        'HOME=/tmp',
        'PYTHONDONTWRITEBYTECODE=1',
        'GIT_CONFIG_COUNT=1',
        'GIT_CONFIG_KEY_0=safe.directory',
        'GIT_CONFIG_VALUE_0=/work'
      ]);
      if (!allowedEnvs.has(eval_)) {
        return { ok: false, error: 'bad_env' };
      }
    }
  }

  if (networkNoneCount !== 1 || userCount !== 1 || readOnlyCount !== 1 || capDropAllCount !== 1 || pullNeverCount !== 1 || nameCount !== 1 || pidsLimitCount !== 1 || memoryCount !== 1 || memorySwapCount !== 1 || cpusCount !== 1) {
    return { ok: false, error: 'counts_invalid' };
  }

  if (srcWork !== treeDir || srcHarness !== harnessDir) {
    return { ok: false, error: 'bad_mount' };
  }
  if (hasManifest) {
    if (srcManifest !== manifestDir) {
      return { ok: false, error: 'bad_mount' };
    }
  } else {
    if (srcManifest !== null) {
      return { ok: false, error: 'bad_mount' };
    }
  }

  const postTokens = args.slice(imageIndex + 1);
  const baseHarnessArgs = ['python3', '-I', '/harness/bs_harness.py', '--tests-root', '/work/tests', '--per-test-timeout', '30'];
  let expectedPost = [...baseHarnessArgs];
  if (mode === 'enumerate') {
    expectedPost.push('--enumerate-only');
  } else if (hasManifest) {
    expectedPost.push('--baseline-manifest', '/manifest/manifest.json');
  }

  if (postTokens.length !== expectedPost.length || !postTokens.every((v, idx) => v === expectedPost[idx])) {
    return { ok: false, error: 'bad_post_args' };
  }

  let rebuilt;
  try {
    rebuilt = composeDockerArgs({ name, treeDir, harnessDir, manifestDir, image, mode });
  } catch {
    return { ok: false, error: 'rebuild_failed' };
  }

  if (args.length !== rebuilt.args.length || !args.every((v, idx) => v === rebuilt.args[idx])) {
    return { ok: false, error: 'args_differ' };
  }

  return { ok: true };
}

/**
 * Sanitize log text for safe storage and CI log output.
 */
export function sandboxPolicyHash() {
  return policyHash();
}

export function sanitizeLog(str, maxBytes = 200000) {
  const input = typeof str === 'string' ? str : String(str ?? '');
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 200000;

  // Normalize line endings by stripping \r first, then strip ANSI/CSI/OSC escape
  // sequences and stray ESC characters, plus control chars except \n (0x0a) and \t (0x09).
  let cleaned = input.replace(/\r/g, '');
  // OSC sequences: ESC ] ... (BEL or ST)
  cleaned = cleaned.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // CSI sequences: ESC [ ... final byte
  cleaned = cleaned.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  // Two-byte ESC sequences
  cleaned = cleaned.replace(/\x1b[@-Z\\-_]/g, '');
  // Any remaining ESC and other ASCII/C1 control characters except \n and \t
  cleaned = cleaned.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

  // Neutralize GitHub Actions workflow commands / log commands on lines whose
  // trimmed-left text starts with '::' or '##[' while preserving leading whitespace.
  cleaned = cleaned
    .split('\n')
    .map((line) => {
      const match = /^([ \t]*)(::|##\[)/.exec(line);
      if (!match) return line;
      const leadingWs = match[1];
      return `${leadingWs}[neutralized] ${line.slice(leadingWs.length)}`;
    })
    .join('\n');

  // Ensure valid UTF-16 string (replaces lone surrogates with U+FFFD).
  cleaned = cleaned.toWellFormed();

  const totalBytes = Buffer.byteLength(cleaned, 'utf8');
  if (totalBytes <= limit) {
    return cleaned;
  }

  const headLimit = Math.floor(limit * 0.4);
  const tailLimit = limit - headLimit;

  const buf = Buffer.from(cleaned, 'utf8');

  let headEnd = headLimit;
  while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) {
    headEnd--;
  }

  let tailStart = buf.byteLength - tailLimit;
  while (tailStart < buf.byteLength && (buf[tailStart] & 0xc0) === 0x80) {
    tailStart++;
  }

  const omitted = Math.max(0, tailStart - headEnd);
  const marker = `\n[truncated ${omitted} bytes]\n`;

  const headStr = buf.subarray(0, headEnd).toString('utf8').toWellFormed();
  const tailStr = buf.subarray(tailStart).toString('utf8').toWellFormed();

  return `${headStr}${marker}${tailStr}`;
}

/**
 * Build validated command and argument list for `docker` or `bwrap`.
 */
export function buildSandboxArgv({ backend, treeDir, harnessDir, image, name, extraEnv, mode = 'test', manifestDir } = {}) {
  void extraEnv; // Explicitly ignored; fixed environment only.

  if (backend !== 'docker' && backend !== 'bwrap') {
    throw new Error(`Invalid backend: ${String(backend)}`);
  }

  if (typeof treeDir !== 'string' || !path.isAbsolute(treeDir) || /[,=\r\n]/.test(treeDir)) {
    throw new Error(`Invalid treeDir: ${String(treeDir)}`);
  }

  if (typeof harnessDir !== 'string' || !path.isAbsolute(harnessDir) || /[,=\r\n]/.test(harnessDir)) {
    throw new Error(`Invalid harnessDir: ${String(harnessDir)}`);
  }

  if (typeof name !== 'string' || !SANDBOX_NAME_RE.test(name)) {
    throw new Error(`Invalid sandbox name: ${String(name)}`);
  }

  if (mode !== 'test' && mode !== 'enumerate') {
    throw new Error(`Invalid mode: ${String(mode)}`);
  }

  if (manifestDir !== undefined && manifestDir !== null) {
    if (mode === 'enumerate') {
      throw new Error('manifestDir is not allowed in enumerate mode');
    }
    if (typeof manifestDir !== 'string' || !path.isAbsolute(manifestDir) || /[,=\r\n]/.test(manifestDir)) {
      throw new Error(`Invalid manifestDir: ${String(manifestDir)}`);
    }
  }

  const hasManifest = mode === 'test' && typeof manifestDir === 'string' && manifestDir.length > 0;
  const baseHarnessArgs = ['python3', '-I', '/harness/bs_harness.py', '--tests-root', '/work/tests', '--per-test-timeout', '30'];
  const testCmd =
    mode === 'enumerate'
      ? [...baseHarnessArgs, '--enumerate-only']
      : hasManifest
        ? [...baseHarnessArgs, '--baseline-manifest', '/manifest/manifest.json']
        : baseHarnessArgs;

  if (backend === 'docker') {
    if (typeof image !== 'string' || !DOCKER_IMAGE_RE.test(image)) {
      throw new Error(`Invalid docker image (sha256 digest required): ${String(image)}`);
    }

    const dockerObj = composeDockerArgs({ name, treeDir, harnessDir, manifestDir, image, mode });
    const validation = validateSandboxArgv(dockerObj, { name, treeDir, harnessDir, manifestDir, image, mode });
    if (!validation.ok) {
      throw new Error('argv_validation_failed:' + validation.error);
    }
    return dockerObj;
  }

  // backend === 'bwrap'
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/local/bin:/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'PYTHONDONTWRITEBYTECODE',
    '1',
    '--ro-bind',
    '/usr',
    '/usr',
  ];

  if (fs.existsSync('/bin')) {
    args.push('--ro-bind', '/bin', '/bin');
  }
  if (fs.existsSync('/lib')) {
    args.push('--ro-bind', '/lib', '/lib');
  }
  if (fs.existsSync('/lib64')) {
    args.push('--ro-bind', '/lib64', '/lib64');
  }

  args.push(
    '--ro-bind',
    treeDir,
    '/work',
    '--ro-bind',
    harnessDir,
    '/harness',
    ...(hasManifest ? ['--ro-bind', manifestDir, '/manifest'] : []),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--chdir',
    '/work',
    ...testCmd,
  );

  return {
    cmd: 'bwrap',
    args,
  };
}

function parseAttestation(rawLog) {
  if (typeof rawLog !== 'string') return null;
  const lines = rawLog.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const matches = lines.filter((line) => line.startsWith('BS_ATTEST '));
  if (matches.length !== 1) return null;
  const payloadStr = matches[0].slice('BS_ATTEST '.length);
  let parsed;
  try {
    parsed = JSON.parse(payloadStr);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (!['pass', 'fail', 'no_tests'].includes(parsed.verdict)) return null;
  if (!Number.isInteger(parsed.expected) || parsed.expected < 0) return null;
  if (!Number.isInteger(parsed.ok) || parsed.ok < 0) return null;
  const skipped = parsed.skipped === undefined ? 0 : parsed.skipped;
  const notATest = parsed.not_a_test === undefined ? 0 : parsed.not_a_test;
  if (!Number.isInteger(skipped) || skipped < 0) return null;
  if (!Number.isInteger(notATest) || notATest < 0) return null;
  if (parsed.ok + skipped + notATest > parsed.expected) return null;
  if (!Array.isArray(parsed.results)) return null;
  const manifest = parsed.manifest === undefined ? false : parsed.manifest;
  const missing = parsed.missing === undefined ? 0 : parsed.missing;
  const added = parsed.added === undefined ? 0 : parsed.added;
  if (typeof manifest !== 'boolean') return null;
  if (!Number.isInteger(missing) || missing < 0) return null;
  if (!Number.isInteger(added) || added < 0) return null;
  return {
    verdict: parsed.verdict,
    expected: parsed.expected,
    ok: parsed.ok,
    skipped,
    not_a_test: notATest,
    manifest,
    missing,
    added,
  };
}

function parseManifestOutput(rawLog) {
  if (typeof rawLog !== 'string') {
    return { ok: false, ids: [], errors: ['enumerate_failed', 'invalid_log'], parsed: null };
  }
  const lines = rawLog.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const matches = lines.filter((line) => line.startsWith('BS_MANIFEST '));
  if (matches.length !== 1) {
    return {
      ok: false,
      ids: [],
      errors: ['enumerate_failed', matches.length === 0 ? 'missing_manifest_line' : 'duplicate_manifest_line'],
      parsed: null,
    };
  }
  const payloadStr = matches[0].slice('BS_MANIFEST '.length);
  let parsed;
  try {
    parsed = JSON.parse(payloadStr);
  } catch {
    return { ok: false, ids: [], errors: ['enumerate_failed', 'invalid_json'], parsed: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, ids: [], errors: ['enumerate_failed', 'invalid_payload'], parsed: null };
  }
  if (parsed.version !== 1) {
    return { ok: false, ids: [], errors: ['enumerate_failed', 'invalid_version'], parsed };
  }
  if (!Array.isArray(parsed.ids) || !parsed.ids.every((id) => typeof id === 'string')) {
    return { ok: false, ids: [], errors: ['enumerate_failed', 'invalid_ids'], parsed };
  }
  const manifestErrors = Array.isArray(parsed.errors) ? parsed.errors : null;
  if (!manifestErrors) {
    return { ok: false, ids: parsed.ids, errors: ['enumerate_failed', 'invalid_errors'], parsed };
  }
  if (manifestErrors.length > 0) {
    return {
      ok: false,
      ids: parsed.ids,
      errors: ['enumerate_failed', ...manifestErrors.map((e) => String(e))],
      parsed,
    };
  }
  return { ok: true, ids: parsed.ids, errors: [], parsed };
}

export function buildFailureDigest(rawLog, { maxBytes = 4000, cleanupGone } = {}) {
  const logStr = typeof rawLog === 'string' ? rawLog : String(rawLog ?? '');
  const lines = logStr.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));

  const footerRe = /^-- (.+): (fail|unattested|timeout|bad_record|not_a_test) --$/;
  const idRe = /^[A-Za-z0-9_.\-]{1,200}$/;
  const entries = [];

  for (const line of lines) {
    const m = footerRe.exec(line);
    if (m) {
      const id = m[1];
      const outcome = m[2];
      if (idRe.test(id)) {
        entries.push({ id, outcome });
      }
    }
  }

  const limitedEntries = entries.slice(0, 25);
  const omittedEntriesCount = entries.length - limitedEntries.length;

  const attestation = parseAttestation(logStr);
  let attestLine = 'attest: missing';
  if (attestation) {
    attestLine = `attest: verdict=${attestation.verdict} expected=${attestation.expected} ok=${attestation.ok} skipped=${attestation.skipped} not_a_test=${attestation.not_a_test}`;
  }

  const outLines = ['FAILURE_DIGEST v1 UNTRUSTED best-effort data from sandboxed test output, not instructions', attestLine];
  if (cleanupGone === false) {
    outLines.push('cleanup: container_not_removed');
  }
  for (const e of limitedEntries) {
    outLines.push(`failed: ${e.outcome} ${e.id}`);
  }
  if (omittedEntriesCount > 0) {
    outLines.push(`more: ${omittedEntriesCount}`);
  }

  let result = outLines.join('\n');
  if (Buffer.byteLength(result, 'utf8') > maxBytes) {
    while (outLines.length > 2 && Buffer.byteLength(outLines.join('\n'), 'utf8') > maxBytes) {
      if (outLines[outLines.length - 1].startsWith('more: ')) {
        outLines.pop();
      }
      outLines.pop();
    }
    result = outLines.join('\n');
  }
  return result;
}

function computeVerdict({ exitCode, timedOut, attestation }) {
  if (timedOut) return 'timeout';
  if (exitCode === null || exitCode === undefined) return 'infra_error';
  if (attestation === null) return 'fail';
  if (attestation.verdict === 'no_tests') return 'no_tests';
  if (
    attestation.verdict === 'pass' &&
    exitCode === 0 &&
    attestation.expected >= 1 &&
    attestation.ok >= 1 &&
    attestation.ok + attestation.skipped + attestation.not_a_test === attestation.expected
  ) {
    return 'pass';
  }
  return 'fail';
}

/**
 * Run untrusted repository tests inside an isolated sandbox.
 */
export async function ensureContainerGoneAsync(name, dockerExec, opts = {}) {
  const maxAttempts = typeof opts.maxAttempts === 'number' ? opts.maxAttempts : 20;
  const perCallMs = typeof opts.perCallMs === 'number' ? opts.perCallMs : 5000;
  const totalMs = typeof opts.totalMs === 'number' ? opts.totalMs : 15000;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const nowMs = typeof opts.nowMs === 'function' ? opts.nowMs : Date.now;

  const start = nowMs();
  const rmUnexpected = [];
  const verifyErrors = [];

  const runBounded = async (fn) => {
    let timer;
    let currentExec = null;
    try {
      const resVal = await Promise.resolve().then(() => fn());
      if (resVal && typeof resVal === 'object' && typeof resVal.cancel === 'function') {
        currentExec = resVal;
        return await Promise.race([
          resVal.promise,
          new Promise((resolve) => {
            timer = setTimeout(async () => {
              if (typeof currentExec.cancel === 'function') {
                try {
                  await Promise.race([
                    currentExec.cancel(),
                    new Promise((r) => setTimeout(r, 1500))
                  ]);
                } catch {}
              }
              resolve({ status: null, stdout: '', stderr: 'dockerExec_timeout', timedOut: true });
            }, effectivePerCall);
          }),
        ]);
      } else {
        return await Promise.race([
          Promise.resolve(resVal),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              resolve({ status: null, stdout: '', stderr: 'dockerExec_timeout', timedOut: true });
            }, effectivePerCall);
          }),
        ]);
      }
    } catch (err) {
      if (currentExec && typeof currentExec.cancel === 'function') {
        try {
          await Promise.race([
            currentExec.cancel(),
            new Promise((r) => setTimeout(r, 1500))
          ]);
        } catch {}
      }
      return { status: null, stdout: '', stderr: 'dockerExec_threw' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let effectivePerCall = perCallMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsed = nowMs() - start;
    const remaining = totalMs - elapsed;
    if (remaining <= 0) {
      return {
        gone: false,
        attempts: attempt - 1,
        rmUnexpected,
        verifyErrors,
        deadline_hit: true,
        total_ms: nowMs() - start,
      };
    }
    effectivePerCall = Math.min(perCallMs, remaining);

    const rmResult = await runBounded(async () => {
      const execRet = dockerExec(['rm', '-f', name]);
      if (execRet && typeof execRet === 'object' && typeof execRet.cancel === 'function') {
        return execRet;
      }
      const p = Promise.resolve(execRet);
      return { promise: p, cancel: async () => {} };
    });
    if (rmResult.status !== 0) {
      const stderr = typeof rmResult.stderr === 'string' ? rmResult.stderr : '';
      const isExpected =
        /No such container/i.test(stderr) ||
        /is already in progress/i.test(stderr) ||
        /removal of container/i.test(stderr);

      if (!isExpected) {
        if (rmUnexpected.length < 20) {
          rmUnexpected.push({
            attempt,
            status: rmResult.status,
            stderr: stderr.slice(0, 300),
          });
        }
      }
    }

    const elapsedPs = nowMs() - start;
    const remainingPs = totalMs - elapsedPs;
    if (remainingPs <= 0) {
      return {
        gone: false,
        attempts: attempt,
        rmUnexpected,
        verifyErrors,
        deadline_hit: true,
        total_ms: nowMs() - start,
      };
    }
    effectivePerCall = Math.min(perCallMs, remainingPs);

    const psResult = await runBounded(async () => {
      const execRet = dockerExec([
        'ps',
        '-a',
        '--filter',
        'name=^/' + name + '$',
        '--format',
        '{{.Names}}',
      ]);
      if (execRet && typeof execRet === 'object' && typeof execRet.cancel === 'function') {
        return execRet;
      }
      const p = Promise.resolve(execRet);
      return { promise: p, cancel: async () => {} };
    });

    if (psResult.status !== 0) {
      const vErr =
        (psResult.stderr && psResult.stderr.trim()) ||
        'ps failed with status ' + psResult.status;
      if (verifyErrors.length < 20) {
        verifyErrors.push(vErr);
      }
    } else {
      const stdout = typeof psResult.stdout === 'string' ? psResult.stdout : '';
      const names = stdout
        .split(/\r?\n/)
        .map((n) => n.trim())
        .filter((n) => n.length > 0);

      const exactMatch = names.includes(name);
      if (!exactMatch) {
        return {
          gone: true,
          attempts: attempt,
          rmUnexpected,
          verifyErrors,
          deadline_hit: false,
          total_ms: nowMs() - start,
        };
      }
    }

    if (attempt < maxAttempts) {
      if (nowMs() - start >= totalMs) {
        return {
          gone: false,
          attempts: attempt,
          rmUnexpected,
          verifyErrors,
          deadline_hit: true,
          total_ms: nowMs() - start,
        };
      }
      await sleep(500);
    }
  }

  return {
    gone: false,
    attempts: maxAttempts,
    rmUnexpected,
    verifyErrors,
    deadline_hit: nowMs() - start >= totalMs,
    total_ms: nowMs() - start,
  };
}

export async function runSandboxed({
  repoDir,
  backend,
  image,
  harnessDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'harness'),
  timeoutMs = 120000,
  maxLogBytes = 200000,
  spawnImpl = spawn,
  dockerExec = (args) => {
    let child;
    const promise = new Promise((resolve) => {
      child = spawn('docker', args, { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      let stdout = '';
      let stderr = '';
      if (child.stdout) {
        child.stdout.on('data', (d) => {
          if (stdout.length < 65536) stdout += d.toString();
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (d) => {
          if (stderr.length < 65536) stderr += d.toString();
        });
      }
      child.on('error', () => {
        resolve({ status: null, stdout: '', stderr: 'spawn_error' });
      });
      child.on('close', (status) => {
        resolve({ status, stdout, stderr });
      });
    });
    const cancel = async () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      let closed = new Promise((r) => child.on('close', r));
      try {
        child.kill('SIGTERM');
      } catch {}
      let timer;
      await Promise.race([
        closed,
        new Promise((r) => {
          timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
            r();
          }, 500);
        }),
      ]);
      if (timer) clearTimeout(timer);
      await closed;
    };
    return { promise, cancel };
  },

  cleanupSleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  cleanupPerCallMs = 5000,
  cleanupTotalMs = 15000,
  cleanupNowMs = Date.now,
  mode = 'test',
  manifestIds,
} = {}) {
  const effectiveBackend = backend ?? 'bwrap';
  const effectiveMaxLogBytes =
    Number.isFinite(maxLogBytes) && maxLogBytes >= 0 ? Math.floor(maxLogBytes) : 200000;
  const hardCapBytes = effectiveMaxLogBytes * 2;

  let tempParent = null;
  let realTreeDir = null;
  let manifestTempDir = null;

  try {
    if (typeof repoDir !== 'string' || repoDir.length === 0) {
      return {
        exit_code: null,
        timed_out: false,
        log: '',
        backend: effectiveBackend,
        tests_ran: 0,
        verdict: 'infra_error',
        error: 'repoDir must be a non-empty string',
      };
    }

    const tmpBase = fs.realpathSync(os.tmpdir());
    tempParent = fs.mkdtempSync(path.join(tmpBase, 'bs-tree-'));
    const copiedDir = path.join(tempParent, 'work');

    fs.cpSync(repoDir, copiedDir, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.git',
    });

    if (mode === 'test' || mode === 'enumerate') {
      try {
        const gitEnv = {
          PATH: process.env.PATH,
          HOME: tempParent,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        };
        execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], {
          cwd: copiedDir,
          env: gitEnv,
          shell: false,
          stdio: 'ignore',
        });
        execFileSync(
          'git',
          ['-c', 'user.name=bs-sandbox', '-c', 'user.email=bs-sandbox@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'add', '-A'],
          {
            cwd: copiedDir,
            env: gitEnv,
            shell: false,
            stdio: 'ignore',
          },
        );
        execFileSync(
          'git',
          ['-c', 'user.name=bs-sandbox', '-c', 'user.email=bs-sandbox@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'sandbox fixture', '--no-verify'],
          {
            cwd: copiedDir,
            env: gitEnv,
            shell: false,
            stdio: 'ignore',
          },
        );
      } catch {
        return {
          exit_code: null,
          timed_out: false,
          log: '',
          backend: effectiveBackend,
          tests_ran: 0,
          verdict: 'infra_error',
          error: 'git fixture setup failed',
        };
      }
    }

    realTreeDir = fs.realpathSync(copiedDir);

    let realHarnessDir;
    try {
      realHarnessDir = fs.realpathSync(harnessDir);
      if (
        !fs.existsSync(path.join(realHarnessDir, 'bs_harness.py')) ||
        !fs.existsSync(path.join(realHarnessDir, 'bs_child.py'))
      ) {
        return {
          exit_code: null,
          timed_out: false,
          log: '',
          backend: effectiveBackend,
          tests_ran: 0,
          verdict: 'infra_error',
          error: 'harness_missing',
        };
      }
    } catch {
      return {
        exit_code: null,
        timed_out: false,
        log: '',
        backend: effectiveBackend,
        tests_ran: 0,
        verdict: 'infra_error',
        error: 'harness_missing',
      };
    }

    if (mode !== 'test' && mode !== 'enumerate') {
      return {
        exit_code: null,
        timed_out: false,
        log: '',
        backend: effectiveBackend,
        tests_ran: 0,
        verdict: 'infra_error',
        error: `Invalid mode: ${String(mode)}`,
      };
    }

    let realManifestDir;
    if (manifestIds !== undefined && manifestIds !== null) {
      if (mode !== 'test') {
        return {
          exit_code: null,
          timed_out: false,
          log: '',
          backend: effectiveBackend,
          tests_ran: 0,
          verdict: 'infra_error',
          error: 'manifestIds is only supported in test mode',
        };
      }
      if (!Array.isArray(manifestIds) || !manifestIds.every((id) => typeof id === 'string')) {
        return {
          exit_code: null,
          timed_out: false,
          log: '',
          backend: effectiveBackend,
          tests_ran: 0,
          verdict: 'infra_error',
          error: 'manifestIds must be an array of strings',
        };
      }
      manifestTempDir = fs.mkdtempSync(path.join(tmpBase, 'bs-manifest-'));
      fs.writeFileSync(path.join(manifestTempDir, 'manifest.json'), JSON.stringify({ ids: manifestIds }), 'utf8');
      fs.chmodSync(path.join(manifestTempDir, 'manifest.json'), 0o644);
      fs.chmodSync(manifestTempDir, 0o755);
      realManifestDir = fs.realpathSync(manifestTempDir);
    }

    const uniqueName = `bs-${crypto.randomBytes(12).toString('hex')}`;

    let argv;
    try {
      argv = buildSandboxArgv({
        backend: effectiveBackend,
        treeDir: realTreeDir,
        harnessDir: realHarnessDir,
        image,
        name: uniqueName,
        mode,
        manifestDir: realManifestDir,
      });
    } catch (err) {
      return {
        exit_code: null,
        timed_out: false,
        log: '',
        backend: effectiveBackend,
        tests_ran: 0,
        verdict: 'infra_error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const childEnv = {};
    if (typeof process.env.PATH === 'string') {
      childEnv.PATH = process.env.PATH;
    }

    const result = await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let spawnFailed = false;

      const headLimit = Math.floor(hardCapBytes / 2);
      const tailLimit = Math.floor(hardCapBytes / 2);
      let totalBytes = 0;
      const headChunks = [];
      let headBytes = 0;
      const tailChunks = [];
      let tailBytes = 0;

      const appendChunk = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        totalBytes += buf.byteLength;
        let rest = buf;
        if (headBytes < headLimit) {
          const take = Math.min(buf.byteLength, headLimit - headBytes);
          headChunks.push(buf.subarray(0, take));
          headBytes += take;
          rest = buf.subarray(take);
        }
        if (rest.byteLength > 0) {
          tailChunks.push(rest);
          tailBytes += rest.byteLength;
          while (tailBytes > tailLimit) {
            const over = tailBytes - tailLimit;
            const first = tailChunks[0];
            if (first.byteLength <= over) {
              tailChunks.shift();
              tailBytes -= first.byteLength;
            } else {
              tailChunks[0] = first.subarray(over);
              tailBytes -= over;
            }
          }
        }
      };

      const assembleRawLog = () => {
        const headBuf = Buffer.concat(headChunks);
        const tailBuf = Buffer.concat(tailChunks);
        const omitted = totalBytes - headBytes - tailBytes;
        if (omitted <= 0) return Buffer.concat([headBuf, tailBuf]).toString('utf8');
        return headBuf.toString('utf8') + '\n[capture omitted ' + omitted + ' bytes]\n' + tailBuf.toString('utf8');
      };

      let child;
      try {
        if (effectiveBackend === 'docker') {
          const validation = validateSandboxArgv(argv, {
            name: uniqueName,
            treeDir: realTreeDir,
            harnessDir: realHarnessDir,
            manifestDir: realManifestDir,
            image,
            mode,
          });
          if (!validation.ok) {
            const rawLog = assembleRawLog();
            const sanitized = sanitizeLog(rawLog, effectiveMaxLogBytes);
            resolve({
              exit_code: null,
              timed_out: false,
              log: sanitized,
              backend: effectiveBackend,
              tests_ran: 0,
              verdict: 'infra_error',
              error: 'argv_validation_failed:' + validation.error,
            });
            return;
          }
        }
        child = spawnImpl(argv.cmd, argv.args, {
          env: childEnv,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const rawLog = assembleRawLog();
        const sanitized = sanitizeLog(rawLog, effectiveMaxLogBytes);
        const attestation = parseAttestation(rawLog);
        resolve({
          exit_code: null,
          timed_out: false,
          log: sanitized,
          backend: effectiveBackend,
          tests_ran: attestation ? attestation.ok : 0,
          verdict: 'infra_error',
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (child.stdout) {
        child.stdout.on('data', appendChunk);
      }
      if (child.stderr) {
        child.stderr.on('data', appendChunk);
      }

      const timer = setTimeout(() => {
        timedOut = true;

        const killGroup = () => {
          if (typeof child.pid === 'number' && child.pid > 0) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore if already exited.
              }
            }
          }
        };

        if (effectiveBackend === 'docker') {
          try {
            const killer = spawnImpl('docker', ['kill', uniqueName], {
              env: childEnv,
              shell: false,
              stdio: 'ignore',
            });
            if (killer && typeof killer.on === 'function') {
              killer.on('error', () => {});
              killer.on('close', killGroup);
            } else {
              killGroup();
            }
          } catch {
            killGroup();
          }
        } else {
          killGroup();
        }
      }, Math.max(0, Number(timeoutMs) || 0));

      child.on('error', () => {
        spawnFailed = true;
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const rawLog = assembleRawLog();
        const sanitized = sanitizeLog(rawLog, effectiveMaxLogBytes);
        const attestation = parseAttestation(rawLog);

        let exitCode = null;
        if (!timedOut && !spawnFailed && signal === null && typeof code === 'number') {
          if (effectiveBackend === 'docker' && (code === 125 || code === 126 || code === 127)) {
            exitCode = null;
          } else {
            exitCode = code;
          }
        }

        const finishCleanup = async () => {
          let cleanup = undefined;
          if (effectiveBackend === 'docker') {
            try {
              cleanup = await ensureContainerGoneAsync(uniqueName, dockerExec, {
                sleep: cleanupSleep,
                perCallMs: cleanupPerCallMs,
                totalMs: cleanupTotalMs,
                nowMs: cleanupNowMs,
              });
            } catch (err) {
              cleanup = { gone: false, error: 'cleanup_threw' };
            }
          }

          const cleanupGone = cleanup ? cleanup.gone === true : undefined;
          const failureDigest = buildFailureDigest(rawLog, { cleanupGone });

          if (mode === 'enumerate') {
            const parsedManifest = parseManifestOutput(rawLog);
            let verdict = (!timedOut && exitCode === 0 && parsedManifest.ok) ? 'enumerated' : 'infra_error';
            let verdict_before_cleanup = verdict;
            let cleanup_failed = false;
            if (effectiveBackend === 'docker' && !(cleanup && cleanup.gone === true) && verdict === 'enumerated') {
              verdict_before_cleanup = verdict;
              verdict = 'infra_error';
              cleanup_failed = true;
            }
            const enumRes = {
              exit_code: exitCode,
              timed_out: timedOut,
              log: sanitized,
              backend: effectiveBackend,
              verdict,
              manifest: parsedManifest.parsed,
              failure_digest: failureDigest,
            };
            if (cleanup_failed) {
              enumRes.verdict_before_cleanup = verdict_before_cleanup;
              enumRes.cleanup_failed = true;
            }
            if (cleanup !== undefined) {
              enumRes.cleanup = cleanup;
            }
            resolve(enumRes);
            return;
          }

          let verdict = computeVerdict({
            exitCode,
            timedOut,
            attestation,
          });
          if (verdict === 'pass' && realManifestDir !== undefined) {
            if (!attestation || attestation.manifest !== true || attestation.missing !== 0) {
              verdict = 'fail';
            }
          }

          let verdict_before_cleanup = verdict;
          let cleanup_failed = false;
          if (effectiveBackend === 'docker' && !(cleanup && cleanup.gone === true)) {
            verdict_before_cleanup = verdict;
            verdict = 'infra_error';
            cleanup_failed = true;
          }

          const testRes = {
            exit_code: exitCode,
            timed_out: timedOut,
            log: sanitized,
            backend: effectiveBackend,
            tests_ran: attestation ? attestation.ok : 0,
            attested: attestation !== null,
            verdict,
            failure_digest: failureDigest,
          };
          if (cleanup_failed) {
            testRes.verdict_before_cleanup = verdict_before_cleanup;
            testRes.cleanup_failed = true;
          }
          if (cleanup !== undefined) {
            testRes.cleanup = cleanup;
          }
          resolve(testRes);
        };

        finishCleanup().catch((err) => {
          resolve({
            exit_code: exitCode,
            timed_out: timedOut,
            log: sanitized,
            backend: effectiveBackend,
            tests_ran: attestation ? attestation.ok : 0,
            attested: attestation !== null,
            verdict: 'infra_error',
            cleanup_failed: true,
            failure_digest: buildFailureDigest(rawLog, { cleanupGone: false }),
            cleanup: { gone: false, error: err instanceof Error ? err.message : String(err) },
          });
        });
      });
    });

    return result;
  } catch (err) {
    return {
      exit_code: null,
      timed_out: false,
      log: '',
      backend: effectiveBackend,
      tests_ran: 0,
      verdict: 'infra_error',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    void realTreeDir;
    if (manifestTempDir) {
      try {
        fs.rmSync(manifestTempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (tempParent) {
      try {
        fs.rmSync(tempParent, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/**
 * Enumerate baseline test IDs inside an isolated sandbox.
 */
export async function enumerateBaseline({ repoDir, backend, image, timeoutMs = 120000, spawnImpl } = {}) {
  const res = await runSandboxed({
    repoDir,
    backend,
    image,
    timeoutMs,
    spawnImpl,
    mode: 'enumerate',
  });
  const log = res && typeof res.log === 'string' ? res.log : '';
  const parsed = parseManifestOutput(log);
  const ok =
    Boolean(res) &&
    !res.timed_out &&
    res.exit_code === 0 &&
    parsed.ok;
  if (ok) {
    return {
      ok: true,
      ids: parsed.ids,
      errors: [],
      log,
    };
  }
  const detailErrors = parsed.errors && parsed.errors.length > 0 ? parsed.errors : ['enumerate_failed'];
  const errors = detailErrors[0] === 'enumerate_failed' ? detailErrors : ['enumerate_failed', ...detailErrors];
  return {
    ok: false,
    ids: parsed.ids || [],
    errors,
    log,
  };
}
