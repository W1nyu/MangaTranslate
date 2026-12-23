import type { TranslationRegion } from "../shared/api.generated.ts";
import { writeTextToClipboard } from "../shared/clipboard.ts";
import {
  type Range,
  addCoverage,
  coverageRangeForRect,
  incrementalBand,
  trimBandForClipped
} from "../shared/coverage.ts";
import { episodeScope } from "../shared/episode.ts";
import { expandCaptureRegion, normalizedCaptureRegion, rectCenterDistance } from "../shared/geometry.ts";
import { entriesForLanguage } from "../shared/glossary.ts";
import { type CapturedTranslation, type ContentMessage, type OriginalText, askWorker } from "../shared/messages.ts";
import { normalizeRegionText } from "../shared/region-text.ts";
import { DEFAULT_SETTINGS, getGlossary, getSettings, saveSettings } from "../shared/settings.ts";
import type { CaptureRegion, GlossaryRule, Rect, RegionCandidate, Settings, ViewportFrame } from "../shared/types.ts";
import { anchorForDocumentRect, elementRectsForKeys } from "./anchors.ts";
import { documentRectFromImage, documentRectOfRegion, isInSelectedRegion } from "./capture-geometry.ts";
import { TranslationOverlay } from "./overlay.ts";
import { RegionStore } from "./region-store.ts";
import { describeScan } from "./scan-report.ts";
import { autoComicCaptureRegion, getViewportFrame, isRootScrollEvent } from "./viewport.ts";

type Timer = ReturnType<typeof setTimeout>;

const EXTENSION_CONTEXT_INVALIDATED = /extension context invalidated|context invalidated/i;
const REGION_MEMORY_SAVE_DELAY_MS = 900;
// Strip captures accumulate whatever small errors each one carries. Coming
// back to a full capture periodically resynchronizes the page.
const MAX_CONSECUTIVE_BAND_SCANS = 8;

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function currentEpisode(): string {
  return episodeScope(window.location.href) ?? window.location.href;
}

function errorMessage(error: unknown, fallback: string): string {
  return (error instanceof Error && error.message) || fallback;
}

function isExtensionContextInvalidated(error: unknown): boolean {
  return EXTENSION_CONTEXT_INVALIDATED.test(errorMessage(error, String(error ?? "")));
}

/** Decides when the page is read and keeps the store, the page, and the overlay in step. */
export class TranslatorController {
  private enabled = false;
  private inFlight = false;
  private timer: Timer | null = null;
  private pendingScan: { reason: string; force: boolean } | null = null;
  private readonly store = new RegionStore();
  // Document ranges already read for the current layout, and the context
  // they were read in. Together they let a scroll capture only the unread
  // strip, and let a return to earlier page skip capturing entirely.
  private coverage: Range[] = [];
  private coverageContext: string | null = null;
  private consecutiveBandScans = 0;
  private syncHandle = 0;
  private hoverHandle = 0;
  private pointer: { x: number; y: number } | null = null;
  private memorySaveTimer: Timer | null = null;
  // A nested scroller moves the artwork without changing window.scrollY, so
  // document-anchored patches cannot be trusted until the next capture.
  private documentAnchorsStale = false;
  private lastViewportChangeAt = 0;
  private captureSequence = 0;
  private activeCaptureToken: number | null = null;
  private settings: Settings = { ...DEFAULT_SETTINGS };
  private glossary: GlossaryRule[] = [];
  // Intentionally session-only: a crop chosen on one webtoon/tab must not
  // silently constrain unrelated sites or the next navigation.
  private captureRegion: CaptureRegion | null = null;
  // `null` is also the representation for an explicitly selected "full
  // screen" capture. Keep its confirmation separate so enabling the
  // extension never falls through to an accidental full-screen scan before
  // the reader has made a choice.
  private captureRegionSelected = false;
  // Reader corrections are scoped to this tab and episode. They suppress
  // the same OCR text only at the same visual location on later rescans.
  private suppressedCandidates: Array<{ normalizedText: string; documentRect: Rect }> = [];
  private contextInvalidated = false;
  private readonly overlay = new TranslationOverlay({
    rescan: () => this.scheduleScan("manual", true),
    startSelection: () => void this.startRegionSelection(),
    cancelSelection: () => void this.cancelRegionSelection(),
    applyRegion: (region) => this.applyCaptureRegion(region),
    useFullScreen: () => this.useFullScreen(),
    toggleOriginal: () => void this.toggleOriginal(),
    copyOriginal: () => void this.copyOriginalText(),
    exclude: (entryId) => this.excludeTranslation(entryId),
    close: () => void this.disableFromToolbar()
  });

  private handleExtensionContextInvalidated(error: unknown): boolean {
    if (!isExtensionContextInvalidated(error)) return false;
    if (this.contextInvalidated) return true;

    // Reloading an extension invalidates the old content-script world while
    // its DOM overlay can remain in the page. Do not keep making Chrome API
    // calls from that stale world, and do not leave stale translations up.
    this.contextInvalidated = true;
    this.enabled = false;
    this.pendingScan = null;
    this.store.clear();
    this.activeCaptureToken = null;
    this.captureRegion = null;
    this.captureRegionSelected = false;
    this.suppressedCandidates = [];
    clearTimeout(this.timer ?? undefined);
    clearTimeout(this.memorySaveTimer ?? undefined);
    this.timer = null;
    this.memorySaveTimer = null;
    this.overlay.showReloadRequired();
    return true;
  }

  async initialize(): Promise<void> {
    this.overlay.mount();
    try {
      [this.settings, this.glossary] = await Promise.all([getSettings(), getGlossary()]);
      if (this.contextInvalidated) return;
      const state = await askWorker({ type: "GET_TAB_STATE" });
      if (this.contextInvalidated) return;
      this.enabled = state.enabled;
      this.store.setScope(currentEpisode());
      this.overlay.setEnabled(this.enabled);
      this.overlay.setCaptureRegionActive(this.captureRegion);
      this.overlay.setStatus("idle", this.enabled ? "화면을 인식할 준비가 됐어요" : "번역 꺼짐");
      this.listenToPage();
      this.listenToExtension();

      await this.hydrateRegionMemory();
      if (this.enabled) {
        this.startCaptureRegionSelectionIfNeeded();
        this.scheduleScan("start", true);
      }
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      throw error;
    }
  }

  private listenToPage(): void {
    const onViewportChange = (event: Event) => this.onViewportChange(event);
    window.addEventListener("scroll", onViewportChange, { passive: true, capture: true });
    window.addEventListener("resize", onViewportChange, { passive: true });
    window.visualViewport?.addEventListener("resize", onViewportChange, { passive: true });
    window.addEventListener("pointermove", (event) => this.onPointerMove(event), { passive: true });
    window.addEventListener("pointerleave", () => this.onPointerLeave(), { passive: true });
    // A panel that finishes decoding can reflow everything below it, so the
    // page needs rescanning even though nothing scrolled.
    window.addEventListener("load", (event) => this.onResourceLoad(event), { capture: true });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.scheduleScan("tab-visible");
    });
  }

  private listenToExtension(): void {
    chrome.runtime.onMessage.addListener((message: ContentMessage, _sender, sendResponse) => {
      if (this.contextInvalidated) return;
      switch (message.type) {
        case "TRANSLATOR_STATE":
          this.setEnabled(message.enabled).catch((error) => this.handleExtensionContextInvalidated(error));
          sendResponse({ ok: true });
          break;
        case "REQUEST_RESCAN":
          this.scheduleScan(message.reason, true);
          sendResponse({ ok: true });
          break;
        case "SETTINGS_CHANGED":
          void this.reloadSettings(true);
          sendResponse({ ok: true });
          break;
        case "CAPTURE_COMPLETED":
          sendResponse({ ok: this.completeCapture(message.captureToken) });
          break;
        case "START_REGION_SELECTION":
          sendResponse({ ok: this.startRegionSelection() });
          break;
        case "GET_ORIGINAL_TEXT":
          sendResponse({ ok: true, ...this.originalText() });
          break;
      }
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.settings || changes.glossary) void this.reloadSettings(true);
    });
  }

  // Restore this episode's translations after a reload inside the same tab
  // session, so the reader sees them before any capture happens.
  private async hydrateRegionMemory(): Promise<void> {
    if (this.contextInvalidated) return;
    try {
      const { entries } = await askWorker({ type: "GET_REGION_MEMORY", cacheScope: this.store.scope });
      if (!entries.length) return;
      this.store.hydrate(entries);
      this.syncOverlays();
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      // A missing memory only costs a rescan; never block startup on it.
      console.warn("이전 번역 기억을 불러오지 못했습니다.", error);
    }
  }

  private scheduleRegionMemorySave(): void {
    if (this.contextInvalidated) return;
    clearTimeout(this.memorySaveTimer ?? undefined);
    this.memorySaveTimer = setTimeout(() => {
      this.memorySaveTimer = null;
      askWorker({ type: "SAVE_REGION_MEMORY", cacheScope: this.store.scope, entries: this.store.entries }).catch((error) => {
        if (this.handleExtensionContextInvalidated(error)) return;
        console.warn("번역 기억을 저장하지 못했습니다.", error);
      });
    }, REGION_MEMORY_SAVE_DELAY_MS);
  }

  private syncOverlays(): number {
    if (this.contextInvalidated || !this.enabled) return 0;
    const frame = getViewportFrame();
    const entries = this.documentAnchorsStale
      ? this.store.entries.filter((entry) => entry.anchor?.kind === "element")
      : this.store.entries;
    const elementRects = elementRectsForKeys(this.store.anchorKeys(), frame);
    const visible = this.overlay.sync(entries, this.settings, frame, elementRects);
    this.overlay.patches.updateHover(this.settings.hoverReveal === false ? null : this.pointer);
    return visible;
  }

  private scheduleSync(): void {
    if (this.syncHandle) return;
    this.syncHandle = requestAnimationFrame(() => {
      this.syncHandle = 0;
      this.syncOverlays();
    });
  }

  private onViewportChange(event: Event): void {
    if (this.contextInvalidated) return;
    this.lastViewportChangeAt = Date.now();
    if (this.overlay.selecting) {
      this.overlay.endRegionSelection();
      this.overlay.setStatus("idle", "화면이 바뀌어 영역 지정을 취소했습니다.");
    }
    if (event.type === "scroll" && !isRootScrollEvent(event)) {
      // Artwork inside a nested scroller moved without a document scroll.
      // Element anchors still track it; plain document anchors cannot, and
      // window.scrollY cannot tell the band planner that new page arrived.
      this.documentAnchorsStale = true;
      this.invalidateCoverage();
    }
    if (event.type === "resize") this.invalidateCoverage();
    // Patches are anchored in document/element space, so they simply follow
    // the page instead of being thrown away and re-fetched.
    this.scheduleSync();
    this.scheduleScan("viewport-change");
  }

  private onResourceLoad(event: Event): void {
    if (this.contextInvalidated || !this.enabled || !(event.target instanceof HTMLImageElement)) return;

    // A panel decoding far below the reader changes nothing that has been
    // read yet. Only a panel at or above the viewport can reflow it, and
    // treating every lazy load as a reflow would cancel incremental captures
    // for the whole episode.
    const rect = event.target.getBoundingClientRect();
    if (rect.top > Math.max(1, window.innerHeight)) return;
    this.invalidateCoverage();
    this.scheduleSync();
    this.scheduleScan("image-loaded");
  }

  private onPointerMove(event: PointerEvent): void {
    if (this.contextInvalidated || !this.enabled) return;
    this.pointer = { x: event.clientX, y: event.clientY };
    if (this.settings.hoverReveal === false || this.hoverHandle) return;
    this.hoverHandle = requestAnimationFrame(() => {
      this.hoverHandle = 0;
      this.overlay.patches.updateHover(this.pointer);
    });
  }

  private onPointerLeave(): void {
    this.pointer = null;
    this.overlay.patches.updateHover(null);
  }

  // A reflow, resize, or new crop makes previously scanned page ranges
  // unreliable, so the next capture must read the whole selected region again.
  private invalidateCoverage(): void {
    this.coverage = [];
    this.coverageContext = null;
    this.consecutiveBandScans = 0;
  }

  private coverageContextKey(frame: ViewportFrame, captureRegion: CaptureRegion | null): string {
    return [
      frame.width,
      frame.height,
      frame.devicePixelRatio,
      JSON.stringify(captureRegion)
    ].join("|");
  }

  private completeCapture(captureToken: number): boolean {
    if (captureToken !== this.activeCaptureToken) return false;
    // The screenshot already exists in the service worker. Leave prior patches
    // visible during the slower OCR/translation portion of the request.
    this.overlay.setCapturing(false);
    return true;
  }

  private async reloadSettings(rescan: boolean): Promise<boolean> {
    if (this.contextInvalidated) return false;
    try {
      [this.settings, this.glossary] = await Promise.all([getSettings(), getGlossary()]);
      if (this.contextInvalidated) return false;
      this.overlay.setCaptureRegionActive(this.captureRegion);
      this.syncOverlays();
      if (rescan && this.enabled) this.scheduleScan("settings-change", true);
      return true;
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return false;
      this.overlay.setStatus("error", "번역 설정을 다시 읽지 못했습니다.");
      console.warn("말풍선 번역 설정을 읽지 못했습니다.", error);
      return false;
    }
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    if (this.contextInvalidated) return;
    this.enabled = enabled;
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
    this.pendingScan = null;
    this.overlay.setEnabled(enabled);
    if (!enabled) {
      this.overlay.setStatus("idle", "번역 꺼짐");
      return;
    }
    if (!(await this.reloadSettings(false))) return;
    this.overlay.setStatus("idle", "화면을 인식할 준비가 됐어요");
    this.syncOverlays();
    this.startCaptureRegionSelectionIfNeeded();
    this.scheduleScan("enabled", true);
  }

  private async disableFromToolbar(): Promise<void> {
    if (this.contextInvalidated) return;
    try {
      await askWorker({ type: "SET_TAB_ENABLED", enabled: false });
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      // The visual layer should still disappear if the service worker was restarted.
      await this.setEnabled(false);
      console.warn("말풍선 번역 상태를 저장하지 못했습니다.", error);
    }
  }

  private async toggleOriginal(): Promise<void> {
    if (this.contextInvalidated) return;
    try {
      this.settings = await saveSettings({ showOriginal: !this.settings.showOriginal });
      this.syncOverlays();
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      this.overlay.setStatus("error", "원문 표시 설정을 저장하지 못했습니다.");
      console.warn("원문 표시 설정을 저장하지 못했습니다.", error);
    }
  }

  private startRegionSelection(): boolean {
    if (this.contextInvalidated || !this.enabled) {
      this.overlay.setStatus("error", "먼저 화면 번역을 시작해 주세요.");
      return false;
    }
    if (this.inFlight) {
      this.overlay.setStatus("working", "현재 화면 번역이 끝난 뒤 영역을 지정해 주세요.");
      return false;
    }
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
    this.pendingScan = null;
    this.overlay.beginRegionSelection(this.captureRegion);
    return true;
  }

  private startCaptureRegionSelectionIfNeeded(): boolean {
    if (this.contextInvalidated || !this.enabled || this.captureRegionSelected || this.overlay.selecting) {
      return false;
    }
    const started = this.startRegionSelection();
    if (started) this.overlay.setStatus("idle", "번역할 화면 영역을 드래그해 주세요.");
    return started;
  }

  private cancelRegionSelection(): boolean {
    if (!this.overlay.selecting) return false;
    this.overlay.endRegionSelection();
    this.overlay.setCaptureRegionActive(this.captureRegion);
    this.overlay.setStatus("idle", this.captureRegion ? "지정한 영역만 인식합니다." : "영역 지정을 취소했습니다.");
    this.syncOverlays();
    if (this.captureRegionSelected) this.scheduleScan("selection-cancelled", true);
    return true;
  }

  private applyCaptureRegion(region: CaptureRegion): boolean {
    const captureRegion = normalizedCaptureRegion(region);
    if (this.contextInvalidated || !captureRegion) return false;
    this.captureRegion = captureRegion;
    this.captureRegionSelected = true;
    this.resetForNewCaptureRegion();
    this.overlay.setCaptureRegionActive(captureRegion);
    this.overlay.setStatus("idle", "지정한 영역만 인식합니다.");
    this.scheduleScan("capture-region", true);
    return true;
  }

  private useFullScreen(): void {
    if (this.contextInvalidated) return;
    this.captureRegion = null;
    // This is an explicit choice from the selection dialog ("전체 화면"), not
    // an unset region. It may therefore scan the whole viewport.
    this.captureRegionSelected = true;
    this.resetForNewCaptureRegion();
    this.overlay.setCaptureRegionActive(null);
    this.overlay.setStatus("idle", "전체 화면을 인식합니다.");
    this.scheduleScan("capture-region-cleared", true);
  }

  private resetForNewCaptureRegion(): void {
    // A different crop reads a different part of the page. Keeping patches
    // from the old crop would leave translations outside the new region.
    this.store.clear();
    this.invalidateCoverage();
    this.overlay.endRegionSelection();
    this.overlay.patches.clear();
    this.scheduleRegionMemorySave();
  }

  private isSuppressedCandidate({ text, documentRect }: RegionCandidate): boolean {
    const normalizedText = normalizeRegionText(text);
    if (!normalizedText) return false;
    return this.suppressedCandidates.some((suppressed) => (
      suppressed.normalizedText === normalizedText
      && rectCenterDistance(suppressed.documentRect, documentRect) <= Math.max(48, window.innerHeight * 0.08)
    ));
  }

  private excludeTranslation(entryId: string): void {
    const entry = this.store.remove(entryId);
    this.overlay.setExclusionMode(false);
    if (!entry) return;
    const normalizedText = normalizeRegionText(entry.text);
    if (normalizedText) {
      this.suppressedCandidates.push({ normalizedText, documentRect: entry.documentRect });
    }
    this.syncOverlays();
    this.scheduleRegionMemorySave();
    this.overlay.setStatus(
      "ready",
      "오인식 번역을 제외했습니다",
      "같은 위치·원문의 번역은 이번 회차에서 다시 표시하지 않습니다. 누락된 영역은 ↻를 눌러 다시 읽을 수 있어요."
    );
  }

  private originalText(): OriginalText {
    const visible = this.overlay.patches.visibleIds();
    const text = this.store.entries
      .filter((entry) => visible.has(entry.id))
      .map((entry) => entry.text.trim())
      .filter(Boolean);
    return {
      text: text.join("\n\n"),
      count: text.length
    };
  }

  private async appendTranslationLog(cacheScope: string, candidates: RegionCandidate[]): Promise<void> {
    const entries = candidates
      .filter((candidate) => candidate.text && candidate.translation)
      .map((candidate) => ({ original: candidate.text, translation: candidate.translation }));
    const [first] = candidates;
    if (this.contextInvalidated || !first || !entries.length) return;

    try {
      await askWorker({
        type: "APPEND_TRANSLATION_LOG",
        cacheScope,
        sourceLanguage: first.sourceLanguage,
        targetLanguage: first.targetLanguage,
        provider: first.provider,
        entries
      });
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      // Logging is best-effort. A temporary session-storage failure should not
      // hide an already rendered translation from the reader.
      console.warn("번역 로그를 저장하지 못했습니다.", error);
    }
  }

  private async copyOriginalText(): Promise<void> {
    const original = this.originalText();
    try {
      if (!original.text) throw new Error("복사할 OCR 원문이 없습니다. 먼저 화면 번역을 실행해 주세요.");
      await writeTextToClipboard(original.text);
      this.overlay.setStatus("ready", `원문 ${original.count}개를 클립보드에 복사했습니다.`);
    } catch (error) {
      this.overlay.setStatus("error", errorMessage(error, "원문을 복사하지 못했습니다."));
    }
  }

  private scheduleScan(reason: string, force = false): void {
    if (this.contextInvalidated || !this.enabled || this.overlay.selecting || document.visibilityState !== "visible") return;
    if (!this.captureRegionSelected) {
      this.startCaptureRegionSelectionIfNeeded();
      return;
    }
    if (!force && !this.settings.autoScan) return;
    if (this.inFlight) {
      this.pendingScan = { reason, force };
      return;
    }
    clearTimeout(this.timer ?? undefined);
    const configuredDelay = Math.max(200, Number(this.settings.scanDelay) || 500);
    // Every scroll event restarts this timer, so a reader who is still moving
    // never triggers a capture: the page has to sit still for the whole window
    // first. When an OCR request instead finishes after the reader already
    // stopped, the wait is credited so they do not sit through it twice.
    const followsViewportChange = reason === "viewport-change" || reason === "viewport-changed-during-scan";
    const elapsedSinceViewportChange = followsViewportChange && this.lastViewportChangeAt
      ? Math.max(0, Date.now() - this.lastViewportChangeAt)
      : 0;
    const delay = force ? 0 : Math.max(0, configuredDelay - elapsedSinceViewportChange);
    this.timer = setTimeout(() => this.scan(reason), delay);
  }

  /** Convert one server region into a candidate anchored to the artwork it sits on. */
  private regionCandidate(
    region: TranslationRegion,
    payload: CapturedTranslation,
    frame: ViewportFrame,
    currentFrame: ViewportFrame,
    settings: Settings
  ): RegionCandidate | null {
    const documentRect = documentRectFromImage(region, payload, frame);
    if (!documentRect) return null;
    return {
      anchor: anchorForDocumentRect(documentRect, currentFrame),
      documentRect,
      text: region.text.trim(),
      translation: region.translation.trim(),
      confidence: region.confidence,
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      provider: payload.translationProvider
    };
  }

  private async scan(reason: string): Promise<void> {
    if (this.contextInvalidated || !this.enabled || !this.captureRegionSelected || this.overlay.selecting || this.inFlight) return;
    this.inFlight = true;
    this.timer = null;
    const captureToken = ++this.captureSequence;
    this.activeCaptureToken = captureToken;
    const scanSettings = this.settings;
    const startedAt = performance.now();
    this.overlay.setStatus("working", reason === "manual" ? "다시 읽는 중" : "말풍선을 읽는 중");

    try {
      if (reason === "manual") this.invalidateCoverage();

      // Work out how little of the page actually needs reading before paying
      // for a screenshot at all.
      const plannedFrame = getViewportFrame();
      // Explicit reader selection wins. Otherwise, prefer the dominant comic
      // image/canvas column so a reader header or navigation never reaches OCR.
      const automaticCaptureRegion = this.captureRegion || (scanSettings.autoDetectComicRegion !== false
        ? autoComicCaptureRegion(plannedFrame)
        : null);
      const targetCaptureRegion = this.captureRegion || automaticCaptureRegion;
      const contextKey = this.coverageContextKey(plannedFrame, targetCaptureRegion);
      const plan = incrementalBand({
        coverage: this.coverage,
        viewport: { pageTop: plannedFrame.scrollY, height: plannedFrame.height },
        captureRegion: targetCaptureRegion,
        sameContext: contextKey === this.coverageContext && this.consecutiveBandScans < MAX_CONSECUTIVE_BAND_SCANS
      });

      if (plan.mode === "none") {
        // Everything on screen was already read. The store repaints it with
        // no capture, no OCR, and no network call.
        const restored = this.syncOverlays();
        this.overlay.setStatus(
          "ready",
          restored ? `${restored}개 말풍선 번역 표시 중` : "읽을 글자를 찾지 못했어요",
          "이미 읽은 구간이라 기억해 둔 번역을 그대로 표시했습니다."
        );
        return;
      }

      // 캡처에 직전 번역 패치가 들어가지 않도록 한 프레임 동안 숨깁니다.
      // Two animation frames guarantee one paint with the old translation
      // patches hidden. With nothing mounted there is nothing to hide, so the
      // first scan of a screen does not pay for them.
      this.overlay.setCapturing(true);
      if (this.overlay.patches.size) {
        await nextFrame();
        await nextFrame();
      }
      const frame = getViewportFrame();
      const glossary = entriesForLanguage(this.glossary, this.settings.sourceLanguage, this.settings.targetLanguage);
      const cacheScope = currentEpisode();
      if (this.store.setScope(cacheScope)) {
        // A same-tab chapter change discards the store, so nothing on this
        // page has been read yet.
        this.invalidateCoverage();
        this.overlay.patches.clear();
        this.suppressedCandidates = [];
      }

      const requestedAt = performance.now();
      // A tight selection used to crop the bubble outline at its edge, making
      // the complete-bubble guard defer it forever. Include context around
      // the selected strip, then filter rendered regions back to the target.
      const ocrCaptureRegion = expandCaptureRegion(plan.captureRegion, frame);
      const response = await askWorker({
        type: "TRANSLATE_VISIBLE_FRAME",
        settings: this.settings,
        glossary,
        cacheScope,
        // Either the reader's whole selection, or just the strip that scrolled
        // into view since the last read.
        captureRegion: ocrCaptureRegion,
        // The service worker compares screenshot pixels with this CSS
        // viewport size before downscaling a high-DPI capture.  It keeps
        // enough pixels for small lettering, while leaving overlay
        // coordinates in the same normalized capture-region system.
        captureViewport: {
          width: frame.width,
          height: frame.height,
          devicePixelRatio: frame.devicePixelRatio
        },
        // A manual refresh is an explicit "read this again", so it must not
        // be answered from the unchanged-frame shortcut.
        bypassFrameSkip: reason === "manual",
        captureToken
      });
      const respondedAt = performance.now();
      if (response.throttled) {
        this.overlay.setStatus("idle", "잠시 뒤 다시 읽습니다");
        setTimeout(() => this.scheduleScan("capture-limit", true), response.retryAfter || 400);
        return;
      }
      if (!this.enabled) return;
      if (response.unchanged) {
        // Nothing on screen changed since the last read, so the store already
        // describes it. Repaint from memory and skip OCR entirely.
        const visible = this.syncOverlays();
        this.overlay.setStatus(
          "ready",
          visible ? `${visible}개 말풍선 번역 표시 중` : "읽을 글자를 찾지 못했어요",
          "화면이 그대로여서 다시 인식하지 않았습니다."
        );
        return;
      }

      // Patches live in document space now, so a scroll during OCR no longer
      // invalidates the result; the regions simply land where they belong.
      const currentFrame = getViewportFrame();
      const candidates: RegionCandidate[] = [];
      for (const region of response.payload.regions) {
        const candidate = this.regionCandidate(region, response.payload, frame, currentFrame, scanSettings);
        if (
          candidate
          && isInSelectedRegion(candidate.documentRect, frame, targetCaptureRegion)
          && !this.isSuppressedCandidate(candidate)
          && (candidate.text || candidate.translation)
        ) {
          candidates.push(candidate);
        }
      }

      // A bubble the server refused to translate because the capture cut it in
      // half must not let this area count as read, otherwise the next scroll
      // would skip it and that bubble would never be translated at all.
      const clipped: Array<Rect & { edges: string[] }> = [];
      for (const region of response.payload.incompleteRegions) {
        const rect = documentRectFromImage(region, response.payload, frame);
        if (rect) clipped.push({ ...rect, edges: region.edges });
      }

      const capturedRect = documentRectOfRegion(response.payload.captureRegion, frame);
      const merged = this.store.merge(candidates, capturedRect);
      this.documentAnchorsStale = false;
      // Only page the server actually read, and read whole, may be claimed.
      // The planned band can be stale if a scroll happened while hiding old
      // patches for the screenshot, so derive coverage from the returned crop.
      const readBand = trimBandForClipped(coverageRangeForRect(capturedRect), clipped);
      this.coverage = readBand ? addCoverage(this.coverage, readBand) : this.coverage;
      this.coverageContext = contextKey;
      this.consecutiveBandScans = plan.mode === "band" ? this.consecutiveBandScans + 1 : 0;
      const visible = this.syncOverlays();
      this.scheduleRegionMemorySave();
      void this.appendTranslationLog(cacheScope, candidates);

      const report = describeScan({
        response: response.payload,
        merged,
        strip: plan.mode === "band",
        clippedCount: clipped.length,
        visibleCount: visible,
        totalMs: performance.now() - startedAt,
        roundTripMs: respondedAt - requestedAt
      });
      this.overlay.setStatus("ready", report.text, report.detail);
    } catch (error) {
      if (this.handleExtensionContextInvalidated(error)) return;
      this.overlay.setStatus("error", errorMessage(error, "번역 중 오류가 발생했습니다."));
    } finally {
      if (this.activeCaptureToken === captureToken) this.activeCaptureToken = null;
      this.overlay.setCapturing(false);
      this.inFlight = false;
      if (this.pendingScan && this.enabled) {
        const next = this.pendingScan;
        this.pendingScan = null;
        this.scheduleScan(next.reason, next.force);
      }
    }
  }
}
