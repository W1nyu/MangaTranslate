// Every message that crosses between the popup, the settings page, the service
// worker, and the content script, with the reply each one gets.
import type { PaidUsageSnapshot, TranslateImageResponse } from "./api.generated.ts";
import type { CaptureRegion, GlossaryRule, RegionEntry, Settings, TranslationLogEntry } from "./types.ts";

export interface ProviderState {
  configured: boolean;
  available: boolean;
}

export interface ServerHealth {
  version?: string;
  supportedOcrLanguages?: string[];
  translationProviders?: Record<string, ProviderState>;
  paidFallbackAvailable?: boolean;
  paidUsage?: PaidUsageSnapshot;
}

export interface WarmupResult {
  translationProvider?: string;
  providerFallbackReason?: string | null;
  usesPaidApi?: boolean;
}

export interface RuntimeStatus {
  extensionVersion: string;
  serverVersion: string | null;
  compatible: boolean;
  health?: ServerHealth;
  error?: string;
}

export type CapturedTranslation = TranslateImageResponse & { captureRegion: CaptureRegion };

export type FrameResult =
  | { throttled: true; retryAfter: number }
  | { throttled: false; unchanged: true }
  | { throttled: false; unchanged?: false; payload: CapturedTranslation };

export interface TranslateFrameRequest {
  settings: Settings;
  glossary: GlossaryRule[];
  cacheScope: string;
  captureRegion: CaptureRegion | null;
  captureViewport: { width: number; height: number; devicePixelRatio: number };
  bypassFrameSkip: boolean;
  captureToken: number;
}

export interface AppendLogRequest {
  cacheScope: string;
  sourceLanguage: string;
  targetLanguage: string;
  provider: string;
  entries: Array<{ original: string; translation: string }>;
}

interface Exchange<Request, Reply> {
  request: Request;
  reply: Reply;
}

type NoFields = Record<never, never>;
/** The popup names its tab; the content script is recognised by its sender. */
type TabTarget = { tabId?: number };

/** Handled by the service worker. */
export interface WorkerMessages {
  GET_TAB_STATE: Exchange<TabTarget, { enabled: boolean }>;
  SET_TAB_ENABLED: Exchange<TabTarget & { enabled: boolean }, { enabled: boolean }>;
  REQUEST_RESCAN: Exchange<TabTarget & { reason?: string }, NoFields>;
  START_REGION_SELECTION: Exchange<TabTarget, NoFields>;
  GET_ORIGINAL_TEXT: Exchange<TabTarget, OriginalText>;
  GET_TRANSLATION_LOG: Exchange<TabTarget & { cacheScope: string }, { entries: TranslationLogEntry[]; count: number }>;
  CLEAR_TRANSLATION_LOG: Exchange<TabTarget & { cacheScope: string }, NoFields>;
  APPEND_TRANSLATION_LOG: Exchange<AppendLogRequest, { appended: number }>;
  GET_REGION_MEMORY: Exchange<{ cacheScope: string }, { entries: RegionEntry[] }>;
  SAVE_REGION_MEMORY: Exchange<{ cacheScope: string; entries: RegionEntry[] }, NoFields>;
  SETTINGS_CHANGED: Exchange<TabTarget, NoFields>;
  TRANSLATE_VISIBLE_FRAME: Exchange<TranslateFrameRequest, FrameResult>;
  GET_RUNTIME_STATUS: Exchange<{ serverUrl?: string }, { runtime: RuntimeStatus }>;
  GET_PAID_USAGE: Exchange<{ serverUrl?: string }, { usage: PaidUsageSnapshot }>;
  WARMUP_OCR: Exchange<{ settings: Settings }, { warmup: WarmupResult }>;
}

export interface OriginalText {
  text: string;
  count: number;
}

/** Handled by the content script. */
export interface ContentMessages {
  TRANSLATOR_STATE: Exchange<{ enabled: boolean }, NoFields>;
  REQUEST_RESCAN: Exchange<{ reason: string }, NoFields>;
  SETTINGS_CHANGED: Exchange<NoFields, NoFields>;
  CAPTURE_COMPLETED: Exchange<{ captureToken: number }, NoFields>;
  START_REGION_SELECTION: Exchange<NoFields, NoFields>;
  GET_ORIGINAL_TEXT: Exchange<NoFields, OriginalText>;
}

type MessageUnion<Map extends { [Type in keyof Map]: Exchange<unknown, unknown> }> = {
  [Type in keyof Map]: { type: Type } & Map[Type]["request"];
}[keyof Map];

export type WorkerMessage = MessageUnion<WorkerMessages>;
export type ContentMessage = MessageUnion<ContentMessages>;

export type WorkerMessageOf<Type extends keyof WorkerMessages> = { type: Type } & WorkerMessages[Type]["request"];
export type WorkerReply<Type extends keyof WorkerMessages> = WorkerMessages[Type]["reply"];

/** Ask the service worker, turning an `{ ok: false }` reply into an exception. */
export async function askWorker<Type extends keyof WorkerMessages>(
  message: WorkerMessageOf<Type>
): Promise<WorkerReply<Type>> {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || "확장 프로그램이 응답하지 않습니다.");
  return response;
}
