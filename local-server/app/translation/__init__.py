"""Translate utterances with DeepL and Azure, free plans first."""
from ..runtime import load_local_env

# The providers read their API keys from the environment, so .env comes first.
load_local_env()

from .azure import (
    AzurePaidTranslationProvider,
    AzureTranslationProvider,
    azure_translate_url,
)
from .deepl import (
    DeepLProTranslationProvider,
    DeepLTranslationProvider,
)
from .http import (
    KeepAliveHttpClient,
    ProviderConnectionError,
)
from .metered import (
    MeteredPaidProvider,
)
from .providers import (
    ProviderRequestError,
    ProviderSelection,
    ProviderTranslationResult,
    TranslationRuntimeError,
)
from .service import (
    TranslationService,
)

__all__ = [
    "AzurePaidTranslationProvider",
    "AzureTranslationProvider",
    "DeepLProTranslationProvider",
    "DeepLTranslationProvider",
    "KeepAliveHttpClient",
    "MeteredPaidProvider",
    "ProviderConnectionError",
    "ProviderRequestError",
    "ProviderSelection",
    "ProviderTranslationResult",
    "TranslationRuntimeError",
    "TranslationService",
    "azure_translate_url",
]
