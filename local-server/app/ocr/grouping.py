"""Join OCR lines into the utterance a reader would see."""
from __future__ import annotations

import math
from statistics import median
from typing import Any


# Lines of one bubble share its fill: on real captures their backgrounds differ
# by up to 33 of 255, and a shop sign right above a bubble by 216.
MAX_BACKGROUND_DIFFERENCE = 96


def _on_different_backgrounds(first: dict[str, Any], second: dict[str, Any]) -> bool:
    """Whether two lines are set on clearly different colours.

    Geometry alone cannot tell a sign from the bubble it nearly touches. A line
    without one clear background never counts as different, so an uncertain
    case still joins.
    """
    one, other = first.get("background"), second.get("background")
    if one is None or other is None:
        return False
    return max(abs(a - b) for a, b in zip(one, other)) > MAX_BACKGROUND_DIFFERENCE


def _same_visual_line_score(
    first: dict[str, float | str], second: dict[str, float | str]
) -> float | None:
    """Return a score when Paddle split one visible line into adjacent boxes.

    Paddle's detector normally returns one region per text line, but comic
    lettering can make it split the final word (or a bold word) into a second
    region on the *same* baseline.  Treating those pieces as separate stacked
    lines leaves an orphan such as ``THE`` outside of its speech bubble.  This
    helper is intentionally much stricter horizontally than the vertical
    bubble grouping below, so two side-by-side bubbles are still separate.
    """
    first_x = float(first["x"])
    first_y = float(first["y"])
    first_width = float(first["width"])
    first_height = float(first["height"])
    second_x = float(second["x"])
    second_y = float(second["y"])
    second_width = float(second["width"])
    second_height = float(second["height"])

    first_center_y = first_y + first_height / 2
    second_center_y = second_y + second_height / 2
    line_height = max(first_height, second_height)
    center_distance = abs(second_center_y - first_center_y)
    # OCR polygons from the same printed line can be a few pixels taller or
    # lower than one another.  Do not let vertically neighbouring lines pass
    # this test, however.
    if center_distance > max(3.0, 0.52 * min(first_height, second_height)):
        return None

    if first_x <= second_x:
        left_x, left_width = first_x, first_width
        right_x = second_x
    else:
        left_x, left_width = second_x, second_width
        right_x = first_x
    horizontal_gap = right_x - (left_x + left_width)
    narrow_width = min(first_width, second_width)
    # A small polygon overlap is normal.  A broad overlap is almost always a
    # duplicate/decorative region rather than the next words in reading order.
    if horizontal_gap < -0.22 * narrow_width:
        return None
    max_horizontal_gap = max(12.0, 1.5 * line_height)
    if horizontal_gap > max_horizontal_gap:
        return None

    return max(0.0, horizontal_gap) / max_horizontal_gap + center_distance / max(3.0, line_height)


def _merge_same_visual_line_fragments(
    lines: list[dict[str, float | str | int]],
) -> list[dict[str, float | str | int]]:
    """Join adjacent OCR fragments which belong to one printed line.

    This is done before vertical grouping because a split line otherwise gives
    the greedy stacker two competing "last" lines.  Components are used rather
    than Paddle's result order: detector results are not guaranteed to be
    emitted left-to-right.
    """
    if len(lines) < 2:
        return lines

    parents = list(range(len(lines)))

    def find(index: int) -> int:
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    def union(first_index: int, second_index: int) -> None:
        first_root = find(first_index)
        second_root = find(second_index)
        if first_root != second_root:
            parents[second_root] = first_root

    for first_index, first in enumerate(lines):
        for second_index in range(first_index + 1, len(lines)):
            second = lines[second_index]
            if not _on_different_backgrounds(first, second) and _same_visual_line_score(first, second) is not None:
                union(first_index, second_index)

    components: dict[int, list[dict[str, float | str | int]]] = {}
    for index, line in enumerate(lines):
        components.setdefault(find(index), []).append(line)

    merged: list[dict[str, float | str | int]] = []
    for members in components.values():
        if len(members) == 1:
            merged.append(members[0])
            continue
        members.sort(
            key=lambda member: (
                float(member["x"]),
                float(member["y"]),
                int(member["original_index"]),
            )
        )
        left = min(float(member["x"]) for member in members)
        top = min(float(member["y"]) for member in members)
        right = max(float(member["x"]) + float(member["width"]) for member in members)
        bottom = max(float(member["y"]) + float(member["height"]) for member in members)
        total_area = sum(float(member["width"]) * float(member["height"]) for member in members)
        confidence = sum(
            float(member["confidence"]) * float(member["width"]) * float(member["height"])
            for member in members
        ) / total_area
        merged.append(
            {
                "x": left,
                "y": top,
                "width": right - left,
                "height": bottom - top,
                "text": " ".join(str(member["text"]) for member in members),
                "confidence": confidence,
                "original_index": min(int(member["original_index"]) for member in members),
                "background": next(
                    (member["background"] for member in members if member["background"] is not None), None
                ),
            }
        )

    return merged


def _stacked_line_score(previous: dict[str, float | str], current: dict[str, float | str]) -> float | None:
    """Return a smaller-is-better score when two OCR boxes look like stacked LTR lines.

    PaddleOCR detects text *lines*, not speech-bubble contours. This deliberately
    conservative geometric test joins only lines that are vertically adjacent and
    horizontally related, which handles wrapped English dialogue without making a
    full page of nearby captions into one hover target.
    """
    previous_x = float(previous["x"])
    previous_y = float(previous["y"])
    previous_width = float(previous["width"])
    previous_height = float(previous["height"])
    current_x = float(current["x"])
    current_y = float(current["y"])
    current_width = float(current["width"])
    current_height = float(current["height"])

    previous_bottom = previous_y + previous_height
    vertical_gap = current_y - previous_bottom
    line_height = max(previous_height, current_height)
    # Text lines in one English bubble normally have a much smaller separation
    # than their height. The 8px floor keeps small-font viewport captures usable.
    # Comic bubbles can use generous leading, especially around a short
    # centered line. A 1.9x limit keeps deliberately spaced dialogue together;
    # horizontal alignment still prevents a nearby caption/bubble from being
    # absorbed into the same translation target.
    max_vertical_gap = max(8.0, 1.9 * line_height)
    allowed_overlap = 0.25 * min(previous_height, current_height)
    if vertical_gap < -allowed_overlap or vertical_gap > max_vertical_gap:
        return None

    previous_right = previous_x + previous_width
    current_right = current_x + current_width
    horizontal_overlap = max(0.0, min(previous_right, current_right) - max(previous_x, current_x))
    narrow_width = min(previous_width, current_width)
    overlap_ratio = horizontal_overlap / narrow_width
    previous_center = previous_x + previous_width / 2
    current_center = current_x + current_width / 2
    center_distance = abs(current_center - previous_center)
    # A shorter wrapped line may be left-aligned or centred beneath a long line,
    # so permit either useful horizontal overlap or a modest centre displacement.
    max_center_distance = max(1.75 * line_height, 0.65 * max(previous_width, current_width))
    if overlap_ratio < 0.22 and center_distance > max_center_distance:
        return None

    # Prefer the closest prior line if more than one bubble is geometrically
    # plausible. The group index is used as a deterministic tie-breaker below.
    vertical_score = max(0.0, vertical_gap) / max_vertical_gap
    alignment_score = center_distance / max_center_distance
    return vertical_score + alignment_score - min(1.0, overlap_ratio) * 0.18


def _horizontal_gap(first: dict[str, float | str | int], second: dict[str, float | str | int]) -> float:
    """Distance between two boxes on the x-axis; negative means overlap."""
    first_left = float(first["x"])
    first_right = first_left + float(first["width"])
    second_left = float(second["x"])
    second_right = second_left + float(second["width"])
    return max(first_left, second_left) - min(first_right, second_right)


def _horizontally_related(
    first: dict[str, float | str | int], second: dict[str, float | str | int]
) -> float | None:
    """Return a score only for two boxes plausibly in the same bubble flow."""
    first_x = float(first["x"])
    first_width = float(first["width"])
    first_height = float(first["height"])
    second_x = float(second["x"])
    second_width = float(second["width"])
    second_height = float(second["height"])

    first_right = first_x + first_width
    second_right = second_x + second_width
    overlap = max(0.0, min(first_right, second_right) - max(first_x, second_x))
    overlap_ratio = overlap / min(first_width, second_width)
    gap = _horizontal_gap(first, second)
    center_distance = abs((first_x + first_width / 2) - (second_x + second_width / 2))
    max_width = max(first_width, second_width)
    near_touch = max(4.0, 0.35 * max(first_height, second_height))

    # Meaningful overlap is the normal wrapped-line case.  A short, offset
    # line can also touch its neighbour at an edge (common in hand-lettered
    # bubbles), but then its centre must still be within roughly one line's
    # width.  This rejects a caption/bubble sitting to the side.
    if overlap_ratio >= 0.08:
        return center_distance / max_width - min(1.0, overlap_ratio) * 0.1
    if gap <= near_touch and center_distance <= 1.05 * max_width:
        return gap / near_touch + center_distance / (1.05 * max_width)
    return None


def _interleaved_row_score(group: dict[str, Any], candidate: dict[str, float | str | int]) -> float | None:
    """Score an isolated row skipped between two rows of an existing group.

    A greedy top-to-bottom stack can legitimately add the first and third rows
    of one bubble while rejecting a very offset middle row.  Once both
    enclosing rows exist, their geometry is stronger evidence than either
    direct greedy comparison.  We only repair a *single* skipped visual row,
    require an enclosing row above and below, and retain both a horizontal
    group guard and a neighbouring-row guard to avoid absorbing nearby
    bubbles.
    """
    members: list[dict[str, float | str | int]] = group["lines"]
    candidate_center_y = float(candidate["y"]) + float(candidate["height"]) / 2
    above = [
        member
        for member in members
        if float(member["y"]) + float(member["height"]) / 2 < candidate_center_y
    ]
    below = [
        member
        for member in members
        if float(member["y"]) + float(member["height"]) / 2 > candidate_center_y
    ]
    if not above or not below:
        return None

    nearest_above = max(above, key=lambda member: float(member["y"]) + float(member["height"]) / 2)
    nearest_below = min(below, key=lambda member: float(member["y"]) + float(member["height"]) / 2)
    above_center_y = float(nearest_above["y"]) + float(nearest_above["height"]) / 2
    below_center_y = float(nearest_below["y"]) + float(nearest_below["height"]) / 2
    max_step = max(
        10.0,
        2.5
        * max(
            float(candidate["height"]),
            float(nearest_above["height"]),
            float(nearest_below["height"]),
        ),
    )
    above_distance = candidate_center_y - above_center_y
    below_distance = below_center_y - candidate_center_y
    if above_distance > max_step or below_distance > max_step:
        return None

    group_left = min(float(member["x"]) for member in members)
    group_right = max(float(member["x"]) + float(member["width"]) for member in members)
    group_height = max(float(member["height"]) for member in members)
    group_box: dict[str, float | str | int] = {
        "x": group_left,
        "y": min(float(member["y"]) for member in members),
        "width": group_right - group_left,
        "height": group_height,
        "text": "",
        "confidence": 1.0,
        "original_index": -1,
    }
    group_alignment = _horizontally_related(group_box, candidate)
    neighbour_alignment = min(
        (
            score
            for score in (
                _horizontally_related(nearest_above, candidate),
                _horizontally_related(nearest_below, candidate),
            )
            if score is not None
        ),
        default=None,
    )
    if group_alignment is None or neighbour_alignment is None:
        return None

    return (
        above_distance / max_step
        + below_distance / max_step
        + group_alignment
        + neighbour_alignment
    )


def _merge_interleaved_rows(groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Repair a single visual row that greedy line stacking skipped.

    The loop is intentionally narrow: it only moves a one-row group into a
    multi-row group that encloses it vertically.  That preserves separate
    speech bubbles/captions even when their boxes are nearby.
    """
    while True:
        candidates: list[tuple[float, int, int]] = []
        for candidate_index, candidate_group in enumerate(groups):
            candidate_lines: list[dict[str, float | str | int]] = candidate_group["lines"]
            if len(candidate_lines) != 1:
                continue
            candidate = candidate_lines[0]
            for target_index, target_group in enumerate(groups):
                if target_index == candidate_index or len(target_group["lines"]) < 2:
                    continue
                if _on_different_backgrounds(target_group["last"], candidate):
                    continue
                score = _interleaved_row_score(target_group, candidate)
                if score is not None:
                    candidates.append((score, target_index, candidate_index))
        if not candidates:
            return groups

        _, target_index, candidate_index = min(candidates, key=lambda candidate: candidate)
        target = groups[target_index]
        target["lines"].extend(groups[candidate_index]["lines"])
        target["last"] = max(
            target["lines"],
            key=lambda line: (
                float(line["y"]),
                float(line["x"]),
                int(line["original_index"]),
            ),
        )
        del groups[candidate_index]


# The lowered detector thresholds also pick up strokes of artwork, which the
# recognizer reads as a stray "-" or "Y" at low confidence. Such a fragment
# must not take part in grouping: placed between two bubbles it bridged them
# into one region, which then looked clipped and dropped *both* bubbles. A real
# wrapped line has more characters or a confident read, so it still joins.
NOISE_FRAGMENT_MAX_CHARACTERS = 2
NOISE_FRAGMENT_MAX_CONFIDENCE = 0.5
# A hand-drawn sound effect is read as a few unlikely letters several times the
# size of the dialogue.
SOUND_EFFECT_MAX_CHARACTERS = 4
SOUND_EFFECT_MAX_CONFIDENCE = 0.75
SOUND_EFFECT_MIN_HEIGHT_RATIO = 2.5


def _is_noise_fragment(text: str, confidence: float) -> bool:
    characters = sum(1 for character in text if character.isalnum())
    return characters <= NOISE_FRAGMENT_MAX_CHARACTERS and confidence < NOISE_FRAGMENT_MAX_CONFIDENCE


def _is_sound_effect(line: dict[str, float | str | int], dialogue_height: float) -> bool:
    characters = sum(1 for character in str(line["text"]) if character.isalnum())
    return (
        characters <= SOUND_EFFECT_MAX_CHARACTERS
        and float(line["confidence"]) < SOUND_EFFECT_MAX_CONFIDENCE
        and float(line["height"]) >= dialogue_height * SOUND_EFFECT_MIN_HEIGHT_RATIO
    )


def group_ocr_regions(regions: list[dict[str, float | str]]) -> list[dict[str, float | str]]:
    """Merge nearby OCR text lines into conservative speech-bubble-sized regions.

    Returned regions retain the existing API shape. Their text is ordered top to
    bottom (and then left to right) and joined with spaces so the translation
    model receives one continuous wrapped utterance. The bounding box encloses every
    member line; confidence is an area-weighted mean, rather than discarding a
    slightly lower-confidence line before it can join its bubble.

    A line may carry the ``background`` colour it is set on, or None. Lines on
    clearly different backgrounds are never joined.
    """
    lines: list[dict[str, float | str | int]] = []
    for original_index, region in enumerate(regions):
        try:
            x = float(region["x"])
            y = float(region["y"])
            width = float(region["width"])
            height = float(region["height"])
            confidence = float(region["confidence"])
        except (KeyError, TypeError, ValueError):
            continue
        text = " ".join(str(region.get("text", "")).split())
        if (
            not text
            or width <= 0
            or height <= 0
            or not all(math.isfinite(value) for value in (x, y, width, height, confidence))
        ):
            continue
        if _is_noise_fragment(text, confidence):
            continue
        lines.append(
            {
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "text": text,
                "confidence": confidence,
                "original_index": original_index,
                "background": region.get("background"),
            }
        )

    sure = [float(line["height"]) for line in lines if float(line["confidence"]) >= SOUND_EFFECT_MAX_CONFIDENCE]
    if sure:
        dialogue_height = median(sure)
        lines = [line for line in lines if not _is_sound_effect(line, dialogue_height)]

    # First reconstruct one visual line if detector geometry split it into
    # pieces.  This is crucial for a wrapped sentence such as
    # "THE ENTRANCE TO" + "THE": the two pieces share a baseline, not a
    # vertical relationship, and therefore cannot be fixed by the stacker.
    lines = _merge_same_visual_line_fragments(lines)
    lines.sort(key=lambda line: (float(line["y"]), float(line["x"]), int(line["original_index"])))
    groups: list[dict[str, Any]] = []
    for line in lines:
        candidates: list[tuple[float, int]] = []
        for group_index, group in enumerate(groups):
            if _on_different_backgrounds(group["last"], line):
                continue
            score = _stacked_line_score(group["last"], line)
            if score is not None:
                candidates.append((score, group_index))
        if candidates:
            _, group_index = min(candidates, key=lambda candidate: (candidate[0], candidate[1]))
            group = groups[group_index]
            group["lines"].append(line)
            group["last"] = line
        else:
            groups.append({"lines": [line], "last": line})

    groups = _merge_interleaved_rows(groups)
    grouped: list[dict[str, float | str]] = []
    for group in groups:
        members: list[dict[str, float | str | int]] = sorted(
            group["lines"],
            key=lambda member: (
                float(member["y"]),
                float(member["x"]),
                int(member["original_index"]),
            ),
        )
        left = min(float(member["x"]) for member in members)
        top = min(float(member["y"]) for member in members)
        right = max(float(member["x"]) + float(member["width"]) for member in members)
        bottom = max(float(member["y"]) + float(member["height"]) for member in members)
        total_area = sum(float(member["width"]) * float(member["height"]) for member in members)
        confidence = (
            sum(
                float(member["confidence"]) * float(member["width"]) * float(member["height"])
                for member in members
            )
            / total_area
        )
        grouped.append(
            {
                "x": left,
                "y": top,
                "width": right - left,
                "height": bottom - top,
                "text": " ".join(str(member["text"]) for member in members),
                "confidence": confidence,
                "lines": [{key: float(member[key]) for key in ("x", "y", "width", "height")} for member in members],
            }
        )
    return grouped


def group_vertical_cjk_regions(regions: list[dict[str, float | str]]) -> list[dict[str, float | str]]:
    """Merge tightly stacked Japanese/Chinese OCR boxes in one vertical column.

    Horizontal CJK labels deliberately pass through unchanged. A candidate has
    to be clearly taller than it is wide, align with the previous column box,
    and be separated by only a small gap; this avoids joining two independent
    bubbles that happen to be above/below one another.
    """
    vertical: list[dict[str, float | str | int]] = []
    passthrough: list[dict[str, float | str]] = []
    for original_index, region in enumerate(regions):
        try:
            x = float(region["x"])
            y = float(region["y"])
            width = float(region["width"])
            height = float(region["height"])
            confidence = float(region["confidence"])
        except (KeyError, TypeError, ValueError):
            continue
        text = "".join(str(region.get("text", "")).split())
        if (
            not text
            or width <= 0
            or height <= 0
            or not all(math.isfinite(value) for value in (x, y, width, height, confidence))
        ):
            continue
        line: dict[str, float | str | int] = {
            "x": x,
            "y": y,
            "width": width,
            "height": height,
            "text": text,
            "confidence": confidence,
            "original_index": original_index,
        }
        if height >= width * 1.15:
            vertical.append(line)
        else:
            passthrough.append({key: value for key, value in line.items() if key != "original_index"})

    vertical.sort(key=lambda line: (-float(line["x"]) - float(line["width"]) / 2, float(line["y"]), int(line["original_index"])))
    columns: list[list[dict[str, float | str | int]]] = []
    for line in vertical:
        line_center = float(line["x"]) + float(line["width"]) / 2
        matches: list[tuple[float, list[dict[str, float | str | int]]]] = []
        for column in columns:
            last = column[-1]
            last_center = float(last["x"]) + float(last["width"]) / 2
            center_delta = abs(line_center - last_center)
            width_scale = max(float(line["width"]), float(last["width"]))
            gap = float(line["y"]) - (float(last["y"]) + float(last["height"]))
            if center_delta > max(6.0, width_scale * 0.65):
                continue
            if gap < -min(float(line["height"]), float(last["height"])) * 0.35:
                continue
            if gap > max(36.0, width_scale * 3.0, float(last["height"]) * 1.15):
                continue
            matches.append((center_delta + max(0.0, gap), column))
        if matches:
            _, column = min(matches, key=lambda match: match[0])
            column.append(line)
        else:
            columns.append([line])

    grouped = list(passthrough)
    for column in columns:
        members = sorted(column, key=lambda member: (float(member["y"]), int(member["original_index"])))
        left = min(float(member["x"]) for member in members)
        top = min(float(member["y"]) for member in members)
        right = max(float(member["x"]) + float(member["width"]) for member in members)
        bottom = max(float(member["y"]) + float(member["height"]) for member in members)
        total_area = sum(float(member["width"]) * float(member["height"]) for member in members)
        confidence = sum(
            float(member["confidence"]) * float(member["width"]) * float(member["height"])
            for member in members
        ) / total_area
        grouped.append({
            "x": left,
            "y": top,
            "width": right - left,
            "height": bottom - top,
            "text": "".join(str(member["text"]) for member in members),
            "confidence": confidence,
        })
    return sorted(grouped, key=lambda item: (float(item["y"]), float(item["x"])))
