import { writeTextToClipboard } from "../shared/clipboard.ts";
import { episodeScope } from "../shared/episode.ts";
import { type ServerHealth, askWorker } from "../shared/messages.ts";
import {
  DEFAULT_SETTINGS,
  LANGUAGE_OPTIONS,
  TRANSLATION_PROVIDER_OPTIONS,
  formatCharacterCount,
  getSettings,
  languageLabel,
  normalizeTranslationProvider,
  saveSettings,
  translationProviderLabel
} from "../shared/settings.ts";
import type { Settings, TranslationLogEntry } from "../shared/types.ts";

type ReadinessKind = "" | "ready" | "warn" | "error";

interface Readiness {
  kind: ReadinessKind;
  message: string;
  chipText?: string;
  ready: boolean;
}

function find<Found extends HTMLElement = HTMLElement>(name: string): Found {
  return document.querySelector<Found>(`[data-${name}]`)!;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

const elements = {
  source: find<HTMLSelectElement>("source-language"),
  target: find<HTMLSelectElement>("target-language"),
  provider: find<HTMLSelectElement>("translation-provider"),
  autoScan: find<HTMLInputElement>("auto-scan"),
  toggle: find<HTMLButtonElement>("toggle"),
  rescan: find<HTMLButtonElement>("rescan"),
  selectRegion: find<HTMLButtonElement>("select-region"),
  copyOriginal: find<HTMLButtonElement>("copy-original"),
  translationLog: find("translation-log"),
  logEmpty: find("log-empty"),
  logCount: find("log-count"),
  refreshLog: find<HTMLButtonElement>("refresh-log"),
  copyLog: find<HTMLButtonElement>("copy-log"),
  clearLog: find<HTMLButtonElement>("clear-log"),
  serverStatus: find("server-status"),
  readiness: find("readiness"),
  readinessText: find("readiness-text"),
  options: find<HTMLButtonElement>("options")
};

let tab: chrome.tabs.Tab | undefined;
let settings: Settings = { ...DEFAULT_SETTINGS };
let enabled = false;
let busy = false;
let translationLog: TranslationLogEntry[] = [];

function formatLogTimestamp(timestamp: number): string {
  if (!(timestamp > 0)) return "기록 시각 없음";
  return new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(new Date(timestamp));
}

function logMetaText(entry: TranslationLogEntry): string {
  const source = languageLabel(entry.sourceLanguage) || "원문 언어";
  const target = languageLabel(entry.targetLanguage) || "번역 언어";
  const provider = translationProviderLabel(entry.provider) || "번역 제공자";
  return `${formatLogTimestamp(entry.timestamp)} · ${source} → ${target} · ${provider}`;
}

function renderTranslationLog() {
  const entries = translationLog;
  const hasEntries = entries.length > 0;
  elements.logCount.textContent = `${entries.length}개`;
  elements.logEmpty.hidden = hasEntries;
  elements.translationLog.replaceChildren();

  for (const entry of [...entries].reverse()) {
    const item = document.createElement("li");
    item.className = "translation-log-entry";

    const meta = document.createElement("span");
    meta.className = "translation-log-meta";
    meta.textContent = logMetaText(entry);

    const original = document.createElement("p");
    original.className = "translation-log-original";
    original.textContent = `원문: ${entry.original}`;

    const translation = document.createElement("p");
    translation.className = "translation-log-translation";
    translation.textContent = `번역: ${entry.translation}`;

    item.append(meta, original, translation);
    elements.translationLog.append(item);
  }

  const disabled = busy || !hasEntries;
  elements.copyLog.disabled = disabled;
  elements.clearLog.disabled = disabled;
  elements.refreshLog.disabled = busy || !tab?.id || !episodeScope(tab?.url);
}

function setOptions(select: HTMLSelectElement) {
  select.replaceChildren(...LANGUAGE_OPTIONS.map((language) => {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = language.label;
    return option;
  }));
}

function setProviderOptions(select: HTMLSelectElement) {
  select.replaceChildren(...TRANSLATION_PROVIDER_OPTIONS.map((provider) => {
    const option = document.createElement("option");
    option.value = provider.code;
    option.textContent = provider.label;
    return option;
  }));
}

function setReadiness(kind: ReadinessKind, message: string, chipText?: string) {
  elements.readiness.className = `readiness${kind ? ` ${kind}` : ""}`;
  elements.readinessText.textContent = message;
  elements.serverStatus.className = `connection-chip${kind === "ready" ? " ready" : kind === "error" ? " error" : kind === "warn" ? " warn" : ""}`;
  elements.serverStatus.textContent = chipText || (kind === "ready" ? "로컬 연결됨" : kind === "error" ? "연결 안 됨" : kind === "warn" ? "확인 필요" : "확인 중");
}

function render() {
  elements.source.value = settings.sourceLanguage;
  elements.target.value = settings.targetLanguage;
  elements.provider.value = settings.translationProvider;
  elements.autoScan.checked = settings.autoScan;
  elements.toggle.textContent = enabled ? "화면 번역 끄기" : "화면 번역 시작";
  elements.toggle.classList.toggle("stop", enabled);
  elements.toggle.disabled = busy;
  elements.rescan.disabled = !enabled;
  elements.selectRegion.disabled = !enabled || busy;
  // Keep copying available after a completed scan, even if the overlay is off.
  elements.copyOriginal.disabled = busy;
  renderTranslationLog();
}

async function saveLanguageSettings() {
  settings = await saveSettings({
    sourceLanguage: elements.source.value,
    targetLanguage: elements.target.value,
    translationProvider: normalizeTranslationProvider(elements.provider.value),
    autoScan: elements.autoScan.checked
  });
  render();
  const ready = await refreshHealth();
  if (!tab?.id) return;
  if (enabled && !ready) {
    await askWorker({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: false });
    enabled = false;
    render();
    return;
  }
  await askWorker({ type: "SETTINGS_CHANGED", tabId: tab.id });
}

// One sentence appended to the readiness line so the reader always knows,
// before starting, whether an exhausted free quota will stop translating or
// quietly start costing money.
function paidFallbackNote(health: ServerHealth | undefined): string {
  const usage = health?.paidUsage;
  if (!settings.allowPaidFallback) {
    return health?.paidFallbackAvailable
      ? " 무료 한도가 끝나면 번역이 멈춥니다. 설정에서 유료 API 전환을 켤 수 있습니다."
      : "";
  }
  if (!usage?.available) {
    return " 유료 전환은 켜져 있지만 local-server/.env에 유료 키가 없어 무료 한도가 끝나면 번역이 멈춥니다.";
  }
  if (usage.limited && Number(usage.remainingCharacters) <= 0) {
    return ` 유료 API 월 상한 ${formatCharacterCount(usage.monthlyLimit)}를 모두 사용해 이번 달에는 전환하지 않습니다.`;
  }
  return usage.limited
    ? ` 무료 한도가 끝나면 유료 API로 이어서 번역합니다 (이번 달 남은 한도 ${formatCharacterCount(usage.remainingCharacters)}).`
    : " 무료 한도가 끝나면 유료 API로 이어서 번역합니다 (월 상한 없음).";
}

function providerReadinessMessage(health: ServerHealth | undefined): Readiness {
  const requested = settings.translationProvider;
  const providers = health?.translationProviders || {};
  const isReady = (name: string) => Boolean(providers[name]?.configured && providers[name]?.available);
  const fallback = requested === "deepl" ? "azure" : "deepl";

  // A reader who configured only paid keys and turned the switch on is
  // genuinely ready, even though no free engine can answer.
  const paidOnlyReady = settings.allowPaidFallback && Boolean(health?.paidUsage?.available);
  const noFreeKeyMessage: Readiness = {
    kind: paidOnlyReady ? "ready" : "error",
    message: paidOnlyReady
      ? "무료 API 키가 없어 처음부터 유료 API로 번역합니다. 사용량이 바로 발생합니다."
      : "DeepL 또는 Azure Translator API 키를 local-server/.env에 설정해 주세요. 로컬 Argos 번역은 사용하지 않습니다.",
    chipText: paidOnlyReady ? "유료 API 사용" : "API 설정 필요",
    ready: paidOnlyReady
  };

  if (requested === "auto") {
    const firstReady = ["deepl", "azure"].find(isReady);
    if (!firstReady) return noFreeKeyMessage;
    return {
      kind: "ready",
      message: `자동 엔진은 DeepL → Azure 순으로 시도합니다. 현재 우선 사용할 API: ${translationProviderLabel(firstReady)}.`,
      ready: true
    };
  }

  if (isReady(requested)) {
    return {
      kind: "ready",
      message: `${translationProviderLabel(requested)}로 ${languageLabel(settings.sourceLanguage)} → ${languageLabel(settings.targetLanguage)} 번역합니다. 오류·한도 초과 시 ${translationProviderLabel(fallback)}만 대체 사용합니다.`,
      ready: true
    };
  }

  if (isReady(fallback)) {
    return {
      kind: "ready",
      message: `${translationProviderLabel(requested)}를 사용할 수 없어 ${translationProviderLabel(fallback)}로 번역합니다. 로컬 Argos로는 전환하지 않습니다.`,
      ready: true
    };
  }

  return noFreeKeyMessage;
}

async function refreshHealth(): Promise<boolean> {
  try {
    const { runtime } = await askWorker({ type: "GET_RUNTIME_STATUS", serverUrl: settings.serverUrl });
    const health = runtime.health;
    const readiness = providerReadinessMessage(health);
    const versionNote = runtime.compatible
      ? ""
      : ` 확장 ${runtime.extensionVersion || "?"} · 서버 ${runtime.serverVersion || "?"}입니다. 로컬 서버를 다시 시작해 버전을 맞춰 주세요.`;
    const kind = runtime.compatible || !readiness.ready ? readiness.kind : "warn";
    const chipText = runtime.compatible ? readiness.chipText : "버전 불일치";
    setReadiness(kind, `${readiness.message}${paidFallbackNote(health)}${versionNote}`, chipText);
    return readiness.ready;
  } catch {
    setReadiness("error", "로컬 모델 서버가 꺼져 있어요. README의 1단계에서 서버를 실행한 뒤 다시 열어 주세요.");
    return false;
  }
}

async function warmupOcr(): Promise<boolean> {
  setReadiness("", `${languageLabel(settings.sourceLanguage)} OCR 모델을 준비하고 있어요. 처음 한 번만 내려받을 수 있습니다.`, "OCR 준비 중");
  try {
    const { warmup } = await askWorker({ type: "WARMUP_OCR", settings });
    const actualProvider = warmup.translationProvider;
    const fallbackReason = warmup.providerFallbackReason;
    const usesPaidApi = warmup.usesPaidApi === true;
    const providerNote = actualProvider
      ? `${translationProviderLabel(actualProvider)} 엔진으로 준비했습니다${usesPaidApi ? " (유료 API 사용 중)" : fallbackReason ? " (대체 엔진 사용)" : ""}.`
      : `${translationProviderLabel(settings.translationProvider)} 엔진으로 번역합니다.`;
    setReadiness("ready", `OCR 모델까지 준비됐어요. ${providerNote} 이제 ${languageLabel(settings.sourceLanguage)} → ${languageLabel(settings.targetLanguage)} 화면 번역을 시작합니다.`, usesPaidApi ? "유료 API 사용" : "OCR 준비됨");
    return true;
  } catch (error) {
    setReadiness("error", errorText(error) || "OCR 모델을 준비하지 못했습니다.");
    return false;
  }
}

async function toggle() {
  if (busy) return;
  busy = true;
  render();
  try {
    if (!tab?.id || !/^https?:/.test(tab.url || "")) {
      setReadiness("error", "웹페이지(http/https)를 연 탭에서만 사용할 수 있어요.");
      return;
    }
    if (!enabled && !(await refreshHealth())) return;
    if (!enabled && !(await warmupOcr())) return;
    const wasEnabled = enabled;
    enabled = (await askWorker({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: !enabled })).enabled;
    render();
    // The page immediately enters capture-region selection when translation is
    // enabled. Close the popup so its first drag reaches that selection layer.
    if (!wasEnabled && enabled) window.close();
  } finally {
    busy = false;
    render();
  }
}

async function copyOriginalText() {
  if (!tab?.id) throw new Error("현재 탭을 찾지 못했습니다.");
  const response = await askWorker({ type: "GET_ORIGINAL_TEXT", tabId: tab.id });
  const originalText = response.text.trim();
  if (!originalText) throw new Error("복사할 OCR 원문이 없습니다. 먼저 화면 번역을 실행해 주세요.");
  await writeTextToClipboard(originalText);
  const count = response.count;
  setReadiness("ready", count ? `현재 화면의 OCR 원문 ${count}개를 클립보드에 복사했습니다.` : "현재 화면의 OCR 원문을 클립보드에 복사했습니다.", "원문 복사됨");
}

async function refreshTranslationLog() {
  const cacheScope = episodeScope(tab?.url);
  if (!tab?.id || !cacheScope) {
    translationLog = [];
    renderTranslationLog();
    return;
  }
  translationLog = (await askWorker({ type: "GET_TRANSLATION_LOG", tabId: tab.id, cacheScope })).entries;
  renderTranslationLog();
}

function translationLogClipboardText() {
  return translationLog.map((entry) => [
    `[${logMetaText(entry)}]`,
    `원문: ${entry.original}`,
    `번역: ${entry.translation}`
  ].join("\n")).join("\n\n");
}

async function copyTranslationLog() {
  const text = translationLogClipboardText();
  if (!text) throw new Error("복사할 번역 로그가 없습니다.");
  await writeTextToClipboard(text);
  setReadiness("ready", `이번 회차 번역 로그 ${translationLog.length}개를 클립보드에 복사했습니다.`, "로그 복사됨");
}

async function clearTranslationLog() {
  const cacheScope = episodeScope(tab?.url);
  if (!tab?.id || !cacheScope) throw new Error("현재 회차 정보를 확인하지 못했습니다.");
  await askWorker({ type: "CLEAR_TRANSLATION_LOG", tabId: tab.id, cacheScope });
  translationLog = [];
  renderTranslationLog();
  setReadiness("ready", "이번 회차 번역 로그를 비웠습니다.", "로그 초기화됨");
}

async function runLogAction(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  render();
  try {
    await action();
  } finally {
    busy = false;
    render();
  }
}

async function selectCaptureRegion() {
  if (!tab?.id || !enabled) {
    throw new Error("먼저 화면 번역을 시작해 주세요.");
  }
  await askWorker({ type: "START_REGION_SELECTION", tabId: tab.id });
  // The popup otherwise blocks the first drag on some Chrome builds.
  window.close();
}

async function initialize() {
  setOptions(elements.source);
  setOptions(elements.target);
  setProviderOptions(elements.provider);
  [settings, [tab]] = await Promise.all([getSettings(), chrome.tabs.query({ active: true, currentWindow: true })]);
  if (tab?.id) {
    enabled = (await askWorker({ type: "GET_TAB_STATE", tabId: tab.id })).enabled;
  }
  render();
  await refreshHealth();
  await refreshTranslationLog().catch((error) => {
    translationLog = [];
    renderTranslationLog();
    console.warn("번역 로그를 불러오지 못했습니다.", error);
  });

  elements.source.addEventListener("change", saveLanguageSettings);
  elements.target.addEventListener("change", saveLanguageSettings);
  elements.provider.addEventListener("change", saveLanguageSettings);
  elements.autoScan.addEventListener("change", saveLanguageSettings);
  elements.toggle.addEventListener("click", () => toggle().catch((error) => setReadiness("error", errorText(error))));
  elements.rescan.addEventListener("click", () => askWorker({ type: "REQUEST_RESCAN", tabId: tab?.id, reason: "manual" }));
  elements.selectRegion.addEventListener("click", () => selectCaptureRegion().catch((error) => setReadiness("error", errorText(error) || "번역 영역을 지정하지 못했습니다.")));
  elements.copyOriginal.addEventListener("click", () => copyOriginalText().catch((error) => setReadiness("error", errorText(error) || "원문을 복사하지 못했습니다.")));
  elements.refreshLog.addEventListener("click", () => runLogAction(refreshTranslationLog).catch((error) => setReadiness("error", errorText(error) || "번역 로그를 불러오지 못했습니다.")));
  elements.copyLog.addEventListener("click", () => runLogAction(copyTranslationLog).catch((error) => setReadiness("error", errorText(error) || "번역 로그를 복사하지 못했습니다.")));
  elements.clearLog.addEventListener("click", () => runLogAction(clearTranslationLog).catch((error) => setReadiness("error", errorText(error) || "번역 로그를 비우지 못했습니다.")));
  elements.options.addEventListener("click", () => chrome.runtime.openOptionsPage());
}

initialize().catch((error) => setReadiness("error", errorText(error) || "확장 프로그램을 초기화하지 못했습니다."));
