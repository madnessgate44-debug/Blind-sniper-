import sys
import os
import unittest

# Ensure repo root is in sys.path
repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if repo_root not in sys.path:
    sys.path.insert(0, repo_root)

from scripts.bs_textutil import word_count, title_case, truncate, char_frequency


class TestBSTextUtil(unittest.TestCase):

    def test_word_count_basic(self):
        self.assertEqual(word_count("hello world"), 2)

    def test_word_count_whitespace(self):
        self.assertEqual(word_count("   "), 0)
        self.assertEqual(word_count(""), 0)

    def test_word_count_multiple_spaces(self):
        self.assertEqual(word_count("one   two\tthree\nfour"), 4)

    def test_title_case_basic(self):
        self.assertEqual(title_case("hello world"), "Hello World")

    def test_title_case_normalization(self):
        self.assertEqual(title_case("hELLO   wORLD"), "Hello World")

    def test_title_case_empty(self):
        self.assertEqual(title_case(""), "")

    def test_truncate_no_op(self):
        self.assertEqual(truncate("hello", 10), "hello")

    def test_truncate_with_ellipsis(self):
        self.assertEqual(truncate("hello world", 8), "hello...")

    def test_truncate_value_error(self):
        with self.assertRaises(ValueError):
            truncate("hello", 3)
        with self.assertRaises(ValueError):
            truncate("hello", 5, suffix="-----")

    def test_truncate_custom_suffix(self):
        self.assertEqual(truncate("hello world", 8, suffix=".."), "hello ..")

    def test_char_frequency_basic(self):
        self.assertEqual(char_frequency("Hello World!"), {'h': 1, 'e': 1, 'l': 3, 'o': 2, 'w': 1, 'r': 1, 'd': 1})

    def test_char_frequency_empty(self):
        self.assertEqual(char_frequency(""), {})

    def test_char_frequency_mixed_case(self):
        self.assertEqual(char_frequency("AbC aBc"), {'a': 2, 'b': 2, 'c': 2})


if __name__ == "__main__":
    unittest.main()
