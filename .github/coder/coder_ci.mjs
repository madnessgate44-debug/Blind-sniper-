import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { applyEditsInTree, buildArtifacts, checkPatchPaths } from './coder_runner.js';
import { runSandboxed, enumerateBaseline, sandboxPolicyHash } from './coder_sandbox.js';
import { exitAfterFlush } from './exit_flush.mjs';
import { formatCleanupLine } from './cleanup_line.mjs';
import { buildTestSummary, readTestSummary, redactSecrets } from './test_summary.js';
import { buildPrBody } from './pr_body.mjs';

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const POS_INT_RE = /^[1-9][0-9]*$/;
const ALLOWED_PREFIXES = ['tests/', 'scripts/', 'docs/'];
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const SANDBOX_STEP_NAME = 'Run untrusted tests in sandbox';
const SANDBOX_TIMEOUT_MS = 900000;

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function fail(code, message) {
  if (message) {
    process.stderr.write(`${message}\n`);
  }
  process.exit(code);
}

function parseFlags(args, requiredKeys, optionalKeys = []) {
  const parsed = Object.create(null);
  const requiredSet = new Set(requiredKeys);
  const allowedSet = new Set([...requiredKeys, ...optionalKeys]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      fail(2, `Unexpected positional argument: ${arg}`);
    }
    const eqIdx = arg.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else {
      key = arg.slice(2);
      if (i + 1 >= args.length) {
        fail(2, `Missing value for flag --${key}`);
      }
      val = args[++i];
    }

    if (!allowedSet.has(key)) {
      fail(2, `Unknown flag: --${key}`);
    }
    parsed[key] = val;
  }

  for (const req of requiredSet) {
    if (typeof parsed[req] !== 'string' || parsed[req].length === 0) {
      fail(2, `Missing required flag: --${req}`);
    }
  }

  return parsed;
}

function validateTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    fail(2, 'Invalid task-id');
  }
}

function validateHex64(val, label) {
  if (typeof val !== 'string' || !HEX64_RE.test(val)) {
    fail(2, `Invalid ${label}`);
  }
}

function validateHex40(val, label) {
  if (typeof val !== 'string' || !HEX40_RE.test(val)) {
    fail(2, `Invalid ${label}`);
  }
}

function validatePositiveInt(val, label) {
  if (typeof val !== 'string' || !POS_INT_RE.test(val)) {
    fail(2, `Invalid ${label}`);
  }
  const num = Number(val);
  if (!Number.isSafeInteger(num) || num < 1) {
    fail(2, `Invalid ${label}`);
  }
  return num;
}

function runGit(repoDir, args, opts = {}) {
  return execFileSync('git', args, {
    cwd: repoDir,
    ...opts,
  });
}

function restoreWorkingTree(repoDir) {
  runGit(repoDir, ['reset'], { stdio: 'pipe' });
  runGit(repoDir, ['checkout', '--', '.'], { stdio: 'pipe' });
  runGit(repoDir, ['clean', '-fd', 'tests', 'scripts', 'docs'], { stdio: 'pipe' });
}

function assertBaseAndCleanTree(repoDir, expectedBaseSha) {
  let headSha = '';
  let statusOut = '';
  try {
    headSha = String(runGit(repoDir, ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' })).trim();
    statusOut = String(runGit(repoDir, ['status', '--porcelain'], { encoding: 'utf8', stdio: 'pipe' }));
  } catch {
    fail(8, 'base_mismatch');
  }

  if (headSha !== expectedBaseSha) {
    fail(8, 'base_mismatch');
  }

  if (statusOut.trim().length > 0) {
    fail(8, 'dirty_working_tree');
  }
}

function parseAndCanonicalizeEdits(editsFile) {
  let editsRaw;
  try {
    editsRaw = fs.readFileSync(editsFile, 'utf8');
  } catch {
    fail(2, 'Failed to read edits file');
  }

  let edits;
  try {
    edits = JSON.parse(editsRaw);
  } catch {
    fail(2, 'Invalid JSON in edits file');
  }

  if (!Array.isArray(edits)) {
    fail(2, 'Edits must be a JSON array');
  }

  const canonicalPayload = JSON.stringify(
    edits.map((e) => ({
      path: e && typeof e === 'object' ? e.path : undefined,
      oldText: e && typeof e === 'object' ? e.oldText : undefined,
      newText: e && typeof e === 'object' ? e.newText : undefined,
    }))
  );

  return { edits, canonicalPayload };
}

function evaluateTestJobJson(jobJsonPath, expectedRunId, expectedRunAttempt, expectedHeadSha, expectedJobName = 'test') {
  try {
    const raw = fs.readFileSync(jobJsonPath, 'utf8');
    const job = JSON.parse(raw);
    if (!job || typeof job !== 'object') {
      return { ok: false, reason: 'unreadable_or_invalid_json' };
    }

    if (job.name !== expectedJobName) {
      return { ok: false, reason: 'job_name_not_test' };
    }
    if (job.status !== 'completed') {
      return { ok: false, reason: 'job_status_not_completed' };
    }
    if (job.conclusion !== 'success') {
      return { ok: false, reason: 'job_conclusion_not_success' };
    }
    if (job.run_id !== expectedRunId) {
      return { ok: false, reason: 'run_id_mismatch' };
    }
    if (job.run_attempt !== expectedRunAttempt) {
      return { ok: false, reason: 'run_attempt_mismatch' };
    }
    if (job.head_sha !== expectedHeadSha) {
      return { ok: false, reason: 'head_sha_mismatch' };
    }
    if (!Array.isArray(job.steps)) {
      return { ok: false, reason: 'steps_missing' };
    }

    let foundSandboxStep = false;
    for (const step of job.steps) {
      if (!step || typeof step !== 'object') {
        return { ok: false, reason: 'step_malformed' };
      }
      if (step.conclusion !== 'success' && step.conclusion !== 'skipped') {
        return { ok: false, reason: 'step_not_success' };
      }
      if (step.name === SANDBOX_STEP_NAME) {
        if (step.conclusion === 'success') {
          foundSandboxStep = true;
        } else {
          return { ok: false, reason: 'sandbox_step_not_success' };
        }
      }
    }

    if (!foundSandboxStep) {
      return { ok: false, reason: 'sandbox_step_missing' };
    }

    return { ok: true, reason: null };
  } catch {
    return { ok: false, reason: 'unreadable_or_invalid_json' };
  }
}

async function handlePrepare(args) {
  const flags = parseFlags(args, ['repo', 'edits', 'edits-sha256', 'task-id', 'base-sha', 'out']);
  validateTaskId(flags['task-id']);
  validateHex64(flags['edits-sha256'], 'edits-sha256');
  validateHex40(flags['base-sha'], 'base-sha');

  const repoDir = path.resolve(flags.repo);
  const editsFile = path.resolve(flags.edits);
  const outDir = path.resolve(flags.out);
  const taskId = flags['task-id'];
  const expectedBaseSha = flags['base-sha'];
  const expectedEditsSha = flags['edits-sha256'];

  assertBaseAndCleanTree(repoDir, expectedBaseSha);

  const { edits, canonicalPayload } = parseAndCanonicalizeEdits(editsFile);
  const actualEditsSha = sha256Hex(canonicalPayload);

  if (actualEditsSha !== expectedEditsSha) {
    fail(3, 'edits_hash_mismatch');
  }

  const applyRes = applyEditsInTree({ repoDir, edits });
  if (!applyRes || !applyRes.ok) {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(4, applyRes && applyRes.detail ? applyRes.detail : 'Failed to apply edits');
  }

  const changedPaths = Array.isArray(applyRes.changed) ? applyRes.changed : [];
  if (changedPaths.length === 0) {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(4, 'No changed paths produced');
  }

  fs.mkdirSync(outDir, { recursive: true });

  const artRes = await buildArtifacts({
    repoDir,
    outDir,
    taskId,
    testResult: { exit_code: null, timed_out: false, log: '' },
    changedPaths,
  });

  // buildArtifacts creates test.log and result.json as placeholders; remove them so prepare only leaves diff & hash
  try {
    fs.rmSync(path.join(outDir, 'test.log'), { force: true });
    fs.rmSync(path.join(outDir, 'result.json'), { force: true });
  } catch {
    // ignore
  }

  if (!artRes || !artRes.ok) {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(1, artRes && artRes.detail ? artRes.detail : 'Failed to build artifacts');
  }

  const patchPath = path.join(outDir, 'diff.patch');
  let patchBytes;
  try {
    patchBytes = fs.readFileSync(patchPath);
  } catch {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(1, 'Missing generated diff.patch');
  }

  const patchSha = sha256Hex(patchBytes);
  fs.writeFileSync(path.join(outDir, 'patch_sha256.txt'), `${patchSha}\n`, 'utf8');

  try {
    restoreWorkingTree(repoDir);
  } catch (err) {
    fail(1, `Failed to restore working tree: ${err && err.message ? err.message : 'error'}`);
  }

  process.exit(0);
}

async function handleTest(args) {
  const flags = parseFlags(args, ['repo', 'patch', 'patch-sha256', 'backend', 'out'], ['image']);
  validateHex64(flags['patch-sha256'], 'patch-sha256');

  const backend = flags.backend;
  if (backend !== 'docker' && backend !== 'bwrap') {
    fail(2, 'Invalid backend');
  }

  const image = typeof flags.image === 'string' && flags.image.length > 0 ? flags.image : undefined;
  if (backend === 'docker' && !image) {
    fail(2, 'Missing required flag --image for docker backend');
  }

  const repoDir = path.resolve(flags.repo);
  const patchFile = path.resolve(flags.patch);
  const outDir = path.resolve(flags.out);
  const expectedPatchSha = flags['patch-sha256'];

  let patchBytes;
  try {
    patchBytes = fs.readFileSync(patchFile);
  } catch {
    fail(2, 'Failed to read patch file');
  }

  const actualPatchSha = sha256Hex(patchBytes);
  if (actualPatchSha !== expectedPatchSha) {
    fail(3, 'patch_hash_mismatch');
  }

  const patchText = patchBytes.toString('utf8');
  const pathCheck = checkPatchPaths(patchText, { allowedPrefixes: ALLOWED_PREFIXES });
  if (!pathCheck || !pathCheck.ok || !Array.isArray(pathCheck.paths) || pathCheck.paths.length === 0) {
    fail(6, pathCheck && pathCheck.detail ? pathCheck.detail : 'Patch path validation failed');
  }

  process.stdout.write(`SANDBOX_POLICY_HASH ${sandboxPolicyHash()}\n`);
  const baseline = await enumerateBaseline({
    repoDir,
    backend,
    image,
    timeoutMs: SANDBOX_TIMEOUT_MS,
  });
  if (!baseline || !baseline.ok) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'test_verdict.txt'), 'infra_error\n', 'utf8');
    fs.writeFileSync(path.join(outDir, 'test.log'), baseline && typeof baseline.log === 'string' ? baseline.log : '', 'utf8');
    process.stderr.write('Baseline enumeration failed\n');
    return await exitAfterFlush(9);
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'baseline_manifest.json'), JSON.stringify({ ids: baseline.ids }), 'utf8');

  try {
    runGit(repoDir, ['apply', patchFile], { stdio: 'pipe' });
  } catch {
    fail(5, 'Failed to apply patch');
  }

  const sandboxRes = await runSandboxed({
    repoDir,
    backend,
    image,
    manifestIds: baseline.ids,
    timeoutMs: SANDBOX_TIMEOUT_MS,
  });

  const sanitizedLog = redactSecrets(sandboxRes && typeof sandboxRes.log === 'string' ? sandboxRes.log : '');
  const verdict = sandboxRes && typeof sandboxRes.verdict === 'string' ? sandboxRes.verdict : 'infra_error';
  const failureDigest = sandboxRes && typeof sandboxRes.failure_digest === 'string' ? sandboxRes.failure_digest : '';
  const summaryLog = failureDigest.length > 0 ? sanitizedLog + '\n' + redactSecrets(failureDigest) : sanitizedLog;

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'test.log'), sanitizedLog, 'utf8');
  fs.writeFileSync(path.join(outDir, 'test_verdict.txt'), `${verdict}\n`, 'utf8');

  fs.writeFileSync(path.join(outDir, 'summary.json'),
    JSON.stringify(buildTestSummary({
      verdict,
      exitCode: sandboxRes && sandboxRes.exit_code,
      testsRan: sandboxRes && sandboxRes.tests_ran,
      attested: Boolean(sandboxRes && sandboxRes.attested),
      log: summaryLog,
    }), null, 2) + '\n', 'utf8');
  const token = crypto.randomBytes(16).toString('hex');
  process.stdout.write(`SANDBOX_RESULT verdict=${verdict} verdict_before_cleanup=${sandboxRes && sandboxRes.verdict_before_cleanup !== undefined ? sandboxRes.verdict_before_cleanup : 'none'} attested=${Boolean(sandboxRes && sandboxRes.attested)} tests_ran=${sandboxRes && typeof sandboxRes.tests_ran === 'number' ? sandboxRes.tests_ran : 0} exit_code=${sandboxRes && typeof sandboxRes.exit_code === 'number' ? sandboxRes.exit_code : 'null'} cleanup_failed=${Boolean(sandboxRes && sandboxRes.cleanup_failed)}\n`);
  if (sandboxRes && sandboxRes.cleanup) {
    process.stdout.write(formatCleanupLine(sandboxRes.cleanup) + '\n');
  }
  process.stdout.write(`::stop-commands::${token}\n`);
  if (sanitizedLog.length > 0) {
    process.stdout.write(sanitizedLog.endsWith('\n') ? sanitizedLog : `${sanitizedLog}\n`);
  }
  if (failureDigest.length > 0) {
    process.stdout.write(redactSecrets(failureDigest) + '\n');
  }
  process.stdout.write(`::${token}::\n`);

  if (verdict === 'pass') {
    return await exitAfterFlush(0);
  }
  if (verdict === 'fail' || verdict === 'timeout' || verdict === 'no_tests') {
    return await exitAfterFlush(1);
  }
  return await exitAfterFlush(9);
}

async function handlePublish(args) {
  const flags = parseFlags(args, [
    'repo',
    'edits',
    'edits-sha256',
    'patch-sha256',
    'base-sha',
    'task-id',
    'run-id',
    'run-attempt',
    'test-job-json',
    'test-log',
    'out',
  ], ['source-head-sha', 'test-job-name']);

  const taskId = flags['task-id'];
  const editsShaArg = flags['edits-sha256'];
  const patchShaArg = flags['patch-sha256'];
  const baseShaArg = flags['base-sha'];
  const runIdNum = validatePositiveInt(flags['run-id'], 'run-id');
  const runAttemptNum = validatePositiveInt(flags['run-attempt'], 'run-attempt');

  validateTaskId(taskId);
  validateHex64(editsShaArg, 'edits-sha256');
  validateHex64(patchShaArg, 'patch-sha256');
  validateHex40(baseShaArg, 'base-sha');
  const sourceHeadShaArg = typeof flags['source-head-sha'] === 'string' && flags['source-head-sha'].length > 0 ? flags['source-head-sha'] : baseShaArg;
  validateHex40(sourceHeadShaArg, 'source-head-sha');

  const repoDir = path.resolve(flags.repo);
  const editsFile = path.resolve(flags.edits);
  const testJobJsonFile = path.resolve(flags['test-job-json']);
  const testLogFile = path.resolve(flags['test-log']);
  const outDir = path.resolve(flags.out);

  const { edits, canonicalPayload } = parseAndCanonicalizeEdits(editsFile);
  const actualEditsSha = sha256Hex(canonicalPayload);
  if (actualEditsSha !== editsShaArg) {
    fail(3, 'edits_hash_mismatch');
  }

  assertBaseAndCleanTree(repoDir, baseShaArg);

  const applyRes = applyEditsInTree({ repoDir, edits });
  if (!applyRes || !applyRes.ok) {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(4, applyRes && applyRes.detail ? applyRes.detail : 'Failed to apply edits');
  }

  const changedPaths = Array.isArray(applyRes.changed) ? applyRes.changed : [];
  if (changedPaths.length === 0) {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    fail(4, 'No changed paths produced');
  }

  const tempArtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coder-ci-re-derive-'));
  let rederivedPatchBytes;
  try {
    const artRes = await buildArtifacts({
      repoDir,
      outDir: tempArtDir,
      taskId,
      testResult: { exit_code: null, timed_out: false, log: '' },
      changedPaths,
    });
    if (!artRes || !artRes.ok) {
      fail(1, artRes && artRes.detail ? artRes.detail : 'Failed to build re-derived artifacts');
    }
    rederivedPatchBytes = fs.readFileSync(path.join(tempArtDir, 'diff.patch'));
  } catch (err) {
    fail(1, `Failed to read re-derived patch: ${err && err.message ? err.message : 'error'}`);
  } finally {
    try {
      restoreWorkingTree(repoDir);
    } catch {
      // ignore cleanup error
    }
    try {
      fs.rmSync(tempArtDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  const actualPatchSha = sha256Hex(rederivedPatchBytes);
  if (actualPatchSha !== patchShaArg) {
    fail(3, 'patch_hash_mismatch');
  }

  const rederivedPatchText = rederivedPatchBytes.toString('utf8');
  const pathCheck = checkPatchPaths(rederivedPatchText, { allowedPrefixes: ALLOWED_PREFIXES });
  if (!pathCheck || !pathCheck.ok || !Array.isArray(pathCheck.paths) || pathCheck.paths.length === 0) {
    fail(6, pathCheck && pathCheck.detail ? pathCheck.detail : 'Patch path validation failed');
  }

  const jobNameFlag = typeof flags['test-job-name'] === 'string' && flags['test-job-name'].length > 0 ? flags['test-job-name'] : 'test';
  if (!/^test(-r[23])?$/.test(jobNameFlag)) { fail(2, 'invalid_test_job_name'); }
  const testEval = evaluateTestJobJson(testJobJsonFile, runIdNum, runAttemptNum, sourceHeadShaArg, jobNameFlag);
  const testOk = testEval.ok === true;

  let logBytes = Buffer.alloc(0);
  if (fs.existsSync(testLogFile)) {
    try {
      logBytes = fs.readFileSync(testLogFile);
    } catch {
      logBytes = Buffer.alloc(0);
    }
  }
  const logSha256 = sha256Hex(logBytes);

  let statRaw = '';
  try {
    statRaw = runGit(repoDir, ['apply', '--stat'], {
      input: rederivedPatchBytes,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    statRaw = '';
  }
  const diffStat = statRaw.length > 2000 ? statRaw.slice(0, 2000) : statRaw;

  const testsExitCode = testOk ? 0 : 1;
  const testSummary = readTestSummary(path.join(path.dirname(testLogFile), 'summary.json'));
  const branch = `bs/${taskId}`;

  fs.mkdirSync(outDir, { recursive: true });

  const resultObj = {
    branch,
    diff_stat: diffStat,
    tests_exit_code: testsExitCode,
    log_sha256: logSha256,
    edits_sha256: actualEditsSha,
    patch_sha256: actualPatchSha,
  };

  if (testSummary) { resultObj.test_summary = testSummary; }
  if (!testOk) {
    resultObj.rejection_reason = testEval.reason || 'unknown';
    process.stderr.write(`publish_rejected: ${resultObj.rejection_reason}\n`);
    fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(resultObj, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(outDir, 'published.txt'), 'no\n', 'utf8');
    process.exit(0);
  }

  let remoteExists = false;
  try {
    runGit(repoDir, ['ls-remote', '--exit-code', '--heads', 'origin', branch], { stdio: 'pipe' });
    remoteExists = true;
  } catch (err) {
    if (err && err.status === 2) {
      remoteExists = false;
    } else {
      fail(1, 'Failed to query remote branch state');
    }
  }

  if (remoteExists) {
    fail(7, `Remote branch already exists: ${branch}`);
  }

  const tempPatchFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-ci-patch-')), 'rederived.patch');
  try {
    fs.writeFileSync(tempPatchFile, rederivedPatchBytes);
    runGit(repoDir, ['checkout', '-b', branch], { stdio: 'pipe' });
    runGit(repoDir, ['apply', tempPatchFile], { stdio: 'pipe' });
    runGit(repoDir, ['add', '--', ...pathCheck.paths], { stdio: 'pipe' });
    runGit(
      repoDir,
      [
        '-c',
        `user.name=${BOT_NAME}`,
        '-c',
        `user.email=${BOT_EMAIL}`,
        'commit',
        '-m',
        `blind-sniper coder ${taskId}`,
      ],
      { stdio: 'pipe' }
    );
    runGit(repoDir, ['push', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'pipe' });
  } catch (err) {
    fail(1, `Publish git operation failed: ${err && err.message ? err.message : 'error'}`);
  } finally {
    try {
      fs.rmSync(path.dirname(tempPatchFile), { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(resultObj, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'published.txt'), 'yes\n', 'utf8');
  const roundFromJob = jobNameFlag === 'test' ? 1 : jobNameFlag === 'test-r2' ? 2 : 3;
  const prBody = buildPrBody({ taskId, branch, paths: pathCheck.paths, round: roundFromJob, diffStat: diffStat, testSummary: testSummary, editsSha256: actualEditsSha, patchSha256: actualPatchSha });
  if (prBody.ok) {
    fs.writeFileSync(path.join(outDir, 'pr_body.md'), prBody.body + '\n', 'utf8');
  }
  process.exit(0);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    fail(2, 'Missing subcommand');
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (subcommand === 'prepare') {
    await handlePrepare(rest);
  } else if (subcommand === 'test') {
    await handleTest(rest);
  } else if (subcommand === 'publish') {
    await handlePublish(rest);
  } else {
    fail(2, `Unknown subcommand: ${subcommand}`);
  }
}

main().catch((err) => {
  fail(1, err && err.message ? err.message : 'Unhandled error');
});
