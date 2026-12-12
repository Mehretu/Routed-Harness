import fs from "node:fs";
import path from "node:path";
import type {
  EngineAdvice,
  ModelPricingSpec,
  ModelRef,
  PolicyConfig,
  PolicyOutcome,
  RouteReason,
  SessionSignals,
  ThinkingLevel,
  TierNumber,
} from "./types.ts";
import { compareStayVsSwitch, estimateContextTokens, getModelKey, isCacheWarm } from "./pricing.ts";

export const THINKING_RANK: Record<ThinkingLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export const HARDCODED_SAFE_FALLBACK_POLICY: PolicyConfig = {
  version: "1.0.0-fallback",
  plugin: "copperline-route",
  piVersion: "1.8.0",
  harborVersion: "0.28.0",
  defaultMode: "auto",
  engine: "rules",
  pinnedConfigA: {
    provider: "google",
    id: "gemini-4-hydrogen",
    thinkingLevel: "medium",
  },
  advisor: {
    provider: "google",
    id: "gemini-3.1-flash-lite",
    thinkingLevel: "low",
    timeoutMs: 6000,
    fallbackEngine: "rules",
  },
  tiers: {
    "1": {
      name: "economy",
      primary: { provider: "openrouter", id: "nvidia/nemotron-3-ultra-550b-a55b:free", thinkingLevel: "medium" },
      fallback: { provider: "google", id: "gemini-3.1-flash-lite", thinkingLevel: "low" },
    },
    "2": {
      name: "standard",
      primary: { provider: "google", id: "gemini-3.1-flash-lite", thinkingLevel: "medium" },
      fallback: { provider: "openrouter", id: "google/gemini-3.1-flash-lite", thinkingLevel: "medium" },
    },
    "3": {
      name: "frontier",
      primary: { provider: "google", id: "gemini-4-hydrogen", thinkingLevel: "medium" },
      fallback: { provider: "google", id: "gemini-3.1-flash-lite", thinkingLevel: "high" },
    },
  },
  models: {
    "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free": {
      provider: "openrouter",
      id: "nvidia/nemotron-3-ultra-550b-a55b:free",
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0,
      cacheTtlSeconds: 0,
      cacheMinTokens: 0,
      contextWindow: 1000000,
      maxTokens: 65536,
      openRouterMaxTokensCap: 8192,
      allowedThinkingLevels: ["off", "medium", "high"],
      defaultThinkingLevel: "medium",
    },
    "google/gemini-3.1-flash-lite": {
      provider: "google",
      id: "gemini-3.1-flash-lite",
      inputPer1M: 0.25,
      outputPer1M: 1.5,
      cacheReadPer1M: 0.025,
      cacheWritePer1M: 0,
      cacheTtlSeconds: 300,
      cacheMinTokens: 1024,
      contextWindow: 1048576,
      maxTokens: 65536,
      allowedThinkingLevels: ["minimal", "low", "medium", "high"],
      defaultThinkingLevel: "medium",
    },
    "google/gemini-4-hydrogen": {
      provider: "google",
      id: "gemini-4-hydrogen",
      inputPer1M: 1.5,
      outputPer1M: 7.5,
      cacheReadPer1M: 0.075,
      cacheWritePer1M: 0,
      cacheTtlSeconds: 300,
      cacheMinTokens: 1024,
      contextWindow: 1048576,
      maxTokens: 65536,
      allowedThinkingLevels: ["low", "medium", "high", "xhigh"],
      defaultThinkingLevel: "medium",
    },
  },
  budgets: {
    perTaskUsdCeiling: 2.5,
    softWarnUsd: 1.5,
    targetFirstTokenLatencyMs: 4000,
    openRouterMaxTokensCap: 8192,
    subtaskMaxTokensCap: 8192,
    expectedOutputTokensPerTurn: 600,
    remainingHorizonTurnsForStay: 3,
  },
  sensitivePaths: [
    {
      name: "auth-payments-secrets",
      pattern: "(^|[/_.-])(auth|oauth|jwt|token|secret|credential|password|passwd|payment|billing|stripe|checkout|security|crypto|permission|acl|rbac|\\.env)([/_.-]|$)",
      minTier: 3,
      minThinkingLevel: "high",
    },
  ],
  taskClassFloors: {
    security_review: { minTier: 3, minThinkingLevel: "high" },
    code_edit: { minTier: 2, minThinkingLevel: "medium" },
    read_only_explore: { minTier: 1, minThinkingLevel: "medium" },
  },
  stepUpRules: {
    toolErrorStreakThreshold: 2,
    stepUpOnTestFailure: true,
    repeatFileEditThreshold: 3,
    stalledTurnsThreshold: 3,
    retryStepUp: true,
  },
  stepDownRules: {
    minCleanTurnsBeforeStepDown: 2,
    allowStepDownDuringErrorRecovery: false,
  },
  hysteresis: {
    minTurnsBeforeSwitchDown: 2,
    cacheWarmTtlMarginSeconds: 250,
    switchDownBreakEvenMultiplier: 1.15,
    minNetSavingsUsdToBreakWarmCache: 0.0005,
    preserveWarmCacheOnContinuation: true,
  },
  subtask: {
    readOnlyTier: 1,
    analysisTier: 2,
    defaultMaxTurns: 4,
    maxSpecChars: 4000,
  },
};

export interface LoadedPolicy {
  config: PolicyConfig;
  sourcePath: string | null;
  valid: boolean;
  errors: string[];
}

export function validatePolicyConfig(raw: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { valid: false, errors: ["Policy root must be an object"] };
  }
  const obj = raw as Record<string, unknown>;
  if (!obj.tiers || typeof obj.tiers !== "object") errors.push("Missing tiers");
  if (!obj.models || typeof obj.models !== "object") errors.push("Missing models");
  if (!obj.budgets || typeof obj.budgets !== "object") errors.push("Missing budgets");
  if (!obj.pinnedConfigA || typeof obj.pinnedConfigA !== "object") errors.push("Missing pinnedConfigA");
  if (!Array.isArray(obj.sensitivePaths)) errors.push("sensitivePaths must be an array");

  const budgets = (obj.budgets ?? {}) as Record<string, unknown>;
  if (typeof budgets.perTaskUsdCeiling !== "number" || budgets.perTaskUsdCeiling <= 0) {
    errors.push("budgets.perTaskUsdCeiling must be a positive number");
  }
  return { valid: errors.length === 0, errors };
}

export function loadPolicyConfig(explicitPath?: string, cwd?: string): LoadedPolicy {
  const candidates = [
    explicitPath,
    process.env.COPPERLINE_POLICY_PATH,
    cwd ? path.join(cwd, "policy.json") : undefined,
    path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), "../../policy.json"),
    "/tmp/copperline-route/policy.json",
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      const validation = validatePolicyConfig(parsed);
      if (!validation.valid) {
        return {
          config: HARDCODED_SAFE_FALLBACK_POLICY,
          sourcePath: candidate,
          valid: false,
          errors: validation.errors,
        };
      }
      return {
        config: parsed as PolicyConfig,
        sourcePath: candidate,
        valid: true,
        errors: [],
      };
    } catch (err) {
      return {
        config: HARDCODED_SAFE_FALLBACK_POLICY,
        sourcePath: candidate,
        valid: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  }

  return {
    config: HARDCODED_SAFE_FALLBACK_POLICY,
    sourcePath: null,
    valid: false,
    errors: ["policy.json not found; using fail-closed fallback policy"],
  };
}

export function clampThinkingLevel(requested: ThinkingLevel, allowed: ThinkingLevel[]): ThinkingLevel {
  if (!allowed || allowed.length === 0) return requested;
  if (allowed.includes(requested)) return requested;
  const reqRank = THINKING_RANK[requested] ?? 3;
  // Prefer the closest level at or above requested so we never silently downgrade effort below floor.
  const sorted = [...allowed].sort((a, b) => THINKING_RANK[a] - THINKING_RANK[b]);
  const above = sorted.find((lvl) => THINKING_RANK[lvl] >= reqRank);
  return above ?? sorted[sorted.length - 1];
}

export function maxThinkingLevel(a: ThinkingLevel, b: ThinkingLevel): ThinkingLevel {
  return THINKING_RANK[a] >= THINKING_RANK[b] ? a : b;
}

export function classifyTaskClass(
  messages: readonly { role?: string; content?: unknown }[],
  signals: SessionSignals,
  matchedSensitiveRules: readonly string[],
): string {
  if (matchedSensitiveRules.includes("auth-payments-secrets")) {
    return "security_review";
  }
  if (signals.recentTestFailure || signals.lastTestCommand) {
    return "test_debug";
  }
  if (Object.keys(signals.fileEditCounts).length > 0 || signals.maxRepeatEditCount > 0) {
    return "code_edit";
  }
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const text = typeof lastUser?.content === "string" ? lastUser.content : "";
  if (/\b(security|audit|auth|oauth|jwt|payment|secret|vulnerability)\b/i.test(text)) {
    return "security_review";
  }
  if (/\b(fix|edit|patch|refactor|implement|bug|failing test)\b/i.test(text)) {
    return "code_edit";
  }
  return "read_only_explore";
}

export function evaluateSensitiveFloors(
  observedPaths: readonly string[],
  policy: PolicyConfig,
): { minTier: TierNumber; minThinkingLevel: ThinkingLevel; matchedRules: string[] } {
  let minTier: TierNumber = 1;
  let minThinkingLevel: ThinkingLevel = "low";
  const matchedRules: string[] = [];

  for (const rule of policy.sensitivePaths) {
    let re: RegExp;
    try {
      re = new RegExp(rule.pattern, "i");
    } catch {
      continue;
    }
    const hit = observedPaths.some((p) => re.test(p));
    if (hit) {
      matchedRules.push(rule.name);
      if (rule.minTier > minTier) minTier = rule.minTier;
      minThinkingLevel = maxThinkingLevel(minThinkingLevel, rule.minThinkingLevel);
    }
  }

  return { minTier, minThinkingLevel, matchedRules };
}

export function getModelPricingSpec(policy: PolicyConfig, ref: ModelRef): ModelPricingSpec | undefined {
  return policy.models[getModelKey(ref)];
}

export function resolveTierModel(
  policy: PolicyConfig,
  tier: TierNumber,
  isProviderAvailable: (ref: ModelRef) => boolean,
  excludeModelKey?: string | null,
): ModelRef {
  const def = policy.tiers[String(tier)];
  const candidates: ModelRef[] = [];
  if (def) {
    candidates.push(def.primary, def.fallback);
  }
  // Ordered healthy fallbacks if primary and fallback on the target tier are unavailable/excluded.
  for (const t of [tier, 2, 3, 1] as TierNumber[]) {
    const tDef = policy.tiers[String(t)];
    if (tDef) {
      candidates.push(tDef.primary, tDef.fallback);
    }
  }
  candidates.push(policy.pinnedConfigA);

  for (const c of candidates) {
    const key = getModelKey(c);
    if (excludeModelKey && key === excludeModelKey) continue;
    if (isProviderAvailable(c)) return c;
  }
  return def?.fallback ?? policy.pinnedConfigA;
}

export interface PolicyEvaluationInput {
  mode: "auto" | "off";
  requestReason: RouteReason;
  previousModel: ModelRef | null;
  failedModel: ModelRef | null;
  failedError: string | null;
  advice: EngineAdvice;
  signals: SessionSignals;
  messages: readonly { role?: string; content?: unknown }[];
  policy: PolicyConfig;
  policyValid: boolean;
  isProviderAvailable: (ref: ModelRef) => boolean;
  nowMs?: number;
}

export function applyPolicyGuardrails(input: PolicyEvaluationInput): PolicyOutcome {
  const {
    mode,
    requestReason,
    previousModel,
    failedModel,
    failedError,
    advice,
    signals,
    messages,
    policy,
    policyValid,
    isProviderAvailable,
    nowMs = Date.now(),
  } = input;

  const enforcedRules: string[] = [];
  if (!policyValid) {
    enforcedRules.push("fail_closed_invalid_policy");
  }

  const sensitive = evaluateSensitiveFloors(signals.observedPaths, policy);
  const prefixTokens = estimateContextTokens(messages, signals.lastKnownPromptTokens);

  const buildOutcome = (
    chosenTier: TierNumber,
    chosenRef: ModelRef,
    hysteresisHeld: boolean,
  ): PolicyOutcome => {
    const spec = getModelPricingSpec(policy, chosenRef);
    const clampedThinking = spec
      ? clampThinkingLevel(chosenRef.thinkingLevel, spec.allowedThinkingLevels)
      : chosenRef.thinkingLevel;
    const finalModel: ModelRef = { ...chosenRef, thinkingLevel: clampedThinking };
    const priceComparison = compareStayVsSwitch({
      previousModel,
      candidateModel: finalModel,
      prefixTokens,
      signals,
      policy,
      nowMs,
    });
    const prevKey = previousModel ? getModelKey(previousModel) : null;
    const chosenKey = getModelKey(finalModel);
    return {
      chosenTier,
      chosenModel: finalModel,
      enforcedRules,
      floorTier: sensitive.minTier,
      matchedSensitiveRules: sensitive.matchedRules,
      switchOccurred: Boolean(prevKey && prevKey !== chosenKey),
      hysteresisHeld,
      priceComparison,
    };
  };

  // 1. Off switch (/route off) pins directly to Config A.
  if (mode === "off") {
    enforcedRules.push("manual_override_off");
    return buildOutcome(3, policy.pinnedConfigA, false);
  }

  // 2. Direct requests (summaries, compaction, titles outside main loop) stay conservative.
  if (requestReason === "direct") {
    enforcedRules.push("direct_request_tier2");
    const ref = resolveTierModel(policy, Math.max(2, sensitive.minTier) as TierNumber, isProviderAvailable);
    return buildOutcome(Math.max(2, sensitive.minTier) as TierNumber, ref, false);
  }

  let targetTier: TierNumber = advice.tier;
  let targetEffort: ThinkingLevel = advice.effort;

  // Fail closed when policy file invalid or advisor failed without valid confidence.
  if (!policyValid || advice.confidence < 0.5) {
    if (targetTier < 2) {
      targetTier = 2;
      enforcedRules.push("fail_closed_low_confidence_floor");
    }
  }

  // 3. Retry recovery overrides: switch away from failed model/provider.
  if (requestReason === "retry" && failedModel && policy.stepUpRules.retryStepUp) {
    const failedKey = getModelKey(failedModel);
    enforcedRules.push(`retry_after_failure(${failedError ? failedError.slice(0, 48) : "error"})`);
    const nextTier = (signals.currentTier < 3 ? Math.max(2, signals.currentTier) : 3) as TierNumber;
    const alt = resolveTierModel(policy, nextTier, isProviderAvailable, failedKey);
    targetEffort = maxThinkingLevel(targetEffort, "medium");
    return buildOutcome(nextTier, { ...alt, thinkingLevel: targetEffort }, false);
  }

  // 4. Sensitive-path fail-closed floor (cannot be lowered by prompt text or engine).
  if (sensitive.matchedRules.length > 0) {
    for (const ruleName of sensitive.matchedRules) {
      enforcedRules.push(`sensitive_floor:${ruleName}`);
    }
    if (targetTier < sensitive.minTier) {
      targetTier = sensitive.minTier;
    }
    targetEffort = maxThinkingLevel(targetEffort, sensitive.minThinkingLevel);
  }

  // 4b. Task-class floor from policy.json (taskClassFloors).
  const taskClass = classifyTaskClass(messages, signals, sensitive.matchedRules);
  const classFloor = policy.taskClassFloors?.[taskClass];
  if (classFloor) {
    if (targetTier < classFloor.minTier) {
      targetTier = classFloor.minTier;
      enforcedRules.push(`task_class_floor:${taskClass}`);
    }
    const raisedEffort = maxThinkingLevel(targetEffort, classFloor.minThinkingLevel);
    if (raisedEffort !== targetEffort) {
      targetEffort = raisedEffort;
      if (!enforcedRules.includes(`task_class_floor:${taskClass}`)) {
        enforcedRules.push(`task_class_floor:${taskClass}`);
      }
    }
  }

  // 5. Run-signal step-up rules.
  if (policy.stepUpRules.stepUpOnTestFailure && signals.recentTestFailure && targetTier < 3) {
    targetTier = 3;
    targetEffort = maxThinkingLevel(targetEffort, "high");
    enforcedRules.push("step_up:test_failure");
  }
  if (signals.toolErrorStreak >= policy.stepUpRules.toolErrorStreakThreshold && targetTier < 3) {
    targetTier = Math.min(3, signals.currentTier + 1) as TierNumber;
    targetEffort = maxThinkingLevel(targetEffort, "medium");
    enforcedRules.push("step_up:tool_error_streak");
  }
  if (signals.maxRepeatEditCount >= policy.stepUpRules.repeatFileEditThreshold && targetTier < 3) {
    targetTier = 3;
    targetEffort = maxThinkingLevel(targetEffort, "high");
    enforcedRules.push("step_up:repeat_file_edits");
  }
  if (signals.stalledTurns >= policy.stepUpRules.stalledTurnsThreshold && targetTier < 3) {
    targetTier = Math.min(3, Math.max(targetTier, signals.currentTier + 1)) as TierNumber;
    enforcedRules.push("step_up:stalled_turns");
  }

  // 6. Budget ceiling enforcement.
  if (signals.cumulativeCostUsd >= policy.budgets.perTaskUsdCeiling) {
    const capTier: TierNumber = signals.recentTestFailure ? 2 : 1;
    if (targetTier > capTier && sensitive.matchedRules.length === 0) {
      targetTier = capTier;
      targetEffort = "low";
      enforcedRules.push("budget_hard_ceiling_cap");
    }
  } else if (signals.cumulativeCostUsd >= policy.budgets.softWarnUsd) {
    if (targetTier === 3 && !signals.recentTestFailure && sensitive.matchedRules.length === 0) {
      targetTier = 2;
      enforcedRules.push("budget_soft_warn_cap");
    }
  }

  // 7. Step-down guard & cache-preserving hysteresis.
  if (previousModel && targetTier < signals.currentTier) {
    if (!policy.stepDownRules.allowStepDownDuringErrorRecovery && (signals.toolErrorStreak > 0 || signals.recentTestFailure)) {
      targetTier = signals.currentTier;
      enforcedRules.push("step_down_blocked_during_error_recovery");
    } else if (signals.consecutiveCleanTurns < policy.stepDownRules.minCleanTurnsBeforeStepDown || signals.turnsOnCurrentTier < policy.hysteresis.minTurnsBeforeSwitchDown) {
      targetTier = signals.currentTier;
      enforcedRules.push("hysteresis_min_turns_hold");
    }
  }

  let candidateRef = resolveTierModel(policy, targetTier, isProviderAvailable);
  candidateRef = { ...candidateRef, thinkingLevel: targetEffort };

  // Preserve warm cache on continuation / non-forced downgrade if switching loses money.
  if (previousModel) {
    const prevKey = getModelKey(previousModel);
    const candKey = getModelKey(candidateRef);
    const warm = isCacheWarm(prevKey, prefixTokens, policy, signals, nowMs);
    const forcedEscalation =
      targetTier > signals.currentTier ||
      sensitive.minTier > signals.currentTier ||
      signals.cumulativeCostUsd >= policy.budgets.perTaskUsdCeiling;

    if (prevKey !== candKey && !forcedEscalation) {
      if (requestReason === "continuation" && policy.hysteresis.preserveWarmCacheOnContinuation && warm) {
        enforcedRules.push("hysteresis_hold_warm_cache_continuation");
        return buildOutcome(signals.currentTier, previousModel, true);
      }

      const cmp = compareStayVsSwitch({
        previousModel,
        candidateModel: candidateRef,
        prefixTokens,
        signals,
        policy,
        nowMs,
      });
      if (!cmp.breaksEven) {
        enforcedRules.push("hysteresis_cache_breakeven_hold");
        return buildOutcome(signals.currentTier, previousModel, true);
      }
      enforcedRules.push("pre_switch_breakeven_passed");
    }
  }

  return buildOutcome(targetTier, candidateRef, false);
}
