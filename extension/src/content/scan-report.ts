import type { ProcessingTimings, TranslateImageResponse } from "../shared/api.generated.ts";
import type { MergeResult } from "../shared/region-merge.ts";
import { translationProviderLabel } from "../shared/settings.ts";

function formatMilliseconds(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  if (value < 1_000) return `${Math.round(value)}ms`;
  return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}초`;
}

export interface ScanOutcome {
  response: TranslateImageResponse;
  merged: MergeResult;
  /** Whether only the newly revealed strip was read. */
  strip: boolean;
  clippedCount: number;
  totalMs: number;
  roundTripMs: number;
}

// The server only measures its own work, so a slow scan can never be diagnosed
// from it alone. Showing the browser-side numbers next to it makes the actual
// bottleneck — capture, localhost round trip, OCR, or the translation API —
// visible from the toolbar tooltip.
function timingDetail(timings: ProcessingTimings | null, outcome: ScanOutcome): string {
  const entries: Array<[string, string | null]> = [
    ["전체", formatMilliseconds(outcome.totalMs)],
    ["캡처·왕복", formatMilliseconds(outcome.roundTripMs)],
    ["서버", formatMilliseconds(timings?.totalMs)],
    ["OCR", formatMilliseconds(timings?.ocrMs)],
    ["번역", formatMilliseconds(timings?.translationMs)]
  ];
  return entries.filter(([, value]) => value).map(([label, value]) => `${label} ${value}`).join(", ");
}

/** What the toolbar's tooltip says about a finished scan. */
export function describeScan(outcome: ScanOutcome): string {
  const { response, merged, clippedCount } = outcome;
  const bubbleless = response.processingTimings?.bubblelessRegionCount;
  const skipped = [
    clippedCount ? `잘린 말풍선 ${clippedCount}개는 다음에` : "",
    bubbleless ? `말풍선 밖 글자 ${bubbleless}개 제외` : "",
    merged.collapsed ? `중복 번역 ${merged.collapsed}개 정리` : "",
    merged.dropped ? `사라진 번역 ${merged.dropped}개 정리` : ""
  ].filter(Boolean).join(", ");
  return [
    translationProviderLabel(response.translationProvider),
    response.providerFallbackReason,
    outcome.strip ? "새로 나온 부분만 읽음" : "화면 전체를 읽음",
    skipped,
    timingDetail(response.processingTimings, outcome)
  ].filter(Boolean).join("\n");
}
