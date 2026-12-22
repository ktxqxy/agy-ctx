# `agy-ctx` Architecture & Contributor Guide

> Deep dive into system layering, WAL-safe read-only SQLite snapshots, zero-dependency Protobuf decoding, fork-clone deduplication, checkpoint separation, dual-mode Aux Pane hosting, and safe extension points.
>
> For complete as-built contracts, schemas, and acceptance gates, see [Technical Specification (As-Built)](./specs/2026-12-22-agy-ctx-spec.md).

---

## 1. Design Principles & Non-Negotiable Invariants

1. **Zero Runtime Dependencies**: `package.json` enforces `"dependencies": {}`. All functionality — SQLite reads, Protobuf wire decoding, HTTP/SSE hosting, CLI flag parsing, CJK visual-width geometry, statistical MLE/IQR math, and frontend UI — uses built-in Node.js `>=22.13` ESM modules and vanilla browser ESM.
2. **Strict Read-Only Host Safety**: Host Antigravity `.db` files, `transcript.jsonl`, and `app.asar` are never written to, patched, or locked for writes.
3. **Privacy-By-Construction**: Raw conversation bodies are never persisted or echoed in analytics outputs; `/statusline` strips PII keys immediately upon parse; API payloads rewrite home prefixes to `~`.
4. **Loopback Isolation**: HTTP/SSE surfaces refuse all non-loopback hosts, allow only `GET`/`HEAD`, enforce strict CSP and path-traversal checks, and issue zero external network calls.
5. **Zero Extra LLM Tokens by Default**: Passive telemetry reads local files out-of-band; bundled hooks ship disabled (`"enabled": false`).

---

## 2. End-to-End Dataflow

```mermaid
flowchart LR
    subgraph Disk["Host Disk (Read-Only Inputs)"]
        ROOTS["~/.gemini/antigravity-{cli,ide} & ~/.gemini/antigravity"]
        DBS["conversations/*.db (+ -wal/-shm/-journal)"]
        SUMDB["conversation_summaries.db"]
        JSONL["brain/{id}/.system_generated/logs/transcript*.jsonl"]
        CUST["Workspace & Global Rules / SKILL.md / mcp_config.json"]
    end

    subgraph Layer1["Layer 1: Discovery & Safe Readers"]
        SD["source-discovery.mjs"]
        PB["protobuf.mjs"]
        SR["sqlite-reader.mjs"]
        TR["transcript-reader.mjs"]
        QR["quota-reader.mjs"]
    end

    subgraph Layer2["Layer 2: Domain Analytics"]
        MD["models.mjs & pricing.mjs"]
        CA["context-analyzer.mjs"]
        CE["compaction-econ.mjs"]
        CF["cache-forensics.mjs"]
        SM["speed-metrics.mjs"]
        UL["usage-ledger.mjs"]
        SUB["subagent-rollup.mjs"]
    end

    subgraph Layer3["Layer 3: Unified Facade & Formatters"]
        IDX["src/core/index.mjs + formatters.mjs"]
    end

    subgraph Layer4["Layer 4: Thin Delivery Surfaces"]
        CLI["src/cli/{commands,doctor,statusline,tui}.mjs"]
        SIDECAR["sidecars/monitor/server.mjs + public/"]
        HOOK["src/hooks/guardrail-hook.mjs"]
    end

    ROOTS --> SD
    DBS --> SR
    SUMDB --> SR
    PB --> SR
    JSONL --> TR
    CUST --> CA

    SD --> IDX
    SR --> CA
    SR --> CF
    SR --> UL
    SR --> SUB
    TR --> CA
    TR --> CF
    TR --> UL
    TR --> SUB
    TR --> HOOK

    MD --> CA
    MD --> UL
    CA --> CE
    SM --> UL
    QR --> IDX

    CA --> IDX
    CE --> IDX
    CF --> IDX
    UL --> IDX
    SUB --> IDX

    IDX --> CLI
    IDX --> SIDECAR
    IDX --> HOOK
```

---

## 3. Module Dependency Layering

Dependencies flow strictly downward — lower layers never import upper layers, preventing circular imports and keeping `/statusline` and hooks fast:

| Layer | Modules | Responsibility |
| --- | --- | --- |
| **L0 Primitives** | `src/core/protobuf.mjs`, `src/core/models.mjs`, `src/core/formatters.mjs` | Pure wire decoding, model catalog & budget resolution, number/CSV/Markdown formatting |
| **L1 Read-Only I/O** | `src/core/source-discovery.mjs`, `src/core/sqlite-reader.mjs`, `src/core/transcript-reader.mjs`, `src/core/quota-reader.mjs` | Root discovery, WAL-safe SQLite snapshotting, incremental JSONL streaming, non-fatal `agy usage --json` cache |
| **L2 Analytics** | `src/core/pricing.mjs`, `src/core/speed-metrics.mjs`, `src/core/context-analyzer.mjs`, `src/core/compaction-econ.mjs`, `src/core/cache-forensics.mjs`, `src/core/subagent-rollup.mjs`, `src/core/usage-ledger.mjs` | Pure analytical computations (10-dim Hamilton apportionment, LangWatch cyclic `T*`, MLE TTL, Tukey IQR, incremental ledger & 90d archive) |
| **L3 Facade** | `src/core/index.mjs` | Unified `loadSessionSnapshot()` coordinator and clean re-exports |
| **L4 Surfaces** | `bin/agy-ctx.mjs`, `src/cli/*`, `sidecars/monitor/*`, `src/hooks/guardrail-hook.mjs`, `scripts/*` | CLI commands, `<30ms` `/statusline`, 4-Tab ANSI TUI, dual-mode Aux Pane server & vanilla web UI, opt-in hooks, lifecycle installer |

> **Fast-Path Exception**: `src/cli/statusline.mjs` imports only `formatters.mjs`, `models.mjs`, and `pricing.mjs` at startup, dynamically importing `src/core/index.mjs` only when `--live` is requested. This keeps stdin render latency under `30ms`.

---

## 4. WAL-Safe Read-Only SQLite Snapshot Strategy

Opening an active WAL-mode SQLite database directly in read-only mode can fail or trigger shared-memory (`-shm`) side effects; opening it read-write violates host safety. `withReadOnlySqlite()` in `src/core/sqlite-reader.mjs` implements a two-tier zero-mutation strategy:

```mermaid
flowchart TB
    START["inspectWalState(dbPath)"] --> CHECK{"Active -wal or -journal (size > 0)?"}
    CHECK -- "No (Clean DB)" --> STRAT_A["Strategy A: Open file:{uri}?mode=ro&immutable=1"]
    STRAT_A --> READ_A["Run read callback & close DB"]
    READ_A --> VERIFY{"Re-stat: (size, mtimeMs) unchanged & still no active WAL?"}
    VERIFY -- "Yes" --> DONE_A["Return result (readMode: immutable)"]
    VERIFY -- "No (Mid-read host write)" --> STRAT_B
    STRAT_A -- "SQLite error" --> STRAT_B

    CHECK -- "Yes (Active WAL/Journal)" --> STRAT_B["Strategy B: Verify totalCopyBytes <= 256 MiB"]
    STRAT_B --> MKTEMP["mkdtempSync(os.tmpdir()/agy-ctx-sqlite-*)"]
    MKTEMP --> COPY["Copy .db + optional -wal, -shm, -journal"]
    COPY --> OPEN_B["Open staged DB { readOnly: true } + PRAGMA query_only = ON"]
    OPEN_B -- "Stale -shm SQLite error" --> RETRY["Unlink staged -shm & retry once"]
    OPEN_B --> CLEAN["finally: rmSync(tempDir, { recursive: true, force: true })"]
    RETRY --> CLEAN
    CLEAN --> DONE_B["Return result (readMode: wal-staged)"]
```

Key properties:
- **Zero Host Mutation**: Verified both in unit tests and at runtime by `agy-ctx doctor` (compares pre/post `exists`, `size`, and `mtimeMs` on `.db`, `-wal`, and `-shm`).
- **Copy Budget Guard**: Rejects oversized staging copies above `256 MiB` (`ERR_SQLITE_COPY_BUDGET_EXCEEDED`) to protect disk I/O and `/tmp`.
- **No Temp Leak**: `rmSync(tempDir, { recursive: true, force: true })` always executes in `finally`.

---

## 5. Zero-Dependency Protobuf Decoding, Fork Deduplication & Checkpoints

### 5.1 Schema-Light Wire Decoding (`src/core/protobuf.mjs`)

Antigravity stores structured step and generation telemetry as binary Protobuf blobs inside SQLite tables (`trajectory_meta`, `trajectory_metadata_blob`, `gen_metadata`, `steps`, `parent_references`, and `conversation_summaries.db`).

`protobuf.mjs` implements a self-contained, resilient wire decoder supporting:
- Wire types `0` (64-bit `BigInt`-safe varint), `1` (`fixed64`), `2` (length-delimited bytes/UTF-8/packed varints), `3`/`4` (deprecated groups safely skipped with depth cap `32`), and `5` (`fixed32`).
- Built-in decoders for Google Protobuf `Timestamp`, `Duration`, and string maps.
- Graceful termination on truncated or unknown trailing wire bytes (never throws on schema additions in newer Antigravity builds).
- **Privacy Filter in `decodeStepRow()`**: Extracts only numeric lengths (`plannerThinkingLen`, `plannerResponseLen`, `summaryLength`) and structured tool metadata—raw prompt, thinking, and response text are discarded immediately.

### 5.2 Fork-Clone Deduplication

When an Antigravity conversation is forked, earlier steps are cloned into the child `.db`. Counting them in both parent and child would inflate cross-session usage and distort cache forensics.

`sqlite-reader.mjs` and `usage-ledger.mjs` prevent double-counting via three checks:
1. Reads `steps.metadata.f20.f4` (`originCascadeId`); any step where `originCascadeId !== currentConversationId` is marked `isClonedFromFork: true`.
2. Excludes generations whose `stepIndices` all reference cloned steps or whose `executionId` maps exclusively to cloned steps.
3. Honors `gen.extraMeta.fork_boundary_step_index` when present, excluding generations below the fork boundary.

### 5.3 Checkpoint Separation

Compaction checkpoints (`step_type === 23` or `step_payload.f30`, including `STEP_STATUS_CLEARED = 5` with summary/usage) are decoded separately from regular planner generations:
- In `usage-ledger.mjs`, checkpoint token consumption is emitted with `kind: 'compaction'` and summed into `compactionTokens` without inflating normal `turns` counts or distorting streaming TPS.
- In `context-analyzer.mjs`, a checkpoint occurring after the latest measured generation triggers `dataSource: 'post-compact-estimate'` (`postCompactPending: true`) until the next provider-measured turn arrives.

---

## 6. Dual-Mode Aux Pane Sidecar & Loopback Server

`sidecars/monitor/server.mjs` shares a single read-only data service layer (`createMonitorServices`) across three execution modes:

1. **`sidecar-sdk` Mode**: When launched by Antigravity with `ANTIGRAVITY_SIDECAR_WEB_PORT` set and `sidecar_sdk` importable, mounts routes directly onto `new SidecarApp()` (`/` page + `/health`, `/api/sessions`, `/api/snapshot`, `/api/usage`, `/api/audit`, `/api/export`).
2. **`sidecar-http` Fallback Mode**: If `ANTIGRAVITY_SIDECAR_WEB_PORT` is set without `sidecar_sdk`, binds `node:http` strictly to `127.0.0.1:$ANTIGRAVITY_SIDECAR_WEB_PORT` and validates `ANTIGRAVITY_SIDECAR_UI_TOKEN` via `crypto.timingSafeEqual` (`X-Antigravity-UI-Token`, `Authorization: Bearer`, or `?token=`).
3. **`standalone` Mode (`agy-ctx serve`)**: Binds `node:http` strictly to `127.0.0.1:3847` (or user-specified loopback `127.0.0.1` / `localhost` / `::1` and port).

### Live SSE Efficiency & Frontend Architecture

- **Fast Fingerprint Polling (`/api/events`)**: Before parsing SQLite on each SSE tick (default `3s`), computes a lightweight filesystem fingerprint (`conversationId|mtimeMs|sizeBytes|hasActiveWal|sessionCount`). If unchanged, emits only a tiny `event: heartbeat` without touching SQLite.
- **Vanilla Browser ESM Frontend (`sidecars/monitor/public/`)**: Zero frameworks, zero build step, zero external CDN requests, and zero `innerHTML` usage (constructs DOM nodes and inline SVG charts strictly via safe DOM APIs).

---

## 7. Extending `agy-ctx` Safely

### Adding a New Model or Protobuf Enum

1. Add the catalog entry to `buildCatalog()` in `src/core/models.mjs` (specify `id`, `displayName`, `family`, `provider`, `quotaPool`, `physicalWindowTokens`, `defaultAutoCompactTokens`).
2. If the model has a verified Protobuf numeric enum (`chat_model.f3` / `usage.f1`), add it to `MODEL_ENUM_MAP` in `src/core/models.mjs`.
3. Add any aliases to `ALIAS_MAP` if human/response slugs differ from canonical IDs.
4. Add reference USD/1M-token rates to `DEFAULT_PRICING_TABLE` in `src/core/pricing.mjs`.
5. Add unit tests in `tests/core-models.test.mjs` and `tests/core-usage-pricing-speed-quota.test.mjs`.

### Adding a Currency

1. Add the USD FX multiplier to `CURRENCY_RATES` and display symbol to `CURRENCY_SYMBOLS` in `src/core/pricing.mjs`.
2. Add ASCII fallback formatting in `src/cli/statusline.mjs` (`ASCII_CURRENCY_SYMBOLS`) and `sidecars/monitor/public/app.js` (`CURRENCY_SYMBOLS`) if needed.

### Adding a New CLI Flag or Subcommand

1. Declare the option schema strictly in `COMMAND_OPTIONS` (or `GLOBAL_OPTIONS`) in `src/cli/commands.mjs` (parsed with `node:util` `parseArgs({ strict: true })`).
2. Update both EN and ZH blocks in `renderHelp()`.
3. Ensure `--json`, `--lang zh`, `--ascii`, and `--no-color` all behave deterministically.
4. Add tests to `tests/cli-commands-doctor.test.mjs` and verify with `node scripts/check-invariants.mjs`.

### Preserving Core Invariants

Before submitting any change, run all verification gates:

```bash
npm run check                  # Zero-dep, privacy, read-only & loopback invariant audit
npm test                       # Full Node.js built-in test suite
agy plugin validate --strict . # Strict Antigravity plugin schema validation
```
