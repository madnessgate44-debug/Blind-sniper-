"""Tests for the declarative native skill execution boundary."""
from __future__ import annotations

import json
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
from blind_sniper_model_worker import _failing_receipt_tools
from blind_sniper_worker import DurableQueue


MANIFEST = {
    "schema_version": "1.0.0",
    "execution_policy": "declarative_native_tools_only",
    "skills": [{
        "id": "runtime-self-check",
        "description": "Validate registries and run unit tests.",
        "steps": [
            {"id": "validate", "tool": "verification.run", "arguments": {"command_id": "runtime-validator"}},
            {"id": "tests", "tool": "verification.run", "arguments": {"command_id": "unit-tests"}},
        ],
    }],
}


class SkillExecutionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        runtime_dir = self.root / "chatgpt-home" / "runtime"
        runtime_dir.mkdir(parents=True)
        self.manifest_path = runtime_dir / "skills.execution.json"
        self.manifest_path.write_text(json.dumps(MANIFEST), encoding="utf-8")
        self.queue = DurableQueue(TaskLedger(self.root / "ledger.jsonl"))
        self.queue.enqueue(task_id="SKILL-TASK-1", kind="native_model_agent", payload_digest="digest")
        self.queue.claim(owner_id="worker-1", task_id="SKILL-TASK-1", lease_seconds=3600)
        self.task = ModelTask(
            task_id="SKILL-TASK-1", agent_id="qa-verifier", objective="run a native skill",
            payload={}, lease_owner_id="worker-1",
        )
        self.runtime = NativeToolRuntime(self.queue, workspace_root=self.root)
        self.spec = AgentSpec(
            agent_id="qa-verifier",
            tool_allowlist=("skill.run", "verification.run"),
        )

    def _execute(self, skill_id="runtime-self-check", spec=None):
        return self.runtime.execute(
            name="skill.run",
            arguments={"skill_id": skill_id},
            spec=spec or self.spec,
            task=self.task,
            run_id="run-skill-1",
            tool_call_id="call-skill-1",
        )

    def test_executes_predeclared_steps_and_records_nested_receipts(self):
        class Result:
            returncode = 0
            stdout = "PASS"
            stderr = ""

        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            with patch("blind_sniper_tool_runtime.subprocess.run", return_value=Result()) as run:
                result = self._execute()

        self.assertTrue(result["ok"])
        self.assertEqual(result["result"]["status"], "PASS")
        self.assertEqual([step["step_id"] for step in result["result"]["steps"]], ["validate", "tests"])
        self.assertEqual(run.call_count, 2)
        self.assertTrue(all(step["receipt"]["status"] == "PASS" for step in result["result"]["steps"]))
        events = self.queue.ledger.events(self.task.task_id)
        tool_events = [row for row in events if row["event_type"].startswith("QUEUE_TOOL_")]
        self.assertEqual(len(tool_events), 6)  # outer skill + two nested tools, each started/completed

    def test_host_flag_is_required(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "0"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("BLIND_SNIPER_SKILLS_ALLOWED", result["result"]["error"])

    def test_unknown_skill_fails_closed(self):
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute("not-registered")
        self.assertFalse(result["ok"])
        self.assertIn("not registered", result["result"]["error"])

    def test_skill_tool_requires_its_nested_tool_in_agent_allowlist(self):
        spec = AgentSpec(agent_id="qa-verifier", tool_allowlist=("skill.run",))
        with self.assertRaisesRegex(NativeToolError, "requires verification.run"):
            self._execute(spec=spec)

    def test_manifest_cannot_request_shell_or_repository_writes(self):
        bad = json.loads(json.dumps(MANIFEST))
        bad["skills"][0]["steps"][0]["tool"] = "shell.run"
        self.manifest_path.write_text(json.dumps(bad), encoding="utf-8")
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("not permitted", result["result"]["error"])

    def test_successful_verification_skill_counts_as_final_verification(self):
        receipts = [
            {"tool_name": "repo.write_file", "status": "PASS"},
            {"tool_name": "skill.run", "status": "PASS"},
        ]
        self.assertEqual(_failing_receipt_tools(receipts), [])

    def test_host_skill_allowlist_can_narrow_enabled_skills(self):
        with patch.dict(os.environ, {
            "BLIND_SNIPER_SKILLS_ALLOWED": "1",
            "BLIND_SNIPER_SKILL_ALLOWLIST": "another-skill",
        }):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("host skill allowlist", result["result"]["error"])

    def test_manifest_rejects_symlink_traversal(self):
        outside = self.root / "outside-manifest.json"
        outside.write_text(json.dumps(MANIFEST), encoding="utf-8")
        self.manifest_path.unlink()
        self.manifest_path.symlink_to(outside)
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("symlinks", result["result"]["error"])

    def test_manifest_size_is_bounded(self):
        self.manifest_path.write_text(" " * 64001, encoding="utf-8")
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("size limit", result["result"]["error"])

    def test_manifest_rejects_non_string_command_identifier(self):
        bad = json.loads(json.dumps(MANIFEST))
        bad["skills"][0]["steps"][0]["arguments"]["command_id"] = {"unexpected": "object"}
        self.manifest_path.write_text(json.dumps(bad), encoding="utf-8")
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("not permitted", result["result"]["error"])

    def test_manifest_rejects_unknown_arguments(self):
        bad = json.loads(json.dumps(MANIFEST))
        bad["skills"][0]["steps"][0]["arguments"]["command"] = "curl example.com"
        self.manifest_path.write_text(json.dumps(bad), encoding="utf-8")
        with patch.dict(os.environ, {"BLIND_SNIPER_SKILLS_ALLOWED": "1"}):
            result = self._execute()
        self.assertFalse(result["ok"])
        self.assertIn("arguments", result["result"]["error"])


if __name__ == "__main__":
    unittest.main()
