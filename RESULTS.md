# Week 1 Held-Out Evaluation Results (`RESULTS.md`)

Evaluated across all `5` committed held-out tasks in `HELDOUT.md` (`swe-rebench/swe-rebench-leaderboard`) using Harbor `0.28.0` and `harbor_agent:CopperlinePi` (Pi `1.10.0` installed inside Docker task containers).

## Aggregate Comparison (5 Held-Out Tasks)

| Configuration | Model / Routing | Pass Rate | Input Tokens | Cache Read Tokens | Cache Hit Rate | Output Tokens | Actual Reference Spend (USD) | Counterfactual Pinned-A Spend (USD) |
| --- | --- | :---: | ---: | ---: | :---: | ---: | ---: | ---: |
| **Config A (Pinned Frontier)** | `COPPERLINE_MODE=off` (`google/gemini-4-hydrogen`) | **0/5 (0%)** | 302,129 | 194,081 | 64.2% | 3,885 | `$0.2058` | `$0.2058` |
| **Config B (Pinned Economy)** | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` | **0/5 (0%)** | 1,795,640 | 1,635,232 | 91.1% | 11,679 | `$0.0000` | `$0.4508`* |
| **Best (Copperline Auto)** | `copperline/auto` (`rules` engine + `policy.json`) | **1/5 (20%)** | 1,311,337 | 770,219 | 58.7% | 23,513 | **`$0.2667`** | **`$1.0458`** (`-74.5%`) |

*\*Config B's counterfactual pinned-A estimate (`$0.4508`) reflects only `copier-org__copier-2646` (the sole Config B trial that executed turns before OpenRouter's `50 req/day` free-tier ceiling was hit).*

> **Important interpretation note on raw spend:** Config A's raw spend (`$0.2058`) is lower than Best's (`$0.2667`) **only** because Config A aborted on turn 1–2 in 3 of 5 tasks (`0`–`5.5k` tokens) due to Google's `20 RPD` Free Tier cap on `gemini-4-hydrogen`. Best executed **4.34x more input tokens** (`1.31M` vs `302k`) across all 5 tasks and achieved the only passing solution (`olofk__fusesoc-776_interface`). On equal token volume, Best's receipts show a **74.5% cost reduction** (`$0.2667` vs `$1.0458` estimated pinned-A equivalent).

---

## Per-Task Breakdown

| Task (`swe-rebench/`) | Config A Reward / Cost / Exec | Config B Reward / Cost / Exec | Best Reward / Cost / Exec | Best Model Mix & Routing Events |
| --- | --- | --- | --- | --- |
| `olofk__fusesoc-776_interface` | `0.0` / `$0.1247` / `363.2s` | `0.0` / `$0.00` / `19.5s` (`429` daily cap) | **`1.0`** / **`$0.0321`** / **`62.2s`** | 21x `flash-lite` (`0` switches, `62.6%` cache hit, rotated `google#1->#2` on turn 15). **74.3% cheaper and 5.8x faster than Config A.** |
| `pyinfra-dev__pyinfra-1679_interface` | `0.0` / `$0.0051` / `11.2s` | `0.0` / `$0.00` / `19.7s` (`429` daily cap) | `0.0` / `$0.0570` / `40.9s` | 10x `flash-lite`, 9x `gemini-4-hydrogen` (`1` switch on turn 11: `toolErrorStreak=2`; warm-cache hysteresis holds on turns 14–19; turn 19 hit `429` RPD cap). |
| `copier-org__copier-2646` | `0.0` / `$0.0668` / `92.3s` | `0.0` / `$0.00` / `807.3s` (54 calls, `429` daily cap) | `0.0` / `$0.0823` / `217.6s` | 21x `flash-lite` (`0` switches, `51.0%` cache hit; `sensitive_floor:infra-schema-ci` clamped effort `low->medium` on turns 15–21; turn 21 hit `429` 250k input TPM cap). |
| `sigma67__ytmusicapi-909_interface` | `0.0` / `$0.0000` / `7.2s` (`429` RPD cap) | `0.0` / `$0.00` / `19.8s` (`429` daily cap) | `0.0` / `$0.0736` / `59.8s` | 12x `flash-lite`, 2x `gemini-4-hydrogen` (`1` switch on turn 13: `recentTestFailure=true`; turn 14 hit `429` RPD cap). |
| `nesquena__hermes-webui-330_interface` | `0.0` / `$0.0091` / `23.3s` | `0.0` / `$0.00` / `19.9s` (`429` daily cap) | `0.0` / `$0.0218` / `28.7s` | 10x `flash-lite`, 1x `gemini-4-hydrogen` (`1` switch on turn 11: `recentTestFailure=true`; turn 11 hit `429` RPD cap). |

---

## Routing Telemetry Summary (Best — `traces/heldout/`)

- **Total LLM turns routed:** `86` (`74` on `google/gemini-3.1-flash-lite` [86.0%], `12` on `google/gemini-4-hydrogen` [14.0%]).
- **Live tier escalations:** `3` (`pyinfra` turn 11 on `toolErrorStreak=2`; `sigma67` turn 13 and `nesquena` turn 11 on `recentTestFailure=true`).
- **Warm-cache hysteresis holds:** `6` consecutive turns on `pyinfra` (turns 14–19), preventing mid-loop downgrade thrashing while prefix cache was warm.
- **Sensitive-path floor enforcements:** `7` consecutive turns on `copier` (turns 15–21, `sensitive_floor:infra-schema-ci` after reading `pyproject.toml`).
- **Sub-task invocations (`copperline_subtask`):** `0` across all 5 held-out tasks (agents opted for direct `read`/`bash` calls; Level 2 sub-task routing was verified separately in `traces/advisor-subtask-smoke/`).

## Artifact Locations

- **Config A results:** `runs/A/*.result.json` (job `2026-12-12__06-51-08`)
- **Config B results:** `runs/B/*.result.json` (job `2026-12-12__10-20-46`)
- **Best results & receipts:** `runs/Best/*.result.json`, `runs/Best/*.receipt.json` (jobs `2026-12-12__08-27-18` and `2026-12-12__09-42-49`)
- **Held-out JSONL decision traces:** `traces/heldout/*.jsonl`
