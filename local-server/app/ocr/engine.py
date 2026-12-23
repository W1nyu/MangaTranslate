"""The PaddleOCR models: loading, fallback, and reading one image."""
from __future__ import annotations

import json
import logging
import os
from threading import Lock
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .languages import (
    LTR_LINE_GROUPING_LANGUAGES,
    PADDLE_LANGUAGE_CODES,
    PADDLE_RECOGNITION_MODELS,
    UnsupportedOcrLanguage,
)


logger = logging.getLogger("uvicorn.error")

# A visible webtoon viewport is often much larger than the mobile detector
# needs. PaddleOCR 3's base pipeline otherwise retains its conservative
# 64-pixel minimum-side setting, which can pass the whole high-DPI screenshot
# through to the detector. A 1280px ceiling keeps fine inverse-colour lettering
# legible while still bounding CPU work on a high-DPI viewport.
# Restrict only horizontal scripts: CJK readers retain their existing
# full-resolution/orientation behavior because rotated and vertical text is
# more common there.
FAST_HORIZONTAL_OCR_LANGUAGES = LTR_LINE_GROUPING_LANGUAGES
FAST_TEXT_DETECTION_LIMIT_SIDE_LEN = 1280

# CJK retains more detector detail for small vertical glyphs, but must not send
# an unbounded high-DPI browser capture through the detector.
CJK_TEXT_DETECTION_LIMIT_SIDE_LEN = 1536

# PaddleOCR's defaults (0.3 / 0.6) are tuned for high-contrast document scans.
# Webtoon text often has outlines, gradients, glows, and reverse colours, so
# retain weaker detector boxes and let the source-language, confidence, and
# bubble-context stages reject unsuitable ones later in the pipeline.
TEXT_DETECTION_THRESHOLD = 0.24
TEXT_DETECTION_BOX_THRESHOLD = 0.48


def _result_payload(result: Any) -> dict[str, Any] | None:
    """Normalize PaddleOCR 3 Result objects, dictionaries, and JSON payloads."""
    candidate = getattr(result, "json", result)
    if callable(candidate):
        candidate = candidate()
    if isinstance(candidate, str):
        try:
            candidate = json.loads(candidate)
        except json.JSONDecodeError:
            return None
    if not isinstance(candidate, dict):
        return None
    payload = candidate.get("res", candidate)
    return payload if isinstance(payload, dict) else None


def _region_from_points(points: Any, text: Any, score: Any) -> dict[str, float | str] | None:
    try:
        text = " ".join(str(text).split())
        confidence = float(score)
        # PaddleOCR 3 returns polygons shaped (4, 2). Some result variants return
        # a flat [x_min, y_min, x_max, y_max] box instead.
        if isinstance(points, (list, tuple, np.ndarray)) and len(points) == 4 and all(
            isinstance(value, (int, float, np.number)) for value in points
        ):
            xs = [float(points[0]), float(points[2])]
            ys = [float(points[1]), float(points[3])]
        else:
            xs = [float(point[0]) for point in points]
            ys = [float(point[1]) for point in points]
    except (IndexError, TypeError, ValueError):
        return None
    if not text or not xs or not ys:
        return None
    return {
        "x": min(xs),
        "y": min(ys),
        "width": max(1.0, max(xs) - min(xs)),
        "height": max(1.0, max(ys) - min(ys)),
        "text": text,
        "confidence": confidence,
    }


#: Inference engines, fastest first. ONNX Runtime runs the very same official
#: PP-OCRv5 weights (PaddleX publishes an ``_onnx`` export of each model) about
#: 8x faster than Paddle Inference on this project's target CPU - measured
#: 3.6 s -> 0.44 s for a 1440x1300 synthetic comic viewport, with identical
#: recognized text. Paddle Inference cannot close that gap itself: its oneDNN
#: path still fails on the detector under Paddle 3.3's new IR. Paddle stays as
#: the fallback whenever the ONNX models cannot be fetched or loaded.
OCR_ENGINE_ONNX = "onnxruntime"
OCR_ENGINE_PADDLE = "paddle"

#: ``OCR_ENGINE`` in local-server/.env: ``auto`` (default), ``onnxruntime`` or
#: ``paddle``. ``auto`` tries ONNX Runtime and silently falls back to Paddle.
OCR_ENGINE_ENV = "OCR_ENGINE"

# Eight threads measured fastest for both engines on the target PC; four is
# ~10% slower and twelve is no faster for the detector.
OCR_CPU_THREADS = 8


def _ocr_engine_preference() -> str:
    preference = os.environ.get(OCR_ENGINE_ENV, "auto").strip().lower()
    return preference if preference in {"auto", OCR_ENGINE_ONNX, OCR_ENGINE_PADDLE} else "auto"


def _engine_probe_image() -> np.ndarray:
    """A tiny image with real glyphs, so a probe exercises detection *and* recognition."""
    image = Image.new("RGB", (160, 48), "white")
    ImageDraw.Draw(image).text((12, 14), "OK 123", fill="black")
    return np.asarray(image)


class PaddleOcrEngine:
    """Lazy PaddleOCR 3 loader optimized for repeated visible-screen OCR."""

    def __init__(self) -> None:
        self._readers: dict[str, Any] = {}
        self._engines: dict[str, str] = {}
        self._lock = Lock()
        self._inference_lock = Lock()

    @staticmethod
    def _reader_options(source_language: str, paddle_language: str, recognition_model: str) -> dict[str, Any]:
        return {
            "lang": paddle_language,
            "text_detection_model_name": "PP-OCRv5_mobile_det",
            "text_recognition_model_name": recognition_model,
            "device": "cpu",
            "use_doc_orientation_classify": False,
            "use_doc_unwarping": False,
            "use_textline_orientation": source_language not in FAST_HORIZONTAL_OCR_LANGUAGES,
            "text_det_thresh": TEXT_DETECTION_THRESHOLD,
            "text_det_box_thresh": TEXT_DETECTION_BOX_THRESHOLD,
            "text_det_limit_side_len": (
                FAST_TEXT_DETECTION_LIMIT_SIDE_LEN
                if source_language in FAST_HORIZONTAL_OCR_LANGUAGES
                else CJK_TEXT_DETECTION_LIMIT_SIDE_LEN
            ),
            "text_det_limit_type": "max",
        }

    @staticmethod
    def _onnx_engine_options() -> dict[str, Any]:
        return {
            "engine": OCR_ENGINE_ONNX,
            # Severity 3 keeps ONNX Runtime's per-initializer load warnings out
            # of the server console; real errors still raise.
            "engine_config": {"intra_op_num_threads": OCR_CPU_THREADS, "log_severity_level": 3},
        }

    @staticmethod
    def _paddle_engine_options() -> dict[str, Any]:
        return {
            # Paddle 3.3's new-IR path currently fails for this detector with
            # MKLDNN enabled on the supported Intel runtime, so leave it
            # explicitly off.
            "enable_mkldnn": False,
            "cpu_threads": OCR_CPU_THREADS,
        }

    def _build_reader(self, source_language: str, paddle_language: str, recognition_model: str) -> tuple[Any, str]:
        from paddleocr import PaddleOCR

        options = self._reader_options(source_language, paddle_language, recognition_model)
        preference = _ocr_engine_preference()
        if preference != OCR_ENGINE_PADDLE:
            try:
                reader = PaddleOCR(**options, **self._onnx_engine_options())
                # A reader can construct fine and still fail on its first real
                # crop, so prove both models run before trusting it.
                list(reader.predict(_engine_probe_image()))
                return reader, OCR_ENGINE_ONNX
            except Exception as error:
                if preference == OCR_ENGINE_ONNX:
                    raise
                logger.warning(
                    "ONNX Runtime OCR is unavailable for %s (%s); using Paddle Inference instead.",
                    source_language,
                    type(error).__name__,
                )
        return PaddleOCR(**options, **self._paddle_engine_options()), OCR_ENGINE_PADDLE

    def _reader_for(self, source_language: str) -> Any:
        paddle_language = PADDLE_LANGUAGE_CODES.get(source_language)
        recognition_model = PADDLE_RECOGNITION_MODELS.get(source_language)
        if not paddle_language or not recognition_model:
            raise UnsupportedOcrLanguage(f"{source_language} OCR은 아직 지원하지 않습니다.")
        with self._lock:
            if paddle_language not in self._readers:
                try:
                    reader, engine = self._build_reader(source_language, paddle_language, recognition_model)
                except Exception as error:
                    raise RuntimeError(
                        "PaddleOCR 모델을 준비하지 못했습니다. 인터넷 연결과 Python/PaddlePaddle 설치를 확인하세요."
                    ) from error
                self._readers[paddle_language] = reader
                self._engines[paddle_language] = engine
            return self._readers[paddle_language]

    def _fall_back_to_paddle(self, source_language: str) -> Any:
        """Replace a failing ONNX reader for this language for the rest of the process."""
        paddle_language = PADDLE_LANGUAGE_CODES[source_language]
        recognition_model = PADDLE_RECOGNITION_MODELS[source_language]
        from paddleocr import PaddleOCR

        reader = PaddleOCR(
            **self._reader_options(source_language, paddle_language, recognition_model),
            **self._paddle_engine_options(),
        )
        with self._lock:
            self._readers[paddle_language] = reader
            self._engines[paddle_language] = OCR_ENGINE_PADDLE
        return reader

    def warmup(self, source_language: str) -> None:
        """Download, load, and run a tiny inference before the first visible-tab request."""
        self.recognize(Image.new("RGB", (64, 64), "white"), source_language)

    def loaded_languages(self) -> list[str]:
        reverse_codes = {paddle_code: app_code for app_code, paddle_code in PADDLE_LANGUAGE_CODES.items()}
        with self._lock:
            loaded = list(self._readers)
        return sorted(reverse_codes.get(language, language) for language in loaded)

    def loaded_engines(self) -> dict[str, str]:
        """Which inference engine each loaded OCR language actually runs on."""
        reverse_codes = {paddle_code: app_code for app_code, paddle_code in PADDLE_LANGUAGE_CODES.items()}
        with self._lock:
            return {reverse_codes.get(language, language): engine for language, engine in self._engines.items()}

    def _recognize_v3(self, reader: Any, image_array: np.ndarray) -> list[dict[str, float | str]]:
        regions: list[dict[str, float | str]] = []
        for result in reader.predict(image_array):
            payload = _result_payload(result)
            if not payload:
                continue
            texts = payload.get("rec_texts")
            scores = payload.get("rec_scores")
            polygons = payload.get("rec_polys")
            if texts is None:
                texts = []
            if scores is None:
                scores = []
            if polygons is None:
                polygons = payload.get("dt_polys")
            if polygons is None:
                polygons = []
            for points, text, score in zip(polygons, texts, scores, strict=False):
                region = _region_from_points(points, text, score)
                if region:
                    regions.append(region)
        return regions

    def recognize(self, image: Image.Image, source_language: str) -> list[dict[str, float | str]]:
        reader = self._reader_for(source_language)
        image_array = np.asarray(image.convert("RGB"))
        # PaddleOCR reader objects are shared between requests; serialize inference to
        # avoid model-state races and keep memory use predictable on a personal PC.
        with self._inference_lock:
            try:
                return self._recognize_v3(reader, image_array)
            except Exception as error:
                with self._lock:
                    engine = self._engines.get(PADDLE_LANGUAGE_CODES[source_language])
                if engine != OCR_ENGINE_ONNX or _ocr_engine_preference() == OCR_ENGINE_ONNX:
                    raise
                # The probe passed, so this is an input-specific ONNX failure.
                # Re-read this screen on Paddle rather than losing it.
                logger.warning(
                    "ONNX Runtime OCR failed for %s (%s); switching to Paddle Inference.",
                    source_language,
                    type(error).__name__,
                )
                try:
                    paddle_reader = self._fall_back_to_paddle(source_language)
                except Exception as fallback_error:
                    raise RuntimeError(
                        "PaddleOCR 모델을 준비하지 못했습니다. 인터넷 연결과 Python/PaddlePaddle 설치를 확인하세요."
                    ) from fallback_error
                return self._recognize_v3(paddle_reader, image_array)
