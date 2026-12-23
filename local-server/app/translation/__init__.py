"""Translate utterances with DeepL and Azure, free plans first."""
import os

from ..runtime import configure_local_runtime

# Configure local state before Argos is ever imported. API keys from .env are
# loaded here as well, so they never need to be stored in the browser extension.
configure_local_runtime()
# Webtoon speech bubbles are short. Force the offline OpenNMT/MiniSBD path before
# Argos is imported: it avoids a first-translation Stanza resource download.
os.environ["ARGOS_CHUNK_TYPE"] = "MINISBD"
os.environ["ARGOS_DEVICE_TYPE"] = "cpu"
os.environ["ARGOS_MODEL_PROVIDER"] = "OPENNMT"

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
    MissingLanguagePair,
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
    "MissingLanguagePair",
    "ProviderConnectionError",
    "ProviderRequestError",
    "ProviderSelection",
    "ProviderTranslationResult",
    "TranslationRuntimeError",
    "TranslationService",
    "azure_translate_url",
]
