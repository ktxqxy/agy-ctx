# AGY Context Copilot Phase 2 — Clean Handoff & Opt-In Memory Archival (`v1.2.0`)

- **Date**: 2026-12-23
- **Status**: As-Built (`feat/phase2-handoff` / `v1.2.0`)
- **Repository**: `https://github.com/ktxqxy/agy-ctx`
- **Builds On**: [Context Copilot & Opt-In MCP Spec (`v1.1.0`)](./2026-12-23-context-copilot-governor.md)

## 1. Product Goal & Information Architecture

Phase 2 closes the "last mile" of Clean Handoff across **CLI, Desktop App, Remote Control Web, and iOS/Android Mobile** while strictly preserving `agy-ctx`'s core invariants: **zero third-party runtime dependencies**, **zero default workspace git pollution**, **strict read-only host SQLite access**, and **explicit user authorization before any side-effecting write or conversation creation**.

```mermaid
flowchart LR
    USER["User Prompt\n(!ctx handoff / !ctx handoff go / confirm)"] --> PRE["PreInvocation Hook\nsrc/hooks/shortcut-hook.mjs"]
    PRE -->|"!ctx handoff (draft)"| DRAFT["Inject Draft Protocol\n(0 writes, awaits user OK)"]
    PRE -->|"!ctx handoff go (authorized)"| EXEC["Inject Immediate Handoff Protocol"]

    DRAFT --> AGENT["Active Agent Turn"]
    EXEC --> AGENT

    AGENT -->|"Explicitly confirmed"| CLI["agy-ctx handoff create\nsrc/core/handoff.mjs"]
    CLI --> GUARD{"Loopback & Active\nSubagent Check\n(ListConversations)"}
    GUARD -->|"Running children"| BLOCK["Refuse (ACTIVE_SUBAGENTS)\nAdvise /compact or wait"]
    GUARD -->|"Idle / --force"| ANCHOR["Atomic Anchor Write\nscratch/handoff-<id>.md\n(+ opt-in .agy-handoff.md)"]
    ANCHOR --> CREATE["POST ConversationService\n/CreateConversation"]
    CREATE -->|"OK"| LINK["Update Anchor Header +\nReturn conversation://<id>"]
    CREATE -->|"SANDBOX_BLOCKED / MISSING_ENV"| FALLBACK["Anchor Preserved +\nManual Copy Fallback"]

    AGENT -.->|"Opt-in config only\n+ explicit user OK"| MEM["Optional Memory MCP\n(e.g. memory:record_memory)"]
```

## 2. Core Modules & Contracts

### 2.1 `src/core/handoff.mjs` (Zero-Dependency Clean Handoff Engine)
- **Strict Loopback Validation (`parseLoopbackLsAddress`)**:
  - Only allows `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` (no URL scheme, no path/query/userinfo, port `1..65535`).
  - Prevents `ANTIGRAVITY_CSRF_TOKEN` from ever being sent off-machine.
- **Workspace Path Safety (`sanitizeWorkspaceFilename`)**:
  - Rejects absolute paths, null bytes, and `..` path traversal segments.
- **Model Preservation (`resolveHandoffModel`)**:
  - Priority: explicit `--model` > inferred tier from current session snapshot (`hydrogen`/`flash_lite` -> `flash_lite`, `helium`/`flash` -> `flash`, Pro/Neon/Carbon/Claude/Orchestrator -> `pro`) > `defaultModelFallback` (`pro`).
  - Prevents silent downgrade to `ConversationService`'s default `"flash"` model on handoff.
- **Git-Clean Anchor Persistence (`writeHandoffAnchor`)**:
  - Default primary anchor: `<artifactDir>/scratch/handoff-<shortId>.md` (falls back to `$ANTIGRAVITY_APP_DATA_DIR/brain/<id>/scratch/handoff-<shortId>.md`, then `os.tmpdir()`).
  - Workspace `.agy-handoff.md` is **disabled by default** (`writeWorkspaceHandoffFile: false`) so `git status` is never polluted unless the user opts in via config or `--workspace-file`.
  - Uses atomic write (`*.tmp.<pid>.<ts>` -> `fs.renameSync`) and updates the header with `Target Conversation` + `conversation://<newId>` after creation succeeds.
- **Concurrency Guard (`checkActiveChildConversations`)**:
  - Queries `ConversationService/ListConversations` (`parentConversationId: <currentId>`) before creating a new conversation; refuses with `code: "ACTIVE_SUBAGENTS"` if any child is `RUN_STATE_RUNNING` or `RUN_STATE_CANCELLING` (overridable only via `--force`).
- **Graceful Degradation**:
  - If `CreateConversation` fails (`SANDBOX_BLOCKED` HTTP 403 / `ECONNREFUSED`, `MISSING_ENV`, `TIMEOUT`, `HTTP_ERROR`), the persisted anchor file is preserved and structured `fallbackHint` + `manualPromptReady: true` is returned so the handoff prompt is never lost.

### 2.2 CLI Surface (`agy-ctx handoff`)
- Syntax: `agy-ctx handoff [create|anchor] [options]`
- Supports `--title`, `--prompt`, `--prompt-file` (recommended to avoid shell escaping), `--stdin`, `--model`, `--tag` (repeatable), `--project-id`, `--environment-id`, `--session`, `--artifact-dir`, `--workspace`, `--workspace-file`, `--workspace-filename`, `--no-scratch`, `--anchor-only`, `--dry-run`, `--force`, `--json`, `--lang en|zh`.
- Also adds missing `--with-mcp` flag declaration to `agy-ctx install` / `agy-ctx uninstall` in `src/cli/commands.mjs`.

### 2.3 Hooks & Configuration Contract
- **New Chat Shortcuts (`src/hooks/shortcut-hook.mjs`)**:
  - `!ctx handoff` / `!ctx new` / `!ctx switch` / `!ctx 交接` / `!ctx 换窗`: Drafts the Clean Handoff card with zero side effects and waits for user confirmation.
  - `!ctx handoff go` / `!ctx handoff now` / `!ctx 立即交接`: User explicitly authorizes immediate scratch anchor write + `agy-ctx handoff create` execution (still enforcing the concurrency guard).
  - Preserves `!ctx h` as `!ctx help` (full backward compatibility).
- **Stop Hook (`src/hooks/governor-stop-hook.mjs`)**:
  - Skips auto-trigger on turns initiated by `!ctx handoff ...` (in addition to `!ctx coach ...`).
- **Configuration (`ctx-governor.config.json`)**:
  ```json
  {
    "handoff": {
      "writeScratchAnchor": true,
      "writeWorkspaceHandoffFile": false,
      "workspaceHandoffFilename": ".agy-handoff.md",
      "autoCreateConversation": true,
      "defaultTags": ["handoff", "agy-ctx"],
      "defaultModelFallback": "pro",
      "memoryArchival": {
        "enabled": false,
        "toolHint": "memory:record_memory",
        "maxSuggestions": 2
      }
    }
  }
  ```
- **Decoupled Opt-In Memory Archival**:
  - `handoff.memoryArchival.enabled` ships `false` by default so open-source users without a memory MCP experience zero noise or tool hallucinations.
  - When explicitly enabled by a user, `!ctx coach` (Strategy A) and `!ctx handoff` suggest at most `maxSuggestions` durable cross-session architectural decisions/pitfalls and **strictly require explicit user approval before invoking `toolHint`**.

## 3. Verification Gates & Rollback

- **Automated Gates**:
  - `npm test` (including `tests/phase2-handoff.test.mjs` with a real loopback HTTP mock of `ConversationService`)
  - `npm run check` (6 static invariants: zero deps, relative-only imports, acyclic graph, manifest/hooks integrity, privacy/security scan, syntax)
  - `npm run package` (deterministic ZIP + SHA-256)
  - `agy plugin validate --strict .` (0 errors, 0 warnings)
  - `agy-ctx doctor` (9/9 read-only checks)
- **Rollback**:
  - Set `handoff.autoCreateConversation: false` and `handoff.memoryArchival.enabled: false` in `ctx-governor.config.json`, or revert to tag `v1.1.0` (`eac0b66`).

## 4. Phase 3 Extension Anchors

- Optional post-handoff source conversation tagging/archiving via `ConversationService/UpdateConversation` (`tags: ["handed-off"]`, opt-in `archived: true`).
- README animated terminal/Web/iOS showcase assets & official Antigravity Plugin Marketplace submission package.
