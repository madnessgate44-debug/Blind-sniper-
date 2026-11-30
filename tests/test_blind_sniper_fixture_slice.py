from __future__ import annotations

import gzip
import hashlib
import http.server
import io
import json
import os
import socketserver
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

EXT_REPO_PINNED_URL = "https://codeload.github.com/kjd/idna/tar.gz/2c0ef1ea01f778c40244000eee1a17a3813d9538"
EXT_REPO_PINNED_SHA256 = "67a33fc3938dd48d8f47ec68b225b82a9a8ecf70b1aa5634bc7f58088448f7e9"
EXT_REPO_BUGGY_FROM = "current_range[-1] + 1"
EXT_REPO_BUGGY_TO = "current_range[-1]"

from blind_sniper_daemon import BlindSniperDaemon, PrivateTaskStore
from blind_sniper_ledger import TaskLedger
from blind_sniper_model_worker import ModelWorker, NativeModelInvoker
from blind_sniper_tool_runtime import NativeToolRuntime
from blind_sniper_worker import DurableQueue


def _make_tool_call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {
            "name": name,
            "arguments": json.dumps(arguments),
        },
    }


def _assistant_tool_reply(tool_calls: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": tool_calls,
                },
                "finish_reason": "tool_calls",
            }
        ]
    }


def _assistant_text_reply(text: str) -> dict[str, Any]:
    return {
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": text,
                },
                "finish_reason": "stop",
            }
        ]
    }


def _summarize_first_receipt(receipt_dir: Path) -> dict[str, Any]:
    receipts = list(receipt_dir.glob("*.json"))
    receipt_count = 0
    receipt_trace = []
    round_trace = []
    verification_diagnostics = []
    task_receipt_status = None
    receipt_error = None
    receipt_excerpt = ""
    if receipts:
        data = json.loads(receipts[0].read_text(encoding="utf-8"))
        raw_tool_receipts = data.get("tool_receipts", [])
        if isinstance(raw_tool_receipts, list):
            receipt_count = len(raw_tool_receipts)
            for idx, r in enumerate(raw_tool_receipts):
                if isinstance(r, dict):
                    receipt_trace.append([r.get("tool_name"), r.get("status"), r.get("failure_kind")])
                    if r.get("tool_name") == "verification.run":
                        diag = r.get("diagnostic") if isinstance(r.get("diagnostic"), dict) else {}
                        cmd_id = r.get("command_id") or diag.get("command_id") or ""
                        exit_code = diag.get("exit_code") if "exit_code" in diag else None
                        if exit_code is not None and not isinstance(exit_code, int):
                            try:
                                exit_code = int(exit_code)
                            except (TypeError, ValueError):
                                exit_code = None
                        stderr_ex = str(diag.get("stderr_excerpt") or "")[:200]
                        verification_diagnostics.append(
                            {
                                "index": idx,
                                "command_id": str(cmd_id),
                                "status": str(r.get("status") or ""),
                                "exit_code": exit_code,
                                "stderr_excerpt": stderr_ex,
                            }
                        )
        raw_round_trace = data.get("round_trace")
        if isinstance(raw_round_trace, list):
            round_trace = []
            for r in raw_round_trace:
                if isinstance(r, dict):
                    raw_idx = r.get("round_index")
                    try:
                        idx = int(raw_idx) if raw_idx is not None else 0
                    except (TypeError, ValueError):
                        idx = 0
                    round_trace.append(
                        {
                            "round_index": idx,
                            "tool_name": str(r.get("tool_name") or ""),
                            "args_digest": str(r.get("args_digest") or "")[:12],
                            "status": str(r.get("status") or ""),
                        }
                    )
        task_receipt_status = data.get("status")
        receipt_error = data.get("error")
        receipt_excerpt = str(data.get("output_excerpt", ""))[:600]
    return {
        "tool_receipts_count": receipt_count,
        "receipt_trace": receipt_trace,
        "round_trace": round_trace,
        "verification_diagnostics": verification_diagnostics,
        "task_receipt_status": task_receipt_status,
        "receipt_error": receipt_error,
        "receipt_excerpt": receipt_excerpt,
    }


class ScriptedProvider:
    # This proves integration plumbing only and is not evidence of model quality.
    def __init__(self, scripted_replies: list[dict[str, Any]]) -> None:
        self.replies = list(scripted_replies)
        self.recorded_requests: list[dict[str, Any]] = []
        self._index = 0
        self._lock = threading.Lock()

    def next_reply(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.recorded_requests.append(payload)
            if self._index < len(self.replies):
                reply = self.replies[self._index]
                self._index += 1
                return reply
            return _assistant_text_reply("No more scripted replies.")

    @property
    def request_count(self) -> int:
        with self._lock:
            return len(self.recorded_requests)


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start_provider_server(
    provider: ScriptedProvider,
) -> tuple[_ThreadingHTTPServer, str, threading.Thread]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if self.path != "/chat/completions":
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            parsed_body = json.loads(raw_body.decode("utf-8"))
            response_obj = provider.next_reply(parsed_body)
            encoded = json.dumps(response_obj).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = _ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    base_url = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, base_url, thread


def build_stack(
    state_dir: Path,
    workspace_root: Path,
    base_url: str,
    worker_timeout_seconds: int = 60,
) -> tuple[
    PrivateTaskStore,
    TaskLedger,
    DurableQueue,
    NativeToolRuntime,
    NativeModelInvoker,
    ModelWorker,
    BlindSniperDaemon,
]:
    allowed_agents = frozenset({"builder"})
    store = PrivateTaskStore(state_dir=state_dir, workspace_root=workspace_root)
    ledger = TaskLedger(store.ledger_path)
    queue = DurableQueue(ledger)
    tool_runtime = NativeToolRuntime(
        queue=queue,
        workspace_root=workspace_root,
        command_timeout=60,
        handoff_state_dir=store.handoff_dir,
        allowed_agent_ids=allowed_agents,
    )
    invoker = NativeModelInvoker(
        base_url=base_url,
        model="scripted-model-v1",
        tool_runtime=tool_runtime,
    )
    worker = ModelWorker(
        invoker=invoker,
        max_concurrency=1,
        timeout_seconds=max(worker_timeout_seconds, int(os.environ.get("BLIND_SNIPER_SLICE_WORKER_TIMEOUT", "0"))),
        max_retries=0,
    )
    host_policy = {
        "permission_profile": "workspace_write",
        "tool_allowlist": ("repo.read_file", "repo.write_file", "verification.run"),
        "allowed_paths": ("fixture_app/calc.py",),
        "browser_approval_reference": "",
    }
    daemon = BlindSniperDaemon(
        queue=queue,
        worker=worker,
        owner_id="test-owner",
        store=store,
        lease_seconds=900,
        max_tasks_per_cycle=10,
        host_policy=host_policy,
        allowed_agent_ids=allowed_agents,
    )
    return store, ledger, queue, tool_runtime, invoker, worker, daemon


def _write_task_file(task_dir: Path, task_id: str, objective: str, require_tool_use: bool = False) -> Path:
    task_path = task_dir / f"{task_id}.json"
    task_doc = {
        "task_id": task_id,
        "agent_id": "builder",
        "objective": objective,
        "payload": {"target": "fixture_app/calc.py"},
    }
    if require_tool_use:
        task_doc["require_tool_use"] = True
    task_path.write_text(json.dumps(task_doc), encoding="utf-8")
    os.chmod(task_path, 0o600)
    return task_path


def _run_fixture_unittest(workspace_root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"],
        cwd=str(workspace_root),
        capture_output=True,
        text=True,
        check=False,
    )


def _build_mini_repo_tarball() -> bytes:
    bio = io.BytesIO()
    with gzip.GzipFile(fileobj=bio, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w") as tar:
            def add_str(name: str, content: str) -> None:
                data = content.encode("utf-8")
                info = tarfile.TarInfo(name=name)
                info.size = len(data)
                info.mtime = 0
                tar.addfile(info, io.BytesIO(data))

            add_str("pkg/__init__.py", "")
            add_str(
                "pkg/ranges.py",
                "def contains(ranges, x):\n    return any(lo <= x < hi for lo, hi in ranges)\n",
            )
            add_str("tests/__init__.py", "")
            add_str(
                "tests/test_ranges.py",
                "import unittest\n"
                "from pkg.ranges import contains\n\n"
                "class RangeTests(unittest.TestCase):\n"
                "    def test_contains(self):\n"
                "        self.assertTrue(contains([(1, 5)], 1))\n"
                "        self.assertTrue(contains([(1, 5)], 4))\n"
                "        self.assertFalse(contains([(1, 5)], 5))\n",
            )
    return bio.getvalue()


def _seed_bug(path: Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    count = text.count(old)
    if count != 1:
        raise ValueError(f"Expected old text to occur exactly once, found {count}")
    replaced = text.replace(old, new, 1)
    path.write_text(replaced, encoding="utf-8")
    if len(replaced.encode("utf-8")) == len(text.encode("utf-8")):
        raise ValueError("Seeded bug did not change byte length")


def _extract_ext_repo(tarball_bytes: bytes, workspace_root: Path) -> Path:
    ext_repo = workspace_root / "ext_repo"
    ext_repo.mkdir(parents=True, exist_ok=True)
    bio = io.BytesIO(tarball_bytes)
    with tarfile.open(fileobj=bio, mode="r:gz") as tar:
        members = tar.getmembers()
        prefix = ""
        if members:
            first_name = members[0].name.split("/")[0]
            if first_name and all(m.name == first_name or m.name.startswith(first_name + "/") for m in members):
                prefix = first_name + "/"
        for member in members:
            target_name = member.name
            if prefix and target_name.startswith(prefix):
                target_name = target_name[len(prefix):]
            if not target_name:
                continue
            member.name = target_name
            tar.extract(member, path=ext_repo, set_attrs=False)
    return ext_repo


class BlindSniperFixtureSliceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory()
        self.root_tmp = Path(self._tmp_ctx.name)
        self.workspace_root = self.root_tmp / "workspace"
        self.state_dir = self.root_tmp / "state"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.state_dir, 0o700)

        (self.workspace_root / "fixture_app").mkdir(parents=True, exist_ok=True)
        (self.workspace_root / "tests").mkdir(parents=True, exist_ok=True)
        (self.workspace_root / "chatgpt-home" / "runtime").mkdir(parents=True, exist_ok=True)

        (self.workspace_root / "fixture_app" / "__init__.py").write_text("", encoding="utf-8")
        self.calc_path = self.workspace_root / "fixture_app" / "calc.py"
        self.calc_path.write_text(
            "def add(a, b):\n    return a - b\n",
            encoding="utf-8",
        )
        self.test_calc_path = self.workspace_root / "tests" / "test_calc.py"
        self.test_calc_path.write_text(
            "import unittest\n"
            "from fixture_app.calc import add\n\n\n"
            "class CalcTests(unittest.TestCase):\n"
            "    def test_add(self):\n"
            "        self.assertEqual(add(2, 3), 5)\n"
            "        self.assertEqual(add(-1, 1), 0)\n",
            encoding="utf-8",
        )
        (self.workspace_root / "chatgpt-home" / "runtime" / "agents.json").write_text(
            json.dumps({"agents": [{"id": "builder"}]}),
            encoding="utf-8",
        )

        self._servers: list[tuple[_ThreadingHTTPServer, threading.Thread]] = []

    def tearDown(self) -> None:
        for server, thread in self._servers:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        self._tmp_ctx.cleanup()

    def _register_server(self, provider: ScriptedProvider) -> str:
        server, base_url, thread = _start_provider_server(provider)
        self._servers.append((server, thread))
        return base_url

    def test_happy_path_and_restart_persistence(self) -> None:
        fixed_calc = "def add(a, b):\n    return a + b\n"
        provider = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [_make_tool_call("call-1", "repo.read_file", {"path": "fixture_app/calc.py"})]
                ),
                _assistant_tool_reply(
                    [
                        _make_tool_call(
                            "call-2",
                            "repo.write_file",
                            {"path": "fixture_app/calc.py", "content": fixed_calc},
                        )
                    ]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-3", "verification.run", {"command_id": "unit-tests"})]
                ),
                _assistant_text_reply("Fixed add and verified unit tests."),
            ]
        )
        base_url = self._register_server(provider)

        store, ledger, queue, runtime, invoker, worker, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "job-fix-add-001"
        _write_task_file(store.task_dir, task_id, "Fix add(a, b) in fixture_app/calc.py")

        result = daemon.run_once()
        counts = result["counts"]
        self.assertEqual(counts["completed"], 1)
        self.assertEqual(counts["errors"], 0)
        self.assertEqual(self.calc_path.read_text(encoding="utf-8"), fixed_calc)

        proc = _run_fixture_unittest(self.workspace_root)
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)

        self.assertEqual(provider.request_count, 4)
        for req in provider.recorded_requests[1:]:
            serialized = json.dumps(req)
            self.assertIn("tool", serialized)

        receipts = list(store.receipt_dir.glob("*.json"))
        self.assertEqual(len(receipts), 1)
        receipt_path = receipts[0]
        receipt_data = json.loads(receipt_path.read_text(encoding="utf-8"))
        self.assertEqual(receipt_data.get("status"), "PASS")
        tool_receipts = receipt_data.get("tool_receipts", [])
        self.assertEqual(len(tool_receipts), 3)

        status_info = queue.status(task_id)
        self.assertIsNotNone(status_info)
        self.assertEqual(status_info["status"], "COMPLETED")

        receipt_hash_before = hashlib.sha256(receipt_path.read_bytes()).hexdigest()
        ledger_size_before = store.ledger_path.stat().st_size

        del daemon, worker, invoker, runtime, queue, ledger, store

        store2, ledger2, queue2, runtime2, invoker2, worker2, daemon2 = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        status_after = queue2.status(task_id)
        self.assertIsNotNone(status_after)
        self.assertEqual(status_after["status"], "COMPLETED")
        self.assertTrue(receipt_path.exists())
        self.assertEqual(
            hashlib.sha256(receipt_path.read_bytes()).hexdigest(),
            receipt_hash_before,
        )
        self.assertGreaterEqual(store2.ledger_path.stat().st_size, ledger_size_before)

        second_result = daemon2.run_once()
        self.assertEqual(second_result["counts"]["skipped"], 1)
        self.assertEqual(second_result["counts"]["completed"], 0)
        self.assertEqual(provider.request_count, 4)
        del daemon2, worker2, invoker2, runtime2, queue2, ledger2, store2

    def test_negative_disallowed_path_and_path_escape(self) -> None:
        original_test_calc = self.test_calc_path.read_text(encoding="utf-8")
        escaped_target = self.root_tmp / "x"

        provider_a = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [
                        _make_tool_call(
                            "call-bad-path",
                            "repo.write_file",
                            {"path": "tests/test_calc.py", "content": "# tampered\n"},
                        )
                    ]
                ),
                _assistant_text_reply("Attempted test edit."),
            ]
        )
        base_url_a = self._register_server(provider_a)
        store_a, _, queue_a, _, _, _, daemon_a = build_stack(
            self.state_dir, self.workspace_root, base_url_a
        )
        task_a = "job-neg-disallowed-path-001"
        _write_task_file(store_a.task_dir, task_a, "Try writing tests/test_calc.py")
        result_a = daemon_a.run_once()

        self.assertEqual(result_a["counts"]["completed"], 0)
        self.assertEqual(self.test_calc_path.read_text(encoding="utf-8"), original_test_calc)
        status_a = queue_a.status(task_a)
        self.assertIsNotNone(status_a)
        self.assertNotEqual(status_a.get("status"), "COMPLETED")
        receipts_a = list(store_a.receipt_dir.glob(f"{task_a}*.json"))
        self.assertEqual(len(receipts_a), 1)
        self.assertTrue(receipts_a[0].exists())
        receipt_data_a = json.loads(receipts_a[0].read_text(encoding="utf-8"))
        self.assertEqual(receipt_data_a.get("status"), "FAIL")
        self.assertIn("tool_receipts_not_passing", receipt_data_a.get("error", ""))
        tool_receipts_a = receipt_data_a.get("tool_receipts", [])
        self.assertEqual(len(tool_receipts_a), 1)
        self.assertEqual(tool_receipts_a[0].get("tool_name"), "repo.write_file")
        self.assertEqual(tool_receipts_a[0].get("status"), "FAIL")

        provider_b = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [
                        _make_tool_call(
                            "call-escape",
                            "repo.write_file",
                            {"path": "../x", "content": "escaped\n"},
                        )
                    ]
                ),
                _assistant_text_reply("Attempted escape write."),
            ]
        )
        base_url_b = self._register_server(provider_b)
        state_dir_b = self.root_tmp / "state_b"
        state_dir_b.mkdir(parents=True, exist_ok=True)
        os.chmod(state_dir_b, 0o700)
        store_b, _, queue_b, _, _, _, daemon_b = build_stack(
            state_dir_b, self.workspace_root, base_url_b
        )
        task_b = "job-neg-escape-001"
        _write_task_file(store_b.task_dir, task_b, "Try path escape ../x")
        result_b = daemon_b.run_once()

        self.assertEqual(result_b["counts"]["completed"], 0)
        self.assertFalse(escaped_target.exists())
        status_b = queue_b.status(task_b)
        self.assertIsNotNone(status_b)
        self.assertNotEqual(status_b.get("status"), "COMPLETED")
        receipts_b = list(store_b.receipt_dir.glob(f"{task_b}*.json"))
        self.assertEqual(len(receipts_b), 1)
        self.assertTrue(receipts_b[0].exists())
        receipt_data_b = json.loads(receipts_b[0].read_text(encoding="utf-8"))
        self.assertEqual(receipt_data_b.get("status"), "FAIL")
        self.assertIn("tool_receipts_not_passing", receipt_data_b.get("error", ""))
        tool_receipts_b = receipt_data_b.get("tool_receipts", [])
        self.assertEqual(len(tool_receipts_b), 1)
        self.assertEqual(tool_receipts_b[0].get("tool_name"), "repo.write_file")
        self.assertEqual(tool_receipts_b[0].get("status"), "FAIL")

    def test_strict_redactor_still_refuses_task_prefixed_long_id(self) -> None:
        # Control: main's strict redactor is unchanged, so a long "task-" id is
        # still refused and the task must not be recorded as COMPLETED.
        provider = ScriptedProvider(
            [_assistant_text_reply("Completed task without tool calls.")]
        )
        base_url = self._register_server(provider)
        store, _, queue, _, _, _, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "task-disallowed-path-001"
        _write_task_file(store.task_dir, task_id, "Complete task with task- prefix id")

        result = daemon.run_once()
        self.assertEqual(result["counts"]["completed"], 0)
        status_info = queue.status(task_id)
        if status_info is not None:
            self.assertNotEqual(status_info.get("status"), "COMPLETED")

    def test_failing_fixture_acceptance_gate(self) -> None:
        wrong_calc = "def add(a, b):\n    return a * b\n"
        provider = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [_make_tool_call("call-1", "repo.read_file", {"path": "fixture_app/calc.py"})]
                ),
                _assistant_tool_reply(
                    [
                        _make_tool_call(
                            "call-2",
                            "repo.write_file",
                            {"path": "fixture_app/calc.py", "content": wrong_calc},
                        )
                    ]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-3", "verification.run", {"command_id": "unit-tests"})]
                ),
                _assistant_text_reply("Fixed add and verified unit tests."),
            ]
        )
        base_url = self._register_server(provider)

        store, ledger, queue, runtime, invoker, worker, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "job-fail-acceptance-001"
        _write_task_file(store.task_dir, task_id, "Attempt fix in fixture_app/calc.py")

        result = daemon.run_once()
        self.assertEqual(result["counts"]["completed"], 0)

        proc = _run_fixture_unittest(self.workspace_root)
        self.assertNotEqual(proc.returncode, 0)

        receipts = list(store.receipt_dir.glob(f"{task_id}*.json"))
        self.assertEqual(len(receipts), 1)
        receipt_path = receipts[0]
        self.assertTrue(receipt_path.exists())
        receipt_data = json.loads(receipt_path.read_text(encoding="utf-8"))
        self.assertEqual(receipt_data.get("status"), "FAIL")

        tool_receipts = receipt_data.get("tool_receipts", [])
        ver_receipts = [r for r in tool_receipts if r.get("tool_name") == "verification.run"]
        self.assertEqual(len(ver_receipts), 1)
        self.assertEqual(ver_receipts[0].get("status"), "FAIL")

        status_info = queue.status(task_id)
        self.assertIsNotNone(status_info)
        self.assertNotEqual(status_info.get("status"), "COMPLETED")

        del daemon, worker, invoker, runtime, queue, ledger, store

        _, _, queue2, _, _, _, daemon2 = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        status_after = queue2.status(task_id)
        self.assertIsNotNone(status_after)
        self.assertNotEqual(status_after.get("status"), "COMPLETED")
        del daemon2, queue2

    def test_tool_round_limit_failure_persists_receipt_and_trace(self) -> None:
        provider = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [_make_tool_call(f"call-loop-{i}", "repo.read_file", {"path": "fixture_app/calc.py"})]
                )
                for i in range(6)
            ]
        )
        base_url = self._register_server(provider)

        store, ledger, queue, runtime, invoker, worker, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "job-tool-limit-001"
        _write_task_file(store.task_dir, task_id, "Read file repeatedly", require_tool_use=True)

        daemon.run_once()

        summary = _summarize_first_receipt(store.receipt_dir)
        self.assertEqual(summary["task_receipt_status"], "FAIL")
        self.assertIn("bounded tool-round limit", summary["receipt_error"] or "")
        self.assertGreaterEqual(summary["tool_receipts_count"], 1)
        self.assertTrue(len(summary["round_trace"]) > 0)
        for round_item in summary["round_trace"]:
            self.assertEqual(
                set(round_item.keys()),
                {"round_index", "tool_name", "args_digest", "status"},
            )
            self.assertEqual(len(round_item["args_digest"]), 12)
        dumped_trace = json.dumps(summary["round_trace"])
        self.assertNotIn("fixture_app/calc.py", dumped_trace)
        self.assertNotIn("calc.py", dumped_trace)

    def test_verification_diagnostics_captured_on_failure(self) -> None:
        fixed_calc = "def add(a, b):\n    return a + b\n"
        provider = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [_make_tool_call("call-diag-1", "repo.read_file", {"path": "fixture_app/calc.py"})]
                ),
                _assistant_tool_reply(
                    [
                        _make_tool_call(
                            "call-diag-2",
                            "repo.write_file",
                            {"path": "fixture_app/calc.py", "content": fixed_calc},
                        )
                    ]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-diag-3", "verification.run", {"command_id": "runtime-validator"})]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-diag-4", "verification.run", {"command_id": "unit-tests"})]
                ),
                _assistant_text_reply("Attempted fix and ran verifications."),
            ]
        )
        base_url = self._register_server(provider)

        store, ledger, queue, runtime, invoker, worker, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "job-ver-diag-001"
        _write_task_file(store.task_dir, task_id, "Fix calc.py and run verifications")

        daemon.run_once()

        summary = _summarize_first_receipt(store.receipt_dir)
        self.assertIn("tool_receipts_not_passing", summary["receipt_error"] or "")

        diagnostics = summary["verification_diagnostics"]
        self.assertEqual(len(diagnostics), 2)

        failing = diagnostics[0]
        self.assertEqual(failing["index"], 2)
        self.assertEqual(failing["command_id"], "runtime-validator")
        self.assertNotEqual(failing["status"], "PASS")
        self.assertIsInstance(failing["exit_code"], int)
        self.assertNotEqual(failing["exit_code"], 0)
        self.assertNotIn(str(self.workspace_root), failing["stderr_excerpt"])
        self.assertNotIn(str(self.state_dir), failing["stderr_excerpt"])

        passing = diagnostics[1]
        self.assertEqual(passing["index"], 3)
        self.assertEqual(passing["command_id"], "unit-tests")
        self.assertEqual(passing["status"], "PASS")

    # Repair-loop proof: a mid-loop verification failure that is repaired and re-verified green ends with a PASS receipt.
    def test_two_bug_repair_rounds_scripted(self) -> None:
        two_bug_calc = "def add(a, b):\n    return a - b\n\n\ndef multiply(a, b):\n    return a + b\n"
        fixed_add_calc = "def add(a, b):\n    return a + b\n\n\ndef multiply(a, b):\n    return a + b\n\n# round 1 partial fix"
        fully_fixed_calc = "def add(a, b):\n    return a + b\n\n\ndef multiply(a, b):\n    return a * b\n\n# round 2 complete fix, verified thoroughly"

        self.calc_path.write_text(two_bug_calc, encoding="utf-8")
        self.test_calc_path.write_text(
            "import unittest\n"
            "from fixture_app.calc import add, multiply\n\n\n"
            "class CalcTests(unittest.TestCase):\n"
            "    def test_calc(self):\n"
            "        self.assertEqual(add(2, 3), 5)\n"
            "        self.assertEqual(add(-1, 1), 0)\n"
            "        self.assertEqual(multiply(2, 3), 6)\n"
            "        self.assertEqual(multiply(-1, 2), -2)\n",
            encoding="utf-8",
        )
        provider = ScriptedProvider(
            [
                _assistant_tool_reply(
                    [_make_tool_call("call-1", "repo.write_file", {"path": "fixture_app/calc.py", "content": fixed_add_calc})]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-2", "verification.run", {"command_id": "unit-tests"})]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-3", "repo.write_file", {"path": "fixture_app/calc.py", "content": fully_fixed_calc})]
                ),
                _assistant_tool_reply(
                    [_make_tool_call("call-4", "verification.run", {"command_id": "unit-tests"})]
                ),
                _assistant_text_reply(
                    "Fixed both bugs and verified all tests pass."
                ),
            ]
        )
        base_url = self._register_server(provider)
        store, _, _, _, _, _, daemon = build_stack(
            self.state_dir, self.workspace_root, base_url
        )
        task_id = "job-two-bug-001"
        task_text = (
            "Fix add(a, b) in fixture_app/calc.py. Then verify with verification.run using command_id unit-tests only; "
            "the runtime-validator command does not apply in this throwaway workspace. If any test still fails, fix the "
            "remaining problem in fixture_app/calc.py and verify again. Repeat until all tests pass."
        )
        _write_task_file(store.task_dir, task_id, task_text, require_tool_use=True)
        daemon.run_once()

        proc = _run_fixture_unittest(self.workspace_root)
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)

        summary = _summarize_first_receipt(store.receipt_dir)
        self.assertEqual(summary["task_receipt_status"], "PASS")
        self.assertIsNone(summary["receipt_error"])

        diagnostics = summary["verification_diagnostics"]
        self.assertGreaterEqual(len(diagnostics), 2)
        self.assertNotEqual(diagnostics[0]["exit_code"], 0)
        self.assertEqual(diagnostics[-1]["status"], "PASS")
        self.assertGreaterEqual(summary["tool_receipts_count"], 4)

    def test_ext_repo_fetch_pin_repair_scripted(self) -> None:
        tarball_bytes = _build_mini_repo_tarball()
        computed_sha = hashlib.sha256(tarball_bytes).hexdigest()

        class TarHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/ext.tgz":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Length", str(len(tarball_bytes)))
                    self.end_headers()
                    self.wfile.write(tarball_bytes)
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format: str, *args: Any) -> None:
                return

        server = _ThreadingHTTPServer(("127.0.0.1", 0), TarHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{port}/ext.tgz"
            with urllib.request.urlopen(url, timeout=10) as resp:
                fetched_bytes = resp.read()
            fetched_sha = hashlib.sha256(fetched_bytes).hexdigest()
            self.assertEqual(fetched_sha, computed_sha)

            ws = self.workspace_root
            _extract_ext_repo(fetched_bytes, ws)

            ranges_path = ws / "ext_repo" / "pkg" / "ranges.py"
            _seed_bug(ranges_path, "lo <= x < hi", "lo < x < hi")

            sub_res = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", "ext_repo/tests", "-t", "ext_repo", "-p", "test_*.py"],
                cwd=str(ws),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(sub_res.returncode, 0)

            fixed_content = "def contains(ranges, x):\n    return any(lo <= x < hi for lo, hi in ranges)\n"
            provider = ScriptedProvider(
                [
                    _assistant_tool_reply(
                        [_make_tool_call("c1", "repo.write_file", {"path": "ext_repo/pkg/ranges.py", "content": fixed_content})]
                    ),
                    _assistant_tool_reply(
                        [_make_tool_call("c2", "verification.run", {"command_id": "ext-repo-tests"})]
                    ),
                    _assistant_text_reply("Fixed external repo bug and verified ext-repo-tests pass."),
                ]
            )
            provider_base_url = self._register_server(provider)

            store, _, queue, runtime, _, worker, daemon = build_stack(self.state_dir, ws, provider_base_url)
            daemon.host_policy["allowed_paths"] = ("ext_repo/pkg/ranges.py",)

            task_id = "ext-repo-task-001"
            task_doc = {
                "task_id": task_id,
                "agent_id": "builder",
                "objective": "Fix ext_repo/pkg/ranges.py and verify with ext-repo-tests",
                "payload": {"target": "ext_repo/pkg/ranges.py"},
                "require_tool_use": True,
            }
            task_path = store.task_dir / f"{task_id}.json"
            task_path.write_text(json.dumps(task_doc), encoding="utf-8")
            os.chmod(task_path, 0o600)

            daemon.run_once()

            status_info = queue.status(task_id)
            self.assertIsNotNone(status_info)
            self.assertEqual(status_info["status"], "COMPLETED")

            summary = _summarize_first_receipt(store.receipt_dir)
            self.assertEqual(summary["task_receipt_status"], "PASS")

            sub_res_after = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", "ext_repo/tests", "-t", "ext_repo", "-p", "test_*.py"],
                cwd=str(ws),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(sub_res_after.returncode, 0, msg=sub_res_after.stdout + sub_res_after.stderr)

            diags = summary["verification_diagnostics"]
            self.assertGreaterEqual(len(diags), 1)
            self.assertEqual(diags[-1]["command_id"], "ext-repo-tests")
            self.assertEqual(diags[-1]["status"], "PASS")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


@unittest.skipUnless(
    bool(os.environ.get("BLIND_SNIPER_SLICE_LIVE_BASE_URL"))
    and bool(os.environ.get("BLIND_SNIPER_SLICE_LIVE_MODEL")),
    "Set BLIND_SNIPER_SLICE_LIVE_BASE_URL and BLIND_SNIPER_SLICE_LIVE_MODEL to run.",
)
class BlindSniperLiveEndpointSliceTests(unittest.TestCase):
    def test_live_endpoint_smoke(self) -> None:
        live_url = os.environ["BLIND_SNIPER_SLICE_LIVE_BASE_URL"]
        live_model = os.environ["BLIND_SNIPER_SLICE_LIVE_MODEL"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "workspace"
            st = root / "state"
            st.mkdir(parents=True, exist_ok=True)
            os.chmod(st, 0o700)
            (ws / "fixture_app").mkdir(parents=True, exist_ok=True)
            (ws / "tests").mkdir(parents=True, exist_ok=True)
            (ws / "chatgpt-home" / "runtime").mkdir(parents=True, exist_ok=True)
            (ws / "fixture_app" / "__init__.py").write_text("", encoding="utf-8")
            (ws / "fixture_app" / "calc.py").write_text(
                "def add(a, b):\n    return a - b\n", encoding="utf-8"
            )
            (ws / "tests" / "test_calc.py").write_text(
                "import unittest\nfrom fixture_app.calc import add\n\n"
                "class CalcTests(unittest.TestCase):\n"
                "    def test_add(self):\n"
                "        self.assertEqual(add(2, 3), 5)\n"
                "        self.assertEqual(add(-1, 1), 0)\n",
                encoding="utf-8",
            )
            (ws / "chatgpt-home" / "runtime" / "agents.json").write_text(
                json.dumps({"agents": [{"id": "builder"}]}), encoding="utf-8"
            )

            store, _, queue, runtime, _, worker, daemon = build_stack(st, ws, live_url, worker_timeout_seconds=600)
            worker.invoker = NativeModelInvoker(
                base_url=live_url, model=live_model, tool_runtime=runtime
            )
            task_id = "live-task-001"
            _write_task_file(store.task_dir, task_id, "Fix add(a, b) in fixture_app/calc.py. After writing the fix, verify with verification.run using command_id unit-tests only; the runtime-validator command does not apply in this throwaway workspace.", require_tool_use=True)
            daemon.run_once()

            proc = _run_fixture_unittest(ws)
            rc_summary = _summarize_first_receipt(store.receipt_dir)

            q_status = queue.status(task_id)
            queue_status = q_status.get("status") if q_status else None
            summary = {
                "status": queue_status,
                "queue_status": queue_status,
                "task_receipt_status": rc_summary["task_receipt_status"],
                "tests_passed": proc.returncode == 0,
                "tool_receipts_count": rc_summary["tool_receipts_count"],
                "receipt_trace": rc_summary["receipt_trace"],
                "round_trace": rc_summary["round_trace"],
                "verification_diagnostics": rc_summary["verification_diagnostics"],
                "receipt_error": rc_summary["receipt_error"],
                "model_output_excerpt": rc_summary["receipt_excerpt"],
            }
            print(json.dumps(summary))
            out = os.environ.get("BLIND_SNIPER_SLICE_LIVE_SUMMARY_PATH")
            if out:
                Path(out).write_text(json.dumps(summary), encoding="utf-8")
            if os.environ.get("BLIND_SNIPER_SLICE_LIVE_REQUIRE_PASS") == "1":
                self.assertTrue(summary["tests_passed"], summary)
                self.assertEqual(summary["task_receipt_status"], "PASS", summary)

    def test_live_endpoint_two_bug_repair(self) -> None:
        live_url = os.environ["BLIND_SNIPER_SLICE_LIVE_BASE_URL"]
        live_model = os.environ["BLIND_SNIPER_SLICE_LIVE_MODEL"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "workspace"
            st = root / "state"
            st.mkdir(parents=True, exist_ok=True)
            os.chmod(st, 0o700)
            (ws / "fixture_app").mkdir(parents=True, exist_ok=True)
            (ws / "tests").mkdir(parents=True, exist_ok=True)
            (ws / "chatgpt-home" / "runtime").mkdir(parents=True, exist_ok=True)
            (ws / "fixture_app" / "__init__").write_text("", encoding="utf-8")
            (ws / "fixture_app" / "calc.py").write_text(
                "def add(a, b):\n    return a - b\n\n\ndef multiply(a, b):\n    return a + b\n",
                encoding="utf-8",
            )
            (ws / "tests" / "test_calc.py").write_text(
                "import unittest\nfrom fixture_app.calc import add, multiply\n\n"
                "class CalcTests(unittest.TestCase):\n"
                "    def test_calc(self):\n"
                "        self.assertEqual(add(2, 3), 5)\n"
                "        self.assertEqual(add(-1, 1), 0)\n"
                "        self.assertEqual(multiply(2, 3), 6)\n"
                "        self.assertEqual(multiply(-1, 2), -2)\n",
                encoding="utf-8",
            )
            (ws / "chatgpt-home" / "runtime" / "agents.json").write_text(
                json.dumps({"agents": [{"id": "builder"}]}), encoding="utf-8"
            )

            store, _, queue, runtime, _, worker, daemon = build_stack(st, ws, live_url, worker_timeout_seconds=600)
            worker.invoker = NativeModelInvoker(
                base_url=live_url, model=live_model, tool_runtime=runtime
            )
            task_id = "live-task-002"
            task_text = (
                "Fix add(a, b) in fixture_app/calc.py. Then verify with verification.run using command_id unit-tests only; "
                "the runtime-validator command does not apply in this throwaway workspace. If any test still fails, fix the "
                "remaining problem in fixture_app/calc.py and verify again. Repeat until all tests pass."
            )
            _write_task_file(store.task_dir, task_id, task_text, require_tool_use=True)
            daemon.run_once()

            proc = _run_fixture_unittest(ws)
            rc_summary = _summarize_first_receipt(store.receipt_dir)

            q_status = queue.status(task_id)
            queue_status = q_status.get("status") if q_status else None
            summary = {
                "status": queue_status,
                "queue_status": queue_status,
                "task_receipt_status": rc_summary["task_receipt_status"],
                "tests_passed": proc.returncode == 0,
                "tool_receipts_count": rc_summary["tool_receipts_count"],
                "receipt_trace": rc_summary["receipt_trace"],
                "round_trace": rc_summary["round_trace"],
                "verification_diagnostics": rc_summary["verification_diagnostics"],
                "receipt_error": rc_summary["receipt_error"],
                "model_output_excerpt": rc_summary["receipt_excerpt"],
                "verification_count": len(rc_summary["verification_diagnostics"]),
            }
            print(json.dumps(summary))
            out = os.environ.get("BLIND_SNIPER_SLICE_LIVE_SUMMARY_PATH")
            if out:
                Path(out).write_text(json.dumps(summary), encoding="utf-8")
            if os.environ.get("BLIND_SNIPER_SLICE_LIVE_REQUIRE_PASS") == "1":
                self.assertTrue(summary["tests_passed"], summary)
                self.assertEqual(summary["task_receipt_status"], "PASS", summary)
                diags = rc_summary["verification_diagnostics"]
                self.assertGreaterEqual(len(diags), 1, summary)
                self.assertEqual(diags[-1].get("status"), "PASS", summary)

    def test_live_endpoint_ext_repo_repair(self) -> None:
        live_url = os.environ["BLIND_SNIPER_SLICE_LIVE_BASE_URL"]
        live_model = os.environ["BLIND_SNIPER_SLICE_LIVE_MODEL"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "workspace"
            st = root / "state"
            st.mkdir(parents=True, exist_ok=True)
            os.chmod(st, 0o700)

            (ws / "chatgpt-home" / "runtime").mkdir(parents=True, exist_ok=True)
            (ws / "chatgpt-home" / "runtime" / "agents.json").write_text(
                json.dumps({"agents": [{"id": "builder"}]}), encoding="utf-8"
            )

            with urllib.request.urlopen(EXT_REPO_PINNED_URL, timeout=120) as resp:
                archive_bytes = resp.read()
            fetched_sha = hashlib.sha256(archive_bytes).hexdigest()
            self.assertEqual(fetched_sha, EXT_REPO_PINNED_SHA256)

            _extract_ext_repo(archive_bytes, ws)

            for test_filename in ("test_idna_properties.py", "test_idna_cli.py"):
                test_path = ws / "ext_repo" / "tests" / test_filename
                if test_path.exists():
                    test_path.unlink()  # spawns python -m idna without the package on the path; excluded from this fixture

            intranges_path = ws / "ext_repo" / "idna" / "intranges.py"
            _seed_bug(intranges_path, EXT_REPO_BUGGY_FROM, EXT_REPO_BUGGY_TO)

            store, _, queue, runtime, _, worker, daemon = build_stack(st, ws, live_url, worker_timeout_seconds=600)
            worker.invoker = NativeModelInvoker(
                base_url=live_url, model=live_model, tool_runtime=runtime
            )
            daemon.host_policy["allowed_paths"] = ("ext_repo/idna/intranges.py",)

            task_id = "live-task-003"
            task_text = (
                "The vendored idna package under ext_repo/ has failing unit tests. "
                "Run verification.run with command_id ext-repo-tests to see the failures. "
                "Read ext_repo/idna/intranges.py, find the bug, fix it with repo.write_file, "
                "and verify again with ext-repo-tests. Repeat until all tests pass. "
                "Only modify files under ext_repo/idna/."
            )
            _write_task_file(store.task_dir, task_id, task_text, require_tool_use=True)
            daemon.run_once()

            sub_res = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", "ext_repo/tests", "-t", "ext_repo", "-p", "test_*.py"],
                cwd=str(ws),
                capture_output=True,
                text=True,
                check=False,
            )
            tests_passed = (sub_res.returncode == 0)
            rc_summary = _summarize_first_receipt(store.receipt_dir)

            q_status = queue.status(task_id)
            queue_status = q_status.get("status") if q_status else None
            summary = {
                "status": queue_status,
                "queue_status": queue_status,
                "task_receipt_status": rc_summary["task_receipt_status"],
                "tests_passed": tests_passed,
                "tool_receipts_count": rc_summary["tool_receipts_count"],
                "receipt_trace": rc_summary["receipt_trace"],
                "round_trace": rc_summary["round_trace"],
                "verification_diagnostics": rc_summary["verification_diagnostics"],
                "receipt_error": rc_summary["receipt_error"],
                "model_output_excerpt": rc_summary["receipt_excerpt"],
                "fixture_repo": "kjd/idna",
                "fixture_commit": "2c0ef1ea01f778c40244000eee1a17a3813d9538",
                "fixture_archive_sha256": EXT_REPO_PINNED_SHA256,
            }
            print(json.dumps(summary))
            out = os.environ.get("BLIND_SNIPER_SLICE_LIVE_SUMMARY_PATH")
            if out:
                Path(out).write_text(json.dumps(summary), encoding="utf-8")
            if os.environ.get("BLIND_SNIPER_SLICE_LIVE_REQUIRE_PASS") == "1":
                self.assertTrue(tests_passed, summary)
                self.assertEqual(rc_summary["task_receipt_status"], "PASS", summary)
                diags = rc_summary["verification_diagnostics"]
                self.assertGreaterEqual(len(diags), 1, summary)
                self.assertEqual(diags[-1].get("status"), "PASS", summary)
