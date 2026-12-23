from __future__ import annotations

from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.ocr import PaddleOcrEngine


class RuntimePreparationTests(unittest.TestCase):
    def test_ocr_warmup_runs_a_small_inference(self) -> None:
        engine = PaddleOcrEngine()
        with patch.object(engine, "recognize", return_value=[]) as recognize:
            engine.warmup("en")
        image, language = recognize.call_args.args
        self.assertEqual(image.size, (64, 64))
        self.assertEqual(language, "en")


if __name__ == "__main__":
    unittest.main()
