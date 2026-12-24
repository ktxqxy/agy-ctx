<p align="center">
  <img src="./assets/logo.svg" alt="agy-ctx logo" width="96" height="96" />
</p>

<h1 align="center">agy-ctx</h1>

<p align="center">
  <strong>AGY Context Copilot — Context Telemetry, 0-Token Auto-Governor &amp; Handoff Copilot</strong><br />
  Zero-dependency, strictly read-only context window analytics, 4-dimensional auto-governor (<code>!ctx</code> / <code>!ctx coach</code> / concurrency-safe <code>Stop</code> sentinel), prompt-cache forensics, compaction economics, Aux Pane Web UI, CLI, <code>/statusline</code>, 4-Tab TUI, Skills, and Opt-In MCP.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white" alt="Node >=22.13" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-0ea5e9" alt="0 Runtime Deps" />
  <img src="https://img.shields.io/badge/License-MIT-6366f1" alt="MIT License" />
  <img src="https://img.shields.io/badge/Extra_LLM_Tokens-0-10b981" alt="0 Extra LLM Tokens" />
  <img src="https://img.shields.io/badge/Plugin_Validation-Strict_Pass-8b5cf6" alt="Strict Plugin Validated" />
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## Why `agy-ctx`?

Long coding sessions in **Antigravity** (CLI, Desktop, and IDE) burn context and prompt-cache budgets silently: stale reads accumulate, skills and MCP schemas inflate Turn-0 startup tax, premature `/compact` triggers cold-cache re-read rework, and background subagents multiply spend out of sight.

`agy-ctx` gives you **complete, mathematically transparent observability** over every token — without ever modifying Antigravity binaries or spending a single extra LLM token:

- **Dual-Source Telemetry Engine**: Combines WAL-safe read-only **SQLite + Protobuf** conversation databases (`conversations/*.db`, `conversation_summaries.db`) with fine-grained **`transcript.jsonl`** streams across `antigravity-cli`, `antigravity` (Desktop), `antigravity-ide`, and custom roots.
- **Zero `app.asar` / CDP Tampering**: Ships as a native, strict-validated Antigravity plugin + standalone Node.js CLI. Never patches `app.asar`, never injects CDP debuggers, never opens host `.db` files in read-write mode, and makes zero outbound network calls.
- **Autonomous Context Copilot (`!ctx` + `Stop` Governor)**: Works seamlessly across **Remote Control Web, iOS/Android Mobile, Desktop App, and CLI**. Type `!ctx` / `!ctx detail` / `!ctx m` for instant 0-token telemetry cards, `!ctx coach` for on-demand expert handoff or `/compact` prompt generation, or let the 0-token 4-dimensional **Balanced `Stop` Sentinel** monitor fill pressure, duplicate-read noise, cache churn, and compaction fatigue (strictly respecting `fullyIdle` and root-only guards so running background tasks and subagents are never disrupted).
- **Every Surface You Work In**: Native **Aux Pane Web UI** (live SSE Bento dashboard), **CLI** (bilingual EN/ZH + `--json`), ultra-fast **`/statusline`** (`<30ms` stdin path), **4-Tab ANSI TUI**, progressive-disclosure **Skills**, default-on 0-token **Context Copilot Hooks**, and opt-in **Read-Only MCP Server** (`--with-mcp`).
- **Zero Runtime Dependencies**: Pure Node.js `>=22.13` ESM using only built-in modules (`node:sqlite`, `node:http`, `node:util`, `node:crypto`, `node:fs`, etc.). Zero `npm install` bloat.

---

## Architecture Overview

```mermaid
flowchart TB
    subgraph Sources["Local Antigravity Data Sources (Strictly Read-Only)"]
        DB["SQLite Conversation DBs (.db + -wal/-shm)"]
        SUM["conversation_summaries.db"]
        TR["transcript.jsonl / transcript_full.jsonl"]
        CFG["Workspace Rules, SKILL.md & mcp_config.json"]
        QUOTA["Optional: agy usage --json (Read-Only Probe)"]
    end

    subgraph Core["Zero-Dependency Core Engine (src/core/)"]
        DISC["Source Discovery & Root Deduplication"]
        SQL["WAL-Safe Read-Only SQLite + Protobuf Decoder"]
        CTX["Context Analyzer (10-Dim / Hogs / Dup Reads / Startup Tax)"]
        ECON["Compaction Economics (LangWatch Cyclic T* & 10-Turn ROI)"]
        CACHE["Cache Forensics (11 Causes / Adaptive MLE TTL / Survival)"]
        LEDGER["Usage Ledger (Incremental Cache / 90d Archive / IQR Speed / FX)"]
        SUB["Recursive Subagent Rollup & Runaway Alerts"]
    end

    subgraph Surfaces["Delivery Surfaces (Zero Extra LLM Tokens by Default)"]
        AUX["Aux Pane Web UI & Loopback SSE (127.0.0.1)"]
        CLI["CLI Commands & JSON/CSV/MD Exporters"]
        SL["Adaptive /statusline (pills / lines / classic)"]
        TUI["4-Tab Interactive ANSI TUI"]
        SKILLS["Agent Skills (agy-ctx-inspect / agy-ctx-setup)"]
        HOOKS["4 Hooks (2 Copilot ON, 2 Legacy Guardrails OFF)"]
    end

    DB --> DISC
    SUM --> DISC
    TR --> DISC
    CFG --> CTX
    QUOTA --> LEDGER

    DISC --> SQL
    DISC --> CTX
    SQL --> CTX
    SQL --> CACHE
    SQL --> LEDGER
    SQL --> SUB
    CTX --> ECON

    CTX --> AUX
    ECON --> AUX
    CACHE --> AUX
    LEDGER --> AUX
    SUB --> AUX

    CTX --> CLI
    ECON --> CLI
    CACHE --> CLI
    LEDGER --> CLI
    SUB --> CLI

    CTX --> SL
    CTX --> TUI
    ECON --> TUI
    CACHE --> TUI
    LEDGER --> TUI
    SUB --> TUI
    CLI --> SKILLS
    CTX --> HOOKS
```

---

## Feature Matrix

| Domain | Capabilities |
| --- | --- |
| **Context Window Intelligence** | Dual budget tracking (**Physical Provider Window** vs active host `max_context_tokens` / `AGY_CLI_AUTO_COMPACT_OVERRIDE`), transparent `dataSource` provenance (`provider-usage`, `post-compact-estimate`, `client-estimate`, `transcript`), **10-Dimension Exact Apportionment** (Hamilton / Largest Remainder Method guaranteeing `sum === usedTokens`), **Top Context Hogs**, **Duplicate File Read Detector** (line-range overlap with edit invalidation), **Turn-0 Startup Tax Auditor** (always-on rules, instructions, skill index & MCP schemas vs on-demand bodies), and **Orchestrator Planner vs Executor Split**. |
| **Compaction Economics & ROI** | **Read Amplification** (`cumulativePrompt / uniqueNetContext`), **LangWatch Cyclic Cost Model** for optimal compaction target `T*` & optimal band, actionable recommendations (`stay` / `prepare` / `compact-now` / `overdue`), projected 10-turn savings, and **Compaction ROI** tracking freed tokens vs **10-turn post-compaction file re-read rework**. |
| **Prompt-Cache Forensics** | **11-Cause Priority Attribution** (7 primary operational causes + structural & meta causes: compaction, model switch, rewind, skill load, tool schema change, plan mode, system message, error/retry, TTL expired, likely TTL expired, provider eviction), **Adaptive Time-Decayed MLE TTL** (14-day half-life logistic survival + log-normal prior), **8-Bucket Survival Curve** (`0-1m` to `>15m`), live **Warmth Countdown** (`warm` / `cooling` / `expired`), and composite efficiency score. |
| **Multi-Period Usage, Speed & Cost** | Cross-root incremental ledger (`(filePath, mtimeMs, sizeBytes)` cache + **90-day archive rollup**), fork-clone deduplication & checkpoint separation, **5-Period Quick Summary** (`today` / `week` / `month` / `year` / `allTime`), **4D+ Breakdowns** (model, workspace, session, source, day, week, month, parent vs subagent), **52-Week Quartile Heatmap**, **Buffered Tail Flush** filtering + **Tukey 1.5x IQR** streaming TPS & TTFT P50/P90, **Multi-Currency Pricing** (11 built-in currencies + custom FX/rate overrides), and optional `agy usage --json` **Quota Pace & Exhaustion Forecast**. |
| **Subagent Tree & Runaway Alerts** | Recursive parent-child-nested subagent rollup (cycle-safe, max depth 6) with overhead share and automated runaway alerts (`HIGH_CONTEXT_FILL`, `EXCESSIVE_TURNS`, `LOW_CACHE_HIT`, `DEEP_NESTING`, `HIGH_ERROR_RATE`). |
| **Context Copilot & Auto-Governor** | 0-token chat shortcuts (`!ctx`, `!ctx detail`, `!ctx m` for iOS plain-text fallback, `!ctx <id>`), on-demand `!ctx coach` expert diagnosis, mid-turn 85% non-terminating soft-brake, and a concurrency-safe `Stop` sentinel (`fullyIdle` + root-only + bucket hysteresis) that automatically recommends **Clean Handoff** (one-click new-chat prompt) vs **Targeted `/compact`** (one-click custom `/compact ...` instruction). |
| **Multi-Surface Delivery** | Native **Aux Pane Web UI** (`sidecar_sdk` + loopback `127.0.0.1` HTTP/SSE fallback, zero frameworks, Auto/Dark/Light theme, EN/ZH), full **CLI** with JSON/RFC 4180 CSV/Bilingual Markdown exports, **`/statusline`** (`pills`/`lines`/`classic`, CJK-aware, `<30ms` stdin path), **4-Tab ANSI TUI** (`--once` CI-friendly), **2 Bundled Skills**, **Context Copilot Hooks**, and an **Opt-In Read-Only MCP Server** (`--with-mcp`). |

---

## Installation & Quick Start

### Prerequisites

- **Node.js `>=22.13.0`** (required for built-in `node:sqlite`).
- Zero `npm install` needed — `package.json` has `"dependencies": {}`.

### 1. Native Antigravity Plugin (Recommended)

Install directly as an Antigravity plugin (enables the native **AGY Context Monitor** Aux Pane, bundled skills, and opt-in hooks):

```bash
# Clone the repository
git clone https://github.com/ktxqxy/agy-ctx.git
cd agy-ctx

# Validate strict plugin compliance (0 errors, 0 warnings)
agy plugin validate --strict .

# Install plugin (Copilot Hooks + Aux Pane + Skills) + /statusline
node scripts/install.mjs install --plugin --statusline

# Optional: also register the read-only agy_ctx MCP server (default: off)
node scripts/install.mjs install --plugin --statusline --with-mcp
```

Or use the one-line platform bootstrap installers:

```bash
# macOS / Linux (append --with-mcp to also enable the opt-in MCP server)
bash install.sh --plugin --statusline
```

```powershell
# Windows (PowerShell) — installs plugin + /statusline by default (pass -WithMcp for opt-in MCP, -NoStatusline to skip)
./install.ps1 -Style pills -Lines auto
```

### 2. Verify Health & Read-Only WAL Safety

```bash
node bin/agy-ctx.mjs doctor
# Optional: also probe live account quota via `agy usage --json`
node bin/agy-ctx.mjs doctor --check-quota
```

`agy-ctx doctor` runs 9 strictly read-only checks, including before/after stat verification proving host `.db`, `-wal`, and `-shm` files experience **zero mutation**.

### 3. CLI Quick Usage

If linked globally (`npm link` or installer shim), invoke `agy-ctx` directly (or `node bin/agy-ctx.mjs`):

```bash
# Current session context breakdown, top hogs, duplicate reads & compaction economics
agy-ctx context --hogs --compact-econ --subagents

# Last 7 days usage by model with 52-week heatmap in CNY
agy-ctx usage --range 7d --by model --heatmap --currency CNY

# Prompt-cache forensics, adaptive TTL, survival curve & recent break events
agy-ctx cache --events --survival

# Audit Turn-0 startup tax (rules, skills, workspace instructions & MCP schemas)
agy-ctx audit skills --workspace /path/to/workspace

# Export bilingual Markdown or RFC 4180 CSV report
agy-ctx export --format md --scope all --range 7d --lang zh --out report.md
```

### 4. Configure Adaptive `/statusline`

Preview first (`--dry-run`), then wire into `~/.gemini/antigravity-cli/settings.json` (creates a timestamped backup automatically):

```bash
agy-ctx install --statusline --dry-run
agy-ctx install --statusline
```

Or configure manually in `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "agy-ctx statusline --style pills --lines auto",
    "enabled": true
  }
}
```

Test styles locally:

```bash
agy-ctx statusline --live --style pills --lines auto
agy-ctx statusline --live --style lines --ascii --lines 1
agy-ctx statusline --live --style classic --lang zh --currency CNY
```

### 5. Launch Live Dashboards (Aux Pane & 4-Tab TUI)

- **Native Aux Pane**: Open the **Context** Aux Pane inside Antigravity once the plugin is installed.
- **Standalone Local Web Dashboard** (strictly bound to `127.0.0.1:3847` with live SSE):
  ```bash
  agy-ctx serve --open
  ```
- **4-Tab Interactive ANSI TUI**:
  ```bash
  agy-ctx tui
  # Print a single non-interactive frame (great for CI / logs)
  agy-ctx tui --once --width 100 --height 30
  ```

---

## CLI Command Reference

### Global Options (Supported on All Commands)

| Flag | Default | Description |
| --- | --- | --- |
| `--json` | `false` | Emit structured machine-readable JSON |
| `--lang <en\|zh>` | `en` | Display language (`en` or `zh`) |
| `--currency <code>` | `USD` | Cost display currency (`USD`, `CNY`, `EUR`, `GBP`, `JPY`, `HKD`, `TWD`, `KRW`, `SGD`, `AUD`, `CAD`) |
| `--ascii` | `false` | Strict printable ASCII borders & progress bars (also `AGY_CTX_ASCII=1`) |
| `--no-color` | `false` | Disable ANSI colors (also respects `NO_COLOR` & `TERM=dumb`) |
| `--home <dir>` | OS home | Override home directory for isolated data discovery |
| `--data-dir <dir>` | auto | Add custom Antigravity data root (repeatable) |
| `-h, --help` | — | Show top-level or subcommand help |
| `-v, --version` | — | Print `agy-ctx` version (`1.3.0`) |

### Subcommands

| Subcommand | Options | Purpose |
| --- | --- | --- |
| `agy-ctx context` | `--session <id>`, `--workspace <dir>`, `--hogs`, `--compact-econ`, `--subagents` | Session context window, 10-dim breakdown, top hogs, duplicate reads, compaction economics, orchestrator split & subagents |
| `agy-ctx usage` | `--range <session\|today\|24h\|7d\|30d\|daily\|weekly\|monthly\|all>`, `--since <date>`, `--until <date>`, `--by <model\|workspace\|session\|source\|day>`, `--model <filter>`, `--workspace <filter>`, `--source <cli\|desktop\|ide\|custom>`, `--heatmap`, `--quota`, `--cache-dir <dir>` | Multi-session token ledger, 5-period summary, multi-currency cost, IQR speed/TTFT, 52-week heatmap & optional quota pace |
| `agy-ctx cache` | `--session <id>`, `--ttl-override <sec>`, `--events`, `--survival` | Prompt-cache hit rate, warmth countdown, adaptive per-model TTL, 11-cause attribution, break timeline & 8-bucket survival curve |
| `agy-ctx audit [skills\|startup]` | `--workspace <dir>` | Turn-0 always-on startup tax vs on-demand footprint across instructions, rules, `SKILL.md` frontmatter/bodies, and MCP schemas |
| `agy-ctx statusline` | `--lines <auto\|1\|2>`, `--style <pills\|lines\|classic>`, `--width <cols>`, `--live`, `--session <id>` | Render Antigravity CLI `/statusline` (ultra-fast stdin JSON mode or `--live` local telemetry enrichment) |
| `agy-ctx tui` | `--session <id>`, `--range <r>`, `--once`, `--width <cols>`, `--height <rows>` | 4-Tab interactive ANSI terminal dashboard (Context / Usage / Cache / Audit & Agents) |
| `agy-ctx serve` | `--port <num>` (default `3847`), `--host <127.0.0.1\|localhost\|::1>`, `--open` | Loopback-only HTTP/SSE live monitor server serving the Bento Web UI and read-only JSON/SSE/export APIs |
| `agy-ctx export` | `--format <json\|csv\|md>`, `--scope <session\|usage\|all>`, `--range <r>`, `--session <id>`, `--by <dim>`, `--out <file>` | Export structured JSON, RFC 4180 CSV, or bilingual EN/ZH Markdown reports |
| `agy-ctx handoff` | `[create\|anchor]`, `--title <t>`, `--prompt-file <f>`, `--stdin`, `--model <m>`, `--archive-source`, `--keep-source`, `--inherit-auto <on\|run>`, `--chain-hops-left <n>`, `--workspace-file`, `--anchor-only`, `--dry-run`, `--force` | Persist git-clean scratch handoff anchor (opt-in `.agy-handoff.md`), create a new conversation via local `ConversationService`, optionally pre-seed chain state, and optionally archive the source session |
| `agy-ctx doctor` | `--check-quota` | 9-point read-only runtime, data root, plugin manifest, statusline, and SQLite WAL zero-mutation health check |
| `agy-ctx install` | `--statusline`, `--plugin`, `--with-mcp`, `--dry-run`, `--force`, `--yes`, `--scope <scope>`, `--all` | Install Antigravity plugin, `/statusline`, and/or opt-in MCP configuration with automatic timestamped backups |
| `agy-ctx uninstall` | `--statusline`, `--plugin`, `--with-mcp`, `--dry-run`, `--force`, `--yes`, `--scope <scope>`, `--all` | Cleanly uninstall plugin, `/statusline`, and/or MCP wiring without disturbing unrelated user settings |

---

## Context Governance, `/compact` vs New Chat & 3-Tier Auto-Handoff Policy

> **Policy-Doc Sync Rule**: All thresholds and rules below reflect the live implementation in `src/hooks/governor-core.mjs` and `src/core/handoff.mjs`. Any future adjustment to these policies must update this section and `docs/specs/2026-12-24-scoped-auto-handoff.md` in the same commit.

### 1. Minimal `!ctx` Chat Command Reference

| Command | Tokens | Purpose |
| --- | :---: | --- |
| `!ctx` / `!ctx d` (`detail`) | 0 | Compact waterline card / 10-dimension breakdown, duplicate reads & session cost (`!ctx <id>` queries another session; add `m` for mobile plain-text) |
| `!ctx coach` | 1 turn | Read-only expert diagnosis (0 file writes) -> outputs a `/compact` instruction or Clean Handoff prompt card |
| `!ctx new` / `!ctx go` | 1 turn | `!ctx new` drafts a handoff card for confirmation (0 writes); `!ctx go` immediately persists the scratch anchor and creates the new conversation |
| `!ctx auto` | 0 | View active Auto-Handoff mode, winning scope (`session` / `workspace` / `global`), chain hops remaining & old-session policy |
| `!ctx auto on [chain]` | 0 | Enable **silent-stage** Auto-Handoff for this conversation (single-hop by default; add `chain` for up to 3 hops) |
| `!ctx auto run [chain]` | 0 | Enable **auto-continue** Auto-Handoff for this conversation (single-hop by default; add `chain` for up to 3 hops) |
| `!ctx auto off` / `reset` | 0 | Explicitly force-disable Auto-Handoff for this conversation (beats upper tiers) / remove session override to inherit workspace or global default |
| `!ctx auto project <on\|run\|off\|reset> [chain]` | 0 | Set or clear a machine-local workspace override inside `~/.gemini/config/agy-ctx-governor.json` (**0 git pollution**) |
| `!ctx -h` / `!ctx auto -h` | 0 | Tiered help (compact 5-line top-level sheet / detailed `auto` guide; works with `m` on mobile) |

### 2. Four-Dimensional Health Thresholds (Balanced Defaults)

The `Stop` sentinel (`agy-ctx-governor`) runs passively at **0 LLM tokens** when a turn finishes cleanly and evaluates 4 dimensions:

| Dimension | `warn` Trigger | `critical` Trigger |
| --- | --- | --- |
| **1. Context Fill Pressure** | `usedPct >= 65%` of effective budget | `usedPct >= 80%`, OR (`turnsUntilAutoCompact <= 5` AND `usedPct >= 50%`) |
| **2. Compaction Fatigue** | `compactionCount >= 2` AND `usedPct >= 50%` | `compactionCount >= 2` AND `usedPct >= 65%` |
| **3. Duplicate-Read Noise** | `usedPct >= 45%` AND (`duplicateReads >= 4` OR `wastedTokens >= 20k`) | — |
| **4. Prompt-Cache Churn** | `usedPct >= 50%` AND (`avoidableBreaks >= 2` OR `totalBreaks >= 3`) | — |

Hysteresis resets to `healthy` (and re-arms single-shot locks) once `usedPct < 55%` (e.g., after `/compact`).

### 3. When `agy-ctx` Recommends `/compact` vs Opening a New Conversation

1. **Hard Concurrency Veto (Absolute Priority)**: If any background task or child subagent is running, switching to a new conversation is **strictly forbidden** (it severs live callbacks). The coach advises waiting or using `/compact` (which preserves active background tasks and subagents).
2. **Prefer New Conversation (`prefer_new_chat`)** when **any** of the following holds:
   - `compactionCount >= 2` (stacked compactions degrade fidelity);
   - `usedPct >= 82%` (near auto-compact cliff; a fresh window outperforms in-place compaction);
   - `cacheBreakCount >= 3` AND `usedPct >= 65%` (prompt-cache economics have broken down).
3. **Prefer Targeted `/compact` (`prefer_compact`)** when a `warn` or `critical` threshold fires **without** triggering the 3 new-chat rules above (e.g., `65%–81.9%` fill, 0–1 prior compactions, bloat primarily from file reads or shell logs).
4. **Task-Semantics Final Judgment**: The active Agent refines the numeric lean with real task progress — tilting to a new conversation at clean milestone boundaries or after heavy dead-end debugging, and tilting to targeted `/compact` mid-flight on tightly coupled work.

### 4. Three-Tier Auto-Handoff & Non-Destructive Source Archiving

Auto-Handoff ships **disabled (`off`) globally** so normal chats experience zero surprise window creation. Precedence is strictly **`session > workspace > global`**:

1. **Session Tier (Highest)**: Stored in `<artifactDirectoryPath>/scratch/.ctx-governor-state.json` via `!ctx auto on|run|off|reset [chain]` (0 git pollution). Explicit `off` overrides workspace and global settings.
2. **Workspace Tier**: Stored in `~/.gemini/config/agy-ctx-governor.json` under `workspaceOverrides` (longest normalized path prefix match against `workspacePaths` / `cwd`; managed via `!ctx auto project ...`, never writes inside repositories).
3. **Global Tier (Fallback)**: Configured in `~/.gemini/config/agy-ctx-governor.json` (`handoff.autoMode: "off"`, `handoff.autoChain: false`, `handoff.maxChainHops: 3`, `handoff.postHandoffOldSession: "keep" | "archive"`).

**Built-in Guardrails**:
- **Critical-Only Auto Execution**: `warn` levels (`65%–79%`, duplicate reads, cache churn) only emit advisory coach cards and **never** auto-create a conversation. Auto-Handoff fires only on `critical` + all 5 Stop-hook concurrency guards (`NO_TOOL_CALL`, `fullyIdle === true`, `!continuationActive`, root conversation only, non-`!ctx` turn).
- **`on` (Silent Stage) vs `run` (Auto-Continue)**: `on` creates the successor conversation with a strict instruction to absorb context and **wait for your next message without editing files or running mutating commands**; `run` instructs the successor to continue explicit unfinished tasks immediately.
- **Single-Session Anti-Duplicate Lock**: Once a session auto-creates a successor, `autoHandoffDone: true` blocks follow-up messages in the old window from spawning duplicate chats.
- **Chain Hop Circuit Breaker**: Adding `chain` pre-seeds the successor's state file with `hopsRemaining - 1` (capped at `maxChainHops`, default `3`). At `0`, auto-chaining disables automatically so overnight loops cannot burn quota indefinitely.
- **Non-Destructive Source Archiving (`postHandoffOldSession: "archive"`)**: Strictly **after** `CreateConversation` succeeds, `agy-ctx handoff` calls `ConversationService/UpdateConversation` (`archived: true`, `tags: ["handed-off"]`) to hide the old chat from your active list while keeping its transcript, `.db`, and scratch anchor 100% intact and reversible (never calls `DeleteConversation`).

---

## Privacy, Read-Only WAL Safety & Zero-Token Guarantee

- **100% Local & Offline**: `agy-ctx` never issues external network requests or sends analytics telemetry.
- **Strictly Read-Only Host SQLite Access**: Host `.db` files are **never** opened read-write. Clean databases use `file:<uri>?mode=ro&immutable=1` with before/after `(size, mtimeMs)` verification; databases with active `-wal` or `-journal` files are copied to a bounded temporary staging directory (`<=256 MiB`) under `os.tmpdir()`, queried with `PRAGMA query_only = ON`, and deleted immediately in `finally`.
- **Loopback-Only Web Server**: `agy-ctx serve` and the Aux Pane sidecar strictly reject any non-loopback bind host (`0.0.0.0`, LAN IPs, etc.), enforce strict CSP & path-traversal defenses, allow only `GET`/`HEAD`, and validate `ANTIGRAVITY_SIDECAR_UI_TOKEN` via constant-time comparison when hosted by Antigravity.
- **Zero PII Leakage**: `/statusline` recursively strips `session_id`, `conversation_id`, `transcript_path`, and `email` immediately on parse; API responses rewrite home directory prefixes to `~`; SQLite readers measure prompt/response lengths without copying raw conversation text.
- **Zero Extra LLM Tokens by Default**: All passive telemetry surfaces consume **0 LLM tokens**. In `hooks.json` (4 hooks total), the 2 Context Copilot hooks (`agy-ctx-shortcut` and `agy-ctx-governor`) ship enabled with 0-token normal-turn bypasses (only firing on explicit `!ctx coach`/`!ctx new`/`!ctx go` commands or balanced health thresholds; Auto-Handoff defaults to `off`), while the 2 legacy guardrail hooks (`agy-ctx-context-guard` and `agy-ctx-reread-guard`) ship with `"enabled": false` and only activate if you explicitly opt in.

---

## Documentation & Specifications

- **[Technical Specification — Core Telemetry (`v1.0.0`)](./docs/specs/2026-12-22-agy-ctx-spec.md)** — Canonical as-built engineering specification (architecture, schemas, API contracts, formulas, security boundaries, and acceptance gates).
- **[Technical Specification — Context Copilot & Opt-In MCP (`v1.1.0`)](./docs/specs/2026-12-23-context-copilot-governor.md)** — `!ctx` / `!ctx coach` hooks, 4-dimensional `Stop` sentinel, 5 concurrency guards, and opt-in read-only MCP.
- **[Technical Specification — Phase 2 Clean Handoff & Memory Archival (`v1.2.0`)](./docs/specs/2026-12-23-phase2-handoff-copilot.md)** — `agy-ctx handoff`, git-clean scratch anchors, loopback `ConversationService` client, and opt-in memory archival protocol.
- **[Technical Specification — 3-Tier Scoped Auto-Handoff & Minimal Grammar (`v1.3.0`)](./docs/specs/2026-12-24-scoped-auto-handoff.md)** — `session > workspace > global` Auto-Handoff, 3-hop chain circuit breaker, non-destructive source archiving, and zero-bloat `!ctx` grammar.
- **[User & Power-User Manual](./docs/MANUAL.md)** — Deep dive into metric formulas, provenance rules, Compaction Economics, Prompt-Cache Forensics, CLI recipes, `/statusline` styling, TUI keybindings, and opt-in hooks.
- **[Architecture & Contributor Guide](./docs/ARCHITECTURE.md)** — Module layering, WAL-safe snapshot internals, zero-dep Protobuf decoding, fork deduplication, and extension guide.
- **[Security & Privacy Policy](./SECURITY.md)** — Threat model, loopback/CSP/token hardening, PII stripping guarantees, and vulnerability reporting.
- **[Contributing Guide](./CONTRIBUTING.md)** — Development setup, invariant checks, testing commands, and PR checklist.
- **[Changelog](./CHANGELOG.md)** — Version history and release notes (`v1.0.0` → `v1.3.0`).
- **[llms.txt](./llms.txt)** — Concise machine- & agent-readable quickstart index.

---

## FAQ

**Does `agy-ctx` consume any extra LLM tokens or slow down Antigravity?**
No. All passive surfaces (Aux Pane, CLI, `/statusline`, TUI) read local files out-of-band and use **0 LLM tokens**. The `/statusline` stdin fast-path renders in under 30ms. In `hooks.json` (4 hooks total), the 2 Context Copilot hooks (`agy-ctx-shortcut`, `agy-ctx-governor`) add 0 tokens on normal turns and only inject short guidance when you invoke `!ctx coach`/`!ctx new`/`!ctx go` or cross a health threshold, while the 2 legacy guardrail hooks (`agy-ctx-context-guard`, `agy-ctx-reread-guard`) ship disabled (`"enabled": false`).

**Why does `agy-ctx` show two context limits (e.g. `512K` auto-compact vs `1.05M` physical)?**
Gemini 1M-window models have a `1,048,576`-token physical provider window, while Antigravity typically enforces an active auto-compact threshold (`512,000` by default, or your `AGY_CLI_AUTO_COMPACT_OVERRIDE` / host-reported `max_context_tokens`). Measuring headroom against the active budget prevents surprise auto-compactions while keeping the physical ceiling visible.

**Is it safe to run `agy-ctx` while an Antigravity session is actively writing to SQLite WAL?**
Yes. `agy-ctx` inspects sibling `-wal`/`-journal` files before opening. Whenever an active WAL is detected, it copies the snapshot into an isolated temporary directory, opens it with `readOnly: true` and `PRAGMA query_only = ON`, and removes the temp copy immediately afterward. Host files are never locked or mutated.

**Why do my TUI or `/statusline` glyphs show as boxes in a minimal terminal?**
Pass `--ascii` (or set `AGY_CTX_ASCII=1`) to switch all borders, gauges, and icons to strictly printable ASCII (`0x20..0x7E`).

---

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 agy-ctx Contributors.
