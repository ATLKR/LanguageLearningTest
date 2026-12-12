"""우리 코드만 zip으로 묶습니다. lite-avatar는 Colab에서 clone 하므로 제외합니다.

    python scripts/make_colab_bundle.py

결과: dist/french-tutor-colab.zip (수십 KB)
"""

from __future__ import annotations

import argparse
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "dist" / "french-tutor-colab.zip"

INCLUDE_DIRS = ["app", "web", "scripts", "colab"]
INCLUDE_FILES = ["requirements.txt", "requirements-colab.txt", "README.md", ".env.example"]
SKIP = {"__pycache__", ".pytest_cache", ".ipynb_checkpoints"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    OUT = Path(args.out).resolve()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as zf:
        for name in INCLUDE_FILES:
            path = ROOT / name
            if path.exists():
                zf.write(path, f"french-tutor/{name}")
                count += 1
        for d in INCLUDE_DIRS:
            base = ROOT / d
            if not base.exists():
                continue
            for path in base.rglob("*"):
                if not path.is_file():
                    continue
                if any(part in SKIP for part in path.parts):
                    continue
                if path.suffix == ".pyc":
                    continue
                zf.write(path, f"french-tutor/{path.relative_to(ROOT).as_posix()}")
                count += 1

    size = OUT.stat().st_size
    print(f"wrote {OUT}  ({count} files, {size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
