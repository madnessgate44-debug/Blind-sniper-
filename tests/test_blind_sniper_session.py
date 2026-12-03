"""Tests for the durable native session layer and prior-message threading."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from blind_sniper_ledger import TaskLedger
from blind_sniper_model_worker import AgentSpec, ModelTask, ModelWorker, ModelWorkerError, NativeModelInvoker
from blind_sniper_session import SessionError, SessionStore, run_session_turn
from blind_sniper_worker import DurableQueue


class SessionStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def test_rejects_invalid_session_id(self):
        with self.assertRaises(SessionError):
            SessionStore(self.dir, "../escape")

    def test_persists_and_reloads_turns(self):
        store = SessionStore(self.dir, "sess-1")
        store.append("user", "hello", task_id="sess-1:t1", status="PENDING")
        store.append("assistant", "world", task_id="sess-1:t1", status="PASS")
        reloaded = SessionStore(self.dir, "sess-1")
        self.assertEqual(reloaded.turn_count, 1)
        self.assertEqual(reloaded.prior_messages(), [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "world"},
        ])

    def test_prior_messages_trim_oldest(self):
        store = SessionStore(self.dir, "sess-2")
        store.append("user", "a" * 10, task_id="t1", status="PENDING")
        store.append("assistant", "b" * 10, task_id="t1", status="PASS")
        store.append("user", "c" * 10, task_id="t2", status="PENDING")
        trimmed = store.prior_messages(max_chars=15)
        self.assertEqual(trimmed, [{"role": "user", "content": "c" * 10}])


class SessionTurnTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.queue = DurableQueue(TaskLedger(self.dir / "ledger.jsonl"))
        self.calls = []

        def invoker(*, spec, task, timeout_seconds, prior_messages=None):
            self.calls.append({"task_id": task.task_id, "prior": prior_messages})
            return {
                "run_id": "run", "provider": "test", "model": "test-model",
                "output_digest": "d", "output_excerpt": "ok",
                "output_text": f"answer-{task.task_id}", "finish_reason": "stop",
                "tool_receipts": [],
            }

        self.worker = ModelWorker(invoker, max_retries=0)
        self.spec = AgentSpec(agent_id="sess-agent")

    def test_turn_two_receives_turn_one_transcript(self):
        store = SessionStore(self.dir / "state", "sess-1")
        run_session_turn(self.queue, self.worker, self.spec, store, "first", owner_id="owner-1")
        run_session_turn(self.queue, self.worker, self.spec, store, "second", owner_id="owner-1")
        self.assertEqual(self.calls[0]["prior"], [])
        self.assertEqual(self.calls[1]["prior"], [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "answer-sess-1:t1"},
        ])
        self.assertEqual(store.turn_count, 2)
        self.assertEqual(len(store.turns), 4)
        self.assertTrue((self.dir / "state" / "sess-1.json").is_file())


class PriorMessageInvokerTests(unittest.TestCase):
    def _invoker(self):
        invoker = NativeModelInvoker(base_url="https://example.test/v1", model="m")
        captured = {}

        def fake_post(endpoint, body, headers, timeout_seconds):
            captured["body"] = body
            return {"choices": [{"message": {"content": "done"}, "finish_reason": "stop"}]}

        invoker._post_chat_completion = fake_post
        return invoker, captured

    def test_prior_messages_are_inserted_before_current_turn(self):
        invoker, captured = self._invoker()
        spec = AgentSpec(agent_id="sess-agent")
        task = ModelTask(task_id="T1", agent_id="sess-agent", objective="now")
        invoker(spec=spec, task=task, timeout_seconds=5, prior_messages=[
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "yo"},
        ])
        roles = [m["role"] for m in captured["body"]["messages"]]
        self.assertEqual(roles, ["system", "user", "assistant", "user"])
        self.assertEqual(captured["body"]["messages"][1]["content"], "hi")
        self.assertEqual(captured["body"]["messages"][2]["content"], "yo")

    def test_rejects_malformed_prior_messages(self):
        invoker, _ = self._invoker()
        spec = AgentSpec(agent_id="sess-agent")
        task = ModelTask(task_id="T1", agent_id="sess-agent", objective="now")
        with self.assertRaises(ModelWorkerError):
            invoker(spec=spec, task=task, timeout_seconds=5, prior_messages=[{"role": "system", "content": "x"}])
        with self.assertRaises(ModelWorkerError):
            invoker(spec=spec, task=task, timeout_seconds=5, prior_messages=[{"role": "user", "content": "x", "extra": 1}])


if __name__ == "__main__":
    unittest.main()
