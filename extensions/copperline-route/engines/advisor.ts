import type { EngineAdvice, EngineInput, ThinkingLevel, TierNumber } from "../types.ts";
import { rulesEngine, type RoutingEngine } from "./rules.ts";

export interface AdvisorCallableContext {
  modelRegistry?: {
    find(provider: string, id: string): unknown;
    getApiKeyAndHeaders(model: unknown): Promise<{ ok: boolean; apiKey?: string; headers?: Record<string, string> }>;
  };
}

export type AdvisorCompleteFn = (input: EngineInput, ctx: AdvisorCallableContext) => Promise<string>;

export function parseAdvisorJson(rawText: string): Partial<EngineAdvice> | null {
  const cleaned = rawText.trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const tierRaw = Number(parsed.tier);
    if (tierRaw !== 1 && tierRaw !== 2 && tierRaw !== 3) return null;

    const validEfforts: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const effortRaw = typeof parsed.effort === "string" ? (parsed.effort as ThinkingLevel) : "medium";
    const effort: ThinkingLevel = validEfforts.includes(effortRaw) ? effortRaw : "medium";

    const confRaw = Number(parsed.confidence);
    const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : 0.75;
    const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim().slice(0, 180) : "advisor selection";

    return {
      tier: tierRaw as TierNumber,
      effort,
      confidence,
      reason,
    };
  } catch {
    return null;
  }
}

export function buildAdvisorPrompt(input: EngineInput): string {
  // Send ONLY structured telemetry and a short redacted intent summary; never leak secrets or raw policy overrides.
  const telemetry = {
    requestReason: input.requestReason,
    turnCount: input.signals.turnCount,
    currentTier: input.signals.currentTier,
    consecutiveCleanTurns: input.signals.consecutiveCleanTurns,
    toolErrorStreak: input.signals.toolErrorStreak,
    recentTestFailure: input.signals.recentTestFailure,
    maxRepeatEditCount: input.signals.maxRepeatEditCount,
    stalledTurns: input.signals.stalledTurns,
    prefixTokensEst: input.prefixTokensEst,
    cumulativeCostUsd: Number(input.signals.cumulativeCostUsd.toFixed(4)),
    sensitiveRulesMatched: input.sensitiveFloor.matchedRules,
    failedError: input.failedError ? input.failedError.slice(0, 80) : null,
  };

  return [
    "Output ONLY a single raw JSON object (no markdown fences, no commentary) with keys: tier (1|2|3), effort (low|medium|high), confidence (0..1), reason (short string).",
    "Tier 1 = read-only/simple search, Tier 2 = standard coding edits/debugging, Tier 3 = failing tests, sensitive files, or multi-attempt stalls.",
    `Telemetry: ${JSON.stringify(telemetry)}`,
  ].join("\n");
}

async function defaultCompleteAdvisor(input: EngineInput, ctx: AdvisorCallableContext): Promise<string> {
  if (!ctx?.modelRegistry) {
    throw new Error("modelRegistry unavailable");
  }
  const advisorModel = ctx.modelRegistry.find(input.policy.advisor.provider, input.policy.advisor.id) as any;
  if (!advisorModel) {
    throw new Error(`Advisor model ${input.policy.advisor.provider}/${input.policy.advisor.id} not in catalog`);
  }
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(advisorModel);
  if (!auth.ok) {
    throw new Error(`Missing credentials for advisor ${input.policy.advisor.provider}`);
  }

  // Lazy-import pi-ai compat so offline unit tests can run without loading provider bundles unless invoked.
  const compat = await import("@earendil-works/pi-ai/compat");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.policy.advisor.timeoutMs);
  try {
    const response = await compat.completeSimple(
      advisorModel,
      {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: buildAdvisorPrompt(input) }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey: auth.apiKey,
        headers: auth.headers,
        maxTokens: 600,
        reasoning: input.policy.advisor.thinkingLevel === "off" ? undefined : input.policy.advisor.thinkingLevel,
        signal: controller.signal,
      },
    );
    const textParts = Array.isArray(response?.content)
      ? response.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? ""))
      : [];
    return textParts.join("\n");
  } finally {
    clearTimeout(timer);
  }
}

export function createAdvisorEngine(completeFn: AdvisorCompleteFn = defaultCompleteAdvisor): RoutingEngine {
  return {
    name: "advisor",

    async advise(input: EngineInput, ctx?: unknown): Promise<EngineAdvice> {
      try {
        const raw = await completeFn(input, (ctx ?? {}) as AdvisorCallableContext);
        const parsed = parseAdvisorJson(raw);
        if (!parsed || !parsed.tier) {
          throw new Error("Advisor returned unparseable JSON");
        }
        return {
          engine: "advisor",
          tier: parsed.tier,
          effort: parsed.effort ?? "medium",
          confidence: parsed.confidence ?? 0.75,
          reason: parsed.reason ?? "advisor classification",
          fallbackUsed: false,
        };
      } catch (err) {
        const fallback = await rulesEngine.advise(input);
        return {
          ...fallback,
          engine: "advisor",
          fallbackUsed: true,
          advisorError: err instanceof Error ? err.message : String(err),
          reason: `advisor_fallback_to_rules (${err instanceof Error ? err.message : String(err)}): ${fallback.reason}`,
        };
      }
    },
  };
}

export const advisorEngine: RoutingEngine = createAdvisorEngine();
