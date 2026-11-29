import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workflowPath = join(__dirname, '..', 'workflows', 'blind-sniper-coder.yml');

const EXPECTED_SANDBOX_IMAGE =
  'python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016';

const SHA_PIN_ALLOWLIST = new Map([
  ['actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5', '# v4.3.1'],
  ['actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02', '# v4.6.2'],
  ['actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093', '# v4.3.0'],
]);

function parseWorkflowYaml(filePath) {
  const rawYaml = readFileSync(filePath, 'utf8');
  const jsonText = execFileSync(
    'python3',
    [
      '-c',
      'import sys,yaml,json;print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
      filePath,
    ],
    { encoding: 'utf8' }
  );
  return { rawYaml, doc: JSON.parse(jsonText) };
}

function getTrigger(doc) {
  if (doc && Object.prototype.hasOwnProperty.call(doc, 'on')) {
    return doc.on;
  }
  if (doc && Object.prototype.hasOwnProperty.call(doc, true)) {
    return doc[true];
  }
  return undefined;
}

function collectAllSteps(doc) {
  const jobs = doc?.jobs ?? {};
  const result = [];
  for (const [jobName, job] of Object.entries(jobs)) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    for (const step of steps) {
      result.push({ jobName, job, step });
    }
  }
  return result;
}

function checkTopLevelAndTrigger(doc, rawYaml) {
  const violations = [];
  if (doc?.name !== 'Blind Sniper Coder') {
    violations.push(`Expected workflow name "Blind Sniper Coder", got ${JSON.stringify(doc?.name)}`);
  }
  if (JSON.stringify(doc?.permissions ?? null) !== JSON.stringify({})) {
    violations.push(`Expected top-level permissions {}, got ${JSON.stringify(doc?.permissions)}`);
  }
  if (doc?.env?.SANDBOX_IMAGE !== undefined) {
    violations.push('Top-level env.SANDBOX_IMAGE must not exist; the image is built in the test job');
  }

  const trigger = getTrigger(doc);
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
    violations.push('Trigger must be an object with only workflow_dispatch');
    return violations;
  }
  const triggerKeys = Object.keys(trigger);
  if (triggerKeys.length !== 1 || triggerKeys[0] !== 'workflow_dispatch') {
    violations.push(`Expected only workflow_dispatch trigger, got: ${triggerKeys.join(', ')}`);
  }
  const inputs = trigger?.workflow_dispatch?.inputs;
  if (!inputs || typeof inputs !== 'object') {
    violations.push('workflow_dispatch must define inputs');
    return violations;
  }
  const inputKeys = Object.keys(inputs);
  if (inputKeys.length !== 1 || inputKeys[0] !== 'task_id') {
    violations.push(`Expected exactly one input task_id, got: ${inputKeys.join(', ')}`);
  }
  const taskIdInput = inputs.task_id;
  if (taskIdInput?.type !== 'string' || taskIdInput?.required !== true) {
    violations.push('task_id input must have type: string and required: true');
  }
  const conc = doc?.concurrency;
  if (!conc || typeof conc !== 'object') {
    violations.push('Expected concurrency configuration');
  } else {
    if (typeof conc.group !== 'string' || !conc.group.includes('inputs.task_id')) {
      violations.push('Concurrency group must be per task_id');
    }
    if (conc['cancel-in-progress'] !== false) {
      violations.push('Concurrency cancel-in-progress must be false');
    }
  }
  if (typeof rawYaml === 'string' && rawYaml.includes('secrets.')) {
    violations.push('Workflow must not reference secrets.*');
  }
  return violations;
}

function checkJobGraphAndPermissions(doc) {
  const violations = [];
  const jobs = doc?.jobs ?? {};
  const expectedJobs = ['claim', 'prepare', 'test', 'publish'];
  for (const name of expectedJobs) {
    if (!jobs[name]) {
      violations.push(`Missing required job "${name}"`);
    }
  }
  if (jobs.test && jobs.test.name !== 'test') {
    violations.push(`Test job name must be exactly "test", got ${JSON.stringify(jobs.test.name)}`);
  }

  const toNeedsArray = (n) => (Array.isArray(n) ? n : n ? [n] : []);
  const prepNeeds = toNeedsArray(jobs.prepare?.needs);
  if (prepNeeds.length !== 1 || prepNeeds[0] !== 'claim') {
    violations.push(`prepare needs must be ["claim"], got ${JSON.stringify(jobs.prepare?.needs)}`);
  }
  const testNeeds = toNeedsArray(jobs.test?.needs);
  if (testNeeds.length !== 1 || testNeeds[0] !== 'prepare') {
    violations.push(`test needs must be ["prepare"], got ${JSON.stringify(jobs.test?.needs)}`);
  }
  const pubNeeds = toNeedsArray(jobs.publish?.needs);
  for (const dep of ['claim', 'prepare', 'test']) {
    if (!pubNeeds.includes(dep)) {
      violations.push(`publish needs missing "${dep}"`);
    }
  }

  const pubIf = String(jobs.publish?.if ?? '');
  if (!pubIf.includes('always()')) {
    violations.push('publish if condition must contain always()');
  }
  if (!pubIf.includes("needs.claim.result == 'success'")) {
    violations.push("publish if condition must require needs.claim.result == 'success'");
  }
  if (!pubIf.includes("needs.prepare.result == 'success'")) {
    violations.push("publish if condition must require needs.prepare.result == 'success'");
  }

  if (
    JSON.stringify(jobs.claim?.permissions ?? null) !==
    JSON.stringify({ contents: 'read', 'id-token': 'write' })
  ) {
    violations.push(`claim permissions invalid: ${JSON.stringify(jobs.claim?.permissions)}`);
  }
  if (JSON.stringify(jobs.prepare?.permissions ?? null) !== JSON.stringify({ contents: 'read' })) {
    violations.push(`prepare permissions invalid: ${JSON.stringify(jobs.prepare?.permissions)}`);
  }
  if (JSON.stringify(jobs.test?.permissions ?? null) !== JSON.stringify({})) {
    violations.push(`test permissions must be {}, got ${JSON.stringify(jobs.test?.permissions)}`);
  }

  const pubPerms = jobs.publish?.permissions ?? {};
  if (
    pubPerms['id-token'] !== 'write' ||
    pubPerms.contents !== 'write' ||
    pubPerms.actions !== 'read'
  ) {
    violations.push(`publish permissions invalid: ${JSON.stringify(jobs.publish?.permissions)}`);
  }

  for (const [jobName, job] of Object.entries(jobs)) {
    const perms = job?.permissions ?? {};
    if (perms['id-token'] === 'write' && jobName !== 'claim' && jobName !== 'publish' && jobName !== 'repair2' && jobName !== 'repair3') {
      violations.push(`id-token: write not allowed in job "${jobName}"`);
    }
    if (perms.contents === 'write' && jobName !== 'publish') {
      violations.push(`contents: write not allowed in job "${jobName}"`);
    }
    if ((perms['id-token'] === 'write' || perms.contents === 'write') && jobName === 'publish') {
      if (perms.actions !== 'read') {
        violations.push(`publish with id-token/contents write requires actions: read`);
      }
    }
  }
  return violations;
}

function checkNoSecretsAndAllowedActions(doc, rawYaml) {
  const violations = [];
  if (rawYaml.includes('secrets.')) {
    violations.push('Workflow must not reference secrets.*');
  }
  if (rawYaml.includes('pull_request_target')) {
    violations.push('Workflow must not use pull_request_target');
  }
  if (/\bgit\s+push\b/.test(rawYaml)) {
    violations.push('Workflow text must not use git push');
  }

  const shaRegex = /^[^@\s]+@[0-9a-f]{40}$/;
  for (const { jobName, step } of collectAllSteps(doc)) {
    if (typeof step?.uses === 'string') {
      if (!shaRegex.test(step.uses)) {
        violations.push(`Action "${step.uses}" in job "${jobName}" is not pinned to a 40-hex SHA`);
      }
      const expectedComment = SHA_PIN_ALLOWLIST.get(step.uses);
      if (!expectedComment) {
        violations.push(`Disallowed action SHA "${step.uses}" in job "${jobName}"`);
      } else if (typeof rawYaml === 'string') {
        const escapedUses = step.uses.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const linePattern = new RegExp(`uses:\\s*${escapedUses}\\s*#\\s*v[0-9]+\\.[0-9]+\\.[0-9]+`);
        if (!linePattern.test(rawYaml)) {
          violations.push(`Action "${step.uses}" missing trailing version comment in raw YAML`);
        }
      }
    }
  }
  return violations;
}

function checkRunInterpolationAndTaskIdValidation(doc) {
  const violations = [];
  const jobs = doc?.jobs ?? {};
  for (const [jobName, job] of Object.entries(jobs)) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const runSteps = steps.filter((s) => typeof s?.run === 'string');
    if (runSteps.length === 0) {
      violations.push(`Job "${jobName}" has no run steps`);
      continue;
    }
    const hasRegexValidation = runSteps.some((s) =>
      s.run.includes('^[A-Za-z0-9_-]{1,80}$')
    );
    if (!hasRegexValidation) {
      violations.push(`Job "${jobName}" missing regex ^[A-Za-z0-9_-]{1,80}$ validation`);
    }
    for (const step of runSteps) {
      if (step.run.includes('${{')) {
        violations.push(`Expression \${{ found inside run script in job "${jobName}"`);
      }
    }
  }
  return violations;
}

function checkCheckoutCredentialsAndTestIsolation(doc) {
  const violations = [];
  const jobs = doc?.jobs ?? {};
  for (const jobName of ['claim', 'prepare', 'test']) {
    const steps = Array.isArray(jobs[jobName]?.steps) ? jobs[jobName].steps : [];
    for (const step of steps) {
      if (typeof step?.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
        if (step?.with?.['persist-credentials'] !== false) {
          violations.push(`Job "${jobName}" checkout must have persist-credentials: false`);
        }
      }
    }
  }

  for (const { jobName, step } of collectAllSteps(doc)) {
    if (jobName === 'test') {
      if (step?.with?.['persist-credentials'] !== undefined && step?.with?.['persist-credentials'] !== false) {
        violations.push('Test job must not persist credentials');
      }
      const stepEnvObj = step?.env ?? {};
      const stepEnvStr = JSON.stringify(stepEnvObj);
      if (stepEnvStr.includes('needs.claim.outputs')) {
        violations.push('Test job must not reference needs.claim.outputs');
      }
      if (/token|oidc|secret|gh_token/i.test(stepEnvStr)) {
        violations.push('Test job env must not contain token/OIDC/secret/GH_TOKEN references');
      }
      if (Object.prototype.hasOwnProperty.call(stepEnvObj, 'GH_TOKEN')) {
        violations.push('Test job step env must not set GH_TOKEN');
      }
      if (typeof step?.run === 'string') {
        if (/\b(python3?|pytest|npm|make|unittest)\b/.test(step.run)) {
          violations.push(`Test job step "${step.name}" directly runs forbidden runner/test tool`);
        }
        if (/secrets\.|id-token|github\.token|GH_TOKEN/i.test(step.run)) {
          violations.push(`Test job step "${step.name}" references forbidden token/secret`);
        }
      }
    } else if (
      step?.with?.['persist-credentials'] !== undefined &&
      step?.with?.['persist-credentials'] !== false &&
      jobName !== 'publish'
    ) {
      violations.push(`Only publish may persist credentials, found in "${jobName}"`);
    }
  }

  const testJob = jobs.test;
  if (testJob?.['timeout-minutes'] !== 20) {
    violations.push(`Test job timeout-minutes must be 20, got ${testJob?.['timeout-minutes']}`);
  }
  const testEnvObj = testJob?.env ?? {};
  const testEnvStr = JSON.stringify(testEnvObj);
  if (testEnvStr.includes('needs.claim.outputs')) {
    violations.push('Test job-level env must not reference needs.claim.outputs');
  }
  if (/token|oidc|secret|gh_token/i.test(testEnvStr)) {
    violations.push('Test job-level env must not contain token/OIDC/secret/GH_TOKEN references');
  }

  const testSteps = Array.isArray(testJob?.steps) ? testJob.steps : [];
  const buildStep = testSteps.find((s) => s?.name === 'Build sandbox image');
  if (!buildStep || typeof buildStep.run !== 'string' || !buildStep.run.includes('.github/coder/Dockerfile.sandbox') || !buildStep.run.includes('docker image inspect') || !buildStep.run.includes('GITHUB_ENV')) {
    violations.push('Test job must build the sandbox image from .github/coder/Dockerfile.sandbox and export its ID');
  }
  if (testSteps.some((s) => typeof s?.run === 'string' && /docker pull/.test(s.run))) {
    violations.push('Test job must not pull a registry image');
  }
  const sandboxStep = testSteps.find((s) => s?.name === 'Run untrusted tests in sandbox');
  if (!sandboxStep || typeof sandboxStep.run !== 'string') {
    violations.push('Test job missing step named exactly "Run untrusted tests in sandbox"');
  } else {
    const run = sandboxStep.run;
    if (!run.includes('coder_ci.mjs test') || !run.includes('--backend docker')) {
      violations.push('Sandbox step must invoke coder_ci.mjs test with --backend docker');
    }
    if (!run.includes('--image')) {
      violations.push('Sandbox step must pass --image');
    }
    if (!run.includes('^sha256:[0-9a-f]{64}$')) {
      violations.push('Sandbox step must validate the local image ID with ^sha256:[0-9a-f]{64}$');
    }
    if (!run.includes('"$SANDBOX_IMAGE"')) {
      violations.push('Sandbox step must pass "$SANDBOX_IMAGE"');
    }
    if (run.includes('--backend local')) {
      violations.push('Sandbox step must not use --backend local');
    }
  }

  return violations;
}

function checkClaimPrepareAndPublishDetails(doc) {
  const violations = [];
  const jobs = doc?.jobs ?? {};

  const claimOutputs = jobs.claim?.outputs ?? {};
  if (!String(claimOutputs.edits_sha256 ?? '').includes('edits_sha256')) {
    violations.push('Claim job must expose edits_sha256 output');
  }
  if (!String(claimOutputs.base_sha ?? '').includes('github.sha')) {
    violations.push('Claim job must expose base_sha output');
  }
  const claimRuns = (jobs.claim?.steps ?? []).map((s) => s?.run ?? '').join('\n');
  if (!claimRuns.includes('::add-mask::')) {
    violations.push('Claim job must mask OIDC token using ::add-mask::');
  }
  if (!claimRuns.includes('/coder/claim') || !claimRuns.includes('--fail-with-body')) {
    violations.push('Claim job must POST to /coder/claim with --fail-with-body');
  }

  const prepOutputs = jobs.prepare?.outputs ?? {};
  if (!String(prepOutputs.patch_sha256 ?? '').includes('patch_sha256')) {
    violations.push('Prepare job must expose patch_sha256 output');
  }

  const pubSteps = Array.isArray(jobs.publish?.steps) ? jobs.publish.steps : [];
  const downloadsPatch = pubSteps.some(
    (s) =>
      typeof s?.uses === 'string' &&
      s.uses.startsWith('actions/download-artifact@') &&
      s?.with?.name === 'patch'
  );
  if (downloadsPatch) {
    violations.push('Publish job must not download the patch artifact');
  }

  const pubRuns = pubSteps.map((s) => s?.run ?? '').join('\n');
  if (!pubRuns.includes('gh api') || !pubRuns.includes('/jobs')) {
    violations.push('Publish job must query test job record via gh api');
  }
  if (/(cat|grep|jq)\b[^\n]*out\/test\.log/.test(pubRuns) || pubRuns.includes('test_exit_code')) {
    violations.push('Publish job must not read out/test.log content or test_exit_code file for decision');
  }
  if (!pubRuns.includes('/coder/result')) {
    violations.push('Publish job must POST result to /coder/result');
  }
  for (const field of [
    'branch',
    'diff_stat',
    'tests_exit_code',
    'log_sha256',
    'edits_sha256',
    'patch_sha256',
  ]) {
    if (!pubRuns.includes(field)) {
      violations.push(`Publish job result payload missing field "${field}"`);
    }
  }

  const testLogDownloadStep = pubSteps.find(
    (s) =>
      typeof s?.uses === 'string' &&
      s.uses.startsWith('actions/download-artifact@') &&
      s?.with?.name === 'test-log'
  );
  if (!testLogDownloadStep || testLogDownloadStep['continue-on-error'] !== true) {
    violations.push('Publish job test-log download step must have continue-on-error: true');
  }

  return violations;
}

function runAllLintChecks(doc, rawYaml) {
  return [
    ...checkTopLevelAndTrigger(doc, rawYaml),
    ...checkJobGraphAndPermissions(doc),
    ...checkNoSecretsAndAllowedActions(doc, rawYaml),
    ...checkRunInterpolationAndTaskIdValidation(doc),
    ...checkCheckoutCredentialsAndTestIsolation(doc),
    ...checkClaimPrepareAndPublishDetails(doc),
  ];
}

test('parses blind-sniper-coder.yml via python3 PyYAML into JSON', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  assert.equal(typeof doc, 'object');
  assert.notEqual(doc, null);
});

test('passes all hardened trust-model lint checks on current workflow', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  const violations = runAllLintChecks(doc, rawYaml);
  assert.deepEqual(violations, []);
});

test('negative control 1: unpinned action tag', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  doc.jobs.claim.steps[0].uses = 'actions/checkout@v4';
  const violations = runAllLintChecks(doc, '');
  assert.ok(violations.length > 0);
});

test('negative control 2: test job gets contents: read', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.test.permissions = { contents: 'read' };
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 3: test job env includes GH_TOKEN', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.test.steps[2].env = { ...(doc.jobs.test.steps[2].env ?? {}), GH_TOKEN: 'bad' };
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 4: test job step runs python3 -m unittest', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.test.steps[2].run = 'python3 -m unittest discover';
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 5: sandbox step uses --backend local', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  const step = doc.jobs.test.steps.find((s) => s.name === 'Run untrusted tests in sandbox');
  step.run = step.run.replace('--backend docker', '--backend local');
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 6: sandbox step missing --image', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  const step = doc.jobs.test.steps.find((s) => s.name === 'Run untrusted tests in sandbox');
  step.run = step.run.replace('--image "$SANDBOX_IMAGE"', '');
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 7: test job without the image build step', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.test.steps = doc.jobs.test.steps.filter((s) => s.name !== 'Build sandbox image');
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 8: run script containing ${{ inputs.task_id }}', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.prepare.steps[2].run += '\necho "${{ inputs.task_id }}"\n';
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 9: publish downloading patch artifact', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.publish.steps.splice(1, 0, {
    name: 'Download patch artifact',
    uses: 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093',
    with: { name: 'patch', path: 'out' },
  });
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 10: publish reading out/test.log with grep', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  const pubRunStep = doc.jobs.publish.steps.find((s) => typeof s.run === 'string');
  pubRunStep.run += '\ngrep -E "FAIL|ERROR" out/test.log || true\n';
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 11: test job renamed', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  doc.jobs.test.name = 'untrusted-test';
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});

test('negative control 12: test job step renamed', () => {
  const { doc, rawYaml } = parseWorkflowYaml(workflowPath);
  const step = doc.jobs.test.steps.find((s) => s.name === 'Run untrusted tests in sandbox');
  step.name = 'Execute sandbox tests';
  const violations = runAllLintChecks(doc, rawYaml);
  assert.ok(violations.length > 0);
});
