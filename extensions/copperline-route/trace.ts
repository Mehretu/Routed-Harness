import fs from "node:fs";
import path from "node:path";
import type {
  CostBreakdown,
  EngineName,
  PolicyConfig,
  ReceiptSummary,
  RouteMode,
  RoutingDecisionRecord,
  SessionSignals,
  UsageSnapshot,
} from "./types.ts";
import { computeActualCostSplit, getModelKey, roundUsd } from "./pricing.ts";

export class TraceStore {
  readonly traceFilePath: string;
  private readonly records: RoutingDecisionRecord[] = [];
  private readonly pendingTurnRecordBySession = new Map<string, RoutingDecisionRecord>();

  constructor(traceDir?: string, sessionId = "default") {
    const harborAgentLogs = "/logs/agent";
    const defaultHarborDir = fs.existsSync(harborAgentLogs)
      ? path.join(harborAgentLogs, "copperline")
      : path.resolve(process.cwd(), ".copperline/traces");
    const baseDir = traceDir ?? process.env.COPPERLINE_TRACE_DIR ?? defaultHarborDir;
    fs.mkdirSync(baseDir, { recursive: true });
    const safeSession = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    this.traceFilePath = path.join(baseDir, `copperline-decisions-${safeSession}.jsonl`);
  }

  recordPendingTurn(sessionId: string, record: RoutingDecisionRecord): void {
    this.pendingTurnRecordBySession.set(sessionId, record);
    this.records.push(record);
    this.appendLine(record);
  }

  recordImmediate(record: RoutingDecisionRecord): void {
    this.records.push(record);
    this.appendLine(record);
  }

  finalizeLastTurn(
    sessionId: string,
    actualUsage: UsageSnapshot,
    actualCost: CostBreakdown,
    outcome: string,
    durationMs?: number,
  ): RoutingDecisionRecord | undefined {
    const rec = this.pendingTurnRecordBySession.get(sessionId);
    if (!rec) return undefined;
    rec.actualUsage = actualUsage;
    rec.actualCost = actualCost;
    rec.outcome = outcome;
    if (durationMs !== undefined) rec.durationMs = durationMs;
    this.appendLine({ ...rec, outcome: `${outcome}_finalized` });
    this.pendingTurnRecordBySession.delete(sessionId);
    return rec;
  }

  getRecent(limit = 5): RoutingDecisionRecord[] {
    return this.records.slice(-limit);
  }

  getAll(): RoutingDecisionRecord[] {
    return [...this.records];
  }

  private appendLine(record: RoutingDecisionRecord): void {
    try {
      fs.appendFileSync(this.traceFilePath, JSON.stringify(record) + "\n", "utf8");
    } catch {
      // Never crash the agent loop if trace directory is read-only.
    }
  }
}

export function buildReceiptSummary(params: {
  sessionId: string;
  mode: RouteMode;
  engine: EngineName;
  signals: SessionSignals;
  policy: PolicyConfig;
}): ReceiptSummary {
  const { sessionId, mode, engine, signals, policy } = params;
  const pinnedKey = getModelKey(policy.pinnedConfigA);
  const pinnedSpec = policy.models[pinnedKey];

  // Explicitly estimate what pinned Config A would have cost over the same total token profile.
  const estimatedPinned = computeActualCostSplit(pinnedSpec, {
    input: signals.cumulativeUncachedInputTokens,
    cacheRead: signals.cumulativeCacheReadTokens,
    cacheWrite: 0,
    output: signals.cumulativeOutputTokens,
  });

  const totalInput = signals.cumulativeUncachedInputTokens + signals.cumulativeCacheReadTokens;
  const cacheHitRate = totalInput > 0 ? signals.cumulativeCacheReadTokens / totalInput : 0;
  const actualTotalUsd = roundUsd(signals.cumulativeCostUsd + signals.subtaskCostUsd);
  const estimatedPinnedUsd = roundUsd(estimatedPinned.totalUsd);

  return {
    sessionId,
    mode,
    engine,
    totalCalls: signals.turnCount,
    subtaskCalls: signals.subtaskCount,
    switchCount: signals.switchCount,
    cacheHitRate: Math.round(cacheHitRate * 1000) / 1000,
    totalInputTokens: totalInput,
    totalCacheReadTokens: signals.cumulativeCacheReadTokens,
    totalOutputTokens: signals.cumulativeOutputTokens,
    actualTotalUsd,
    actualCachedInputUsd: roundUsd(signals.cumulativeCachedInputUsd),
    actualUncachedInputUsd: roundUsd(signals.cumulativeUncachedInputUsd),
    actualOutputUsd: roundUsd(signals.cumulativeOutputUsd),
    subtaskCostUsd: roundUsd(signals.subtaskCostUsd),
    estimatedPinnedConfigAUsd: estimatedPinnedUsd,
    estimatedSavingsUsd: roundUsd(estimatedPinnedUsd - actualTotalUsd),
    modelCallCounts: { ...signals.modelCallCounts },
  };
}

export function formatReceiptText(receipt: ReceiptSummary, pinnedLabel: string): string {
  const mix = Object.entries(receipt.modelCallCounts)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ") || "(none)";

  return [
    `[Copperline Receipt] mode=${receipt.mode} engine=${receipt.engine} calls=${receipt.totalCalls} subtasks=${receipt.subtaskCalls} switches=${receipt.switchCount}`,
    `Model mix: ${mix}`,
    `Tokens: input=${receipt.totalInputTokens} (cached=${receipt.totalCacheReadTokens}, hitRate=${(receipt.cacheHitRate * 100).toFixed(1)}%), output=${receipt.totalOutputTokens}`,
    `Actual Cost: $${receipt.actualTotalUsd.toFixed(5)} (cached=$${receipt.actualCachedInputUsd.toFixed(5)}, uncached=$${receipt.actualUncachedInputUsd.toFixed(5)}, output=$${receipt.actualOutputUsd.toFixed(5)}, subtasks=$${receipt.subtaskCostUsd.toFixed(5)})`,
    `Pinned Config A Baseline [ESTIMATE @ ${pinnedLabel}]: $${receipt.estimatedPinnedConfigAUsd.toFixed(5)} | Estimated Savings: $${receipt.estimatedSavingsUsd.toFixed(5)}`,
  ].join("\n");
}
