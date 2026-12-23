import type { GlossaryRule } from "./types.ts";

export function normalizeEntry(entry: Partial<GlossaryRule>): GlossaryRule {
  return {
    id: entry.id || crypto.randomUUID(),
    source: String(entry.source || "").trim(),
    target: String(entry.target || "").trim(),
    sourceLanguage: entry.sourceLanguage || "en",
    targetLanguage: entry.targetLanguage || "ko",
    enabled: entry.enabled !== false,
    caseSensitive: Boolean(entry.caseSensitive),
    wholeWord: entry.wholeWord !== false,
    priority: Number.isFinite(Number(entry.priority)) ? Number(entry.priority) : 0
  };
}

export function validateEntry(entry: Partial<GlossaryRule>): { normalized: GlossaryRule; errors: string[] } {
  const normalized = normalizeEntry(entry);
  const errors: string[] = [];
  if (!normalized.source) errors.push("원문 표현을 입력하세요.");
  if (!normalized.target) errors.push("지정 번역을 입력하세요.");
  if (normalized.source.length > 160) errors.push("원문 표현은 160자 이하로 입력하세요.");
  if (normalized.target.length > 160) errors.push("지정 번역은 160자 이하로 입력하세요.");
  return { normalized, errors };
}

export function entriesForLanguage(
  entries: Partial<GlossaryRule>[],
  sourceLanguage: string,
  targetLanguage: string
): GlossaryRule[] {
  return entries
    .map(normalizeEntry)
    .filter((entry) => entry.enabled && entry.sourceLanguage === sourceLanguage && entry.targetLanguage === targetLanguage)
    .sort((a, b) => b.priority - a.priority || b.source.length - a.source.length);
}
