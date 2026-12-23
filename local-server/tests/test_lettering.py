from __future__ import annotations

import base64
import unittest
from io import BytesIO

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from app.lettering import analyze_lettering

BOX = {"x": 140, "y": 120, "width": 160, "height": 36}


def lettered(background: Image.Image, color: str) -> tuple[np.ndarray, dict]:
    """``background`` with one line of capitals, and the box OCR would report."""
    image = background.copy()
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=36)
    left, top, right, bottom = draw.textbbox((150, 120), "HELLO", font=font)
    draw.text((150, 120), "HELLO", font=font, fill=color)
    line = {"x": left - 3, "y": top - 4, "width": right - left + 6, "height": bottom - top + 8}
    return np.asarray(image), {**line, "lines": [line]}


def erased(image: np.ndarray, lettering) -> np.ndarray:
    patch = Image.open(BytesIO(base64.b64decode(lettering.image.split(",", 1)[1])))
    result = Image.fromarray(image)
    result.paste(patch, (int(lettering.x), int(lettering.y)), patch)
    return np.asarray(result).astype(int)


class LetteringTests(unittest.TestCase):
    def assert_erased(self, background: Image.Image, color: str, expected_color: str) -> None:
        image, region = lettered(background, color)
        lettering = analyze_lettering(image, region)
        self.assertIsNotNone(lettering)
        self.assertEqual(lettering.color, expected_color)
        difference = np.abs(erased(image, lettering) - np.asarray(background).astype(int))
        self.assertLessEqual(difference.max(), 12)

    def test_black_letters_leave_a_white_bubble_white(self) -> None:
        self.assert_erased(Image.new("RGB", (440, 280), "white"), "black", "#000000")

    def test_white_letters_leave_black_narration_black(self) -> None:
        self.assert_erased(Image.new("RGB", (440, 280), "black"), "white", "#ffffff")

    def test_a_coloured_gradient_is_kept(self) -> None:
        ramp = np.zeros((280, 440, 3), dtype=np.uint8)
        ramp[..., 0] = 200
        ramp[..., 1] = np.linspace(120, 220, 280).astype(np.uint8)[:, None]
        ramp[..., 2] = 240
        self.assert_erased(Image.fromarray(ramp), "black", "#000000")

    def test_the_bubble_outline_is_not_erased(self) -> None:
        background = Image.new("RGB", (440, 280), "white")
        # Close enough to the text that it lies inside the examined crop.
        ImageDraw.Draw(background).rectangle((140, 112, 290, 165), outline="black", width=3)
        self.assert_erased(background, "black", "#000000")

    def test_the_translation_keeps_inside_the_bubble(self) -> None:
        background = Image.new("RGB", (440, 280), "white")
        ImageDraw.Draw(background).rectangle((120, 90, 310, 190), outline="black", width=3)
        image, region = lettered(background, "black")
        left, top, width, height = analyze_lettering(image, region).room
        self.assertLess(left, region["x"])
        self.assertGreater(left, 120)
        self.assertLess(left + width, 310)
        self.assertGreater(top, 90)
        self.assertLess(top + height, 190)

    def test_the_new_text_matches_the_height_of_the_capitals(self) -> None:
        image, region = lettered(Image.new("RGB", (440, 280), "white"), "black")
        rows = np.nonzero((image[..., 0] < 128).any(axis=1))[0]
        capital = rows[-1] - rows[0] + 1
        self.assertAlmostEqual(analyze_lettering(image, region).font_size / capital, 1.32, delta=0.12)

    def test_a_box_without_letters_gets_no_replacement(self) -> None:
        self.assertIsNone(analyze_lettering(np.full((280, 440, 3), 255, dtype=np.uint8), dict(BOX)))


if __name__ == "__main__":
    unittest.main()
