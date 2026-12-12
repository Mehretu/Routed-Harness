import { spawn } from "node:child_process";
import type {
  ModelRef,
  PolicyConfig,
  RoutingDecisionRecord,
  SessionSignals,
  TierNumber,
  UsageSnapshot,
} from "./types.ts";
import { evaluateSensitiveFloors, resolveTierModel } from "./policy.ts";
import { computeActualCostSplit, getModelKey } from "./pricing.ts";
import type { TraceStore } from "./trace.ts";

export interface SubtaskSpec {
  kind: "read_only" | "analysis";
  goal: string;
  files?: string[];
  constraints?: string[];
}

export interface SubtaskRunResult {
  exitCode: number;
  text: string;
  usage: UsageSnapshot;
  costUsd: number;
  durationMs: number;
  modelKey: string;
  specChars: number;
  enforcedRules: string[];
}

export type SubtaskRunner = (params: {
  model: ModelRef;
  prompt: string;
  cwd: string;
  extensionPath?: string;
  signal?: AbortSignal;
}) => Promise<{ exitCode: number; text: string; usage: UsageSnapshot; durationMs: number }>;

export function buildBoundedSubtaskPrompt(spec: SubtaskSpec, maxSpecChars: number): { prompt: string; specChars: number; files: string[] } {
  const files = (spec.files ?? []).map((f) => f.trim()).filter(Boolean).slice(0, 12);
  const constraints = (spec.constraints ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 8);
  const lines = [
    "Sub-task specification (isolated context; inspect only the files in scope):",
    `Goal: ${spec.goal.trim()}`,
    `Kind: ${spec.kind}`,
    files.length > 0 ? `Files in scope: ${files.join(", ")}` : "Files in scope: discover minimal relevant files in workspace",
    constraints.length > 0 ? `Constraints: ${constraints.join(" | ")}` : "Constraints: Return concise factual findings with exact file paths and line references. Do not modify files.",
  ];
  let prompt = lines.join("\n");
  if (prompt.length > maxSpecChars) {
    prompt = prompt.slice(0, maxSpecChars - 16) + "\n...[truncated]";
  }
  return { prompt, specChars: prompt.length, files };
}

export function selectSubtaskModel(
  spec: SubtaskSpec,
  policy: PolicyConfig,
  isProviderAvailable: (ref: ModelRef) => boolean,
): { tier: TierNumber; model: ModelRef; enforcedRules: string[] } {
  const files = spec.files ?? [];
  const sensitive = evaluateSensitiveFloors(files, policy);
  const baseTier: TierNumber = spec.kind === "read_only" ? policy.subtask.readOnlyTier : policy.subtask.analysisTier;
  const chosenTier = Math.max(baseTier, sensitive.minTier) as TierNumber;
  const enforcedRules = [`subtask_kind:${spec.kind}`];
  for (const rule of sensitive.matchedRules) {
    enforcedRules.push(`subtask_sensitive_floor:${rule}`);
  }
  const model = resolveTierModel(policy, chosenTier, isProviderAvailable);
  return { tier: chosenTier, model, enforcedRules };
}

export async function spawnPiSubtask(params: {
  model: ModelRef;
  prompt: string;
  cwd: string;
  extensionPath?: string;
  signal?: AbortSignal;
}): Promise<{ exitCode: number; text: string; usage: UsageSnapshot; durationMs: number }> {
  const start = Date.now();
  const args = [
    "-p",
    "--no-session",
    "--mode",
    "json",
    "--provider",
    params.model.provider,
    "--model",
    params.model.id,
    "--thinking",
    params.model.thinkingLevel,
  ];
  if (params.extensionPath) {
    args.push("-e", params.extensionPath);
  }
  args.push(params.prompt);

  return await new Promise((resolve) => {
    const proc = spawn("pi", args, {
      cwd: params.cwd,
      shell: false,
      env: { ...process.env, COPPERLINE_SUBTASK: "1", COPPERLINE_SUBTASK_PROVIDER: params.model.provider },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buffer = "";
    let stderr = "";
    let lastText = "";
    const aggUsage: UsageSnapshot = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const evt = JSON.parse(line) as Record<string, any>;
        if (evt.type === "message_end" && evt.message?.role === "assistant") {
          const msg = evt.message;
          const u = msg.usage;
          if (u) {
            aggUsage.input += Number(u.input ?? 0);
            aggUsage.output += Number(u.output ?? 0);
            aggUsage.cacheRead += Number(u.cacheRead ?? 0);
            aggUsage.cacheWrite += Number(u.cacheWrite ?? 0);
            aggUsage.totalTokens += Number(u.totalTokens ?? 0);
          }
          if (Array.isArray(msg.content)) {
            const texts = msg.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? ""));
            if (texts.length > 0) lastText = texts.join("\n");
          }
        }
      } catch {
        // Ignore plain-text diagnostics.
      }
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const line of parts) processLine(line);
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const onAbort = () => proc.kill("SIGTERM");
    if (params.signal) {
      if (params.signal.aborted) proc.kill("SIGTERM");
      else params.signal.addEventListener("abort", onAbort, { once: true });
    }

    proc.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      if (params.signal) params.signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code ?? 1,
        text: lastText || stderr || "(subtask produced no output)",
        usage: aggUsage,
        durationMs: Date.now() - start,
      });
    });

    proc.on("error", (err) => {
      resolve({
        exitCode: 1,
        text: `Failed to spawn pi subtask: ${err.message}`,
        usage: aggUsage,
        durationMs: Date.now() - start,
      });
    });
  });
}

export async function executeSubtask(params: {
  sessionId: string;
  spec: SubtaskSpec;
  cwd: string;
  extensionPath?: string;
  policy: PolicyConfig;
  signals: SessionSignals;
  traceStore: TraceStore;
  isProviderAvailable: (ref: ModelRef) => boolean;
  runner?: SubtaskRunner;
  signal?: AbortSignal;
}): Promise<SubtaskRunResult> {
  const { sessionId, spec, cwd, extensionPath, policy, signals, traceStore, isProviderAvailable, runner = spawnPiSubtask, signal } = params;
  const { prompt, specChars, files } = buildBoundedSubtaskPrompt(spec, policy.subtask.maxSpecChars);
  const selection = selectSubtaskModel(spec, policy, isProviderAvailable);
  const modelKey = getModelKey(selection.model);

  const runRes = await runner({
    model: selection.model,
    prompt,
    cwd,
    extensionPath,
    signal,
  });

  const cost = computeActualCostSplit(policy.models[modelKey], runRes.usage);
  signals.subtaskCount += 1;
  signals.subtaskCostUsd += cost.totalUsd;
  signals.modelCallCounts[modelKey] = (signals.modelCallCounts[modelKey] ?? 0) + 1;

  const decisionRecord: RoutingDecisionRecord = {
    timestamp: new Date().toISOString(),
    sessionId,
    decisionId: `subtask-${signals.subtaskCount}`,
    level: "subtask",
    requestReason: "direct",
    mode: "auto",
    engineInput: {
      turnCount: signals.turnCount,
      prefixTokensEst: Math.ceil(specChars / 3.8),
      toolErrorStreak: signals.toolErrorStreak,
      recentTestFailure: signals.recentTestFailure,
      maxRepeatEditCount: signals.maxRepeatEditCount,
      stalledTurns: signals.stalledTurns,
      warmCacheActive: false,
      cumulativeCostUsd: signals.cumulativeCostUsd,
      sensitiveRules: selection.enforcedRules,
      previousModelKey: signals.currentModelKey,
      failedModelKey: null,
      failedError: null,
    },
    engineOutput: {
      engine: "rules",
      tier: selection.tier,
      effort: selection.model.thinkingLevel,
      confidence: 0.9,
      reason: `Level-2 isolated subtask (${spec.kind}, ${specChars} chars)`,
    },
    policyRulesApplied: selection.enforcedRules,
    stayEstimateUsd: 0,
    switchEstimateUsd: cost.totalUsd,
    chosenModelKey: modelKey,
    chosenThinkingLevel: selection.model.thinkingLevel,
    switchOccurred: false,
    actualUsage: runRes.usage,
    actualCost: cost,
    outcome: runRes.exitCode === 0 ? "ok" : `error_exit_${runRes.exitCode}`,
    specChars,
    filesInScope: files,
    durationMs: runRes.durationMs,
  };
  traceStore.recordImmediate(decisionRecord);

  return {
    exitCode: runRes.exitCode,
    text: runRes.text,
    usage: runRes.usage,
    costUsd: cost.totalUsd,
    durationMs: runRes.durationMs,
    modelKey,
    specChars,
    enforcedRules: selection.enforcedRules,
  };
}
