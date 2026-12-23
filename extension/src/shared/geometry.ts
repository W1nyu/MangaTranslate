import type { Anchor, CaptureRegion, DocumentAnchor, ElementAnchor, Rect, ViewportSize } from "./types.ts";

export type Loose<T> = Partial<T> | null | undefined;
/** Anchor element boxes by key, as the content script measured them. */
export type ElementRects = Map<string, Rect> | Record<string, Rect>;

// A selected crop is a reader's target area, not a promise that every
// bubble outline fits exactly inside it. OCR a small halo around it so text
// close to the selection edge can still be classified as a whole bubble.
export const DEFAULT_SELECTION_CAPTURE_PADDING_PX = 80;

export function isFiniteNumber(value: unknown): boolean {
  return Number.isFinite(Number(value));
}

export function finiteRect(value: Loose<Rect>): Rect | null {
  if (!value) return null;
  const left = Number(value.left);
  const top = Number(value.top);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![left, top, width, height].every(isFiniteNumber)) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

export function rectArea(rect: Rect | null): number {
  return rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
}

export function rectIntersectionArea(a: Rect | null, b: Rect | null): number {
  if (!a || !b) return 0;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

export function rectIoU(a: Loose<Rect>, b: Loose<Rect>): number {
  const first = finiteRect(a);
  const second = finiteRect(b);
  if (!first || !second) return 0;
  const intersection = rectIntersectionArea(first, second);
  if (intersection <= 0) return 0;
  const union = rectArea(first) + rectArea(second) - intersection;
  return union > 0 ? intersection / union : 0;
}

export function rectsIntersect(a: Loose<Rect>, b: Loose<Rect>, margin = 0): boolean {
  const first = finiteRect(a);
  const second = finiteRect(b);
  if (!first || !second) return false;
  return (
    first.left + first.width > second.left - margin
    && first.left < second.left + second.width + margin
    && first.top + first.height > second.top - margin
    && first.top < second.top + second.height + margin
  );
}

export function rectCenterDistance(a: Loose<Rect>, b: Loose<Rect>): number {
  const first = finiteRect(a);
  const second = finiteRect(b);
  if (!first || !second) return Infinity;
  const dx = first.left + first.width / 2 - (second.left + second.width / 2);
  const dy = first.top + first.height / 2 - (second.top + second.height / 2);
  return Math.hypot(dx, dy);
}

export function clippedViewportRect(value: Loose<Rect & CaptureRegion>, viewport: Loose<ViewportSize>): Rect | null {
  const width = Number(viewport?.width);
  const height = Number(viewport?.height);
  const rect = finiteRect({
    left: value?.left ?? value?.x,
    top: value?.top ?? value?.y,
    width: value?.width,
    height: value?.height
  });
  if (!rect || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(width, rect.left + rect.width);
  const bottom = Math.min(height, rect.top + rect.height);
  return right > left && bottom > top ? { left, top, width: right - left, height: bottom - top } : null;
}

// Find the dominant artwork column in a visible reader. The content script
// supplies only img/canvas rectangles, keeping this deterministic and easy
// to regression-test without a browser DOM. Small logos, avatars, and reader
// buttons cannot qualify; panels sharing the main image column are unioned.
export function autoCaptureRegionFromContentRects(rects: Rect[], viewport: Loose<ViewportSize>): CaptureRegion | null {
  const viewportWidth = Number(viewport?.width);
  const viewportHeight = Number(viewport?.height);
  if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || viewportWidth <= 0 || viewportHeight <= 0) {
    return null;
  }

  const minimumWidth = Math.max(120, viewportWidth * 0.18);
  const minimumHeight = Math.max(120, viewportHeight * 0.18);
  const candidates = (Array.isArray(rects) ? rects : [])
    .map((rect) => clippedViewportRect(rect, viewport))
    .filter((rect): rect is Rect => rect !== null && rect.width >= minimumWidth && rect.height >= minimumHeight);
  if (!candidates.length) return null;

  const dominant = [...candidates].sort((a, b) => rectArea(b) - rectArea(a) || b.width - a.width)[0]!;
  const dominantCenter = dominant.left + dominant.width / 2;
  const column = candidates.filter((rect) => {
    const center = rect.left + rect.width / 2;
    const overlap = rectIntersectionArea(
      { left: dominant.left, top: 0, width: dominant.width, height: viewportHeight },
      { left: rect.left, top: 0, width: rect.width, height: viewportHeight }
    );
    return (
      Math.abs(center - dominantCenter) <= Math.max(96, dominant.width * 0.45)
      || overlap >= Math.min(dominant.width, rect.width) * viewportHeight * 0.55
    );
  });
  const left = Math.min(...column.map((rect) => rect.left));
  const top = Math.min(...column.map((rect) => rect.top));
  const right = Math.max(...column.map((rect) => rect.left + rect.width));
  const bottom = Math.max(...column.map((rect) => rect.top + rect.height));
  const region = normalizedCaptureRegion({
    x: left / viewportWidth,
    y: top / viewportHeight,
    width: (right - left) / viewportWidth,
    height: (bottom - top) / viewportHeight
  });
  return region && region.width * region.height >= 0.08 ? region : null;
}

export function normalizedCaptureRegion(value: Loose<CaptureRegion>): CaptureRegion | null {
  if (!value) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(isFiniteNumber) || width <= 0 || height <= 0) return null;
  const left = Math.min(Math.max(x, 0), 1);
  const top = Math.min(Math.max(y, 0), 1);
  const right = Math.min(Math.max(x + width, 0), 1);
  const bottom = Math.min(Math.max(y + height, 0), 1);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function expandCaptureRegion(
  value: Loose<CaptureRegion>,
  viewport: Loose<ViewportSize>,
  paddingPx = DEFAULT_SELECTION_CAPTURE_PADDING_PX
): CaptureRegion | null {
  const region = normalizedCaptureRegion(value);
  if (!region) return null;
  const width = Math.max(1, Number(viewport?.width) || 0);
  const height = Math.max(1, Number(viewport?.height) || 0);
  const padding = Math.max(0, Number(paddingPx) || 0);
  // Do not let a small phone viewport turn a modest safety margin into the
  // whole screen. The fixed-pixel value stays useful at normal desktop size.
  const horizontal = Math.min(0.12, padding / width);
  const vertical = Math.min(0.12, padding / height);
  const left = Math.max(0, region.x - horizontal);
  const top = Math.max(0, region.y - vertical);
  const right = Math.min(1, region.x + region.width + horizontal);
  const bottom = Math.min(1, region.y + region.height + vertical);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function anchorRelRect(anchor: Anchor | null | undefined): Rect | null {
  if (!anchor || anchor.kind !== "element") return null;
  return finiteRect({
    left: anchor.relX,
    top: anchor.relY,
    width: anchor.relW,
    height: anchor.relH
  });
}

export function readElementRect(elementRects: ElementRects | null | undefined, key: string): Rect | null {
  if (!elementRects || key == null) return null;
  if (elementRects instanceof Map) return finiteRect(elementRects.get(key));
  return finiteRect(elementRects[key]);
}

// Turn an anchor back into a document rect for the current layout. An element
// anchor that cannot be resolved means its panel is not in the document right
// now, so the caller should stop drawing that overlay rather than fall back to
// a document position that no longer describes anything.
export function resolveAnchorRect(anchor: Anchor | null | undefined, elementRects?: ElementRects | null): Rect | null {
  if (!anchor) return null;
  if (anchor.kind === "element") {
    const base = readElementRect(elementRects, anchor.key);
    const relative = anchorRelRect(anchor);
    if (!base || !relative) return null;
    return {
      left: base.left + relative.left * base.width,
      top: base.top + relative.top * base.height,
      width: relative.width * base.width,
      height: relative.height * base.height
    };
  }
  return finiteRect(anchor);
}

export function documentAnchor(rect: Loose<Rect>): DocumentAnchor | null {
  const value = finiteRect(rect);
  return value ? { kind: "document", ...value } : null;
}

export function elementAnchor(key: string | null, elementRect: Loose<Rect>, regionRect: Loose<Rect>): ElementAnchor | null {
  const base = finiteRect(elementRect);
  const region = finiteRect(regionRect);
  if (!base || !region || key == null) return null;
  return {
    kind: "element",
    key: String(key),
    relX: (region.left - base.left) / base.width,
    relY: (region.top - base.top) / base.height,
    relW: region.width / base.width,
    relH: region.height / base.height
  };
}
