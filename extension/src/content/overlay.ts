import { normalizedCaptureRegion } from "../shared/geometry.ts";
import type { CaptureRegion, Rect, RegionEntry, Settings, ViewportFrame } from "../shared/types.ts";
import { PatchLayer } from "./patches.ts";
import { RegionSelection } from "./selection.ts";

export type OverlayStatus = "idle" | "working" | "ready" | "error";

/** What the toolbar and the selection layer can ask for. */
export interface OverlayActions {
  rescan(): void;
  startSelection(): void;
  cancelSelection(): void;
  applyRegion(region: CaptureRegion): boolean;
  useFullScreen(): void;
  toggleOriginal(): void;
  copyOriginal(): void;
  exclude(entryId: string): void;
  close(): void;
}

const TEMPLATE = `
  <link rel="stylesheet" href="${chrome.runtime.getURL("content.css")}">
  <section class="overlay-shell" aria-label="말풍선 번역 레이어">
    <div class="regions" part="regions"></div>
    <aside class="translation-toolbar" part="toolbar">
      <div class="status-line">
        <span class="status-dot" data-status-dot></span>
        <span class="status-text" data-status-text>대기 중</span>
      </div>
      <div class="toolbar-actions">
        <button type="button" data-action="refresh" title="현재 화면 다시 번역">↻</button>
        <button type="button" data-action="exclude" title="오인식 번역 제외: 누른 뒤 번역 패치를 클릭" aria-pressed="false">제외</button>
        <button type="button" data-action="select-region" title="번역할 화면 영역 지정" aria-pressed="false">영역</button>
        <button type="button" data-action="original" title="번역을 숨기고 원문 보기" aria-pressed="false">원문</button>
        <button type="button" data-action="copy-original" title="현재 화면의 OCR 원문 전체 복사">복사</button>
        <button type="button" data-action="close" title="화면 번역 끄기">×</button>
      </div>
    </aside>
    <div class="region-selection" data-region-selection tabindex="-1" hidden>
      <div class="region-selection-surface" data-region-selection-surface aria-hidden="true"></div>
      <div class="region-selection-box" data-region-selection-box hidden></div>
      <aside class="region-selection-panel" aria-live="polite">
        <strong>번역할 영역을 드래그하세요</strong>
        <span data-region-selection-hint>선택한 영역만 OCR과 번역에 사용합니다.</span>
        <div class="region-selection-actions">
          <button type="button" data-action="selection-clear">전체 화면</button>
          <button type="button" data-action="selection-cancel">취소</button>
        </div>
      </aside>
    </div>
    <aside class="reload-required" data-reload-required role="alert" hidden>
      <strong>확장 프로그램이 새로고침되었습니다.</strong>
      <span>이 웹툰 탭도 새로고침한 뒤 번역을 다시 시작해 주세요.</span>
    </aside>
  </section>`;

function setPressed(button: HTMLElement, pressed: boolean): void {
  button.classList.toggle("active", pressed);
  button.setAttribute("aria-pressed", String(pressed));
}

/** Everything the extension draws on the page, inside one shadow root. */
export class TranslationOverlay {
  readonly patches: PatchLayer;
  private readonly host: HTMLElement;
  private readonly selection: RegionSelection;
  private readonly regions: HTMLElement;
  private readonly toolbar: HTMLElement;
  private readonly statusText: HTMLElement;
  private readonly statusDot: HTMLElement;
  private readonly regionButton: HTMLElement;
  private readonly excludeButton: HTMLElement;
  private readonly originalButton: HTMLElement;
  private readonly reloadRequired: HTMLElement;
  private exclusionMode = false;

  constructor(actions: OverlayActions) {
    this.host = document.createElement("webtoon-translation-overlay");
    this.host.setAttribute("aria-live", "polite");
    this.host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;";
    const shadow = this.host.attachShadow({ mode: "open" });
    shadow.innerHTML = TEMPLATE;
    const find = (selector: string): HTMLElement => shadow.querySelector<HTMLElement>(selector)!;
    const onClick = (action: string, run: () => void): HTMLElement => {
      const button = find(`[data-action=${action}]`);
      button.addEventListener("click", run);
      return button;
    };

    this.regions = find(".regions");
    this.toolbar = find(".translation-toolbar");
    this.statusText = find("[data-status-text]");
    this.statusDot = find("[data-status-dot]");
    this.reloadRequired = find("[data-reload-required]");
    this.selection = new RegionSelection(shadow, {
      apply: (region) => actions.applyRegion(region),
      cancel: () => actions.cancelSelection()
    });
    this.patches = new PatchLayer(this.regions, (entryId) => {
      if (this.exclusionMode) actions.exclude(entryId);
    });

    onClick("refresh", () => actions.rescan());
    this.excludeButton = onClick("exclude", () => this.setExclusionMode(!this.exclusionMode));
    this.regionButton = onClick("select-region", () => actions.startSelection());
    this.originalButton = onClick("original", () => actions.toggleOriginal());
    onClick("copy-original", () => actions.copyOriginal());
    onClick("close", () => actions.close());
    onClick("selection-clear", () => actions.useFullScreen());
    onClick("selection-cancel", () => actions.cancelSelection());
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !this.exclusionMode) return;
      event.preventDefault();
      this.setExclusionMode(false);
      this.setStatus("idle", "오인식 제외를 취소했습니다.");
    });
  }

  get selecting(): boolean {
    return this.selection.active;
  }

  mount(): void {
    if (!this.host.isConnected) document.documentElement.append(this.host);
  }

  setCaptureRegionActive(captureRegion: CaptureRegion | null): void {
    const active = Boolean(normalizedCaptureRegion(captureRegion));
    setPressed(this.regionButton, active);
    this.regionButton.title = active ? "번역할 화면 영역 다시 지정 (지정됨)" : "번역할 화면 영역 지정";
  }

  beginRegionSelection(captureRegion: CaptureRegion | null): void {
    if (this.selection.active) return;
    this.regions.style.visibility = "hidden";
    this.setCaptureRegionActive(captureRegion);
    this.selection.begin(captureRegion);
  }

  endRegionSelection(): void {
    if (!this.selection.active) return;
    this.selection.end();
    this.regions.style.visibility = "";
  }

  setEnabled(enabled: boolean): void {
    this.host.style.display = enabled ? "block" : "none";
    if (!enabled) {
      this.endRegionSelection();
      this.patches.clear();
    }
  }

  /** Hide everything for the moment the screenshot is taken. */
  setCapturing(capturing: boolean): void {
    const mustStay = !this.reloadRequired.hidden || this.selection.active;
    this.host.style.visibility = capturing && !mustStay ? "hidden" : "visible";
  }

  showReloadRequired(): void {
    this.endRegionSelection();
    this.patches.clear();
    this.toolbar.hidden = true;
    this.reloadRequired.hidden = false;
    this.host.style.display = "block";
    this.host.style.visibility = "visible";
  }

  setStatus(status: OverlayStatus, text: string, detail = ""): void {
    this.statusText.textContent = text;
    this.statusText.title = detail || text;
    this.statusDot.dataset.state = status;
  }

  setExclusionMode(enabled: boolean): void {
    this.exclusionMode = enabled;
    this.regions.classList.toggle("exclude-mode", enabled);
    setPressed(this.excludeButton, enabled);
    this.excludeButton.title = enabled
      ? "제외할 번역 패치를 클릭하세요 (Esc로 취소)"
      : "오인식 번역 제외: 누른 뒤 번역 패치를 클릭";
    if (enabled) {
      this.setStatus("idle", "제외할 번역 패치를 클릭하세요", "오인식 패치 한 개를 이번 회차에서 숨깁니다. 누락된 영역은 ↻로 다시 읽을 수 있어요.");
    }
  }

  sync(entries: RegionEntry[], settings: Settings, frame: ViewportFrame, elementRects: Map<string, Rect>): number {
    setPressed(this.originalButton, settings.showOriginal);
    return this.patches.sync(entries, settings, frame, elementRects);
  }
}
