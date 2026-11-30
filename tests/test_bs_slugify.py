import unittest
from scripts.bs_slugify import slugify

class TestBsSlugify(unittest.TestCase):
    def test_normal_text(self):
        self.assertEqual(slugify("Hello World Test"), "hello-world-test")

    def test_repeated_separators(self):
        self.assertEqual(slugify("hello    world---test"), "hello-world-test")

    def test_leading_trailing_punctuation(self):
        self.assertEqual(slugify("---hello world---"), "hello-world")
        self.assertEqual(slugify("!@#hello world$%"), "hello-world")

    def test_empty_string(self):
        self.assertEqual(slugify(""), "")

if __name__ == '__main__':
    unittest.main()
