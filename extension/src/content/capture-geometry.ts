// Conversions between what was captured (cropped-image pixels, normalized
// viewport regions) and where it belongs on the page (document coordinates).
import { normalizedCaptureRegion } from "../shared/geometry.ts";
import type { RegionLettering, TranslationRegion } from "../shared/api.generated.ts";
import type { CaptureRegion, Lettering, Rect, ViewportFrame } from "../shared/types.ts";

const FULL_VIEWPORT: CaptureRegion = { x: 0, y: 0, width: 1, height: 1 };

export interface CapturedImage {
  imageWidth: number;
  imageHeight: number;
  captureRegion: CaptureRegion;
}

/** The part of the document a viewport region covers. */
export function documentRectOfRegion(region: CaptureRegion | null, frame: ViewportFrame): Rect {
  const { x, y, width, height } = normalizedCaptureRegion(region) || FULL_VIEWPORT;
  return {
    left: x * frame.width + frame.scrollX,
    top: y * frame.height + frame.scrollY,
    width: width * frame.width,
    height: height * frame.height
  };
}

/** Map a rectangle from cropped-image pixels into document coordinates. */
export function documentRectFromImage(rect: CaptureRegion, image: CapturedImage, frame: ViewportFrame): Rect | null {
  const crop = documentRectOfRegion(image.captureRegion, frame);
  const scaleX = crop.width / (image.imageWidth || 1);
  const scaleY = crop.height / (image.imageHeight || 1);
  const width = rect.width * scaleX;
  const height = rect.height * scaleY;
  if (!(width > 0) || !(height > 0)) return null;
  return { left: crop.left + rect.x * scaleX, top: crop.top + rect.y * scaleY, width, height };
}

/** Express a region's lettering in units of the region's own rectangle. */
export function letteringOf(region: TranslationRegion): Lettering | null {
  const lettering: RegionLettering | null | undefined = region.lettering;
  if (!lettering || !(region.width > 0) || !(region.height > 0)) return null;
  const relative = ({ x, y, width, height }: CaptureRegion): CaptureRegion => ({
    x: (x - region.x) / region.width,
    y: (y - region.y) / region.height,
    width: width / region.width,
    height: height / region.height
  });
  return {
    image: lettering.image,
    box: relative(lettering),
    room: relative(lettering.room),
    color: lettering.color,
    fontSize: lettering.fontSize / region.height
  };
}

/**
 * The OCR crop includes a safety halo around an explicit selection. Keep that
 * halo for bubble context, while only mounting patches whose centre is inside
 * the area the reader actually chose.
 */
export function isInSelectedRegion(documentRect: Rect, frame: ViewportFrame, region: CaptureRegion | null): boolean {
  if (!normalizedCaptureRegion(region)) return true;
  const selected = documentRectOfRegion(region, frame);
  const centerX = documentRect.left + documentRect.width / 2;
  const centerY = documentRect.top + documentRect.height / 2;
  return (
    centerX >= selected.left
    && centerX <= selected.left + selected.width
    && centerY >= selected.top
    && centerY <= selected.top + selected.height
  );
}
