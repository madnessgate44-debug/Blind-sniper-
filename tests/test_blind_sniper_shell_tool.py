"""Tests for the bounded native shell tool (shell.run)."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from blind_sniper_ledger import TaskLedger
from blind_sniper_model_worker import AgentSpec, ModelTask
from blind_sniper_tool_runtime import NativeToolError, NativeToolRuntime
from blind_sniper_worker import DurableQueue


class ShellToolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.queue = DurableQueue(TaskLedger(self.root / "ledger.jsonl"))
        self.queue.enqueue(task_id="SHELL-TASK-1", kind="native_model_agent", payload_digest="d")
        self.queue.claim(owner_id="worker-1", task_id="SHELL-TASK-1", lease_seconds=3600)
        self.task = ModelTask(
            task_id="SHELL-TASK-1", agent_id="engineer", objective="run shell",
            payload={}, lease_owner_id="worker-1",
        )
        self.runtime = NativeToolRuntime(self.queue, workspace_root=self.root)
        self.spec = AgentSpec(
            agent_id="engineer", tool_allowlist=("shell.run",),
            permission_profile="workspace_write",
        )

    def _run(self, arguments):
        return self.runtime.execute(
            name="shell.run", arguments=arguments, spec=self.spec,
            task=self.task, run_id="run-1", tool_call_id="call-1",
        )

    def test_requires_workspace_write_permission(self):
        read_only = AgentSpec(agent_id="engineer", tool_allowlist=("shell.run",))
        with self.assertRaisesRegex(NativeToolError, "workspace_write"):
            self.runtime.validate_spec(read_only)

    def test_disabled_without_host_flag(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "0"}):
            result = self._run({"command": "echo hi"})
        self.assertFalse(result["ok"])
        self.assertIn("BLIND_SNIPER_SHELL_ALLOWED", result["result"]["error"])

    def test_rejects_executable_outside_allowlist(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "1"}):
            result = self._run({"command": "curl http://example.invalid"})
        self.assertFalse(result["ok"])
        self.assertIn("allowlist", result["result"]["error"])

    def test_rejects_destructive_denylist_pattern(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "1"}):
            result = self._run({"command": "rm -rf /"})
        self.assertFalse(result["ok"])
        self.assertIn("denylist", result["result"]["error"])

    def test_runs_allowlisted_command(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "1"}):
            result = self._run({"command": "echo hello-shell"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["receipt"]["status"], "PASS")
        self.assertIn("hello-shell", result["result"]["stdout_excerpt"])

    def test_timeout_is_reported(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "1"}):
            result = self._run({"command": "python3 -c 'import time; time.sleep(2)'", "timeout_seconds": 1})
        self.assertFalse(result["ok"])
        self.assertEqual(result["result"]["status"], "TIMED_OUT")

    def test_child_env_does_not_leak_parent_secrets(self):
        secret = "super-secret-value-123"
        with patch.dict(os.environ, {"BLIND_SNIPER_SHELL_ALLOWED": "1", "BLIND_SNIPER_MODEL_API_KEY": secret}):
            result = self._run({"command": "env"})
        self.assertTrue(result["ok"])
        self.assertNotIn(secret, result["result"]["stdout_excerpt"])

    def test_definition_registered(self):
        defs = NativeToolRuntime.definitions(("shell.run",))
        self.assertEqual(defs[0]["function"]["name"], "shell.run")


if __name__ == "__main__":
    unittest.main()
