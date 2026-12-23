"""Read the text on a screen capture and group it into utterances."""
from .duplicates import (
    discard_contained_ocr_regions,
)
from .engine import (
    CJK_TEXT_DETECTION_LIMIT_SIDE_LEN,
    FAST_TEXT_DETECTION_LIMIT_SIDE_LEN,
    PaddleOcrEngine,
    TEXT_DETECTION_BOX_THRESHOLD,
    TEXT_DETECTION_THRESHOLD,
)
from .grouping import (
    group_ocr_regions,
    group_vertical_cjk_regions,
)
from .languages import (
    LTR_LINE_GROUPING_LANGUAGES,
    PADDLE_LANGUAGE_CODES,
    UnsupportedOcrLanguage,
    VERTICAL_CJK_GROUPING_LANGUAGES,
)
from .source_filter import (
    filter_regions_by_source_language,
    is_probably_source_language,
)
from .text import (
    is_web_address,
    normalize_ocr_text_for_translation,
)

__all__ = [
    "CJK_TEXT_DETECTION_LIMIT_SIDE_LEN",
    "FAST_TEXT_DETECTION_LIMIT_SIDE_LEN",
    "LTR_LINE_GROUPING_LANGUAGES",
    "PADDLE_LANGUAGE_CODES",
    "PaddleOcrEngine",
    "TEXT_DETECTION_BOX_THRESHOLD",
    "TEXT_DETECTION_THRESHOLD",
    "UnsupportedOcrLanguage",
    "VERTICAL_CJK_GROUPING_LANGUAGES",
    "discard_contained_ocr_regions",
    "filter_regions_by_source_language",
    "group_ocr_regions",
    "group_vertical_cjk_regions",
    "is_probably_source_language",
    "is_web_address",
    "normalize_ocr_text_for_translation",
]
