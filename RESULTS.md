# Week 1 Held-Out Evaluation Results (`RESULTS.md`)

Evaluated across all `5` committed held-out tasks in `HELDOUT.md` (`swe-rebench/swe-rebench-leaderboard`) using Harbor `0.28.0` and `harbor_agent:CopperlinePi` (Pi `1.10.0` installed inside Docker task containers). All aggregates below are reproducibly generated from `runs/` and `traces/heldout/` via `python3 scripts/aggregate_results.py`.

## Aggregate Comparison (5 Held-Out Tasks)

| Configuration | Model / Routing | Pass Rate | Input Tokens | Cache Read Tokens | Cache Hit Rate | Output Tokens | Total Spend (USD) | Counterfactual Pinned-A Spend (USD) | Median LLM-Call Latency |
| --- | --- | :---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: |
| **Config A (Pinned Frontier)** | `COPPERLINE_MODE=off` (`google/gemini-4-hydrogen`) | **0/5 (0%)** | 302,129 | 194,081 | 64.2% | 3,885 | `$0.2058` | `$0.2058` | N/A* |
| **Config B (Pinned Economy)** | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` | **1/5 (20%)** | 1,949,476 | 1,766,752 | 90.6% | 12,731 | `$0.0000` | `$0.5021`** | N/A* |
| **Best (Copperline Auto)** | `copperline/auto` (`rules` engine + `policy.json`) | **1/5 (20%)** | 1,311,337 | 770,219 | 58.7% | 23,513 | **`$0.2667`** | **`$1.0458`** (`-74.5%`) | **`2,216.5 ms`** (`n=86` calls) |

*\*Per-turn `durationMs` is logged by Copperline's `TraceStore` (`traces/heldout/*.jsonl`) for Best (`86` routed calls; median `2,216.5 ms`, within the `4,000 ms` SLO). Pinned Config A and Config B Harbor result files only record total task wall-clock execution time (`7.2s`–`363.2s` for A; `1,357.5s` over 55 calls for B on `copier`, ~`24.7s`/call including tool execution).*  
*\*\*Config B's counterfactual pinned-A estimate (`$0.5021`) reflects `copier-org__copier-2646` (the sole Config B trial that executed turns before OpenRouter's `50 req/day` free-tier ceiling fired on call 55).*

## Cost Breakdown & Cost per Passed Task (Cached Input / Uncached Input / Output)

| Configuration | Total Spend Split (Cached / Uncached / Output) | Passed Tasks | Cost / Passed Task — Batch-Amortized (Cached / Uncached / Output) | Cost / Passed Task — Direct on Passing Task (Cached / Uncached / Output) |
| --- | --- | :---: | --- | --- |
| **Config A** | **`$0.2058`** (`$0.0146` / `$0.1621` / `$0.0291`) | `0/5` | **Undefined (`∞`)** — `0` tasks passed | **Undefined (`∞`)** — `0` tasks passed |
| **Config B** | **`$0.0000`** (`$0.0000` / `$0.0000` / `$0.0000`) | `1/5` | **`$0.0000`** (`$0.0000` / `$0.0000` / `$0.0000`) | **`$0.0000`** (`$0.0000` / `$0.0000` / `$0.0000`) |
| **Best** | **`$0.2667`** (`$0.0208` / `$0.2067` / `$0.0393`) | `1/5` | **`$0.2667`** (`$0.0208` / `$0.2067` / `$0.0393`) | **`$0.0321`** (`$0.0034` / `$0.0202` / `$0.0085`) |

- **Uncached input dominates Best's bill (`77.5%`, `$0.2067` of `$0.2667`)** because each mid-trajectory escalation from `flash-lite` to `gemini-4-hydrogen` (`pyinfra` turn 11, `sigma67` turn 13, `nesquena` turn 11) requires a cold prefix rebuild on the new model (provider caches do not transfer across models).

---

## Where Best Is Worse Than Config A

To avoid cherry-picking the counterfactual `-74.5%` figure, Best was explicitly **worse than Config A** on four concrete dimensions in this held-out sweep:

1. **Higher raw total spend across the 5-task batch (`$0.2667` vs `$0.2058`, `+$0.0609`):** Config A aborted on turns 1–2 in 3 of 5 tasks due to Google's `20 RPD` Free Tier cap on `gemini-4-hydrogen`, whereas Best ran `4.34x` more input tokens (`1.31M` vs `302k`) on paid Tier 2/3 rates before hitting quotas.
2. **Lower aggregate prompt cache hit rate (`58.7%` vs `64.2%`, `-5.5 pp`):** Mid-run switches from `gemini-3.1-flash-lite` to `gemini-4-hydrogen` forced cold uncached prefix rebuilds on `gemini-4-hydrogen` (e.g., `sigma67` turn 13 paid `$0.0446` uncached for `29,738` input tokens with `0` cache reads), whereas pinned Config A never broke its prefix by switching models.
3. **Worse cost and latency on `copier-org__copier-2646` (both scored `0.0`):** Best spent **`$0.0823`** and **`217.6s`** (median call latency **`5,246 ms`**, exceeding the `4,000 ms` SLO) before failing on `flash-lite`'s `250k` input TPM cap on turn 21, whereas Config A spent `$0.0668` and `92.3s` (and Config B solved it for `$0.00`).
4. **Higher spend on 4 of 5 failing tasks (`pyinfra`, `copier`, `sigma67`, `nesquena`):** Where neither Config A nor Best solved the task (`reward = 0.0`), Best spent `$0.2347` combined vs `$0.0811` for Config A because Best kept progressing through Tier 2 turns before hitting Tier 3 `429` limits.

---

## Per-Task Breakdown

| Task (`swe-rebench/`) | Config A Reward / Cost / Exec | Config B Reward / Cost / Exec | Best Reward / Cost (Cached / Uncached / Out) / Exec / Median Call Latency | Best Model Mix & Routing Events |
| --- | --- | --- | --- | --- |
| `olofk__fusesoc-776_interface` | `0.0` / `$0.1247` / `363.2s` | `0.0` / `$0.00` / `19.7s` (`429` daily cap) | **`1.0`** / **`$0.0321`** (`$0.0034` / `$0.0202` / `$0.0085`) / **`62.2s`** / **`2,152 ms`** (`21` calls) | 21x `flash-lite` (`0` switches, `62.6%` cache hit, rotated `google#1->#2` on turn 15). **74.3% cheaper and 5.8x faster than Config A.** |
| `pyinfra-dev__pyinfra-1679_interface` | `0.0` / `$0.0051` / `11.2s` | `0.0` / `$0.00` / `19.9s` (`429` daily cap) | `0.0` / `$0.0570` (`$0.0025` / `$0.0493` / `$0.0053`) / `40.9s` / **`1,082 ms`** (`19` calls) | 10x `flash-lite`, 9x `gemini-4-hydrogen` (`1` switch on turn 11: `toolErrorStreak=2`; warm-cache hysteresis holds on turns 14–19; turn 19 hit `429` RPD cap). |
| `copier-org__copier-2646` | `0.0` / `$0.0668` / `92.3s` | **`1.0`** / `$0.00` / `1,357.5s` (55 calls, `90.6%` cache hit; `429` on call 55) | `0.0` / `$0.0823` (`$0.0069` / `$0.0658` / `$0.0097`) / `217.6s` / **`5,246 ms`** (`21` calls) | 21x `flash-lite` (`0` switches, `51.0%` cache hit; `sensitive_floor:infra-schema-ci` clamped effort `low->medium` on turns 15–21; turn 21 hit `429` 250k input TPM cap). |
| `sigma67__ytmusicapi-909_interface` | `0.0` / `$0.0000` / `7.2s` (`429` RPD cap) | `0.0` / `$0.00` / `20.4s` (`429` daily cap) | `0.0` / `$0.0736` (`$0.0041` / `$0.0588` / `$0.0107`) / `59.8s` / **`3,266 ms`** (`14` calls) | 12x `flash-lite`, 2x `gemini-4-hydrogen` (`1` switch on turn 13: `recentTestFailure=true`; turn 14 hit `429` RPD cap). |
| `nesquena__hermes-webui-330_interface` | `0.0` / `$0.0091` / `23.3s` | `0.0` / `$0.00` / `20.0s` (`429` daily cap) | `0.0` / `$0.0218` (`$0.0040` / `$0.0127` / `$0.0051`) / `28.7s` / **`2,014 ms`** (`11` calls) | 10x `flash-lite`, 1x `gemini-4-hydrogen` (`1` switch on turn 11: `recentTestFailure=true`; turn 11 hit `429` RPD cap). |

---

## Routing Telemetry & Verified Stay-vs-Switch Economics (Best — `traces/heldout/`)

- **Total LLM turns routed:** `86` (`74` on `google/gemini-3.1-flash-lite` [86.0%], `12` on `google/gemini-4-hydrogen` [14.0%]).
- **Median LLM-call latency:** **`2,216.5 ms`** across all `86` finalized turns (`4` of `5` tasks met the `4,000 ms` SLO; `copier` exceeded it at `5,246 ms`).
- **Live tier escalations:** `3` (`pyinfra` turn 11 on `toolErrorStreak=2`; `sigma67` turn 13 and `nesquena` turn 11 on `recentTestFailure=true`).
  - *Concrete switch economics check (`sigma67` turn 13, `traces/heldout/sigma67__ytmusicapi-909_interface.jsonl`):* `prefixTokensEst = 38,563`, `flash-lite` cache warm (`age = 4.1s <= 250s` margin). `compareStayVsSwitch` estimated `stayCostUsd = $0.00559` vs `switchCostUsd = $0.07713` over the 3-turn horizon (`$0.0623` cold turn 1 + `2` warm turns). Because `recentTestFailure=true` forced escalation, policy overrode hysteresis and switched to `gemini-4-hydrogen`; actual turn-13 usage was `29,738` uncached input tokens, `0` cache reads, `36` output tokens (`$0.04488` actual vs `$0.0623` estimated cold turn 1, confirming the uncached rebuild penalty).
- **Warm-cache hysteresis holds:** `6` consecutive turns on `pyinfra` (turns 14–19, `traces/heldout/pyinfra-dev__pyinfra-1679_interface.jsonl`). On turn 14 (`prefixTokensEst = 6,098`, cache age `1.7s <= 250s`), `rulesEngine` proposed stepping down from `gemini-4-hydrogen` to `flash-lite` (`low`) after 2 clean turns; `hysteresis_hold_warm_cache_continuation` kept `gemini-4-hydrogen` (`stay = $0.01487`), and actual usage recorded `3,713` `cacheRead` tokens (`62.4%` cached input at `$0.00028` vs `$0.00335` uncached).
- **Sensitive-path floor enforcements:** `7` consecutive turns on `copier` (turns 15–21, `sensitive_floor:infra-schema-ci` after reading `pyproject.toml`).
- **Sub-task invocations (`copperline_subtask`):** `0` across all 5 held-out tasks (Level 2 sub-task routing verified separately in `traces/advisor-subtask-smoke/`).

## Committed Artifact Locations

- **Aggregation script:** `scripts/aggregate_results.py`
- **Config A results:** `runs/A/*.result.json`
- **Config B results:** `runs/B/*.result.json`
- **Best results & receipts:** `runs/Best/*.result.json`, `runs/Best/*.receipt.json`
- **Held-out JSONL decision traces:** `traces/heldout/*.jsonl`
