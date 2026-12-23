# TrimShift

TrimShift is an unattended night-shift agent for safely improving a target repository.

## Three-stage agent team

1. **`surgeon`** inspects `target-repo/` and makes one focused code or dead-code change.
2. **`verify_and_guard`** runs the target project's tests and guard checks. If verification fails, it restores the backup. This stage is deterministic and uses no LLM tokens on successful checks.
3. **`docs`** updates documentation to reflect verified repository changes.

## Run locally

Install dependencies and seed the example target:

```sh
npm install
npm run seed
npm run shift
```

The shift defaults to 6.15 hours. Set `NIGHT_SHIFT_HOURS` to change the duration; in PowerShell:

```powershell
$env:NIGHT_SHIFT_HOURS = "6.15"
npm run shift
```

The loop writes progress to `state/checkpoint.json`, `state/pending.json`, and `state/results.json` after each cycle. Ctrl+C requests a graceful stop and report generation. On restart, TrimShift continues with the pending scan; an interrupted item is retried from its beginning, not from a partial model turn. Each scan is capped at three attempts.

## Model routing

The role router orders models by task and fails over on recognized rate-limit/quota, timeout, and connection errors. Quota-limited providers are cooled down for the shift or for the provider's retry delay. Fallbacks and model-call outcomes are recorded in the run log.

- **Surgeon:** `google:gemini-3.5-flash-lite` → optional `groq:llama-3.3-70b-versatile` when `GROQ_API_KEY` is configured → local `ollama:qwen2.5-coder:3b`.
- **Docs:** optional `groq:llama-3.3-70b-versatile` → `google:gemini-3.5-flash-lite` → local `ollama:phi4-mini`.
- **Verify and guard:** deterministic checks run first; the configured model chain is Google Gemini followed by local `ollama:llama3.2:3b`. The current workflow's guard remains deterministic.

Ollama uses `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`). Comma-separated role-chain overrides are available through `TRIMSHIFT_SURGEON_MODELS`, `TRIMSHIFT_DOCS_MODELS`, and `TRIMSHIFT_VERIFY_AND_GUARD_MODELS`. Do not commit provider keys; configure them in your local environment.

## AI tools used

- **Tirion** — coding-agent integration used for the project workflow.
- **VS Code Copilot** — development assistance.
- **Google Gemini 3.5 Flash Lite** — model calls recorded in the latest live run.
- **Groq** — optional fallback integration; no Groq calls were recorded in the latest run.
- **Ollama** — local fallback integration; no Ollama fallback calls were recorded in the latest run.

## Run artifacts

- [December 23 night-shift run log](runs/night-2026-12-23.jsonl)
- [Morning report](MORNING.md)
