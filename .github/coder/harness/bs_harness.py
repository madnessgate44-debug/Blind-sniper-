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


def _is_direct_testcase_base(node: ast.expr) -> bool:
    """Return True if an AST base class expression is directly TestCase."""
    if isinstance(node, ast.Name):
        return node.id == "TestCase"
    if isinstance(node, ast.Attribute):
        return node.attr == "TestCase"
    return False


def _sanitize_reason(reason: str, max_len: int = 200) -> str:
    cleaned = "".join(ch for ch in reason if ord(ch) >= 32 and ord(ch) != 127)
    return cleaned[:max_len]


def _module_name_from_relpath(rel_path: str) -> str:
    """Convert a relative path like 'sub/test_foo.py' into dotted module 'sub.test_foo'."""
    no_ext = rel_path[:-3] if rel_path.endswith(".py") else rel_path
    parts = [p for p in no_ext.split(os.sep) if p and p != "."]
    return ".".join(parts)


def discover_tests(tests_root: str) -> tuple[list[dict[str, str]], list[str], set[str]]:
    """Staticaly discover expected unittest cases under tests_root using ast.parse only."""
    expected: list[dict[str, str]] = []
    errors: list[str] = []
    concrete_ids: set[str] = set()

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
            is_concrete = any(_is_direct_testcase_base(base) for base in node.bases)
            methods: list[str] = []
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if item.name.startswith("test"):
                        methods.append(item.name)
            methods.sort()
            for method_name in methods:
                test_id = f"{mod_name}.{node.name}.{method_name}" if mod_name else f"{node.name}.{method_name}"
                if is_concrete:
                    concrete_ids.add(test_id)
                if is_concrete or any(
                    isinstance(base, (ast.Name, ast.Attribute))
                    and ((isinstance(base, ast.Name) and base.id.endswith("TestCase")) or (isinstance(base, ast.Attribute) and base.attr.endswith("TestCase")))
                    for base in node.bases
                ):
                    expected.append({
                        "id": test_id,
                        "file": rel_path,
                    })

    expected.sort(key=lambda item: item["id"])
    return expected, errors, concrete_ids


def _classify_result(
    raw_result: bytes,
    expected_nonce: str,
    expected_id: str,
    returncode: int,
    timed_out: bool,
) -> tuple[str, str | None]:
    """Classify test outcome according to attestation rules."""
    if timed_out:
        return "timeout", None

    text = raw_result.decode("utf-8", errors="replace")
    lines = [line for line in text.splitlines() if line.strip() != ""]
    if not lines:
        return "unattested", None

    if len(lines) != 1:
        return "bad_record", None

    try:
        record = json.loads(lines[0])
    except Exception:
        return "bad_record", None

    if not isinstance(record, dict):
        return "bad_record", None

    rec_nonce = record.get("nonce")
    rec_id = record.get("id")
    rec_outcome = record.get("outcome")
    rec_ran = record.get("ran")

    if not isinstance(rec_nonce, str) or not isinstance(rec_id, str) or not isinstance(rec_outcome, str):
        return "bad_record", None
    if type(rec_ran) is not int:
        return "bad_record", None
    if rec_nonce != expected_nonce or rec_id != expected_id:
        return "bad_record", None

    raw_reason = record.get("reason")
    reason_str = _sanitize_reason(raw_reason) if isinstance(raw_reason, str) else ""

    if rec_outcome == "ok":
        if returncode == 0 and rec_ran == 1:
            return "ok", None
        return "fail", None

    if rec_outcome == "skipped":
        if returncode == 0 and rec_ran == 1:
            return "skipped", reason_str
        return "fail", None

    if rec_outcome == "not_a_test":
        if returncode == 0 and rec_ran == 0:
            return "not_a_test", None
        return "fail", None

    return "fail", None


def run_single_test(
    child_script: str,
    tests_root: str,
    test_id: str,
    timeout: float,
    max_output_bytes: int = 100000,
) -> tuple[str, bytes, str | None]:
    """Spawn bs_child.py for a single test_id and collect result pipe + merged output."""
    nonce = secrets.token_hex(16)
    read_fd, write_fd = os.pipe()

    child_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "PYTHONDONTWRITEBYTECODE": "1",
        "BS_RESULT_FD": str(write_fd),
    }

    # pass through only the exact git safe.directory trio set by the sandbox
    for _k, _v in (("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "safe.directory"), ("GIT_CONFIG_VALUE_0", "/work")):
        if os.environ.get(_k) == _v:
            child_env[_k] = _v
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

    outcome, reason = _classify_result(
        raw_result=raw_result,
        expected_nonce=nonce,
        expected_id=test_id,
        returncode=returncode,
        timed_out=timed_out,
    )
    return outcome, raw_output, reason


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
    # pass through only the exact git safe.directory trio set by the sandbox
    for _k, _v in (("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "safe.directory"), ("GIT_CONFIG_VALUE_0", "/work")):
        if os.environ.get(_k) == _v:
            child_env[_k] = _v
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
    parser.add_argument("--baseline-manifest", default=None, help="Path to baseline manifest JSON")
    parser.add_argument("--enumerate-only", action="store_true", help="Print BS_MANIFEST and exit")
    args = parser.parse_args(argv)

    static_items, errors, concrete_ids = discover_tests(args.tests_root)
    static_file_map: dict[str, str] = {item["id"]: item["file"] for item in static_items}
    child_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bs_child.py")

    dynamic_ids, enum_ok = enumerate_dynamic_tests(
        child_script=child_script,
        tests_root=args.tests_root,
        timeout=60.0,
    )
    if not enum_ok:
        errors.append("enumerate_failed")
    else:
        dyn_set = set(dynamic_ids)
        if any(cid not in dyn_set for cid in concrete_ids):
            errors.append("static_concrete_not_in_dynamic")

    union_ids = sorted(set(static_file_map.keys()) | set(dynamic_ids))
    union_set = set(union_ids)

    manifest_enabled = args.baseline_manifest is not None
    manifest_readable = False
    manifest_ids: set[str] = set()
    missing_ids: list[str] = []
    missing_count = 0
    added_count = 0

    if manifest_enabled:
        try:
            with open(args.baseline_manifest, "r", encoding="utf-8") as mf:
                mdata = json.load(mf)
            if not isinstance(mdata, dict) or not isinstance(mdata.get("ids"), list) or not all(isinstance(x, str) for x in mdata["ids"]):
                errors.append("manifest_unreadable")
            else:
                manifest_readable = True
                manifest_ids = set(mdata["ids"])
                missing_all = sorted(manifest_ids - union_set)
                missing_count = len(missing_all)
                missing_ids = missing_all[:200]
                added_count = len(union_set - manifest_ids)
                if missing_count > 0:
                    errors.append("manifest_missing")
        except Exception:
            errors.append("manifest_unreadable")

    if args.enumerate_only:
        manifest_out = {
            "version": 1,
            "ids": union_ids,
            "errors": errors,
        }
        print("BS_MANIFEST " + json.dumps(manifest_out, separators=(",", ":")))
        return 0 if len(errors) == 0 else 1

    expected_items = [{"id": tid, "file": static_file_map.get(tid, "")} for tid in union_ids]

    if len(expected_items) == 0:
        attestation: dict[str, Any] = {
            "version": 1,
            "verdict": "fail" if errors else "no_tests",
            "expected": 0,
            "ok": 0,
            "skipped": 0,
            "not_a_test": 0,
            "not_a_test_ids": [],
            "skip_reasons": {},
            "manifest": manifest_enabled,
            "missing": missing_count,
            "added": added_count,
            "missing_ids": missing_ids,
            "results": [],
            "errors": errors,
        }
        print("BS_ATTEST " + json.dumps(attestation, separators=(",", ":")))
        return 1

    results: list[dict[str, str]] = []
    skipped: list[str] = []
    not_a_test: list[str] = []
    skip_reasons: dict[str, str] = {}
    ok_count = 0
    bad_outcomes = {"fail", "unattested", "timeout", "bad_record"}
    has_bad_outcome = False

    for item in expected_items:
        test_id = item["id"]
        outcome, raw_output, reason = run_single_test(
            child_script=child_script,
            tests_root=args.tests_root,
            test_id=test_id,
            timeout=args.per_test_timeout,
        )
        res_entry: dict[str, str] = {"id": test_id, "outcome": outcome}
        if outcome == "not_a_test" and test_id in concrete_ids:
            outcome = "unattested"
            res_entry["outcome"] = "unattested"
            res_entry["reason"] = "concrete_reclassified"
        elif outcome == "not_a_test" and manifest_readable and test_id in manifest_ids:
            outcome = "unattested"
            res_entry["outcome"] = "unattested"
            res_entry["reason"] = "manifest_not_a_test"

        if outcome == "ok":
            ok_count += 1
        elif outcome == "skipped":
            skipped.append(test_id)
            if len(skip_reasons) < 500:
                skip_reasons[test_id] = _sanitize_reason(reason or "")
        elif outcome == "not_a_test":
            not_a_test.append(test_id)
        if outcome in bad_outcomes:
            has_bad_outcome = True
        results.append(res_entry)

        print(f"== {test_id} ==")
        output_text = raw_output.decode("utf-8", errors="replace")
        for line in output_text.splitlines():
            print(f"| {line}")
        print(f"-- {test_id}: {outcome} --")

    not_a_test_ids = sorted(not_a_test)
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
        "not_a_test_ids": not_a_test_ids,
        "skip_reasons": skip_reasons,
        "manifest": manifest_enabled,
        "missing": missing_count,
        "added": added_count,
        "missing_ids": missing_ids,
        "results": results,
        "errors": errors,
    }
    print("BS_ATTEST " + json.dumps(attestation, separators=(",", ":")))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())

