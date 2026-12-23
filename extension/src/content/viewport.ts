import type { CaptureRegion, Rect, ViewportFrame } from "../shared/types.ts";
import { autoCaptureRegionFromContentRects } from "../shared/geometry.ts";

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

// Document coordinates are derived from the layout viewport, the same frame
// `getBoundingClientRect` and a `position: fixed` overlay both live in. Mixing
// in visualViewport offsets here would misplace every patch under pinch zoom.
export function getViewportFrame(): ViewportFrame {
  return {
    scrollX: Number(window.scrollX) || 0,
    scrollY: Number(window.scrollY) || 0,
    width: Math.max(1, Number(window.innerWidth) || 1),
    height: Math.max(1, Number(window.innerHeight) || 1),
    devicePixelRatio: Number(window.devicePixelRatio) || 1
  };
}

export function autoComicCaptureRegion(frame: ViewportFrame): CaptureRegion | null {
  const contentRects: Rect[] = [];
  for (const element of document.querySelectorAll("img, canvas")) {
    // Unloaded images and zero-sized tracking canvases are not artwork.
    if (element instanceof HTMLImageElement && element.naturalWidth <= 0) continue;
    const rect = element.getBoundingClientRect();
    contentRects.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  return autoCaptureRegionFromContentRects(contentRects, frame);
}

export function toViewportRect(documentRect: Rect, frame: ViewportFrame): Rect {
  return {
    left: documentRect.left - frame.scrollX,
    top: documentRect.top - frame.scrollY,
    width: documentRect.width,
    height: documentRect.height
  };
}

export function isRootScrollEvent(event: Event): boolean {
  const target = event.target;
  return target === document || target === document.documentElement || target === document.body || target === window;
}
