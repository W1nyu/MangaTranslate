"""Repair typical OCR misreadings and normalise text for comparison."""
from __future__ import annotations

import re
import unicodedata

from .languages import LATIN_SOURCE_LANGUAGES


# Comic lettering makes the recognizer read O as 0 and I as 1 or |. A cloud
# translator then sees an unknown token: Azure turned "YOU WERE G0NE FOR SO
# L0NG" into "you took so long". Only these two glyph pairs are repaired, only
# inside a word that is otherwise letters, and never in an ordinal or a
# number-with-unit such as 1ST, 10K or 1990S.
_OCR_WORD_PATTERN = re.compile(r"[A-Za-z0-9|]+(?:['’][A-Za-z]+)*")
_NUMBER_WITH_SUFFIX_PATTERN = re.compile(r"^\d+(?:st|nd|rd|th|s|k|m|x|v\d*|am|pm|d|h)$", re.IGNORECASE)

# A short label followed by a number (LV10, PS1, B1, HP100) is not a misread.
_LABEL_WITH_NUMBER_PATTERN = re.compile(r"^[A-Za-z]{1,3}\d+$")
_STANDALONE_I_CONTRACTION_PATTERN = re.compile(r"^[1|](['’](?:m|ll|ve|d))$", re.IGNORECASE)

# Two-character dialogue words whose single letter would otherwise be too
# little evidence for the general rule below.
_MISREAD_SHORT_WORDS = {
    "n0": "no", "g0": "go", "s0": "so", "t0": "to", "d0": "do",
    "0f": "of", "0n": "on", "0r": "or", "0h": "oh", "0k": "ok",
    "1f": "if", "1n": "in", "1t": "it", "1s": "is",
}

# Words that commonly follow a standalone "I". A lone "1" before one of them is
# far more likely a misread pronoun than the number one.
_FOLLOWS_PRONOUN_I = frozenset({
    "am", "was", "will", "would", "could", "should", "can", "can't", "cannot", "do", "don't",
    "did", "didn't", "won't", "wouldn't", "couldn't", "have", "haven't", "had", "think",
    "thought", "know", "knew", "need", "needed", "want", "wanted", "said", "say", "see",
    "saw", "mean", "meant", "guess", "just", "really", "never", "always", "already",
    "love", "hate", "told", "got", "swear", "promise", "bet", "feel", "felt", "must",
    "might", "hope", "wish", "came", "went", "remember", "forgot", "understand",
})


# Hand-lettered capitals: a U whose bowl is thin is read as LI, so BECAUSE
# becomes BECALISE. "LI" is common in real words, so only spellings no English
# word has are repaired.
_SPLIT_U_PATTERNS = tuple(
    (re.compile(pattern), replacement)
    for pattern, replacement in (
        (r"(?<!P)OLIS$", "OUS"),
        (r"OLI(?=R|LD|GH|ND|NT|T$|$)", "OU"),
        (r"(?<=^BECA)LI(?=SE)|(?<=^CA)LI(?=SE)|(?<=^PA)LI(?=SE)", "U"),
        (r"(?<=^[DHJMNQRTVW])LI", "U"),
        (r"(?<=Q)LI", "U"),
        (r"^YOL(?=R?$)", "YOU"),
        (r"^BLIT$", "BUT"),
        (r"^PLIT$", "PUT"),
        (r"^LI(?=NTIL|NDER|NLESS|NIVERS|NLIKE)", "U"),
    )
)


def _repair_split_u(word: str) -> str:
    if not ("LI" in word or word.startswith("YOL")) or not word.isupper():
        return word
    stem, *rest = re.split(r"(?=['’])", word, maxsplit=1)
    for pattern, replacement in _SPLIT_U_PATTERNS:
        stem = pattern.sub(replacement, stem)
    return stem + "".join(rest)


def _repair_ocr_word(word: str) -> str:
    return _repair_split_u(_repair_confused_digits(word))


def _repair_confused_digits(word: str) -> str:
    contraction = _STANDALONE_I_CONTRACTION_PATTERN.match(word)
    if contraction:
        return "I" + contraction.group(1)
    if not any(character in "01|" for character in word):
        return word
    if any(character.isdigit() and character not in "01" for character in word):
        return word
    letters = [character for character in word if character.isalpha()]
    uppercase = sum(1 for character in letters if character.isupper()) >= len(letters) / 2
    short_word = _MISREAD_SHORT_WORDS.get(word.casefold())
    if short_word:
        return short_word.upper() if uppercase else short_word
    stem = re.split(r"['’]", word, maxsplit=1)[0]
    if len(letters) < 2 or _NUMBER_WITH_SUFFIX_PATTERN.match(stem) or _LABEL_WITH_NUMBER_PATTERN.match(stem):
        return word
    return word.translate(
        str.maketrans({"0": "O" if uppercase else "o", "1": "I" if uppercase else "l", "|": "I" if uppercase else "l"})
    )


def normalize_ocr_text_for_translation(text: str, source_language: str) -> str:
    """Repair unambiguous OCR glyph confusions before text goes to a translator.

    Only Latin-script sources are touched; the displayed OCR text is unchanged.
    """
    if source_language.strip().lower().split("-", 1)[0] not in LATIN_SOURCE_LANGUAGES:
        return text
    words = list(_OCR_WORD_PATTERN.finditer(text))
    if not words:
        return text
    pieces: list[str] = []
    cursor = 0
    for index, match in enumerate(words):
        word = match.group(0)
        repaired = _repair_ocr_word(word)
        if repaired == word and word in {"1", "|"}:
            following = words[index + 1].group(0).casefold().replace("’", "'") if index + 1 < len(words) else ""
            # "|" is never dialogue punctuation; "1" needs a pronoun-shaped
            # next word so "1 MORE" or "TAKE 1" survive.
            if word == "|" or following in _FOLLOWS_PRONOUN_I:
                repaired = "I"
        pieces.append(text[cursor : match.start()])
        pieces.append(repaired)
        cursor = match.end()
    pieces.append(text[cursor:])
    return "".join(pieces)


# A scan site's watermark: a line that is, or contains, a web address.
_WEB_ADDRESS_PATTERN = re.compile(r"\b[A-Z0-9-]{3,}(?:\s?\.\s?(?:COM|NET|ORG)|\.(?:IO|GG|CC|XYZ))\b", re.IGNORECASE)


def is_web_address(text: str) -> bool:
    return bool(_WEB_ADDRESS_PATTERN.search(text))


def normalized_region_text(value: object) -> str:
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).casefold().split())


def comparison_region_text(value: object) -> str:
    """Return an OCR-only comparison key without changing displayed text."""
    normalized = normalized_region_text(value)
    compact = "".join(character for character in normalized if character.isalnum())
    return compact.translate(str.maketrans({
        "0": "o", "o": "o",
        "1": "i", "l": "i", "i": "i",
        "5": "s", "s": "s",
        "8": "b", "b": "b",
        "2": "z", "z": "z",
    }))
