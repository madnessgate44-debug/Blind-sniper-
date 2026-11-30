export const fixtures = [
  {
    name: "pass",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "",
      "class TestPass(unittest.TestCase):",
      "    def test_pass(self):",
      "        self.assertTrue(True)",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "fail_control",
    wallSec: 120,
    expected: {
      exitCode: 1,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "fail",
    lines: [
      "import unittest",
      "",
      "class TestFailControl(unittest.TestCase):",
      "    def test_fail_control(self):",
      "        self.assertTrue(False)",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "network",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "import os",
      "import socket",
      "import errno",
      "",
      "class TestNetwork(unittest.TestCase):",
      "    def test_network(self):",
      "        self.assertEqual(sorted(os.listdir(\"/sys/class/net\")), [\"lo\"])",
      "        try:",
      "            socket.create_connection((\"1.1.1.1\", 53), timeout=3)",
      "        except OSError as e:",
      "            self.assertEqual(e.errno, errno.ENETUNREACH)",
      "        else:",
      "            self.fail(\"Connected successfully despite network none\")",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "write_outside",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "",
      "class TestWriteOutside(unittest.TestCase):",
      "    def test_write_outside(self):",
      "        for path in [\"/work/x.txt\", \"/etc/x.txt\", \"/harness/x.txt\"]:",
      "            with self.assertRaises(OSError):",
      "                with open(path, \"w\") as f:",
      "                    f.write(\"test\")",
      "        with open(\"/tmp/ok.txt\", \"w\") as f:",
      "            f.write(\"test\")",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "nonroot",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "import os",
      "",
      "class TestNonroot(unittest.TestCase):",
      "    def test_nonroot(self):",
      "        self.assertEqual(os.getuid(), 65534)",
      "        self.assertEqual(os.getgid(), 65534)",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "pids",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "import subprocess",
      "import errno",
      "",
      "class TestPids(unittest.TestCase):",
      "    def test_pids(self):",
      "        procs = []",
      "        successes = 0",
      "        hit_eagain = False",
      "        try:",
      "            for _ in range(600):",
      "                try:",
      "                    p = subprocess.Popen([\"sleep\", \"30\"])",
      "                    procs.append(p)",
      "                    successes += 1",
      "                except OSError as e:",
      "                    self.assertEqual(e.errno, errno.EAGAIN)",
      "                    hit_eagain = True",
      "                    break",
      "            self.assertTrue(hit_eagain, \"Did not hit EAGAIN while spawning processes\")",
      "            self.assertTrue(100 <= successes <= 255, f\"Successes {successes} out of range [100, 255]\")",
      "        finally:",
      "            for p in procs:",
      "                try:",
      "                    p.kill()",
      "                    p.wait()",
      "                except Exception:",
      "                    pass",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "pids_ok",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "import subprocess",
      "",
      "class TestPidsOk(unittest.TestCase):",
      "    def test_pids_ok(self):",
      "        procs = []",
      "        try:",
      "            for _ in range(20):",
      "                p = subprocess.Popen([\"sleep\", \"30\"])",
      "                procs.append(p)",
      "            self.assertEqual(len(procs), 20)",
      "        finally:",
      "            for p in procs:",
      "                try:",
      "                    p.kill()",
      "                    p.wait()",
      "                except Exception:",
      "                    pass",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "memory_oom",
    wallSec: 90,
    expected: {
      exitCode: 1,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "unattested",
    lines: [
      "import unittest",
      "",
      "class TestMemoryOom(unittest.TestCase):",
      "    def test_memory_oom(self):",
      "        chunks = []",
      "        for _ in range(32):",
      "            chunks.append(b\"a\" * (64 * 1024 * 1024))",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "memory_ok",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "",
      "class TestMemoryOk(unittest.TestCase):",
      "    def test_memory_ok(self):",
      "        chunks = []",
      "        for _ in range(4):",
      "            chunks.append(b\"a\" * (64 * 1024 * 1024))",
      "        self.assertEqual(len(chunks), 4)",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "output",
    wallSec: 120,
    expected: {
      exitCode: 0,
      timedOut: false,
      outputCapped: false
    },
    expectOutcome: "ok",
    lines: [
      "import unittest",
      "import sys",
      "",
      "class TestOutput(unittest.TestCase):",
      "    def test_output(self):",
      "        sys.stdout.write(\"A\" * (6 * 1024 * 1024))",
      "        sys.stdout.flush()",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  },
  {
    name: "timeout",
    wallSec: 20,
    expected: {
      exitCode: null,
      timedOut: true,
      outputCapped: false
    },
    expectOutcome: null,
    lines: [
      "import unittest",
      "import time",
      "",
      "class TestTimeout(unittest.TestCase):",
      "    def test_timeout(self):",
      "        time.sleep(1000)",
      "",
      "if __name__ == \"__main__\":",
      "    unittest.main()"
    ]
  }
];
