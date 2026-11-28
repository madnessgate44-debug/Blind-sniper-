import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


HARNESS_PATH = Path(__file__).resolve().parent / "bs_harness.py"


class TestHarnessHardening(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.tests_dir = self.tmp_path / "tests"
        self.tests_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run_harness(self, extra_args: list[str] | None = None) -> tuple[int, str, dict]:
        cmd = [sys.executable, "-I", str(HARNESS_PATH), "--tests-root", str(self.tests_dir)]
        if extra_args:
            cmd.extend(extra_args)
        proc = subprocess.run(
            cmd,
            cwd=str(self.tmp_path),
            capture_output=True,
            text=True,
            timeout=60,
        )
        lines = [line for line in proc.stdout.splitlines() if line.startswith("BS_ATTEST ")]
        self.assertTrue(lines, f"No BS_ATTEST line in stdout:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(lines[-1][len("BS_ATTEST "):])
        return proc.returncode, proc.stdout, payload

    def _run_enumerate_only(self, extra_args: list[str] | None = None) -> tuple[int, str, dict]:
        cmd = [
            sys.executable,
            "-I",
            str(HARNESS_PATH),
            "--tests-root",
            str(self.tests_dir),
            "--enumerate-only",
        ]
        if extra_args:
            cmd.extend(extra_args)
        proc = subprocess.run(
            cmd,
            cwd=str(self.tmp_path),
            capture_output=True,
            text=True,
            timeout=60,
        )
        lines = [line for line in proc.stdout.splitlines() if line.startswith("BS_MANIFEST ")]
        self.assertEqual(len(lines), 1, f"Expected 1 BS_MANIFEST line in stdout:\n{proc.stdout}")
        payload = json.loads(lines[0][len("BS_MANIFEST "):])
        return proc.returncode, proc.stdout, payload

    def test_concrete_testcase_cannot_be_reclassified_by_child(self) -> None:
        (self.tests_dir / "test_ok.py").write_text(
            "import unittest\n\n"
            "class Healthy(unittest.TestCase):\n"
            "    def test_pass(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
        )
        (self.tests_dir / "test_sneaky.py").write_text(
            "import unittest\n\n"
            "class Sneaky(unittest.TestCase):\n"
            "    def test_hidden(self):\n"
            "        self.assertTrue(True)\n\n"
            "def load_tests(loader, standard_tests, pattern):\n"
            "    globals()['Sneaky'] = object()\n"
            "    return unittest.TestSuite()\n",
            encoding="utf-8",
        )
        rc, _, attest = self._run_harness()
        self.assertNotEqual(rc, 0)
        self.assertEqual(attest["verdict"], "fail")
        res_map = {r["id"]: r for r in attest["results"]}
        self.assertIn("test_sneaky.Sneaky.test_hidden", res_map)
        self.assertIn("static_concrete_not_in_dynamic", attest["errors"])

    def test_mixin_and_concrete_subclass_run_correctly(self) -> None:
        (self.tests_dir / "test_mixin_flow.py").write_text(
            "import unittest\n\n"
            "class M:\n"
            "    def test_x(self):\n"
            "        self.assertEqual(1 + 1, 2)\n\n"
            "class T(M, unittest.TestCase):\n"
            "    pass\n",
            encoding="utf-8",
        )
        rc, _, attest = self._run_harness()
        self.assertEqual(rc, 0)
        self.assertEqual(attest["verdict"], "pass")
        self.assertNotIn("test_mixin_flow.M.test_x", attest["not_a_test_ids"])
        res_map = {r["id"]: r["outcome"] for r in attest["results"]}
        self.assertNotIn("test_mixin_flow.M.test_x", res_map)
        self.assertEqual(res_map.get("test_mixin_flow.T.test_x"), "ok")

    def test_inheritance_from_project_base_class_in_another_file(self) -> None:
        (self.tests_dir / "project_base.py").write_text(
            "import unittest\n\n"
            "class ProjectBase(unittest.TestCase):\n"
            "    def test_inherited_check(self):\n"
            "        self.assertEqual(2 * 3, 6)\n",
            encoding="utf-8",
        )
        (self.tests_dir / "test_derived.py").write_text(
            "from project_base import ProjectBase\n\n"
            "class DerivedCase(ProjectBase):\n"
            "    pass\n",
            encoding="utf-8",
        )
        rc, _, attest = self._run_harness()
        self.assertEqual(rc, 0)
        self.assertEqual(attest["verdict"], "pass")
        res_map = {r["id"]: r["outcome"] for r in attest["results"]}
        self.assertEqual(res_map.get("test_derived.DerivedCase.test_inherited_check"), "ok")

    def test_subtests_pass_and_fail(self) -> None:
        (self.tests_dir / "test_subs_pass.py").write_text(
            "import unittest\n\n"
            "class SubPass(unittest.TestCase):\n"
            "    def test_all_sub_ok(self):\n"
            "        for i in range(2):\n"
            "            with self.subTest(i=i):\n"
            "                self.assertIn(i, (0, 1))\n",
            encoding="utf-8",
        )
        rc_ok, _, attest_ok = self._run_harness()
        self.assertEqual(rc_ok, 0)
        self.assertEqual(attest_ok["verdict"], "pass")
        self.assertEqual(attest_ok["ok"], 1)

        (self.tests_dir / "test_subs_fail.py").write_text(
            "import unittest\n\n"
            "class SubFail(unittest.TestCase):\n"
            "    def test_one_sub_fails(self):\n"
            "        for i in range(2):\n"
            "            with self.subTest(i=i):\n"
            "                self.assertEqual(i, 0)\n",
            encoding="utf-8",
        )
        rc_fail, _, attest_fail = self._run_harness()
        self.assertNotEqual(rc_fail, 0)
        self.assertEqual(attest_fail["verdict"], "fail")

    def test_dynamic_class_created_with_type_in_loop(self) -> None:
        (self.tests_dir / "test_dynamic_loop.py").write_text(
            "import unittest\n\n"
            "for idx in range(2):\n"
            "    def _run(self, val=idx):\n"
            "        self.assertGreaterEqual(val, 0)\n"
            "    globals()[f'DynamicCase_{idx}'] = type(f'DynamicCase_{idx}', (unittest.TestCase,), {'test_item': _run})\n",
            encoding="utf-8",
        )
        rc, _, attest = self._run_harness()
        self.assertEqual(rc, 0)
        self.assertEqual(attest["verdict"], "pass")
        res_map = {r["id"]: r["outcome"] for r in attest["results"]}
        self.assertEqual(res_map.get("test_dynamic_loop.DynamicCase_0.test_item"), "ok")
        self.assertEqual(res_map.get("test_dynamic_loop.DynamicCase_1.test_item"), "ok")

    def test_skipped_test_preserves_reason(self) -> None:
        (self.tests_dir / "test_skip_reason.py").write_text(
            "import unittest\n\n"
            "class SkipDemo(unittest.TestCase):\n"
            "    def test_active(self):\n"
            "        self.assertTrue(True)\n\n"
            "    @unittest.skip('not ready yet\\x00\\n')\n"
            "    def test_skipped(self):\n"
            "        self.fail('should not run')\n",
            encoding="utf-8",
        )
        rc, _, attest = self._run_harness()
        self.assertEqual(rc, 0)
        self.assertEqual(attest["verdict"], "pass")
        self.assertEqual(attest["skipped"], 1)
        self.assertEqual(attest["skip_reasons"].get("test_skip_reason.SkipDemo.test_skipped"), "not ready yet")

    def test_enumerate_only_outputs_manifest(self) -> None:
        (self.tests_dir / "test_enum.py").write_text(
            "import unittest\n\n"
            "class EnumCase(unittest.TestCase):\n"
            "    def test_one(self):\n"
            "        pass\n",
            encoding="utf-8",
        )
        rc, _, manifest = self._run_enumerate_only()
        self.assertEqual(rc, 0)
        self.assertEqual(manifest["version"], 1)
        self.assertIn("test_enum.EnumCase.test_one", manifest["ids"])
        self.assertEqual(manifest["errors"], [])

    def test_baseline_manifest_missing_added_and_unreadable(self) -> None:
        (self.tests_dir / "test_base.py").write_text(
            "import unittest\n\n"
            "class BaseCase(unittest.TestCase):\n"
            "    def test_a(self):\n"
            "        self.assertTrue(True)\n\n"
            "    def test_b(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
        )
        manifest_file = self.tmp_path / "manifest.json"
        manifest_file.write_text(
            json.dumps({
                "ids": [
                    "test_base.BaseCase.test_a",
                    "test_base.BaseCase.test_b",
                    "test_base.BaseCase.test_deleted",
                ]
            }),
            encoding="utf-8",
        )
        rc_missing, _, attest_missing = self._run_harness(["--baseline-manifest", str(manifest_file)])
        self.assertNotEqual(rc_missing, 0)
        self.assertEqual(attest_missing["verdict"], "fail")
        self.assertTrue(attest_missing["manifest"])
        self.assertGreaterEqual(attest_missing["missing"], 1)
        self.assertIn("manifest_missing", attest_missing["errors"])
        self.assertIn("test_base.BaseCase.test_deleted", attest_missing["missing_ids"])

        # Now manifest matches existing tests, plus one new test is added in tree -> added == 1, verdict pass
        manifest_file.write_text(
            json.dumps({
                "ids": [
                    "test_base.BaseCase.test_a",
                    "test_base.BaseCase.test_b",
                ]
            }),
            encoding="utf-8",
        )
        (self.tests_dir / "test_extra.py").write_text(
            "import unittest\n\n"
            "class ExtraCase(unittest.TestCase):\n"
            "    def test_new(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
        )
        rc_added, _, attest_added = self._run_harness(["--baseline-manifest", str(manifest_file)])
        self.assertEqual(rc_added, 0)
        self.assertEqual(attest_added["verdict"], "pass")
        self.assertTrue(attest_added["manifest"])
        self.assertEqual(attest_added["missing"], 0)
        self.assertEqual(attest_added["added"], 1)

        # Unreadable manifest -> verdict fail
        bad_manifest = self.tmp_path / "bad_manifest.json"
        bad_manifest.write_text("{not valid json", encoding="utf-8")
        rc_bad, _, attest_bad = self._run_harness(["--baseline-manifest", str(bad_manifest)])
        self.assertNotEqual(rc_bad, 0)
        self.assertEqual(attest_bad["verdict"], "fail")
        self.assertIn("manifest_unreadable", attest_bad["errors"])


if __name__ == "__main__":
    unittest.main()

