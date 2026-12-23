import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeMemoryEntry } from "../src/background/region-memory.ts";
import { letteringOf } from "../src/content/capture-geometry.ts";
import { RegionStore } from "../src/content/region-store.ts";
import { candidate, rect, regions } from "./helpers.mjs";

const IMAGE = "data:image/webp;base64,AAAA";
const LETTERING = {
  image: IMAGE,
  box: { x: -0.05, y: -0.1, width: 1.1, height: 1.2 },
  room: { x: 0, y: 0, width: 1, height: 1 },
  color: "#101010",
  fontSize: 0.3
};

test("lettering is measured against the region it belongs to", () => {
  const lettering = letteringOf({
    x: 100, y: 200, width: 200, height: 80, text: "HI", translation: "안녕", confidence: 1,
    lettering: { image: IMAGE, x: 90, y: 192, width: 220, height: 96, color: "#101010", fontSize: 24, room: { x: 100, y: 180, width: 200, height: 120 } }
  });
  assert.deepEqual(lettering, {
    image: IMAGE,
    box: { x: -0.05, y: -0.1, width: 1.1, height: 1.2 },
    room: { x: 0, y: -0.25, width: 1, height: 1.5 },
    color: "#101010",
    fontSize: 0.3
  });
});

test("a region without lettering stays usable", () => {
  assert.equal(letteringOf({ x: 0, y: 0, width: 10, height: 10, text: "A", translation: "가", confidence: 1 }), null);
});

test("re-reading a bubble replaces its lettering together with its rectangle", () => {
  const first = regions.mergeRegions([], [candidate({ documentRect: rect(0, 0, 100, 40), lettering: LETTERING })]);
  const second = regions.mergeRegions(first.entries, [candidate({ documentRect: rect(2, 0, 98, 40), lettering: { ...LETTERING, fontSize: 0.4 } })]);
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].lettering.fontSize, 0.4);
});

test("the session remembers the newest images within its budget and all of the text", () => {
  const store = new RegionStore();
  store.entries = [1, 2, 3].map((lastSeenAt) => ({
    id: `e${lastSeenAt}`, lastSeenAt, translation: "안녕", documentRect: rect(0, 0, 1, 1), lettering: { ...LETTERING, image: "x".repeat(100) }
  }));
  const saved = store.snapshot(250);
  assert.deepEqual(saved.map(({ lettering }) => Boolean(lettering)), [false, true, true]);
  assert.deepEqual(saved.map(({ translation }) => translation), ["안녕", "안녕", "안녕"]);
  assert.ok(store.entries.every(({ lettering }) => lettering));
});

test("only a well-formed lettering image survives being stored", () => {
  const entry = { id: "a", documentRect: rect(0, 0, 10, 10), text: "A", translation: "가" };
  assert.deepEqual(sanitizeMemoryEntry({ ...entry, lettering: LETTERING }).lettering, LETTERING);
  for (const broken of [
    { ...LETTERING, image: "https://example.test/a.webp" },
    { ...LETTERING, color: "red;background:url(x)" },
    { ...LETTERING, box: { x: 0 } },
    { ...LETTERING, fontSize: 0 }
  ]) {
    assert.equal(sanitizeMemoryEntry({ ...entry, lettering: broken }).lettering, null);
  }
});
