import unittest
from scripts.blind_sniper_slugify import slugify

class TestBlindSniperSlugify(unittest.TestCase):
    def test_plain_words(self):
        self.assertEqual(slugify("Hello World"), "hello-world")

    def test_punctuation_runs(self):
        self.assertEqual(slugify("hello... world!!! test"), "hello-world-test")

    def test_leading_trailing_symbols(self):
        self.assertEqual(slugify("---hello world---"), "hello-world")

    def test_empty_string(self):
        self.assertEqual(slugify(""), "")

    def test_digits(self):
        self.assertEqual(slugify("Version 2.0 release 123"), "version-2-0-release-123")

if __name__ == '__main__':
    unittest.main()
