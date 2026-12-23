import type { CaptureRegion, ViewportSize } from "../shared/types.ts";

export interface CaptureViewport extends ViewportSize {
  devicePixelRatio: number;
}

export type PreparedCapture =
  | { unchanged: true; signature: string }
  | { unchanged: false; image: string; captureRegion: CaptureRegion; signature: string | null };

export const MIN_CAPTURE_REGION_SIDE_PX = 8;

// A screenshot only has to be good enough for OCR. JPEG removes the PNG encode
// from every capture and shrinks the payload roughly ten-fold, which shortens
// base64 building, message passing, the localhost POST, and the server decode
// all at once. Lower this if comic lettering ever starts to be misread.
export const CAPTURE_JPEG_QUALITY = 92;

// Grid used to decide "this screen is pixel-identical to the last one".  64x64
// is fine enough that a single new speech bubble always changes several cells,
// so the skip stays conservative.
export const FRAME_SIGNATURE_SIZE = 64;

// Paddle's detector becomes materially slower on high-DPI screenshots, while
// ordinary 1x desktop captures are already the right resolution for small
// comic lettering.  Keep at least this many raster pixels for each CSS pixel
// in the selected viewport.  That means a 10 CSS-px caption still reaches the
// OCR at roughly 12-13 pixels high, instead of being blindly reduced to a
// fixed image size.
export const MIN_OCR_RASTER_DENSITY = 1.25;

// Keep a little extra headroom above the hard floor whenever possible.  This
// is the normal target for a Retina crop: it removes pixels the OCR cannot
// use efficiently without turning fine comic captions into 1x raster text.
export const PREFERRED_OCR_RASTER_DENSITY = 1.5;

// This is a soft budget: the density floor above always wins.  It primarily
// removes redundant 2x/3x Retina pixels from large captures; it never shrinks
// a normal 1x 1080p/1440p viewport merely to meet the budget.
export const OCR_RASTER_PIXEL_BUDGET = 3_600_000;

export const OCR_RASTER_LONG_EDGE_BUDGET = 2_560;

// Re-encoding a PNG for a one- or two-percent size reduction costs more than
// it saves.  Leave near-native captures untouched.
export const DOWNSCALE_EPSILON = 0.95;

export const FULL_CAPTURE_REGION = Object.freeze({ x: 0, y: 0, width: 1, height: 1 });

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

// The content script sends a CSS-viewport rectangle normalized to 0..1.  Keeping
// this coordinate system at the boundary makes it independent of devicePixelRatio;
// captureVisibleTab's bitmap is converted to pixels only here in the service worker.
export function normalizeCaptureRegion(value: CaptureRegion | null | undefined): CaptureRegion | null {
  if (value == null) return null;
  if (typeof value !== "object") {
    throw new Error("선택 영역 형식이 올바르지 않습니다.");
  }

  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error("선택 영역의 크기가 올바르지 않습니다.");
  }

  const left = clamp(x, 0, 1);
  const top = clamp(y, 0, 1);
  const right = clamp(x + width, 0, 1);
  const bottom = clamp(y + height, 0, 1);
  if (right <= left || bottom <= top) {
    throw new Error("선택 영역이 화면 밖에 있습니다.");
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function normalizeCaptureViewport(value: Partial<ViewportSize> | null | undefined): ViewportSize | null {
  const width = Number(value?.width);
  const height = Number(value?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

export function optimizedRasterSize(
  sourceWidth: number,
  sourceHeight: number,
  cssWidth: number,
  cssHeight: number
): ViewportSize & { scale: number } {
  if (!sourceWidth || !sourceHeight || !cssWidth || !cssHeight) {
    return { width: sourceWidth, height: sourceHeight, scale: 1 };
  }

  // A uniform scale preserves the screenshot's geometry, so the server's OCR
  // coordinates still map back through imageWidth/imageHeight without any
  // special overlay transform.  If either axis is already below the density
  // floor, do not downscale at all.
  const densityFloorScale = Math.min(
    1,
    Math.max(
      (cssWidth * MIN_OCR_RASTER_DENSITY) / sourceWidth,
      (cssHeight * MIN_OCR_RASTER_DENSITY) / sourceHeight
    )
  );
  const preferredDensityScale = Math.min(
    1,
    Math.max(
      (cssWidth * PREFERRED_OCR_RASTER_DENSITY) / sourceWidth,
      (cssHeight * PREFERRED_OCR_RASTER_DENSITY) / sourceHeight
    )
  );
  const pixelBudgetScale = Math.min(1, Math.sqrt(OCR_RASTER_PIXEL_BUDGET / (sourceWidth * sourceHeight)));
  const edgeBudgetScale = Math.min(1, OCR_RASTER_LONG_EDGE_BUDGET / Math.max(sourceWidth, sourceHeight));
  // The preferred density reduces redundant 2x/3x pixels even for a small
  // crop.  Large captures are additionally constrained by the pixel/edge
  // budgets, unless doing so would cross the hard readability floor.
  const budgetScale = Math.min(pixelBudgetScale, edgeBudgetScale);
  const scale = Math.min(preferredDensityScale, Math.max(densityFloorScale, budgetScale));

  if (scale >= DOWNSCALE_EPSILON) {
    return { width: sourceWidth, height: sourceHeight, scale: 1 };
  }
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
    scale
  };
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = "";
  for (let start = 0; start < bytes.length; start += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(start, start + chunkSize));
  }
  return `data:${blob.type || "image/png"};base64,${btoa(binary)}`;
}

// Reduce the area that will actually be sent for OCR to a small luminance grid.
// Two captures of the same still screen produce the same grid, which is all the
// caller needs to know that another OCR pass would return what it already has.
export function frameSignatureFromSource(
  source: ImageBitmap,
  sx: number,
  sy: number,
  sw: number,
  sh: number
): string | null {
  const canvas = new OffscreenCanvas(FRAME_SIGNATURE_SIZE, FRAME_SIGNATURE_SIZE);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, sx, sy, sw, sh, 0, 0, FRAME_SIGNATURE_SIZE, FRAME_SIGNATURE_SIZE);
  const { data } = context.getImageData(0, 0, FRAME_SIGNATURE_SIZE, FRAME_SIGNATURE_SIZE);

  let signature = "";
  for (let index = 0; index < data.length; index += 4) {
    const luma = (data[index]! * 299 + data[index + 1]! * 587 + data[index + 2]! * 114) / 1000;
    signature += ((luma | 0) >> 4).toString(16);
  }
  return signature;
}

export async function frameSignatureFromBlob(blob: Blob): Promise<string | null> {
  // Decoding straight to the signature grid avoids materialising the full
  // screenshot when nothing else needs it.
  const thumbnail = await createImageBitmap(blob, {
    resizeWidth: FRAME_SIGNATURE_SIZE,
    resizeHeight: FRAME_SIGNATURE_SIZE,
    resizeQuality: "low"
  });
  try {
    return frameSignatureFromSource(thumbnail, 0, 0, thumbnail.width, thumbnail.height);
  } finally {
    thumbnail.close?.();
  }
}

// Crop, downscale, and fingerprint one screenshot.
//
// When the fingerprint matches `previousSignature` the screen has not changed
// since the last OCR, so this returns early: no crop, no re-encode, no request.
export async function prepareCapture(
  image: string,
  requestedRegion: CaptureRegion | null,
  captureViewport: CaptureViewport | null | undefined,
  previousSignature: string | null
): Promise<PreparedCapture> {
  // A 1x full-screen capture is already appropriate for OCR and can go straight
  // to localhost.  Crops always need a bitmap; high-DPI full captures are
  // inspected so their surplus pixels can be safely removed before the
  // expensive OCR step.
  const viewport = normalizeCaptureViewport(captureViewport);
  const shouldInspectFullCapture = Boolean(
    viewport
      && Number(captureViewport?.devicePixelRatio) > MIN_OCR_RASTER_DENSITY
  );

  const imageResponse = await fetch(image);
  if (!imageResponse.ok) {
    throw new Error("캡처 이미지를 선택 영역으로 준비하지 못했습니다.");
  }
  const blob = await imageResponse.blob();

  if (!requestedRegion && !shouldInspectFullCapture) {
    const signature = await frameSignatureFromBlob(blob);
    if (signature && signature === previousSignature) return { unchanged: true, signature };
    return { unchanged: false, image, captureRegion: { ...FULL_CAPTURE_REGION }, signature };
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const sourceWidth = bitmap.width;
    const sourceHeight = bitmap.height;
    if (!sourceWidth || !sourceHeight) {
      throw new Error("캡처 이미지의 크기를 확인하지 못했습니다.");
    }

    const captureRegion = requestedRegion || FULL_CAPTURE_REGION;
    const cropX = clamp(Math.floor(captureRegion.x * sourceWidth), 0, sourceWidth - 1);
    const cropY = clamp(Math.floor(captureRegion.y * sourceHeight), 0, sourceHeight - 1);
    const cropRight = clamp(Math.ceil((captureRegion.x + captureRegion.width) * sourceWidth), cropX + 1, sourceWidth);
    const cropBottom = clamp(Math.ceil((captureRegion.y + captureRegion.height) * sourceHeight), cropY + 1, sourceHeight);
    const cropWidth = cropRight - cropX;
    const cropHeight = cropBottom - cropY;
    if (cropWidth < MIN_CAPTURE_REGION_SIDE_PX || cropHeight < MIN_CAPTURE_REGION_SIDE_PX) {
      throw new Error("선택 영역이 너무 작습니다. 글자가 보이도록 조금 더 넓게 지정해 주세요.");
    }

    // Fingerprint the cropped area only, and before any re-encoding, so an
    // unchanged screen costs neither the encode nor the request.
    const signature = frameSignatureFromSource(bitmap, cropX, cropY, cropWidth, cropHeight);
    if (signature && signature === previousSignature) return { unchanged: true, signature };

    const croppedRegion = {
      x: cropX / sourceWidth,
      y: cropY / sourceHeight,
      width: cropWidth / sourceWidth,
      height: cropHeight / sourceHeight
    };
    const cssCropWidth = viewport ? viewport.width * (cropWidth / sourceWidth) : 0;
    const cssCropHeight = viewport ? viewport.height * (cropHeight / sourceHeight) : 0;
    const output = optimizedRasterSize(cropWidth, cropHeight, cssCropWidth, cssCropHeight);
    if (
      cropX === 0
      && cropY === 0
      && cropWidth === sourceWidth
      && cropHeight === sourceHeight
      && output.scale === 1
    ) {
      return { unchanged: false, image, captureRegion: croppedRegion, signature };
    }

    const canvas = new OffscreenCanvas(output.width, output.height);
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("선택 영역 캔버스를 만들지 못했습니다.");
    }
    // High-quality resampling only applies when the source has redundant
    // high-DPI pixels.  The original crop is retained at 1x, avoiding a
    // quality-changing re-encode for ordinary desktop screenshots.
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, cropX, cropY, cropWidth, cropHeight, 0, 0, output.width, output.height);
    const croppedBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: CAPTURE_JPEG_QUALITY / 100 });
    return { unchanged: false, image: await blobToDataUrl(croppedBlob), captureRegion: croppedRegion, signature };
  } finally {
    bitmap.close?.();
  }
}
