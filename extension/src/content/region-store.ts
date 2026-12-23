import type { MergeResult } from "../shared/region-merge.ts";
import type { Rect, RegionCandidate, RegionEntry } from "../shared/types.ts";
import { mergeRegions } from "../shared/region-merge.ts";

const MAX_STORE_ENTRIES = 600;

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
