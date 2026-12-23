"""Azure Translator, on its free and its billed tier."""
from __future__ import annotations

import os
from typing import Iterable
from urllib.parse import urlencode, urlsplit

from ..glossary import GLOSSARY_MARKUP_MSTRANS
from .http import post_json
from .providers import ProviderRequestError


#: A resource's own domain, as the Foundry portal and "Keys and Endpoint" show
#: it (``https://<name>.cognitiveservices.azure.com/``), serves text translation
#: under this path rather than the global endpoint's bare ``/translate``.
AZURE_RESOURCE_HOST_SUFFIXES = (".cognitiveservices.azure.com", ".cognitiveservices.azure.cn")
AZURE_RESOURCE_TRANSLATE_PATH = "/translator/text/v3.0/translate"


def azure_translate_url(endpoint: str) -> str:
    """The v3 ``translate`` URL for either the global endpoint or a resource domain."""
    base = endpoint.split("?", 1)[0].strip().rstrip("/")
    if base.endswith("/translate"):
        return base
    host = (urlsplit(base).hostname or "").lower()
    if host.endswith(AZURE_RESOURCE_HOST_SUFFIXES):
        if base.endswith("/translator/text/v3.0"):
            return f"{base}/translate"
        return f"{base}{AZURE_RESOURCE_TRANSLATE_PATH}"
    return f"{base}/translate"


class AzureTranslationProvider:
    code = "azure"
    unconfigured_message = "Azure Translator API 키와 리전을 local-server/.env에 설정하세요."
    #: Azure v3 has no context parameter; nearby dialogue is only useful to DeepL.
    supports_context = False

    def __init__(self, key: str | None = None, region: str | None = None, endpoint: str | None = None) -> None:
        self.key = str(key if key is not None else os.environ.get("AZURE_TRANSLATOR_KEY", "")).strip()
        self.region = str(region if region is not None else os.environ.get("AZURE_TRANSLATOR_REGION", "")).strip()
        self.endpoint = str(
            endpoint if endpoint is not None else os.environ.get("AZURE_TRANSLATOR_ENDPOINT", "https://api.cognitive.microsofttranslator.com")
        ).strip().rstrip("/")

    @property
    def configured(self) -> bool:
        # A free Translator resource is regional, so request both values instead
        # of letting a confusing authorization error reach the extension.
        return bool(self.key and self.region and self.endpoint)

    @property
    def available(self) -> bool:
        return self.configured

    @staticmethod
    def _language(code: str) -> str:
        return {"zh": "zh-Hans"}.get(code.lower(), code.lower())

    @staticmethod
    def glossary_markup_style(source_language: str, target_language: str) -> str | None:
        # The dynamic dictionary only works when English is one side of the pair.
        if "en" in {source_language.strip().lower(), target_language.strip().lower()}:
            return GLOSSARY_MARKUP_MSTRANS
        return None

    def translate_many(
        self,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        *,
        context: str | None = None,
        glossary_markup: bool = False,
    ) -> list[str]:
        # Dynamic-dictionary markup is read from plain text, so neither option
        # changes the request.
        del context, glossary_markup
        values = list(texts)
        if not values or source_language == target_language:
            return values
        if not self.configured:
            raise ProviderRequestError(self.code, self.unconfigured_message)
        base_url = azure_translate_url(self.endpoint)
        query = urlencode(
            {
                "api-version": "3.0",
                "from": self._language(source_language),
                "to": self._language(target_language),
            }
        )
        headers = {
            "Ocp-Apim-Subscription-Key": self.key,
            "Ocp-Apim-Subscription-Region": self.region,
            "Content-Type": "application/json; charset=UTF-8",
        }
        response = post_json(self.code, f"{base_url}?{query}", headers, [{"Text": text} for text in values])
        if not isinstance(response, list) or len(response) != len(values):
            raise ProviderRequestError(self.code, "Azure Translator의 번역 응답 형식이 올바르지 않습니다.")
        translated: list[str] = []
        for item in response:
            if not isinstance(item, dict):
                raise ProviderRequestError(self.code, "Azure Translator의 번역 응답 형식이 올바르지 않습니다.")
            translations = item.get("translations")
            if not isinstance(translations, list) or not translations or not isinstance(translations[0], dict):
                raise ProviderRequestError(self.code, "Azure Translator의 번역 결과가 비어 있습니다.")
            text = translations[0].get("text")
            if not isinstance(text, str):
                raise ProviderRequestError(self.code, "Azure Translator의 번역 결과가 올바르지 않습니다.")
            translated.append(text)
        return translated


class AzurePaidTranslationProvider(AzureTranslationProvider):
    """A Translator resource on a billed tier, kept separate from the F0 one."""

    code = "azure_paid"
    unconfigured_message = (
        "유료 Azure Translator 키와 리전을 local-server/.env의 "
        "AZURE_TRANSLATOR_PAID_KEY, AZURE_TRANSLATOR_PAID_REGION에 설정하세요."
    )

    def __init__(self, key: str | None = None, region: str | None = None, endpoint: str | None = None) -> None:
        super().__init__(
            key if key is not None else os.environ.get("AZURE_TRANSLATOR_PAID_KEY", ""),
            region if region is not None else os.environ.get("AZURE_TRANSLATOR_PAID_REGION", ""),
            endpoint
            if endpoint is not None
            else os.environ.get("AZURE_TRANSLATOR_PAID_ENDPOINT", "https://api.cognitive.microsofttranslator.com"),
        )
