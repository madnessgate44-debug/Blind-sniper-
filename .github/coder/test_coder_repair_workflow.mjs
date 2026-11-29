import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workflowPath = join(__dirname, '..', 'workflows', 'blind-sniper-coder.yml');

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

test('1. Job set is exactly claim, prepare, test, repair2, prepare2, test2, repair3, prepare3, test3, publish', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  const jobNames = Object.keys(doc.jobs);
  const expected = [
    'claim',
    'prepare',
    'test',
    'repair2',
    'prepare2',
    'test2',
    'repair3',
    'prepare3',
    'test3',
    'publish',
  ];
  assert.deepEqual(jobNames, expected);
});

test('2. test2 and test3 have correct configuration', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  for (const name of ['test2', 'test3']) {
    const job = doc.jobs[name];
    assert.equal(job.name, name === 'test2' ? 'test-r2' : 'test-r3');
    assert.deepEqual(job.permissions, {});

    const jobStr = JSON.stringify(job);
    assert.equal(/token|oidc|secret|gh_token|id-token|needs\.claim\.outputs/i.test(jobStr), false);

    const stepsJson = JSON.stringify((job.steps || []).map(s => ({ env: s.env, run: s.run })));
    const envJson = JSON.stringify(job.env || {});
    const combined = stepsJson + envJson;
    assert.equal(/token|oidc|secret|gh_token|id-token|needs\.claim\.outputs/i.test(combined), false);

    const sandboxStep = job.steps.find(s => s.run && s.run.includes('coder_ci.mjs test'));
    assert.ok(sandboxStep, `sandbox step not found in ${name}`);
    assert.ok(sandboxStep.run.includes('--backend docker'));
    assert.ok(sandboxStep.run.includes('--image "$SANDBOX_IMAGE"'));
  }
});

test('3. repair2 and repair3 permissions and run text constraints', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  for (const name of ['repair2', 'repair3']) {
    const job = doc.jobs[name];
    assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });

    for (const step of job.steps || []) {
      if (!step.run) continue;
      assert.ok(step.run.includes('/coder/repair'));
      assert.ok(step.run.includes('--fail-with-body'));
      assert.ok(step.run.includes('::add-mask::'));
      assert.equal(step.run.includes('eval '), false);
      assert.equal(step.run.includes('bash -c'), false);
      assert.equal(step.run.includes('sh -c'), false);
      assert.equal(/\$\{\{/.test(step.run), false);
    }
  }
});

test('4. Round chain and conditions', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  assert.deepEqual(doc.jobs.repair2.needs, ['claim', 'prepare', 'test']);
  assert.ok(doc.jobs.repair2.if.includes("needs.test.result == 'failure'"));

  assert.deepEqual(doc.jobs.repair3.needs, ['claim', 'repair2', 'prepare2', 'test2']);
  assert.ok(doc.jobs.repair3.if.includes("needs.test2.result == 'failure'"));
  assert.ok(doc.jobs.repair3.if.includes("needs.repair2.outputs.ran == 'true'"));

  assert.deepEqual(doc.jobs.prepare2.needs, ['claim', 'repair2']);
  assert.ok(doc.jobs.prepare2.if.includes("needs.repair2.outputs.ran == 'true'"));

  assert.deepEqual(doc.jobs.prepare3.needs, ['claim', 'repair3']);
  assert.ok(doc.jobs.prepare3.if.includes("needs.repair3.outputs.ran == 'true'"));

  assert.deepEqual(doc.jobs.test2.needs, ['prepare2']);
  assert.deepEqual(doc.jobs.test3.needs, ['prepare3']);
});

test('5. The repair run script only proceeds when summary verdict is fail', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  for (const name of ['repair2', 'repair3']) {
    const job = doc.jobs[name];
    const repairStep = job.steps.find(s => s.run && s.run.includes('/coder/repair'));
    assert.ok(repairStep.run.includes('.verdict == "fail"'));
  }
});

test('6. publish needs and configuration', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  const pub = doc.jobs.publish;
  const expectedNeeds = [
    'claim',
    'prepare',
    'test',
    'repair2',
    'prepare2',
    'test2',
    'repair3',
    'prepare3',
    'test3',
  ];
  assert.deepEqual(pub.needs, expectedNeeds);

  const pubRun = pub.steps.find(s => s.run && s.run.includes('coder_ci.mjs publish')).run;
  assert.ok(pubRun.includes('test-r2'));
  assert.ok(pubRun.includes('test-r3'));
  assert.ok(pubRun.includes('--test-job-name'));
  assert.ok(pub.if.includes("needs.claim.result == 'success'"));
  assert.ok(pub.if.includes("needs.prepare.result == 'success'"));
});

test('7. Total cap in the workflow is exactly 2 repair calls', () => {
  const { doc } = parseWorkflowYaml(workflowPath);
  const repairJobs = Object.entries(doc.jobs).filter(([_, job]) => {
    return (job.steps || []).some(s => s.run && s.run.includes('/coder/repair'));
  });
  assert.deepEqual(repairJobs.map(([name]) => name), ['repair2', 'repair3']);
});
