import type { CaptureRegion, Lettering, RegionEntry } from "../shared/types.ts";
import { createSessionWriteQueue } from "./session-queue.ts";
import { finiteRect } from "../shared/geometry.ts";
import { cleanLogCode, cleanLogText } from "./text.ts";

const REGION_MEMORY_KEY = "regionMemory";

type RegionMemories = Record<string, { scope: string; entries: RegionEntry[] }>;

export const MAX_REGION_MEMORY_ENTRIES = 600;

export const serializeRegionMemoryOperation = createSessionWriteQueue();

// ---------------------------------------------------------------------------
// Region memory: the translations already recognised for the episode being
// read. It exists so scrolling back re-shows a bubble instantly instead of
// paying for another OCR round trip, and so a reload inside the same tab
// session does not start from an empty screen.  It is deliberately session
// storage: nothing about a comic the user read is written to disk.
// ---------------------------------------------------------------------------
export async function getRegionMemories(): Promise<RegionMemories> {
  const stored = await chrome.storage.session.get<{ [REGION_MEMORY_KEY]?: RegionMemories }>(REGION_MEMORY_KEY);
  return stored[REGION_MEMORY_KEY] || {};
}

const MAX_LETTERING_IMAGE_CHARACTERS = 400_000;

function finiteBox(box: Partial<CaptureRegion> | null | undefined): CaptureRegion | null {
  if (!box) return null;
  const { x, y, width, height } = box;
  return [x, y, width, height].every(Number.isFinite) ? { x, y, width, height } as CaptureRegion : null;
}

function sanitizeLettering(value: Partial<Lettering> | null | undefined): Lettering | null {
  const box = finiteBox(value?.box);
  const room = finiteBox(value?.room);
  const image = String(value?.image ?? "");
  const color = String(value?.color ?? "");
  const fontSize = Number(value?.fontSize);
  if (!box || !room || !(fontSize > 0) || !/^#[0-9a-f]{6}$/i.test(color)) return null;
  if (image.length > MAX_LETTERING_IMAGE_CHARACTERS || !/^data:image\/webp;base64,[\w+/=]+$/.test(image)) return null;
  return { image, box, room, color, fontSize };
}

export function sanitizeMemoryEntry(candidate: Partial<RegionEntry> | null | undefined): RegionEntry | null {
  const documentRect = finiteRect(candidate?.documentRect);
  if (!candidate?.id || !documentRect) return null;

  return {
    id: String(candidate.id).slice(0, 120),
    anchor: candidate.anchor && typeof candidate.anchor === "object" ? candidate.anchor : null,
    documentRect,
    text: cleanLogText(candidate.text),
    normalizedText: cleanLogText(candidate.normalizedText),
    translation: cleanLogText(candidate.translation),
    confidence: Number(candidate.confidence) || 0,
    sourceLanguage: cleanLogCode(candidate.sourceLanguage),
    targetLanguage: cleanLogCode(candidate.targetLanguage),
    provider: cleanLogCode(candidate.provider) as RegionEntry["provider"],
    lettering: sanitizeLettering(candidate.lettering),
    createdAt: Number(candidate.createdAt) || 0,
    lastSeenAt: Number(candidate.lastSeenAt) || 0
  };
}

export async function getRegionMemory(tabId: number, scope: string): Promise<RegionEntry[]> {
  return serializeRegionMemoryOperation(async () => {
    const memories = await getRegionMemories();
    const key = String(tabId);
    const current = memories[key];
    if (!current || current.scope === scope) {
      return Array.isArray(current?.entries) ? current.entries : [];
    }

    // A same-tab SPA navigation can change chapter without reloading. The
    // previous chapter's bubbles must never be drawn over the new one.
    delete memories[key];
    await chrome.storage.session.set({ [REGION_MEMORY_KEY]: memories });
    return [];
  });
}

export async function saveRegionMemory(tabId: number, scope: string, entries: RegionEntry[]): Promise<{ count: number }> {
  return serializeRegionMemoryOperation(async () => {
    const memories = await getRegionMemories();
    const key = String(tabId);
    const sanitized = (Array.isArray(entries) ? entries : [])
      .map(sanitizeMemoryEntry)
      .filter((entry) => entry !== null)
      .slice(-MAX_REGION_MEMORY_ENTRIES);

    if (!sanitized.length) {
      if (!memories[key]) return { count: 0 };
      delete memories[key];
    } else {
      memories[key] = { scope, entries: sanitized };
    }
    await chrome.storage.session.set({ [REGION_MEMORY_KEY]: memories });
    return { count: sanitized.length };
  });
}

export async function clearRegionMemory(tabId: number): Promise<boolean> {
  return serializeRegionMemoryOperation(async () => {
    const memories = await getRegionMemories();
    const key = String(tabId);
    if (!memories[key]) return false;
    delete memories[key];
    await chrome.storage.session.set({ [REGION_MEMORY_KEY]: memories });
    return true;
  });
}
