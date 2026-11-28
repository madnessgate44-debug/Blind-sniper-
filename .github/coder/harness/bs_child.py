#!/usr/bin/env python3
"""Child runner executing a single unittest target and writing an attested result record."""

from __future__ import annotations

import json
import os
import sys
import unittest


def _write_all(fd: int, payload: bytes) -> None:
    view = memoryview(payload)
    total = 0
    while total < len(payload):
        written = os.write(fd, view[total:])
        if written <= 0:
            raise OSError("short write on result fd")
        total += written


def _sanitize_reason(reason: str, max_len: int = 200) -> str:
    cleaned = "".join(ch for ch in reason if ord(ch) >= 32 and ord(ch) != 127)
    return cleaned[:max_len]


def _emit_record(
    result_fd: int | None,
    nonce: str,
    test_id: str,
    outcome: str,
    ran: int,
    reason: str | None = None,
) -> None:
    if result_fd is None:
        return
    record: dict[str, object] = {
        "nonce": nonce,
        "id": test_id,
        "outcome": outcome,
        "ran": ran,
    }
    if reason is not None:
        record["reason"] = _sanitize_reason(reason)
    line = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
    _write_all(result_fd, line)


def _flatten_tests(suite: unittest.TestSuite) -> list[unittest.TestCase]:
    leaves: list[unittest.TestCase] = []
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            leaves.extend(_flatten_tests(item))
        elif isinstance(item, unittest.TestCase):
            leaves.append(item)
    return leaves


def _setup_sys_path(tests_root: str) -> None:
    repo_root = os.path.dirname(os.path.abspath(tests_root))
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)
    if tests_root not in sys.path:
        sys.path.insert(0, tests_root)


def main() -> int:
    raw_fd = os.environ.get("BS_RESULT_FD")
    if "BS_RESULT_FD" in os.environ:
        del os.environ["BS_RESULT_FD"]

    result_fd: int | None = None
    if raw_fd is not None:
        try:
            result_fd = int(raw_fd)
        except ValueError:
            result_fd = None

    if len(sys.argv) >= 3 and sys.argv[1] == "--enumerate":
        tests_root = sys.argv[2]
        _setup_sys_path(tests_root)
        suite = unittest.defaultTestLoader.discover(tests_root)
        leaves = _flatten_tests(suite)
        ids = [leaf.id() for leaf in leaves]
        if result_fd is not None:
            line = (json.dumps({"ids": ids}, separators=(",", ":")) + "\n").encode("utf-8")
            _write_all(result_fd, line)
        return 0

    nonce = sys.stdin.readline().rstrip("\r\n")

    if len(sys.argv) < 3:
        _emit_record(result_fd, nonce, "", "fail", 0)
        return 1

    tests_root = sys.argv[1]
    test_id = sys.argv[2]

    try:
        _setup_sys_path(tests_root)

        loader = unittest.defaultTestLoader
        suite = loader.loadTestsFromName(test_id)
        leaves = _flatten_tests(suite)

        if len(leaves) == 0:
            _emit_record(result_fd, nonce, test_id, "not_a_test", 0)
            return 0

        if len(leaves) != 1:
            _emit_record(result_fd, nonce, test_id, "fail", 0)
            return 1

        leaf = leaves[0]
        if type(leaf).__name__ == "_FailedTest" or isinstance(leaf, unittest.loader._FailedTest):  # type: ignore[attr-defined]
            _emit_record(result_fd, nonce, test_id, "fail", 0)
            return 1

        runner = unittest.TextTestRunner(stream=sys.stderr, verbosity=2)
        run_res = runner.run(suite)

        skipped_count = len(getattr(run_res, "skipped", []))
        xfail_count = len(getattr(run_res, "expectedFailures", []))
        upass_count = len(getattr(run_res, "unexpectedSuccesses", []))

        passed = (
            run_res.wasSuccessful()
            and run_res.testsRun == 1
            and skipped_count == 0
            and xfail_count == 0
            and upass_count == 0
        )

        if passed:
            _emit_record(result_fd, nonce, test_id, "ok", 1)
            return 0

        is_skipped = (
            run_res.wasSuccessful()
            and run_res.testsRun == 1
            and skipped_count == 1
            and xfail_count == 0
            and upass_count == 0
        )

        if is_skipped:
            raw_reason = ""
            skipped_list = getattr(run_res, "skipped", [])
            if skipped_list and len(skipped_list[0]) >= 2:
                raw_reason = str(skipped_list[0][1])
            _emit_record(result_fd, nonce, test_id, "skipped", 1, reason=_sanitize_reason(raw_reason))
            return 0

        _emit_record(result_fd, nonce, test_id, "fail", run_res.testsRun)
        return 1
    except BaseException:
        try:
            _emit_record(result_fd, nonce, test_id, "fail", 0)
        except BaseException:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())

