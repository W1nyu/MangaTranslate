import type { CaptureRegion, Rect } from "./types.ts";
import { type Loose, finiteRect, normalizedCaptureRegion, isFiniteNumber } from "./geometry.ts";

/** A vertical stretch of the document, in CSS pixels. */
export interface Range {
  top: number;
  bottom: number;
}

export interface BandOptions {
  coverage?: Range[];
  viewport?: { pageTop: number; height: number };
  captureRegion?: CaptureRegion | null;
  sameContext?: boolean;
  overlapPx?: number;
  minBandPx?: number;
  maxBandRatio?: number;
  maxRanges?: number;
}

export interface CapturePlan {
  mode: "full" | "band" | "none";
  captureRegion: CaptureRegion | null;
  band: Range | null;
  coverage: Range[];
}

// Roughly one speech bubble tall. A bubble sitting across the seam between
// the already-scanned area and a freshly revealed strip must appear complete
// in the strip, otherwise OCR reads half a sentence.
export const DEFAULT_BAND_OVERLAP_PX = 130;

// Below this the newly revealed strip cannot hold readable lettering. Leave
// it unscanned and let it accumulate instead of paying for a whole capture.
export const DEFAULT_MIN_BAND_PX = 48;

// Past this fraction of the scanned region a strip is no cheaper than simply
// rescanning the viewport, and a full scan resynchronizes any drift.
export const DEFAULT_MAX_BAND_RATIO = 0.72;

// Bounds how many separate read ranges are remembered for one episode.
export const MAX_COVERAGE_RANGES = 24;

// ---------------------------------------------------------------------------
// Coverage: which document ranges have already been read.
//
// A single "last band" is not enough. A reader who scrolls down a few screens
// and then back up is returning to page that was read minutes ago, and should
// see it repaint instantly rather than wait for another OCR pass.
// ---------------------------------------------------------------------------
export function normalizeRange(value: Loose<Range>): Range | null {
  const top = Number(value?.top);
  const bottom = Number(value?.bottom);
  if (![top, bottom].every(isFiniteNumber) || bottom <= top) return null;
  return { top, bottom };
}

// A capture plan is calculated before the overlay is hidden for its
// screenshot. If the reader scrolls in those two animation frames, coverage
// must follow the rectangle actually captured, not the earlier plan.
export function coverageRangeForRect(value: Loose<Rect>): Range | null {
  const rect = finiteRect(value);
  return rect ? { top: rect.top, bottom: rect.top + rect.height } : null;
}

export function addCoverage(ranges: Range[], band: Loose<Range>, options: { maxRanges?: number } = {}): Range[] {
  const added = normalizeRange(band);
  const existing = (Array.isArray(ranges) ? ranges : []).map(normalizeRange).filter((range) => range !== null);
  if (!added) return existing;
  const maxRanges = options.maxRanges ?? MAX_COVERAGE_RANGES;

  const merged: Range[] = [];
  let current = { ...added };
  for (const range of [...existing, added].sort((a, b) => a.top - b.top)) {
    if (!merged.length) {
      merged.push({ ...range });
      continue;
    }
    const last = merged[merged.length - 1]!;
    // Touching ranges are joined: there is no unread page between them.
    if (range.top <= last.bottom) {
      last.bottom = Math.max(last.bottom, range.bottom);
    } else {
      merged.push({ ...range });
    }
  }
  current = merged.find((range) => range.top <= added.top && range.bottom >= added.bottom) || added;

  if (merged.length > maxRanges) {
    // Keep the ranges nearest what is being read now; distant ones are the
    // least likely to be revisited and the most likely to have reflowed.
    const distance = (range: Range) => Math.max(0, Math.max(current.top - range.bottom, range.top - current.bottom));
    merged.sort((a, b) => distance(a) - distance(b));
    merged.length = maxRanges;
    merged.sort((a, b) => a.top - b.top);
  }
  return merged;
}

// The smallest interval inside [top, bottom] that contains every unread point,
// or null when the whole span has already been read.
export function uncoveredSpan(ranges: Range[], top: number, bottom: number): Range | null {
  const span = normalizeRange({ top, bottom });
  if (!span) return null;
  const sorted = (Array.isArray(ranges) ? ranges : [])
    .map(normalizeRange)
    .filter((range) => range !== null)
    .sort((a, b) => a.top - b.top);

  let first: number | null = null;
  let last: number | null = null;
  let cursor = span.top;
  for (const range of sorted) {
    if (range.bottom <= cursor) continue;
    if (range.top >= span.bottom) break;
    if (range.top > cursor) {
      if (first === null) first = cursor;
      last = Math.min(range.top, span.bottom);
    }
    cursor = Math.max(cursor, range.bottom);
    if (cursor >= span.bottom) break;
  }
  if (cursor < span.bottom) {
    if (first === null) first = cursor;
    last = span.bottom;
  }
  return first === null || last === null || last <= first ? null : { top: first, bottom: last };
}

// Hold back the part of a band where a bubble was cut off by the capture edge.
//
// Without this the reader would lose that bubble entirely: the capture claims
// the range as read, the server refused to translate a half-visible bubble,
// and the next scroll would then skip the area as already done.
export function trimBandForClipped(band: Loose<Range>, clipped: Array<Rect & { edges?: string[] }>): Range | null {
  const range = normalizeRange(band);
  if (!range) return null;
  let { top, bottom } = range;

  for (const region of Array.isArray(clipped) ? clipped : []) {
    const rect = finiteRect(region);
    if (!rect) continue;
    const edges = region.edges ?? [];
    const rectTop = rect.top;
    const rectBottom = rect.top + rect.height;
    // The bubble continues past the bottom of the capture, so nothing from
    // this region downward may be treated as read.
    if (edges.includes("bottom")) bottom = Math.min(bottom, rectTop);
    if (edges.includes("top")) top = Math.max(top, rectBottom);
  }
  return bottom > top ? { top, bottom } : null;
}

// Work out how much of the page still needs OCR.
//
// Returns one of:
//   full - read the whole selected region (first scan, resize, jump to a
//          completely unread part of the episode)
//   band - read only the unread strip; OCR cost falls roughly with its height
//   none - every pixel on screen has already been read, so the store alone
//          repaints it with no capture and no server round trip
export function incrementalBand(options: BandOptions = {}): CapturePlan {
  const viewportHeight = Math.max(1, Number(options.viewport?.height) || 0);
  const pageTop = Number(options.viewport?.pageTop) || 0;
  const requested = options.captureRegion ?? null;
  const base = normalizedCaptureRegion(requested) || { x: 0, y: 0, width: 1, height: 1 };
  const overlapPx = options.overlapPx ?? DEFAULT_BAND_OVERLAP_PX;
  const minBandPx = options.minBandPx ?? DEFAULT_MIN_BAND_PX;
  const maxBandRatio = options.maxBandRatio ?? DEFAULT_MAX_BAND_RATIO;
  const sameContext = options.sameContext !== false;

  const regionTop = pageTop + base.y * viewportHeight;
  const regionHeight = base.height * viewportHeight;
  const regionBottom = regionTop + regionHeight;
  const currentBand = { top: regionTop, bottom: regionBottom };
  const coverage = sameContext ? (Array.isArray(options.coverage) ? options.coverage : []) : [];
  // `band` is what this capture would read. The caller narrows it before
  // committing it to coverage, because a bubble clipped by the capture edge
  // must stay unread.
  const fullScan: CapturePlan = {
    mode: "full",
    captureRegion: requested,
    band: currentBand,
    coverage: addCoverage(coverage, currentBand, options)
  };
  if (!coverage.length) return fullScan;

  const unread = uncoveredSpan(coverage, regionTop, regionBottom);
  if (!unread) return { mode: "none", captureRegion: requested, band: null, coverage };

  // Judge "is this worth a capture?" on the unread page alone. The seam
  // overlap below only exists so a bubble crossing the boundary is captured
  // whole; counting it would make every scroll nudge look scannable. Leaving
  // coverage untouched lets successive nudges accumulate into a real strip.
  if (unread.bottom - unread.top < minBandPx) {
    return { mode: "none", captureRegion: requested, band: null, coverage };
  }

  const strip = {
    top: Math.max(regionTop, unread.top - overlapPx),
    bottom: Math.min(regionBottom, unread.bottom + overlapPx)
  };
  const stripHeight = strip.bottom - strip.top;
  if (stripHeight >= regionHeight * maxBandRatio) return fullScan;

  return {
    mode: "band",
    captureRegion: {
      x: base.x,
      y: Math.min(Math.max((strip.top - pageTop) / viewportHeight, 0), 1),
      width: base.width,
      height: Math.min(Math.max(stripHeight / viewportHeight, 0), 1)
    },
    band: currentBand,
    coverage: addCoverage(coverage, currentBand, options)
  };
}
