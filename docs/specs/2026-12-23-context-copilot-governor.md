# AGY Context Copilot & Opt-In MCP Technical Specification (`v1.1.0`)

- **Date**: 2026-12-23
- **Status**: As-Built (Merged in `agy-ctx` v1.1.0)
- **Repository**: `https://github.com/ktxqxy/agy-ctx`

## 1. Product Goal & Architecture

Upgrades `agy-ctx` from a passive telemetry viewer into **AGY Context Copilot**: an always-silent, zero-dependency context governance layer that works uniformly across **Antigravity CLI, Desktop App, Remote Control Web, and iOS/Android Mobile**.

```mermaid
flowchart LR
    USER["User Prompt (Web / iOS / CLI / App)"] --> PRE["PreInvocation Hook\nsrc/hooks/shortcut-hook.mjs"]
    PRE -->|"Normal prompt (35ms fast-path)"| LLM["Active Agent Turn"]
    PRE -->|"!ctx / !ctx detail / !ctx m"| TERM["0-Token Short-Circuit\n(terminate + user_markdown / errorMessage)"]
    PRE -->|"!ctx coach"| INJECT["Inject 4-Dim Telemetry + Expert Protocol"] --> LLM
    PRE -->|"invocationNum % 4 == 0 & >=85%"| BRAKE["Non-Terminating Soft-Brake"] --> LLM

    LLM --> STOP["Stop Hook Sentinel\nsrc/hooks/governor-stop-hook.mjs"]
    STOP -->|"5 Safety Guards + Healthy/Debounced"| ALLOW["allow (0 tokens, silent)"]
    STOP -->|"Balanced Threshold Crossed"| CONT["continue + Expert Directive"] --> LLM

    CORE["src/core/index.mjs\n(Read-Only SQLite + Transcript)"] --> PRE
    CORE --> STOP
    CORE --> MCP["Opt-In Read-Only MCP\nsrc/mcp/agy-ctx-mcp.mjs\n(--with-mcp)"]
```

## 2. Core Modules & Contracts

### 2.1 `src/hooks/governor-core.mjs`
- **4-Dimensional Balanced Profile (`DEFAULT_GOVERNOR_CONFIG`)**:
  - Fill Pressure: `warnPct: 65`, `criticalPct: 80`, `minTurnsUntilAutoCompactCritical: 5`, `resetBelowPct: 55`
  - Compaction Fatigue: `compactionFatigueCount: 2` at `>= 50%`
  - Duplicate-Read Noise: `noiseDuplicateReads: 4` or `noiseDuplicateWastedTokens: 20000` at `>= 45%`
  - Cache Break Churn: `cacheAvoidableBreaks: 2` or `cacheTotalBreaks: 3` at `>= 50%`
  - Mid-Turn Soft-Brake: `softBrakePct: 85`, checked every `4` invocations
- **User Config Override Chain** (zero code changes):
  1. `$AGY_CTX_GOVERNOR_CONFIG`
  2. `$PLUGIN_DATA/ctx-governor.config.json`
  3. `~/.gemini/config/agy-ctx-governor.json`
- **Debounce State Store**:
  - Stored per conversation at `<artifactDirectoryPath>/scratch/.ctx-governor-state.json` (fallback `<os.tmpdir()>/.agy-ctx-governor-<id>.json`).
  - Single-shot per bucket (`healthy -> warn -> critical`), resets when `usedPct < 55%`, `noiseCooldownTurns: 8`.

### 2.2 `src/hooks/shortcut-hook.mjs` (`PreInvocation`)
- Exact-message matching (`^[!！]ctx(?:\s+...)?$`, case-insensitive; prose mentioning `!ctx` passes through untouched).
- Commands:
  - `!ctx` / `!ctx detail` / `!ctx <id|prefix>`: `systemMessage: ""` + `metadata.user_markdown` + `terminationBehavior: "terminate"` (0 tokens).
  - `!ctx m` / `!ctx m detail`: `errorMessage.userMessage` + `terminationBehavior: "terminate"` (0-token plain-text fallback for iOS Mobile).
  - `!ctx coach` / `!ctx 体检` / `!ctx 专家`: non-terminating `systemMessage` injecting telemetry + Expert Coach directive (renders as standard Markdown bubble across all surfaces including iOS).
- Strictly fail-open (`{}` + exit 0) on invalid stdin or unexpected error.

### 2.3 `src/hooks/governor-stop-hook.mjs` (`Stop`)
- **5 Hard Concurrency & Anti-Loop Guards**:
  1. `terminationReason === 'NO_TOOL_CALL'`
  2. `fullyIdle === true` (never interrupts active background commands or running subagents)
  3. `continuationActive !== true && Number(executionNum ?? 0) === 0`
  4. Root conversation only (`!(rootConversationId && conversationId && rootConversationId !== conversationId)`)
  5. Skips turns where `lastUserInput` was `!ctx coach`
- Expert directive enforces hard concurrency guardrail: never recommend switching to a new conversation while background tasks or subagents remain active; `/compact` preserves live background tasks and subagents.

### 2.4 `src/mcp/agy-ctx-mcp.mjs` (Opt-In Read-Only MCP)
- Zero-dependency newline-delimited JSON-RPC 2.0 stdio transport (`2025-06-18` / `2025-03-26` / `2024-11-05`).
- Tools (`readOnlyHint: true`):
  - `get_conversation_context({ conversation_id?, detail?, format? })` (~1.5 KB lean JSON or Markdown)
  - `list_recent_conversations({ limit? })`
- **Opt-In Policy**: Disabled by default to preserve 0 Turn-0 MCP schema overhead; enabled explicitly via `--with-mcp` (`scripts/install.mjs`, `install.sh`, `install.ps1`, `agy-ctx install --with-mcp`).

## 3. Verification Gates & Rollback

- **Automated Gates**:
  - `npm test` (including `tests/copilot-governor-mcp.test.mjs`, `tests/hooks.test.mjs`, `tests/plugin-invariants.test.mjs`)
  - `npm run check` (6 static invariants: zero deps, relative-only imports, acyclic graph, manifest/hooks integrity, privacy/security scan, syntax check)
  - `npm run package` (deterministic ZIP + SHA-256)
  - `agy plugin validate --strict .`
- **Rollback**:
  - Disable individual hooks in `hooks.json` (`"enabled": false`) or uninstall cleanly via `node scripts/install.mjs uninstall` (restores `settings.json` and `mcp_config.json` backups automatically).

## 4. Phase 2 Extension Anchors

- Optional automatic new-conversation creation via `ConversationService/CreateConversation` when Strategy A (Clean Handoff) is approved.
- Optional `.agy-handoff.md` workspace anchor file written alongside chat handoff cards.
- Optional `memory` MCP archival hook prior to new-conversation handoff.
