import type { PaidUsageSnapshot, TranslateImageRequest, TranslateImageResponse, WarmupRequest } from "../shared/api.generated.ts";
import type { RuntimeStatus, ServerHealth, WarmupResult } from "../shared/messages.ts";
import { DEFAULT_SETTINGS, validateServerUrl } from "../shared/settings.ts";
import type { Settings } from "../shared/types.ts";

export class ServerError extends Error {
  readonly status: number;
  /** How long the server asked callers to wait, in milliseconds. */
  readonly retryAfter: number | null;

  constructor(message: string, status: number, retryAfter: number | null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** The local server's origin. Anything that is not this computer throws. */
export function serverOrigin(value?: string): string {
  return validateServerUrl(value || DEFAULT_SETTINGS.serverUrl);
}

function postJson(body: object): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function requestJson<Result>(url: string, options: RequestInit, timeoutMs = 35000): Promise<Result> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const retryAfterSeconds = Number(response.headers.get("retry-after"));
      throw new ServerError(
        data.detail || data.message || `로컬 서버 오류 (${response.status})`,
        response.status,
        retryAfterSeconds > 0 ? Math.round(retryAfterSeconds * 1_000) : null
      );
    }
    return data;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("로컬 서버가 응답하지 않아요");
    }
    // fetch reports an unreachable server only as a TypeError.
    if (error instanceof TypeError) throw new Error("로컬 서버를 켜 주세요");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function healthCheck(serverUrl?: string): Promise<ServerHealth> {
  return requestJson(`${serverOrigin(serverUrl)}/health`, { method: "GET" }, 5000);
}

export async function runtimeStatus(serverUrl?: string): Promise<RuntimeStatus> {
  const extensionVersion = chrome.runtime.getManifest().version;
  try {
    const health = await healthCheck(serverUrl);
    const serverVersion = typeof health?.version === "string" ? health.version : null;
    return {
      extensionVersion,
      serverVersion,
      compatible: Boolean(serverVersion && serverVersion === extensionVersion),
      health
    };
  } catch (error) {
    return {
      extensionVersion,
      serverVersion: null,
      compatible: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function paidUsage(serverUrl?: string): Promise<PaidUsageSnapshot> {
  return requestJson(`${serverOrigin(serverUrl)}/v1/paid-usage`, { method: "GET" }, 5000);
}

export async function warmupOcr(settings: Settings): Promise<WarmupResult> {
  const request: WarmupRequest = {
    sourceLanguage: settings.sourceLanguage,
    targetLanguage: settings.targetLanguage,
    translationProvider: settings.translationProvider,
    allowPaidFallback: settings.allowPaidFallback
  };
  return requestJson(`${serverOrigin(settings.serverUrl)}/v1/warmup`, postJson(request), 180000);
}

export async function translateImage(serverUrl: string, request: TranslateImageRequest): Promise<TranslateImageResponse> {
  return requestJson(`${serverOrigin(serverUrl)}/v1/translate-image`, postJson(request));
}
