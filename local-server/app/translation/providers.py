"""What a translation provider is called, returns, and fails with."""
from __future__ import annotations

from dataclasses import dataclass


# Argos remains installed for existing local model data and maintenance tools,
# but the webtoon translation service deliberately never selects it. Cloud
# providers are the only supported runtime engines.
VALID_TRANSLATION_PROVIDERS = frozenset({"auto", "azure", "deepl"})

# The paid plans are a fallback tier, never something the reader picks from the
# engine list. Selecting "DeepL" means "the DeepL wording I chose"; whether that
# ends up costing money is decided by the free quota and the opt-in, not by the
# dropdown.
PAID_TRANSLATION_PROVIDERS = frozenset({"deepl_pro", "azure_paid"})
RESOLVED_TRANSLATION_PROVIDERS = VALID_TRANSLATION_PROVIDERS | PAID_TRANSLATION_PROVIDERS

#: The paid plan that continues a given free engine's wording.
PAID_EQUIVALENT_PROVIDERS = {"deepl": "deepl_pro", "azure": "azure_paid"}


def is_paid_provider(code: str | None) -> bool:
    return str(code or "") in PAID_TRANSLATION_PROVIDERS


class MissingLanguagePair(RuntimeError):
    pass


class TranslationRuntimeError(RuntimeError):
    pass


class ProviderRequestError(TranslationRuntimeError):
    """A safe, user-facing cloud provider failure without credentials or raw bodies."""

    def __init__(self, provider: str, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.provider = provider
        self.status_code = status_code


@dataclass(frozen=True)
class ProviderSelection:
    requested_provider: str
    translation_provider: str
    provider_fallback_reason: str | None = None
    #: True once the request is being served by a billed plan, so the extension
    #: can say so on screen instead of spending quietly.
    uses_paid_api: bool = False


@dataclass(frozen=True)
class ProviderTranslationResult:
    translations: list[str]
    selection: ProviderSelection


def provider_label(provider: str) -> str:
    return {
        "azure": "Azure Translator",
        "deepl": "DeepL",
        "deepl_pro": "DeepL API Pro (유료)",
        "azure_paid": "Azure Translator (유료)",
    }.get(provider, provider)


def normalized_provider(value: str | None) -> str:
    provider = str(value or "auto").strip().lower()
    if provider not in VALID_TRANSLATION_PROVIDERS:
        raise TranslationRuntimeError("지원하지 않는 번역 엔진입니다.")
    return provider
