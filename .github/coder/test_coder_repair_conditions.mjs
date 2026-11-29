import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

test('verify workflow repair conditions', () => {
  const workflowPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'blind-sniper-coder.yml');
  const raw = execFileSync('python3', ['-c', 'import sys,yaml,json;print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', workflowPath], { encoding: 'utf8' });
  const workflow = JSON.parse(raw);
  const jobs = workflow.jobs;

  const prep2If = jobs.prepare2.if;
  assert.ok(prep2If.includes('always()'), 'prepare2 should have always()');
  assert.ok(prep2If.includes("needs.repair2.result == 'success'"), 'prepare2 should check repair2 success');
  assert.ok(prep2If.includes("needs.repair2.outputs.ran == 'true'"), 'prepare2 should check repair2 ran');

  const test2If = jobs.test2.if;
  assert.ok(test2If.includes('always()'), 'test2 should have always()');
  assert.ok(test2If.includes("needs.prepare2.result == 'success'"), 'test2 should check prepare2 success');

  const prep3If = jobs.prepare3.if;
  assert.ok(prep3If.includes('always()'), 'prepare3 should have always()');
  assert.ok(prep3If.includes("needs.repair3.result == 'success'"), 'prepare3 should check repair3 success');
  assert.ok(prep3If.includes("needs.repair3.outputs.ran == 'true'"), 'prepare3 should check repair3 ran');

  const test3If = jobs.test3.if;
  assert.ok(test3If.includes('always()'), 'test3 should have always()');
  assert.ok(test3If.includes("needs.prepare3.result == 'success'"), 'test3 should check prepare3 success');
});
