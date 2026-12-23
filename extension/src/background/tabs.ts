import type { ContentMessage } from "../shared/messages.ts";

const ACTIVE_TABS_KEY = "activeTranslationTabs";

export async function getActiveTabs(): Promise<Record<string, boolean>> {
  const stored = await chrome.storage.session.get<{ [ACTIVE_TABS_KEY]?: Record<string, boolean> }>(ACTIVE_TABS_KEY);
  return stored[ACTIVE_TABS_KEY] || {};
}

export async function isTabEnabled(tabId: number): Promise<boolean> {
  const tabs = await getActiveTabs();
  return Boolean(tabs[String(tabId)]);
}

export async function setTabEnabled(tabId: number, enabled: boolean): Promise<void> {
  const tabs = await getActiveTabs();
  if (enabled) {
    tabs[String(tabId)] = true;
  } else {
    delete tabs[String(tabId)];
  }
  await chrome.storage.session.set({ [ACTIVE_TABS_KEY]: tabs });
}

export async function sendToTab(tabId: number, message: ContentMessage): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return true;
  } catch {
    return false;
  }
}

export async function injectContentScripts(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["dist/content.js"]
  });
}
