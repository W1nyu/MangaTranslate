"""Choose a provider, translate, and remember the episode."""
from __future__ import annotations

import hashlib
import json
import unicodedata
from collections import OrderedDict, deque
from threading import Lock
from typing import Any, Iterable

from ..glossary import (
    entries_for_language_pair,
    find_matches,
    translate_with_glossary,
    unwrap_glossary_terms,
    wrap_glossary_terms,
)
from ..paid_usage import PaidUsageLedger
from .azure import AzurePaidTranslationProvider, AzureTranslationProvider
from .deepl import DEEPL_CONTEXT_MAX_CHARACTERS, DeepLProTranslationProvider, DeepLTranslationProvider
from .metered import MeteredPaidProvider
from .providers import (
    MissingLanguagePair,
    PAID_EQUIVALENT_PROVIDERS,
    PAID_TRANSLATION_PROVIDERS,
    ProviderRequestError,
    ProviderSelection,
    ProviderTranslationResult,
    TranslationRuntimeError,
    normalized_provider,
    provider_label,
    is_paid_provider,
)


def _entry_value(entry: object, name: str, default: Any = None) -> Any:
    if isinstance(entry, dict):
        return entry.get(name, default)
    return getattr(entry, name, default)


def _normalized_cache_text(text: str) -> str:
    """Make harmless OCR whitespace variants reuse the same translated result."""
    return " ".join(unicodedata.normalize("NFKC", str(text)).split())


def _glossary_cache_key(entries: Iterable[object], source_language: str, target_language: str) -> str:
    """Fingerprint every glossary attribute that can change translation output."""
    active_entries = entries_for_language_pair(entries, source_language, target_language)
    payload = [
        {
            "source": str(_entry_value(entry, "source", "")),
            "target": str(_entry_value(entry, "target", "")),
            "enabled": bool(_entry_value(entry, "enabled", True)),
            "caseSensitive": bool(_entry_value(entry, "caseSensitive", False)),
            "wholeWord": bool(_entry_value(entry, "wholeWord", True)),
            "priority": int(_entry_value(entry, "priority", 0)),
        }
        for entry in active_entries
    ]
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


#: How many earlier bubbles of the episode ride along as context.
DIALOGUE_CONTEXT_LINES = 12


class TranslationService:
    """User-configured DeepL/Azure translators with cloud-only failover."""

    def __init__(
        self,
        azure_provider: AzureTranslationProvider | None = None,
        deepl_provider: DeepLTranslationProvider | None = None,
        paid_deepl_provider: DeepLTranslationProvider | None = None,
        paid_azure_provider: AzureTranslationProvider | None = None,
        paid_usage: PaidUsageLedger | None = None,
    ) -> None:
        # This is deliberately an in-memory, one-episode cache. A new cache scope
        # empties it rather than retaining dialogue from a previous chapter.
        self._cache: OrderedDict[tuple[str, str, str, str, str, str], str] = OrderedDict()
        self._cache_limit = 1200
        self._active_cache_scope: str | None = None
        # The last few bubbles read in this episode, in reading order. Strip
        # captures often hold one or two bubbles, so the previous screen is the
        # only context a translator would otherwise lack. Same lifetime and
        # scope as the cache: memory only, emptied with the episode.
        self._recent_dialogue: deque[str] = deque(maxlen=DIALOGUE_CONTEXT_LINES)
        self._lock = Lock()
        self._azure = azure_provider or AzureTranslationProvider()
        self._deepl = deepl_provider or DeepLTranslationProvider()
        self._paid_usage = paid_usage or PaidUsageLedger()
        self._paid_deepl = paid_deepl_provider or DeepLProTranslationProvider()
        self._paid_azure = paid_azure_provider or AzurePaidTranslationProvider()
        # Every paid call goes through the budget wrapper. There is no path to a
        # billed provider that skips it.
        self._providers: dict[str, object] = {
            "azure": self._azure,
            "deepl": self._deepl,
            "deepl_pro": MeteredPaidProvider(self._paid_deepl, self._paid_usage),
            "azure_paid": MeteredPaidProvider(self._paid_azure, self._paid_usage),
        }

    def _activate_cache_scope(self, cache_scope: str | None) -> str:
        scope = str(cache_scope or "legacy").strip() or "legacy"
        with self._lock:
            if scope != self._active_cache_scope:
                self._cache.clear()
                self._recent_dialogue.clear()
                self._active_cache_scope = scope
        return scope

    def _dialogue_context(self, values: list[str]) -> str | None:
        """Earlier bubbles of this episode plus this screen's, newest last."""
        current: list[str] = []
        for value in values:
            normalized = _normalized_cache_text(value)
            if normalized and normalized not in current:
                current.append(normalized)
        with self._lock:
            earlier = [line for line in self._recent_dialogue if line not in current]
        lines = earlier + current
        if not lines or (not earlier and len(current) < 2):
            # A lone bubble is no context for itself.
            return None
        context = "\n".join(lines)
        while len(context) > DEEPL_CONTEXT_MAX_CHARACTERS and len(lines) > 1:
            lines = lines[1:]
            context = "\n".join(lines)
        return context[-DEEPL_CONTEXT_MAX_CHARACTERS:]

    def _remember_dialogue(self, values: list[str]) -> None:
        with self._lock:
            for value in values:
                normalized = _normalized_cache_text(value)
                if normalized and normalized not in self._recent_dialogue:
                    self._recent_dialogue.append(normalized)

    @staticmethod
    def _cache_key(
        cache_scope: str,
        provider: str,
        source_language: str,
        target_language: str,
        glossary_key: str,
        text: str,
    ) -> tuple[str, str, str, str, str, str]:
        return (
            cache_scope,
            provider,
            source_language.strip().lower(),
            target_language.strip().lower(),
            glossary_key,
            _normalized_cache_text(text),
        )

    @staticmethod
    def _load_translation(source_language: str, target_language: str):
        """Get a direct or installed-pivot Argos translation without hiding runtime failures."""
        try:
            import argostranslate.translate
        except ImportError as error:
            raise TranslationRuntimeError("Argos Translate 패키지가 설치되어 있지 않습니다.") from error

        try:
            installed_languages = argostranslate.translate.get_installed_languages()
        except Exception as error:
            raise TranslationRuntimeError("설치된 Argos 번역 모델 목록을 읽지 못했습니다.") from error

        source = next((language for language in installed_languages if language.code == source_language), None)
        target = next((language for language in installed_languages if language.code == target_language), None)
        if source is None or target is None:
            raise MissingLanguagePair(
                f"{source_language} → {target_language} 번역 모델을 찾지 못했습니다. "
                f"local-server에서 python scripts/install_models.py --from {source_language} --to {target_language}를 실행하세요."
            )
        try:
            translation = source.get_translation(target)
        except Exception as error:
            raise MissingLanguagePair(
                f"{source_language} → {target_language} 번역 모델을 찾지 못했습니다. "
                f"local-server에서 python scripts/install_models.py --from {source_language} --to {target_language}를 실행하세요."
            ) from error
        if translation is None:
            raise MissingLanguagePair(
                f"{source_language} → {target_language} 번역 모델을 찾지 못했습니다. "
                f"local-server에서 python scripts/install_models.py --from {source_language} --to {target_language}를 실행하세요."
            )
        return translation

    @classmethod
    def ensure_language_pair(cls, source_language: str, target_language: str) -> None:
        if source_language != target_language:
            cls._load_translation(source_language, target_language)

    def warmup(self, source_language: str, target_language: str) -> None:
        """Initialize CTranslate2 and sentence splitting with a harmless short input."""
        if source_language == target_language:
            return
        with self._lock:
            translation = self._load_translation(source_language, target_language)
            try:
                translation.translate(".")
            except Exception as error:
                raise TranslationRuntimeError("Argos Translate 모델 초기화 중 오류가 발생했습니다.") from error

    @classmethod
    def has_language_pair(cls, source_language: str, target_language: str) -> bool:
        if source_language == target_language:
            return True
        try:
            cls._load_translation(source_language, target_language)
        except (MissingLanguagePair, TranslationRuntimeError):
            return False
        return True

    @classmethod
    def installed_language_pairs(cls) -> list[str]:
        """Expose only actually runnable pairs so the popup does not promise unavailable translation."""
        try:
            import argostranslate.translate

            languages = argostranslate.translate.get_installed_languages()
        except Exception:
            return []
        pairs: list[str] = []
        for source in languages:
            for target in languages:
                if source.code == target.code:
                    continue
                try:
                    if source.get_translation(target) is not None:
                        pairs.append(f"{source.code}->{target.code}")
                except Exception:
                    continue
        return sorted(set(pairs))

    def provider_metadata(self) -> dict[str, dict[str, bool]]:
        """Configuration state only; this endpoint never returns an API key."""
        return {
            code: {"configured": provider.configured, "available": provider.available}
            for code, provider in self._providers.items()
        }

    def paid_fallback_available(self) -> bool:
        """True when at least one paid plan could actually take over."""
        return any(self._providers[code].configured for code in PAID_TRANSLATION_PROVIDERS)

    def paid_usage_snapshot(self) -> dict[str, object]:
        return {"available": self.paid_fallback_available(), **self._paid_usage.snapshot()}

    def _provider(self, code: str):
        provider = self._providers.get(code)
        if provider is None:
            raise TranslationRuntimeError("지원하지 않는 번역 엔진입니다.")
        return provider

    @staticmethod
    def _candidate_names(requested_provider: str, allow_paid_fallback: bool = False) -> list[str]:
        requested = normalized_provider(requested_provider)
        if requested == "auto":
            # DeepL is preferred for dialogue quality; Azure remains the cloud
            # fallback so an exhausted free quota does not stop the current scan.
            free = ["deepl", "azure"]
        else:
            # An explicit cloud selection may fall back only to the *other* cloud
            # provider. It can never route text through local Argos.
            free = [requested, "azure" if requested == "deepl" else "deepl"]
        if not allow_paid_fallback:
            return free
        # Every free option is exhausted before any money is spent, and the paid
        # tier repeats the same preference order so a reader who prefers DeepL
        # keeps DeepL's wording after the free quota is gone.
        return free + [PAID_EQUIVALENT_PROVIDERS[code] for code in free]

    @staticmethod
    def _selection(requested: str, used: str, failures: list[str]) -> ProviderSelection:
        paid = is_paid_provider(used)
        if not paid and requested == "auto" and used == "deepl" and not failures:
            reason = None
        elif not paid and requested == used and not failures:
            reason = None
        elif paid:
            prefix = " ".join(failures).strip()
            suffix = (
                f"무료 한도를 모두 사용해 {provider_label(used)}로 전환했습니다. "
                "지금부터는 유료 API 사용량이 발생합니다."
            )
            reason = f"{prefix} {suffix}".strip()
        else:
            prefix = " ".join(failures).strip()
            suffix = f"{provider_label(used)}로 전환했습니다."
            reason = f"{prefix} {suffix}".strip()
        return ProviderSelection(requested, used, reason, paid)

    def _raw_translate(
        self,
        text: str,
        source_language: str,
        target_language: str,
        cache_scope: str,
        glossary_key: str,
    ) -> str:
        if not text.strip() or source_language == target_language:
            return text
        cache_key = self._cache_key(cache_scope, "argos", source_language, target_language, glossary_key, text)
        with self._lock:
            if cache_key in self._cache:
                self._cache.move_to_end(cache_key)
                return self._cache[cache_key]
            translation = self._load_translation(source_language, target_language)
            try:
                translated = translation.translate(text)
            except Exception as error:
                raise TranslationRuntimeError("Argos Translate 모델 실행 중 오류가 발생했습니다.") from error
            self._cache[cache_key] = translated
            if len(self._cache) > self._cache_limit:
                self._cache.popitem(last=False)
            return translated

    def _cached_cloud_translate_many(
        self,
        provider: AzureTranslationProvider | DeepLTranslationProvider | MeteredPaidProvider,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        cache_scope: str,
        glossary_key: str,
        context: str | None = None,
        glossary_markup: bool = False,
    ) -> list[str]:
        values = list(texts)
        if not values or source_language == target_language:
            return values
        # Only pass what a provider declares it understands; test doubles and
        # any provider without these options keep the plain three-argument call.
        options: dict[str, object] = {}
        if context and getattr(provider, "supports_context", False):
            options["context"] = context
        if glossary_markup:
            options["glossary_markup"] = True
        result: list[str | None] = [None] * len(values)
        # A screen can contain repeated OCR strings (for example "..." or a
        # speaker label). Collapse equal cache keys before the first cloud call:
        # the cache is populated only after that call, so a plain missing list
        # would otherwise spend quota and wait for the same text repeatedly.
        missing_by_key: OrderedDict[tuple[str, str, str, str, str, str], tuple[str, list[int]]] = OrderedDict()
        with self._lock:
            for index, text in enumerate(values):
                key = self._cache_key(
                    cache_scope, provider.code, source_language, target_language, glossary_key, text
                )
                cached = self._cache.get(key)
                if cached is None:
                    pending = missing_by_key.get(key)
                    if pending is None:
                        missing_by_key[key] = (text, [index])
                    else:
                        pending[1].append(index)
                else:
                    self._cache.move_to_end(key)
                    result[index] = cached
        if missing_by_key:
            missing_items = list(missing_by_key.items())
            translated = provider.translate_many(
                [source_text for _key, (source_text, _indices) in missing_items],
                source_language,
                target_language,
                **options,
            )
            if len(translated) != len(missing_items):
                raise ProviderRequestError(provider.code, f"{provider_label(provider.code)}의 번역 결과 수가 맞지 않습니다.")
            with self._lock:
                for (key, (_source_text, indices)), translation in zip(missing_items, translated, strict=True):
                    self._cache[key] = translation
                    self._cache.move_to_end(key)
                    for index in indices:
                        result[index] = translation
                while len(self._cache) > self._cache_limit:
                    self._cache.popitem(last=False)
        return [str(item) for item in result]

    def _translate_argos_many(
        self,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        glossary: Iterable[object],
        cache_scope: str,
        glossary_key: str,
    ) -> list[str]:
        return self.translate_many(texts, source_language, target_language, glossary, cache_scope, glossary_key)

    def _translate_cloud_many(
        self,
        provider: AzureTranslationProvider | DeepLTranslationProvider | MeteredPaidProvider,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        glossary: Iterable[object],
        cache_scope: str,
        glossary_key: str,
        context: str | None = None,
    ) -> list[str]:
        values = list(texts)
        active_entries = entries_for_language_pair(glossary, source_language, target_language)
        if not active_entries:
            return self._cached_cloud_translate_many(
                provider, values, source_language, target_language, cache_scope, glossary_key, context
            )
        results: list[str | None] = [None] * len(values)
        matches_by_index = [find_matches(text, active_entries) for text in values]
        markup_style_for = getattr(provider, "glossary_markup_style", None)
        markup_style = markup_style_for(source_language, target_language) if markup_style_for else None
        if markup_style and any(matches_by_index):
            # The provider can pin a term inside the full sentence, so plain and
            # protected bubbles share one marked-up request.
            batch: list[tuple[int, str]] = []
            for index, text in enumerate(values):
                markup = wrap_glossary_terms(text, matches_by_index[index], markup_style)
                if markup is not None:
                    batch.append((index, markup))
            if batch:
                translations = self._cached_cloud_translate_many(
                    provider,
                    [markup for _index, markup in batch],
                    source_language,
                    target_language,
                    cache_scope,
                    glossary_key,
                    context,
                    glossary_markup=True,
                )
                for (index, _markup), translation in zip(batch, translations, strict=True):
                    results[index] = unwrap_glossary_terms(translation, matches_by_index[index], markup_style)
        else:
            # Without native markup, plain bubbles still travel as one batch and
            # only bubbles with a protected term take the per-bubble path below.
            plain_indices = [index for index, matches in enumerate(matches_by_index) if not matches]
            if plain_indices:
                plain_translations = self._cached_cloud_translate_many(
                    provider,
                    [values[index] for index in plain_indices],
                    source_language,
                    target_language,
                    cache_scope,
                    glossary_key,
                    context,
                )
                for index, translation in zip(plain_indices, plain_translations, strict=True):
                    results[index] = translation

        def translate_one(fragment: str) -> str:
            return self._cached_cloud_translate_many(
                provider, [fragment], source_language, target_language, cache_scope, glossary_key, context
            )[0]

        # Anything the markup could not carry falls back to opaque markers, and
        # from there to translating around the pinned terms.
        for index, result in enumerate(results):
            if result is not None:
                continue
            if matches_by_index[index]:
                results[index] = translate_with_glossary(values[index], active_entries, translate_one)
            else:
                results[index] = translate_one(values[index])
        return [str(result) for result in results]

    def _unavailable_detail(self, failures: list[str], allow_paid_fallback: bool) -> str:
        detail = " ".join(failures) or "사용 가능한 번역 엔진이 없습니다."
        if not allow_paid_fallback and self.paid_fallback_available():
            # The reader has paid keys ready but has not opted in, so tell them
            # the switch exists rather than leaving translation simply stopped.
            detail = f"{detail} 확장 프로그램 설정에서 유료 API 전환을 켜면 계속 번역할 수 있습니다."
        return detail

    def warmup_for_provider(
        self,
        source_language: str,
        target_language: str,
        requested_provider: str | None,
        allow_paid_fallback: bool = False,
    ) -> ProviderSelection:
        requested = normalized_provider(requested_provider)
        if source_language == target_language:
            return ProviderSelection(requested, requested)
        failures: list[str] = []
        for code in self._candidate_names(requested, allow_paid_fallback):
            provider = self._provider(code)
            if not provider.configured:
                failures.append(f"{provider_label(code)} API 키가 설정되지 않았습니다.")
                continue
            # Do not spend a free quota character for a readiness check. The first
            # actual translation still falls back safely if the key is invalid.
            return self._selection(requested, code, failures)
        raise TranslationRuntimeError(self._unavailable_detail(failures, allow_paid_fallback))

    def translate_many_with_provider(
        self,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        glossary: Iterable[object],
        requested_provider: str | None,
        cache_scope: str | None = None,
        allow_paid_fallback: bool = False,
    ) -> ProviderTranslationResult:
        values = list(texts)
        glossary_values = list(glossary)
        active_cache_scope = self._activate_cache_scope(cache_scope)
        glossary_key = _glossary_cache_key(glossary_values, source_language, target_language)
        requested = normalized_provider(requested_provider)
        if source_language == target_language:
            return ProviderTranslationResult(values, ProviderSelection(requested, requested))

        context = self._dialogue_context(values)
        failures: list[str] = []
        for code in self._candidate_names(requested, allow_paid_fallback):
            try:
                provider = self._provider(code)
                if not provider.configured:
                    failures.append(f"{provider_label(code)} API 키가 설정되지 않았습니다.")
                    continue
                translated = self._translate_cloud_many(
                    provider,
                    values,
                    source_language,
                    target_language,
                    glossary_values,
                    active_cache_scope,
                    glossary_key,
                    context,
                )
                self._remember_dialogue(values)
                return ProviderTranslationResult(translated, self._selection(requested, code, failures))
            except (MissingLanguagePair, ProviderRequestError, TranslationRuntimeError) as error:
                failures.append(str(error))
        raise TranslationRuntimeError(self._unavailable_detail(failures, allow_paid_fallback))

    def translate(
        self,
        text: str,
        source_language: str,
        target_language: str,
        glossary: Iterable[object],
        cache_scope: str | None = None,
        glossary_key: str | None = None,
    ) -> str:
        glossary_values = list(glossary)
        active_cache_scope = self._activate_cache_scope(cache_scope)
        active_glossary_key = glossary_key or _glossary_cache_key(glossary_values, source_language, target_language)
        active_entries = entries_for_language_pair(glossary_values, source_language, target_language)
        return translate_with_glossary(
            text,
            active_entries,
            lambda fragment: self._raw_translate(
                fragment, source_language, target_language, active_cache_scope, active_glossary_key
            ),
        )

    def translate_many(
        self,
        texts: Iterable[str],
        source_language: str,
        target_language: str,
        glossary: Iterable[object],
        cache_scope: str | None = None,
        glossary_key: str | None = None,
    ) -> list[str]:
        glossary_values = list(glossary)
        active_cache_scope = self._activate_cache_scope(cache_scope)
        active_glossary_key = glossary_key or _glossary_cache_key(glossary_values, source_language, target_language)
        return [
            self.translate(
                text,
                source_language,
                target_language,
                glossary_values,
                active_cache_scope,
                active_glossary_key,
            )
            for text in texts
        ]
