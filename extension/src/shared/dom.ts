import { LANGUAGE_OPTIONS } from "./settings.ts";

/** The element marked `data-<name>` on an extension page. */
export function find<Found extends HTMLElement = HTMLElement>(name: string): Found {
  return document.querySelector<Found>(`[data-${name}]`)!;
}

export function setOptions(select: HTMLSelectElement, options: ReadonlyArray<{ code: string; label: string }> = LANGUAGE_OPTIONS): void {
  select.replaceChildren(...options.map(({ code, label }) => new Option(label, code)));
}

export function errorText(error: unknown, fallback: string): string {
  return (error instanceof Error && error.message) || fallback;
}

/** Let a button say what it just did, then return to its own label. */
export function confirmOn(button: HTMLButtonElement, message: string): void {
  const label = (button.dataset.label ??= button.textContent ?? "");
  button.textContent = message;
  setTimeout(() => {
    if (button.textContent === message) button.textContent = label;
  }, 1_500);
}
