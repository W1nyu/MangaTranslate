import type { PaidUsageSnapshot } from "../shared/api.generated.ts";
import { errorText, find, setOptions } from "../shared/dom.ts";
import { normalizeEntry, validateEntry } from "../shared/glossary.ts";
import { askWorker } from "../shared/messages.ts";
import {
  DEFAULT_SETTINGS,
  formatCharacterCount,
  getGlossary,
  getSettings,
  saveGlossary,
  saveSettings
} from "../shared/settings.ts";
import type { GlossaryRule, Settings } from "../shared/types.ts";

const DEFAULT_PRIORITY = 100;

const elements = {
  requireCompleteBubble: find<HTMLInputElement>("require-complete-bubble"),
  autoDetectComicRegion: find<HTMLInputElement>("auto-detect-comic-region"),
  hoverReveal: find<HTMLInputElement>("hover-reveal"),
  delay: find<HTMLInputElement>("scan-delay"),
  confidence: find<HTMLInputElement>("min-confidence"),
  fontScale: find<HTMLInputElement>("font-scale"),
  delayValue: find("delay-value"),
  confidenceValue: find("confidence-value"),
  fontValue: find("font-value"),
  settingsProblem: find("settings-problem"),
  form: find<HTMLFormElement>("glossary-form"),
  source: find<HTMLInputElement>("entry-source"),
  target: find<HTMLInputElement>("entry-target"),
  saveEntry: find<HTMLButtonElement>("save-entry"),
  toggleConditions: find<HTMLButtonElement>("toggle-conditions"),
  resetForm: find<HTMLButtonElement>("reset-form"),
  glossaryProblem: find("glossary-problem"),
  conditions: find("conditions"),
  sourceLanguage: find<HTMLSelectElement>("entry-source-language"),
  targetLanguage: find<HTMLSelectElement>("entry-target-language"),
  caseSensitive: find<HTMLInputElement>("entry-case-sensitive"),
  wholeWord: find<HTMLInputElement>("entry-whole-word"),
  priority: find<HTMLInputElement>("entry-priority"),
  enabled: find<HTMLInputElement>("entry-enabled"),
  list: find("glossary-list"),
  allowPaidFallback: find<HTMLInputElement>("allow-paid-fallback"),
  paidUsage: find("paid-usage"),
  serverUrl: find<HTMLInputElement>("server-url"),
  serverStatus: find("server-status"),
  healthCheck: find<HTMLButtonElement>("health-check")
};

let settings: Settings = { ...DEFAULT_SETTINGS };
let glossary: GlossaryRule[] = [];
let editedId = "";

function showProblem(element: HTMLElement, message: string): void {
  element.textContent = message;
  element.hidden = !message;
}

// Settings ------------------------------------------------------------------

function renderSliders(): void {
  for (const slider of [elements.delay, elements.confidence, elements.fontScale]) {
    const [minimum, maximum] = [Number(slider.min), Number(slider.max)];
    slider.style.setProperty("--filled", `${((Number(slider.value) - minimum) / (maximum - minimum)) * 100}%`);
  }
  elements.delayValue.textContent = `${Number(elements.delay.value) / 1_000}초`;
  elements.confidenceValue.textContent = `${Math.round(Number(elements.confidence.value) * 100)}%`;
  elements.fontValue.textContent = `${Math.round(Number(elements.fontScale.value) * 100)}%`;
}

function renderSettings(): void {
  elements.requireCompleteBubble.checked = settings.requireCompleteBubble !== false;
  elements.autoDetectComicRegion.checked = settings.autoDetectComicRegion !== false;
  elements.hoverReveal.checked = settings.hoverReveal !== false;
  elements.allowPaidFallback.checked = settings.allowPaidFallback === true;
  elements.delay.value = String(settings.scanDelay);
  elements.confidence.value = String(settings.minConfidence);
  elements.fontScale.value = String(settings.fontScale);
  elements.serverUrl.value = settings.serverUrl;
  renderSliders();
}

async function persistSettings(): Promise<void> {
  try {
    settings = await saveSettings({
      requireCompleteBubble: elements.requireCompleteBubble.checked,
      autoDetectComicRegion: elements.autoDetectComicRegion.checked,
      hoverReveal: elements.hoverReveal.checked,
      allowPaidFallback: elements.allowPaidFallback.checked,
      scanDelay: Number(elements.delay.value),
      minConfidence: Number(elements.confidence.value),
      fontScale: Number(elements.fontScale.value)
    });
    showProblem(elements.settingsProblem, "");
  } catch (error) {
    showProblem(elements.settingsProblem, errorText(error, "저장하지 못했어요"));
  }
}

// Server --------------------------------------------------------------------

function showServerStatus(text: string, isError = false): void {
  elements.serverStatus.textContent = text;
  elements.serverStatus.classList.toggle("error", isError);
}

function renderPaidUsage(usage: PaidUsageSnapshot | undefined): void {
  const element = elements.paidUsage;
  element.classList.toggle("paid", Boolean(usage?.available && usage.usedCharacters));
  if (!usage) element.textContent = "서버가 켜지면 보여요";
  else if (!usage.available) element.textContent = "유료 키 없음";
  else {
    const limit = usage.limited ? formatCharacterCount(usage.monthlyLimit) : "한도 없음";
    element.textContent = `${formatCharacterCount(usage.usedCharacters)} / ${limit}`;
  }
}

async function checkServer(): Promise<void> {
  showServerStatus("확인하는 중");
  try {
    const { runtime } = await askWorker({ type: "GET_RUNTIME_STATUS", serverUrl: settings.serverUrl });
    renderPaidUsage(runtime.health?.paidUsage);
    if (runtime.compatible) showServerStatus(`연결됨, ${runtime.serverVersion}`);
    else showServerStatus("서버를 다시 시작해 주세요", true);
  } catch (error) {
    renderPaidUsage(undefined);
    showServerStatus(errorText(error, "로컬 서버를 켜 주세요"), true);
  }
}

async function saveServerUrl(): Promise<void> {
  try {
    settings = await saveSettings({ serverUrl: elements.serverUrl.value });
    elements.serverUrl.value = settings.serverUrl;
  } catch (error) {
    showServerStatus(errorText(error, "주소를 확인해 주세요"), true);
    return;
  }
  await checkServer();
}

// Glossary ------------------------------------------------------------------

function renderGlossary(): void {
  const entries = [...glossary].sort((a, b) => b.priority - a.priority || b.source.length - a.source.length);
  elements.list.replaceChildren(...entries.map((entry) => {
    const item = document.createElement("li");
    item.className = "term";
    item.classList.toggle("is-off", !entry.enabled);
    item.classList.toggle("is-edited", entry.id === editedId);

    const words = document.createElement("button");
    words.type = "button";
    words.className = "words";
    words.title = "고치기";
    for (const word of [entry.source, entry.target]) {
      const text = document.createElement("span");
      text.textContent = word;
      words.append(text);
    }
    words.addEventListener("click", () => editEntry(entry));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button faint";
    remove.textContent = "지우기";
    remove.setAttribute("aria-label", `${entry.source} 지우기`);
    remove.addEventListener("click", () => void removeEntry(entry.id));

    item.append(words, remove);
    return item;
  }));
}

function showConditions(open: boolean): void {
  elements.conditions.hidden = !open;
  elements.toggleConditions.setAttribute("aria-expanded", String(open));
}

function fillForm(entry: Partial<GlossaryRule>): void {
  editedId = entry.id ?? "";
  elements.source.value = entry.source ?? "";
  elements.target.value = entry.target ?? "";
  elements.sourceLanguage.value = entry.sourceLanguage ?? settings.sourceLanguage;
  elements.targetLanguage.value = entry.targetLanguage ?? settings.targetLanguage;
  elements.priority.value = String(entry.priority ?? DEFAULT_PRIORITY);
  elements.caseSensitive.checked = entry.caseSensitive ?? true;
  elements.wholeWord.checked = entry.wholeWord ?? true;
  elements.enabled.checked = entry.enabled ?? true;
  elements.saveEntry.textContent = editedId ? "저장" : "추가";
  elements.resetForm.hidden = !editedId;
  showProblem(elements.glossaryProblem, "");
  renderGlossary();
}

function editEntry(entry: GlossaryRule): void {
  fillForm(entry);
  showConditions(true);
  elements.source.focus();
}

async function saveEntry(event: Event): Promise<void> {
  event.preventDefault();
  const { errors, normalized } = validateEntry({
    id: editedId || crypto.randomUUID(),
    source: elements.source.value,
    target: elements.target.value,
    sourceLanguage: elements.sourceLanguage.value,
    targetLanguage: elements.targetLanguage.value,
    priority: Number(elements.priority.value),
    caseSensitive: elements.caseSensitive.checked,
    wholeWord: elements.wholeWord.checked,
    enabled: elements.enabled.checked
  });
  if (errors.length) {
    showProblem(elements.glossaryProblem, errors[0]!);
    return;
  }
  const index = glossary.findIndex((entry) => entry.id === normalized.id);
  if (index >= 0) glossary.splice(index, 1, normalized);
  else glossary.push(normalized);
  await saveGlossary(glossary);
  fillForm({});
  elements.source.focus();
}

async function removeEntry(id: string): Promise<void> {
  glossary = glossary.filter((entry) => entry.id !== id);
  await saveGlossary(glossary);
  if (editedId === id) fillForm({});
  else renderGlossary();
}

async function initialize(): Promise<void> {
  setOptions(elements.sourceLanguage);
  setOptions(elements.targetLanguage);
  [settings, glossary] = await Promise.all([getSettings(), getGlossary()]);
  glossary = glossary.map(normalizeEntry);
  renderSettings();
  fillForm({});

  for (const slider of [elements.delay, elements.confidence, elements.fontScale]) {
    slider.addEventListener("input", renderSliders);
  }
  for (const input of [
    elements.requireCompleteBubble,
    elements.autoDetectComicRegion,
    elements.hoverReveal,
    elements.allowPaidFallback,
    elements.delay,
    elements.confidence,
    elements.fontScale
  ]) {
    input.addEventListener("change", () => void persistSettings());
  }
  elements.serverUrl.addEventListener("change", () => void saveServerUrl());
  elements.healthCheck.addEventListener("click", () => void checkServer());
  elements.form.addEventListener("submit", (event) => {
    saveEntry(event).catch((error) => showProblem(elements.glossaryProblem, errorText(error, "저장하지 못했어요")));
  });
  elements.toggleConditions.addEventListener("click", () => showConditions(elements.conditions.hidden === true));
  elements.resetForm.addEventListener("click", () => fillForm({}));
  await checkServer();
}

initialize().catch((error) => showProblem(elements.settingsProblem, errorText(error, "설정을 불러오지 못했어요")));
