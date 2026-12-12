import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  CopperlineBranchState,
  EngineAdvice,
  EngineInput,
  EngineName,
  ModelRef,
  RouteMode,
  RouteReason,
  RoutingDecisionRecord,
  SessionSignals,
  ThinkingLevel,
} from "./types.ts";
import { applyPolicyGuardrails, evaluateSensitiveFloors, loadPolicyConfig } from "./policy.ts";
import {
  clampOpenRouterRequestPayload,
  computeActualCostSplit,
  estimateContextTokens,
  getModelKey,
  isCacheWarm,
  repairGoogleCrossModelToolSignatures,
} from "./pricing.ts";
import { createInitialSignals, recordAssistantMessageEnd, recordToolEnd, recordToolStart, resetCacheOnCompaction } from "./signals.ts";
import { rulesEngine } from "./engines/rules.ts";
import { advisorEngine } from "./engines/advisor.ts";
import { TraceStore, buildReceiptSummary, formatReceiptText } from "./trace.ts";
import { executeSubtask } from "./subtask.ts";
import { GeminiKeyPool } from "./keys.ts";

export { applyPolicyGuardrails, loadPolicyConfig } from "./policy.ts";
export { compareStayVsSwitch, computeActualCostSplit, clampOpenRouterRequestPayload } from "./pricing.ts";
export { createInitialSignals, recordToolStart, recordToolEnd, recordAssistantMessageEnd, resetCacheOnCompaction } from "./signals.ts";
export { rulesEngine } from "./engines/rules.ts";
export { createAdvisorEngine, advisorEngine, parseAdvisorJson } from "./engines/advisor.ts";
export { executeSubtask, buildBoundedSubtaskPrompt, selectSubtaskModel } from "./subtask.ts";
export { TraceStore, buildReceiptSummary, formatReceiptText } from "./trace.ts";
export { GeminiKeyPool, parseGeminiKeyPool, parseRetryDelayMs, getSafeRpmLimit } from "./keys.ts";

export default function copperlineRouteExtension(pi: ExtensionAPI): void {
  const loadedPolicy = loadPolicyConfig(undefined, process.cwd());
  const policy = loadedPolicy.config;

  // Child processes spawned by copperline_subtask only need the OpenRouter max_tokens clamp hook.
  if (process.env.COPPERLINE_SUBTASK === "1") {
    const subProvider = process.env.COPPERLINE_SUBTASK_PROVIDER ?? "";
    pi.on("before_provider_request", (event) => {
      const clamped = clampOpenRouterRequestPayload(event.payload, subProvider, policy.budgets.openRouterMaxTokensCap);
      if (clamped.clamped) return clamped.payload;
    });
    return;
  }

  let mode: RouteMode = (process.env.COPPERLINE_MODE === "off" ? "off" : policy.defaultMode);
  let activeEngineName: EngineName =
    process.env.COPPERLINE_ENGINE === "advisor"
      ? "advisor"
      : process.env.COPPERLINE_ENGINE === "rules"
        ? "rules"
        : policy.engine;

  let signals: SessionSignals = createInitialSignals(2);
  let currentSessionId = `session-${Date.now()}`;
  let traceStore = new TraceStore(undefined, currentSessionId);
  let decisionSeq = 0;
  const toolArgsByCallId = new Map<string, unknown>();
  const geminiKeyPool = new GeminiKeyPool();

  const isProviderAvailable = (ref: ModelRef, ctx: ExtensionContext): boolean => {
    const model = ctx.modelRegistry.find(ref.provider, ref.id);
    if (!model) return false;
    return ctx.modelRegistry.hasConfiguredAuth(model);
  };

  const formatNote = (rec: RoutingDecisionRecord): string => {
    const ruleSummary = rec.policyRulesApplied.length > 0 ? rec.policyRulesApplied.join(",") : "default";
    return `[copperline] ${rec.requestReason} -> ${rec.chosenModelKey} (${rec.chosenThinkingLevel}) | engine=${rec.engineOutput.engine} tier=${rec.engineOutput.tier} | stay=$${rec.stayEstimateUsd.toFixed(5)} switch=$${rec.switchEstimateUsd.toFixed(5)} | rules=${ruleSummary}`;
  };

  const resetSession = (ctx: ExtensionContext) => {
    const file = ctx.sessionManager.getSessionFile();
    currentSessionId = file ? path.basename(file, path.extname(file)) : `ephemeral-${Date.now()}`;
    signals = createInitialSignals(2);
    traceStore = new TraceStore(undefined, currentSessionId);
    decisionSeq = 0;
    toolArgsByCallId.clear();
  };

  pi.on("session_start", async (_event, ctx) => {
    resetSession(ctx);
    ctx.ui?.setStatus?.("copperline", `copperline:${mode}/${activeEngineName}`);
  });

  pi.on("session_compact", async (_event, ctx) => {
    resetCacheOnCompaction(signals);
    pi.appendEntry("copperline_cache_reset", {
      timestamp: new Date().toISOString(),
      compactionCount: signals.compactionCount,
      lastKnownPromptTokens: signals.lastKnownPromptTokens,
    });
    ctx.ui?.setStatus?.("copperline", `copperline:${mode}/cache-reset`);
  });

  pi.on("tool_execution_start", async (event) => {
    toolArgsByCallId.set(event.toolCallId, event.args);
    recordToolStart(signals, event.toolName, event.args);
  });

  pi.on("tool_execution_end", async (event) => {
    const args = toolArgsByCallId.get(event.toolCallId) ?? (event as any).args ?? {};
    toolArgsByCallId.delete(event.toolCallId);
    recordToolEnd(signals, event.toolName, args, event.result, event.isError);
  });

  // Guardrails that preserve prompt-cache prefixes:
  // BeforeProviderRequestEvent only carries { payload }, so infer target provider from signals.currentModelKey.
  // 1) Clamp oversized OpenRouter max_tokens reservations without mutating prompt messages
  // 2) Inject Google's cross-model skip_thought_signature_validator when foreign/stripped functionCalls lack signatures
  pi.on("before_provider_request", (event) => {
    const activeKey = signals.currentModelKey ?? "";
    const provider = activeKey.includes("/") ? activeKey.split("/", 1)[0] : "";
    const api = provider === "google" ? "google-generative-ai" : undefined;
    let payload = event.payload;
    let changed = false;

    const clamped = clampOpenRouterRequestPayload(payload, provider, policy.budgets.openRouterMaxTokensCap);
    if (clamped.clamped) {
      payload = clamped.payload;
      changed = true;
    }

    const repaired = repairGoogleCrossModelToolSignatures(payload, provider, api);
    if (repaired.repaired) {
      payload = repaired.payload;
      changed = true;
    }

    if (changed) return payload;
  });

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as any;
    if (!msg || msg.role !== "assistant") return;

    const modelKey = `${msg.provider}/${msg.model}`;
    const usage = msg.usage ?? {};
    const cost = computeActualCostSplit(policy.models[modelKey], usage);
    const hadToolCalls = Array.isArray(msg.content) && msg.content.some((c: any) => c?.type === "toolCall");
    const isErrorResponse = msg.stopReason === "error" || msg.stopReason === "aborted";

    if (isErrorResponse && msg.provider === "google" && typeof msg.errorMessage === "string") {
      geminiKeyPool.recordError(msg.errorMessage);
    }
    recordAssistantMessageEnd(signals, modelKey, usage, cost, hadToolCalls, isErrorResponse);
    const usageSnap = {
      input: Number(usage.input ?? 0),
      output: Number(usage.output ?? 0),
      cacheRead: Number(usage.cacheRead ?? 0),
      cacheWrite: Number(usage.cacheWrite ?? 0),
      reasoning: Number(usage.reasoning ?? 0),
      totalTokens: Number(usage.totalTokens ?? 0),
    };
    const outcomeLabel = isErrorResponse ? String(msg.stopReason ?? "error") : "ok";
    const durMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
    const finalized = traceStore.finalizeLastTurn(currentSessionId, usageSnap, cost, outcomeLabel, durMs);
    if (!finalized) {
      decisionSeq += 1;
      traceStore.recordImmediate({
        timestamp: new Date().toISOString(),
        sessionId: currentSessionId,
        decisionId: `pinned-${decisionSeq}`,
        level: "turn",
        requestReason: "direct",
        mode,
        engineInput: {
          turnCount: signals.turnCount,
          prefixTokensEst: usageSnap.input + usageSnap.cacheRead,
          toolErrorStreak: signals.toolErrorStreak,
          recentTestFailure: signals.recentTestFailure,
          maxRepeatEditCount: signals.maxRepeatEditCount,
          stalledTurns: signals.stalledTurns,
          warmCacheActive: usageSnap.cacheRead > 0,
          cumulativeCostUsd: signals.cumulativeCostUsd,
          sensitiveRules: [],
          previousModelKey: null,
          failedModelKey: null,
          failedError: isErrorResponse && typeof msg.errorMessage === "string" ? msg.errorMessage : null,
        },
        engineOutput: { engine: activeEngineName, tier: signals.currentTier, effort: "medium", confidence: 1, reason: "pinned direct run" },
        policyRulesApplied: ["pinned_direct_telemetry"],
        stayEstimateUsd: cost.totalUsd,
        switchEstimateUsd: cost.totalUsd,
        chosenModelKey: modelKey,
        chosenThinkingLevel: (msg.thinkingLevel ?? "medium") as ThinkingLevel,
        switchOccurred: false,
        actualUsage: usageSnap,
        actualCost: cost,
        outcome: outcomeLabel,
        durationMs: durMs,
      });
    }

    ctx.ui?.setStatus?.(
      "copperline",
      `${modelKey} ($${(signals.cumulativeCostUsd + signals.subtaskCostUsd).toFixed(4)})`,
    );
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const receipt = buildReceiptSummary({
      sessionId: currentSessionId,
      mode,
      engine: activeEngineName,
      signals,
      policy,
    });
    pi.appendEntry("copperline_receipt", receipt);
    ctx.ui?.notify?.(formatReceiptText(receipt, getModelKey(policy.pinnedConfigA)), "info");
  });

  pi.registerVirtualModel<CopperlineBranchState>({
    provider: "copperline",
    id: "auto",
    name: "Copperline Auto Router",
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 1000000,
    maxTokens: 65536,

    async route(request, ctx) {
      const effectiveMode: RouteMode = request.state?.mode ?? mode;
      const effectiveEngine: EngineName = request.state?.engine ?? activeEngineName;

      const prevRef: ModelRef | null = request.previous
        ? {
            provider: request.previous.model.provider,
            id: request.previous.model.id,
            thinkingLevel: (request.previous.thinkingLevel ?? "medium") as ThinkingLevel,
          }
        : null;
      const failedRef: ModelRef | null = request.failed
        ? {
            provider: request.failed.model.provider,
            id: request.failed.model.id,
            thinkingLevel: (request.failed.thinkingLevel ?? "medium") as ThinkingLevel,
          }
        : null;

      const sensitiveFloor = evaluateSensitiveFloors(signals.observedPaths, policy);
      const prefixTokensEst = estimateContextTokens(request.messages, signals.lastKnownPromptTokens);

      const engineInput: EngineInput = {
        requestReason: request.reason as RouteReason,
        messages: request.messages,
        signals,
        policy,
        sensitiveFloor,
        previousModel: prevRef,
        failedError: request.failed?.message?.errorMessage ?? null,
        prefixTokensEst,
      };

      const engine = effectiveEngine === "advisor" ? advisorEngine : rulesEngine;
      const advice: EngineAdvice =
        effectiveMode === "off"
          ? { engine: effectiveEngine, tier: 3, effort: policy.pinnedConfigA.thinkingLevel, confidence: 1, reason: "manual /route off" }
          : await engine.advise(engineInput, ctx);

      const outcome = applyPolicyGuardrails({
        mode: effectiveMode,
        requestReason: request.reason as RouteReason,
        previousModel: prevRef,
        failedModel: failedRef,
        failedError: request.failed?.message?.errorMessage ?? null,
        advice,
        signals,
        messages: request.messages,
        policy,
        policyValid: loadedPolicy.valid,
        isProviderAvailable: (ref) => isProviderAvailable(ref, ctx),
      });

      const resolvedModel =
        ctx.modelRegistry.find(outcome.chosenModel.provider, outcome.chosenModel.id) ??
        ctx.modelRegistry.find(policy.pinnedConfigA.provider, policy.pinnedConfigA.id);

      if (!resolvedModel) {
        throw new Error(`No catalog physical model found for ${getModelKey(outcome.chosenModel)}`);
      }

      const chosenKey = `${resolvedModel.provider}/${resolvedModel.id}`;
      const appliedRules = [...outcome.enforcedRules];
      if (resolvedModel.provider === "google" && geminiKeyPool.size > 0) {
        if (request.failed?.message?.errorMessage) {
          geminiKeyPool.recordError(request.failed.message.errorMessage);
        }
        const keySel = await geminiKeyPool.acquire(resolvedModel.id);
        if (keySel) {
          appliedRules.push(`key_pool:${keySel.keyLabel}/${keySel.totalKeys}`);
          if (keySel.rotated) appliedRules.push("key_pool_rotated");
          if (keySel.waitedMs > 0) appliedRules.push(`rpm_paced:${keySel.waitedMs}ms`);
        }
      }
      if (signals.currentModelKey && signals.currentModelKey !== chosenKey) {
        signals.switchCount += 1;
        signals.turnsOnCurrentTier = 0;
      } else {
        signals.turnsOnCurrentTier += 1;
      }
      signals.currentTier = outcome.chosenTier;
      signals.currentModelKey = chosenKey;

      decisionSeq += 1;
      const record: RoutingDecisionRecord = {
        timestamp: new Date().toISOString(),
        sessionId: currentSessionId,
        decisionId: `turn-${decisionSeq}`,
        level: "turn",
        requestReason: request.reason as RouteReason,
        mode: effectiveMode,
        engineInput: {
          turnCount: signals.turnCount,
          prefixTokensEst,
          toolErrorStreak: signals.toolErrorStreak,
          recentTestFailure: signals.recentTestFailure,
          maxRepeatEditCount: signals.maxRepeatEditCount,
          stalledTurns: signals.stalledTurns,
          warmCacheActive: prevRef ? isCacheWarm(getModelKey(prevRef), prefixTokensEst, policy, signals) : false,
          cumulativeCostUsd: signals.cumulativeCostUsd,
          sensitiveRules: outcome.matchedSensitiveRules,
          previousModelKey: prevRef ? getModelKey(prevRef) : null,
          failedModelKey: failedRef ? getModelKey(failedRef) : null,
          failedError: request.failed?.message?.errorMessage ?? null,
        },
        engineOutput: advice,
        policyRulesApplied: appliedRules,
        stayEstimateUsd: outcome.priceComparison.stayCostUsd,
        switchEstimateUsd: outcome.priceComparison.switchCostUsd,
        chosenModelKey: chosenKey,
        chosenThinkingLevel: outcome.chosenModel.thinkingLevel,
        switchOccurred: outcome.switchOccurred,
      };

      traceStore.recordPendingTurn(currentSessionId, record);
      pi.appendEntry("copperline_decision", record);
      ctx.ui?.setStatus?.("copperline", formatNote(record));

      return {
        model: resolvedModel,
        thinkingLevel: outcome.chosenModel.thinkingLevel,
        state: {
          mode: effectiveMode,
          engine: effectiveEngine,
          currentTier: outcome.chosenTier,
          currentModelKey: chosenKey,
          turnsOnCurrentTier: signals.turnsOnCurrentTier,
          switchCount: signals.switchCount,
        },
      };
    },
  });

  // Level 2: isolated sub-task router tool with bounded written spec instead of parent conversation history.
  const extensionSelfPath = new URL(import.meta.url).pathname;
  pi.registerTool({
    name: "copperline_subtask",
    label: "Copperline Sub-Task",
    description:
      "Delegate an isolated read-only search or scoped analysis sub-task with a concise written spec (goal, files, constraints) to a cheaper tier without forwarding full conversation history.",
    promptSnippet: "Delegate scoped read-only search or focused analysis sub-tasks on a cheaper isolated worker",
    promptGuidelines: [
      "Use copperline_subtask when you need to inspect specific unfamiliar files or summarize a scoped module without bloating the main session prefix.",
    ],
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("read_only"), Type.Literal("analysis")]),
      goal: Type.String({ description: "Specific question or inspection goal." }),
      files: Type.Optional(Type.Array(Type.String(), { description: "Optional explicit file paths in scope." })),
      constraints: Type.Optional(Type.Array(Type.String(), { description: "Optional constraints for output format or scope." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const res = await executeSubtask({
        sessionId: currentSessionId,
        spec: params,
        cwd: ctx.cwd,
        extensionPath: extensionSelfPath,
        policy,
        signals,
        traceStore,
        isProviderAvailable: (ref) => isProviderAvailable(ref, ctx),
        signal,
      });

      return {
        content: [
          {
            type: "text",
            text: `[copperline_subtask model=${res.modelKey} specChars=${res.specChars} tokens=${res.usage.totalTokens} cost=$${res.costUsd.toFixed(5)} rules=${res.enforcedRules.join(",")}]\n\n${res.text}`,
          },
        ],
        details: res,
      };
    },
  });

  pi.registerCommand("route", {
    description: "Inspect or control Copperline routing (/route [off|on|engine rules|advisor|receipt|explain])",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      if (sub === "off") {
        mode = "off";
        ctx.ui?.notify?.(
          `Copperline routing OFF: pinned to ${getModelKey(policy.pinnedConfigA)} (${policy.pinnedConfigA.thinkingLevel}).`,
          "info",
        );
        return;
      }
      if (sub === "on") {
        mode = "auto";
        ctx.ui?.notify?.(`Copperline routing ON (engine=${activeEngineName}).`, "info");
        return;
      }
      if (sub === "engine") {
        const next = (parts[1] ?? "").toLowerCase();
        if (next === "rules" || next === "advisor") {
          activeEngineName = next;
          ctx.ui?.notify?.(`Copperline routing engine switched to "${activeEngineName}".`, "info");
        } else {
          ctx.ui?.notify?.(`Unknown engine "${parts[1] ?? ""}". Use "rules" or "advisor".`, "warning");
        }
        return;
      }
      if (sub === "receipt") {
        const receipt = buildReceiptSummary({
          sessionId: currentSessionId,
          mode,
          engine: activeEngineName,
          signals,
          policy,
        });
        ctx.ui?.notify?.(formatReceiptText(receipt, getModelKey(policy.pinnedConfigA)), "info");
        return;
      }

      const recent = traceStore.getRecent(5);
      const lines = [
        `Copperline status: mode=${mode} engine=${activeEngineName} current=${signals.currentModelKey ?? "(none)"} (tier ${signals.currentTier})`,
        `Signals: turns=${signals.turnCount} errors=${signals.toolErrorStreak} testFail=${signals.recentTestFailure} repeatEdits=${signals.maxRepeatEditCount} stalled=${signals.stalledTurns} warmModel=${signals.warmModelKey ?? "none"} compactions=${signals.compactionCount}`,
        `Recent decisions (${recent.length}):`,
        ...recent.map((r) => `  - ${r.decisionId}: ${formatNote(r)}`),
        `Trace JSONL: ${traceStore.traceFilePath}`,
      ];
      ctx.ui?.notify?.(lines.join("\n"), "info");
    },
  });
}
