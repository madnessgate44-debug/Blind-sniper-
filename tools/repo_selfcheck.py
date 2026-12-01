#!/usr/bin/env python3
"""Check that files this repository depends on are present."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

REQUIRED_FILES = (
    "README.md",
    ".github/workflows/blind-sniper-coder.yml",
    ".github/coder/coder_ci.mjs",
)


def check(root: Path) -> list[tuple[str, bool]]:
    return [(rel, (root / rel).is_file()) for rel in REQUIRED_FILES]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root", default=".", help="repository root to check (default: current directory)"
    )
    args = parser.parse_args(argv)

    missing = 0
    for rel, present in check(Path(args.root)):
        print(f"{'OK' if present else 'MISSING'} {rel}")
        missing += not present
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
