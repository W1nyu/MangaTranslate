"""Keep only text written in the language the reader is translating from."""
from __future__ import annotations

import re
import unicodedata
from collections import Counter

from .languages import LATIN_SOURCE_LANGUAGES, PADDLE_LANGUAGE_CODES


_LATIN_LANGUAGE_HINTS = {
    "en": frozenset({"the", "and", "you", "your", "this", "that", "what", "with", "hello", "thanks", "please", "don't", "can't", "i'm", "you're"}),
    "es": frozenset({"hola", "gracias", "cómo", "como", "estás", "estoy", "quiero", "porque", "pero", "para", "usted", "ustedes", "qué"}),
    "fr": frozenset({"bonjour", "merci", "je", "suis", "pas", "avec", "pourquoi", "comment", "vous", "nous", "dans", "j'ai"}),
    "de": frozenset({"hallo", "danke", "nicht", "ich", "und", "ist", "das", "wie", "was", "aber", "bitte", "mein"}),
    "pt": frozenset({"olá", "obrigado", "obrigada", "não", "você", "voce", "estou", "porque", "quero", "para", "com", "fazer"}),
    "vi": frozenset({"xin", "chào", "tôi", "bạn", "không", "được", "của", "với", "một", "này", "là", "biết"}),
}
_LATIN_LANGUAGE_MARKERS = {
    "es": frozenset({"ñ", "¿", "¡"}),
    "fr": frozenset({"à", "œ", "ë", "ï", "ÿ"}),
    "de": frozenset({"ä", "ö", "ü", "ß"}),
    "pt": frozenset({"ã", "õ"}),
    "vi": frozenset({"ă", "đ", "ê", "ơ", "ư"}),
}


def _letter_script(character: str) -> str | None:
    """Return a broad Unicode script bucket for a letter-like character."""
    codepoint = ord(character)
    if not unicodedata.category(character).startswith("L"):
        return None
    if (
        0x1100 <= codepoint <= 0x11FF
        or 0x3130 <= codepoint <= 0x318F
        or 0xA960 <= codepoint <= 0xA97F
        or 0xAC00 <= codepoint <= 0xD7FF
        or 0xFFA0 <= codepoint <= 0xFFDC
    ):
        return "hangul"
    if 0x3040 <= codepoint <= 0x309F:
        return "hiragana"
    if 0x30A0 <= codepoint <= 0x30FF or 0x31F0 <= codepoint <= 0x31FF or 0xFF66 <= codepoint <= 0xFF9D:
        return "katakana"
    if (
        0x3400 <= codepoint <= 0x4DBF
        or 0x4E00 <= codepoint <= 0x9FFF
        or 0xF900 <= codepoint <= 0xFAFF
        or 0x20000 <= codepoint <= 0x2EBEF
        or codepoint in {0x3005, 0x3007}
    ):
        return "han"
    if 0x3100 <= codepoint <= 0x312F or 0x31A0 <= codepoint <= 0x31BF:
        return "bopomofo"
    if 0x0400 <= codepoint <= 0x052F or 0x2DE0 <= codepoint <= 0x2DFF or 0xA640 <= codepoint <= 0xA69F:
        return "cyrillic"
    if (
        0x0041 <= codepoint <= 0x024F
        or 0x1E00 <= codepoint <= 0x1EFF
        or 0x2C60 <= codepoint <= 0x2C7F
        or 0xA720 <= codepoint <= 0xA7FF
        or 0xAB30 <= codepoint <= 0xAB6F
        or 0xFF21 <= codepoint <= 0xFF5A
    ):
        return "latin"
    return "other"


def _script_counts(text: str) -> Counter[str]:
    counts: Counter[str] = Counter()
    for character in unicodedata.normalize("NFC", text):
        script = _letter_script(character)
        if script:
            counts[script] += 1
    return counts


def _clearly_detected_latin_language(text: str) -> str | None:
    """Return a Latin language only for sufficiently strong local evidence.

    This is deliberately not a general language detector: among English,
    Spanish, French, German, Portuguese, and Vietnamese, short dialogue and
    names are too ambiguous.  A result is returned only when multiple words or
    distinctive glyphs agree, which lets callers reject clear mismatches without
    dropping valid comic text.
    """
    normalized = unicodedata.normalize("NFC", text).casefold()
    words = re.findall(r"[^\W\d_]+(?:['’][^\W\d_]+)*", normalized, flags=re.UNICODE)
    latin_letters = sum(1 for character in normalized if _letter_script(character) == "latin")
    if latin_letters < 6 or len(words) < 2:
        return None

    scores: Counter[str] = Counter()
    for language, hints in _LATIN_LANGUAGE_HINTS.items():
        scores[language] += sum(3 for word in words if word in hints)
    for language, markers in _LATIN_LANGUAGE_MARKERS.items():
        scores[language] += sum(4 for character in normalized if character in markers)

    best_language, best_score = max(scores.items(), key=lambda item: item[1])
    runner_up_score = max(score for language, score in scores.items() if language != best_language)
    if best_score >= 6 and best_score >= runner_up_score + 3:
        return best_language
    return None


def _foreign_script_dominates(expected_letters: int, all_letters: int) -> bool:
    foreign_letters = all_letters - expected_letters
    # Keep ordinary code-switching, but reject a long foreign block with only a
    # stray expected character (often OCR noise or a decorative initial).
    return foreign_letters >= 3 and (expected_letters == 0 or foreign_letters > expected_letters * 2)


def is_probably_source_language(text: str, source_language: str) -> bool:
    """Whether OCR text is safe to translate for ``source_language``.

    An inconclusive result is treated as a match.  This prevents short answers
    such as "No", names, numbers, or sound effects from disappearing, while
    unmistakable foreign scripts and strong Latin-language mismatches are kept
    out of the translation request.
    """
    source = source_language.strip().lower().split("-", 1)[0]
    counts = _script_counts(text)
    all_letters = sum(counts.values())
    if all_letters <= 2 or source not in PADDLE_LANGUAGE_CODES:
        return True

    latin_language = _clearly_detected_latin_language(text)

    if source in LATIN_SOURCE_LANGUAGES:
        latin_letters = counts["latin"]
        if latin_letters == 0:
            return False
        if _foreign_script_dominates(latin_letters, all_letters):
            return False
        return latin_language in {None, source}

    if source == "ru":
        expected_letters = counts["cyrillic"]
        if expected_letters:
            return not _foreign_script_dominates(expected_letters, all_letters)
        return False

    if source == "ko":
        expected_letters = counts["hangul"]
        if expected_letters:
            return not _foreign_script_dominates(expected_letters, all_letters)
        # Keep one- or two-letter labels (handled above), but a longer Latin
        # block is not Korean source text even if it is only a name.
        if counts["latin"] == all_letters:
            return False
        return False

    if source == "ja":
        expected_letters = counts["han"] + counts["hiragana"] + counts["katakana"]
        if expected_letters:
            return not _foreign_script_dominates(expected_letters, all_letters)
        if counts["latin"] == all_letters:
            return False
        return False

    if source == "zh":
        # A sequence of kana is strong evidence of Japanese even when it also
        # contains kanji.  A single kana is left alone as an ambiguous OCR token.
        if counts["hiragana"] + counts["katakana"] >= 2:
            return False
        expected_letters = counts["han"] + counts["bopomofo"]
        if expected_letters:
            return not _foreign_script_dominates(expected_letters, all_letters)
        if counts["latin"] == all_letters:
            return False
        return False

    return True


def filter_regions_by_source_language(
    regions: list[dict[str, float | str]], source_language: str
) -> list[dict[str, float | str]]:
    """Drop only OCR regions that clearly do not match the selected source."""
    return [
        region
        for region in regions
        if is_probably_source_language(str(region.get("text", "")), source_language)
    ]
