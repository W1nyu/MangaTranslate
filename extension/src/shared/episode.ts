/**
 * The key one chapter's memory is filed under. A chapter can be chosen by query
 * parameters, while the hash is normally just the reading position inside it.
 */
export function episodeScope(value: unknown): string | null {
  try {
    const url = new URL(String(value));
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}
