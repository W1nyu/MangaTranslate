export const MAX_TRANSLATION_LOG_TEXT_LENGTH = 2_000;

export function cleanLogText(value: unknown): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, MAX_TRANSLATION_LOG_TEXT_LENGTH);
}

export function normalizedLogText(value: unknown): string {
  return cleanLogText(value).normalize("NFKC").replace(/\s+/g, " ");
}

export function cleanLogCode(value: unknown): string {
  return cleanLogText(value).toLowerCase().slice(0, 32);
}
