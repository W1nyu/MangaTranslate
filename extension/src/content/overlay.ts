import type { CaptureRegion, Rect, RegionEntry, Settings, ViewportFrame } from "../shared/types.ts";
import { normalizedCaptureRegion } from "../shared/geometry.ts";
import { loadOverlayFont } from "./font.ts";
import { PatchLayer } from "./patches.ts";
import { RegionSelection } from "./selection.ts";

/** `paid` is a finished scan that a billed engine answered. */
export type OverlayStatus = "idle" | "working" | "ready" | "paid" | "error";

const NOTICE_MS = 2_000;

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

// A page that never settles must not stop the reader from getting a translation.
const PRESENT_TIMEOUT_MS = 1000;

const TEMPLATE = `
  <link rel="stylesheet" href="${chrome.runtime.getURL("content.css")}">
  <section class="overlay-shell" aria-label="말풍선 번역">
    <div class="regions"></div>
    <div class="probe" data-probe></div>
    <aside class="bar toolbar" data-toolbar data-status="idle">
      <b data-status-text></b>
      <button type="button" data-action="refresh">다시 읽기</button>
      <button type="button" data-action="select-region" aria-pressed="false">영역</button>
      <button type="button" data-action="original" aria-pressed="false">원문</button>
      <button type="button" data-action="exclude">제외</button>
      <button type="button" data-action="copy-original">복사</button>
      <button type="button" data-action="close">끄기</button>
    </aside>
    <aside class="bar toolbar" data-exclusion-bar hidden>
      <b>지울 번역을 누르세요</b>
      <button type="button" data-action="exclude-cancel">취소</button>
    </aside>
    <div class="region-selection" data-region-selection tabindex="-1" hidden>
      <div class="region-selection-surface" data-region-selection-surface aria-hidden="true"></div>
      <div class="region-selection-box" data-region-selection-box hidden></div>
      <aside class="bar region-selection-bar">
        <b data-region-selection-hint aria-live="polite"></b>
        <button type="button" data-action="selection-clear">전체 화면</button>
        <button type="button" data-action="selection-cancel">취소</button>
      </aside>
    </div>
    <aside class="bar toolbar" data-reload-required role="alert" hidden>
      <b>이 탭을 새로고침해 주세요</b>
    </aside>
  </section>`;

function setPressed(button: HTMLElement, pressed: boolean): void {
  button.setAttribute("aria-pressed", String(pressed));
}

/** Everything the extension draws on the page, inside one shadow root. */
export class TranslationOverlay {
  readonly patches: PatchLayer;
  private readonly host: HTMLElement;
  private readonly selection: RegionSelection;
  private readonly probe: HTMLElement;
  private readonly regions: HTMLElement;
  private readonly toolbar: HTMLElement;
  private readonly exclusionBar: HTMLElement;
  private readonly statusText: HTMLElement;
  private readonly regionButton: HTMLElement;
  private readonly originalButton: HTMLElement;
  private readonly reloadRequired: HTMLElement;
  private exclusionMode = false;
  private status = { kind: "idle" as OverlayStatus, text: "", detail: "" };
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(actions: OverlayActions) {
    this.host = document.createElement("webtoon-translation-overlay");
    this.host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;";
    const shadow = this.host.attachShadow({ mode: "open" });
    shadow.innerHTML = TEMPLATE;
    const find = (selector: string): HTMLElement => shadow.querySelector<HTMLElement>(selector)!;
    const onClick = (action: string, run: () => void): HTMLElement => {
      const button = find(`[data-action=${action}]`);
      button.addEventListener("click", run);
      return button;
    };

    this.probe = find("[data-probe]");
    this.regions = find(".regions");
    this.toolbar = find("[data-toolbar]");
    this.exclusionBar = find("[data-exclusion-bar]");
    this.statusText = find("[data-status-text]");
    this.reloadRequired = find("[data-reload-required]");
    this.selection = new RegionSelection(shadow, {
      apply: (region) => actions.applyRegion(region),
      cancel: () => actions.cancelSelection()
    });
    this.patches = new PatchLayer(this.regions, (entryId) => {
      if (this.exclusionMode) actions.exclude(entryId);
    });

    onClick("refresh", () => actions.rescan());
    onClick("exclude", () => this.setExclusionMode(true));
    onClick("exclude-cancel", () => this.setExclusionMode(false));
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
    });
  }

  get selecting(): boolean {
    return this.selection.active;
  }

  mount(): void {
    if (!this.host.isConnected) document.documentElement.append(this.host);
    void loadOverlayFont().then(() => this.patches.refit());
  }

  private updateBars(): void {
    const stale = !this.reloadRequired.hidden;
    this.toolbar.hidden = stale || this.exclusionMode || this.selection.active;
    this.exclusionBar.hidden = stale || !this.exclusionMode;
  }

  setCaptureRegionActive(captureRegion: CaptureRegion | null): void {
    setPressed(this.regionButton, Boolean(normalizedCaptureRegion(captureRegion)));
  }

  beginRegionSelection(captureRegion: CaptureRegion | null): void {
    if (this.selection.active) return;
    this.regions.style.visibility = "hidden";
    this.setCaptureRegionActive(captureRegion);
    this.selection.begin(captureRegion);
    this.setExclusionMode(false);
  }

  endRegionSelection(): void {
    if (!this.selection.active) return;
    this.selection.end();
    this.regions.style.visibility = "";
    this.updateBars();
  }

  setEnabled(enabled: boolean): void {
    this.host.style.display = enabled ? "block" : "none";
    if (!enabled) {
      this.endRegionSelection();
      this.setExclusionMode(false);
      this.patches.clear();
    }
  }

  /** Hide everything for the moment the screenshot is taken. */
  setCapturing(capturing: boolean): void {
    const mustStay = !this.reloadRequired.hidden || this.selection.active;
    this.host.style.visibility = capturing && !mustStay ? "hidden" : "visible";
  }

  /**
   * Resolves once what was changed before this call is on screen.
   *
   * Animation frames are not enough: while Chrome is still drawing a large new
   * picture they keep firing, and the screen goes on showing the old state. An
   * animation the compositor runs only starts together with the new state.
   */
  async presented(): Promise<void> {
    const animation = this.probe.animate({ opacity: [0.01, 0.02] }, 1000);
    try {
      await Promise.race([animation.ready, new Promise((resolve) => setTimeout(resolve, PRESENT_TIMEOUT_MS))]);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } finally {
      animation.cancel();
    }
  }

  showReloadRequired(): void {
    this.endRegionSelection();
    this.patches.clear();
    this.reloadRequired.hidden = false;
    this.setExclusionMode(false);
    this.host.style.display = "block";
    this.host.style.visibility = "visible";
  }

  setStatus(kind: OverlayStatus, text: string, detail = ""): void {
    clearTimeout(this.noticeTimer);
    this.status = { kind, text, detail };
    this.renderStatus();
  }

  /** Say something briefly, then go back to the current status. */
  notify(text: string): void {
    clearTimeout(this.noticeTimer);
    this.toolbar.dataset.status = "idle";
    this.statusText.textContent = text;
    this.statusText.title = "";
    this.noticeTimer = setTimeout(() => this.renderStatus(), NOTICE_MS);
  }

  private renderStatus(): void {
    const { kind, text, detail } = this.status;
    this.toolbar.dataset.status = kind;
    this.statusText.textContent = text;
    this.statusText.title = detail;
  }

  setExclusionMode(enabled: boolean): void {
    this.exclusionMode = enabled;
    this.regions.classList.toggle("exclude-mode", enabled);
    this.updateBars();
  }

  sync(entries: RegionEntry[], settings: Settings, frame: ViewportFrame, elementRects: Map<string, Rect>): number {
    setPressed(this.originalButton, settings.showOriginal);
    return this.patches.sync(entries, settings, frame, elementRects);
  }
}
