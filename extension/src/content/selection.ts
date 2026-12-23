import { normalizedCaptureRegion } from "../shared/geometry.ts";
import type { CaptureRegion } from "../shared/types.ts";
import { clamp } from "./viewport.ts";

const MIN_CAPTURE_REGION_PIXELS = 24;

interface Point {
  x: number;
  y: number;
}

interface Drag {
  pointerId: number;
  start: Point;
  end: Point;
}

export interface SelectionActions {
  /** Returns false when the region could not be used. */
  apply(region: CaptureRegion): boolean;
  cancel(): void;
}

function rectBetween(start: Point, end: Point): CaptureRegion {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y)
  };
}

function viewportSize(): { width: number; height: number } {
  return { width: Math.max(1, window.innerWidth), height: Math.max(1, window.innerHeight) };
}

function pointOf(event: PointerEvent): Point {
  const { width, height } = viewportSize();
  return { x: clamp(event.clientX, 0, width), y: clamp(event.clientY, 0, height) };
}

/** The full-screen layer on which the reader drags out the area to translate. */
export class RegionSelection {
  active = false;
  private drag: Drag | null = null;
  private readonly layer: HTMLElement;
  private readonly surface: HTMLElement;
  private readonly box: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly actions: SelectionActions;

  constructor(root: ShadowRoot, actions: SelectionActions) {
    this.actions = actions;
    this.layer = root.querySelector<HTMLElement>("[data-region-selection]")!;
    this.surface = root.querySelector<HTMLElement>("[data-region-selection-surface]")!;
    this.box = root.querySelector<HTMLElement>("[data-region-selection-box]")!;
    this.hint = root.querySelector<HTMLElement>("[data-region-selection-hint]")!;

    this.surface.addEventListener("pointerdown", (event) => this.onPointerDown(event));
    this.surface.addEventListener("pointermove", (event) => this.onPointerMove(event));
    this.surface.addEventListener("pointerup", (event) => this.onPointerUp(event));
    this.surface.addEventListener("pointercancel", (event) => this.onPointerCancel(event));
    this.surface.addEventListener("wheel", (event) => event.preventDefault(), { passive: false });
    this.layer.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      actions.cancel();
    });
  }

  begin(current: CaptureRegion | null): void {
    if (this.active) return;
    const selected = normalizedCaptureRegion(current);
    this.active = true;
    this.drag = null;
    this.layer.hidden = false;
    this.setHint(
      selected
        ? "현재 범위가 표시되어 있어요. 새 범위를 드래그하거나 전체 화면을 누르세요."
        : "선택한 영역만 OCR과 번역에 사용합니다."
    );
    const { width, height } = viewportSize();
    this.showBox(
      selected && {
        x: selected.x * width,
        y: selected.y * height,
        width: selected.width * width,
        height: selected.height * height
      }
    );
    requestAnimationFrame(() => {
      if (this.active) this.layer.focus({ preventScroll: true });
    });
  }

  end(): void {
    if (!this.active) return;
    if (this.drag) this.releasePointer(this.drag.pointerId);
    this.active = false;
    this.drag = null;
    this.layer.hidden = true;
    this.box.hidden = true;
  }

  private setHint(text: string): void {
    this.hint.textContent = text;
  }

  private showBox(rect: CaptureRegion | null): void {
    this.box.hidden = !rect || rect.width <= 0 || rect.height <= 0;
    if (!rect || this.box.hidden) return;
    this.box.style.left = `${rect.x}px`;
    this.box.style.top = `${rect.y}px`;
    this.box.style.width = `${rect.width}px`;
    this.box.style.height = `${rect.height}px`;
  }

  private releasePointer(pointerId: number): void {
    if (this.surface.hasPointerCapture(pointerId)) this.surface.releasePointerCapture(pointerId);
  }

  private onPointerDown(event: PointerEvent): void {
    if (!this.active || event.button !== 0) return;
    event.preventDefault();
    const point = pointOf(event);
    this.drag = { pointerId: event.pointerId, start: point, end: point };
    this.surface.setPointerCapture(event.pointerId);
    this.showBox(null);
    this.setHint("드래그를 마치면 선택한 영역에 바로 번역을 표시합니다.");
  }

  private onPointerMove(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    event.preventDefault();
    this.drag.end = pointOf(event);
    this.showBox(rectBetween(this.drag.start, this.drag.end));
  }

  private onPointerUp(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    event.preventDefault();
    const rect = rectBetween(this.drag.start, pointOf(event));
    this.drag = null;
    this.releasePointer(event.pointerId);
    if (rect.width < MIN_CAPTURE_REGION_PIXELS || rect.height < MIN_CAPTURE_REGION_PIXELS) {
      this.setHint(`가로와 세로를 각각 ${MIN_CAPTURE_REGION_PIXELS}px 이상 드래그해 주세요.`);
      return;
    }
    const { width, height } = viewportSize();
    const applied = this.actions.apply({
      x: rect.x / width,
      y: rect.y / height,
      width: rect.width / width,
      height: rect.height / height
    });
    if (!applied) this.setHint("영역을 적용하지 못했습니다. 다시 드래그해 주세요.");
  }

  private onPointerCancel(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    this.drag = null;
    this.releasePointer(event.pointerId);
    this.setHint("드래그가 취소됐습니다. 다시 범위를 지정해 주세요.");
  }
}
