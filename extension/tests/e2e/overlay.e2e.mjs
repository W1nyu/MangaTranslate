// `npm run e2e`: the parts of the overlay that only exist in a browser.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { launch, sleep, waitFor } from "./browser.mjs";

// Bubbles on a tall page, in document coordinates.
const BUBBLES = [
  { top: 200, text: "WHO'S THERE?", translation: "거기 누구야?" },
  { top: 1500, text: "RUN!", translation: "도망쳐!" }
];
// The smallest possible WebP: one transparent pixel.
const CLEAR_PIXEL = "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const PANEL = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="3000"><rect width="800" height="3000" fill="#8ab"/>${
  BUBBLES.map(({ top, text }) => `<rect x="250" y="${top}" width="300" height="120" rx="60" fill="#fff"/><text x="400" y="${top + 68}" text-anchor="middle" font-size="24">${text}</text>`).join("")
}</svg>`;

let browser;
let page;
let origin;
let server;
let scrollTop = 0;
const requests = [];

function fakeServer(request, response) {
  if (request.method === "GET") {
    const isImage = request.url === "/panel.svg";
    response.setHeader("content-type", isImage ? "image/svg+xml" : "text/html");
    response.end(isImage ? PANEL : `<body style="margin:0"><img src="/panel.svg" style="display:block;margin:auto"></body>`);
    return;
  }
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const message = JSON.parse(body);
    requests.push(message);
    // Every scan here reads the whole viewport at 1x, so image pixels are CSS
    // pixels. The panel is centred.
    const { width, height } = jpegSize(message.image);
    const regions = BUBBLES
      .map(({ top, ...rest }) => ({ x: width / 2 - 140, y: top - scrollTop + 40, width: 280, height: 40, confidence: 0.99, ...rest }))
      .filter((region) => region.y > 0 && region.y < height)
      .map((region) => ({
        ...region,
        lettering: {
          image: CLEAR_PIXEL,
          x: region.x - 10, y: region.y - 5, width: 300, height: 50,
          color: "#5a2140",
          fontSize: 24,
          room: { x: region.x - 5, y: region.y - 20, width: 290, height: 80 }
        }
      }));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      imageWidth: width,
      imageHeight: height,
      regions,
      incompleteRegions: [],
      translationProvider: "deepl",
      requestedTranslationProvider: "auto",
      providerFallbackReason: null,
      usesPaidApi: message.allowPaidFallback,
      paidUsage: null,
      processingTimings: null
    }));
  });
}

/** Width and height from a JPEG's frame header. */
function jpegSize(dataUrl) {
  const bytes = Buffer.from(dataUrl.split(",")[1], "base64");
  for (let offset = 2; offset < bytes.length; offset += 2 + bytes.readUInt16BE(offset + 2)) {
    const marker = bytes[offset + 1];
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
  }
  throw new Error("Not a JPEG");
}

const patchTexts = () => page.overlay("[...shadow.querySelectorAll('.translation-copy')].map((copy) => copy.textContent)");
const scrollTo = async (top) => {
  scrollTop = top;
  await page.evaluate(`window.scrollTo(0, ${top})`);
};

before(async () => {
  server = createServer(fakeServer);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launch({ settings: { serverUrl: origin, scanDelay: 200, autoDetectComicRegion: false } });
  page = await browser.open(`${origin}/episode-1`);
  await browser.startTranslating(page, origin);
});

after(async () => {
  await browser?.close();
  server?.close();
});

test("a bubble is translated in place", async () => {
  await waitFor(async () => (await patchTexts())?.length, "the first translation");
  assert.deepEqual(await patchTexts(), ["거기 누구야?"]);
  const box = await page.overlay("shadow.querySelector('.translation-region').getBoundingClientRect().toJSON()");
  const center = await page.evaluate("document.documentElement.clientWidth / 2");
  assert.ok(Math.abs(box.x + box.width / 2 - center) < 3, `patch centred at ${box.x + box.width / 2}, not ${center}`);
  assert.ok(Math.abs(box.y - 240) < 3, `patch at ${box.y}`);
  assert.equal(requests.length, 1);
  assert.match(requests[0].image, /^data:image\/jpeg;base64,/);
  assert.equal(requests[0].cacheScope, `${origin}/episode-1`);
});

test("the translation takes the original's colour and size, with the letters erased under it", async () => {
  const look = await page.overlay(`(() => {
    const copy = shadow.querySelector(".translation-copy");
    const eraser = shadow.querySelector(".translation-eraser");
    const { color, fontSize } = getComputedStyle(copy);
    const { y, width, height } = eraser.getBoundingClientRect();
    return { color, fontSize, loaded: eraser.naturalWidth, y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  })()`);
  assert.deepEqual(look, { color: "rgb(90, 33, 64)", fontSize: "24px", loaded: 1, y: 235, width: 300, height: 50 });
});

test("scrolling away drops the patch and scrolling back restores it without the server", async () => {
  await scrollTo(1400);
  await waitFor(async () => (await patchTexts()).includes("도망쳐!"), "the second bubble");
  assert.deepEqual(await patchTexts(), ["도망쳐!"]);
  const before = requests.length;
  await scrollTo(0);
  await waitFor(async () => (await patchTexts()).includes("거기 누구야?"), "the remembered bubble");
  await sleep(500);
  assert.equal(requests.length, before);
});

test("the original can be shown and hidden again", async () => {
  await page.overlay("shadow.querySelector('[data-action=original]').click()");
  await waitFor(() => page.overlay("shadow.querySelector('.regions.show-original') !== null"), "the original");
  await page.overlay("shadow.querySelector('[data-action=original]').click()");
  await waitFor(() => page.overlay("shadow.querySelector('.regions.show-original') === null"), "the translation");
});

test("the settings page renders without errors", async () => {
  assert.equal(await browser.control.evaluate("document.querySelector('[data-server-url]').value.startsWith('http://127.0.0.1')"), true);
});

test("a setting is saved as soon as it is changed", async () => {
  await browser.control.evaluate("document.querySelector('[data-hover-reveal]').click()");
  await waitFor(
    () => browser.control.evaluate("chrome.storage.sync.get('settings').then(({ settings }) => settings.hoverReveal === false)"),
    "the saved setting"
  );
});

test("a server that is off is said on screen, and trying again recovers", async () => {
  const useServer = (url) => browser.control.evaluate(`chrome.storage.sync.get("settings")
    .then(({ settings }) => chrome.storage.sync.set({ settings: { ...settings, serverUrl: ${JSON.stringify(url)} } }))`);
  const status = () => page.overlay("[shadow.querySelector('[data-toolbar]').dataset.status, shadow.querySelector('[data-status-text]').textContent]");
  const readAgain = () => page.overlay("shadow.querySelector('[data-action=refresh]').click()");
  // A port nothing listens on.
  await useServer("http://127.0.0.1:9");
  await sleep(400);
  await readAgain();
  await waitFor(async () => (await status())[0] === "error", "the error");
  assert.equal((await status())[1], "로컬 서버를 켜 주세요");
  await useServer(origin);
  await sleep(400);
  await readAgain();
  await waitFor(async () => (await status())[0] === "ready", "the translation");
  assert.deepEqual(await patchTexts(), ["거기 누구야?"]);
});
