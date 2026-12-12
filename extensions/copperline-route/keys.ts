export interface KeySelectionResult {
  keyLabel: string;
  keyIndex: number;
  totalKeys: number;
  waitedMs: number;
  rotated: boolean;
}

interface KeySlot {
  key: string;
  label: string;
  timestamps: number[];
  cooldownUntil: number;
}

const WINDOW_MS = 60_000;

export function parseGeminiKeyPool(env: NodeJS.ProcessEnv = process.env): string[] {
  const rawList = (env.GEMINI_API_KEYS ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const single = (env.GEMINI_API_KEY ?? "").trim();
  const seen = new Set<string>();
  const result: string[] = [];
  for (const k of [...rawList, ...(single ? [single] : [])]) {
    if (!seen.has(k)) {
      seen.add(k);
      result.push(k);
    }
  }
  return result;
}

export function parseRetryDelayMs(errorMessage: string): number | null {
  if (!errorMessage) return null;
  const pleaseRetry = errorMessage.match(/Please retry in\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (pleaseRetry) {
    return Math.ceil(Number(pleaseRetry[1]) * 1000);
  }
  const retryDelay = errorMessage.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
  if (retryDelay) {
    return Math.ceil(Number(retryDelay[1]) * 1000);
  }
  return null;
}

export function getSafeRpmLimit(modelId: string): number {
  if (modelId.includes("gemini-4-hydrogen")) return 4;
  return 14;
}

export class GeminiKeyPool {
  private slots: KeySlot[];
  private activeIndex = 0;

  constructor(keys: string[] = parseGeminiKeyPool()) {
    this.slots = keys.map((key, idx) => ({
      key,
      label: `google#${idx + 1}`,
      timestamps: [],
      cooldownUntil: 0,
    }));
  }

  get size(): number {
    return this.slots.length;
  }

  get currentIndex(): number {
    return this.activeIndex;
  }

  private prune(slot: KeySlot, now: number): void {
    slot.timestamps = slot.timestamps.filter((t) => now - t < WINDOW_MS);
  }

  private findReadyIndex(rpmLimit: number, now: number): number {
    if (this.slots.length === 0) return -1;
    // Prefer current key if ready (preserves per-project prompt cache affinity), then round-robin.
    for (let offset = 0; offset < this.slots.length; offset += 1) {
      const idx = (this.activeIndex + offset) % this.slots.length;
      const slot = this.slots[idx];
      this.prune(slot, now);
      if (slot.cooldownUntil <= now && slot.timestamps.length < rpmLimit) {
        return idx;
      }
    }
    return -1;
  }

  private earliestWaitMs(rpmLimit: number, now: number): number {
    let best = WINDOW_MS;
    for (const slot of this.slots) {
      this.prune(slot, now);
      const cooldownWait = Math.max(0, slot.cooldownUntil - now);
      const rpmWait =
        slot.timestamps.length >= rpmLimit
          ? Math.max(0, WINDOW_MS - (now - slot.timestamps[0]) + 500)
          : 0;
      best = Math.min(best, Math.max(cooldownWait, rpmWait));
    }
    return Math.min(Math.max(best, 500), 65_000);
  }

  async acquire(modelId: string, sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<KeySelectionResult | null> {
    if (this.slots.length === 0) return null;
    const rpmLimit = getSafeRpmLimit(modelId);
    let waitedMs = 0;
    let now = Date.now();
    let readyIdx = this.findReadyIndex(rpmLimit, now);

    if (readyIdx === -1) {
      const wait = this.earliestWaitMs(rpmLimit, now);
      await sleepFn(wait);
      waitedMs = wait;
      now = Date.now();
      readyIdx = this.findReadyIndex(rpmLimit, now);
      if (readyIdx === -1) {
        readyIdx = (this.activeIndex + 1) % this.slots.length;
      }
    }

    const rotated = readyIdx !== this.activeIndex;
    this.activeIndex = readyIdx;
    const slot = this.slots[readyIdx];
    slot.timestamps.push(now);
    process.env.GEMINI_API_KEY = slot.key;

    return {
      keyLabel: slot.label,
      keyIndex: readyIdx,
      totalKeys: this.slots.length,
      waitedMs,
      rotated,
    };
  }

  recordError(errorMessage: string, now: number = Date.now()): void {
    if (this.slots.length === 0) return;
    const slot = this.slots[this.activeIndex];
    const is429 = /429|RESOURCE_EXHAUSTED|Too Many Requests/i.test(errorMessage);
    const is503 = /503|UNAVAILABLE|overloaded/i.test(errorMessage);
    if (!is429 && !is503) return;

    const parsed = parseRetryDelayMs(errorMessage);
    const cooldown = is429 ? Math.max((parsed ?? 0) + 1500, 15_000) : Math.max((parsed ?? 0) + 1000, 5_000);
    slot.cooldownUntil = Math.max(slot.cooldownUntil, now + cooldown);
    if (this.slots.length > 1) {
      this.activeIndex = (this.activeIndex + 1) % this.slots.length;
      process.env.GEMINI_API_KEY = this.slots[this.activeIndex].key;
    }
  }
}
