# TrimShift Morning Report

Generated: 2026-12-23T15:31:22.014Z
Run logs: `night-2026-12-22.jsonl`, `night-2026-12-23.jsonl`

## Overnight Summary
- **Runtime / elapsed:** 6h 8m 55.715s (2026-12-23T09:22:19.082Z to 2026-12-23T15:31:14.797Z)
- **Cycles attempted:** 3035
- **Cycles succeeded:** 337
- **Cycles failed:** 2698
- **429 / RESOURCE_EXHAUSTED quota hits:** 2671
- **Unique scan IDs completed:** 337
- **Verification rollbacks:** 0
- **Verification failures:** 0
- **Last checkpoint:** cycle 235, succeeded, updated 2026-12-23T15:31:14.797Z
- **Pending scans:** 0

## Model Usage & Fallbacks
- **Model calls recorded:** `docs/google:gemini-3.5-flash-lite`: 280 (263 succeeded, 17 failed); `docs/ollama:phi4-mini`: 104 (104 succeeded, 0 failed); `surgeon/google:gemini-3.5-flash-lite`: 209 (202 succeeded, 7 failed); `surgeon/ollama:qwen2.5-coder:3b`: 103 (103 succeeded, 0 failed); `verify_and_guard/deterministic`: 115 (361 succeeded, 0 failed)
- **Fallback events:** 1
- **429 / quota cooldowns triggered:** 1
- **Successful Ollama fallbacks:** 207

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
*Metrics are calculated from the run logs, persisted state, and target-repository snapshots.*
