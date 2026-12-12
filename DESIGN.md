# Copperline Router Design (`copperline-route` v1.0.0)

## 1. Architecture: Engines, Shared Interface, and Policy Separation

`copperline-route` strictly separates **advice** (decision engines) from **authority** (policy guardrails):

```
Pi Turn / Sub-task
   │
   ▼
[Decision Engine]  ──► EngineAdvice { engine, tier, effort, confidence, reason }
   │   (rules.ts OR advisor.ts behind one interface)
   ▼
[Policy Guardrails] ──► applyPolicyGuardrails() in policy.ts
   │   1. Sensitive-path & task-class floors (cannot be lowered by engine or task text)
   │   2. Allowed model pool & thinking-level clamp
   │   3. Pre-switch cache economics & hysteresis (pricing.ts)
   │   4. Retry/failure fallback & multi-project key pacing (keys.ts)
   ▼
Physical Model Call + JSONL Trace Record (trace.ts)
```

* **Shared interface (`types.ts`):** Both engines implement `advise(input: EngineInput, ctx): Promise<EngineAdvice>`. `EngineInput` passes `requestReason`, `messages`, live `SessionSignals`, `policy`, `sensitiveFloor`, `previousModel`, `failedError`, and `prefixTokensEst`.
* **Engine 1 — `rules` (`engines/rules.ts`, zero LLM calls):** Deterministic state machine using live run signals: steps up on `toolErrorStreak >= 2`, `recentTestFailure`, `maxRepeatEditCount >= 3`, `stalledTurns >= 3`, or `requestReason === "retry"`; steps down only after `minCleanTurnsBeforeStepDown` (`2`) clean turns outside error recovery.
* **Engine 2 — `advisor` (`engines/advisor.ts`, hosted LLM):** Calls `google/gemini-3.1-flash-lite` (`thinkingLevel: "minimal"`, `timeoutMs: 6000`) to return strict JSON advice. Fails closed to `rules` on timeout, API error, or malformed JSON.
* **Swappability:** Engines swap via `COPPERLINE_ENGINE=rules|advisor` or `/route engine` with zero changes to `policy.json`. Because `applyPolicyGuardrails()` runs *after* `advise()`, neither engine nor prompt-injected task text can push a decision below a sensitive-path floor.

## 2. Two Levels of Routing & Context Boundaries

| Level | Mechanism | Context Received | Default Model Pool |
| :--- | :--- | :--- | :--- |
| **Level 1: Turn-level** | `pi.registerVirtualModel("copperline/auto")` | Pi's full session history + live `SessionSignals` + `policy.json`. Plugin never rewrites prompt messages. | Tier 1: `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`<br>Tier 2: `google/gemini-3.1-flash-lite`<br>Tier 3: `google/gemini-4-hydrogen` |
| **Level 2: Sub-task** | `pi.registerTool("copperline_subtask")` | Fresh isolated Pi child process with a bounded written spec (`goal`, `files`, `constraints`, max `4000` chars) instead of parent conversation history. | `read_only` → Tier 1 (`nemotron:free`)<br>`analysis` → Tier 2 (`gemini-3.1-flash-lite`)<br>Sensitive paths still enforce Tier 2/3 floors. |

## 3. Pre-Switch Cost Model & Hysteresis

Before every model switch, `compareStayVsSwitch()` (`pricing.ts`) estimates the next-call cost of **staying** vs. **switching** over `remainingHorizonTurnsForStay` (`3` turns) with `expectedOutputTokensPerTurn = 600`:

* **Warm-cache check (`isCacheWarm`):** A cache is warm if `signals.warmModelKey === prevModelKey`, `prefixTokensEst >= cacheMinTokens` (`1024`), and elapsed time since the last call is within `cacheWarmTtlMarginSeconds` (`250s` inside Google's `300s` TTL).
* **Stay cost:** `prefixTokensEst × cacheReadPer1M` (if warm) or `inputPer1M` (if cold) + expected output cost.
* **Switch cost:** `prefixTokensEst × (inputPer1M + cacheWritePer1M)` on the first turn (cold miss on the new model) + expected output cost, amortized against subsequent turns.
* **Hysteresis:** Stepping *down* while a cache is warm is blocked (`hysteresis_hold_warm_cache_continuation`) unless `stayCostUsd >= switchCostUsd × 1.15` and net savings exceed `$0.0005`, or the cache is already cold (post-compaction or TTL expiry). Both `stayEstimateUsd` and `switchEstimateUsd` are logged in `traces/` before the call, and provider-reported `input`, `cacheRead`, `cacheWrite`, and `output` tokens are finalized on `message_end`.

## 4. Context Integrity, Switch Losses, and Compaction

* **What a switch loses:**
  1. **Prompt cache:** The target model/provider cannot read the previous model's KV cache, turning the next turn into a full uncached prefix read.
  2. **Reasoning blocks:** Pi strips foreign thinking/reasoning blocks when switching models.
  3. **Tool-call signature format:** Cross-model tool histories can lack Google's `thoughtSignature`. In `before_provider_request`, `repairGoogleCrossModelToolSignatures()` injects Google's `skip_thought_signature_validator` only on foreign/stripped function calls, and `clampOpenRouterRequestPayload()` caps `max_tokens` at `8192` for OpenRouter without mutating prompt messages.
* **Compaction as a cache reset:** `pi.on("session_compact")` calls `resetCacheOnCompaction(signals)`, clearing `warmModelKey`, incrementing `compactionCount`, and logging a `copperline_cache_reset` session entry. The next turn sees `warmCacheActive: false`, making post-compaction a cheap, natural switch point.

## 5. Mid-Run Model Switching Verification & Free-Tier Resilience

* **Does a model change take effect at the next LLM call?** Yes. Pi `1.8.0` invokes `registerVirtualModel.route()` before every LLM turn (`initial`, `continuation`, `retry`) and dispatches the returned `{ model, thinkingLevel }` immediately on that call.
* **How it was tested:**
  1. **Unit tests (`npm test`):** 9/9 passing inside Docker on Pi `1.8.0`, covering policy fail-closed loading, sensitive-path injection resistance, warm-cache hold vs. post-compaction release, engine swapping, retry escalation, and sub-task routing.
  2. **Live Harbor trace verification:** In our SWE-rebench tuning run (`spulec__freezegun-582`), `copperline-route` routed turns 1–4 to `google/gemini-3.1-flash-lite`, detected a failing `pytest` tool result on turn 4, escalated to `google/gemini-4-hydrogen` on turn 5 immediately, achieved `67.4%` cache reads (`241,931 / 358,987` tokens), and passed (`reward = 1.0`).
* **Multi-project key pool (`keys.ts`):** To respect Google's Free Tier 5 RPM per-project cap without modifying routing policy, `GeminiKeyPool` tracks a sliding 60-second window per project key (`GEMINI_API_KEYS`), paces `gemini-4-hydrogen` at 4 RPM, rotates keys on `429`/`503` with `retryDelay` cooldowns, and logs only safe indices (`key_pool:google#1/N`).
