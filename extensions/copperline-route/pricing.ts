import type {
  CostBreakdown,
  ModelPricingSpec,
  ModelRef,
  PolicyConfig,
  PriceComparison,
  SessionSignals,
  UsageSnapshot,
} from "./types.ts";

export function getModelKey(ref: Pick<ModelRef, "provider" | "id">): string {
  return `${ref.provider}/${ref.id}`;
}

export function estimateContextTokens(
  messages: readonly { role?: string; content?: unknown }[],
  lastKnownPromptTokens = 0,
): number {
  if (!Array.isArray(messages) || messages.length === 0) {
    return Math.max(0, lastKnownPromptTokens);
  }
  let charCount = 0;
  for (const msg of messages) {
    try {
      charCount += typeof msg.content === "string" ? msg.content.length : JSON.stringify(msg.content ?? "").length;
    } catch {
      charCount += 256;
    }
  }
  const heuristicTokens = Math.max(128, Math.ceil(charCount / 3.8) + 900);
  if (lastKnownPromptTokens > 0) {
    // Anchor on the latest real API token count while allowing growth for new turns.
    return Math.max(lastKnownPromptTokens, heuristicTokens);
  }
  return heuristicTokens;
}

export function isCacheWarm(
  modelKey: string,
  prefixTokens: number,
  policy: PolicyConfig,
  signals: SessionSignals,
  nowMs = Date.now(),
): boolean {
  const spec = policy.models[modelKey];
  if (!spec || spec.cacheTtlSeconds <= 0) return false;
  if (prefixTokens < spec.cacheMinTokens) return false;
  if (signals.warmModelKey !== modelKey || signals.warmSinceMs === null) return false;
  const ageSeconds = (nowMs - signals.warmSinceMs) / 1000;
  return ageSeconds >= 0 && ageSeconds <= policy.hysteresis.cacheWarmTtlMarginSeconds;
}

export function estimateTurnCostUsd(
  spec: ModelPricingSpec | undefined,
  prefixTokens: number,
  outputTokens: number,
  warmCache: boolean,
): number {
  if (!spec) return 0;
  const inRate = warmCache ? spec.cacheReadPer1M : spec.inputPer1M;
  const writeCost = warmCache || spec.cacheWritePer1M <= 0 ? 0 : (prefixTokens / 1_000_000) * spec.cacheWritePer1M;
  const inputCost = (prefixTokens / 1_000_000) * inRate;
  const outputCost = (outputTokens / 1_000_000) * spec.outputPer1M;
  return inputCost + writeCost + outputCost;
}

export function compareStayVsSwitch(params: {
  previousModel: ModelRef | null;
  candidateModel: ModelRef;
  prefixTokens: number;
  signals: SessionSignals;
  policy: PolicyConfig;
  nowMs?: number;
}): PriceComparison {
  const { previousModel, candidateModel, prefixTokens, signals, policy, nowMs = Date.now() } = params;
  const candKey = getModelKey(candidateModel);
  const candSpec = policy.models[candKey];
  const outTokens = policy.budgets.expectedOutputTokensPerTurn;
  const horizon = Math.max(1, policy.budgets.remainingHorizonTurnsForStay);

  if (!previousModel) {
    const firstTurnUsd = estimateTurnCostUsd(candSpec, prefixTokens, outTokens, false);
    return {
      prefixTokensEst: prefixTokens,
      warmCacheActive: false,
      stayModelKey: null,
      candidateModelKey: candKey,
      stayCostUsd: firstTurnUsd,
      switchCostUsd: firstTurnUsd,
      netSavingsUsd: 0,
      breaksEven: true,
      rationale: "Initial request on session; no prior warm cache to preserve.",
    };
  }

  const prevKey = getModelKey(previousModel);
  const prevSpec = policy.models[prevKey];
  const warm = isCacheWarm(prevKey, prefixTokens, policy, signals, nowMs);

  // Staying uses cached reads if warm on all remaining horizon turns.
  const stayPerTurn = estimateTurnCostUsd(prevSpec, prefixTokens, outTokens, warm);
  const stayCostUsd = roundUsd(stayPerTurn * horizon);

  if (prevKey === candKey) {
    return {
      prefixTokensEst: prefixTokens,
      warmCacheActive: warm,
      stayModelKey: prevKey,
      candidateModelKey: candKey,
      stayCostUsd,
      switchCostUsd: stayCostUsd,
      netSavingsUsd: 0,
      breaksEven: true,
      rationale: warm ? "Staying on same model preserves warm prefix cache." : "Staying on same model.",
    };
  }

  // Switching pays a cold uncached rebuild on turn 1, then warm reads on subsequent horizon turns (if cacheable).
  const switchColdTurn = estimateTurnCostUsd(candSpec, prefixTokens, outTokens, false);
  const candSupportsWarm = Boolean(candSpec && candSpec.cacheTtlSeconds > 0 && prefixTokens >= candSpec.cacheMinTokens);
  const switchSubsequentTurn = estimateTurnCostUsd(candSpec, prefixTokens, outTokens, candSupportsWarm);
  const switchCostUsd = roundUsd(switchColdTurn + Math.max(0, horizon - 1) * switchSubsequentTurn);

  const netSavingsUsd = roundUsd(stayCostUsd - switchCostUsd);
  const mult = policy.hysteresis.switchDownBreakEvenMultiplier;
  const minSavings = policy.hysteresis.minNetSavingsUsdToBreakWarmCache;
  const breaksEven = !warm || (switchCostUsd * mult < stayCostUsd && netSavingsUsd >= minSavings);

  return {
    prefixTokensEst: prefixTokens,
    warmCacheActive: warm,
    stayModelKey: prevKey,
    candidateModelKey: candKey,
    stayCostUsd,
    switchCostUsd,
    netSavingsUsd,
    breaksEven,
    rationale: warm
      ? breaksEven
        ? `Switching saves ~$${netSavingsUsd.toFixed(5)} over ${horizon} turns even after cold cache rebuild.`
        : `Warm cache active (~${prefixTokens} tok); staying ($${stayCostUsd.toFixed(5)}) beats switching ($${switchCostUsd.toFixed(5)}).`
      : `Prior cache cold; stay=$${stayCostUsd.toFixed(5)} vs switch=$${switchCostUsd.toFixed(5)}.`,
  };
}

export function computeActualCostSplit(spec: ModelPricingSpec | undefined, usage: Partial<UsageSnapshot>): CostBreakdown {
  if (!spec) {
    return { cachedInputUsd: 0, uncachedInputUsd: 0, cacheWriteUsd: 0, outputUsd: 0, totalUsd: 0 };
  }
  const inputTokens = Math.max(0, usage.input ?? 0);
  const cacheReadTokens = Math.max(0, usage.cacheRead ?? 0);
  const cacheWriteTokens = Math.max(0, usage.cacheWrite ?? 0);
  const outputTokens = Math.max(0, usage.output ?? 0);

  const cachedInputUsd = (cacheReadTokens / 1_000_000) * spec.cacheReadPer1M;
  const uncachedInputUsd = (inputTokens / 1_000_000) * spec.inputPer1M;
  const cacheWriteUsd = (cacheWriteTokens / 1_000_000) * spec.cacheWritePer1M;
  const outputUsd = (outputTokens / 1_000_000) * spec.outputPer1M;
  return {
    cachedInputUsd,
    uncachedInputUsd,
    cacheWriteUsd,
    outputUsd,
    totalUsd: cachedInputUsd + uncachedInputUsd + cacheWriteUsd + outputUsd,
  };
}

/**
 * Clamp oversized max_tokens on OpenRouter requests (e.g. deepseek-v4.1-flash defaults to 943718)
 * without mutating message history or systemInstruction bytes so prompt caches remain intact.
 */
export function clampOpenRouterRequestPayload(
  payload: unknown,
  provider: string,
  maxTokensCap: number,
): { clamped: boolean; payload: unknown; previousMaxTokens?: number } {
  if (provider !== "openrouter" || !payload || typeof payload !== "object") {
    return { clamped: false, payload };
  }
  const record = payload as Record<string, unknown>;
  const currentMax =
    typeof record.max_tokens === "number"
      ? record.max_tokens
      : typeof record.max_completion_tokens === "number"
        ? record.max_completion_tokens
        : undefined;

  if (currentMax !== undefined && currentMax <= maxTokensCap) {
    return { clamped: false, payload };
  }

  const nextPayload: Record<string, unknown> = { ...record };
  if ("max_completion_tokens" in nextPayload && typeof nextPayload.max_completion_tokens === "number") {
    nextPayload.max_completion_tokens = maxTokensCap;
  } else {
    nextPayload.max_tokens = maxTokensCap;
  }
  return { clamped: true, payload: nextPayload, previousMaxTokens: currentMax };
}

/**
 * When Pi switches from another provider/model into Google Gemini 3/4 mid-conversation,
 * transformMessages() strips thoughtSignature from prior functionCall parts. Gemini requires
 * either a valid signature or Google's official skip sentinel on replayed foreign functionCalls.
 */
export function repairGoogleCrossModelToolSignatures(
  payload: unknown,
  provider: string,
  api: string | undefined,
): { repaired: boolean; payload: unknown; repairedCount: number } {
  if ((provider !== "google" && api !== "google-generative-ai") || !payload || typeof payload !== "object") {
    return { repaired: false, payload, repairedCount: 0 };
  }
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.contents)) {
    return { repaired: false, payload, repairedCount: 0 };
  }

  let repairedCount = 0;
  const nextContents = record.contents.map((entry) => {
    if (!entry || typeof entry !== "object" || !Array.isArray((entry as Record<string, unknown>).parts)) {
      return entry;
    }
    const contentRec = entry as Record<string, unknown>;
    let entryChanged = false;
    const nextParts = (contentRec.parts as unknown[]).map((part) => {
      if (!part || typeof part !== "object") return part;
      const p = part as Record<string, unknown>;
      if (p.functionCall && !p.thoughtSignature) {
        entryChanged = true;
        repairedCount += 1;
        return { ...p, thoughtSignature: "skip_thought_signature_validator" };
      }
      return part;
    });
    return entryChanged ? { ...contentRec, parts: nextParts } : entry;
  });

  if (repairedCount === 0) {
    return { repaired: false, payload, repairedCount: 0 };
  }
  return { repaired: true, payload: { ...record, contents: nextContents }, repairedCount };
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
