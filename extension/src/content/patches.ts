import { rectsIntersect, resolveAnchorRect } from "../shared/geometry.ts";
import type { Rect, RegionEntry, Settings, ViewportFrame } from "../shared/types.ts";
import { clamp, toViewportRect } from "./viewport.ts";

// Keep a patch mounted slightly beyond the viewport so a slow scroll does not
// pop it in at the very edge of the screen.
const VISIBLE_MARGIN_PX = 64;

interface Patch {
  box: HTMLElement;
  copy: HTMLElement;
  /** Where the patch is on screen, for the hover reveal's hit test. */
  hit: Rect;
  size: string;
  /** What the current font size was fitted for. */
  fitKey: string;
  displayText: string;
  displayLanguage: string;
  revealText: string;
  revealLanguage: string;
}

/** The translations currently drawn over the artwork. */
export class PatchLayer {
  // Mounted patches, keyed by store entry id. Anything scrolled out of the
  // viewport is removed from here so no stale translation stays on screen.
  private readonly patches = new Map<string, Patch>();
  private hoveredId: string | null = null;
  private fontScale = 1;
  private readonly root: HTMLElement;
  private readonly onPatchClick: (entryId: string) => void;

  constructor(root: HTMLElement, onPatchClick: (entryId: string) => void) {
    this.root = root;
    this.onPatchClick = onPatchClick;
  }

  get size(): number {
    return this.patches.size;
  }

  visibleIds(): Set<string> {
    return new Set(this.patches.keys());
  }

  clear(): void {
    this.patches.clear();
    this.hoveredId = null;
    this.root.replaceChildren();
  }

  private mount(id: string): Patch {
    const box = document.createElement("article");
    box.className = "translation-region";
    box.addEventListener("click", () => this.onPatchClick(id));
    const copy = document.createElement("span");
    copy.className = "translation-copy";
    box.append(copy);
    this.root.append(box);
    const patch: Patch = {
      box,
      copy,
      hit: { left: 0, top: 0, width: 0, height: 0 },
      size: "",
      fitKey: "",
      displayText: "",
      displayLanguage: "",
      revealText: "",
      revealLanguage: ""
    };
    this.patches.set(id, patch);
    return patch;
  }

  private fitText({ box, copy }: Patch): void {
    const availableWidth = box.clientWidth;
    const availableHeight = box.clientHeight;
    if (!availableWidth || !availableHeight) return;

    // A translated sentence can occupy more space than the source line. Fit after
    // the browser has wrapped Korean text so it stays inside the complete bubble box.
    const characters = Array.from(copy.textContent || "").length || 1;
    const densitySize = Math.sqrt((availableWidth * availableHeight) / Math.max(1, characters * 0.68));
    const maximum = Math.max(8, Math.min(30, densitySize * this.fontScale, availableHeight * 0.82));
    const minimum = Math.max(6, Math.min(11, availableHeight * 0.42, availableWidth * 0.12));
    let fontSize = Math.max(minimum, maximum);

    box.classList.remove("is-overflowing");
    for (; fontSize >= minimum; fontSize -= 0.5) {
      copy.style.fontSize = `${fontSize.toFixed(1)}px`;
      if (copy.scrollHeight <= availableHeight + 1 && copy.scrollWidth <= availableWidth + 1) break;
    }

    // Do not crop a long translation even in a very small OCR region. The grouping
    // service normally gives this text a full bubble-sized box; this fallback keeps
    // the last line visible while that response is loading or for edge cases.
    if (copy.scrollHeight > availableHeight + 1) {
      box.classList.add("is-overflowing");
    }
  }

  // Mount, move, or drop each stored translation for the current scroll
  // position. This is what makes a bubble's patch disappear once its bubble
  // leaves the screen and come straight back when it returns.
  sync(entries: RegionEntry[], settings: Settings, frame: ViewportFrame, elementRects: Map<string, Rect>): number {
    const showOriginal = settings.showOriginal;
    // Remembered by the hover reveal, which has to re-fit whatever it swaps in.
    this.fontScale = clamp(settings.fontScale || 1, 0.7, 1.7);
    const viewportBounds = { left: 0, top: 0, width: frame.width, height: frame.height };
    this.root.style.setProperty("--overlay-opacity", String(settings.overlayOpacity ?? 0.93));

    const pendingFit: Patch[] = [];
    const live = new Set<string>();
    let visible = 0;

    for (const entry of entries) {
      const documentRect = resolveAnchorRect(entry.anchor, elementRects) || entry.documentRect;
      const rect = toViewportRect(documentRect, frame);
      if (!rectsIntersect(rect, viewportBounds, VISIBLE_MARGIN_PX)) continue;

      const original = entry.text.trim();
      const translation = entry.translation.trim();
      const displayedText = showOriginal ? original : translation || original;
      if (!displayedText) continue;

      live.add(entry.id);
      visible += 1;
      const patch = this.patches.get(entry.id) ?? this.mount(entry.id);
      const { box, copy } = patch;

      // Position with a transform so following the scroll stays on the
      // compositor; only width/height, which change rarely, touch layout.
      box.style.transform = `translate3d(${rect.left.toFixed(1)}px, ${rect.top.toFixed(1)}px, 0)`;
      const size = `${rect.width.toFixed(1)}px|${rect.height.toFixed(1)}px`;
      if (patch.size !== size) {
        patch.size = size;
        box.style.width = `${rect.width.toFixed(1)}px`;
        box.style.height = `${rect.height.toFixed(1)}px`;
      }
      // Hit testing for the hover reveal reads this instead of the styles, so it
      // never has to parse a transform.
      patch.hit = rect;
      box.classList.toggle("show-original", showOriginal);
      box.setAttribute(
        "aria-label",
        showOriginal ? `원문 표시: ${original || translation}` : `한국어 번역: ${translation || original}`
      );

      // Both texts stay with the patch so the hover reveal can show the
      // translation of a bubble that is currently displaying its original.
      patch.displayText = displayedText;
      patch.displayLanguage = showOriginal ? settings.sourceLanguage : settings.targetLanguage;
      patch.revealText = translation || original;
      patch.revealLanguage = settings.targetLanguage;
      copy.lang = patch.displayLanguage;
      const text = box.classList.contains("is-hover-revealed") ? patch.revealText : displayedText;
      if (copy.textContent !== text) copy.textContent = text;

      // Refitting every patch on every scroll frame would force a layout per
      // bubble. Only the ones whose box or text actually changed need it.
      const fitKey = `${rect.width.toFixed(1)}x${rect.height.toFixed(1)}|${this.fontScale}|${displayedText}`;
      if (patch.fitKey !== fitKey) {
        patch.fitKey = fitKey;
        pendingFit.push(patch);
      }
    }

    for (const [id, { box }] of this.patches) {
      if (live.has(id)) continue;
      box.remove();
      this.patches.delete(id);
      if (this.hoveredId === id) this.hoveredId = null;
    }

    if (pendingFit.length) {
      requestAnimationFrame(() => {
        for (const patch of pendingFit) {
          if (patch.box.isConnected) this.fitText(patch);
        }
      });
    }

    return visible;
  }

  // Reveal a single remembered translation under the pointer. Hit testing is
  // done against the mounted patches rather than by making the overlay
  // interactive, so the page keeps every pointer event it would normally get.
  updateHover(point: { x: number; y: number } | null): void {
    let hoveredId: string | null = null;
    if (point) {
      for (const [id, { hit }] of this.patches) {
        if (point.x < hit.left || point.x > hit.left + hit.width) continue;
        if (point.y < hit.top || point.y > hit.top + hit.height) continue;
        hoveredId = id;
        break;
      }
    }
    if (hoveredId === this.hoveredId) return;

    const previous = this.hoveredId ? this.patches.get(this.hoveredId) : null;
    if (previous) {
      previous.box.classList.remove("is-hover-revealed");
      this.swapText(previous, previous.displayText, previous.displayLanguage);
    }
    this.hoveredId = hoveredId;
    const patch = hoveredId ? this.patches.get(hoveredId) : null;
    if (!patch) return;
    patch.box.classList.add("is-hover-revealed");
    // Revealing the original again would show what the artwork already says.
    // What the reader wants back is the translation.
    this.swapText(patch, patch.revealText, patch.revealLanguage);
  }

  private swapText(patch: Patch, text: string, language: string): void {
    if (!text || patch.copy.textContent === text) return;
    patch.copy.textContent = text;
    patch.copy.lang = language || patch.copy.lang;
    // The swapped-in text is a different length, so the fitted size no longer
    // applies. Force a refit on the next frame.
    patch.fitKey = "";
    requestAnimationFrame(() => {
      if (patch.box.isConnected) this.fitText(patch);
    });
  }
}
