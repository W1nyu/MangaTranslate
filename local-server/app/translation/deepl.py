"""DeepL, on its free and its billed plan."""
from __future__ import annotations

import logging
import os
from typing import Iterable

from ..glossary import GLOSSARY_MARKUP_XML, GLOSSARY_XML_TAG
from .http import post_json
from .providers import ProviderRequestError


logger = logging.getLogger("uvicorn.error")

#: DeepL reads ``context`` to steer wording but neither translates nor bills it
#: (checked with show_billed_characters: the same 93 billed characters with and
#: without ~100 characters of context). Neighbouring bubbles keep speech level
#: and interjections consistent - "TCH." became "쳇." instead of staying
#: English, and "SO THAT'S HOW IT IS." became "그랬구나.". The Korean of earlier
#: bubbles weighs more than any instruction: with it, "I'M SORRY." stays 반말
#: in a 반말 scene, and KAELITH stays the 카엘리스 it was on the last screen.
DEEPL_CONTEXT_MAX_CHARACTERS = 3000

#: Style guidance sent as DeepL ``custom_instructions`` (at most 10 x 300
#: characters). On webtoon dialogue it stopped literal 그는/그녀는 ("그녀는
#: 길드에서 가장 강한 사냥꾼이야." -> "길드에서 제일 강한 사냥꾼이잖아.") at no extra
#: billed characters, for about 0.3 s per request. ``DEEPL_WEBTOON_STYLE=0``
#: in local-server/.env turns it off. Only target languages checked live are
#: listed.
DEEPL_WEBTOON_INSTRUCTIONS: dict[str, tuple[str, ...]] = {
    "ko": (
        "This is dialogue from a webtoon or comic speech bubble; translate it as natural spoken Korean.",
        "Keep the speaker's tone: casual, angry, or shouted lines use 반말; use 존댓말 only when the "
        "English is clearly polite or formal.",
        # Do not invite a name here: with names in the context, "SHE'S THE
        # STRONGEST HUNTER" came back as "진우가 ..." - a referent DeepL guessed.
        "Drop he/she instead of writing a literal 그는/그녀는 when natural Korean dialogue would; "
        "never replace a pronoun with a name.",
        "In fantasy stories 'the hero' who fights demons is 용사, not 영웅.",
    ),
}


def _env_flag(name: str, default: bool = True) -> bool:
    value = os.environ.get(name, "").strip().lower()
    if not value:
        return default
    return value not in {"0", "false", "no", "off"}


class DeepLTranslationProvider:
    code = "deepl"
    unconfigured_message = "DeepL API 키를 local-server/.env에 설정하세요."
    supports_context = True

    def __init__(
        self,
        key: str | None = None,
        endpoint: str | None = None,
        webtoon_style: bool | None = None,
    ) -> None:
        self.key = str(key if key is not None else os.environ.get("DEEPL_AUTH_KEY", "")).strip()
        self.endpoint = str(
            endpoint if endpoint is not None else os.environ.get("DEEPL_API_ENDPOINT", "https://api-free.deepl.com/v2")
        ).strip().rstrip("/")
        self.webtoon_style = _env_flag("DEEPL_WEBTOON_STYLE") if webtoon_style is None else webtoon_style
        # Set once DeepL rejects the optional quality parameters for this key,
        # so later screens stop paying for a failed first attempt.
        self._optional_parameters_rejected = False

    @staticmethod
    def glossary_markup_style(_source_language: str, _target_language: str) -> str | None:
        return GLOSSARY_MARKUP_XML

    @property
    def configured(self) -> bool:
        return bool(self.key and self.endpoint)

    @property
    def available(self) -> bool:
        return self.configured

    @staticmethod
    def _source_language(code: str) -> str:
        return {"zh": "ZH", "pt": "PT"}.get(code.lower(), code.upper())

    @staticmethod
    def _target_language(code: str) -> str:
        return {"zh": "ZH", "pt": "PT-PT"}.get(code.lower(), code.upper())

    def _optional_parameters(
        self, target_language: str, context: str | None, glossary_markup: bool
    ) -> dict[str, object]:
        if self._optional_parameters_rejected:
            return {}
        optional: dict[str, object] = {}
        if context:
            # With tag handling on, DeepL parses context as XML as well.
            optional["context"] = (
                context.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;") if glossary_markup else context
            )
        instructions = DEEPL_WEBTOON_INSTRUCTIONS.get(target_language.strip().lower()) if self.webtoon_style else None
        if instructions:
            optional["custom_instructions"] = list(instructions)
        return optional

    def translate_many(
        self,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        *,
        context: str | None = None,
        glossary_markup: bool = False,
    ) -> list[str]:
        values = list(texts)
        if not values or source_language == target_language:
            return values
        if not self.configured:
            raise ProviderRequestError(self.code, self.unconfigured_message)
        url = self.endpoint if self.endpoint.endswith("/translate") else f"{self.endpoint}/translate"
        headers = {
            "Authorization": f"DeepL-Auth-Key {self.key}",
            "Content-Type": "application/json",
        }
        payload: dict[str, object] = {
            "text": values,
            "source_lang": self._source_language(source_language),
            "target_lang": self._target_language(target_language),
        }
        if glossary_markup:
            # Glossary targets arrive inside <wtterm>; DeepL keeps them verbatim
            # and still builds the sentence around them.
            payload["tag_handling"] = "xml"
            payload["ignore_tags"] = [GLOSSARY_XML_TAG]
        optional = self._optional_parameters(target_language, context, glossary_markup)
        try:
            response = post_json(self.code, url, headers, {**payload, **optional})
        except ProviderRequestError as error:
            if error.status_code != 400 or not optional:
                raise
            # Context and instructions only improve wording. If this key or
            # language pair refuses them, translate without them rather than
            # failing over to another engine.
            self._optional_parameters_rejected = True
            logger.warning("DeepL rejected context/custom instructions; continuing without them.")
            response = post_json(self.code, url, headers, payload)
        if not isinstance(response, dict):
            raise ProviderRequestError(self.code, "DeepL의 번역 응답 형식이 올바르지 않습니다.")
        translations = response.get("translations")
        if not isinstance(translations, list) or len(translations) != len(values):
            raise ProviderRequestError(self.code, "DeepL의 번역 결과가 올바르지 않습니다.")
        translated: list[str] = []
        for item in translations:
            if not isinstance(item, dict) or not isinstance(item.get("text"), str):
                raise ProviderRequestError(self.code, "DeepL의 번역 결과가 올바르지 않습니다.")
            translated.append(item["text"])
        return translated


class DeepLProTranslationProvider(DeepLTranslationProvider):
    """The billed DeepL plan: same protocol, different host and key."""

    code = "deepl_pro"
    unconfigured_message = (
        "DeepL API Pro 키를 local-server/.env의 DEEPL_PRO_AUTH_KEY에 설정하세요. "
        "Free 키(:fx로 끝나는 키)는 유료 엔드포인트에서 사용할 수 없습니다."
    )

    def __init__(self, key: str | None = None, endpoint: str | None = None) -> None:
        super().__init__(
            key if key is not None else os.environ.get("DEEPL_PRO_AUTH_KEY", ""),
            endpoint if endpoint is not None else os.environ.get("DEEPL_PRO_API_ENDPOINT", "https://api.deepl.com/v2"),
        )

    @property
    def configured(self) -> bool:
        # A Free key ends in ":fx" and the Pro host rejects it. Reporting it as
        # unconfigured surfaces the real problem - "that is your Free key" -
        # instead of an authorization error arriving only once the free quota is
        # already gone and the reader expects the paid plan to take over.
        return bool(self.key) and not self.key.endswith(":fx") and bool(self.endpoint)
