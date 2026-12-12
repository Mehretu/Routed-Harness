# Week 1 Engineering Memo — Copperline Routed Harness (`MEMO.md`)

**To:** Copperline Engineering Leadership & Evaluation Review  
**From:** Mehretu Abreham  
**Date:** December 12, 2026  
**Subject:** Should Copperline Enable `copperline/auto` Routing? — Recommendation & Held-Out Evidence

## Recommendation: Do Not Enable Org-Wide Yet (Gate Behind 3 Fixes + Paid Quotas)

**Copperline should NOT enable `copperline/auto` as the default router for all 220 engineers yet.** Keep it **opt-in / shadow-gated** (with `/route off` pinning to `google/gemini-4-hydrogen` available on every session) until three concrete blockers are fixed and re-evaluated on billed API tiers.

**Why (directly from `RESULTS.md`):**
- **Reliability is not yet production-ready (`1/5` pass rate):** `Best` solved only **`1/5` (20%)** held-out SWE-rebench tasks (`olofk__fusesoc-776_interface`), tying free Config B (`1/5`) and beating quota-truncated Config A (`0/5`). Four of five Best trials aborted on provider `429` limits (`3` on Google's `20 RPD` Tier 3 cap right after escalation; `1` on Google's `250k` input TPM cap on `flash-lite`).
- **Unit economics are promising, but raw batch cost was higher than Config A:** On equal token volume (`1.31M` input tokens), Best cut counterfactual spend by **`74.5%`** (`$0.2667` actual vs `$1.0458` estimated pinned-A) at a **`2,216.5 ms`** median LLM-call latency (`n = 86` calls, well inside the `4,000 ms` SLO), and solved `olofk` **`74.3%` cheaper** (`$0.0321` vs `$0.1247`) and **`5.8x` faster** (`62.2s` vs `363.2s`) than Config A. However, batch-amortized cost per passed task was **`$0.2667`** (`$0.0208` cached / `$0.2067` uncached / `$0.0393` output), raw 5-task spend exceeded Config A (`$0.2667` vs `$0.2058`), and Best's cache hit rate was `5.5 pp` lower (`58.7%` vs `64.2%`) due to cold prefix rebuilds after mid-session switches.

Enabling routing org-wide before fixing `429` fallback and TPM pacing would expose engineers to avoidable mid-session aborts without proving an un-truncated pass-rate parity against pinned Config A.

---

## What Worked in Live Held-Out Runs

1. **Fail-closed policy & floor enforcement (`s2` = `0`):** `policy.ts` deterministically enforced `policy.json` on all `86` Best turns with zero silent floor downgrades. Reading `pyproject.toml` on `copier-org__copier-2646` triggered `sensitive_floor:infra-schema-ci` on turns 15–21 and held thinking effort at `medium` despite continuation rules suggesting `low`.
2. **Warm-cache continuation hysteresis:** On `pyinfra-dev__pyinfra-1679_interface` (turns 14–19), after escalating to Tier 3 on turn 11 (`toolErrorStreak=2`), `hysteresis_hold_warm_cache_continuation` kept `gemini-4-hydrogen` warm (`3,713`–`9,098` `cacheRead` tokens/turn) instead of thrashing back to Tier 2 and paying a cold prefix rebuild.
3. **Reactive mid-trajectory escalation:** Live run signals escalated from Tier 2 to Tier 3 on `pyinfra` (turn 11, `toolErrorStreak=2`), `sigma67` (turn 13, `recentTestFailure`), and `nesquena` (turn 11, `recentTestFailure`).
4. **Transparent engineer controls & accurate cache accounting (`s3` = `0`):** `/route`, `/route off`, `/route engine <rules|advisor>`, and `/route receipt` (with an explicit `[ESTIMATE]` pinned-A baseline) worked cleanly alongside end-to-end `cacheRead` tracking (`58.7%` Best, `64.2%` Config A, `90.6%` Config B).

## What Must Be Fixed Before Rollout (Go / No-Go Gates)

| Gate | Failure Observed (`FAILURES.md`) | Required Engineering Change |
| --- | --- | --- |
| **1. In-turn `429` fallback** | **F1 / F4:** 3/5 Best trials terminated (`error_finalized`) when Tier 3 hit `429` instead of falling back to Tier 2 (`high`). | Intercept `429`/`5xx` in `index.ts`/`keys.ts`, cool down the exhausted `(model, key)` for `retryDelay`, and fall back in-turn to `google/gemini-3.1-flash-lite` (`high`). |
| **2. TPM-aware key pacing** | **F2:** `copier` aborted on turn 21 (`250k` input TPM cap on `flash-lite`, `5,246 ms` median latency). | Track sliding-window input TPM per key in `keys.ts`, rotate proactively below `200k` TPM, and shard initial key index across containers. |
| **3. Billed-tier benchmark & Pi pin** | **F1 / F3 / F5:** Free Tier caps truncated 11/15 trials; Harbor installed Pi `1.10.0` vs local `1.8.0`. | Re-run the 5-task (and expanded) SWE-rebench suite on paid API quotas with Pi pinned in `harbor_agent.py`. **Ship default-on only if Best matches Config A's pass rate within `<= 2 pp` while cutting realized cost per passed task by `>= 30%`.** |
