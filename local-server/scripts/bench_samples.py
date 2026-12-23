#!/usr/bin/env python3
"""Read the real captures in ``samples/`` and record what the reader would get.

Every image goes through the server's own ``translate_image``, encoded the way
the extension sends it. For each one this writes the response as JSON and a
marked-up copy of the image to ``samples/results/<label>/``:

    green   translated bubble          orange  held back, cut off by the edge
    red     text that was read but got no translation

    .\\.venv\\Scripts\\python.exe scripts\\bench_samples.py --label new
    .\\.venv\\Scripts\\python.exe scripts\\bench_samples.py --label 0.7.0 --server C:\\path\\to\\old\\local-server

``--translate`` sends the recognised text to DeepL/Azure and spends free quota.
Without it nothing leaves the PC. Billed plans are never used.
"""
from __future__ import annotations

import argparse
import base64
import importlib.util
import io
import json
import statistics
import sys
from pathlib import Path
from types import SimpleNamespace

from PIL import Image, ImageDraw

SERVER = Path(__file__).resolve().parents[1]
SAMPLES = SERVER.parent / "samples"
# The limits in extension/src/background/raster.ts.
JPEG_QUALITY = 92
LONG_EDGE = 2560
COLOURS = {"translated": (0, 170, 70), "clipped": (245, 140, 0), "dropped": (225, 30, 30)}


def capture_url(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=JPEG_QUALITY)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def centre_inside(line: dict, box: dict) -> bool:
    x = line["x"] + line["width"] / 2
    y = line["y"] + line["height"] / 2
    return box["x"] <= x <= box["x"] + box["width"] and box["y"] <= y <= box["y"] + box["height"]


def mark_up(image: Image.Image, record: dict) -> Image.Image:
    marked = image.copy()
    draw = ImageDraw.Draw(marked)
    for kind, colour in COLOURS.items():
        for index, box in enumerate(record[kind], 1):
            corners = (box["x"], box["y"], box["x"] + box["width"], box["y"] + box["height"])
            draw.rectangle(corners, outline=colour, width=3)
            draw.text((corners[0] + 4, corners[1] - 14), str(index), fill=colour)
    return marked


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--label", required=True, help="name of the results folder")
    parser.add_argument("--server", type=Path, default=SERVER, help="local-server folder of the version to measure")
    parser.add_argument("--samples", type=Path, default=SAMPLES)
    parser.add_argument("--translate", action="store_true", help="translate for real; spends free quota")
    parser.add_argument("--repeat", type=int, default=3, help="readings per image; the median time is kept")
    args = parser.parse_args()

    paths = sorted(
        (path for path in args.samples.glob("*") if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}),
        # Reading order, so earlier screens are the context of later ones.
        key=lambda path: (len(path.stem), path.stem),
    )
    if not paths:
        print(f"{args.samples}에 비교할 화면이 없습니다.", file=sys.stderr)
        return 1

    # The keys stay in this checkout's .env, whichever version is measured.
    spec = importlib.util.spec_from_file_location("bench_runtime", SERVER / "app" / "runtime.py")
    runtime = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runtime)
    runtime.load_local_env(SERVER / ".env")
    sys.path.insert(0, str(args.server.resolve()))
    from app import main as server
    from app.models import TranslateImageRequest

    if not args.translate:
        def echo(texts, *_args, **_kwargs):
            selection = SimpleNamespace(
                translation_provider="auto", requested_provider="auto", provider_fallback_reason=None, uses_paid_api=False
            )
            return SimpleNamespace(translations=list(texts), selection=selection)

        server.translation_service.translate_many_with_provider = echo

    recognize = server.ocr_engine.recognize
    lines: list[dict] = []

    def recording(image, language):
        nonlocal lines
        lines = recognize(image, language)
        return lines

    server.ocr_engine.recognize = recording
    server.ocr_engine.warmup("en")

    output = args.samples / "results" / args.label
    output.mkdir(parents=True, exist_ok=True)
    totals = {"translated": 0, "clipped": 0, "dropped": 0}
    ocr_times: list[float] = []
    for path in paths:
        with Image.open(path) as source:
            image = source.convert("RGB")
        image.thumbnail((LONG_EDGE, LONG_EDGE), Image.LANCZOS)
        request = TranslateImageRequest(
            image=capture_url(image), cacheScope="samples", sourceLanguage="en", targetLanguage="ko"
        )
        # Repeats are answered from the translation cache, so they are free.
        responses = [server.translate_image(request).model_dump() for _ in range(max(1, args.repeat))]
        response = responses[0]
        ocr_ms = statistics.median(item["processingTimings"]["ocrMs"] for item in responses)
        other_ms = statistics.median(
            item["processingTimings"]["totalMs"] - item["processingTimings"]["ocrMs"] - item["processingTimings"]["translationMs"]
            for item in responses
        )
        kept = response["regions"] + response["incompleteRegions"]
        record = {
            "size": image.size,
            "ocrMs": ocr_ms,
            "otherMs": round(other_ms, 1),
            "translationMs": response["processingTimings"]["translationMs"],
            "translated": response["regions"],
            "clipped": response["incompleteRegions"],
            "dropped": [
                {key: line[key] for key in ("x", "y", "width", "height", "text", "confidence")}
                for line in lines
                if not any(centre_inside(line, box) for box in kept)
            ],
        }
        (output / f"{path.stem}.json").write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
        mark_up(image, record).save(output / f"{path.stem}.png")
        for kind in totals:
            totals[kind] += len(record[kind])
        ocr_times.append(ocr_ms)
        print(f"{path.name}: 번역 {len(record['translated'])}, 잘림 {len(record['clipped'])}, "
              f"버림 {len(record['dropped'])}, OCR {ocr_ms:.0f}ms, 그 밖 {other_ms:.0f}ms")

    summary = {"label": args.label, "images": len(paths), **totals, "ocrMsMedian": round(statistics.median(ocr_times), 1)}
    (output / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
