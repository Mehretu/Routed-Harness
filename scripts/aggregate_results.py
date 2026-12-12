#!/usr/bin/env python3
"""Reproducible aggregator for held-out SWE-rebench runs and per-call timing traces (A, B, Best)."""

from __future__ import annotations

import glob
import json
import statistics
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
POLICY = json.loads((ROOT / "policy.json").read_text())
MODELS = POLICY["models"]


def split_cost(model_key: str, uncached: int, cache_read: int, out: int) -> dict[str, float]:
    spec = MODELS[model_key]
    cached_usd = (cache_read / 1_000_000) * spec["cacheReadPer1M"]
    uncached_usd = (uncached / 1_000_000) * spec["inputPer1M"]
    output_usd = (out / 1_000_000) * spec["outputPer1M"]
    return {
        "cached_input_usd": cached_usd,
        "uncached_input_usd": uncached_usd,
        "output_usd": output_usd,
        "total_usd": cached_usd + uncached_usd + output_usd,
    }


def load_trace_durations(trace_path: Path) -> tuple[list[float], list[float]]:
    """Return (all_durations_ms, non_error_durations_ms) from a JSONL trace file."""
    all_durs: list[float] = []
    ok_durs: list[float] = []
    if not trace_path.exists():
        return all_durs, ok_durs
    for line in trace_path.read_text().splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        dur = rec.get("durationMs")
        if dur is None:
            continue
        dur_f = float(dur)
        all_durs.append(dur_f)
        is_err = bool(rec.get("errorMessage")) or str(rec.get("outcome", "")).startswith("error") or rec.get("stopReason") == "error"
        if not is_err:
            ok_durs.append(dur_f)
    return all_durs, ok_durs


def summarize_pinned(cfg: str, model_key: str) -> dict:
    rows = []
    tot = {"cached_input_usd": 0.0, "uncached_input_usd": 0.0, "output_usd": 0.0, "total_usd": 0.0}
    passed_cost = {"cached_input_usd": 0.0, "uncached_input_usd": 0.0, "output_usd": 0.0, "total_usd": 0.0}
    all_durations_ms: list[float] = []
    ok_durations_ms: list[float] = []
    passed = 0
    in_tok = cache_tok = out_tok = 0
    for p in sorted(glob.glob(str(ROOT / "runs" / cfg / "*.result.json"))):
        d = json.loads(Path(p).read_text())
        task = Path(p).name.replace(".result.json", "")
        reward = float(d.get("verifier_result", {}).get("rewards", {}).get("reward", 0.0))
        ar = d.get("agent_result") or {}
        inp = int(ar.get("n_input_tokens") or 0)
        cr = int(ar.get("n_cache_tokens") or 0)
        out = int(ar.get("n_output_tokens") or 0)
        uncached = max(0, inp - cr)
        cost = split_cost(model_key, uncached, cr, out)
        durs, ok_d = load_trace_durations(ROOT / "traces" / cfg / f"{task}.jsonl")
        all_durations_ms.extend(durs)
        ok_durations_ms.extend(ok_d)
        in_tok += inp
        cache_tok += cr
        out_tok += out
        for k in tot:
            tot[k] += cost[k]
        if reward == 1.0:
            passed += 1
            for k in passed_cost:
                passed_cost[k] += cost[k]
        rows.append(
            {
                "task": task,
                "reward": reward,
                "calls": len(durs),
                "median_call_latency_ms": statistics.median(durs) if durs else None,
                "input": inp,
                "cache_read": cr,
                "output": out,
                **cost,
            }
        )
    return {
        "config": cfg,
        "passed": passed,
        "total_tasks": len(rows),
        "input_tokens": in_tok,
        "cache_read_tokens": cache_tok,
        "cache_hit_rate": (cache_tok / in_tok) if in_tok else 0.0,
        "output_tokens": out_tok,
        "total_cost": tot,
        "cost_per_passed_batch_amortized": {k: (v / passed if passed else None) for k, v in tot.items()},
        "cost_per_passed_direct": {k: (v / passed if passed else None) for k, v in passed_cost.items()},
        "total_calls": len(all_durations_ms),
        "median_call_latency_ms": statistics.median(all_durations_ms) if all_durations_ms else None,
        "non_error_calls": len(ok_durations_ms),
        "median_non_error_latency_ms": statistics.median(ok_durations_ms) if ok_durations_ms else None,
        "tasks": rows,
    }


def summarize_best() -> dict:
    rows = []
    tot = {"cached_input_usd": 0.0, "uncached_input_usd": 0.0, "output_usd": 0.0, "total_usd": 0.0}
    passed_cost = {"cached_input_usd": 0.0, "uncached_input_usd": 0.0, "output_usd": 0.0, "total_usd": 0.0}
    all_durations_ms: list[float] = []
    ok_durations_ms: list[float] = []
    passed = 0
    in_tok = cache_tok = out_tok = 0
    pinned_a_est = 0.0
    for p in sorted(glob.glob(str(ROOT / "runs" / "Best" / "*.result.json"))):
        d = json.loads(Path(p).read_text())
        task = Path(p).name.replace(".result.json", "")
        reward = float(d.get("verifier_result", {}).get("rewards", {}).get("reward", 0.0))
        receipt = json.loads((ROOT / "runs" / "Best" / f"{task}.receipt.json").read_text())
        pinned_a_est += float(receipt.get("estimatedPinnedConfigAUsd", 0.0))
        t_cost = {"cached_input_usd": 0.0, "uncached_input_usd": 0.0, "output_usd": 0.0, "total_usd": 0.0}
        trace_path = ROOT / "traces" / "heldout" / f"{task}.jsonl"
        for line in trace_path.read_text().splitlines():
            rec = json.loads(line)
            if rec.get("actualCost"):
                ac = rec["actualCost"]
                t_cost["cached_input_usd"] += float(ac.get("cachedInputUsd", 0.0))
                t_cost["uncached_input_usd"] += float(ac.get("uncachedInputUsd", 0.0))
                t_cost["output_usd"] += float(ac.get("outputUsd", 0.0))
                t_cost["total_usd"] += float(ac.get("totalUsd", 0.0))
        durs, ok_d = load_trace_durations(trace_path)
        all_durations_ms.extend(durs)
        ok_durations_ms.extend(ok_d)
        in_tok += int(receipt.get("totalInputTokens", 0))
        cache_tok += int(receipt.get("totalCacheReadTokens", 0))
        out_tok += int(receipt.get("totalOutputTokens", 0))
        for k in tot:
            tot[k] += t_cost[k]
        if reward == 1.0:
            passed += 1
            for k in passed_cost:
                passed_cost[k] += t_cost[k]
        rows.append(
            {
                "task": task,
                "reward": reward,
                "calls": len(durs),
                "median_call_latency_ms": statistics.median(durs) if durs else None,
                **t_cost,
            }
        )
    return {
        "config": "Best",
        "passed": passed,
        "total_tasks": len(rows),
        "input_tokens": in_tok,
        "cache_read_tokens": cache_tok,
        "cache_hit_rate": (cache_tok / in_tok) if in_tok else 0.0,
        "output_tokens": out_tok,
        "total_cost": tot,
        "counterfactual_pinned_a_usd": pinned_a_est,
        "cost_per_passed_batch_amortized": {k: (v / passed if passed else None) for k, v in tot.items()},
        "cost_per_passed_direct": {k: (v / passed if passed else None) for k, v in passed_cost.items()},
        "total_calls": len(all_durations_ms),
        "median_call_latency_ms": statistics.median(all_durations_ms) if all_durations_ms else None,
        "non_error_calls": len(ok_durations_ms),
        "median_non_error_latency_ms": statistics.median(ok_durations_ms) if ok_durations_ms else None,
        "tasks": rows,
    }


if __name__ == "__main__":
    report = {
        "A": summarize_pinned("A", "google/gemini-4-hydrogen"),
        "B": summarize_pinned("B", "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"),
        "Best": summarize_best(),
    }
    print(json.dumps(report, indent=2))
