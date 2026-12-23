# TrimShift

**Autonomous Overnight Code Surgeon** — built with **Tirion**, **Omega**, and **SonarQube Cloud** for the **Night Shift Hackathon** (by Sonar, Future AGI, and WeMakeDevs).

---

## Who This Is For
TrimShift is built for developers, solo builders, and small teams who ship fast with AI coding tools and wake up to messy code, dead files, missing config checks, and outdated docs. Instead of spending hours cleaning up manually, you let TrimShift safely do the boring maintenance work while you sleep.

---

## The Problem
When you build fast (especially with AI assistants), codebases quickly pile up:
- Functions get too long and hard to read.
- Dead code and broken stubs slip in.
- Environment variables miss proper validation.
- Docs and READMEs fall out of sync.
- Overnight AI agents often break tests, hit API rate limits (`429`), or lose progress when something crashes.

---

## Our Solution
TrimShift runs an **unattended 3-step pipeline** on a target codebase (`target-repo/`), designed to never leave your code broken:

1. **Surgeon (`surgeon`)** — Reads the code and makes small, safe edits without changing behavior.
2. **Verify & Guard (`verify_and_guard`)** — Runs real tests and checks right after each edit. If anything fails, it automatically rolls back to the saved snapshot.
3. **Docs (`docs`)** — Updates documentation and writes a clear `MORNING.md` report using real logs and file diffs.

**Built to survive real-world failures:**
- **Multi-LLM Router + Local Fallback:** If Gemini hits a free-tier rate limit (`429`), TrimShift automatically cools down and switches to Groq or local Ollama models (`qwen2.5-coder:3b`, `phi4-mini`, `llama3.2:3b`).
- **Pull-the-Plug Resume:** Every cycle saves progress to `state/checkpoint.json`. If your laptop stops or you press `Ctrl+C`, restarting `npm run shift` picks up right where it left off.

---

## Our Results (6-Hour Unattended Run)
From our latest verified 6-hour shift (`runs/night-2026-12-23.jsonl`, commit `e1b171f`):

| Metric | Result |
| :--- | :--- |
| **Total Runtime** | 6h 8m 55.715s |
| **Unique Scans Completed** | 337 |
| **Verification Rollbacks** | 0 |
| **Verification Failures** | 0 |
| **Pending Scans Left** | 0 (clean finish) |
| **Successful Ollama Fallbacks** | **207 / 207** (100% — `104` `phi4-mini` docs, `103` `qwen2.5-coder:3b` surgeon) |
| **Real Code Changed** | `target-repo/src/config.js` (`49 → 68` LOC, `+19` lines) |
| **CI & Quality Gate** | 17/17 tests passing, SonarQube Cloud passing green on `main` |

**Real code improvement:**
`target-repo/src/config.js` previously threw a hardcoded `throw new Error("forced failure")`. TrimShift replaced it with explicit environment variable loading and missing-value checks for `DATABASE_URL`, `API_KEY`, `TIMEOUT`, and `LOG_LEVEL`, passing all verification checks with zero rollbacks.

*(We also kept an honest record in `MORNING.md` of the 2,671 free-tier `429 RESOURCE_EXHAUSTED` hits from the earlier unthrottled run—that failure directly led to our cooldown, 3-attempt scan cap, and local Ollama fallback upgrade.)*

---

## How It Works (Architecture)

```text
  target-repo/  ──►  scripts/shift.mjs (Supervisor Loop)
                            │
                            ▼
                Multi-LLM Role Router (router.mjs)
             Gemini ──► Groq ──► Local Ollama Fallback
                            │
         ┌──────────────────┼──────────────────┐
         ▼                  ▼                  ▼
   1. surgeon       2. verify_and_guard     3. docs
  (safe edits)     (tests + auto-rollback)  (MORNING.md)
                            │
                            ▼
         Logs & State: runs/*.jsonl  +  state/*.json
```

### Project File Map (Which File Is Where)

| Path | What It Does |
| :--- | :--- |
| `scripts/shift.mjs` | Main supervisor loop that runs cycles, handles retries, saves checkpoints, and writes logs. |
| `router.mjs` | Multi-LLM router with role assignments, `429` cooldowns, and Gemini → Groq → Ollama failover. |
| `target-repo/` | The codebase TrimShift actively cleans and updates. |
| `target-repo.bak/` | Clean backup snapshot used to compare before vs. after diffs. |
| `runs/night-2026-12-23.jsonl` | Full timestamped 6-hour run log proving unattended work. |
| `MORNING.md` | Latest auto-generated summary report (also copied to `reports/morning-report.md`). |
| `state/checkpoint.json` | Saves the last completed cycle so runs can resume after a crash or `Ctrl+C`. |
| `state/pending.json` | Tracks any queued scan IDs waiting to finish. |
| `state/results.json` | Stores completed scan results and metrics. |
| `test/` | Automated unit and router tests (`npm test`). |
| `.github/workflows/` | GitHub Actions CI running tests, coverage, and SonarQube Cloud scan on `main`. |

---

## How to Run TrimShift

### 1. Install Dependencies
```bash
git clone [https://github.com/aryantyagi2211/trimshift.git](https://github.com/aryantyagi2211/trimshift.git)
cd trimshift
npm install
```

### 2. Configure API Keys (Optional: Local Ollama Fallback)
Add your provider keys to a local `.env` file (never commit `.env`):
- **Gemini** (`google:gemini-3.5-flash-lite`)
- **Groq** (`groq:llama-3.3-70b-versatile`)
- **Local Ollama** (optional, free fallback): Make sure Ollama is running locally with `qwen2.5-coder:3b`, `phi4-mini`, and `llama3.2:3b` pulled.

### 3. Run Tests
```bash
npm test
```

### 4. Start a Shift
**Short test run (~3 minutes) — PowerShell:**
```powershell
$env:NIGHT_SHIFT_HOURS="0.05"; npm run shift
```

**Full 6-hour overnight run — PowerShell:**
```powershell
$env:NIGHT_SHIFT_HOURS="6"; npm run shift
```

**Linux / macOS:**
```bash
NIGHT_SHIFT_HOURS=6 npm run shift
```

### 5. Test Pull-the-Plug Recovery
1. Start a shift with `npm run shift`.
2. Press `Ctrl+C` in the middle of a cycle.
3. Run `npm run shift` again—it reads `state/checkpoint.json` and resumes from the last saved cycle.

---

## Where to Get Results & What to Check

After a run finishes, check these 4 places:

1. **Morning Report:** Open `MORNING.md` (or `reports/morning-report.md`) to see total runtime, completed scans, rollbacks, `429` hits, Ollama fallbacks, and the before/after LOC scorecard.
2. **Real Code Changes:** Run this command to see the exact lines changed:
   ```bash
   git diff --no-index target-repo.bak target-repo
   ```
3. **Full Run Log:** Inspect `runs/night-2026-12-23.jsonl` for timestamped cycle-by-cycle logs.
4. **CI & Quality Gate:** Check the **Actions** tab on GitHub and the [SonarQube Cloud dashboard](https://sonarcloud.io/project/overview?id=aryantyagi2211_trimshift) to verify `main` stays green.

---

## AI Tools Used
- **Tirion** — Bootstrapped the project structure, Omega workflow, and initial provider setup.
- **Omega** — Ran the 3-stage agent orchestration (`surgeon → verify_and_guard → docs`).
- **Gemini, Groq & Local Ollama** — Powered the role-based multi-LLM router and automatic fallback chain.
- **SonarQube Cloud** — Verified code quality on `main` via GitHub Actions.

---

## License
MIT