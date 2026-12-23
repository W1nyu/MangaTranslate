import type { FrameResult, TranslateFrameRequest } from "../shared/messages.ts";
import type { TranslateImageResponse } from "../shared/api.generated.ts";
import { CAPTURE_JPEG_QUALITY, normalizeCaptureRegion, prepareCapture } from "./raster.ts";
import { ServerError, serverOrigin, translateImage } from "./server.ts";
import { isTabEnabled, sendToTab } from "./tabs.ts";

// Incremental strips, JPEG captures, and the unchanged-frame skip each made a
// scan much cheaper, so the reader no longer has to wait out the old interval
// before a freshly scrolled screen can be read.
const MIN_CAPTURE_INTERVAL_MS = 260;

const lastCaptureAt = new Map<number, number>();
// Per tab: the last capture that was actually sent for OCR, so an identical
// screen can skip the whole round trip.
const lastFrameByTab = new Map<number, { context: string; signature: string }>();

/** Forget the last screen, so the next capture is read even if it looks the same. */
export function forgetFrame(tabId: number): void {
  lastFrameByTab.delete(tabId);
}

export function forgetTabCaptures(tabId: number): void {
  lastCaptureAt.delete(tabId);
  lastFrameByTab.delete(tabId);
}

function stableHash(value: unknown): string {
  const text = JSON.stringify(value ?? null);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

// Identical pixels only mean "nothing to do" while the translation settings,
// glossary, episode, and crop are also unchanged.
function captureContextKey(message: TranslateFrameRequest): string {
  return [
    message.cacheScope,
    message.settings.sourceLanguage,
    message.settings.targetLanguage,
    message.settings.translationProvider,
    message.settings.allowPaidFallback === true,
    message.settings.minConfidence,
    message.settings.requireCompleteBubble !== false,
    stableHash(message.captureRegion),
    stableHash(message.glossary)
  ].join("|");
}

export async function translateVisibleFrame(
  message: TranslateFrameRequest,
  sender: chrome.runtime.MessageSender
): Promise<FrameResult> {
  const tab = sender.tab;
  if (!tab?.id || !tab.windowId) {
    throw new Error("현재 탭 정보를 찾지 못했습니다.");
  }
  if (!(await isTabEnabled(tab.id))) {
    throw new Error("화면 번역이 꺼져 있습니다.");
  }

  const [activeBeforeCapture] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (activeBeforeCapture?.id !== tab.id) {
    throw new Error("탭이 전환되어 현재 화면 번역을 취소했습니다.");
  }

  const now = Date.now();
  const elapsed = now - (lastCaptureAt.get(tab.id) || 0);
  if (elapsed < MIN_CAPTURE_INTERVAL_MS) {
    return { throttled: true, retryAfter: MIN_CAPTURE_INTERVAL_MS - elapsed };
  }
  lastCaptureAt.set(tab.id, now);

  const serverUrl = serverOrigin(message.settings.serverUrl);
  let image: string;
  try {
    image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: CAPTURE_JPEG_QUALITY });
  } catch (error) {
    // Chrome counts captures across all tabs, so moving between two comics can
    // reach its limit although this tab waited long enough.
    if (!String(error).includes("MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND")) throw error;
    return { throttled: true, retryAfter: MIN_CAPTURE_INTERVAL_MS };
  }
  // The content layer hides its patches only for this screenshot. OCR and
  // translation can take much longer, so let it restore and track the prior
  // patches as soon as the captured pixels are safely in memory.
  if (Number.isInteger(message.captureToken)) {
    void sendToTab(tab.id, { type: "CAPTURE_COMPLETED", captureToken: message.captureToken });
  }
  const requestedCaptureRegion = normalizeCaptureRegion(message.captureRegion);
  // Anything that changes what a translation should say invalidates the
  // unchanged-frame shortcut even when the pixels are identical.
  const frameContext = captureContextKey(message);
  const previous = lastFrameByTab.get(tab.id);
  const previousSignature = !message.bypassFrameSkip && previous?.context === frameContext
    ? previous.signature
    : null;
  const captured = await prepareCapture(image, requestedCaptureRegion, message.captureViewport, previousSignature);
  const [activeAfterCapture] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (activeAfterCapture?.id !== tab.id) {
    throw new Error("탭이 전환되어 캡처 결과를 버렸습니다.");
  }
  if (captured.unchanged) {
    // The screen is pixel-identical to the last one that was read. The content
    // script already holds those translations, so nothing needs to happen.
    return { throttled: false, unchanged: true };
  }
  let payload: TranslateImageResponse;
  try {
    payload = await translateImage(serverUrl, {
      image: captured.image,
      cacheScope: message.cacheScope,
      sourceLanguage: message.settings.sourceLanguage,
      targetLanguage: message.settings.targetLanguage,
      translationProvider: message.settings.translationProvider,
      allowPaidFallback: message.settings.allowPaidFallback === true,
      minConfidence: message.settings.minConfidence,
      requireCompleteBubble: message.settings.requireCompleteBubble !== false,
      glossary: message.glossary
    });
  } catch (error) {
    // Another tab can be warming an OCR model or translating while this tab
    // captures. This is back-pressure, not a reader-visible translation error.
    if (error instanceof ServerError && error.status === 429) {
      return { throttled: true, retryAfter: error.retryAfter || 500 };
    }
    throw error;
  }

  // Only remember a frame the server actually read. A failed request must not
  // make the next attempt believe this screen is already translated.
  if (captured.signature) {
    lastFrameByTab.set(tab.id, { context: frameContext, signature: captured.signature });
  }
  // `regions` and `imageWidth`/`imageHeight` deliberately remain in the cropped
  // image's pixel space. Content can map them back to the full overlay with the
  // normalized captureRegion supplied here, without assuming a device pixel ratio.
  return { throttled: false, payload: { ...payload, captureRegion: captured.captureRegion } };
}
