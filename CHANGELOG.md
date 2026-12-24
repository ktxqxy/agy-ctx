# Changelog

All notable changes to `agy-ctx` (AGY Context Copilot) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-24

Introduces **3-Tier Scoped Auto-Handoff (`session > workspace > global`), Non-Destructive Source Session Archiving, and a Zero-Bloat Minimal `!ctx` Command Grammar**.

### Added

- **3-Tier Scoped Auto-Handoff (`src/hooks/governor-core.mjs`, `shortcut-hook.mjs`, `governor-stop-hook.mjs`)**:
  - **Session Scope (Tier 1, highest priority)**: 0-Token toggles (`!ctx auto`, `!ctx auto on [chain]`, `!ctx auto run [chain]`, `!ctx auto off`, `!ctx auto reset`) persisted exclusively in `<artifactDirectoryPath>/scratch/.ctx-governor-state.json` (zero git pollution). Explicit `off` overrides workspace and global settings; `reset` restores inheritance.
  - **Workspace Scope (Tier 2)**: Local machine `workspaceOverrides` map inside `~/.gemini/config/agy-ctx-governor.json` using longest normalized prefix match against `workspacePaths` / `cwd` (manageable via `!ctx auto project <on|run|off|reset> [chain]` with zero repository writes).
  - **Global Scope (Tier 3, default `off`)**: Configured via `handoff.autoMode`, `handoff.autoChain`, `handoff.maxChainHops` (default `3`), and `handoff.postHandoffOldSession` (`"keep"` | `"archive"`).
  - **Safety & Circuit Breakers**: Auto-handoff triggers strictly on `critical` (never on `warn`), enforces a single-session anti-duplicate lock (`autoHandoffDone`, resettable on `<55%` drop or explicit re-arm), preserves all 5 Stop-hook concurrency guards, and pre-seeds successor chain state (`seedSuccessorAutoState`) with a hard hop cap (`hopsRemaining === 0` disables chaining and hands back to the user).
- **Non-Destructive Post-Handoff Source Archiving (`src/core/handoff.mjs`, `src/cli/commands.mjs`)**:
  - Added `archiveSourceConversation()` (`ConversationService/UpdateConversation` with `annotations: { archived: true, tags: ["handed-off"] }`), executed **only after `CreateConversation` succeeds** when `postHandoffOldSession: "archive"` or `--archive-source` is set (hides old session from active list while preserving full transcript, `.db`, and scratch anchors reversibly).
  - Added `--archive-source`, `--keep-source`, `--inherit-auto <on|run>`, and `--chain-hops-left <n>` flags to `agy-ctx handoff create`.
- **Tiered Help & Full Policy Documentation**:
  - Added focused `!ctx -h` / `!ctx auto -h` help cards and fixed mobile `!ctx m -h` plain-text rendering.
  - Documented full 4-dimensional thresholds, `/compact` vs New Chat decision matrix, and 3-tier Auto-Handoff policy in `README.md`, `README.zh-CN.md`, and `docs/specs/2026-12-24-scoped-auto-handoff.md`.

### Changed (Breaking Cleanup on `!ctx` Aliases)

- Replaced verbose/overlapping `!ctx` aliases with a minimal, orthogonal grammar: `!ctx`, `!ctx d` (`detail`), `!ctx m`, `!ctx coach`, `!ctx new` (draft handoff), `!ctx go` (immediate handoff), `!ctx auto [on|run|off|reset|project] [chain]`, and `!ctx -h` / `!ctx auto -h`. Removed redundant legacy aliases (`!ctx handoff`, `!ctx handoff go`, `!ctx 立即交接`, `!ctx 体检`, etc.).
- Decoupled macOS CI into an independent workflow (`.github/workflows/macos-compat.yml` on `macos-15` / Node 24 for tags, weekly schedule, and manual dispatch) so public GitHub macOS arm64 runner capacity shortages never red-flag main Ubuntu/Windows CI.

## [1.2.0] - 2026-12-23

Adds **Phase 2 Clean Handoff Automation & Opt-In Memory Archival** — closing the last mile from context diagnosis to creating a fresh Antigravity conversation with a durable anchor file while staying strictly zero-dependency and git-clean by default.

### Added

- **Clean Handoff Engine (`src/core/handoff.mjs`)**:
  - Atomic scratch anchor persistence (`<artifactDir>/scratch/handoff-<shortId>.md`) keeping workspaces git-clean by default, plus opt-in workspace `.agy-handoff.md` (`--workspace-file` or `handoff.writeWorkspaceHandoffFile: true`) with path-traversal defense.
  - Zero-dependency Connect HTTP+JSON client for Antigravity's local `ConversationService` (`ListConversations` active-subagent concurrency guard + `CreateConversation`), enforcing strict loopback validation on `ANTIGRAVITY_LS_ADDRESS`, preserving `projectId` and model tier (preventing accidental silent downgrade to `flash`), and gracefully preserving the anchor file on `SANDBOX_BLOCKED` / `MISSING_ENV`.
  - Decoupled, opt-in `handoff.memoryArchival` configuration (disabled by default; zero coupling for users without a memory MCP) prompting for explicit confirmation before calling `memory:record_memory` (or custom `toolHint`).
- **CLI & Chat Shortcuts (`agy-ctx handoff`, `!ctx handoff` / `!ctx handoff go`)**:
  - Added `agy-ctx handoff [create|anchor]` supporting `--prompt-file`, `--stdin`, `--model`, `--tag`, `--project-id`, `--artifact-dir`, `--workspace-file`, `--anchor-only`, `--dry-run`, `--force`, and `--json`.
  - Added `!ctx handoff` (zero-side-effect draft + confirmation) and `!ctx handoff go` / `!ctx 立即交接` (explicitly authorized immediate handoff execution) to `src/hooks/shortcut-hook.mjs`, and updated `Stop` hook skip rules in `src/hooks/governor-stop-hook.mjs`.
- **Specification & Tests**:
  - Added `docs/specs/2026-12-23-phase2-handoff-copilot.md` and `tests/phase2-handoff.test.mjs` (including a real loopback mock `ConversationService` test suite).

### Fixed

- Added missing `--with-mcp` flag declaration to `agy-ctx install` / `agy-ctx uninstall` in `src/cli/commands.mjs`.
- Updated `README.md` / `README.zh-CN.md` CLI reference, version labels, and technical specification links.

## [1.1.0] - 2026-12-23

Upgrades **agy-ctx** into **AGY Context Copilot** — adding a 0-token chat shortcut & on-demand Context Expert (`!ctx` / `!ctx coach`), a concurrency-safe 4-dimensional `Stop` auto-governor sentinel, and an opt-in read-only MCP stdio server (`--with-mcp`).

### Added

- **Context Copilot & Auto-Governor Hooks (`src/hooks/governor-core.mjs`, `shortcut-hook.mjs`, `governor-stop-hook.mjs`)**:
  - 0-token `PreInvocation` shortcuts (`!ctx`, `!ctx detail`, `!ctx m` for iOS plain-text fallback, `!ctx <id|prefix>`, `!ctx help`) with fast-path pass-through before loading telemetry modules on normal prompts.
  - On-demand `!ctx coach` expert diagnosis injecting live 4-dimensional telemetry so the active agent outputs a cross-platform (iOS/Web/CLI) handoff prompt or targeted `/compact ...` instruction card.
  - Concurrency-safe Balanced `Stop` sentinel evaluating 4 dimensions (fill pressure, compaction fatigue, duplicate-read noise, cache churn) with 5 hard guards (`NO_TOOL_CALL`, `fullyIdle === true`, `!continuationActive`, root conversation only, skip after `!ctx coach`) and per-conversation hysteresis debounce.
  - Mid-turn non-terminating soft-brake at `>=85%` context fill during long tool loops.
- **Opt-In Read-Only MCP Server (`src/mcp/agy-ctx-mcp.mjs`)**:
  - Zero-dependency JSON-RPC 2.0 stdio server exposing `get_conversation_context` (compact ~1.5 KB JSON or Markdown) and `list_recent_conversations`.
  - Opt-in via `--with-mcp` / `-WithMcp` in `scripts/install.mjs`, `install.sh`, `install.ps1`, and `agy-ctx install --with-mcp`, with clean backup and uninstall restoration.
- **Technical Specification & Tests**:
  - Added `docs/specs/2026-12-23-context-copilot-governor.md` and `tests/copilot-governor-mcp.test.mjs`.

### Changed

- Updated `plugin.json` `displayName` to **AGY Context Copilot** (`v1.1.0`) and repository URLs to `https://github.com/ktxqxy/agy-ctx`.
- Enabled `agy-ctx-shortcut` (`PreInvocation`) and `agy-ctx-governor` (`Stop`) by default in `hooks.json` while keeping legacy `agy-ctx-context-guard` and `agy-ctx-reread-guard` disabled (`enabled: false`).

## [1.0.0] - 2026-12-22

Initial public release of **agy-ctx** — zero-dependency, strictly read-only Antigravity context window, prompt-cache, compaction economics, and cross-session token intelligence suite.

### Added

- **Zero-Dependency Core Engine (`src/core/`)**
  - Auto-discovery and cross-root deduplication across `antigravity-cli`, `antigravity` (Desktop), `antigravity-ide`, `ANTIGRAVITY_APP_DATA_DIR`, `AGY_CTX_DATA_DIRS`, and `--data-dir`.
  - WAL-safe read-only SQLite snapshot reader (`sqlite-reader.mjs`) using immutable read-only URIs with before/after stat verification and bounded (`<=256 MiB`) temporary WAL staging with `PRAGMA query_only = ON`.
  - Schema-light, zero-dependency Protobuf wire decoder (`protobuf.mjs`) decoding `trajectory_meta`, `trajectory_metadata_blob`, `gen_metadata`, `steps`, `parent_references`, and `conversation_summaries.db` without retaining raw conversation bodies.
  - Incremental `transcript.jsonl` streaming parser (`transcript-reader.mjs`) with JSON-quoted tool-argument decoding and tool categorization.
  - Comprehensive Antigravity model catalog (`models.mjs`) covering Gemini 4 (Neon/Carbon/Helium/Hydrogen/Argon), Orchestrators, Gemini 3.8/3.1, Claude 5.5/4.6/4.5, GPT-5/GPT-OSS 120B/GPT-4o, 29 verified Protobuf model enums, and dual physical-window vs effective auto-compact budget resolution (`AGY_CLI_AUTO_COMPACT_OVERRIDE` > host `max_context_tokens` > catalog default).
  - Context Analyzer (`context-analyzer.mjs`): transparent `dataSource` provenance (`provider-usage`, `post-compact-estimate`, `client-estimate`, `transcript`), exact 10-dimension Hamilton / Largest Remainder apportionment (`sum === usedTokens`), Top Context Hogs, Duplicate File Reads with line-range overlap & edit invalidation, Turn-0 Startup Tax Auditor (always-on vs on-demand), and Orchestrator Planner vs Executor split.
  - Compaction Economics Engine (`compaction-econ.mjs`): Read Amplification, LangWatch Cyclic Cost Model optimal compaction target `T*` & band, actionable timing recommendations (`stay` / `prepare` / `compact-now` / `overdue`), 10-turn projected savings, and Compaction ROI with 10-turn post-compaction file re-read rework detection.
  - Prompt-Cache Forensics (`cache-forensics.mjs`): 11-cause priority attribution (compaction, model switch, rewind, skill load, tool schema change, plan mode, system message, error/retry, TTL expired, likely TTL expired, provider eviction), exponentially time-decayed MLE per-model TTL learning (14-day half-life), 8-bucket survival curve (`0-1m` to `>15m`), live cache warmth countdown, and composite efficiency score.
  - Cross-Session Usage Ledger (`usage-ledger.mjs`): fork-clone deduplication, checkpoint compaction token separation, `(filePath, mtimeMs, sizeBytes)` incremental cache (`ledger-cache.json`), 90-day archive rollup (`archive-90d.json`), 5-period quick summary, multi-dimensional breakdowns (`byModel`, `byWorkspace`, `bySession`, `bySource`, `byDay`, `byWeek`, `byMonth`, `parentVsSubagent`), and 52-week quartile heatmap.
  - Anti-Distortion Speed Metrics (`speed-metrics.mjs`): Buffered Tail Flush filtering, Tukey 1.5× IQR TPS fencing, R-7 TTFT P50/P90, error rates, and retry counts.
  - Reference Multi-Currency Pricing (`pricing.mjs`) across 11 built-in currencies (`USD`, `CNY`, `EUR`, `GBP`, `JPY`, `HKD`, `TWD`, `KRW`, `SGD`, `AUD`, `CAD`) with custom pricing/FX override support.
  - Recursive Subagent Rollup (`subagent-rollup.mjs`) with cycle detection, max depth cap, overhead attribution, and 5 automated runaway alert codes.
  - Optional Read-Only Account Quota Pace Reader (`quota-reader.mjs`) integrating with `agy usage --json` (180s TTL cache, 60s error backoff, expired window handling, burn pace & exhaustion forecast).
- **Multi-Surface Delivery**
  - **CLI (`bin/agy-ctx.mjs`, `src/cli/commands.mjs`, `src/cli/doctor.mjs`)**: 11 subcommands (`context`, `usage`, `cache`, `audit`, `statusline`, `tui`, `serve`, `export`, `doctor`, `install`, `uninstall`), bilingual `en`/`zh`, `--json`, `--ascii`, `--no-color`, `--currency`, RFC 4180 CSV & bilingual Markdown exporters, and 9-check read-only `doctor` with WAL zero-mutation verification.
  - **Adaptive `/statusline` (`src/cli/statusline.mjs`)**: `<30ms` stdin fast-path + `--live` mode, 3 styles (`pills`, `lines`, `classic`), adaptive 1–2 line CJK-aware width clamping, strict ASCII fallback, and immediate PII key stripping.
  - **4-Tab Interactive ANSI TUI (`src/cli/tui.mjs`)**: Context / Usage / Cache / Audit & Agents tabs, deterministic CJK-aware layout, keyboard shortcuts (`1-4`, `Tab`/`h`/`l`, `j`/`k`, `r`, `L`, `a`, `?`, `q`), `--once` static rendering, and safe TTY restoration.
  - **Native Aux Pane Sidecar & Loopback Web UI (`sidecars/monitor/`)**: Dual-mode `sidecar_sdk` + loopback `127.0.0.1` HTTP/SSE server, zero-framework vanilla ESM 4-tab Bento dashboard (Auto/Dark/Light theme, EN/ZH, multi-currency, inline SVG charts), strict CSP, path-traversal defense, and constant-time `ANTIGRAVITY_SIDECAR_UI_TOKEN` validation.
  - **Native Plugin Bundle (`plugin.json`, `skills/`, `hooks.json`)**: Strict-validated Antigravity plugin manifest, SVG logo (`assets/logo.svg`), two bundled progressive-disclosure skills (`agy-ctx-inspect`, `agy-ctx-setup`), and two opt-in disabled-by-default protojson guardrail hooks (`agy-ctx-context-guard`, `agy-ctx-reread-guard`).
  - **Documentation & Specifications**: Bilingual `README.md` / `README.zh-CN.md`, User Manual (`docs/MANUAL.md`), Architecture Guide (`docs/ARCHITECTURE.md`), As-Built Technical Specification (`docs/specs/2026-12-22-agy-ctx-spec.md`), `SECURITY.md`, `CONTRIBUTING.md`, `llms.txt`, and `LICENSE` (MIT).
