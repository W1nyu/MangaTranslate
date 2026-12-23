"""Drop OCR regions that repeat part of a larger one."""
from __future__ import annotations

import math

from .text import comparison_region_text, normalized_region_text


# A detector sometimes returns a tight word/line polygon in addition to the
# already-grouped box for its complete speech bubble.  Suppress the smaller
# target only when its text and geometry both prove that it is contained in the
# larger one; close but distinct bubbles must remain independent.
CONTAINED_REGION_OVERLAP_RATIO = 0.85

# Geometry-only suppression is a last resort for OCR fragments whose glyphs
# differ from the complete line. Keep it stricter than text+geometry matching.
FUZZY_CONTAINED_REGION_OVERLAP_RATIO = 0.95
GEOMETRY_ONLY_MAX_AREA_RATIO = 0.9


def _text_contains_fragment(full_text: str, fragment: str) -> bool:
    """Whether a grouped OCR result includes a whole detected fragment.

    Latin fragments need word boundaries so ``he`` does not accidentally match
    ``the``.  CJK text has no equivalent whitespace boundary, so its normalized
    substring is deliberately retained as a valid containment signal.
    """
    if not full_text or not fragment:
        return False
    start = full_text.find(fragment)
    if start < 0:
        return False
    if not any(character.isascii() and character.isalnum() for character in fragment):
        return True
    before = full_text[start - 1] if start else ""
    end = start + len(fragment)
    after = full_text[end] if end < len(full_text) else ""
    return (not before or not before.isalnum()) and (not after or not after.isalnum())


def _comparison_text_contains(full_text: str, fragment: str) -> bool:
    if not full_text or not fragment or len(full_text) < len(fragment):
        return False
    # Compact Latin comparison keys no longer have word boundaries. Keep the
    # existing protection against tiny fragments such as "he" matching "the".
    if any(character.isascii() and character.isalnum() for character in fragment) and len(fragment) < 3:
        return False
    return fragment in full_text


def _region_box(region: dict[str, float | str]) -> tuple[float, float, float, float] | None:
    try:
        left = float(region["x"])
        top = float(region["y"])
        width = float(region["width"])
        height = float(region["height"])
    except (KeyError, TypeError, ValueError):
        return None
    if width <= 0 or height <= 0 or not all(math.isfinite(value) for value in (left, top, width, height)):
        return None
    return left, top, width, height


def _contained_area_ratio(inner: tuple[float, float, float, float], outer: tuple[float, float, float, float]) -> float:
    inner_left, inner_top, inner_width, inner_height = inner
    outer_left, outer_top, outer_width, outer_height = outer
    overlap_width = max(0.0, min(inner_left + inner_width, outer_left + outer_width) - max(inner_left, outer_left))
    overlap_height = max(0.0, min(inner_top + inner_height, outer_top + outer_height) - max(inner_top, outer_top))
    return (overlap_width * overlap_height) / (inner_width * inner_height)


def _is_contained_duplicate(
    inner_box: tuple[float, float, float, float],
    inner_text: str,
    outer_box: tuple[float, float, float, float],
    outer_text: str,
) -> bool:
    containment = _contained_area_ratio(inner_box, outer_box)
    if containment < CONTAINED_REGION_OVERLAP_RATIO:
        return False
    exact_text_match = inner_text == outer_text or _text_contains_fragment(outer_text, inner_text)
    inner_comparison = comparison_region_text(inner_text)
    outer_comparison = comparison_region_text(outer_text)
    fuzzy_text_match = (
        inner_comparison == outer_comparison
        or _comparison_text_contains(outer_comparison, inner_comparison)
    )
    if exact_text_match or fuzzy_text_match:
        return True
    inner_area = inner_box[2] * inner_box[3]
    outer_area = outer_box[2] * outer_box[3]
    return (
        containment >= FUZZY_CONTAINED_REGION_OVERLAP_RATIO
        and inner_area <= outer_area * GEOMETRY_ONLY_MAX_AREA_RATIO
        # A one/two-character box can be a legitimate nearby caption. Without
        # a reliable text match, geometry alone is not strong enough to erase it.
        and len(inner_comparison) >= 3
    )


def discard_contained_ocr_regions(regions: list[dict[str, float | str]]) -> list[dict[str, float | str]]:
    """Keep only the complete target when an OCR result duplicates part of it.

    Grouping can leave both ``A complete sentence`` and a tight box containing
    ``complete sentence``.  The latter must not be sent to the translation
    provider or rendered as a second patch.  Text containment *and* at least
    85% geometric containment are required, preventing repeated dialogue in a
    nearby bubble from being removed merely because it uses the same phrase.
    """
    kept: list[dict[str, float | str]] = []
    normalized = [normalized_region_text(region.get("text", "")) for region in regions]
    boxes = [_region_box(region) for region in regions]

    for index, region in enumerate(regions):
        inner_text = normalized[index]
        inner_box = boxes[index]
        if not inner_text or inner_box is None:
            kept.append(region)
            continue

        inner_area = inner_box[2] * inner_box[3]
        duplicate = False
        for other_index, other in enumerate(regions):
            if other_index == index:
                continue
            outer_text = normalized[other_index]
            outer_box = boxes[other_index]
            if not outer_text or outer_box is None:
                continue
            outer_area = outer_box[2] * outer_box[3]
            inner_comparison = comparison_region_text(inner_text)
            outer_comparison = comparison_region_text(outer_text)
            if inner_text == outer_text or inner_comparison == outer_comparison:
                # Equal text is only a duplicate when the competing box is at
                # least as large. On an exact area tie, keep the earliest OCR
                # result deterministically instead of allowing both to remove
                # one another.
                if outer_area < inner_area or (outer_area == inner_area and other_index > index):
                    continue
            elif not _is_contained_duplicate(inner_box, inner_text, outer_box, outer_text):
                continue
            if _is_contained_duplicate(inner_box, inner_text, outer_box, outer_text):
                duplicate = True
                break
        if not duplicate:
            kept.append(region)
    return kept
