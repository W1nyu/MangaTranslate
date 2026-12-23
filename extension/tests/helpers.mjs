import * as coverage from "../src/shared/coverage.ts";
import * as geometry from "../src/shared/geometry.ts";
import * as merge from "../src/shared/region-merge.ts";
import * as text from "../src/shared/region-text.ts";

export const regions = { ...geometry, ...text, ...merge, ...coverage };

let sequence = 0;

/** Deterministic entry ids so merge results can be asserted directly. */
export function makeIdFactory(prefix = "id") {
  sequence = 0;
  return () => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };
}

export function rect(left, top, width, height) {
  return { left, top, width, height };
}

/** An OCR result already converted into the store's candidate shape. */
export function candidate(overrides = {}) {
  return {
    anchor: null,
    documentRect: rect(0, 0, 100, 40),
    text: "hello",
    translation: "안녕",
    confidence: 0.9,
    sourceLanguage: "en",
    targetLanguage: "ko",
    provider: "deepl",
    ...overrides
  };
}
