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
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const DOCKER_IMAGE_RE = /^(?:[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@)?sha256:[0-9a-f]{64}$/;
const SANDBOX_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const NL = String.fromCharCode(10);

function byteSafeTail(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) {
    return str;
  }
  let sub = buf.subarray(buf.length - maxBytes);
  let start = 0;
  while (start < sub.length && (sub[start] & 0xc0) === 0x80) {
    start++;
  }
  sub = sub.subarray(start);
  let res = sub.toString('utf8');
  if (res.includes('\ufffd') && !str.includes('\ufffd')) {
    let altStart = start;
    while (altStart < buf.length - maxBytes + 10 && altStart < sub.length) {
      altStart++;
      let candidate = sub.subarray(altStart);
      if ((candidate[0] & 0xc0) !== 0x80) {
        let candStr = candidate.toString('utf8');
        if (!candStr.includes('\ufffd')) {
          res = candStr;
          break;
        }
      }
    }
  }
  return res;
}

export function createFailureCollector(maxBlocks = 40, maxBlockBytes = 1400) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pendingTrimmed = false;
  let blocks = [];
  let omitted = 0;
  let omittedIds = [];
  let currentId = null;
  let currentOpeningLine = null;
  let currentBodyLines = [];
  let currentBodyBytes = 0;
  const maxPendingChars = maxBlockBytes * 4;

  const processLine = (line) => {
    if (pendingTrimmed) {
      line = '[... start of line omitted ...]' + line;
      pendingTrimmed = false;
    }
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed.startsWith('== ') && trimmed.endsWith(' ==') && trimmed.length > 7) {
      if (currentId !== null) {
        commitBlock(false);
      }
      currentId = trimmed.slice(3, -3);
      currentOpeningLine = line;
      currentBodyLines = [];
      currentBodyBytes = 0;
      return;
    }
    if (trimmed.startsWith('-- ') && trimmed.includes(': ') && trimmed.endsWith(' --') && currentId !== null) {
      const closingLine = line;
      const middle = trimmed.slice(3, -3);
      const lastColon = middle.lastIndexOf(': ');
      const outcome = middle.slice(lastColon + 2).trim().toLowerCase();
      const blockId = currentId;
      const openingLine = currentOpeningLine;
      const bodyLines = currentBodyLines;
      const bodyBytes = currentBodyBytes;
      currentId = null;
      currentOpeningLine = null;
      currentBodyLines = [];
      currentBodyBytes = 0;

      if (outcome !== 'ok' && outcome !== 'skipped') {
        const isFailing = true;
        formatAndStoreBlock(blockId, openingLine, closingLine, bodyLines, bodyBytes, isFailing);
      }
      return;
    }
    if (currentId !== null) {
      let processedLine = line;
      if (Buffer.byteLength(processedLine, 'utf8') > maxBlockBytes) {
        processedLine = '[... start of line omitted ...]' + byteSafeTail(processedLine, maxBlockBytes - 200);
      }
      currentBodyLines.push(processedLine);
      currentBodyBytes += Buffer.byteLength(processedLine, 'utf8') + 1;
      while (currentBodyBytes > maxBlockBytes && currentBodyLines.length > 0) {
        const removed = currentBodyLines.shift();
        currentBodyBytes -= Buffer.byteLength(removed, 'utf8') + 1;
      }
    }
  };

  const formatAndStoreBlock = (blockId, openingLine, closingLine, bodyLines, bodyBytes, isFailing) => {
    void bodyBytes;
    const omMarker = '[... earlier output of this test omitted ...]';
    const omBytes = Buffer.byteLength(omMarker, 'utf8') + 1;
    const opBytes = Buffer.byteLength(openingLine, 'utf8') + 1;
    const clBytes = Buffer.byteLength(closingLine, 'utf8') + 1;
    const overhead = opBytes + clBytes;

    let selectedLines = [];
    let selectedBytes = 0;
    let omittedEarlier = false;

    for (let i = bodyLines.length - 1; i >= 0; i--) {
      let l = bodyLines[i];
      let lBytes = Buffer.byteLength(l, 'utf8') + 1;
      if (overhead + selectedBytes + lBytes <= maxBlockBytes) {
        selectedLines.unshift(l);
        selectedBytes += lBytes;
      } else {
        if (i === bodyLines.length - 1 && selectedLines.length === 0) {
          let allowedBodyBudget = maxBlockBytes - overhead;
          if (allowedBodyBudget > 0) {
            l = '[... start of line omitted ...]' + byteSafeTail(l, allowedBodyBudget - 32);
            lBytes = Buffer.byteLength(l, 'utf8') + 1;
            if (overhead + selectedBytes + lBytes <= maxBlockBytes) {
              selectedLines.unshift(l);
              selectedBytes += lBytes;
              omittedEarlier = true;
              break;
            }
          }
        }
        omittedEarlier = true;
        break;
      }
    }

    if (omittedEarlier) {
      while (selectedLines.length > 0 && overhead + selectedBytes + omBytes > maxBlockBytes) {
        const dropped = selectedLines.shift();
        selectedBytes -= Buffer.byteLength(dropped, 'utf8') + 1;
      }
      selectedBytes += omBytes;
    }

    let bodyStr = '';
    if (omittedEarlier) {
      bodyStr = omMarker + NL + selectedLines.join(NL);
    } else {
      bodyStr = selectedLines.join(NL);
    }

    let blockText = openingLine + (bodyStr.length > 0 ? NL + bodyStr : '') + (closingLine.length > 0 ? NL + closingLine : '');
    if (Buffer.byteLength(blockText, 'utf8') > maxBlockBytes) {
      let tailBytes = clBytes;
      let fitLines = [];
      for (let i = selectedLines.length - 1; i >= 0; i--) {
        const l = selectedLines[i];
        const lb = Buffer.byteLength(l, 'utf8') + 1;
        if (tailBytes + lb <= maxBlockBytes) {
          fitLines.unshift(l);
          tailBytes += lb;
        } else {
          break;
        }
      }
      blockText = fitLines.join(NL) + (fitLines.length > 0 ? NL : '') + closingLine;
      if (Buffer.byteLength(blockText, 'utf8') > maxBlockBytes) {
        let rawClose = closingLine;
        while (Buffer.byteLength(rawClose, 'utf8') > maxBlockBytes && rawClose.length > 0) {
          rawClose = rawClose.slice(1);
        }
        blockText = rawClose;
      }
    }

    blockText = blockText.toWellFormed();

    if (blocks.length < maxBlocks) {
      blocks.push({ id: blockId, text: blockText });
    } else {
      omitted++;
      if (omittedIds.length < 20) {
        omittedIds.push(blockId);
      }
    }
  };

  const commitBlock = (force) => {
    void force;
    currentId = null;
    currentOpeningLine = null;
    currentBodyLines = [];
    currentBodyBytes = 0;
  };

  return {
    write(chunk) {
      const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : decoder.write(Buffer.from(String(chunk)));
      let text = pending + decoded;
      let start = 0;
      let idx = text.indexOf('\n', start);
      while (idx !== -1) {
        const line = text.slice(start, idx);
        processLine(line);
        start = idx + 1;
        idx = text.indexOf('\n', start);
      }
      pending = text.slice(start);
      if (pending.length > maxPendingChars) {
        pending = pending.slice(pending.length - maxPendingChars);
        pendingTrimmed = true;
      }
    },
    finish() {
      const tail = decoder.end();
      let text = pending + tail;
      pending = '';
      let start = 0;
      let idx = text.indexOf('\n', start);
      while (idx !== -1) {
        const line = text.slice(start, idx);
        processLine(line);
        start = idx + 1;
        idx = text.indexOf('\n', start);
      }
      const lastPart = text.slice(start);
      if (lastPart.length > 0) {
        processLine(lastPart);
      }
      return {
        blocks,
        omitted,
        omittedIds,
      };
    },
    pendingChars() {
      return pending.length;
    },
  };
}

export function extractFailureBlocks(rawLog) {
  const collector = createFailureCollector();
  collector.write(rawLog);
  return collector.finish();
}

export function appendFailureBlocks(rawLog, sanitizedLog, maxFailureBytes = 2900, collected = null) {
  const data = collected !== null ? collected : extractFailureBlocks(rawLog);
  const { blocks, omitted, omittedIds } = data;
  if (blocks.length === 0 && omitted === 0) {
    return sanitizedLog;
  }

  const header = NL + '[failing tests from full log]' + NL;
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const remainingBudget = maxFailureBytes - headerBytes;
  if (remainingBudget <= 0) {
    return sanitizedLog;
  }

  let totalCount = blocks.length + omitted;
  let idsList = blocks.map((b) => b.id).concat(omittedIds);
  let targetIds = idsList.slice(0, 10);
  let nVal = totalCount;
  let omLine = '[omitted ' + nVal + ' more failing tests: ' + targetIds.join(', ') + ']';
  let omLineBytes = Buffer.byteLength(omLine, 'utf8') + 1;

  let section = '';
  let sectionBytes = 0;
  let includedBlocksCount = 0;

  for (let i = 0; i < blocks.length; i++) {
    const bText = blocks[i].text;
    const bBytes = Buffer.byteLength(bText, 'utf8') + (sectionBytes > 0 ? 1 : 0);
    const needsOmLine = (i < blocks.length - 1 || omitted > 0);
    const extraNeeded = needsOmLine ? omLineBytes : 0;

    if (sectionBytes + bBytes + extraNeeded <= remainingBudget) {
      if (sectionBytes > 0) {
        section += NL;
        sectionBytes += 1;
      }
      section += bText;
      sectionBytes += Buffer.byteLength(bText, 'utf8');
      includedBlocksCount++;
    } else {
      break;
    }
  }

  let finalNeedsOm = (includedBlocksCount < blocks.length || omitted > 0);
  if (finalNeedsOm) {
    let actualN = (blocks.length - includedBlocksCount) + omitted;
    let actualIds = [];
    for (let i = includedBlocksCount; i < blocks.length; i++) {
      actualIds.push(blocks[i].id);
    }
    for (let id of omittedIds) {
      if (actualIds.length < 10) {
        actualIds.push(id);
      }
    }
    omLine = '[omitted ' + actualN + ' more failing tests: ' + actualIds.slice(0, 10).join(', ') + ']';
    omLineBytes = Buffer.byteLength(omLine, 'utf8') + 1;

    if (sectionBytes > 0 && sectionBytes + omLineBytes > remainingBudget) {
      while (includedBlocksCount > 0 && sectionBytes + omLineBytes > remainingBudget) {
        includedBlocksCount--;
        let lastNL = section.lastIndexOf(NL);
        if (lastNL !== -1) {
          section = section.slice(0, lastNL);
          sectionBytes = Buffer.byteLength(section, 'utf8');
        } else {
          section = '';
          sectionBytes = 0;
        }
      }
    }

    if (includedBlocksCount === 0 && sectionBytes === 0 && omLineBytes <= remainingBudget) {
      section = omLine;
      sectionBytes = omLineBytes;
    } else if (includedBlocksCount > 0 && omLineBytes + 1 + sectionBytes <= remainingBudget) {
      section += NL + omLine;
      sectionBytes += 1 + omLineBytes;
    } else if (includedBlocksCount === 0 && blocks.length > 0) {
      let bText = blocks[0].text;
      let fitClose = bText;
      while (Buffer.byteLength(fitClose, 'utf8') > remainingBudget && fitClose.length > 0) {
        fitClose = fitClose.slice(1);
      }
      section = fitClose;
      sectionBytes = Buffer.byteLength(section, 'utf8');
    }
  }

  let cleanedSection = sanitizeLog(section, remainingBudget);
  if (Buffer.byteLength(cleanedSection, 'utf8') > remainingBudget) {
    let endIndex = cleanedSection.length;
    while (endIndex > 0 && Buffer.byteLength(cleanedSection.slice(0, endIndex), 'utf8') > remainingBudget) {
      endIndex = Math.max(0, Math.floor((endIndex * remainingBudget) / Math.max(1, Buffer.byteLength(cleanedSection.slice(0, endIndex), 'utf8'))) - 1);
    }
    cleanedSection = cleanedSection.slice(0, endIndex).toWellFormed();
  }

  return sanitizedLog + header + cleanedSection;
}

export function assembleRawLog(chunks, tailChunks, totalBytesSeen, hardCapBytes, maxTailBytes) {
  const headBuf = Buffer.concat(chunks);
  const tailBuf = Buffer.concat(tailChunks);
  const tailStart = totalBytesSeen - tailBuf.length;
  const overlap = Math.max(0, headBuf.length - tailStart);
  const uniqueTail = tailBuf.subarray(overlap);

  let finalBuf;
  if (tailStart > headBuf.length) {
    const dropped = tailStart - headBuf.length;
    const msg = NL + '[... ' + dropped + ' bytes omitted from the middle of the output ...]' + NL;
    finalBuf = Buffer.concat([headBuf, Buffer.from(msg, 'utf8'), tailBuf]);
  } else {
    finalBuf = Buffer.concat([headBuf, uniqueTail]);
  }

  return finalBuf.toString('utf8').toWellFormed();
}

/**
 * Sanitize log text for safe storage and CI log output.
 */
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

  // Cut at or before `limit` UTF-8 bytes without splitting a multi-byte character.
  let endIndex = cleaned.length;
  while (endIndex > 0 && Buffer.byteLength(cleaned.slice(0, endIndex), 'utf8') > limit) {
    endIndex = Math.max(0, Math.floor((endIndex * limit) / Math.max(1, Buffer.byteLength(cleaned.slice(0, endIndex), 'utf8'))) - 1);
  }
  while (endIndex < cleaned.length && Buffer.byteLength(cleaned.slice(0, endIndex + 1), 'utf8') <= limit) {
    endIndex += 1;
  }
  while (endIndex > 0 && Buffer.byteLength(cleaned.slice(0, endIndex), 'utf8') > limit) {
    endIndex -= 1;
  }

  return `${cleaned.slice(0, endIndex).toWellFormed()}\n[truncated]\n`;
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

    return {
      cmd: 'docker',
      args: [
        'run',
        '--rm',
        '--name',
        name,
        '--network',
        'none',
        '--user',
        '65534:65534',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '256',
        '--memory',
        '512m',
        '--memory-swap',
        '512m',
        '--cpus',
        '1',
        '--tmpfs',
        '/tmp:rw,nosuid,noexec,size=64m',
        '--tmpfs',
        '/scratch:rw,nosuid,noexec,size=32m,uid=65534,gid=65534,mode=0700',
        '--mount',
        `type=bind,src=${treeDir},dst=/work,readonly`,
        '--mount',
        `type=bind,src=${harnessDir},dst=/harness,readonly`,
        ...(hasManifest ? ['--mount', `type=bind,src=${manifestDir},dst=/manifest,readonly`] : []),
        '--workdir',
        '/scratch',
        '--env',
        'PYTHONDONTWRITEBYTECODE=1',
        '--env',
        'HOME=/tmp',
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
export async function runSandboxed({
  repoDir,
  backend,
  image,
  harnessDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'harness'),
  timeoutMs = 120000,
  maxLogBytes = 200000,
  spawnImpl = spawn,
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
      let capturedBytes = 0;
      let totalBytesSeen = 0;
      const chunks = [];
      const tailChunks = [];
      let tailBytes = 0;
      const maxTailBytes = 200000;
      const collector = createFailureCollector();

      const appendChunk = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        totalBytesSeen += buf.byteLength;
        collector.write(buf);
        if (capturedBytes < hardCapBytes) {
          const remaining = hardCapBytes - capturedBytes;
          if (buf.byteLength <= remaining) {
            chunks.push(buf);
            capturedBytes += buf.byteLength;
          } else {
            chunks.push(buf.subarray(0, remaining));
            capturedBytes = hardCapBytes;
          }
        }
        tailChunks.push(buf);
        tailBytes += buf.byteLength;
        while (tailBytes > maxTailBytes && tailChunks.length > 1) {
          tailBytes -= tailChunks.shift().byteLength;
        }
        if (tailBytes > maxTailBytes) {
          tailChunks[0] = tailChunks[0].subarray(tailBytes - maxTailBytes);
          tailBytes = maxTailBytes;
        }
      };

      let child;
      try {
        child = spawnImpl(argv.cmd, argv.args, {
          env: childEnv,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const rawLog = Buffer.concat(chunks).toString('utf8');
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

        const rawLog = assembleRawLog(chunks, tailChunks, totalBytesSeen, hardCapBytes, maxTailBytes);
        const sanitized = appendFailureBlocks(rawLog, sanitizeLog(rawLog, effectiveMaxLogBytes), 2900, collector.finish());
        const attestation = parseAttestation(rawLog);

        let exitCode = null;
        if (!timedOut && !spawnFailed && signal === null && typeof code === 'number') {
          if (effectiveBackend === 'docker' && (code === 125 || code === 126 || code === 127)) {
            exitCode = null;
          } else {
            exitCode = code;
          }
        }

        if (mode === 'enumerate') {
          const parsedManifest = parseManifestOutput(rawLog);
          const enumOk = !timedOut && exitCode === 0 && parsedManifest.ok;
          resolve({
            exit_code: exitCode,
            timed_out: timedOut,
            log: sanitized,
            backend: effectiveBackend,
            verdict: enumOk ? 'enumerated' : 'infra_error',
            manifest: parsedManifest.parsed,
          });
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

        resolve({
          exit_code: exitCode,
          timed_out: timedOut,
          log: sanitized,
          backend: effectiveBackend,
          tests_ran: attestation ? attestation.ok : 0,
          attested: attestation !== null,
          verdict,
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
