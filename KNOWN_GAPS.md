# Known Gaps & Engineering Next Steps (`KNOWN_GAPS.md`)

1. **No in-turn fallback on `429 RESOURCE_EXHAUSTED` (Highest Priority)**
   - **Observed:** When `gemini-4-hydrogen` returned `429` with a multi-hour `retryDelay` (`pyinfra` turn 19, `sigma67` turn 14, `nesquena` turn 11), the session terminated with `error_finalized` instead of retrying on `policy.json`'s Tier 3 fallback (`google/gemini-3.1-flash-lite` at `high` thinking).
   - **Fix:** Intercept `429`/`5xx` in the extension retry/fallback path, mark the `(provider, model, keyIndex)` tuple cooled down for `retryDelay`, rotate to the next healthy key, and if all keys for Tier 3 are exhausted, immediately fall back to Tier 2 (`high`) within the same turn.

2. **Key-pool pacing tracks RPM, not input TPM, and resets per container**
   - **Observed:** `copier-org__copier-2646` hit Google's `250,000` input TPM limit on `gemini-3.1-flash-lite` (turn 21) after 6 fast turns at ~`47k` tokens each. Separately, each Harbor container started at `google#1/4`, repeatedly hammering the already-exhausted first key.
   - **Fix:** Track sliding-window input TPM per key in `keyPool.ts`, rotate keys proactively before approaching `200k` TPM, and seed initial key index via hash/timestamp or a mounted shared state file in multi-trial Harbor batches.

3. **Zero `copperline_subtask` adoption on held-out tasks**
   - **Observed:** `subtaskCalls: 0` across all 5 held-out Best runs, even on large-repo exploration (`copier` grew to `53k` prefix tokens).
   - **Fix:** Add an automatic context-bloat trigger or stronger system-prompt guidance (e.g. when `prefixTokensEst > 25k` and exploring unfamiliar files) so Level 2 sub-task delegation activates organically.

4. **Free Tier daily request ceilings distort batch benchmarks**
   - **Observed:** Google's `20 RPD` cap on `gemini-4-hydrogen` and OpenRouter's `50 RPD` cap on `:free` models truncated 11 of 15 held-out trials before the agent could finish.
   - **Fix:** Run full multi-task SWE-rebench evaluations on paid/billed API tiers (or higher-quota accounts) to measure true pass-rate delta without quota truncation.

5. **Harbor container Pi version not pinned (`1.10.0` vs `1.8.0`)**
   - **Observed:** `harbor.agents.installed.pi.Pi` installs `@earendil-works/pi-coding-agent@latest` (`1.10.0`), drifting from our local `1.8.0` Dockerfile.
   - **Fix:** Override the install version in `harbor_agent.py` to pin `@earendil-works/pi-coding-agent@1.8.0` (or bump `Dockerfile` and docs to `1.10.0`) for strict 1:1 reproducibility.
