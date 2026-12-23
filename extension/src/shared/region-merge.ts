import type { Rect, RegionCandidate, RegionEntry } from "./types.ts";
import { anchorRelRect, finiteRect, rectArea, rectCenterDistance, rectIntersectionArea, rectIoU } from "./geometry.ts";
import { comparisonRegionText, comparisonTextContains, normalizeRegionText, textContainsWholeFragment } from "./region-text.ts";

// Geometry and bookkeeping for the persistent translation store.
//
// Everything here is deliberately a pure function over plain objects: the
// overlay lifetime rules (which bubble is still the same bubble, which strip
// of the page still needs OCR) are the part of this extension most likely to
// regress silently, and this file is what `extension/tests` exercises without
// a browser.
//
// Coordinate systems used below:
//   document rect  - { left, top, width, height } in CSS pixels from the
//                    document origin. Stable across scrolling.
//   element anchor - fractions of an anchor element's border box, so an
//                    overlay follows its panel when lazy loading reflows the
//                    page.
//   capture region - { x, y, width, height } normalized to the viewport, the
//                    shape `background.js` already crops screenshots with.
export const DEFAULT_IOU_THRESHOLD = 0.45;

export const DEFAULT_TEXT_PROXIMITY_RATIO = 0.1;

export const DEFAULT_MAX_ENTRIES = 600;

// A tight OCR fragment is only a duplicate when almost all of its box sits
// inside the complete bubble's box. Text alone is not enough: dialogue such
// as "No" can naturally recur in adjacent bubbles.
export const CONTAINED_REGION_OVERLAP_RATIO = 0.85;

// OCR fragments with one confused glyph cannot always satisfy text
// containment. Geometry alone is therefore allowed only under a materially
// stricter threshold than normal text+geometry containment.
export const FUZZY_CONTAINED_REGION_OVERLAP_RATIO = 0.95;

export const GEOMETRY_ONLY_MAX_AREA_RATIO = 0.9;

// How many times a capture may cover a stored bubble without finding it again
// before it is treated as gone. OCR occasionally misses a bubble it read a
// moment ago, so one miss is not enough to remove a translation.
export const DEFAULT_MAX_MISSES = 2;

/** What matching needs from a capture's region; `normalizedText` is reused when known. */
type Incoming = Pick<RegionCandidate, "documentRect" | "text"> & { anchor?: RegionCandidate["anchor"]; normalizedText?: string };

export interface MatchOptions {
  iouThreshold?: number;
  textProximity?: number;
  skip?: Set<string>;
}

export interface MergeOptions extends MatchOptions {
  now?: number;
  makeId?: () => string;
  maxEntries?: number;
  maxMisses?: number;
  /** The document area this capture actually read. */
  coveredRect?: Rect | null;
}

export interface MergeResult {
  entries: RegionEntry[];
  added: number;
  updated: number;
  dropped: number;
  collapsed: number;
}

let idCounter = 0;

export function isContainedDuplicate(innerRect: Rect, innerText: string, outerRect: Rect, outerText: string): boolean {
  const innerArea = rectArea(innerRect);
  const outerArea = rectArea(outerRect);
  const containment = innerArea > 0 ? rectIntersectionArea(innerRect, outerRect) / innerArea : 0;
  if (containment < CONTAINED_REGION_OVERLAP_RATIO) return false;

  const exactTextMatch = innerText === outerText || textContainsWholeFragment(outerText, innerText);
  const innerComparison = comparisonRegionText(innerText);
  const outerComparison = comparisonRegionText(outerText);
  const fuzzyTextMatch = innerComparison === outerComparison || comparisonTextContains(outerComparison, innerComparison);
  if (exactTextMatch || fuzzyTextMatch) return true;

  return containment >= FUZZY_CONTAINED_REGION_OVERLAP_RATIO
    && innerArea <= outerArea * GEOMETRY_ONLY_MAX_AREA_RATIO
    // A tiny unrelated caption can sit over a larger bubble. Do not erase it
    // on geometry alone; short text needs a textual containment signal.
    && innerComparison.length >= 3;
}

export function discardContainedCandidates<Candidate extends Incoming>(candidates: Candidate[]): Candidate[] {
  const values = (Array.isArray(candidates) ? candidates : []).filter(Boolean);
  return values.filter((candidate, index) => {
    const candidateRect = finiteRect(candidate?.documentRect);
    const candidateText = candidate?.normalizedText ?? normalizeRegionText(candidate?.text);
    if (!candidateRect || !candidateText) return true;
    const candidateArea = rectArea(candidateRect);

    return !values.some((outer, outerIndex) => {
      if (outerIndex === index) return false;
      const outerRect = finiteRect(outer?.documentRect);
      const outerText = outer?.normalizedText ?? normalizeRegionText(outer?.text);
      if (!outerRect || !outerText) return false;

      const outerArea = rectArea(outerRect);
      const candidateComparison = comparisonRegionText(candidateText);
      const outerComparison = comparisonRegionText(outerText);
      if (candidateText === outerText || candidateComparison === outerComparison) {
        // Retain one deterministic winner for identical overlapping OCR boxes.
        if (outerArea < candidateArea || (outerArea === candidateArea && outerIndex > index)) return false;
      } else if (!isContainedDuplicate(candidateRect, candidateText, outerRect, outerText)) {
        return false;
      }

      return isContainedDuplicate(candidateRect, candidateText, outerRect, outerText);
    });
  });
}

export function collapseContainedEntries(
  entries: RegionEntry[],
  coveredRect: Rect | null | undefined
): { collapsed: number; survivorIds: Set<string> } {
  const covered = finiteRect(coveredRect);
  if (!covered || !Array.isArray(entries) || entries.length < 2) return { collapsed: 0, survivorIds: new Set<string>() };
  const parent = entries.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]!]!;
      current = parent[current]!;
    }
    return current;
  };
  const join = (first: number, second: number) => {
    const firstRoot = find(first);
    const secondRoot = find(second);
    if (firstRoot !== secondRoot) parent[secondRoot] = firstRoot;
  };
  const eligible = (entry: RegionEntry | undefined) => {
    const rect = finiteRect(entry?.documentRect);
    return Boolean(rect && rectIntersectionArea(rect, covered) >= rectArea(rect) * 0.9);
  };

  for (let first = 0; first < entries.length; first += 1) {
    if (!eligible(entries[first])) continue;
    const firstRect = finiteRect(entries[first]?.documentRect);
    const firstText = entries[first]?.normalizedText ?? normalizeRegionText(entries[first]?.text);
    if (!firstRect || !firstText) continue;
    for (let second = first + 1; second < entries.length; second += 1) {
      if (!eligible(entries[second])) continue;
      const secondRect = finiteRect(entries[second]?.documentRect);
      const secondText = entries[second]?.normalizedText ?? normalizeRegionText(entries[second]?.text);
      if (!secondRect || !secondText) continue;
      if (
        isContainedDuplicate(firstRect, firstText, secondRect, secondText)
        || isContainedDuplicate(secondRect, secondText, firstRect, firstText)
      ) {
        join(first, second);
      }
    }
  }

  const groups = new Map<number, Array<{ entry: RegionEntry; index: number }>>();
  entries.forEach((entry, index) => {
    const root = find(index);
    const group = groups.get(root) || [];
    group.push({ entry, index });
    groups.set(root, group);
  });
  const remove = new Set<number>();
  const survivorIds = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((first, second) => (
      Number(second.entry.lastSeenAt || 0) - Number(first.entry.lastSeenAt || 0)
      || rectArea(second.entry.documentRect) - rectArea(first.entry.documentRect)
      || String(first.entry.id).localeCompare(String(second.entry.id))
    ));
    survivorIds.add(group[0]!.entry.id);
    for (const loser of group.slice(1)) remove.add(loser.index);
  }
  if (!remove.size) return { collapsed: 0, survivorIds };
  for (const index of [...remove].sort((first, second) => second - first)) entries.splice(index, 1);
  return { collapsed: remove.size, survivorIds };
}

export function nextEntryId(): string {
  idCounter += 1;
  return `wtr-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

// Decide whether an incoming OCR region describes a bubble the store already
// knows. Two independent signals are used because neither alone is enough:
// the element/IoU test survives OCR text jitter, and the text test survives a
// bubble being detected with a noticeably different box between captures.
export function findMatchingEntry(
  entries: RegionEntry[],
  candidate: Incoming,
  options: MatchOptions = {}
): RegionEntry | null {
  const iouThreshold = options.iouThreshold ?? DEFAULT_IOU_THRESHOLD;
  const textProximity = options.textProximity ?? DEFAULT_TEXT_PROXIMITY_RATIO * 800;
  const skip = options.skip ?? new Set<string>();

  const candidateRect = finiteRect(candidate?.documentRect);
  const candidateRel = anchorRelRect(candidate?.anchor);
  const candidateKey = candidate?.anchor?.kind === "element" ? candidate.anchor.key : null;
  const candidateText = candidate?.normalizedText ?? normalizeRegionText(candidate?.text);

  let best: RegionEntry | null = null;
  let bestScore = 0;

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || skip.has(entry.id)) continue;

    const entryKey = entry.anchor?.kind === "element" ? entry.anchor.key : null;
    const entryRect = finiteRect(entry.documentRect);
    const entryText = entry.normalizedText ?? normalizeRegionText(entry.text);

    let score = 0;
    if (candidateKey != null && entryKey === candidateKey) {
      score = rectIoU(candidateRel, anchorRelRect(entry.anchor));
    } else if (candidateKey == null && entryKey == null) {
      score = rectIoU(candidateRect, entryRect);
    }

    if (score < iouThreshold) {
      // A bubble can be re-detected with a quite different box after grouping
      // changes. Identical text nearby is then the stronger signal.
      const sameText = Boolean(candidateText) && candidateText === entryText;
      if (!sameText || rectCenterDistance(candidateRect, entryRect) > textProximity) continue;
      score = Math.max(score, iouThreshold);
    }

    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }

  return best;
}

export function makeEntry(candidate: RegionCandidate, now: number, makeId: () => string): RegionEntry {
  const text = String(candidate?.text ?? "");
  return {
    id: makeId(),
    anchor: candidate?.anchor || null,
    documentRect: candidate.documentRect,
    text,
    normalizedText: normalizeRegionText(text),
    translation: String(candidate?.translation ?? ""),
    confidence: Number(candidate?.confidence) || 0,
    sourceLanguage: String(candidate?.sourceLanguage ?? ""),
    targetLanguage: String(candidate?.targetLanguage ?? ""),
    provider: candidate.provider ?? "",
    lettering: candidate.lettering ?? null,
    createdAt: now,
    lastSeenAt: now
  };
}

export function updatedEntry(entry: RegionEntry, candidate: RegionCandidate, now: number): RegionEntry {
  const text = String(candidate?.text ?? "") || entry.text;
  return {
    ...entry,
    anchor: candidate?.anchor || entry.anchor,
    documentRect: finiteRect(candidate?.documentRect) || entry.documentRect,
    text,
    normalizedText: normalizeRegionText(text),
    // A seam re-detection can arrive without a translation when the server
    // filtered it out. Keeping the previous translation is what makes a
    // scrolled-back bubble reappear instantly instead of blinking.
    translation: String(candidate?.translation ?? "") || entry.translation,
    confidence: Number.isFinite(Number(candidate?.confidence)) ? Number(candidate.confidence) : entry.confidence,
    sourceLanguage: String(candidate?.sourceLanguage ?? "") || entry.sourceLanguage,
    targetLanguage: String(candidate?.targetLanguage ?? "") || entry.targetLanguage,
    provider: candidate.provider || entry.provider,
    // It is measured against the rectangle it came with.
    lettering: candidate.lettering ?? null,
    lastSeenAt: now
  };
}

// Fold a capture's regions into the store without disturbing bubbles the
// capture did not cover. Never mutates the input array.
//
// `coveredRect` is the document area this capture actually read. An entry
// inside it that the capture did not find again is a bubble that is no longer
// there - OCR noise from an earlier pass, or page that has since changed - and
// is dropped after `maxMisses` such passes. Without this a spurious patch,
// once stored, would stay on screen forever.
export function mergeRegions(entries: RegionEntry[], incoming: RegionCandidate[], options: MergeOptions = {}): MergeResult {
  const now = options.now ?? Date.now();
  const makeId = options.makeId ?? nextEntryId;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxMisses = options.maxMisses ?? DEFAULT_MAX_MISSES;
  const coveredRect = finiteRect(options.coveredRect);
  const working = (Array.isArray(entries) ? entries : []).filter(Boolean).slice();
  const consumed = new Set<string>();
  let added = 0;
  let updated = 0;

  // The local server normally removes contained OCR fragments before they
  // reach the browser. Keep this second guard at the rendering boundary so a
  // stale server or a future OCR provider cannot create two patches for A and
  // its contained subset B in the same capture.
  for (const candidate of discardContainedCandidates(incoming)) {
    if (!candidate) continue;
    const rect = finiteRect(candidate.documentRect);
    if (!rect) continue;

    const match = findMatchingEntry(working, { ...candidate, documentRect: rect }, { ...options, skip: consumed });
    if (match) {
      // One capture must not fold two distinct bubbles into a single entry.
      consumed.add(match.id);
      working[working.indexOf(match)] = updatedEntry(match, candidate, now);
      updated += 1;
      continue;
    }

    const entry = makeEntry({ ...candidate, documentRect: rect }, now, makeId);
    consumed.add(entry.id);
    working.push(entry);
    added += 1;
  }

  // A complete bubble can arrive in one capture and its line fragments in the
  // next overlap band. Incoming-only filtering misses that case, so collapse
  // the covered store component before deciding which old entries are absent.
  const collapse = collapseContainedEntries(working, coveredRect);
  for (const id of collapse.survivorIds) consumed.add(id);

  let dropped = 0;
  if (coveredRect) {
    for (let index = working.length - 1; index >= 0; index -= 1) {
      const entry = working[index]!;
      if (consumed.has(entry.id)) {
        if (entry.misses) working[index] = { ...entry, misses: 0 };
        continue;
      }
      // Only an entry the capture could actually have seen counts as missing.
      const rect = finiteRect(entry.documentRect);
      if (!rect || rectIntersectionArea(rect, coveredRect) < rectArea(rect) * 0.9) continue;

      const misses = (Number(entry.misses) || 0) + 1;
      if (misses > maxMisses) {
        working.splice(index, 1);
        dropped += 1;
      } else {
        working[index] = { ...entry, misses };
      }
    }
  }

  if (working.length > maxEntries) {
    working.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    working.splice(0, working.length - maxEntries);
  }

  return { entries: working, added, updated, dropped, collapsed: collapse.collapsed };
}
