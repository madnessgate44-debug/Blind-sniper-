import unittest
from scripts.bs_clamp import clamp

class TestBsClamp(unittest.TestCase):
    def test_in_range(self):
        self.assertEqual(clamp(5, 1, 10), 5)

    def test_below_range(self):
        self.assertEqual(clamp(0, 1, 10), 1)

    def test_above_range(self):
        self.assertEqual(clamp(15, 1, 10), 10)

    def test_equal_bounds(self):
        self.assertEqual(clamp(5, 5, 5), 5)

    def test_value_error(self):
        with self.assertRaises(ValueError):
            clamp(5, 10, 1)

if __name__ == '__main__':
    unittest.main()
