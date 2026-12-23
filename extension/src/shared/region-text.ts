// OCR re-reads the same lettering slightly differently between captures.
// Compare on a form that ignores width/compatibility variants, casing, and
// the line breaks that grouping introduces.
export function normalizeRegionText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function textContainsWholeFragment(fullText: string, fragment: string): boolean {
  if (!fullText || !fragment) return false;
  const start = fullText.indexOf(fragment);
  if (start < 0) return false;
  // Do not turn a short Latin OCR fragment such as "he" into a duplicate of
  // an unrelated word such as "the". CJK text has no word spaces, so its
  // normalized substring remains a useful containment signal.
  if (!/[a-z0-9]/i.test(fragment)) return true;
  const before = start > 0 ? fullText[start - 1] : "";
  const afterIndex = start + fragment.length;
  const after = afterIndex < fullText.length ? fullText[afterIndex] : "";
  return !/[a-z0-9]/i.test(before) && !/[a-z0-9]/i.test(after);
}

export function comparisonRegionText(value: unknown): string {
  return normalizeRegionText(value)
    .replace(/[\s\p{P}\p{S}_]+/gu, "")
    // These are OCR comparison keys only. Displayed OCR text remains exactly
    // as Paddle returned it, while common digit/letter confusions compare as
    // one value.
    .replace(/[0o]/g, "o")
    .replace(/[1li]/g, "i")
    .replace(/[5s]/g, "s")
    .replace(/[8b]/g, "b")
    .replace(/[2z]/g, "z");
}

export function comparisonTextContains(fullText: string, fragment: string): boolean {
  if (!fullText || !fragment || fullText.length < fragment.length) return false;
  // A one/two-character Latin OCR piece is too ambiguous after whitespace
  // removal ("he" must not match "the"). CJK remains safe because it has
  // no Latin characters to trigger this guard.
  if (/[a-z0-9]/i.test(fragment) && fragment.length < 3) return false;
  return fullText.includes(fragment);
}
