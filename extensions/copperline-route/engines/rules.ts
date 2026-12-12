import type { EngineAdvice, EngineInput, ThinkingLevel, TierNumber } from "../types.ts";

export interface RoutingEngine {
  readonly name: "rules" | "advisor";
  advise(input: EngineInput, ctx?: unknown): Promise<EngineAdvice>;
}

function lastUserText(messages: readonly { role?: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as Record<string, unknown>).text ?? "") : ""))
          .join("\n");
      }
    }
  }
  return "";
}

const READ_ONLY_HINT_RE = /\b(list|find|search|grep|locate|summarize|explain|read|inspect|what files|show me)\b/i;
const MULTI_FILE_OR_COMPLEX_RE = /\b(fix|debug|refactor|failing test|traceback|race condition|regression|implement|architecture|patch)\b/i;

export const rulesEngine: RoutingEngine = {
  name: "rules",

  async advise(input: EngineInput): Promise<EngineAdvice> {
    const { requestReason, signals, sensitiveFloor, prefixTokensEst, failedError, messages } = input;
    const reasons: string[] = [];

    let tier: TierNumber = 2;
    let effort: ThinkingLevel = "medium";
    let confidence = 0.85;

    // Note: User prompt text is NEVER allowed to override floors or policy bounds; it only hints task shape.
    const promptSample = lastUserText(messages).slice(0, 600);

    if (requestReason === "retry") {
      tier = signals.currentTier < 3 ? ((signals.currentTier + 1) as TierNumber) : 3;
      effort = "high";
      confidence = 0.9;
      reasons.push(`retry requested after error (${failedError ? failedError.slice(0, 40) : "provider"})`);
    } else if (signals.recentTestFailure) {
      tier = 3;
      effort = "high";
      confidence = 0.95;
      reasons.push("failing tests observed in run");
    } else if (signals.maxRepeatEditCount >= input.policy.stepUpRules.repeatFileEditThreshold) {
      tier = 3;
      effort = "high";
      confidence = 0.92;
      reasons.push(`repeat edits to same file (${signals.maxRepeatEditCount}x) without verified pass`);
    } else if (signals.toolErrorStreak >= input.policy.stepUpRules.toolErrorStreakThreshold) {
      tier = Math.min(3, signals.currentTier + 1) as TierNumber;
      effort = "high";
      confidence = 0.9;
      reasons.push(`tool error streak (${signals.toolErrorStreak})`);
    } else if (signals.stalledTurns >= input.policy.stepUpRules.stalledTurnsThreshold) {
      tier = Math.min(3, signals.currentTier + 1) as TierNumber;
      effort = "medium";
      confidence = 0.82;
      reasons.push(`stalled turns (${signals.stalledTurns})`);
    } else if (
      signals.turnCount === 0 &&
      requestReason === "user" &&
      READ_ONLY_HINT_RE.test(promptSample) &&
      !MULTI_FILE_OR_COMPLEX_RE.test(promptSample) &&
      sensitiveFloor.minTier <= 1
    ) {
      tier = 1;
      effort = "medium";
      confidence = 0.8;
      reasons.push("initial read-only/exploration turn");
    } else if (
      signals.consecutiveCleanTurns >= input.policy.stepDownRules.minCleanTurnsBeforeStepDown &&
      signals.currentTier === 3 &&
      !signals.recentTestFailure &&
      sensitiveFloor.minTier < 3
    ) {
      tier = 2;
      effort = "low";
      confidence = 0.82;
      reasons.push(`step down after ${signals.consecutiveCleanTurns} clean verified turns`);
    } else if (requestReason === "continuation" && signals.currentTier > 0) {
      tier = signals.currentTier;
      effort = tier === 3 ? "medium" : "low";
      confidence = 0.88;
      reasons.push("preserve active tier during tool continuation");
    } else if (prefixTokensEst > 80_000 && MULTI_FILE_OR_COMPLEX_RE.test(promptSample)) {
      tier = 2;
      effort = "medium";
      confidence = 0.78;
      reasons.push("large coding context on standard tier");
    } else {
      tier = 2;
      effort = "medium";
      confidence = 0.82;
      reasons.push("standard coding default");
    }

    return {
      engine: "rules",
      tier,
      effort,
      confidence,
      reason: reasons.join("; "),
    };
  },
};
