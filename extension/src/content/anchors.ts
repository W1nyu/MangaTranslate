import type { Anchor, Rect, ViewportFrame } from "../shared/types.ts";
import { toViewportRect } from "./viewport.ts";
import { documentAnchor, elementAnchor } from "../shared/geometry.ts";

// ---------------------------------------------------------------------------
// Anchoring translations to the artwork underneath them.
//
// A webtoon lazily loads panels, so a bubble's document position can move
// after it was read. Anchoring to the <img> that carries the bubble makes the
// patch travel with the artwork instead of floating over whatever ends up at
// that page offset.
// ---------------------------------------------------------------------------
const anchorKeyByElement = new WeakMap<Element, string>();

const anchorElementByKey = new Map<string, WeakRef<Element>>();

const ANCHOR_KEY_PROPERTY = Symbol("webtoonTranslationAnchorKey");

function imageSource(image: HTMLImageElement): string {
  // `currentSrc` changes when a responsive srcset picks a new candidate on
  // resize/DPR change. The declared source keeps the same image element's
  // anchor stable; currentSrc is only the fallback for image-like elements
  // without a source attribute.
  return image.getAttribute("src") || image.currentSrc || "";
}

function rememberAnchorElement(key: string, element: Element): void {
  anchorKeyByElement.set(element, key);
  anchorElementByKey.set(key, new WeakRef(element));
  try {
    Object.defineProperty(element, ANCHOR_KEY_PROPERTY, { value: key, configurable: true });
  } catch {
    // A non-extensible page-owned element is unusual, but WeakMap caching is
    // still enough for the current document lifetime.
  }
}

function elementDomPath(element: Element): string {
  const parts: string[] = [];
  let current: Element = element;
  while (current !== document.documentElement && parts.length < 12) {
    const parent = current.parentElement;
    if (!parent) break;
    const siblings = [...parent.children].filter((sibling) => sibling.tagName === current.tagName);
    parts.push(`${current.tagName.toLowerCase()}${Math.max(0, siblings.indexOf(current))}`);
    current = parent;
  }
  return parts.reverse().join("/");
}

function anchorKeyFor(element: Element): string | null {
  const cached = anchorKeyByElement.get(element) || (element as Element & { [ANCHOR_KEY_PROPERTY]?: string })[ANCHOR_KEY_PROPERTY];
  if (cached) return cached;
  let key: string | null = null;
  if (element instanceof HTMLImageElement) {
    const source = imageSource(element);
    if (source) {
      // Nearly every webtoon panel has a unique URL; the index only
      // disambiguates repeated assets and remains reproducible after reload.
      let index = 0;
      for (const image of document.images) {
        if (image === element) break;
        if (imageSource(image) === source) index += 1;
      }
      key = `img:${source}|${index}`;
    }
  } else if (element instanceof HTMLCanvasElement) {
    key = `canvas:${elementDomPath(element)}`;
  } else if (hasAnchorBackground(element)) {
    key = `background:${elementDomPath(element)}`;
  }
  if (!key) return null;
  rememberAnchorElement(key, element);
  return key;
}

function documentRectOf(element: Element, frame: ViewportFrame): Rect | null {
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    left: rect.left + frame.scrollX,
    top: rect.top + frame.scrollY,
    width: rect.width,
    height: rect.height
  };
}

function hasAnchorBackground(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
  if (rect.width * rect.height < viewportArea * 0.1) return false;
  return getComputedStyle(element).backgroundImage !== "none";
}

function candidatesForAnchorKey(key: string): Iterable<Element> {
  if (key.startsWith("img:")) return document.images;
  if (key.startsWith("canvas:")) return document.querySelectorAll("canvas");
  // Background-image anchors are only searched after their cached element
  // disconnected. This slower fallback avoids a normal sync-wide DOM scan.
  if (key.startsWith("background:")) return document.querySelectorAll("body *");
  return [];
}

// Resolve every anchor key the store needs in at most one narrow scan by
// anchor type. Cached elements cost nothing; only replaced panels fall
// through to a document query.
export function elementRectsForKeys(keys: Iterable<string>, frame: ViewportFrame): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  const pending = new Set<string>();

  for (const key of keys) {
    const element = anchorElementByKey.get(key)?.deref();
    if (element?.isConnected) {
      const rect = documentRectOf(element, frame);
      if (rect) rects.set(key, rect);
      continue;
    }
    anchorElementByKey.delete(key);
    pending.add(key);
  }
  if (!pending.size) return rects;

  for (const key of [...pending]) {
    for (const element of candidatesForAnchorKey(key)) {
      if (anchorKeyFor(element) !== key) continue;
      const rect = documentRectOf(element, frame);
      if (rect) rects.set(key, rect);
      pending.delete(key);
      break;
    }
  }
  return rects;
}

function anchorTargetAtPoint(x: number, y: number): Element | null {
  // The overlay host is pointer-events:none, so it never shadows this probe.
  const elements = document.elementsFromPoint(x, y);
  for (const element of elements) {
    if (element instanceof HTMLImageElement && element.naturalWidth > 0) return element;
  }
  for (const element of elements) {
    if (element instanceof HTMLCanvasElement && element.width > 0 && element.height > 0) return element;
  }
  for (const element of elements) {
    if (hasAnchorBackground(element)) return element;
  }
  return null;
}

export function anchorForDocumentRect(documentRect: Rect, frame: ViewportFrame): Anchor | null {
  const viewportRect = toViewportRect(documentRect, frame);
  const centerX = viewportRect.left + viewportRect.width / 2;
  const centerY = viewportRect.top + viewportRect.height / 2;
  if (centerX < 0 || centerY < 0 || centerX > frame.width || centerY > frame.height) {
    return documentAnchor(documentRect);
  }

  const target = anchorTargetAtPoint(centerX, centerY);
  if (!target) return documentAnchor(documentRect);
  const key = anchorKeyFor(target);
  const targetRect = key ? documentRectOf(target, frame) : null;
  return (key && targetRect && elementAnchor(key, targetRect, documentRect)) || documentAnchor(documentRect);
}
