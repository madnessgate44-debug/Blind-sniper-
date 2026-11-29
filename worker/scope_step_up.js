export const TASK_SCOPE_TOOLS = ['create_task', 'plan_task', 'request_approval', 'dispatch_agent', 'run_tests'];

export function taskToolScopeOk(toolName, scopes) {
  if (!TASK_SCOPE_TOOLS.includes(toolName)) {
    return true;
  }
  if (!Array.isArray(scopes)) {
    return false;
  }
  return scopes.includes('mcp:task');
}
