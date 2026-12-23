# TrimShift Morning Report

Generated: 2026-12-23T08:52:39.613Z
Run logs: `night-2026-12-22.jsonl`, `night-2026-12-23.jsonl`

## Overnight Summary
- **Combined active runtime:** 6h 23m 42.225s across two sessions
- **Session 1:** 6h 8m 55.715s (2026-12-22T18:39:32.281Z to 2026-12-23T00:48:27.996Z)
- **Latest live router session:** 0h 14m 46.510s (2026-12-23T08:34:11.935Z to 2026-12-23T08:48:58.445Z)
- **Cycles attempted:** 2,796
- **Cycles succeeded:** 119
- **Cycles failed:** 2,677
- **429 / RESOURCE_EXHAUSTED quota hits:** 2,671
- **Unique scan IDs completed:** 119
- **Verification rollbacks:** 0
- **Verification failures:** 0
- **Last checkpoint:** cycle 2,796, succeeded, updated 2026-12-23T08:48:58.445Z
- **Pending scans:** 0

## Latest 15-Minute Live Router Verification
- **Recorded runtime:** 14m 46.510s (2026-12-23T08:34:11.935Z to 2026-12-23T08:48:58.445Z)
- **Cycles:** 14 (cycles 2,783–2,796); 12 succeeded and 2 failed
- **Unique scan IDs completed in this run:** 12
- **Deterministic verification checks:** 14 passed; 0 rollbacks
- The router was active. Google Gemini calls were recorded; no Groq or Ollama fallback was needed in this run.

## Model Usage & Fallbacks
- **Latest-run model calls:** 61
- **Surgeon:** `google:gemini-3.5-flash-lite` — 14 calls, 14 succeeded
- **Docs:** `google:gemini-3.5-flash-lite` — 33 calls, 31 succeeded, 2 failed
- **Verify and guard:** deterministic checks — 14 calls, 14 succeeded, 0 LLM tokens
- **Earlier deterministic verification checks:** 115 passed; provider-level call telemetry was not recorded for that session
- **Fallback events:** 0
- **429 / quota cooldowns triggered in the latest run:** 0
- **Successful Ollama fallbacks:** 0

## Before vs. After Scorecard
- **Target repository:** `target-repo`
- **Files before / after:** 7 / 7
- **Files changed:** 1 (`src/config.js`)
- **Files removed:** 0
- **Files added:** 0
- **Total LOC before:** 49
- **Total LOC after:** 68
- **LOC delta:** +19

---
*Metrics are calculated from the run logs, persisted state, and target-repository snapshots. Active runtime sums the two recorded sessions; the latest verification run is also included in the cumulative cycle totals.*
