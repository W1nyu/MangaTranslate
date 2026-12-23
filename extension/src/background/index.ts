import { episodeScope } from "../shared/episode.ts";
import type { WorkerMessage, WorkerMessageOf, WorkerMessages, WorkerReply } from "../shared/messages.ts";
import { forgetFrame, forgetTabCaptures, translateVisibleFrame } from "./frame.ts";
import { clearRegionMemory, getRegionMemory, saveRegionMemory } from "./region-memory.ts";
import { paidUsage, runtimeStatus, warmupOcr } from "./server.ts";
import { injectContentScripts, isTabEnabled, sendToTab, setTabEnabled } from "./tabs.ts";
import { appendTranslationLog, clearTranslationLog, getTranslationLog } from "./translation-log.ts";

type Sender = chrome.runtime.MessageSender;

type Handlers = {
  [Type in keyof WorkerMessages]: (message: WorkerMessageOf<Type>, sender: Sender) => Promise<WorkerReply<Type>>;
};

function targetTab(message: { tabId?: number }, sender: Sender): number {
  const tabId = message.tabId ?? sender.tab?.id;
  if (tabId === undefined || !Number.isInteger(tabId)) throw new Error("대상 탭을 찾지 못했습니다.");
  return tabId;
}

/** The tab and chapter a log request is about. */
function targetEpisode(message: { tabId?: number; cacheScope: string }, sender: Sender): [number, string] {
  const tabId = message.tabId ?? sender.tab?.id;
  const scope = episodeScope(message.cacheScope);
  if (tabId === undefined || !Number.isInteger(tabId) || !scope) {
    throw new Error("현재 회차 정보를 확인하지 못했습니다.");
  }
  return [tabId, scope];
}

/**
 * The tab and chapter a content script is writing for, or null when a late
 * message came from the chapter before: it must not touch the new one's records.
 */
function senderEpisode(message: { cacheScope: string }, sender: Sender, missing: string): [number, string] | null {
  const tabId = sender.tab?.id;
  const senderScope = episodeScope(sender.tab?.url);
  const messageScope = episodeScope(message.cacheScope);
  if (tabId === undefined || !senderScope || !messageScope) throw new Error(missing);
  return senderScope === messageScope ? [tabId, senderScope] : null;
}

/** Turn the layer on or off, injecting it the first time a page needs it. */
async function switchTab(tabId: number, enabled: boolean): Promise<void> {
  await setTabEnabled(tabId, enabled);
  const delivered = await sendToTab(tabId, { type: "TRANSLATOR_STATE", enabled });
  if (!enabled || delivered) return;
  try {
    await injectContentScripts(tabId);
  } catch {
    await setTabEnabled(tabId, false);
    throw new Error("이 페이지에는 번역 레이어를 삽입할 수 없습니다. 일반 웹페이지에서 다시 시도하세요.");
  }
}

const handlers: Handlers = {
  async GET_TAB_STATE(message, sender) {
    const tabId = sender.tab?.id || message.tabId;
    return { enabled: tabId ? await isTabEnabled(tabId) : false };
  },

  async SET_TAB_ENABLED(message, sender) {
    await switchTab(targetTab(message, sender), message.enabled);
    return { enabled: message.enabled };
  },

  async REQUEST_RESCAN(message, sender) {
    await sendToTab(targetTab(message, sender), { type: "REQUEST_RESCAN", reason: message.reason || "manual" });
    return {};
  },

  async START_REGION_SELECTION(message, sender) {
    if (!(await sendToTab(targetTab(message, sender), { type: "START_REGION_SELECTION" }))) {
      throw new Error("번역 화면에 연결하지 못했습니다. 웹툰 탭을 새로고침한 뒤 다시 시도해 주세요.");
    }
    return {};
  },

  async GET_ORIGINAL_TEXT(message, sender) {
    try {
      const original = await chrome.tabs.sendMessage(targetTab(message, sender), { type: "GET_ORIGINAL_TEXT" });
      if (original?.ok) return original;
    } catch {
      // No layer on that page yet; the message below says what to do.
    }
    throw new Error("복사할 OCR 원문이 없습니다. 먼저 화면 번역을 실행해 주세요.");
  },

  async GET_TRANSLATION_LOG(message, sender) {
    const entries = await getTranslationLog(...targetEpisode(message, sender));
    return { entries, count: entries.length };
  },

  async CLEAR_TRANSLATION_LOG(message, sender) {
    await clearTranslationLog(...targetEpisode(message, sender));
    return {};
  },

  async APPEND_TRANSLATION_LOG(message, sender) {
    const episode = senderEpisode(message, sender, "번역 로그의 회차 정보를 확인하지 못했습니다.");
    return episode ? appendTranslationLog(...episode, message) : { appended: 0 };
  },

  async GET_REGION_MEMORY(message, sender) {
    const tabId = sender.tab?.id;
    const scope = episodeScope(message.cacheScope);
    return { entries: tabId !== undefined && scope ? await getRegionMemory(tabId, scope) : [] };
  },

  async SAVE_REGION_MEMORY(message, sender) {
    const episode = senderEpisode(message, sender, "번역 기억의 회차 정보를 확인하지 못했습니다.");
    if (episode) await saveRegionMemory(...episode, message.entries);
    return {};
  },

  async SETTINGS_CHANGED(message) {
    if (message.tabId !== undefined) await sendToTab(message.tabId, { type: "SETTINGS_CHANGED" });
    return {};
  },

  TRANSLATE_VISIBLE_FRAME: translateVisibleFrame,

  async GET_RUNTIME_STATUS(message) {
    const runtime = await runtimeStatus(message.serverUrl);
    if (runtime.error) throw new Error(runtime.error);
    return { runtime };
  },

  async GET_PAID_USAGE(message) {
    return { usage: await paidUsage(message.serverUrl) };
  },

  async WARMUP_OCR(message) {
    return { warmup: await warmupOcr(message.settings) };
  }
};

chrome.runtime.onMessage.addListener((message: WorkerMessage, sender, sendResponse) => {
  // Each handler takes exactly the message its key names; the lookup cannot
  // express that pairing to the compiler.
  const handler = handlers[message.type] as ((message: WorkerMessage, sender: Sender) => Promise<object>) | undefined;
  if (!handler) {
    sendResponse({ ok: false, error: "알 수 없는 요청입니다." });
    return true;
  }
  handler(message, sender).then(
    (reply) => sendResponse({ ok: true, ...reply }),
    (error) => sendResponse({ ok: false, error: error?.message || String(error) })
  );
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-translation") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:/.test(tab.url || "")) return;
  // Keyboard shortcuts fail silently on protected browser pages.
  await switchTab(tab.id, !(await isTabEnabled(tab.id))).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  forgetTabCaptures(tabId);
  if (await isTabEnabled(tabId)) await setTabEnabled(tabId, false);
  await clearTranslationLog(tabId);
  await clearRegionMemory(tabId);
});

// activeTab grants access only for the current document. A page navigation therefore
// deliberately turns the layer off instead of retaining access to future pages.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    if (await isTabEnabled(tabId)) await setTabEnabled(tabId, false);
    forgetTabCaptures(tabId);
  }

  const scope = changeInfo.url ? episodeScope(changeInfo.url) : null;
  if (scope) {
    // Reading these with the new scope is what drops a previous chapter's
    // records; both stores share that guard.
    await getTranslationLog(tabId, scope);
    await getRegionMemory(tabId, scope);
    forgetFrame(tabId);
  }
});
