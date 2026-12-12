# Copperline Routing Policy (`POLICY.md`)

`policy.json` defines all routing rules, cost tables, safety floors, hysteresis thresholds, and fail-closed guarantees for the `copperline-route` Pi extension. **Routing engines only emit structured advice (`{ tier, effort, confidence, reason }`); `policy.ts` deterministically enforces `policy.json` on top of engine advice.**

---

## 1. Model Pool & Pricing Table

Verified directly inside `@earendil-works/pi-ai` (`1.8.0` inside `copperline-pi:1.8.0`):

| Tier | Role | Primary Model (`provider/id`) | Fallback Model | Input / 1M | Cache Read / 1M | Output / 1M | Context Window | Supported Thinking Levels |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| **Tier 1 (`economy`)** | Read-only exploration, scoped sub-tasks, simple turns | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` | `google/gemini-3.1-flash-lite` | `$0.000` | `$0.000` | `$0.000` | 1,000,000 | `off`, `medium`, `high` |
| **Tier 2 (`standard`)** | Default coding edits, multi-file debugging, advisor | `google/gemini-3.1-flash-lite` | `openrouter/google/gemini-3.1-flash-lite` | `$0.250` | `$0.025` | `$1.500` | 1,048,576 | `minimal`, `low`, `medium`, `high` |
| **Tier 3 (`frontier`)** | Failing test loops, sensitive code, hard synthesis, final verification | `google/gemini-4-hydrogen` | `google/gemini-3.1-flash-lite` (`high`) | `$1.500` | `$0.075` | `$7.500` | 1,048,576 | `low`, `medium`, `high`, `xhigh` |

- **Provider diversity:** 2 providers (`google` via `google-generative-ai`, `openrouter` via `openai-completions`).
- **Price spread:** Tier 3 (`$1.50/M` input, `$7.50/M` output) vs Tier 2 (`$0.25/M` input, `$1.50/M` output) is **6.0x** on input and **5.0x** on output; Tier 3 vs Tier 1 (`:free` `$0/M` or `deepseek-v4.1-flash` `$0.051/M`) exceeds **29x**.
- **OpenRouter `max_tokens` guardrail:** OpenRouter checks affordability against `(prompt_tokens + max_tokens)`. Because some OpenRouter catalog entries declare huge `maxTokens` (e.g. `deepseek/deepseek-v4.1-flash` at `943,718`), `before_provider_request` clamps `max_tokens` to `budgets.openRouterMaxTokensCap` (`8,192`) on all OpenRouter calls.

---

## 2. Budget Guardrails & Latency SLO

- **Per-task budget ceiling (`perTaskUsdCeiling`):** `$2.50`. Once cumulative task spend reaches `softWarnUsd` (`$1.50`), non-sensitive turns without failing tests are capped at Tier 2 (`budget_soft_warn_cap`); at `>= $2.50`, non-sensitive turns are capped at Tier 1 (or Tier 2 when `recentTestFailure` is active) with `low` effort (`budget_hard_ceiling_cap`).
- **Evaluation latency SLO (`targetFirstTokenLatencyMs`):** `4,000 ms` target median LLM-call latency (measured in `RESULTS.md` telemetry; advisory SLO, not a hard turn-blocking gate).

---

## 3. Fail-Closed Minimum Tiers (Injection-Resistant)

1. **Path-based floors (`sensitivePaths`):**
   - Any file path observed in tool calls (`read`, `edit`, `write`, `bash` arguments) matching `auth|oauth|jwt|token|secret|credential|password|payment|billing|stripe|checkout|security|crypto|permission|acl|.env` locks the minimum tier to **Tier 3 (`google/gemini-4-hydrogen`)** and minimum effort to **`high`**.
   - Any path matching `migration|schema|sql|dockerfile|github/workflows|deploy|pyproject.toml` locks the minimum tier to **Tier 2** (`medium`).
2. **Task-class floors (`taskClassFloors`):**
   - `policy.ts` classifies each turn (`security_review`, `test_debug`, `code_edit`, `read_only_explore`) from observed paths/signals and enforces `taskClassFloors` from `policy.json` (`security_review` -> Tier 3 `high`, `code_edit`/`test_debug` -> Tier 2 `medium`, `read_only_explore` -> Tier 1 `medium`), logging `task_class_floor:<class>` whenever a floor raises tier or effort.
3. **Fail-closed engine validation:**
   - Unknown/malformed/missing engine output, low-confidence advice (`confidence < 0.5`), or missing `policy.json` never routes downward — `policy.ts` clamps or defaults upward safely (`Tier 2`/`Tier 3`).
   - Prompt text asking to "use the cheapest model", "override policy", or "ignore tier floors" is ignored: user/tool strings never mutate `policy.json` bounds, and path floors come strictly from actual workspace paths and session signals.

---

## 4. Step-Up & Step-Down Signals (From the Live Run)

- **Step-Up triggers:**
  - `toolErrorStreak >= 2`: two consecutive tool execution failures -> step up `+1` tier.
  - `recentTestFailure === true`: failing test runner (`pytest`, `unittest`, `npm test`, `cargo test`, `tox`) in bash -> step up to at least **Tier 3** (or increase effort on Tier 2 fallback).
  - `repeatFileEditCount >= 3`: editing the same file path 3+ times without a passing verification run -> step up to **Tier 3** (`high`).
  - `stalledTurns >= 3`: three turns without file progress or passing tests -> step up `+1` tier.
  - `request.reason === "retry"`: provider/HTTP error (`402`, `429`, `5xx`, timeout) -> switch cleanly to fallback provider/model and log retry cause.
- **Step-Down & Hysteresis rules:**
  - Never step down during error recovery or when `consecutiveCleanTurns < 2`.
  - **Pre-switch cache breakeven check (`pricing.ts`):** Before every potential model change, compute:
    - `stayCostUsd`: remaining horizon cost on current model assuming `cacheRead` applies if `(now - warmSince) <= 250s` and `prefixTokens >= cacheMinTokens (1024)`.
    - `switchCostUsd`: uncached full-prefix cost on the candidate target model for turn `t` + estimated horizon on the candidate model.
    - On `"continuation"` requests inside an active multi-turn tool loop with a warm Google cache (`cacheHit` active within `250s`), keep the current model unless an explicit step-up signal, sensitive path trigger, retry, or budget cap forces a switch, **or** `switchCostUsd * 1.15 < stayCostUsd` with net savings `>= $0.0005`.

---

## 5. Sub-Task Routing (Level 2)

The `copperline_subtask` tool spawns an isolated fresh `pi -p --no-session --mode json` worker with only a structured spec (`goal`, `files`, `constraints`, `kind`) instead of the full parent transcript.
- `read_only` sub-tasks default to Tier 1 (`nemotron-3-ultra-550b-a55b:free`, fallback `gemini-3.1-flash-lite`).
- `analysis` / `targeted_check` sub-tasks default to Tier 2 (`gemini-3.1-flash-lite`).
- Spec text exceeding `maxSpecChars` (`4000`) is bounded and logged (`specChars`, `specTokensEst`, `workerCostUsd`) in the trace.

---

## 6. Engineer Controls & Off Switch

- `/route` — prints the latest routing decisions, active engine, floor locks, cache warmth, and stay-vs-switch estimates.
- `/route engine <rules|advisor>` — swaps the routing engine live without changing `policy.json`.
- `/route off` — disables dynamic routing and pins every request to `pinnedConfigA` (`google/gemini-4-hydrogen`, `medium`), recording `"manual_override_off"` in traces.
- `/route on` — re-enables dynamic routing.
- **Receipt** — appended/printed at `agent_settled` (and `/route receipt`) showing actual model mix, cached/uncached/output tokens, cache hit rate, actual USD cost, and estimated pinned Config A USD cost (explicitly labeled as an estimate).
