"""The spending limit around a billed provider."""
from __future__ import annotations

from typing import Any, Iterable

from ..paid_usage import PaidUsageLedger
from .azure import AzureTranslationProvider
from .deepl import DeepLTranslationProvider
from .providers import ProviderRequestError, provider_label


class MeteredPaidProvider:
    """A paid provider that may only spend what the monthly budget still allows.

    The budget check sits here, immediately around the network call, so it
    counts exactly the characters that leave this machine: the episode cache and
    the duplicate-bubble collapse have already removed everything they can by
    the time ``translate_many`` is reached.
    """

    def __init__(self, provider: AzureTranslationProvider | DeepLTranslationProvider, ledger: PaidUsageLedger) -> None:
        self._provider = provider
        self._ledger = ledger

    @property
    def code(self) -> str:
        return self._provider.code

    @property
    def configured(self) -> bool:
        return self._provider.configured

    @property
    def available(self) -> bool:
        return self._provider.available

    @property
    def supports_context(self) -> bool:
        return bool(getattr(self._provider, "supports_context", False))

    def glossary_markup_style(self, source_language: str, target_language: str) -> str | None:
        style = getattr(self._provider, "glossary_markup_style", None)
        return style(source_language, target_language) if style else None

    def translate_many(
        self, texts: Iterable[str], source_language: str, target_language: str, **options: Any
    ) -> list[str]:
        values = list(texts)
        # Context is free on DeepL, so only the text itself is metered.
        characters = sum(len(text) for text in values)
        if not self._ledger.can_spend(characters):
            raise ProviderRequestError(
                self.code,
                f"{provider_label(self.code)}의 이번 달 사용 한도({self._ledger.monthly_limit:,}자)에 도달했습니다. "
                "local-server/.env의 PAID_MONTHLY_CHAR_LIMIT를 올리거나 다음 달까지 기다려 주세요.",
            )
        translated = self._provider.translate_many(values, source_language, target_language, **options)
        # Only a successful call is billed, so only a successful call is counted.
        self._ledger.record(self.code, characters)
        return translated
