import { TranslatorController } from "./controller.ts";

const LOADED_FLAG = "__webtoonTranslationLayerLoaded";
const page = globalThis as typeof globalThis & { [LOADED_FLAG]?: boolean };

// Turning the layer on again injects this file again; the first copy keeps running.
if (!page[LOADED_FLAG]) {
  page[LOADED_FLAG] = true;
  new TranslatorController()
    .initialize()
    .catch((error) => console.warn("말풍선 번역 레이어 초기화 실패", error));
}
