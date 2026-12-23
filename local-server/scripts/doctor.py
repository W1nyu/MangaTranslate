"""Report whether the local server environment is ready.

``--read en`` also loads that language's OCR models, downloading them on first
use, and reads a blank image with them.
"""
from __future__ import annotations

import argparse
import importlib.util
import platform
import sys
from pathlib import Path


REQUIRED_MODULES = {
    "fastapi": "fastapi",
    "uvicorn": "uvicorn",
    "pydantic": "pydantic",
    "PIL": "pillow",
    "numpy": "numpy",
    "paddle": "paddlepaddle",
    "paddleocr": "paddleocr",
    "onnxruntime": "onnxruntime",
}


def main() -> int:
    parser = argparse.ArgumentParser(description="Check the local server environment.")
    parser.add_argument("--read", metavar="LANGUAGE", help="also prepare the OCR models of this language, e.g. en")
    args = parser.parse_args()
    print(f"Python: {sys.version.split()[0]} ({platform.architecture()[0]}, {platform.machine()})")
    missing = [distribution for module, distribution in REQUIRED_MODULES.items() if importlib.util.find_spec(module) is None]
    if missing:
        print("누락된 패키지: " + ", ".join(missing))
        print("다음 명령을 실행하세요: .\\.venv\\Scripts\\python.exe -m pip install -r requirements.txt")
        return 1
    print("필수 Python 패키지가 준비됐습니다.")
    if args.read:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from app.ocr import PaddleOcrEngine

        print(f"{args.read} 글자 인식 모델을 준비합니다. 처음 한 번은 내려받습니다.")
        engine = PaddleOcrEngine()
        engine.warmup(args.read)
        print(f"글자 인식이 준비됐습니다: {engine.loaded_engines()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
