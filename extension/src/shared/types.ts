import type { ResolvedProvider, SelectableProvider } from "./settings.ts";

/** CSS pixels. Whether it is relative to the document or the viewport is in the name that holds it. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A part of the viewport, each value normalized to 0..1. */
export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportFrame extends ViewportSize {
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
}

/** A position as fractions of an artwork element's box, so it follows reflows. */
export interface ElementAnchor {
  kind: "element";
  key: string;
  relX: number;
  relY: number;
  relW: number;
  relH: number;
}

export interface DocumentAnchor extends Rect {
  kind: "document";
}

export type Anchor = ElementAnchor | DocumentAnchor;

/**
 * How to replace a bubble's original letters. Lengths and positions are in
 * units of the bubble's own rectangle, so they hold at any zoom.
 */
export interface Lettering {
  /** Transparent except where it repaints the letters; a data URL. */
  image: string;
  box: CaptureRegion;
  /** How far the translation may spread without leaving the bubble. */
  room: CaptureRegion;
  color: string;
  /** Font size as a share of the rectangle's height. */
  fontSize: number;
}

/** One bubble as a capture reported it. */
export interface RegionCandidate {
  anchor: Anchor | null;
  documentRect: Rect;
  text: string;
  translation: string;
  confidence: number;
  sourceLanguage: string;
  targetLanguage: string;
  provider: ResolvedProvider | "";
  lettering?: Lettering | null;
}

/** One bubble as the episode's store remembers it. */
export interface RegionEntry extends RegionCandidate {
  id: string;
  normalizedText: string;
  createdAt: number;
  lastSeenAt: number;
  /** How many captures covered this bubble without finding it again. */
  misses?: number;
}

export interface Settings {
  sourceLanguage: string;
  targetLanguage: string;
  serverUrl: string;
  autoScan: boolean;
  autoDetectComicRegion: boolean;
  scanDelay: number;
  minConfidence: number;
  requireCompleteBubble: boolean;
  fontScale: number;
  showOriginal: boolean;
  hoverReveal: boolean;
  translationProvider: SelectableProvider;
  allowPaidFallback: boolean;
}

export interface GlossaryRule {
  id: string;
  source: string;
  target: string;
  sourceLanguage: string;
  targetLanguage: string;
  enabled: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  priority: number;
}

export interface TranslationLogEntry {
  original: string;
  translation: string;
  sourceLanguage: string;
  targetLanguage: string;
  provider: string;
  timestamp: number;
}
