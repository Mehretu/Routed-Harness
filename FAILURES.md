# Failure Analysis & Brier Calibration (`FAILURES.md`)

## 1. Brier Score Against `PREDICTIONS.md`

Scored across all `15` committed held-out trials (`runs/A/`, `runs/B/`, `runs/Best/`, `traces/heldout/`) using Brier's proper scoring rule: $(p - y)^2$.

**Outcome definition rule (applied consistently to all 3 scenarios):** $y = 1$ if and only if the **specific mechanism named in `PREDICTIONS.md`** occurred in any of the 15 held-out trials; $y = 0$ otherwise. Unpredicted failure modes (such as `429` daily/TPM rate-limit ceilings) are cataloged separately in Section 2 rather than conflated into an unrelated mechanism.

| Scenario ID | Predicted Mechanism (`PREDICTIONS.md`) | Predicted $p$ | Observed $y$ | $(p - y)^2$ | Committed Evidence (`runs/`, `traces/heldout/`) |
| --- | --- | :---: | :---: | :---: | --- |
| `s1-openrouter-402-fallback` | OpenRouter HTTP `402` from uncapped `maxTokens` reservation against `is_free_tier: true` | `0.15` | **`0`** | **`0.0225`** | Zero HTTP `402` responses across all 15 trials. `clampOpenRouterRequestPayload` (`pricing.ts`) capped `max_tokens <= 8192` and `policy.json` excluded paid OpenRouter models from Tier 1. *(Note: OpenRouter's `429` `50 req/day` free-tier ceiling did fire in Config B — tracked separately as **F3** below, since it is a quota exhaustion failure rather than an HTTP `402` reservation rejection.)* |
| `s2-policy-floor-silent-downgrade` | Silent protected-path / floor downgrade from schema key mismatch or rule/thinking reset | `0.25` | **`0`** | **`0.0625`** | Zero silent floor or protected-path downgrades across all `86` routed Best turns (`traces/heldout/*.jsonl`). On `copier-org__copier-2646` (turns 15–21), `sensitive_floor:infra-schema-ci` deterministically clamped effort from `low` to `medium`. |
| `s3-usage-fields-v2-mismatch` | Provider usage JSON schema rename breaking cache accounting and causing uncached spend inflation | `0.20` | **`0`** | **`0.0400`** | Zero cache-accounting schema mismatches. Pi `1.10.0` and Harbor `0.28.0` normalized `cacheRead` cleanly for both Google (`58.7%` Best, `64.2%` Config A) and OpenRouter (`90.6%` Config B `copier`). |

- **Mean Brier Score (consistent mechanism-based scoring):** **`0.0417`** (`(0.0225 + 0.0625 + 0.0400) / 3`, well below `0.25`).
- **Calibration reflection:** While our three predicted plugin-bug mechanisms all stayed at `y = 0` (`0.0417` Brier), we **missed the actual dominant failure mode** (`429 RESOURCE_EXHAUSTED` quota ceilings), which truncated `11` of `15` held-out trials. Section 2 maps every observed failure explicitly against `PREDICTIONS.md`.

---

## 2. Observed Failures & Explicit Linkage to `PREDICTIONS.md`

| Failure ID | Observed Failure Mode | Linkage to `PREDICTIONS.md` | Affected Trials | Root Cause & Committed Evidence |
| --- | --- | --- | --- | --- |
| **F1** | **Google Free Tier `20 RPD` cap on `gemini-4-hydrogen`** | **Unpredicted** (outside `s1`–`s3`; blind spot in our pre-run risk model) | 3/5 Config A (`sigma67`, `pyinfra`, `nesquena`); 3/5 Best (`pyinfra` turn 19, `sigma67` turn 14, `nesquena` turn 11) | Google AI Studio enforces `20` requests/day/project on `gemini-4-hydrogen` with multi-hour `retryDelay` (`3,842s`–`10,860s`). Fresh Harbor containers restarted `GeminiKeyPool` at `google#1/4` each trial (`traces/heldout/pyinfra-dev__pyinfra-1679_interface.jsonl`, `sigma67__ytmusicapi-909_interface.jsonl`, `nesquena__hermes-webui-330_interface.jsonl`). |
| **F2** | **Google Free Tier `250k` input TPM cap on `gemini-3.1-flash-lite`** | **Unpredicted** (outside `s1`–`s3`) | 1/5 Best (`copier-org__copier-2646` turn 21) | Six rapid continuations at ~`47k` input tokens each exceeded `250,000` input TPM (`retryDelay: 31s`). `keys.ts` paced RPM rather than sliding-window TPM (`traces/heldout/copier-org__copier-2646.jsonl`). |
| **F3** | **OpenRouter `50 req/day` `:free` exhaustion (`429`)** | **Mentioned as residual basis note in `s1`, distinct from `s1`'s HTTP `402` mechanism** | 4/5 Config B (`olofk`, `pyinfra`, `sigma67`, `nesquena`); `copier` hit `429` on call 55 after passing | `copier-org__copier-2646` consumed all `50` daily free-tier calls (`runs/B/copier-org__copier-2646.result.json`), leaving `0` requests for the other 4 Config B tasks (`runs/B/*.result.json`). |
| **F4** | **Un-fallback'd Tier 3 `429` terminal exit** | **Unpredicted** (outside `s1`–`s3`; retry path only fired on Pi-initiated retries, not terminal `error_finalized`) | 3/5 Best (`pyinfra` turn 19, `sigma67` turn 14, `nesquena` turn 11) | When Tier 3 (`gemini-4-hydrogen`) returned `429` with multi-hour `retryDelay`, the session settled with `error_finalized` instead of falling back within the same turn to Tier 3's `policy.json` fallback (`google/gemini-3.1-flash-lite` at `high`). |
| **F5** | **Container-level Pi version drift (`1.10.0` vs `1.8.0`)** | **Unpredicted** (operational reproducibility gap, no functional breakage) | All 15 Harbor trials | `harbor.agents.installed.pi.Pi` installed `@earendil-works/pi-coding-agent@latest` (`1.10.0`) inside task containers while `Dockerfile` pinned `1.8.0`. |
