"""Take the original lettering out of a bubble and describe how it was set.

A translation reads like a published edition only if nothing shows that it was
put there afterwards. So instead of a box over the bubble, the page gets a
small transparent image that repaints just the glyph pixels in the colour the
bubble has around them, plus the colour and size the new text should be set in.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
from io import BytesIO
from typing import Any, Sequence

import cv2  # installed with paddleocr
import numpy as np
from PIL import Image


# Largest channel difference from the surrounding colour that is still bubble.
FILL_DIFFERENCE = 60
# Smallest difference that counts as lettering, its outline, or its glow: lower
# on an even bubble, where a leftover glow would show, than over artwork.
MIN_INK_DIFFERENCE = 9
MAX_INK_DIFFERENCE = 24
# Hangul fills its em box more than Latin capitals fill theirs. This makes the
# two look equally large.
HANGUL_SIZE_PER_CAPITAL = 1.32
# How far past the original text the translation may spread, in line heights.
MAX_ROOM_LINES = 1.5


@dataclass(frozen=True)
class Lettering:
    """What replaces one utterance; every length is in capture pixels."""

    image: str
    x: float
    y: float
    width: float
    height: float
    color: str
    font_size: float
    room: tuple[float, float, float, float]


def _box(value: Any, width: int, height: int, pad: int = 0) -> tuple[int, int, int, int]:
    left = max(0, int(np.floor(float(value["x"]))) - pad)
    top = max(0, int(np.floor(float(value["y"]))) - pad)
    right = min(width, int(np.ceil(float(value["x"]) + float(value["width"]))) + pad)
    bottom = min(height, int(np.ceil(float(value["y"]) + float(value["height"]))) + pad)
    return left, top, right, bottom


def _difference(pixels: np.ndarray, reference: np.ndarray) -> np.ndarray:
    return np.abs(pixels - reference).max(axis=2)


def _smooth_fill(pixels: np.ndarray, usable: np.ndarray, sigma: float, fallback: np.ndarray) -> np.ndarray:
    """The bubble colour at every pixel, averaged from the usable ones nearby."""
    # The result is smooth by construction, so a quarter of the pixels carry it.
    height, width = usable.shape
    step = max(1, int(sigma // 3))
    size = (max(1, width // step), max(1, height // step))
    weight = cv2.resize(usable.astype(np.float32), size, interpolation=cv2.INTER_AREA)
    colour = cv2.resize(pixels * usable[..., None].astype(np.float32), size, interpolation=cv2.INTER_AREA)
    blur = max(0.8, sigma / step)
    weight = cv2.GaussianBlur(weight, (0, 0), blur)[..., None]
    colour = cv2.GaussianBlur(colour, (0, 0), blur)
    filled = (colour + fallback * 0.002) / (weight + 0.002)
    return cv2.resize(filled, (width, height), interpolation=cv2.INTER_LINEAR)


def _free_run(fill: np.ndarray) -> int:
    """How many lines, counting outward from the text, are still bubble."""
    blocked = np.nonzero(fill < 0.85)[0]
    return int(blocked[0]) if blocked.size else int(fill.size)


def _room(
    pixels: np.ndarray, box: tuple[int, int, int, int], surround: np.ndarray, reach: int
) -> tuple[float, float, float, float]:
    """The text box, widened evenly by half of what the bubble leaves free."""
    height, width = pixels.shape[:2]
    left, top, right, bottom = box

    def run(window: np.ndarray, axis: int, outward: bool) -> int:
        if not window.size:
            return 0
        fill = (_difference(window.astype(np.float32), surround) <= FILL_DIFFERENCE).mean(axis=axis)
        return _free_run(fill if outward else fill[::-1])

    across = min(
        run(pixels[top:bottom, max(0, left - reach):left], 0, False),
        run(pixels[top:bottom, right:min(width, right + reach)], 0, True),
    ) / 2
    down = min(
        run(pixels[max(0, top - reach):top, left:right], 1, False),
        run(pixels[bottom:min(height, bottom + reach), left:right], 1, True),
    ) / 2
    return left - across, top - down, right - left + 2 * across, bottom - top + 2 * down


def _capital_height(core: np.ndarray, lines: list[tuple[int, int, int, int]]) -> float | None:
    heights = []
    for left, top, right, bottom in lines:
        rows = core[top:bottom, left:right].sum(axis=1)
        if not rows.size or not rows.max():
            continue
        # A comma or a quote mark reaches past the capitals on a few pixels only.
        inked = np.nonzero(rows >= rows.max() * 0.2)[0]
        heights.append(inked[-1] - inked[0] + 1)
    return float(np.median(heights)) if heights else None


def analyze_lettering(rgb: np.ndarray, region: Any) -> Lettering | None:
    """Build the replacement for one OCR region of an RGB capture."""
    height, width = rgb.shape[:2]
    boxes = [_box(line, width, height) for line in region.get("lines") or [region]]
    boxes = [box for box in boxes if box[2] - box[0] >= 2 and box[3] - box[1] >= 2]
    if not boxes:
        return None
    # A vertical column is as wide as its glyphs are tall.
    line_height = float(np.median([min(right - left, bottom - top) for left, top, right, bottom in boxes]))
    pad = max(4, round(line_height * 0.45))
    outer = _box(region, width, height, pad)
    left, top, right, bottom = outer
    pixels = rgb[top:bottom, left:right].astype(np.float32)
    lines = [(l - left, t - top, r - left, b - top) for l, t, r, b in boxes]

    text = np.zeros(pixels.shape[:2], dtype=bool)
    for l, t, r, b in lines:
        text[t:b, l:r] = True
    ring = cv2.dilate(text.astype(np.uint8), np.ones((2 * (pad // 2) + 1,) * 2, np.uint8)).astype(bool) & ~text
    if not ring.any():
        return None
    surround = np.median(pixels[ring], axis=0)
    unevenness = float(np.percentile(_difference(pixels[ring][None], surround), 60))
    ink_difference = float(np.clip(MIN_INK_DIFFERENCE + 2 * unevenness, MIN_INK_DIFFERENCE, MAX_INK_DIFFERENCE))

    # First guess the fill from outside the text, find the ink against it, then
    # refine the fill with everything between the letters.
    outside = ~text & (_difference(pixels, surround) <= FILL_DIFFERENCE)
    fill = _smooth_fill(pixels, outside, line_height, surround)
    ink = _difference(pixels, fill) > ink_difference
    clear = ~cv2.dilate(ink.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    fill = _smooth_fill(pixels, clear, max(3.0, line_height * 0.3), surround)
    difference = _difference(pixels, fill)
    ink = difference > ink_difference

    # The bubble's outline and the artwork behind it are ink too. They reach the
    # edge of the crop or lie outside the lines, and must stay.
    count, labels, stats, _ = cv2.connectedComponentsWithStats(ink.astype(np.uint8), connectivity=8)
    inside = np.bincount(labels[text], minlength=count)
    area = stats[:, cv2.CC_STAT_AREA]
    box_height, box_width = ink.shape
    at_edge = (
        (stats[:, cv2.CC_STAT_LEFT] == 0)
        | (stats[:, cv2.CC_STAT_TOP] == 0)
        | (stats[:, cv2.CC_STAT_LEFT] + stats[:, cv2.CC_STAT_WIDTH] == box_width)
        | (stats[:, cv2.CC_STAT_TOP] + stats[:, cv2.CC_STAT_HEIGHT] == box_height)
    )
    keep = (inside >= area * 0.3) & ~at_edge
    keep[0] = False
    glyphs = keep[labels]
    # Lettering that touches the outline can only be told apart by the lines.
    glyphs |= (at_edge & (inside >= area * 0.6))[labels] & text & ink
    if not glyphs.any():
        return None

    strength = difference[glyphs]
    core = glyphs & (difference >= np.percentile(strength, 90) * 0.8)
    color = np.median(pixels[core], axis=0)
    capital = _capital_height(core, lines) or line_height * 0.7
    capital = float(np.clip(capital, line_height * 0.4, line_height))

    # A soft rim blends what is left of a glow into the bubble. The outline of
    # the bubble must not fade with it.
    grow = max(1, round(line_height * 0.06))
    alpha = cv2.dilate(glyphs.astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * grow + 1,) * 2))
    alpha = np.maximum(alpha, cv2.GaussianBlur(cv2.dilate(alpha, np.ones((3, 3), np.uint8)), (0, 0), grow))
    alpha[cv2.dilate((ink & ~glyphs & ~text).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)] = 0
    patch = np.dstack([np.clip(fill + 0.5, 0, 255).astype(np.uint8), alpha])
    buffer = BytesIO()
    Image.fromarray(patch, "RGBA").save(buffer, "WEBP", quality=88, method=0, alpha_quality=60)

    return Lettering(
        image="data:image/webp;base64," + base64.b64encode(buffer.getvalue()).decode("ascii"),
        x=float(left),
        y=float(top),
        width=float(right - left),
        height=float(bottom - top),
        color="#%02x%02x%02x" % tuple(int(round(channel)) for channel in color),
        font_size=round(capital * HANGUL_SIZE_PER_CAPITAL, 1),
        room=_room(rgb, _box(region, width, height), surround, round(line_height * MAX_ROOM_LINES)),
    )


def analyze_all(rgb: np.ndarray, regions: Sequence[Any]) -> list[Lettering | None]:
    return [analyze_lettering(rgb, region) for region in regions]
