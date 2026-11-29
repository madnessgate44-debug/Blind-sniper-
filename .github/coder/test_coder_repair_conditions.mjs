import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const workflowPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'blind-sniper-coder.yml');
const workflow = JSON.parse(
  execFileSync('python3', ['-c', 'import sys,yaml,json;print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', workflowPath], { encoding: 'utf8' })
);

const jobs = workflow.jobs || {};

test('prepare2 job conditions', () => {
  assert.ok(jobs.prepare2, 'job prepare2 should exist');
  const cond = jobs.prepare2.if || '';
  assert.ok(cond.includes('always()'), 'should include always()');
  assert.ok(cond.includes("needs.repair2.result == 'success'"), "should check needs.repair2.result == 'success'");
  assert.ok(cond.includes("needs.repair2.outputs.ran == 'true'"), "should check needs.repair2.outputs.ran == 'true'");
});

test('test2 job conditions', () => {
  assert.ok(jobs.test2, 'job test2 should exist');
  const cond = jobs.test2.if || '';
  assert.ok(cond.includes('always()'), 'should include always()');
  assert.ok(cond.includes("needs.prepare2.result == 'success'"), "should check needs.prepare2.result == 'success'");
});

test('prepare3 job conditions', () => {
  assert.ok(jobs.prepare3, 'job prepare3 should exist');
  const cond = jobs.prepare3.if || '';
  assert.ok(cond.includes('always()'), 'should include always()');
  assert.ok(cond.includes("needs.repair3.result == 'success'"), "should check needs.repair3.result == 'success'");
  assert.ok(cond.includes("needs.repair3.outputs.ran == 'true'"), "should check needs.repair3.outputs.ran == 'true'");
});

test('test3 job conditions', () => {
  assert.ok(jobs.test3, 'job test3 should exist');
  const cond = jobs.test3.if || '';
  assert.ok(cond.includes('always()'), 'should include always()');
  assert.ok(cond.includes("needs.prepare3.result == 'success'"), "should check needs.prepare3.result == 'success'");
});
