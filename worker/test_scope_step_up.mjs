import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskToolScopeOk, TASK_SCOPE_TOOLS } from './scope_step_up.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('taskToolScopeOk checks correctly', () => {
  const taskTools = ['create_task', 'plan_task', 'request_approval', 'dispatch_agent', 'run_tests'];
  for (const t of taskTools) {
    assert.equal(taskToolScopeOk(t, ['mcp:read']), false);
    assert.equal(taskToolScopeOk(t, undefined), false);
    assert.equal(taskToolScopeOk(t, ['mcp:read', 'mcp:task']), true);
  }

  const readTools = ['get_task_status', 'get_task_result', 'blind_sniper_status'];
  for (const t of readTools) {
    assert.equal(taskToolScopeOk(t, ['mcp:read']), true);
  }
});

test('worker.js contains correct imports and guard positioning', () => {
  const workerPath = path.join(__dirname, 'worker.js');
  const content = fs.readFileSync(workerPath, 'utf8');

  assert.match(content, /import \{.*insufficientScope.*\} from '@cloudflare\/workers-oauth-provider'/);
  assert.match(content, /taskToolScopeOk\(toolName, scope\)/);

  const guardIdx = content.indexOf('taskToolScopeOk(toolName, scope)');
  const callIdx = content.indexOf('await callTaskTool(');

  assert.notEqual(guardIdx, -1);
  assert.notEqual(callIdx, -1);
  assert.ok(guardIdx < callIdx, 'guard must come before callTaskTool');
  assert.match(content, /\[\s*'mcp:read',\s*'mcp:task'\s*\]/);
});

test('TASK_SCOPE_TOOLS matches tools_task.js needsTaskScope definition', () => {
  const toolsTaskPath = path.join(__dirname, 'tools_task.js');
  const content = fs.readFileSync(toolsTaskPath, 'utf8');

  const match = content.match(/const\s+needsTaskScope\s*=\s*\[([^\]]*)\s*\]/);
  assert.ok(match, 'needsTaskScope array should be defined in tools_task.js');

  const inner = match[1];
  const toolNames = [...inner.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);

  assert.deepEqual(new Set(TASK_SCOPE_TOOLS), new Set(toolNames));
});
