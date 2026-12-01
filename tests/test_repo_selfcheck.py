import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from tools.repo_selfcheck import REQUIRED_FILES

SCRIPT = ROOT / "tools" / "repo_selfcheck.py"


def _run(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )


def _populate(root: Path) -> None:
    for rel in REQUIRED_FILES:
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("placeholder\n", encoding="utf-8")


def test_all_present_exits_zero(tmp_path):
    _populate(tmp_path)

    result = _run(tmp_path)

    assert result.returncode == 0, result.stderr
    lines = result.stdout.strip().splitlines()
    assert len(lines) == len(REQUIRED_FILES)
    assert all(line.startswith("OK ") for line in lines), lines


def test_missing_file_exits_one(tmp_path):
    _populate(tmp_path)
    missing = REQUIRED_FILES[1]
    (tmp_path / missing).unlink()

    result = _run(tmp_path)

    assert result.returncode == 1, result.stderr
    lines = result.stdout.strip().splitlines()
    assert f"MISSING {missing}" in lines, lines
    assert f"OK {REQUIRED_FILES[0]}" in lines, lines
