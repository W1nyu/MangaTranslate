import { writeTextToClipboard } from "../shared/clipboard.ts";
import { confirmOn, errorText, find, setOptions } from "../shared/dom.ts";
import { episodeScope } from "../shared/episode.ts";
import { type RuntimeStatus, type ServerHealth, askWorker } from "../shared/messages.ts";
import {
  DEFAULT_SETTINGS,
  TRANSLATION_PROVIDER_OPTIONS,
  formatCharacterCount,
  getSettings,
  isPaidTranslationProvider,
  normalizeTranslationProvider,
  saveSettings
} from "../shared/settings.ts";
import type { Settings, TranslationLogEntry } from "../shared/types.ts";

const elements = {
  source: find<HTMLSelectElement>("source-language"),
  target: find<HTMLSelectElement>("target-language"),
  provider: find<HTMLSelectElement>("translation-provider"),
  autoScan: find<HTMLInputElement>("auto-scan"),
  paid: find("paid"),
  paidRemaining: find("paid-remaining"),
  problem: find("problem"),
  toggle: find<HTMLButtonElement>("toggle"),
  pageActions: find("page-actions"),
  rescan: find<HTMLButtonElement>("rescan"),
  selectRegion: find<HTMLButtonElement>("select-region"),
  copyOriginal: find<HTMLButtonElement>("copy-original"),
  log: find("log"),
  logCount: find("log-count"),
  logList: find("translation-log"),
  copyLog: find<HTMLButtonElement>("copy-log"),
  clearLog: find<HTMLButtonElement>("clear-log"),
  options: find<HTMLButtonElement>("options")
};

let tab: chrome.tabs.Tab | undefined;
let settings: Settings = { ...DEFAULT_SETTINGS };
let enabled = false;
/** What the main button is busy with, if anything. */
let pending = "";
let problem = "";
/** The server cannot translate now, so the main button checks again instead. */
let blocked = false;
let health: ServerHealth | undefined;
let log: TranslationLogEntry[] = [];

function freeEngineReady(): boolean {
  return ["deepl", "azure"].some((code) => {
    const provider = health?.translationProviders?.[code];
    return Boolean(provider?.configured && provider.available);
  });
}

function paidInUse(): boolean {
  const usage = health?.paidUsage;
  if (!settings.allowPaidFallback || !usage?.available) return false;
  // Without a free key every translation is billed from the first one on.
  return !freeEngineReady() || isPaidTranslationProvider(log.at(-1)?.provider);
}

function render(): void {
  elements.source.value = settings.sourceLanguage;
  elements.target.value = settings.targetLanguage;
  elements.provider.value = settings.translationProvider;
  elements.autoScan.checked = settings.autoScan;

  const usage = health?.paidUsage;
  elements.paid.hidden = !paidInUse();
  elements.paidRemaining.textContent = usage?.limited
    ? `${formatCharacterCount(usage.remainingCharacters)} 남음`
    : "한도 없음";

  elements.problem.hidden = !problem;
  elements.problem.textContent = problem;
  elements.toggle.textContent = pending || (enabled ? "번역 끄기" : blocked ? "다시 확인" : "번역 시작");
  elements.toggle.classList.toggle("quiet", enabled);
  elements.toggle.disabled = Boolean(pending);
  elements.pageActions.hidden = !enabled;

  elements.log.hidden = !log.length;
  elements.logCount.textContent = String(log.length);
  elements.logList.replaceChildren(...log.toReversed().map(({ original, translation }) => {
    const item = document.createElement("li");
    const translated = document.createElement("p");
    translated.textContent = translation;
    const source = document.createElement("small");
    source.textContent = original;
    item.append(translated, source);
    return item;
  }));
}

/** Why the server cannot be used as it is, and whether that stops translation. */
function serverProblem(runtime: RuntimeStatus): { text: string; blocks: boolean } | null {
  const usage = runtime.health?.paidUsage;
  if (!freeEngineReady() && !(settings.allowPaidFallback && usage?.available)) {
    return { text: "서버에 DeepL이나 Azure 키를 넣어 주세요", blocks: true };
  }
  if (!runtime.compatible) return { text: "로컬 서버를 다시 시작해 주세요", blocks: false };
  if (settings.allowPaidFallback && usage?.available && usage.limited && Number(usage.remainingCharacters) <= 0) {
    return { text: "이번 달 유료 한도를 다 썼어요", blocks: false };
  }
  return null;
}

/** Ask the server how it is. Returns whether it can translate. */
async function checkServer(): Promise<boolean> {
  try {
    const { runtime } = await askWorker({ type: "GET_RUNTIME_STATUS", serverUrl: settings.serverUrl });
    health = runtime.health;
    const found = serverProblem(runtime);
    problem = found?.text ?? "";
    blocked = found?.blocks ?? false;
  } catch (error) {
    health = undefined;
    problem = errorText(error, "로컬 서버를 켜 주세요");
    blocked = true;
  }
  render();
  return !blocked;
}

async function saveChoices(): Promise<void> {
  settings = await saveSettings({
    sourceLanguage: elements.source.value,
    targetLanguage: elements.target.value,
    translationProvider: normalizeTranslationProvider(elements.provider.value),
    autoScan: elements.autoScan.checked
  });
  const ready = await checkServer();
  if (!tab?.id) return;
  if (enabled && !ready) {
    ({ enabled } = await askWorker({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: false }));
    render();
    return;
  }
  await askWorker({ type: "SETTINGS_CHANGED", tabId: tab.id });
}

async function toggle(): Promise<void> {
  if (!tab?.id || !/^https?:/.test(tab.url || "")) {
    problem = "웹툰을 연 탭에서 눌러 주세요";
    return;
  }
  if (enabled) {
    ({ enabled } = await askWorker({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: false }));
    return;
  }
  const wasBlocked = blocked;
  // "다시 확인" only checks; starting is the reader's next press.
  if (!(await checkServer()) || wasBlocked) return;
  await askWorker({ type: "WARMUP_OCR", settings });
  ({ enabled } = await askWorker({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: true }));
  // The page now waits for the reader to drag out an area, and an open popup
  // would swallow the first drag.
  if (enabled) window.close();
}

async function runToggle(): Promise<void> {
  if (pending) return;
  pending = enabled ? "끄는 중" : blocked ? "확인하는 중" : "준비하는 중";
  render();
  try {
    await toggle();
  } finally {
    pending = "";
    render();
  }
}

async function selectRegion(): Promise<void> {
  await askWorker({ type: "START_REGION_SELECTION", tabId: tab?.id });
  window.close();
}

async function copyOriginal(): Promise<void> {
  const { text } = await askWorker({ type: "GET_ORIGINAL_TEXT", tabId: tab?.id });
  if (text.trim()) await writeTextToClipboard(text.trim());
  confirmOn(elements.copyOriginal, text.trim() ? "복사됨" : "원문 없음");
}

async function copyLog(): Promise<void> {
  await writeTextToClipboard(log.map(({ original, translation }) => `${original}\n${translation}`).join("\n\n"));
  confirmOn(elements.copyLog, "복사됨");
}

async function clearLog(): Promise<void> {
  const cacheScope = episodeScope(tab?.url);
  if (!cacheScope) return;
  await askWorker({ type: "CLEAR_TRANSLATION_LOG", tabId: tab?.id, cacheScope });
  log = [];
  render();
}

/** Run an action the reader asked for and show why it failed, if it did. */
function guarded(action: () => Promise<unknown>): () => void {
  return () => {
    action().catch((error) => {
      problem = errorText(error, "다시 시도해 주세요");
      render();
    });
  };
}

async function initialize(): Promise<void> {
  setOptions(elements.source);
  setOptions(elements.target);
  setOptions(elements.provider, TRANSLATION_PROVIDER_OPTIONS);
  for (const input of [elements.source, elements.target, elements.provider, elements.autoScan]) {
    input.addEventListener("change", guarded(saveChoices));
  }
  elements.toggle.addEventListener("click", guarded(runToggle));
  elements.rescan.addEventListener("click", guarded(() => askWorker({ type: "REQUEST_RESCAN", tabId: tab?.id, reason: "manual" })));
  elements.selectRegion.addEventListener("click", guarded(selectRegion));
  elements.copyOriginal.addEventListener("click", guarded(copyOriginal));
  elements.copyLog.addEventListener("click", guarded(copyLog));
  elements.clearLog.addEventListener("click", guarded(clearLog));
  elements.options.addEventListener("click", () => chrome.runtime.openOptionsPage());

  [settings, [tab]] = await Promise.all([getSettings(), chrome.tabs.query({ active: true, currentWindow: true })]);
  render();
  if (tab?.id) {
    ({ enabled } = await askWorker({ type: "GET_TAB_STATE", tabId: tab.id }));
    const cacheScope = episodeScope(tab.url);
    if (cacheScope) log = (await askWorker({ type: "GET_TRANSLATION_LOG", tabId: tab.id, cacheScope })).entries;
  }
  render();
  await checkServer();
}

guarded(initialize)();
