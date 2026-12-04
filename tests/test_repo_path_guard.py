import importlib.util
from pathlib import Path
import unittest

class TestRepoPathGuard(unittest.TestCase):
    def test_is_safe_rel_path(self):
        module_path = Path(__file__).resolve().parents[1] / 'scripts' / 'repo_path_guard.py'
        spec = importlib.util.spec_from_file_location('repo_path_guard', module_path)
        repo_path_guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(repo_path_guard)
        is_safe_rel_path = repo_path_guard.is_safe_rel_path

        test_cases = [
            ('', False),
            ('/abs/path', False),
            ('C:/x', False),
            ('a/../b', False),
            ('a//b', False),
            ('.hidden/x', False),
            ('docs/a.md', True),
            ('scripts/x.py', True),
        ]

        for path, expected in test_cases:
            with self.subTest(path=path):
                self.assertEqual(is_safe_rel_path(path), expected)
