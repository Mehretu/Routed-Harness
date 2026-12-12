# Failure Analysis & Brier Calibration (`FAILURES.md`)

## 1. Brier Score Against `PREDICTIONS.md`

Scored over all 15 held-out trials (Config A, Config B, and Best) using Brier's proper scoring rule: $(p - y)^2$.

| Scenario ID | Predicted $p$ | Observed Outcome $y$ | $(p - y)^2$ | Evidence in Held-Out Runs |
| --- | :---: | :---: | :---: | --- |
| `s1-openrouter-402-fallback` | `0.15` | **`1`** *(conservative)* / `0` *(strict `402`-only)* | **`0.7225`** / `0.0225` | `0` HTTP `402` errors occurred (`openRouterMaxTokensCap: 8192` prevented uncapped reservation failures). However, the `PREDICTIONS.md` basis explicitly cited the residual `0.15` risk of hitting OpenRouter's `50 req/day` `:free` ceiling during multi-task batches — and that exact failure (`429 openrouter_free_tier_daily`) fired on call 55 of `copier` (after the passing patch was written) and blocked the remaining 4 Config B trials. We score $y = 1$ conservatively so we do not cherry-pick a lower score. |
| `s2-policy-floor-silent-downgrade` | `0.25` | **`0`** | **`0.0625`** | Zero silent floor or protected-path downgrades across all 86 Best turns. In `copier-org__copier-2646` (turns 15–21), `sensitive_floor:infra-schema-ci` clamped effort from `low` to `medium` deterministically. |
| `s3-usage-fields-v2-mismatch` | `0.20` | **`0`** | **`0.0400`** | Zero cache-accounting schema mismatches. Pi `1.10.0` and Harbor `0.28.0` normalized `cacheRead` accurately for both Google (`58.7%` Best, `64.2%` Config A) and OpenRouter (`90.6%` Config B `copier`). |

- **Mean Brier Score (conservative primary, `s1: y=1`):** **`0.2750`**
- **Mean Brier Score (strict `402`-only, `s1: y=0`):** **`0.0417`**

---

## 2. Observed Failure Modes Not Adequately Priced in `PREDICTIONS.md`

| ID | Failure Mode | Scope | Root Cause & Trace Evidence |
| --- | --- | --- | --- |
| **F1** | **Google Free Tier `20 RPD` cap on `gemini-4-hydrogen`** | 3/5 Config A trials (`sigma67`, `pyinfra`, `nesquena`); 3/5 Best trials (`pyinfra` turn 19, `sigma67` turn 14, `nesquena` turn 11) | Google AI Studio enforces `GenerateRequestsPerDayPerProjectPerModel-FreeTier = 20` on `gemini-4-hydrogen` with multi-hour `retryDelay` (`3,842s`–`10,860s`). Because each Harbor trial starts a fresh Docker container, the key pool restarted at `google#1/4` every trial instead of persisting cooldown state across trials. |
| **F2** | **Google Free Tier `250k` input TPM cap on `gemini-3.1-flash-lite`** | 1/5 Best trials (`copier-org__copier-2646` turn 21) | Six rapid continuations at ~`47k` input tokens each exceeded `GenerateContentInputTokensPerModelPerMinute-FreeTier = 250,000` (`retryDelay: 31s`). Copperline's key pool tracked RPM rotation, not per-minute input token burn (TPM), and Pi exited after error finalization rather than rotating keys and retrying on `429`. |
| **F3** | **OpenRouter `50 req/day` `:free` exhaustion** | 4/5 Config B trials blocked (`olofk`, `pyinfra`, `sigma67`, `nesquena`); `copier` passed on call 55 before hitting `429` | A single long-running task (`copier`, 55 calls, `22m 38s`, `reward = 1.0`) consumed the entire daily free-tier request budget (`X-RateLimit-Limit: 50`), leaving `0` requests for the remaining 4 tasks in the batch. |
| **F4** | **Un-fallback'd Tier 3 `429` terminal exit** | 3/5 Best trials (`pyinfra`, `sigma67`, `nesquena`) | When Tier 3 (`gemini-4-hydrogen`) returned `429 RESOURCE_EXHAUSTED` with a multi-hour `retryDelay`, Copperline logged `error_finalized` and the agent settled instead of falling back within the same turn to `google/gemini-3.1-flash-lite` (`high` thinking) as specified in `policy.json`. |
| **F5** | **Container-level Pi version drift (`1.10.0` vs `1.8.0`)** | All 15 Harbor trials | Harbor's base `Pi` installer runs `npm install -g @earendil-works/pi-coding-agent@latest`, pulling `1.10.0` inside task containers while our local test Dockerfile pinned `1.8.0`. No API breakage occurred, but strict reproducibility requires pinning the version in `harbor_agent.py`. |
