#!/usr/bin/env python3
"""Trusted static test enumerator and sandboxed per-test runner harness."""

from __future__ import annotations

import argparse
import ast
import fnmatch
import json
import os
import secrets
import selectors
import signal
import subprocess
import sys
import time
from typing import Any


def _is_testcase_base(node: ast.expr) -> bool:
    """Return True if an AST base class expression refers to TestCase."""
    if isinstance(node, ast.Name):
        return node.id == "TestCase" or node.id.endswith("TestCase")
    if isinstance(node, ast.Attribute):
        return node.attr == "TestCase" or node.attr.endswith("TestCase")
    return False


def _module_name_from_relpath(rel_path: str) -> str:
    """Convert a relative path like 'sub/test_foo.py' into dotted module 'sub.test_foo'."""
    no_ext = rel_path[:-3] if rel_path.endswith(".py") else rel_path
    parts = [p for p in no_ext.split(os.sep) if p and p != "."]
    return ".".join(parts)


def discover_tests(tests_root: str) -> tuple[list[dict[str, str]], list[str]]:
    """Staticaly discover expected unittest cases under tests_root using ast.parse only."""
    expected: list[dict[str, str]] = []
    errors: list[str] = []

    if not os.path.isdir(tests_root):
        errors.append(f"tests_root is not a directory: {tests_root}")
        return expected, errors

    candidate_files: list[str] = []
    for dirpath, dirnames, filenames in os.walk(tests_root, followlinks=False):
        dirnames[:] = sorted(
            d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))
        )
        for fname in sorted(filenames):
            if not fnmatch.fnmatchcase(fname, "test*.py"):
                continue
            full_path = os.path.join(dirpath, fname)
            if os.path.islink(full_path):
                continue
            candidate_files.append(full_path)

    candidate_files.sort()

    for full_path in candidate_files:
        rel_path = os.path.relpath(full_path, tests_root)
        try:
            with open(full_path, "r", encoding="utf-8") as f:
                source = f.read()
            tree = ast.parse(source, filename=rel_path)
        except Exception as exc:
            errors.append(f"{rel_path}: parse error: {exc}")
            continue

        mod_name = _module_name_from_relpath(rel_path)
        for node in tree.body:
            if not isinstance(node, ast.ClassDef):
                continue
            if not any(_is_testcase_base(base) for base in node.bases):
                continue
            methods: list[str] = []
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if item.name.startswith("test"):
                        methods.append(item.name)
            methods.sort()
            for method_name in methods:
                test_id = f"{mod_name}.{node.name}.{method_name}" if mod_name else f"{node.name}.{method_name}"
                expected.append({
                    "id": test_id,
                    "file": rel_path,
                })

    expected.sort(key=lambda item: item["id"])
    return expected, errors


def _classify_result(
    raw_result: bytes,
    expected_nonce: str,
    expected_id: str,
    returncode: int,
    timed_out: bool,
) -> str:
    """Classify test outcome according to attestation rules."""
    if timed_out:
        return "timeout"

    text = raw_result.decode("utf-8", errors="replace")
    lines = [line for line in text.splitlines() if line.strip() != ""]
    if not lines:
        return "unattested"

    if len(lines) != 1:
        return "bad_record"

    try:
        record = json.loads(lines[0])
    except Exception:
        return "bad_record"

    if not isinstance(record, dict):
        return "bad_record"

    rec_nonce = record.get("nonce")
    rec_id = record.get("id")
    rec_outcome = record.get("outcome")
    rec_ran = record.get("ran")

    if not isinstance(rec_nonce, str) or not isinstance(rec_id, str) or not isinstance(rec_outcome, str):
        return "bad_record"
    if type(rec_ran) is not int:
        return "bad_record"
    if rec_nonce != expected_nonce or rec_id != expected_id:
        return "bad_record"

    if rec_outcome == "ok":
        if returncode == 0 and rec_ran == 1:
            return "ok"
        return "fail"

    if rec_outcome == "skipped":
        if returncode == 0 and rec_ran == 1:
            return "skipped"
        return "fail"

    if rec_outcome == "not_a_test":
        if returncode == 0 and rec_ran == 0:
            return "not_a_test"
        return "fail"

    return "fail"


def run_single_test(
    child_script: str,
    tests_root: str,
    test_id: str,
    timeout: float,
    max_output_bytes: int = 100000,
) -> tuple[str, bytes]:
    """Spawn bs_child.py for a single test_id and collect result pipe + merged output."""
    nonce = secrets.token_hex(16)
    read_fd, write_fd = os.pipe()

    child_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "PYTHONDONTWRITEBYTECODE": "1",
        "BS_RESULT_FD": str(write_fd),
    }

    cmd = [sys.executable, "-I", child_script, tests_root, test_id]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        pass_fds=(write_fd,),
        env=child_env,
        start_new_session=True,
    )

    os.close(write_fd)

    if proc.stdin is not None:
        try:
            proc.stdin.write((nonce + "\n").encode("utf-8"))
            proc.stdin.flush()
        except BrokenPipeError:
            pass
        try:
            proc.stdin.close()
        except OSError:
            pass

    os.set_blocking(read_fd, False)
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(stdout_fd, False)

    result_chunks: list[bytes] = []
    output_chunks: list[bytes] = []
    captured_output_len = 0
    timed_out = False

    sel = selectors.DefaultSelector()
    sel.register(read_fd, selectors.EVENT_READ, data="result")
    sel.register(stdout_fd, selectors.EVENT_READ, data="output")

    deadline = time.monotonic() + timeout

    try:
        while sel.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            events = sel.select(timeout=min(remaining, 0.1))
            if not events:
                if proc.poll() is not None and time.monotonic() >= deadline:
                    timed_out = True
                    break
                continue

            for key, _ in events:
                fd = key.fd
                kind = key.data
                try:
                    data = os.read(fd, 4096)
                except BlockingIOError:
                    continue
                except OSError:
                    data = b""

                if not data:
                    try:
                        sel.unregister(fd)
                    except KeyError:
                        pass
                    continue

                if kind == "result":
                    result_chunks.append(data)
                elif kind == "output" and captured_output_len < max_output_bytes:
                    allowed = max_output_bytes - captured_output_len
                    chunk = data[:allowed]
                    output_chunks.append(chunk)
                    captured_output_len += len(chunk)
    finally:
        sel.close()
        if timed_out:
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    proc.kill()
                except OSError:
                    pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass
        try:
            os.close(read_fd)
        except OSError:
            pass
        try:
            proc.stdout.close()
        except OSError:
            pass

    raw_result = b"".join(result_chunks)
    raw_output = b"".join(output_chunks)
    returncode = proc.returncode if proc.returncode is not None else 1

    outcome = _classify_result(
        raw_result=raw_result,
        expected_nonce=nonce,
        expected_id=test_id,
        returncode=returncode,
        timed_out=timed_out,
    )
    return outcome, raw_output


def enumerate_dynamic_tests(
    child_script: str,
    tests_root: str,
    timeout: float = 60.0,
) -> tuple[list[str], bool]:
    """Run bs_child.py --enumerate in a subprocess with process-group timeout."""
    read_fd, write_fd = os.pipe()
    child_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "PYTHONDONTWRITEBYTECODE": "1",
        "BS_RESULT_FD": str(write_fd),
    }
    cmd = [sys.executable, "-I", child_script, "--enumerate", tests_root]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        pass_fds=(write_fd,),
        env=child_env,
        start_new_session=True,
    )
    os.close(write_fd)
    os.set_blocking(read_fd, False)
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(stdout_fd, False)

    result_chunks: list[bytes] = []
    timed_out = False
    sel = selectors.DefaultSelector()
    sel.register(read_fd, selectors.EVENT_READ, data="result")
    sel.register(stdout_fd, selectors.EVENT_READ, data="output")
    deadline = time.monotonic() + timeout

    try:
        while sel.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            events = sel.select(timeout=min(remaining, 0.1))
            if not events:
                if proc.poll() is not None and time.monotonic() >= deadline:
                    timed_out = True
                    break
                continue
            for key, _ in events:
                fd = key.fd
                kind = key.data
                try:
                    data = os.read(fd, 4096)
                except BlockingIOError:
                    continue
                except OSError:
                    data = b""
                if not data:
                    try:
                        sel.unregister(fd)
                    except KeyError:
                        pass
                    continue
                if kind == "result":
                    result_chunks.append(data)
    finally:
        sel.close()
        if timed_out:
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    proc.kill()
                except OSError:
                    pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass
        try:
            os.close(read_fd)
        except OSError:
            pass
        try:
            proc.stdout.close()
        except OSError:
            pass

    if timed_out:
        return [], False
    returncode = proc.returncode if proc.returncode is not None else 1
    if returncode != 0:
        return [], False

    raw_text = b"".join(result_chunks).decode("utf-8", errors="replace")
    lines = [line for line in raw_text.splitlines() if line.strip() != ""]
    if len(lines) != 1:
        return [], False
    try:
        payload = json.loads(lines[0])
    except Exception:
        return [], False
    if not isinstance(payload, dict):
        return [], False
    raw_ids = payload.get("ids")
    if not isinstance(raw_ids, list) or not all(isinstance(x, str) for x in raw_ids):
        return [], False
    return raw_ids, True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sandboxed attestation test harness")
    parser.add_argument("--tests-root", default="/work/tests", help="Root directory of tests")
    parser.add_argument("--per-test-timeout", type=float, default=30.0, help="Per-test timeout in seconds")
    args = parser.parse_args(argv)

    static_items, errors = discover_tests(args.tests_root)
    static_file_map: dict[str, str] = {item["id"]: item["file"] for item in static_items}
    child_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bs_child.py")

    dynamic_ids, enum_ok = enumerate_dynamic_tests(
        child_script=child_script,
        tests_root=args.tests_root,
        timeout=60.0,
    )
    if not enum_ok:
        errors.append("enumerate_failed")

    union_ids = sorted(set(static_file_map.keys()) | set(dynamic_ids))
    expected_items = [{"id": tid, "file": static_file_map.get(tid, "")} for tid in union_ids]

    if len(expected_items) == 0:
        attestation: dict[str, Any] = {
            "version": 1,
            "verdict": "fail" if errors else "no_tests",
            "expected": 0,
            "ok": 0,
            "skipped": 0,
            "not_a_test": 0,
            "results": [],
            "errors": errors,
        }
        print("BS_ATTEST " + json.dumps(attestation, separators=(",", ":")))
        return 1

    results: list[dict[str, str]] = []
    skipped: list[str] = []
    not_a_test: list[str] = []
    ok_count = 0
    bad_outcomes = {"fail", "unattested", "timeout", "bad_record"}
    has_bad_outcome = False

    for item in expected_items:
        test_id = item["id"]
        outcome, raw_output = run_single_test(
            child_script=child_script,
            tests_root=args.tests_root,
            test_id=test_id,
            timeout=args.per_test_timeout,
        )
        if outcome == "ok":
            ok_count += 1
        elif outcome == "skipped":
            skipped.append(test_id)
        elif outcome == "not_a_test":
            not_a_test.append(test_id)
        if outcome in bad_outcomes:
            has_bad_outcome = True
        results.append({"id": test_id, "outcome": outcome})

        print(f"== {test_id} ==")
        output_text = raw_output.decode("utf-8", errors="replace")
        for line in output_text.splitlines():
            print(f"| {line}")
        print(f"-- {test_id}: {outcome} --")

    expected_count = len(expected_items)
    if (
        expected_count >= 1
        and len(errors) == 0
        and not has_bad_outcome
        and ok_count >= 1
        and ok_count + len(skipped) + len(not_a_test) == expected_count
    ):
        verdict = "pass"
        exit_code = 0
    else:
        verdict = "fail"
        exit_code = 1

    attestation = {
        "version": 1,
        "verdict": verdict,
        "expected": expected_count,
        "ok": ok_count,
        "skipped": len(skipped),
        "not_a_test": len(not_a_test),
        "results": results,
        "errors": errors,
    }
    print("BS_ATTEST " + json.dumps(attestation, separators=(",", ":")))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())

