# Copperline Routed Harness (`copperline-route`)

A cache-aware, policy-driven model and reasoning-effort router plugin for the Pi coding agent, built for Copperline's SWE-rebench evaluation.

## Pinned Platform

| Component | Version / Identifier |
| :--- | :--- |
| **Pi coding agent** | `@earendil-works/pi-coding-agent@1.8.0` |
| **Harbor** | `0.28.0` |
| **Harbor agent adapter** | `harbor_agent:CopperlinePi` (wraps `harbor.agents.installed.pi.Pi`) |
| **Plugin** | `extensions/copperline-route` (`copperline/auto` virtual model + `copperline_subtask` tool) |
| **Policy** | `policy.json` (`v1.0.0`, documented in `POLICY.md`) |

## Install into Pinned Pi (1.8.0)

```bash
npm install -g @earendil-works/pi-coding-agent@1.8.0 && \
  mkdir -p "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions" && \
  cp -r extensions/copperline-route "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/copperline-route" && \
  cp policy.json "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/copperline-route/policy.json"
```

## Run Through Harbor on Held-Out Task IDs

Export API keys in your host shell (never commit keys to the repository):

```bash
export PYTHONPATH="$PWD:${PYTHONPATH:-}"
export GEMINI_API_KEYS="proj1_key,proj2_key,proj3_key"   # separate Google AI Studio projects
export OPENROUTER_API_KEY="your_openrouter_key"
```

Run any configuration on the task IDs in `HELDOUT.md` with one command:

```bash
# Best (Copperline Auto, rules engine)
PYTHONPATH="$PWD" harbor run \
  -d swe-rebench/swe-rebench-leaderboard \
  $(grep -oE 'swe-rebench/[A-Za-z0-9._-]+' HELDOUT.md | sed 's/^/-i /') \
  --agent harbor_agent:CopperlinePi \
  -m copperline/auto \
  --n-concurrent 1
```

* **Config A (pinned frontier baseline):** prefix the same command with `COPPERLINE_MODE=off`.
* **Config B (pinned economy baseline):** replace `-m copperline/auto` with `-m openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`.
* **Swap decision engine without editing policy:** prefix with `COPPERLINE_ENGINE=advisor` (default: `rules`).

## Engineer Controls (`/route`)

* `/route` — show current mode, engine, live signals, and the last 5 routing decisions.
* `/route off` — disable routing and pin to Config A (`google/gemini-4-hydrogen`, `medium`).
* `/route on` — re-enable automatic routing.
* `/route engine rules|advisor` — swap decision engines at runtime without modifying `policy.json`.
* `/route receipt` — display model mix, cache hit rate, actual cost, and estimated Config A cost.

## Unit Tests

```bash
npm test
```

## Attribution & Code Ownership

* **Upstream / Reference:** Built against the `@earendil-works/pi-coding-agent@1.8.0` extension API (`registerVirtualModel`, `registerTool`, `before_provider_request`, `session_compact`) and `harbor==0.28.0` (`harbor.agents.installed.pi.Pi`). Architectural inspiration for Pi extension structure was reviewed from `pi-jev-router` (MIT), though no code was copied verbatim.
* **Authored for this repository:** All files under `extensions/copperline-route/` (`index.ts`, `policy.ts`, `pricing.ts`, `signals.ts`, `subtask.ts`, `trace.ts`, `keys.ts`, `types.ts`, `engines/rules.ts`, `engines/advisor.ts`), `policy.json`, `harbor_agent.py`, `tests/`, and all evaluation/policy/design documents.
