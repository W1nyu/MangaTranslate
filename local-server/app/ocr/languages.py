"""Which languages are read, and how their text runs on the page."""
from __future__ import annotations



PADDLE_LANGUAGE_CODES = {
    "en": "en",
    "ko": "korean",
    "ja": "japan",
    "zh": "ch",
    "es": "es",
    "fr": "fr",
    "de": "de",
    "pt": "pt",
    "ru": "ru",
    "vi": "vi",
}

# Mobile PP-OCRv5 models deliberately favor visible-screen responsiveness over
# server-model accuracy. Webtoon use scans a new viewport repeatedly.
PADDLE_RECOGNITION_MODELS = {
    "en": "en_PP-OCRv5_mobile_rec",
    "ko": "korean_PP-OCRv5_mobile_rec",
    "ja": "PP-OCRv5_mobile_rec",
    "zh": "PP-OCRv5_mobile_rec",
    "es": "latin_PP-OCRv5_mobile_rec",
    "fr": "latin_PP-OCRv5_mobile_rec",
    "de": "latin_PP-OCRv5_mobile_rec",
    "pt": "latin_PP-OCRv5_mobile_rec",
    "ru": "eslav_PP-OCRv5_mobile_rec",
    "vi": "latin_PP-OCRv5_mobile_rec",
}

# The grouping heuristic follows top-to-bottom, left-to-right text flow.
LTR_LINE_GROUPING_LANGUAGES = frozenset({"en", "es", "fr", "de", "pt", "ru", "vi"})

# Japanese and Chinese pages may place one character (or short run) per OCR
# box in a vertical column. Korean remains ungrouped here: vertical Korean is
# uncommon and its square glyphs are too easy to mistake for separate labels.
VERTICAL_CJK_GROUPING_LANGUAGES = frozenset({"ja", "zh"})

# Script checks are intentionally conservative.  OCR can return names, sound
# effects, or a one-letter answer, so those ambiguous fragments are kept.  The
# filter only removes text when its script (or a strong Latin-language hint)
# makes it very unlikely to be the source language selected by the user.
LATIN_SOURCE_LANGUAGES = frozenset({"en", "es", "fr", "de", "pt", "vi"})


class UnsupportedOcrLanguage(ValueError):
    pass
