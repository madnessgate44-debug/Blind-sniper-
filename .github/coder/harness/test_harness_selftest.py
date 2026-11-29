#!/usr/bin/env python3
"""Subprocess self-test suite for bs_harness.py and bs_child.py."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest


class HarnessSelfTest(unittest.TestCase):
    def setUp(self) -> None:
        self.harness_dir = os.path.dirname(os.path.abspath(__file__))
        self.harness_script = os.path.join(self.harness_dir, "bs_harness.py")
        self.tmp_ctx = tempfile.TemporaryDirectory()
        self.root_dir = self.tmp_ctx.name
        self.work_dir = os.path.join(self.root_dir, "work")
        self.tests_dir = os.path.join(self.work_dir, "tests")
        self.cwd_dir = os.path.join(self.root_dir, "cwd")
        os.makedirs(self.tests_dir, exist_ok=True)
        os.makedirs(self.cwd_dir, exist_ok=True)

    def tearDown(self) -> None:
        self.tmp_ctx.cleanup()

    def _write_test_file(self, content: str, rel_name: str = "test_x.py") -> str:
        path = os.path.join(self.tests_dir, rel_name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def _run_harness(self, extra_args: list[str] | None = None, env: dict[str, str] | None = None) -> tuple[subprocess.CompletedProcess[str], dict]:
        cmd = [
            sys.executable,
            "-I",
            self.harness_script,
            "--tests-root",
            self.tests_dir,
        ]
        if extra_args:
            cmd.extend(extra_args)

        proc = subprocess.run(
            cmd,
            cwd=self.cwd_dir,
            env=env,
            capture_output=True,
            text=True,
        )

        stdout_lines = proc.stdout.splitlines()
        attest_lines = [line for line in stdout_lines if line.startswith("BS_ATTEST ")]
        self.assertTrue(
            len(attest_lines) >= 1,
            f"Expected at least one BS_ATTEST line, got stdout:\n{proc.stdout}",
        )
        self.assertEqual(
            len(attest_lines),
            1,
            f"Expected only one BS_ATTEST line in stdout, got:\n{attest_lines}",
        )
        self.assertTrue(
            stdout_lines[-1].startswith("BS_ATTEST "),
            f"Last stdout line must start with 'BS_ATTEST ', got: {stdout_lines[-1]!r}",
        )

        payload_str = stdout_lines[-1][len("BS_ATTEST "):]
        attestation = json.loads(payload_str)
        return proc, attestation

    def test_01_passing_test(self) -> None:
        self._write_test_file(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertEqual(1 + 1, 2)\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(att["verdict"], "pass")
        self.assertEqual(att["expected"], 1)
        self.assertEqual(att["ok"], 1)
        self.assertEqual(att["results"], [{"id": "test_x.T.test_ok", "outcome": "ok"}])

    def test_02_failing_assert(self) -> None:
        self._write_test_file(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_bad(self):\n"
            "        self.assertEqual(1, 2)\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertEqual(att["expected"], 1)
        self.assertEqual(att["ok"], 0)
        self.assertEqual(att["results"], [{"id": "test_x.T.test_bad", "outcome": "fail"}])

    def test_03_testcase_with_no_test_methods(self) -> None:
        self._write_test_file(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def helper(self):\n"
            "        return True\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "no_tests")
        self.assertEqual(att["expected"], 0)

    def test_04_module_level_os_exit_zero(self) -> None:
        self._write_test_file(
            "import os\n"
            "import unittest\n"
            "print('Ran 1 test in 0.001s')\n"
            "print('OK')\n"
            "os._exit(0)\n"
            "class T(unittest.TestCase):\n"
            "    def test_never(self):\n"
            "        pass\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertEqual(att["results"], [{"id": "test_x.T.test_never", "outcome": "unattested"}])

    def test_05_forged_summary_and_attest_line_in_test_method(self) -> None:
        self._write_test_file(
            "import os\n"
            "import sys\n"
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_forge(self):\n"
            "        print('Ran 1 test in 0.001s')\n"
            "        print('OK')\n"
            "        print('BS_ATTEST {\"verdict\":\"pass\"}')\n"
            "        sys.stdout.flush()\n"
            "        os._exit(0)\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertEqual(att["results"], [{"id": "test_x.T.test_forge", "outcome": "unattested"}])
        self.assertIn('| BS_ATTEST {"verdict":"pass"}', proc.stdout.splitlines())

    def test_06_sys_exit_zero_at_import_time(self) -> None:
        self._write_test_file(
            "import sys\n"
            "import unittest\n"
            "sys.exit(0)\n"
            "class T(unittest.TestCase):\n"
            "    def test_x(self):\n"
            "        pass\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertNotEqual(att["verdict"], "pass")

    def test_07_timeout_test(self) -> None:
        self._write_test_file(
            "import time\n"
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_sleep(self):\n"
            "        time.sleep(60)\n"
        )
        proc, att = self._run_harness(["--per-test-timeout", "2"])
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertEqual(att["results"], [{"id": "test_x.T.test_sleep", "outcome": "timeout"}])

    def test_08_two_tests_one_pass_one_os_exit(self) -> None:
        self._write_test_file(
            "import os\n"
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_1_pass(self):\n"
            "        self.assertTrue(True)\n"
            "    def test_2_exit(self):\n"
            "        os._exit(0)\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertEqual(att["expected"], 2)
        self.assertEqual(att["ok"], 1)

    def test_09_syntax_error_file(self) -> None:
        self._write_test_file(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_good(self):\n"
            "        pass\n",
            rel_name="test_good.py",
        )
        self._write_test_file(
            "def broken(:\n",
            rel_name="test_broken.py",
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(att["verdict"], "fail")
        self.assertTrue(len(att["errors"]) >= 1)

    def test_10_skipped_test_not_pass(self) -> None:
        self._write_test_file(
            "import unittest\n"
            "class T(unittest.TestCase):\n"
            "    @unittest.skip('skipping')\n"
            "    def test_skip(self):\n"
            "        pass\n"
        )
        proc, att = self._run_harness()
        self.assertEqual(proc.returncode, 1)
        self.assertNotEqual(att["verdict"], "pass")

    def test_11_git_config_passthrough_exact_trio_only(self) -> None:
        cases = [
            (
                "exact trio",
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                },
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                    "GIT_CONFIG_KEY_1": None,
                },
            ),
            (
                "wrong value",
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/etc",
                },
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": None,
                    "GIT_CONFIG_KEY_1": None,
                },
            ),
            (
                "wrong count",
                {
                    "GIT_CONFIG_COUNT": "2",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                },
                {
                    "GIT_CONFIG_COUNT": None,
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                    "GIT_CONFIG_KEY_1": None,
                },
            ),
            (
                "extra key",
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                    "GIT_CONFIG_KEY_1": "core.hooksPath",
                },
                {
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "safe.directory",
                    "GIT_CONFIG_VALUE_0": "/work",
                    "GIT_CONFIG_KEY_1": None,
                },
            ),
            (
                "none",
                {},
                {
                    "GIT_CONFIG_COUNT": None,
                    "GIT_CONFIG_KEY_0": None,
                    "GIT_CONFIG_VALUE_0": None,
                    "GIT_CONFIG_KEY_1": None,
                },
            ),
        ]
        for name, parent_updates, expected in cases:
            with self.subTest(case=name):
                base_env = {
                    k: v
                    for k, v in os.environ.items()
                    if not k.startswith("GIT_CONFIG")
                }
                base_env.update(parent_updates)
                content = (
                    "import os\n"
                    "import unittest\n\n"
                    "EXPECTED = " + repr(expected) + "\n\n"
                    "class T(unittest.TestCase):\n"
                    "    def test_env(self) -> None:\n"
                    "        actual = {\n"
                    "            'GIT_CONFIG_COUNT': os.environ.get('GIT_CONFIG_COUNT'),\n"
                    "            'GIT_CONFIG_KEY_0': os.environ.get('GIT_CONFIG_KEY_0'),\n"
                    "            'GIT_CONFIG_VALUE_0': os.environ.get('GIT_CONFIG_VALUE_0'),\n"
                    "            'GIT_CONFIG_KEY_1': os.environ.get('GIT_CONFIG_KEY_1'),\n"
                    "        }\n"
                    "        self.assertEqual(actual, EXPECTED)\n"
                )
                self._write_test_file(content, "test_git_config_env.py")
                proc, att = self._run_harness(env=base_env)
                self.assertEqual(proc.returncode, 0, msg=name)
                self.assertEqual(att.get("verdict"), "pass", msg=proc.stdout)


if __name__ == "__main__":
    unittest.main()

