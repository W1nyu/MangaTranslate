/** Pretendard under a name of our own, so the page's text never changes. */
export const OVERLAY_FONT = "Webtoon Translation Pretendard";

let loading: Promise<void> | null = null;

/**
 * Register the bundled font for the overlay. `@font-face` has no effect inside
 * a shadow root, and a page's CSP can block font URLs, so the bytes are handed
 * over directly. Without it the overlay falls back to an installed font.
 */
export function loadOverlayFont(): Promise<void> {
  loading ??= (async () => {
    const response = await fetch(chrome.runtime.getURL("fonts/PretendardVariable.woff2"));
    const font = new FontFace(OVERLAY_FONT, await response.arrayBuffer(), { weight: "45 920" });
    document.fonts.add(await font.load());
  })().catch((error) => console.warn("번역 글꼴을 불러오지 못했습니다.", error));
  return loading;
}
