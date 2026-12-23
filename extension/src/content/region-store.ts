import type { MergeResult } from "../shared/region-merge.ts";
import type { Rect, RegionCandidate, RegionEntry } from "../shared/types.ts";
import { mergeRegions } from "../shared/region-merge.ts";

const MAX_STORE_ENTRIES = 600;
// Session storage holds 10 MB for all tabs together. Text is small; the images
// that erase the original letters are what fills it.
const MAX_REMEMBERED_IMAGE_CHARACTERS = 2_000_000;

// ---------------------------------------------------------------------------
// The translation store for the episode currently being read.
// ---------------------------------------------------------------------------
export class RegionStore {
  entries: RegionEntry[] = [];
  scope = "";

  setScope(scope: string): boolean {
    if (scope === this.scope) return false;
    this.scope = scope;
    this.entries = [];
    return true;
  }

  hydrate(entries: RegionEntry[]): void {
    this.entries = entries.filter((entry) => entry?.id && entry?.documentRect);
  }

  merge(candidates: RegionCandidate[], coveredRect: Rect): MergeResult {
    const result = mergeRegions(this.entries, candidates, {
      maxEntries: MAX_STORE_ENTRIES,
      // "Same text, roughly here" has to mean something relative to how much
      // page the reader can see, not a fixed pixel count.
      textProximity: Math.max(1, window.innerHeight || 1) * 0.1,
      // Lets a patch the capture no longer finds be retired instead of
      // hanging over artwork that has no bubble.
      coveredRect
    });
    this.entries = result.entries;
    return result;
  }

  /**
   * The entries to remember across a reload. Past the storage budget the ones
   * seen longest ago go without their lettering until they are read again.
   */
  snapshot(budget = MAX_REMEMBERED_IMAGE_CHARACTERS): RegionEntry[] {
    const withoutImage = new Set<string>();
    let used = 0;
    for (const entry of [...this.entries].sort((a, b) => b.lastSeenAt - a.lastSeenAt)) {
      used += entry.lettering?.image.length ?? 0;
      if (used > budget) withoutImage.add(entry.id);
    }
    return this.entries.map((entry) => withoutImage.has(entry.id) ? { ...entry, lettering: null } : entry);
  }

  anchorKeys(): Set<string> {
    const keys = new Set<string>();
    for (const entry of this.entries) {
      if (entry.anchor?.kind === "element") keys.add(entry.anchor.key);
    }
    return keys;
  }

  clear(): void {
    this.entries = [];
  }

  remove(id: string): RegionEntry | null {
    const index = this.entries.findIndex((entry) => entry?.id === id);
    if (index < 0) return null;
    return this.entries.splice(index, 1)[0] || null;
  }
}
