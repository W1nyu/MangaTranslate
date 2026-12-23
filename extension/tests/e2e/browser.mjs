// Drive the built extension in a real Chrome over the DevTools pipe.
//
// The extension under test is a temporary copy whose manifest may also read any
// page: a script cannot click the toolbar button that grants `activeTab`.
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = fileURLToPath(new URL("../../", import.meta.url));
const CHROME_PATHS = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

function connect(child) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  const pending = new Map();
  let sequence = 0;
  let buffer = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    buffer += chunk;
    const messages = buffer.split("\0");
    buffer = messages.pop();
    for (const text of messages) {
      const message = JSON.parse(text);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    sequence += 1;
    pending.set(sequence, { resolve, reject });
    input.write(`${JSON.stringify({ id: sequence, method, params, sessionId })}\0`);
  });
}

class Page {
  constructor(send, sessionId) {
    this.send = (method, params) => send(method, params, sessionId);
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  /** Evaluate against the overlay's shadow root, available as `shadow`. */
  overlay(expression) {
    return this.evaluate(`(() => {
      const shadow = document.querySelector("webtoon-translation-overlay")?.shadowRoot;
      return shadow ? (${expression}) : null;
    })()`);
  }

  async screenshot(path) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    await writeFile(path, Buffer.from(data, "base64"));
  }
}

export async function launch({ width = 1000, height = 900, scale = 1, settings = {} } = {}) {
  const chrome = CHROME_PATHS.find((path) => path && existsSync(path));
  if (!chrome) throw new Error("Chrome was not found. Set CHROME_PATH.");
  const workspace = await mkdtemp(join(tmpdir(), "webtoon-e2e-"));
  const unpacked = join(workspace, "extension");
  await cp(extensionRoot, unpacked, { recursive: true, filter: (path) => !/[\\/](src|tests)$/.test(path) });
  const manifestPath = join(unpacked, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.host_permissions = ["<all_urls>"];
  await writeFile(manifestPath, JSON.stringify(manifest));

  const child = spawn(chrome, [
    "--headless=new",
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    `--user-data-dir=${join(workspace, "profile")}`,
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${scale}`,
    "--hide-scrollbars",
    "--no-first-run",
    "about:blank"
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const send = connect(child);

  const open = async (url) => {
    const { targetId } = await send("Target.createTarget", { url });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(send, sessionId);
    page.activate = () => send("Target.activateTarget", { targetId });
    await waitFor(() => page.evaluate("document.readyState === 'complete' && location.href !== 'about:blank'"), url);
    return page;
  };

  const { id } = await send("Extensions.loadUnpacked", { path: unpacked });
  const control = await open(`chrome-extension://${id}/options.html`);
  await control.evaluate(`chrome.storage.sync.set({ settings: ${JSON.stringify(settings)} })`);

  return {
    extensionId: id,
    control,
    open,
    /** Turn the layer on for a page and choose the whole screen, as the reader would. */
    async startTranslating(page, urlPrefix) {
      await page.activate();
      const reply = await control.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find(({ url }) => url?.startsWith(${JSON.stringify(urlPrefix)}));
        return chrome.runtime.sendMessage({ type: "SET_TAB_ENABLED", tabId: tab.id, enabled: true });
      })()`);
      if (!reply.ok) throw new Error(reply.error);
      await waitFor(() => page.overlay("!shadow.querySelector('[data-region-selection]').hidden"), "the area selection");
      await page.overlay("shadow.querySelector('[data-action=selection-clear]').click()");
    },
    async close() {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await send("Browser.close").catch(() => {});
      await Promise.race([exited, sleep(5_000)]);
      if (child.exitCode === null) child.kill();
      await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    }
  };
}
