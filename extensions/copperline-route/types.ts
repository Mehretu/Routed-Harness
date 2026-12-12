export type TierNumber = 1 | 2 | 3;

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type EngineName = "rules" | "advisor";

export type RouteReason = "user" | "continuation" | "retry" | "direct";

export type RouteMode = "auto" | "off";

export type RoutingLevel = "turn" | "subtask";

export interface ModelRef {
  provider: string;
  id: string;
  thinkingLevel: ThinkingLevel;
}

export interface TierDefinition {
  name: string;
  primary: ModelRef;
  fallback: ModelRef;
}

export interface ModelPricingSpec {
  provider: string;
  id: string;
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
  cacheTtlSeconds: number;
  cacheMinTokens: number;
  contextWindow: number;
  maxTokens: number;
  openRouterMaxTokensCap?: number;
  allowedThinkingLevels: ThinkingLevel[];
  defaultThinkingLevel: ThinkingLevel;
}

export interface SensitivePathRule {
  name: string;
  pattern: string;
  minTier: TierNumber;
  minThinkingLevel: ThinkingLevel;
}

export interface TaskClassFloor {
  minTier: TierNumber;
  minThinkingLevel: ThinkingLevel;
}

export interface PolicyConfig {
  version: string;
  plugin: string;
  piVersion: string;
  harborVersion: string;
  defaultMode: RouteMode;
  engine: EngineName;
  pinnedConfigA: ModelRef;
  advisor: {
    provider: string;
    id: string;
    thinkingLevel: ThinkingLevel;
    timeoutMs: number;
    fallbackEngine: EngineName;
  };
  tiers: Record<string, TierDefinition>;
  models: Record<string, ModelPricingSpec>;
  budgets: {
    perTaskUsdCeiling: number;
    softWarnUsd: number;
    targetFirstTokenLatencyMs: number;
    openRouterMaxTokensCap: number;
    subtaskMaxTokensCap: number;
    expectedOutputTokensPerTurn: number;
    remainingHorizonTurnsForStay: number;
  };
  sensitivePaths: SensitivePathRule[];
  taskClassFloors: Record<string, TaskClassFloor>;
  stepUpRules: {
    toolErrorStreakThreshold: number;
    stepUpOnTestFailure: boolean;
    repeatFileEditThreshold: number;
    stalledTurnsThreshold: number;
    retryStepUp: boolean;
  };
  stepDownRules: {
    minCleanTurnsBeforeStepDown: number;
    allowStepDownDuringErrorRecovery: boolean;
  };
  hysteresis: {
    minTurnsBeforeSwitchDown: number;
    cacheWarmTtlMarginSeconds: number;
    switchDownBreakEvenMultiplier: number;
    minNetSavingsUsdToBreakWarmCache: number;
    preserveWarmCacheOnContinuation: boolean;
  };
  subtask: {
    readOnlyTier: TierNumber;
    analysisTier: TierNumber;
    defaultMaxTurns: number;
    maxSpecChars: number;
  };
}

export interface EngineAdvice {
  engine: EngineName;
  tier: TierNumber;
  effort: ThinkingLevel;
  confidence: number;
  reason: string;
  fallbackUsed?: boolean;
  advisorError?: string;
}

export interface EngineInput {
  requestReason: RouteReason;
  messages: readonly { role?: string; content?: unknown }[];
  signals: SessionSignals;
  policy: PolicyConfig;
  sensitiveFloor: { minTier: TierNumber; minThinkingLevel: ThinkingLevel; matchedRules: string[] };
  previousModel: ModelRef | null;
  failedError: string | null;
  prefixTokensEst: number;
}

export interface UsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
}

export interface CostBreakdown {
  cachedInputUsd: number;
  uncachedInputUsd: number;
  cacheWriteUsd: number;
  outputUsd: number;
  totalUsd: number;
}

export interface SessionSignals {
  turnCount: number;
  turnsOnCurrentTier: number;
  consecutiveCleanTurns: number;
  stalledTurns: number;
  toolErrorStreak: number;
  totalToolErrors: number;
  recentTestFailure: boolean;
  lastTestCommand: string | null;
  fileEditCounts: Record<string, number>;
  maxRepeatEditCount: number;
  observedPaths: string[];
  warmSinceMs: number | null;
  warmModelKey: string | null;
  lastKnownPromptTokens: number;
  cumulativeCostUsd: number;
  cumulativeCachedInputUsd: number;
  cumulativeUncachedInputUsd: number;
  cumulativeOutputUsd: number;
  cumulativeCacheReadTokens: number;
  cumulativeUncachedInputTokens: number;
  cumulativeOutputTokens: number;
  compactionCount: number;
  lastCompactionAtMs: number | null;
  currentTier: TierNumber;
  currentModelKey: string | null;
  switchCount: number;
  modelCallCounts: Record<string, number>;
  subtaskCount: number;
  subtaskCostUsd: number;
}

export interface PriceComparison {
  prefixTokensEst: number;
  warmCacheActive: boolean;
  stayModelKey: string | null;
  candidateModelKey: string;
  stayCostUsd: number;
  switchCostUsd: number;
  netSavingsUsd: number;
  breaksEven: boolean;
  rationale: string;
}

export interface PolicyOutcome {
  chosenTier: TierNumber;
  chosenModel: ModelRef;
  fallbackModel?: ModelRef;
  enforcedRules: string[];
  floorTier: TierNumber;
  matchedSensitiveRules: string[];
  switchOccurred: boolean;
  hysteresisHeld: boolean;
  priceComparison: PriceComparison;
}

export interface CopperlineBranchState {
  mode: RouteMode;
  engine: EngineName;
  currentTier: TierNumber;
  currentModelKey: string | null;
  turnsOnCurrentTier: number;
  switchCount: number;
}

export interface RoutingDecisionRecord {
  timestamp: string;
  sessionId: string;
  decisionId: string;
  level: RoutingLevel;
  requestReason: RouteReason;
  mode: RouteMode;
  engineInput: {
    turnCount: number;
    prefixTokensEst: number;
    toolErrorStreak: number;
    recentTestFailure: boolean;
    maxRepeatEditCount: number;
    stalledTurns: number;
    warmCacheActive: boolean;
    cumulativeCostUsd: number;
    sensitiveRules: string[];
    previousModelKey: string | null;
    failedModelKey: string | null;
    failedError: string | null;
  };
  engineOutput: EngineAdvice;
  policyRulesApplied: string[];
  stayEstimateUsd: number;
  switchEstimateUsd: number;
  chosenModelKey: string;
  chosenThinkingLevel: ThinkingLevel;
  switchOccurred: boolean;
  actualUsage?: UsageSnapshot;
  actualCost?: CostBreakdown;
  outcome?: string;
  specChars?: number;
  filesInScope?: string[];
  durationMs?: number;
}

export interface ReceiptSummary {
  sessionId: string;
  mode: RouteMode;
  engine: EngineName;
  totalCalls: number;
  subtaskCalls: number;
  switchCount: number;
  cacheHitRate: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  actualTotalUsd: number;
  actualCachedInputUsd: number;
  actualUncachedInputUsd: number;
  actualOutputUsd: number;
  subtaskCostUsd: number;
  estimatedPinnedConfigAUsd: number;
  estimatedSavingsUsd: number;
  modelCallCounts: Record<string, number>;
}
