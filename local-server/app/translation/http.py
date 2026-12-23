"""Pooled HTTPS requests to the translation providers."""
from __future__ import annotations

import http.client
import json
from threading import Lock
from typing import Any
from urllib.parse import urlsplit

from .providers import ProviderRequestError, provider_label


def _api_message(payload: bytes) -> str:
    """Read only a concise provider message; never expose request headers or keys."""
    if not payload:
        return ""
    try:
        parsed = json.loads(payload.decode("utf-8", errors="replace"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return ""
    if isinstance(parsed, dict):
        error = parsed.get("error")
        if isinstance(error, dict):
            value = error.get("message") or error.get("code")
            return str(value) if value else ""
        value = parsed.get("message") or parsed.get("detail")
        return str(value) if value else ""
    return ""


def _api_error_code(payload: bytes) -> int | None:
    """Azure Translator's six-digit error code (403001 = free quota used up)."""
    try:
        parsed = json.loads(payload.decode("utf-8", errors="replace")) if payload else None
    except json.JSONDecodeError:
        return None
    error = parsed.get("error") if isinstance(parsed, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    try:
        return int(code) if code is not None else None
    except (TypeError, ValueError):
        return None


#: Azure answers 403 with this code once an F0 resource's monthly 2M characters
#: are spent.
AZURE_FREE_QUOTA_EXCEEDED_CODE = 403001


def _provider_http_error(provider: str, status: int, payload: bytes) -> ProviderRequestError:
    detail = _api_message(payload)
    status = int(status)
    label = provider_label(provider)
    if provider == "deepl" and status == 456:
        message = "DeepL API Free의 월간 번역 한도를 초과했습니다. 다른 엔진으로 전환합니다."
    elif provider == "azure" and status == 403 and _api_error_code(payload) == AZURE_FREE_QUOTA_EXCEEDED_CODE:
        message = "Azure Translator 무료 등급(F0)의 이번 달 200만 자 한도를 모두 사용했습니다. 다른 엔진으로 전환합니다."
    elif status == 429:
        message = f"{label}의 요청 한도에 도달했습니다. 잠시 후 다시 시도하거나 다른 엔진을 사용하세요."
    elif status == 401:
        message = f"{label} API 키를 확인하세요."
    elif status == 403:
        message = f"{label}을 사용할 수 없습니다. 무료 할당량, 리전 또는 API 권한을 확인하세요."
    elif status == 400:
        message = f"{label}이 이 언어 조합 또는 요청을 지원하지 않습니다."
    else:
        message = f"{label} 번역 요청에 실패했습니다."
    if detail and status not in {400, 401, 403, 429, 456}:
        message = f"{message} ({detail[:160]})"
    return ProviderRequestError(provider, message, status)


# A preferred cloud provider must fail quickly enough for the other provider to
# be useful during a visible-screen scan.
PROVIDER_REQUEST_TIMEOUT_SECONDS = 10


class ProviderConnectionError(OSError):
    """The request never reached the provider, so retrying it is safe."""


class KeepAliveHttpClient:
    """A tiny pooled HTTPS client for the translation providers.

    Opening a fresh connection per request costs a TCP round trip plus a full
    TLS handshake before any text is translated - measured at roughly 0.6 s to
    DeepL from here, paid on *every* screen the reader scrolls to. Holding one
    connection per host removes that from all but the first request.

    Providers drop idle keep-alive connections without warning, so a pooled
    connection that fails before a response arrives is retried once on a fresh
    one. A connection that already produced a response is never retried.
    """

    def __init__(self, connection_factory=None, timeout: float = PROVIDER_REQUEST_TIMEOUT_SECONDS) -> None:
        self._connection_factory = connection_factory or self._default_connection
        self._timeout = timeout
        self._lock = Lock()
        self._connections: dict[tuple[str, str, int | None], Any] = {}

    @staticmethod
    def _default_connection(scheme: str, host: str, port: int | None, timeout: float):
        if scheme == "http":
            return http.client.HTTPConnection(host, port, timeout=timeout)
        return http.client.HTTPSConnection(host, port, timeout=timeout)

    def _discard(self, key: tuple[str, str, int | None]) -> None:
        connection = self._connections.pop(key, None)
        if connection is None:
            return
        try:
            connection.close()
        except OSError:
            pass

    def close(self) -> None:
        with self._lock:
            for key in list(self._connections):
                self._discard(key)

    def post(self, url: str, headers: dict[str, str], body: bytes) -> tuple[int, bytes]:
        parts = urlsplit(url)
        if not parts.hostname:
            raise ProviderConnectionError(f"invalid provider url: {url}")
        key = (parts.scheme or "https", parts.hostname, parts.port)
        target = parts.path or "/"
        if parts.query:
            target = f"{target}?{parts.query}"
        request_headers = {**headers, "Connection": "keep-alive"}

        with self._lock:
            last_error: Exception | None = None
            for _ in range(2):
                pooled = self._connections.get(key)
                connection = pooled or self._connection_factory(*key, self._timeout)
                try:
                    connection.request("POST", target, body=body, headers=request_headers)
                    response = connection.getresponse()
                    # The body must be drained before the connection can serve
                    # another request.
                    payload = response.read()
                except (http.client.HTTPException, OSError) as error:
                    self._discard(key)
                    try:
                        connection.close()
                    except OSError:
                        pass
                    last_error = error
                    if pooled is None:
                        # A brand new connection failed: the provider really is
                        # unreachable, so there is nothing to retry.
                        break
                    continue

                if getattr(response, "will_close", True):
                    self._discard(key)
                    try:
                        connection.close()
                    except OSError:
                        pass
                else:
                    self._connections[key] = connection
                return int(response.status), payload

        raise ProviderConnectionError(str(last_error) if last_error else "provider request failed")


_http_client = KeepAliveHttpClient()


def post_json(provider: str, url: str, headers: dict[str, str], payload: object) -> object:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    try:
        status, response_body = _http_client.post(url, headers, body)
    except (TimeoutError, OSError) as error:
        raise ProviderRequestError(provider, f"{provider_label(provider)}에 연결하지 못했습니다.") from error
    if status >= 400:
        raise _provider_http_error(provider, status, response_body)
    try:
        return json.loads(response_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ProviderRequestError(provider, f"{provider_label(provider)}의 응답을 읽지 못했습니다.") from error
