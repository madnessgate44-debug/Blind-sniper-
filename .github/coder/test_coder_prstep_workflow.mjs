import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workflowPath = join(__dirname, '..', 'workflows', 'blind-sniper-coder.yml');
const doc = JSON.parse(
  execFileSync('python3', [
    '-c',
    'import sys,yaml,json;print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
    workflowPath
  ], { encoding: 'utf8' })
);

test('publish permissions are correct', () => {
  assert.deepEqual(doc.jobs.publish.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    actions: 'read',
    'id-token': 'write'
  });
});

test('no other job has pull-requests permission', () => {
  for (const [jobName, job] of Object.entries(doc.jobs)) {
    if (jobName === 'publish') continue;
    if (job.permissions) {
      assert.equal(job.permissions['pull-requests'], undefined);
    }
  }
});

test('publish job has the correct draft pull request step', () => {
  const steps = doc.jobs.publish.steps;
  const uploadIdx = steps.findIndex(s => s.name === 'Upload result artifact');
  assert.notEqual(uploadIdx, -1, 'Upload result artifact step must exist');

  const prStepIdx = steps.findIndex(s => s.name === 'Open draft pull request');
  assert.equal(prStepIdx, uploadIdx + 1, 'Open draft pull request must come immediately after Upload result artifact');
  assert.equal(prStepIdx, steps.length - 1, 'Open draft pull request must be the last step');

  const prStep = steps[prStepIdx];
  assert.equal(prStep['continue-on-error'], true);
  assert.equal(prStep.env.GH_TOKEN, '${{ github.token }}');

  const runText = prStep.run;
  assert.ok(runText.includes('gh pr create --draft'));
  assert.ok(runText.includes('--base main'));
  assert.ok(runText.includes('--body-file'));
  assert.ok(!runText.includes('merge'));
  assert.ok(!runText.includes('gh pr ready'));
});

test('run text does not interpolate ${{ in script body', () => {
  const prStep = doc.jobs.publish.steps.find(s => s.name === 'Open draft pull request');
  // Inputs must be passed via env, not directly in run text
  assert.ok(!prStep.run.includes('${{ inputs.'));
});

test('top-level permissions are empty', () => {
  assert.deepEqual(doc.permissions, {});
});
