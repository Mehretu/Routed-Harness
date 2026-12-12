# Week 1 Engineering Memo — Copperline Routed Harness (`MEMO.md`)

**To:** Engineering & Evaluation Review  
**From:** Mehret Abreham  
**Date:** December 12, 2026  
**Subject:** Copperline Pi Routing Extension — Held-Out SWE-rebench Results & Production Readiness Assessment

## Executive Summary

We built and evaluated **Copperline**, a policy-enforced model routing extension for Pi (`@earendil-works/pi-coding-agent`) running inside Harbor `0.28.0` across 5 held-out SWE-rebench tasks (`HELDOUT.md`). Against two pinned baselines — **Config A** (`google/gemini-4-hydrogen`, `0/5` pass) and **Config B** (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`, `1/5` pass, solving `copier-org__copier-2646` in `22m 38s` at `$0.00`) — **Copperline Auto (`Best`)** achieved **`1/5` pass** (`olofk__fusesoc-776_interface`), cutting spend on that task by **74.3%** (`$0.0321` vs `$0.1247`) and runtime by **5.8x** (`62.2s` vs `363.2s`) relative to Config A. Across all 5 tasks, Copperline executed **4.34x more token volume** than Config A (`1.31M` vs `302k` input tokens) at an estimated **74.5% counterfactual cost reduction** (`$0.2667` actual vs `$1.0458` pinned-A equivalent) while preserving a **58.7%** prompt cache hit rate.

## What Worked in Live Docker Runs

1. **Decoupled policy enforcement held fail-closed:** `policy.ts` deterministically enforced `policy.json` on every turn with **zero** silent floor downgrades (`s2` = 0). On `copier-org__copier-2646`, reading `pyproject.toml` triggered `sensitive_floor:infra-schema-ci` on turns 15–21 and held thinking effort at `medium` despite continuation rules requesting `low`.
2. **Cache-aware hysteresis prevented thrashing:** On `pyinfra-dev__pyinfra-1679_interface`, after escalating to Tier 3 on turn 11 (`toolErrorStreak=2`), Copperline logged `hysteresis_hold_warm_cache_continuation` for 6 consecutive turns (14–19) instead of breaking the warm `gemini-4-hydrogen` prefix cache prematurely.
3. **Live signal escalation fired on real failures:** Copperline escalated from Tier 2 to Tier 3 on `pyinfra` (turn 11, repeated tool errors), `sigma67` (turn 13, failing pytest), and `nesquena` (turn 11, failing pytest) — demonstrating reactive mid-trajectory routing without manual intervention.
4. **End-to-end cache accounting stayed accurate:** Both Google and OpenRouter reported `cacheRead` cleanly through Pi `1.10.0` into Harbor `0.28.0` (`58.7%`–`90.6%` hit rates, zero `s3` schema inflation).

## What Broke (and Why)

The dominant failure mode across all 15 trials was **not** routing logic or prompt-cache invalidation, but **Free Tier quota exhaustion** (`429 RESOURCE_EXHAUSTED`):

- **Google `20 RPD` cap on `gemini-4-hydrogen`** aborted 3/5 Config A trials and 3/5 Best trials right after Tier 3 escalation, because containers restarted at `google#1/4` and Copperline did not fall back in-turn to `gemini-3.1-flash-lite` (`high`) on `429`.
- **Google `250k` input TPM cap on `gemini-3.1-flash-lite`** halted `copier-org__copier-2646` on turn 21 after six fast ~47k-token turns, exposing that our key pool paced RPM rather than TPM (whereas Config B ran 55 slower turns on `copier` and solved it).
- **OpenRouter `50 RPD` `:free` cap** was consumed by `copier` (55 calls, `22m 38s`), blocking the remaining 4 Config B tasks.

## Recommendation

Do **not** ship Free Tier keys for multi-task evaluation batches. Before Week 2 benchmarking, prioritize three concrete fixes in `extensions/copperline-route/`: (1) **in-turn `429` fallback** from Tier 3 to Tier 2 (`high`) when all Tier 3 keys are quota-exhausted, (2) **sliding-window TPM tracking** and non-zero initial key-pool sharding across containers, and (3) **explicit Pi version pinning** in `harbor_agent.py`. With those three guards in place on billed API quotas, the routing architecture itself is ready for larger SWE-rebench sweeps.
