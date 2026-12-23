import type { AppendLogRequest } from "../shared/messages.ts";
import type { TranslationLogEntry } from "../shared/types.ts";
import { createSessionWriteQueue } from "./session-queue.ts";
import { cleanLogCode, cleanLogText, normalizedLogText } from "./text.ts";

const TRANSLATION_LOGS_KEY = "translationLogs";

type TranslationLogs = Record<string, { scope: string; entries: TranslationLogEntry[] }>;

export const MAX_TRANSLATION_LOG_ENTRIES = 400;

export function translationLogDedupeKey(entry: TranslationLogEntry): string {
  return [
    normalizedLogText(entry.original),
    normalizedLogText(entry.translation),
    cleanLogCode(entry.sourceLanguage),
    cleanLogCode(entry.targetLanguage),
    cleanLogCode(entry.provider)
  ].join("\u001f");
}

export const serializeTranslationLogOperation = createSessionWriteQueue();

export async function getTranslationLogs(): Promise<TranslationLogs> {
  const stored = await chrome.storage.session.get<{ [TRANSLATION_LOGS_KEY]?: TranslationLogs }>(TRANSLATION_LOGS_KEY);
  return stored[TRANSLATION_LOGS_KEY] || {};
}

export async function saveTranslationLogs(logs: TranslationLogs): Promise<void> {
  await chrome.storage.session.set({ [TRANSLATION_LOGS_KEY]: logs });
}

export async function clearTranslationLog(tabId: number, scope: string | null = null): Promise<boolean> {
  return serializeTranslationLogOperation(async () => {
    const logs = await getTranslationLogs();
    const key = String(tabId);
    const current = logs[key];
    if (!current || (scope && current.scope !== scope)) return false;
    delete logs[key];
    await saveTranslationLogs(logs);
    return true;
  });
}

export async function getTranslationLog(tabId: number, scope: string): Promise<TranslationLogEntry[]> {
  return serializeTranslationLogOperation(async () => {
    const logs = await getTranslationLogs();
    const key = String(tabId);
    const current = logs[key];
    if (!current || current.scope === scope) {
      return Array.isArray(current?.entries) ? current.entries : [];
    }

    // A same-tab SPA navigation can change its chapter URL without closing the
    // tab. Never let a previous chapter's dialogue leak into the new log view.
    delete logs[key];
    await saveTranslationLogs(logs);
    return [];
  });
}

export async function appendTranslationLog(
  tabId: number,
  scope: string,
  message: AppendLogRequest
): Promise<{ appended: number; count: number }> {
  return serializeTranslationLogOperation(async () => {
    const logs = await getTranslationLogs();
    const key = String(tabId);
    const current = logs[key];
    const record = current?.scope === scope && Array.isArray(current.entries)
      ? { scope, entries: current.entries }
      : { scope, entries: [] };
    const seen = new Set(record.entries.map(translationLogDedupeKey));
    const sourceLanguage = cleanLogCode(message.sourceLanguage);
    const targetLanguage = cleanLogCode(message.targetLanguage);
    const provider = cleanLogCode(message.provider);
    const timestamp = Date.now();
    let appended = 0;

    for (const candidate of Array.isArray(message.entries) ? message.entries : []) {
      const original = cleanLogText(candidate?.original);
      const translation = cleanLogText(candidate?.translation);
      if (!original || !translation) continue;

      const entry = { original, translation, sourceLanguage, targetLanguage, provider, timestamp };
      const dedupeKey = translationLogDedupeKey(entry);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      record.entries.push(entry);
      appended += 1;
    }

    if (record.entries.length > MAX_TRANSLATION_LOG_ENTRIES) {
      record.entries.splice(0, record.entries.length - MAX_TRANSLATION_LOG_ENTRIES);
    }
    logs[key] = record;
    await saveTranslationLogs(logs);
    return { appended, count: record.entries.length };
  });
}
