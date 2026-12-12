import type { CostBreakdown, SessionSignals, TierNumber, UsageSnapshot } from "./types.ts";

const TEST_COMMAND_RE = /\b(pytest|py\.test|unittest|nosetests|vitest|jest|mocha|cargo\s+test|go\s+test|npm\s+(run\s+)?test|pnpm\s+test|tox)\b/i;
const TEST_FAIL_OUTPUT_RE = /(AssertionError|FAILED|Failures?:|Error:|Traceback \(most recent call last\)|non-zero exit|exit code [1-9])/i;
const PATH_TOKEN_RE = /(?:^|[\s"'`=])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z0-9._-]+\.(?:py|ts|tsx|js|jsx|rs|go|sql|yml|yaml|env))/g;

export function createInitialSignals(defaultTier: TierNumber = 2): SessionSignals {
  return {
    turnCount: 0,
    turnsOnCurrentTier: 0,
    consecutiveCleanTurns: 0,
    stalledTurns: 0,
    toolErrorStreak: 0,
    totalToolErrors: 0,
    recentTestFailure: false,
    lastTestCommand: null,
    fileEditCounts: {},
    maxRepeatEditCount: 0,
    observedPaths: [],
    warmSinceMs: null,
    warmModelKey: null,
    lastKnownPromptTokens: 0,
    cumulativeCostUsd: 0,
    cumulativeCachedInputUsd: 0,
    cumulativeUncachedInputUsd: 0,
    cumulativeOutputUsd: 0,
    cumulativeCacheReadTokens: 0,
    cumulativeUncachedInputTokens: 0,
    cumulativeOutputTokens: 0,
    compactionCount: 0,
    lastCompactionAtMs: null,
    currentTier: defaultTier,
    currentModelKey: null,
    switchCount: 0,
    modelCallCounts: {},
    subtaskCount: 0,
    subtaskCostUsd: 0,
  };
}

export function extractPathsFromToolArgs(toolName: string, args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const obj = args as Record<string, unknown>;
  const found = new Set<string>();

  for (const key of ["path", "file", "file_path", "target"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      found.add(val.trim());
    }
  }
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item === "string" && item.trim().length > 0) {
        found.add(item.trim());
      }
    }
  }
  if (toolName === "bash" && typeof obj.command === "string") {
    PATH_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PATH_TOKEN_RE.exec(obj.command)) !== null) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

export function recordObservedPaths(signals: SessionSignals, paths: readonly string[]): void {
  for (const raw of paths) {
    const clean = raw.replace(/^\.\//, "");
    if (!signals.observedPaths.includes(clean)) {
      signals.observedPaths.push(clean);
    }
  }
}

export function recordToolStart(signals: SessionSignals, toolName: string, args: unknown): void {
  const paths = extractPathsFromToolArgs(toolName, args);
  recordObservedPaths(signals, paths);

  if (toolName === "edit" || toolName === "write") {
    for (const p of paths) {
      const next = (signals.fileEditCounts[p] ?? 0) + 1;
      signals.fileEditCounts[p] = next;
      if (next > signals.maxRepeatEditCount) {
        signals.maxRepeatEditCount = next;
      }
    }
  }
}

function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return typeof result === "string" ? result : "";
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    return rec.content
      .map((c) => (c && typeof c === "object" && "text" in c ? String((c as Record<string, unknown>).text ?? "") : ""))
      .join("\n");
  }
  return JSON.stringify(result);
}

export function recordToolEnd(
  signals: SessionSignals,
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
): void {
  recordObservedPaths(signals, extractPathsFromToolArgs(toolName, args));
  const text = resultText(result);

  if (isError) {
    signals.toolErrorStreak += 1;
    signals.totalToolErrors += 1;
    signals.consecutiveCleanTurns = 0;
  } else {
    signals.toolErrorStreak = 0;
  }

  if (toolName === "bash" && args && typeof args === "object" && typeof (args as Record<string, unknown>).command === "string") {
    const cmd = (args as Record<string, unknown>).command as string;
    if (TEST_COMMAND_RE.test(cmd)) {
      signals.lastTestCommand = cmd.slice(0, 120);
      if (isError || TEST_FAIL_OUTPUT_RE.test(text)) {
        signals.recentTestFailure = true;
        signals.consecutiveCleanTurns = 0;
      } else {
        signals.recentTestFailure = false;
        // A passing test run resets repeat-edit alarm so we don't permanently stay locked at Tier 3.
        signals.maxRepeatEditCount = 0;
        signals.fileEditCounts = {};
        signals.stalledTurns = 0;
      }
    }
  }
}

export function recordAssistantMessageEnd(
  signals: SessionSignals,
  modelKey: string,
  usage: Partial<UsageSnapshot> | undefined,
  cost: CostBreakdown,
  hadToolCalls: boolean,
  isErrorResponse: boolean,
  nowMs = Date.now(),
): void {
  signals.turnCount += 1;
  signals.modelCallCounts[modelKey] = (signals.modelCallCounts[modelKey] ?? 0) + 1;

  if (!isErrorResponse && signals.toolErrorStreak === 0 && !signals.recentTestFailure) {
    signals.consecutiveCleanTurns += 1;
  } else {
    signals.consecutiveCleanTurns = 0;
  }

  if (!hadToolCalls && !isErrorResponse) {
    // Plain text turn without tool call inside a task counts toward potential stall if repeated.
    signals.stalledTurns += 1;
  } else if (hadToolCalls && signals.toolErrorStreak === 0) {
    signals.stalledTurns = 0;
  }

  if (usage) {
    const inTok = Math.max(0, usage.input ?? 0);
    const cacheReadTok = Math.max(0, usage.cacheRead ?? 0);
    const outTok = Math.max(0, usage.output ?? 0);
    const totalPrompt = inTok + cacheReadTok;
    if (totalPrompt > 0) {
      signals.lastKnownPromptTokens = totalPrompt;
    }
    signals.cumulativeCacheReadTokens += cacheReadTok;
    signals.cumulativeUncachedInputTokens += inTok;
    signals.cumulativeOutputTokens += outTok;

    if (totalPrompt >= 1024 && !isErrorResponse) {
      if (signals.warmModelKey !== modelKey || signals.warmSinceMs === null || cacheReadTok > 0) {
        signals.warmModelKey = modelKey;
        signals.warmSinceMs = nowMs;
      }
    }
  }

  signals.cumulativeCostUsd += cost.totalUsd;
  signals.cumulativeCachedInputUsd += cost.cachedInputUsd;
  signals.cumulativeUncachedInputUsd += cost.uncachedInputUsd;
  signals.cumulativeOutputUsd += cost.outputUsd;
}

export function resetCacheOnCompaction(signals: SessionSignals, nowMs = Date.now()): void {
  signals.compactionCount += 1;
  signals.lastCompactionAtMs = nowMs;
  signals.warmSinceMs = null;
  signals.warmModelKey = null;
  signals.lastKnownPromptTokens = Math.floor(signals.lastKnownPromptTokens * 0.45);
}
