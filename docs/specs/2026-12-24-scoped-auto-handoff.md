# AGY Context Copilot (`v1.3.0`) — 3-Tier Scoped Auto-Handoff, Non-Destructive Archiving & Minimal `!ctx` Grammar

- **Date**: 2026-12-24
- **Status**: As-Built (`main` / `v1.3.0`)
- **Repository**: `https://github.com/ktxqxy/agy-ctx`
- **Builds On**:
  - [Core Telemetry Spec (`v1.0.0`)](./2026-12-22-agy-ctx-spec.md)
  - [Context Copilot & Opt-In MCP Spec (`v1.1.0`)](./2026-12-23-context-copilot-governor.md)
  - [Phase 2 Clean Handoff Spec (`v1.2.0`)](./2026-12-23-phase2-handoff-copilot.md)

## 1. Product Goal & Architecture

`v1.3.0` eliminates manual handoff confirmation friction for long-running tasks while keeping everyday chats strictly zero-disturbance by default. It introduces:
1. **3-Tier Scoped Auto-Handoff** (`session > workspace > global`, default `off`), controllable via 0-Token `!ctx auto` commands without touching git repositories.
2. **Non-Destructive Post-Handoff Source Archiving** (`ConversationService/UpdateConversation` with `archived: true`, strictly reversible and executed only after `CreateConversation` succeeds).
3. **Minimal, Zero-Bloat `!ctx` Command Grammar** with tiered `-h` / `--help` and full iOS mobile `m` support.

```mermaid
flowchart TD
    STOP["Stop Hook\n(governor-stop-hook.mjs)"] --> GUARDS{"5 Concurrency Guards\n(NO_TOOL_CALL, fullyIdle,\n!continuationActive, root, !ctx skip)"}
    GUARDS -->|Fail| ALLOW["decision: allow\n(0 tokens)"]
    GUARDS -->|Pass| ASSESS["4-Dim Health Assessment\n(governor-core.mjs)"]
    ASSESS --> RESOLVE["Resolve 3-Tier Auto Policy\n1. Session scratch state\n2. Machine workspaceOverrides\n3. Global default (off)"]
    RESOLVE --> CHECK{"Auto Mode on/run\nAND severity == critical\nAND !autoHandoffDone?"}
    CHECK -->|No| COACH["Normal Advisory Path\n(warn -> /compact, critical -> coach card)"]
    CHECK -->|Yes| LOCK["Set autoHandoffDone = true\nReturn decision: continue"]
    LOCK --> AGENT["Active Agent (1 shot)"]
    AGENT --> CLI["agy-ctx handoff create\n--artifact-dir [--archive-source]\n[--inherit-auto --chain-hops-left]"]
    CLI --> CREATE["CreateConversation\n(loopback Connect HTTP+JSON)"]
    CREATE -->|OK| POST["1. Update scratch anchor\n2. Pre-seed successor chain state\n3. Archive source (archived: true)"]
    CREATE -->|Fail| FALLBACK["Preserve anchor +\nKeep source untouched +\nSingle copyable fallback"]
```

## 2. Context Governance & `/compact` vs New Conversation Policy

> **Mandatory Documentation Sync Invariant**: Whenever any threshold, trigger condition, or decision rule in this section is modified in `src/hooks/governor-core.mjs`, `README.md`, `README.zh-CN.md`, and this specification **MUST** be updated in the same commit.

### 2.1 Four-Dimensional Health Thresholds (Balanced Defaults)

| Dimension | `warn` Condition | `critical` Condition |
| --- | --- | --- |
| **1. Fill Pressure** | `usedPct >= 65%` | `usedPct >= 80%`, OR (`turnsUntilAutoCompact <= 5` AND `usedPct >= 50%`) |
| **2. Compaction Fatigue** | `compactionCount >= 2` AND `usedPct >= 50%` | `compactionCount >= 2` AND `usedPct >= 65%` |
| **3. Duplicate-Read Noise** | `usedPct >= 45%` AND (`dupCount >= 4` OR `dupWastedTokens >= 20,000`) | — |
| **4. Prompt-Cache Churn** | `usedPct >= 50%` AND (`avoidableBreakCount >= 2` OR `breakCount >= 3`) | — |

Hysteresis reset: when `usedPct < 55%` (`resetBelowPct`), `lastBucket` resets to `healthy`, `lastSoftBrakeTriggered` resets to `false`, and `autoHandoffDone` resets to `false`.

### 2.2 `/compact` vs New Conversation Decision Matrix

1. **Hard Concurrency Veto (Overrides All)**: If background tasks or child subagents are running, switching to a new conversation is **strictly forbidden** (it severs callbacks). Advise waiting or using `/compact` (which preserves active background tasks and subagents).
2. **Numeric Lean (`prefer_new_chat`)**: Recommended when **any** of the following holds:
   - `compactionCount >= 2` (repeated compaction fidelity loss)
   - `usedPct >= 82%` (near auto-compact cliff)
   - `breakCount >= 3` AND `usedPct >= 65%` (cache economics collapsed)
3. **Numeric Lean (`prefer_compact`)**: Recommended when a `warn`/`critical` threshold fires **without** meeting the 3 new-chat criteria above (e.g., `65%..81.9%` fill, 0–1 prior compactions, bloat mainly from file reads / terminal output).
4. **Semantic Override**: The Coach prompt allows the active Agent to tilt toward a new conversation at clean milestone boundaries (or after heavy debugging dead-ends), or toward targeted `/compact` mid-implementation of a tightly coupled task.

## 3. Three-Tier Auto-Handoff Policy & Safety Contracts

### 3.1 Precedence (`session > workspace > global`)

| Tier | Storage Location | Scope & Git Safety | Override Semantics |
| --- | --- | --- | --- |
| **1. Session** | `<artifactDirectoryPath>/scratch/.ctx-governor-state.json` (`autoHandoff`) | Bound to single `conversationId`; 0 git pollution | Explicit `mode: "off"` overrides Tiers 2 & 3; `!ctx auto reset` removes key to restore inheritance |
| **2. Workspace** | `~/.gemini/config/agy-ctx-governor.json` (`workspaceOverrides`) | Machine-local longest normalized path prefix match against `workspacePaths` / `cwd`; 0 repo files written | Managed via `!ctx auto project <on\|run\|off\|reset> [chain]` or JSON |
| **3. Global** | `~/.gemini/config/agy-ctx-governor.json` (`handoff.autoMode`) | Machine default | Ships `"off"`, `autoChain: false`, `maxChainHops: 3`, `postHandoffOldSession: "keep"` |

### 3.2 Modes, Trigger Gate & Circuit Breakers
- **Modes**:
  - `off`: Advisory coach cards only (default).
  - `on` (silent stage): On `critical`, automatically creates the successor conversation with a prompt instructing it to absorb context, briefly confirm readiness, and **wait for the user without editing files or running mutating commands**.
  - `run` (auto-continue): On `critical`, creates the successor conversation and instructs it to immediately continue explicit unfinished tasks (or wait if all tasks are done).
- **Critical-Only Auto Gate**: `shouldAutoExecuteHandoff` requires `severity === "critical"` AND (`lean === "prefer_new_chat"` OR `usedPct >= criticalPct`). `warn` levels never auto-create conversations.
- **Anti-Duplicate Lock**: Once triggered, `autoHandoffDone: true` is persisted in the session state file so follow-up messages never spawn duplicate conversations (reset only when `usedPct < 55%` or on explicit `!ctx auto on|run`).
- **Chain Hop Circuit Breaker**: When `chain` is enabled, `agy-ctx handoff create --inherit-auto <on|run> --chain-hops-left <n>` tags the successor with `auto-<mode>` and pre-seeds `<brainRoot>/<newId>/scratch/.ctx-governor-state.json`. At `hopsRemaining === 0`, `seedSuccessorAutoState` writes `{ mode: "off", chain: false, chainExhausted: true }`, preventing runaway overnight loops.
- **Non-Destructive Source Archiving**: When `postHandoffOldSession === "archive"` (or `--archive-source`), `archiveSourceConversation` invokes `ConversationService/UpdateConversation` (`archived: true`, `tags: ["handed-off"]`) **strictly after** `CreateConversation` returns a valid `newId`. Transcripts, `.db`, and scratch anchors stay intact and reversible. Failure to archive never invalidates a successful handoff.

## 4. Minimal `!ctx` Command Grammar (Zero Legacy Baggage)

| Command | Tokens | Behavior |
| --- | :---: | --- |
| `!ctx` / `!ctx d` (`detail`) / `!ctx <id> [d]` | 0 | Compact / 10-dim detail card; shows active Auto-Handoff badge when enabled |
| `!ctx m ...` | 0 | Mobile plain-text modifier (`errorMessage`) combinable with any 0-token command including `-h` and `auto` |
| `!ctx coach` | 1 turn | Read-only diagnosis (0 writes) -> `/compact` or handoff prompt card |
| `!ctx new` | 1 turn | Draft Clean Handoff card & await user confirmation (0 writes) |
| `!ctx go` | 1 turn | Immediately write anchor + call `CreateConversation` (+ archive source if enabled) |
| `!ctx auto` | 0 | Show active mode, winning tier, chain hops remaining, old-session policy & trigger rules |
| `!ctx auto on [chain]` / `run [chain]` | 0 | Enable session auto-handoff (single-hop by default; `chain` up to `maxChainHops`) |
| `!ctx auto off` / `reset` | 0 | Explicit session disable (beats upper tiers) / remove session override |
| `!ctx auto project <on\|run\|off\|reset> [chain]` | 0 | Set or clear workspace override in local machine config |
| `!ctx -h` / `--help` / `?` / `!ctx auto -h` | 0 | Tiered help (compact top-level cheat sheet / focused `auto` guide) |

## 5. Verification Gates & Rollback

- **Gates**: `npm test` (190/190), `npm run check` (6/6 invariants), `agy plugin validate --strict .` (0 errors, 0 warnings), `agy-ctx doctor` (9/9), `npm run package` (ZIP + SHA-256), and GitHub Actions (`ci.yml` Ubuntu/Windows Node 22/24 + independent `macos-compat.yml`).
- **Rollback**: Issue `!ctx auto off` (session), `!ctx auto project reset` (workspace), or set `handoff.autoMode: "off"` and `handoff.postHandoffOldSession: "keep"` in `~/.gemini/config/agy-ctx-governor.json`.
