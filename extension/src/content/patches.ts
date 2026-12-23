import { rectsIntersect, resolveAnchorRect } from "../shared/geometry.ts";
import type { CaptureRegion, Lettering, Rect, RegionEntry, Settings, ViewportFrame } from "../shared/types.ts";
import { clamp, toViewportRect } from "./viewport.ts";

// Keep a patch mounted slightly beyond the viewport so a slow scroll does not
// pop it in at the very edge of the screen.
const VISIBLE_MARGIN_PX = 64;
const MIN_FONT_PX = 9;
const FONT_STEP_PX = 0.5;

interface Patch {
  box: HTMLElement;
  /** Repaints the original letters in the bubble's own colour. */
  eraser: HTMLImageElement;
  /** The space the translation may use. */
  room: HTMLElement;
  copy: HTMLElement;
  /** Where the patch is on screen, for the hover reveal's hit test. */
  hit: Rect;
  size: string;
  lettering: Lettering | null | undefined;
  /** What the current font size was fitted for. */
  fitKey: string;
  fontSize: number;
}

function placeInside(element: HTMLElement, { x, y, width, height }: CaptureRegion): void {
  element.style.left = `${x * 100}%`;
  element.style.top = `${y * 100}%`;
  element.style.width = `${width * 100}%`;
  element.style.height = `${height * 100}%`;
}

/** The size the translation starts from before it is made to fit. */
function wantedFontSize(lettering: Lettering | null | undefined, rect: Rect, text: string): number {
  if (lettering) return lettering.fontSize * rect.height;
  // Nothing is known about the original letters: fill the box they were in.
  const characters = Math.max(1, Array.from(text).length);
  return Math.min(30, Math.sqrt((rect.width * rect.height) / (characters * 0.68)));
}

/** The translations currently drawn over the artwork. */
export class PatchLayer {
  // Mounted patches, keyed by store entry id. Anything scrolled out of the
  // viewport is removed from here so no stale translation stays on screen.
  private readonly patches = new Map<string, Patch>();
  private hoveredId: string | null = null;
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

  /** Fit every mounted translation again, e.g. once the font has arrived. */
  refit(): void {
    this.fitAll([...this.patches.values()]);
  }

  private mount(id: string): Patch {
    const box = document.createElement("article");
    box.className = "translation-region";
    box.addEventListener("click", () => this.onPatchClick(id));
    const eraser = document.createElement("img");
    eraser.className = "translation-eraser";
    eraser.alt = "";
    eraser.decoding = "sync";
    const room = document.createElement("div");
    room.className = "translation-room";
    const copy = document.createElement("span");
    copy.className = "translation-copy";
    room.append(copy);
    box.append(eraser, room);
    this.root.append(box);
    const patch: Patch = {
      box,
      eraser,
      room,
      copy,
      hit: { left: 0, top: 0, width: 0, height: 0 },
      size: "",
      lettering: undefined,
      fitKey: "",
      fontSize: MIN_FONT_PX
    };
    this.patches.set(id, patch);
    return patch;
  }

  private setLettering(patch: Patch, lettering: Lettering | null): void {
    if (patch.lettering === lettering) return;
    patch.lettering = lettering;
    const { box, eraser, room, copy } = patch;
    box.classList.toggle("is-plain", !lettering);
    eraser.hidden = !lettering;
    placeInside(room, lettering?.room ?? { x: 0, y: 0, width: 1, height: 1 });
    copy.style.color = lettering?.color ?? "";
    if (!lettering) return;
    placeInside(eraser, lettering.box);
    eraser.src = lettering.image;
  }

  /** Shrink a translation until it fits, starting from the original's size. */
  private fitText({ room, copy, fontSize }: Patch): void {
    const { clientWidth, clientHeight } = room;
    if (!clientWidth || !clientHeight) return;
    const fits = (size: number) => {
      copy.style.fontSize = `${size}px`;
      return copy.offsetHeight <= clientHeight + 1 && copy.scrollWidth <= clientWidth + 1;
    };
    if (fits(fontSize)) return;
    let low = Math.min(MIN_FONT_PX, fontSize);
    let high = fontSize;
    while (high - low > FONT_STEP_PX) {
      const middle = (low + high) / 2;
      if (fits(middle)) low = middle;
      else high = middle;
    }
    // Too long even at the smallest size: let it run over rather than cut it.
    fits(low);
  }

  private fitAll(patches: Patch[]): void {
    if (!patches.length) return;
    requestAnimationFrame(() => {
      for (const patch of patches) {
        if (patch.box.isConnected) this.fitText(patch);
      }
    });
  }

  // Mount, move, or drop each stored translation for the current scroll
  // position. This is what makes a bubble's patch disappear once its bubble
  // leaves the screen and come straight back when it returns.
  sync(entries: RegionEntry[], settings: Settings, frame: ViewportFrame, elementRects: Map<string, Rect>): number {
    const fontScale = clamp(settings.fontScale || 1, 0.7, 1.7);
    const viewportBounds = { left: 0, top: 0, width: frame.width, height: frame.height };
    this.root.classList.toggle("show-original", settings.showOriginal);

    const pendingFit: Patch[] = [];
    const live = new Set<string>();

    for (const entry of entries) {
      const text = entry.translation.trim() || entry.text.trim();
      // A reader that swaps panels in and out leaves other artwork where this
      // one was, so without its element the translation has no place to go.
      const documentRect = entry.anchor?.kind === "element"
        ? resolveAnchorRect(entry.anchor, elementRects)
        : entry.documentRect;
      if (!text || !documentRect) continue;
      const rect = toViewportRect(documentRect, frame);
      if (!rectsIntersect(rect, viewportBounds, VISIBLE_MARGIN_PX)) continue;

      live.add(entry.id);
      const patch = this.patches.get(entry.id) ?? this.mount(entry.id);
      const { box, copy } = patch;

      // Position with a transform so following the scroll stays on the
      // compositor; only width/height, which change rarely, touch layout.
      box.style.transform = `translate3d(${rect.left.toFixed(2)}px, ${rect.top.toFixed(2)}px, 0)`;
      const size = `${rect.width.toFixed(1)}|${rect.height.toFixed(1)}`;
      if (patch.size !== size) {
        patch.size = size;
        box.style.width = `${rect.width.toFixed(1)}px`;
        box.style.height = `${rect.height.toFixed(1)}px`;
      }
      // Hit testing for the hover reveal reads this instead of the styles, so it
      // never has to parse a transform.
      patch.hit = rect;
      const lettering = entry.lettering ?? null;
      const relettered = patch.lettering !== lettering;
      this.setLettering(patch, lettering);
      copy.lang = settings.targetLanguage;
      if (copy.textContent !== text) copy.textContent = text;

      // Refitting every patch on every scroll frame would force a layout per
      // bubble. Only the ones whose box or text actually changed need it.
      const fitKey = `${size}|${fontScale}|${text}`;
      if (relettered || patch.fitKey !== fitKey) {
        patch.fitKey = fitKey;
        patch.fontSize = Math.max(MIN_FONT_PX, wantedFontSize(lettering, rect, text) * fontScale);
        pendingFit.push(patch);
      }
    }

    for (const [id, { box }] of this.patches) {
      if (live.has(id)) continue;
      box.remove();
      this.patches.delete(id);
      if (this.hoveredId === id) this.hoveredId = null;
    }

    this.fitAll(pendingFit);
    return live.size;
  }

  // Reveal a single translation under the pointer while the original is shown.
  // Hit testing is done against the mounted patches rather than by making the
  // overlay interactive, so the page keeps every pointer event it would get.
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
    if (this.hoveredId) this.patches.get(this.hoveredId)?.box.classList.remove("is-revealed");
    if (hoveredId) this.patches.get(hoveredId)?.box.classList.add("is-revealed");
    this.hoveredId = hoveredId;
  }
}
