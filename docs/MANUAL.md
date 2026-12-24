# `agy-ctx` User & Power-User Manual

> Complete reference for metrics, mathematical formulas, data provenance, CLI workflows, `/statusline` styling, 4-Tab TUI keybindings, Aux Pane Web UI, bundled Skills, and opt-in Guardrail Hooks.
>
> Looking for the authoritative engineering specification? See [Technical Specification (As-Built)](./specs/2026-12-22-agy-ctx-spec.md).

---

## Table of Contents

1. [Context Window Metrics & Provenance](#1-context-window-metrics--provenance)
2. [Compaction Economics & ROI](#2-compaction-economics--roi)
3. [Prompt-Cache Forensics & Adaptive TTL](#3-prompt-cache-forensics--adaptive-ttl)
4. [Speed, Multi-Period Usage, Pricing & Quota Pace](#4-speed-multi-period-usage-pricing--quota-pace)
5. [Subagent Rollup & Runaway Alerts](#5-subagent-rollup--runaway-alerts)
6. [CLI Recipes & Export Formats](#6-cli-recipes--export-formats)
7. [Adaptive `/statusline` Configuration](#7-adaptive-statusline-configuration)
8. [4-Tab Interactive ANSI TUI](#8-4-tab-interactive-ansi-tui)
9. [Aux Pane Web UI & Local HTTP/SSE API](#9-aux-pane-web-ui--local-httpsse-api)
10. [Bundled Agent Skills](#10-bundled-agent-skills)
11. [Lifecycle Hooks (`hooks.json`)](#11-lifecycle-hooks-hooksjson)

---

## 1. Context Window Metrics & Provenance

### 1.1 Data Provenance Hierarchy (`dataSource`)

Every context snapshot explicitly reports `context.dataSource` so you always know whether a figure is provider-measured or estimated:

| `dataSource` | Meaning | How `usedTokens` Is Computed |
| --- | --- | --- |
| `provider-usage` | **Authoritative** latest measured generation from SQLite `gen_metadata` | `inputTokens + cacheReadTokens` reported by the model provider |
| `post-compact-estimate` | Transitional estimate immediately after a compaction checkpoint (before the next provider turn finishes; `postCompactPending: true`) | `staticPrefixBaseline + summaryOutputTokens + postCheckpointStepEstimate` |
| `client-estimate` | Host-side context estimate when provider usage is absent | `ContextWindowMetadata.estimatedTokensUsed` (or `breakdownTotalTokens`) |
| `transcript` | Derived from `transcript.jsonl` when SQLite telemetry is unavailable | Measured turn tokens, or `ceil(utf8Bytes / 4)` step estimate |
| `empty` | No measured turns or steps recorded yet | `0` |

Whenever byte-to-token estimation is used (transcript steps, file reads, startup tax), `agy-ctx` applies the transparent rule `ceil(utf8Bytes / 4)` (`estimationRule: "ceil(utf8Bytes / 4)"`).

### 1.2 Physical Window vs Effective Auto-Compact Budget (`budgetSource`)

Antigravity distinguishes a model's **physical provider context window** from its **active auto-compact ceiling** (for example, Gemini 4 / 3.8 / 3.1 models have a `1,048,576`-token physical window but default to a `512,000`-token auto-compact budget).

`resolveEffectiveContextBudget` resolves `effectiveBudgetTokens` and `autoCompactTokens` in strict precedence order:

1. **`env-override`**: Valid `AGY_CLI_AUTO_COMPACT_OVERRIDE` environment variable. Accepts integers (`700000`), suffixed values (`800K`, `0.5M`), or percentages of physical window (`80%`), clamped to `[1, physicalWindowTokens]`.
2. **`host-reported`**: Positive `max_context_tokens` reported in Antigravity's `ContextWindowMetadata` (or `/statusline` payload).
3. **`catalog-default`**: Built-in catalog default (`512,000` for Gemini 1M models; `1,000,000` for Claude 5.5 / 4.6; `200,000` for Claude 4.5; `400,000` for GPT-5; `131,072` for GPT-OSS 120B; `128,000` for GPT-4o).

Budget arithmetic invariants hold strictly on every snapshot:
- `freeSpaceTokens = max(0, effectiveBudgetTokens - usedTokens)`
- `overflowTokens = max(0, usedTokens - effectiveBudgetTokens)`
- `usedPct = (usedTokens / effectiveBudgetTokens) * 100`
- `physicalUsedPct = (usedTokens / physicalWindowTokens) * 100`

### 1.3 10-Dimension Exact Apportionment (Hamilton / Largest Remainder Method)

`agy-ctx` decomposes `usedTokens` across 10 canonical dimensions:

1. `systemPrompt` — System prompt & built-in tool declarations
2. `skills` — Loaded `SKILL.md` instructions and skill index
3. `rules` — Always-on rules and workspace instructions
4. `mcpTools` — MCP tool schemas and MCP tool responses
5. `files` — File reads, edits, and code search outputs
6. `terminal` — Shell commands and terminal output
7. `web` — Web search, URL fetches, and browser subagent output
8. `thinking` — Model reasoning / thinking blocks
9. `assistant` — Assistant responses and compaction summaries
10. `userMessages` — User prompts

Raw weights combine host `TokenBreakdown` groups with transcript/step dynamic weights, then pass through **Hamilton / Largest Remainder integer apportionment**:

1. For each positive weight $w_i$ with total weight $W = \sum w_j$, compute exact quota $q_i = (w_i / W) \cdot T$.
2. Assign base integer $\lfloor q_i \rfloor$ and record fractional remainder $r_i = q_i - \lfloor q_i \rfloor$.
3. Distribute the remaining $T - \sum \lfloor q_i \rfloor$ tokens one-by-one in descending order of $r_i$ (tie-breaking deterministically by weight, then index).

**Invariant**: `sum(dimensions[0..9].tokens) === usedTokens` with **zero rounding drift**.

### 1.4 Top Context Hogs & Duplicate File Reads

- **Top Context Hogs**: Ranks the top 10 concrete tool payloads (file reads, shell outputs, web fetches, MCP responses, file edits) by estimated tokens and percentage share of `usedTokens`.
- **Duplicate File Reads**: Tracks chronological `(path, startLine..endLine)` reads per file:
  - Two reads overlap when `a.start <= b.end && b.start <= a.end` (omitted line bounds default to `1..Infinity`).
  - Overlapping reads of an unchanged file are flagged as redundant, accumulating `duplicateReadCount` and `wastedTokens`.
  - **Edit Reset**: Any intervening write/edit tool (`edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`) on the same file clears its seen ranges so post-edit verification reads are **not** falsely marked redundant.

### 1.5 Turn-0 Startup Tax Audit (`audit skills` / `audit startup`)

Scans workspace and global Antigravity customization paths and strictly separates **always-on Turn-0 baseline** from **on-demand** tokens:

- **Turn-0 Always-On Baseline (`totalBaselineTokens`)**:
  - `workspaceInstructions`: `GEMINI.md`, `AGENTS.md`, `CLAUDE.md` (warns above `4,000` tokens).
  - `rules`: `rules/*.md` with `trigger: always_on` / `always` / unset or `alwaysApply: true` (warns above `2,000` tokens).
  - `skillsIndex`: Each `SKILL.md` YAML frontmatter `name: description` + 32 bytes framing (warns on missing frontmatter/description or descriptions `>300` chars).
  - `mcpSchemas`: Enabled servers in `mcp_config.json` / `.mcp.json` (uses `max(ceil(schemaBytes/4), toolCount * 200)`, defaulting to `6` tools × `200` tokens = `1,200` tokens per server when tool schemas are not embedded; warns at `>=5` servers or `>8,000` tokens).
  - Emits an overall warning if `totalBaselineTokens > 20,000`.
- **On-Demand Footprint (`totalOnDemandTokens`)**:
  - `skillsFullBody`: Markdown bodies of `SKILL.md` files (loaded only when invoked).
  - Conditional rules: Rules with `trigger: model_decision | manual | glob | on_demand | conditional` or `alwaysApply: false`.

### 1.6 Orchestrator Planner vs Executor Split

When using Antigravity Orchestrator models (`Orchestrator (Neon/Carbon/Argon/Hydrogen)` or mixed `plannerModelEnum` / `executionModelEnum`), `agy-ctx` tracks Planner and Executor sides separately: model ID, generation count, peak context tokens, latest context tokens, and compactions per side.

---

## 2. Compaction Economics & ROI

Compacting too late wastes cached re-reads every turn; compacting too early triggers cold-cache re-read churn. `agy-ctx` quantifies both sides mathematically.

### 2.1 Read Amplification

$$\text{Read Amplification} = \max\left(1.0,\ \frac{\sum_{i} U_i}{U_0 + \sum_{i \ge 1} \max(0,\ U_i - U_{i-1})}\right)$$

where $U_i$ is measured prompt tokens on turn $i$. A Read Amplification of `8.0×` means every net context token has been re-sent to the model an average of 8 times across turns.

### 2.2 LangWatch Cyclic Cost Model & Optimal Compaction Band

Given post-compact baseline $B$, average positive per-turn context growth $d$, effective cached read weight $c_{\text{read}}$ (blending observed cache hit ratio between `0.1` cached and `1.0` fresh), fresh input weight $c_{\text{fresh}} = 1.0$, output weight $c_{\text{out}} = 5.0$, summary output size $S_{\text{out}} = 3{,}000$, and expected cold rework $R_{\text{cold}}$ (default `3,000`, automatically calibrated from observed historical rework when available):

For any candidate compaction threshold $T \in [B + 2d,\ 0.92 \times \text{effectiveBudget}]$:

- Cycle length: $K = \max(1,\ \lfloor (T - B) / d \rfloor)$, with end-of-cycle context $T_{\text{end}} = B + K d$
- Turn loop cost: $C_{\text{loop}}(K) = K(c_{\text{read}} B + c_{\text{fresh}} d) + c_{\text{read}} d \frac{K(K - 1)}{2}$
- Compaction call cost: $C_{\text{compact}} = c_{\text{read}} T_{\text{end}} + c_{\text{out}} S_{\text{out}}$
- Post-compact cold-cache & rework penalty: $C_{\text{cold}} = \max(0,\ c_{\text{fresh}} - c_{\text{read}}) B + c_{\text{fresh}} R_{\text{cold}}$
- Amortized cost per turn: $\bar{C}(T) = \frac{C_{\text{loop}}(K) + C_{\text{compact}} + C_{\text{cold}}}{K}$

The continuous analytical optimum is:

$$K^* = \sqrt{\frac{2\left(c_{\text{fresh}} B + c_{\text{out}} S_{\text{out}} + c_{\text{fresh}} R_{\text{cold}}\right)}{c_{\text{read}} \cdot d}}, \qquad T^* = B + K^* d$$

- **Optimal Band**: Thresholds within `+5%` of minimum amortized cost, bounded cleanly within `[0.85 * T*, 1.15 * T*]` and `[minT, maxT]`.
- **Recommendation States**:
  - `stay`: Below optimal band with `>3` turns remaining — do not compact prematurely.
  - `prepare`: Inside lower optimal band or `<=3` turns to `T*` — wrap up current subtask cleanly.
  - `compact-now`: At or past `T*` (or `<=1` turn away inside the band) — economic sweet spot to run `/compact`.
  - `overdue`: Past upper optimal band or `>=85%` of effective budget — high read amplification / approaching auto-compact.
  - `insufficient-data`: Fewer than 2 positive-growth turns available.
- **Projected 10-Turn Savings**: Token-equivalent savings over the next 10 turns if compacting now versus continuing uncompacted.

### 2.3 Compaction ROI & 10-Turn File Re-Read Rework

`agy-ctx` detects every real compaction event from three sources (deduplicated):
1. Explicit SQLite checkpoints (`step_type === 23` / `step_payload.f30`)
2. Explicit `transcript.jsonl` checkpoints (`CHECKPOINT` / `COMPACTION` / `CONTEXT_COMPACTION`)
3. Empirical `>30%` same-model prompt drops without an explicit checkpoint

For each compaction, it scans the **next 10 turns** (`reworkScanTurns = 10`) for reads of files that had already been read before the checkpoint:
- `freedTokens = max(0, preCompactTokens - postCompactTokens)`
- `reworkTokens = sum(ceil(charLength / 4))` across post-compaction re-reads of pre-compaction files
- `netFreedTokens = freedTokens - reworkTokens`
- `roiRatio = netFreedTokens / freedTokens`

A low or negative `roiRatio` tells you the compaction summary dropped active working-set details and forced immediate re-reads.

---

## 3. Prompt-Cache Forensics & Adaptive TTL

### 3.1 Cache Break Detection

A transition from turn `i - 1` to turn `i` is classified as a **Cache Break** if either condition holds:
- **Significant Drop**: `cacheReadTokens < prevTotalPrompt * 0.80` **and** `prevTotalPrompt - cacheReadTokens >= 1,000` tokens; OR
- **Low Warm Hit**: `cacheHitPct < 50%` when `prevTotalPrompt >= 2,000` and `cacheReadTokens < prevTotalPrompt * 0.95`.

### 3.2 All 11 Root Causes in Exact Priority Order

When a break occurs, `agy-ctx` checks local/structural causes **first** (1–8) before attributing to time/eviction causes (9–11):

| Priority | Cause ID | Category | Avoidable? | Trigger Signal |
| :---: | --- | --- | :---: | --- |
| 1 | `compaction` | Structural reset | No | DB or transcript compaction checkpoint between turns |
| 2 | `model_switch` | Structural reset | No | Canonical model ID changed between turns |
| 3 | `rewind` | Local invalidation | Yes | Conversation rewind / discarded steps detected |
| 4 | `skill` | Local invalidation | Yes | Dynamic `SKILL.md` read or DB `Skills` breakdown growth (`>+50` tok / new skill child) |
| 5 | `tools` | Local invalidation | Yes | Declared `Tools`/`Mcp Tools` child signature changed, token footprint delta `>=50`, or new dynamic/MCP tools introduced |
| 6 | `plan_mode` | Local invalidation | Yes | `enter_plan_mode` / `exit_plan_mode` transition between turns |
| 7 | `system_message` | Local invalidation | Yes | `SYSTEM_MESSAGE` step (step type `101` or transcript event) injected mid-session |
| 8 | `error` | Local invalidation | Yes | `ERROR_MESSAGE` step (type `17`), failed generation, or retry between turns |
| 9 | `ttl_expired` | Time expiry | Yes | Clean inter-turn idle gap `>= estimatedTtlMs` |
| 10 | `likely_ttl_expired` | Cooling expiry | Yes | Clean idle gap in `[0.70 * estimatedTtlMs, estimatedTtlMs)` |
| 11 | `cache_evicted` | Provider eviction | No | Clean idle gap `< 0.70 * estimatedTtlMs` (also flags `responseModel` route-variant shifts if observed) |

> **CLI Summary Highlight**: The compact CLI view highlights the 7 primary operational causes (`ttl_expired`, `likely_ttl_expired`, `cache_evicted`, `skill`, `tools`, `plan_mode`, `system_message`), while `--events` and `--json` expose all 11 causes in full.

### 3.3 Adaptive Time-Decayed MLE TTL Learning

Only **clean observations** (excluding all 8 structural/local causes above) feed the per-model-family TTL learner:

- **Exponential Time Decay**: Each observation of age $a$ days receives weight $w = \exp(-a \cdot \ln 2 / 14)$ (14-day half-life).
- **Logistic Survival Likelihood**:
  $$P(\text{survive} \mid g, \tau) = (1 - 2\epsilon) \cdot \frac{1}{1 + \exp\left(\frac{g - \tau}{s \cdot \tau}\right)} + \epsilon$$
  with default slope $s = 0.15$ and noise floor $\epsilon = 0.005$.
- **Log-Normal Prior Regularization**: Centered at `300,000 ms` (5 minutes) with $\sigma = 0.75$ and prior strength `1.0`.
- **Optimization**: Evaluates a coarse grid across `[30s .. 60m]` followed by `1s` local refinement around the best grid point.
- **Confidence Levels**:
  - `override`: Explicit `--ttl-override <sec>` (highest precedence).
  - `learned`: Effective sample weight `>= 5` with both hits & misses (or strong one-sided likelihood improvement).
  - `prior`: Small/one-sided samples smoothly shrink toward the 5-minute prior in log-space.

### 3.4 8-Bucket Survival Curve, Warmth Countdown & Efficiency Score

- **8-Bucket Survival Curve**: `0-1m`, `1-2m`, `2-3m`, `3-5m`, `5-7m`, `7-10m`, `10-15m`, `>15m` — shows hits, misses, total samples, and survival % per gap bucket.
- **Live Warmth Countdown**: Based on elapsed time since last measured turn relative to active model TTL:
  - `warm`: `elapsed < 70%` of TTL
  - `cooling`: `70% <= elapsed / TTL < 100%`
  - `expired`: `elapsed >= 100%` of TTL
  - `unknown`: Missing timestamp or TTL
- **Cache Efficiency Score** (`0..100`):
  $$\text{Score} = 0.70 \times \text{OverallHitPct} + 0.30 \times \max\left(0,\ \left(1 - \frac{\text{AvoidableBreaks}}{\text{Transitions}}\right) \times 100\right)$$

---

## 4. Speed, Multi-Period Usage, Pricing & Quota Pace

### 4.1 Anti-Distortion Streaming Speed (Buffered Tail Flush + Tukey 1.5× IQR)

Short buffered responses often flush in milliseconds and produce fake `2,000+ tok/s` spikes. `agy-ctx` filters distortion in two stages:

1. **Buffered Tail Flush Exclusion**: Drops a generation from TPS statistics if any condition holds:
   - `streamingMs <= 0` or missing
   - `outputTokens < 4`
   - `streamingMs < 120 ms` **and** `outputTokens >= 15` tokens
   - Raw `outputTokens / (streamingMs / 1000) > 600 tok/s`
2. **Tukey 1.5× IQR Fencing** (when `n >= 4`): Computes R-7 interpolated $Q_1$, $Q_3$, and $\text{IQR} = Q_3 - Q_1$, keeping only inliers within $[Q_1 - 1.5\,\text{IQR},\ Q_3 + 1.5\,\text{IQR}]$ before computing `avgTps`, `medianTps`, and `peakTps`.
3. **TTFT Latency**: Computes `ttftAvgMs`, `ttftP50Ms`, and `ttftP90Ms` (R-7 linear interpolation), plus `errorCount`, `errorRatePct`, and `totalRetries`.

### 4.2 Cross-Session Ledger, Incremental Cache & 90-Day Archive

- Discovers conversations across `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, `~/.gemini/antigravity-ide`, `ANTIGRAVITY_APP_DATA_DIR`, `AGY_CTX_DATA_DIRS`, and `--data-dir`.
- Excludes cloned fork steps (`originCascadeId !== currentConversationId` and `fork_boundary_step_index`) so forked branches are never double-counted.
- Tracks compaction checkpoint spend separately in `compactionTokens`.
- **Incremental Indexing**: Caches parsed sessions by `(filePath, mtimeMs, sizeBytes)` in `<cacheDir>/ledger-cache.json` (pass `--cache-dir <dir>`).
- **90-Day Historical Archive**: Automatically rolls sessions older than 90 days into `<cacheDir>/archive-90d.json`, preserving long-term spend and heatmap history even after old `.db` files are pruned.
- **5-Period Quick Summary**: Always computes `today`, `week` (7d), `month` (30d), `year` (365d), and `allTime`.
- **52-Week Quartile Heatmap**: Generates 53 weekly columns (365–371 days) ending today with intensity levels `0` (inactive) and `1..4` partitioned by active-day quartiles `Q1 / Q2 / Q3`.

### 4.3 Multi-Currency Reference Pricing

`agy-ctx` includes transparent API-equivalent reference pricing (USD per 1M tokens for `input`, `cacheRead`, `cacheWrite`, `output`) covering Gemini 4/3.8/3.1/Orchestrators, Claude 5.5/4.6/4.5, and GPT-5/GPT-OSS/GPT-4o, with family fallback for unknown/future models and programmatic custom rate overrides.

Built-in currencies (`--currency`): `USD`, `CNY`, `EUR`, `GBP`, `JPY`, `HKD`, `TWD`, `KRW`, `SGD`, `AUD`, `CAD`.

### 4.4 Optional Account Quota Pace (`--quota`)

When `--quota` (or `doctor --check-quota` or Aux Pane `?quota=1`) is enabled, `agy-ctx` runs a strictly read-only, non-fatal `agy usage --json` probe (180s TTL cache, 60s error backoff, 12s timeout):

- Classifies pools (`gemini` vs `3p`) and windows (`5h` vs `weekly` / 7d).
- Automatically marks windows whose `reset_time <= now` as `expired` instead of displaying stale remaining percentages.
- Computes:
  - `windowElapsedFraction = clamp((now - (resetTime - windowMs)) / windowMs, 0, 1)`
  - `paceRatio = usedFraction / windowElapsedFraction`
  - `estimatedExhaustionMs = elapsedMs * (remainingFraction / usedFraction)`
  - `paceStatus`:
    - `critical`: `remaining <= 10%` or `paceRatio >= 1.50`
    - `fast`: `paceRatio >= 1.15` (or `remaining <= 25%` with `paceRatio >= 1.0`)
    - `on-pace`: `paceRatio >= 0.85`
    - `under-pace`: `paceRatio < 0.85`

---

## 5. Subagent Rollup & Runaway Alerts

`agy-ctx` recursively discovers child and nested subagents (from SQLite `steps.subagentCalls`, `transcript.jsonl` `subagentInvocations`, and `conversation_summaries.db`), enforcing cycle detection and a max depth cap of `6`.

Default runaway alert thresholds evaluated per child subagent:

| Alert Code | Warning Threshold | Critical Threshold |
| --- | --- | --- |
| `HIGH_CONTEXT_FILL` | `>= 80%` effective budget | `>= 92%` |
| `EXCESSIVE_TURNS` | `>= 25` turns | `>= 38` turns (`1.5×`) |
| `LOW_CACHE_HIT` | `< 40%` (after `>= 2` turns) | `< 20%` |
| `DEEP_NESTING` | `depth >= 3` | `depth > 3` |
| `HIGH_ERROR_RATE` | `>= 25%` | `>= 50%` |

---

## 6. CLI Recipes & Export Formats

```bash
# 1. Full single-session inspection (with hogs, compaction economics & subagent rollup)
agy-ctx context --hogs --compact-econ --subagents

# 2. Inspect a specific conversation & include workspace startup tax
agy-ctx context --session <conversation-id> --workspace /path/to/workspace --lang zh

# 3. 30-day usage grouped by workspace, filtered to CLI source, with 52w heatmap & quota
agy-ctx usage --range 30d --by workspace --source cli --heatmap --quota --currency CNY

# 4. Custom date bounds and incremental cache directory
agy-ctx usage --since 2026-12-01 --until 2026-12-22 --by day --cache-dir ~/.cache/agy-ctx

# 5. Cache forensics with manual 10-minute TTL override
agy-ctx cache --ttl-override 600 --events --survival

# 6. Audit workspace skills & startup tax as JSON
agy-ctx audit skills --workspace /path/to/workspace --json

# 7. Export RFC 4180 CSV grouped by model
agy-ctx export --format csv --scope usage --range 30d --by model --out usage-models.csv

# 8. Export full bilingual Markdown report (session + 7d usage)
agy-ctx export --format md --scope all --range 7d --lang zh --currency CNY --out report.md

# 9. Isolate discovery to a custom synthetic or backup data root
agy-ctx context --data-dir /path/to/custom-root --json
```

---

## 7. Adaptive `/statusline` Configuration

The `/statusline` engine implements two modes:
- **Fast-path stdin mode (default)**: Parses Antigravity's `/statusline` stdin JSON directly in **<30ms** without touching SQLite. Immediately strips `session_id`, `conversation_id`, `transcript_path`, and `email` (and camelCase equivalents) upon parse.
- **Live enrichment mode (`--live`)**: Lazy-loads the core engine to render from local conversation snapshots (great for testing outside Antigravity CLI or standalone shell prompts).

### Visual Styles & Flags

- `--style pills` *(default)*: Compact color-coded badge pills (Model, Context bar + %, Cache hit %, Cost, Quota, Subagents/Tasks, Mode/State).
- `--style lines`: Clean hairline-separated horizontal status bar.
- `--style classic`: Bracketed minimal monospace telemetry line.
- `--lines auto|1|2`: `auto` uses 1 line below `80` columns and 2 lines at `>=80` columns; `1` or `2` pins exact line count.
- `--width <cols>`: Explicit column clamp (CJK double-width and ANSI-escape aware; guaranteed never to wrap).
- `--ascii` (or `AGY_CTX_ASCII=1`): Pure printable ASCII (`0x20..0x7E`) for terminals without Nerd Fonts/Unicode glyphs.
- `--no-color` (or `NO_COLOR=1` / `TERM=dumb`): Zero ANSI escape codes.
- `--lang en|zh`, `--currency <code>`: Bilingual labels and multi-currency cost display.

### Example `~/.gemini/antigravity-cli/settings.json`

```json
{
  "statusLine": {
    "type": "command",
    "command": "agy-ctx statusline --style pills --lines auto",
    "enabled": true
  }
}
```

---

## 8. 4-Tab Interactive ANSI TUI

Launch with `agy-ctx tui [--session <id>] [--range <r>] [--lang en|zh] [--currency <code>] [--ascii] [--no-color]`:

- **Tab 1 — `1:Context`**: Context window gauge, effective budget vs physical ceiling, Orchestrator split, 10-dimension bars, compaction economics & ROI, top hogs, and duplicate file reads.
- **Tab 2 — `2:Usage`**: 5-period summary (`Today / Week / Month / Year / All`), token & cost breakdown, streaming speed/TTFT health, top models, top workspaces, and 52-week activity heatmap.
- **Tab 3 — `3:Cache`**: Overall hit rate, efficiency score, warmth countdown, adaptive per-model TTLs, 7-cause miss breakdown, 8-bucket survival curve, and recent cache break events.
- **Tab 4 — `4:Audit & Agents`**: Workspace Turn-0 startup tax breakdown, subagent tree rollup & runaway alerts, and account quota pools.

### Keyboard Shortcuts

| Key(s) | Action |
| --- | --- |
| `1`, `2`, `3`, `4` | Jump directly to Tab 1–4 |
| `Tab` / `l` / `→` | Next tab |
| `Shift+Tab` / `h` / `←` | Previous tab |
| `j` / `↓` and `k` / `↑` | Scroll viewport down / up by 1 line |
| `PageDown` / `PageUp` | Scroll viewport down / up by 5 lines |
| `r` | Force immediate telemetry refresh (auto-refreshes every 3s) |
| `L` | Toggle display language (`EN` / `中文`) |
| `a` | Toggle strict ASCII / Unicode mode |
| `?` | Toggle keyboard shortcuts help overlay |
| `Esc` / `q` / `Ctrl+C` | Close help overlay or quit cleanly (restores alternate screen & cursor) |

Use `agy-ctx tui --once --width 100 --height 30` to print a single deterministic static frame without entering raw TTY mode.

---

## 9. Aux Pane Web UI & Local HTTP/SSE API

Inside Antigravity, the bundled `sidecars/monitor` runs natively in the **Aux Pane** (`Context` tab). Standalone, launch:

```bash
agy-ctx serve --host 127.0.0.1 --port 3847 --open
```

Only loopback hosts (`127.0.0.1`, `localhost`, `::1`) are accepted. All endpoints are strictly read-only (`GET` / `HEAD` only; other methods return `405`).

### Read-Only Endpoints

| Endpoint | Query Parameters | Description |
| --- | --- | --- |
| `GET /` | — | Zero-framework vanilla ESM Bento Dashboard (Context / Usage / Cache / Audit tabs, Auto/Dark/Light theme, EN/ZH, USD/CNY/EUR/JPY) |
| `GET /health` | — | Service health, version, mode (`sidecar-sdk` / `sidecar-http` / `standalone`), host, port, uptime |
| `GET /api/sessions` | `source`, `limit` | Discovered sessions across roots with workspace basenames & WAL status |
| `GET /api/snapshot` | `session`, `workspace`, `currency`, `quota`, `audit` | Full session context, compaction economics, cache forensics, speed & subagent snapshot |
| `GET /api/usage` | `range`, `since`, `until`, `source`, `model`, `workspace`, `session`, `currency`, `quota` | Cross-session ledger, 5-period summary, speed stats & 52-week heatmap |
| `GET /api/audit` | `workspace`, `session` | Turn-0 startup tax & on-demand audit |
| `GET /api/export` | `format=json\|csv\|md`, `scope=session\|usage\|all`, `range`, `session`, `by`, `lang`, `currency` | Downloadable report attachment (`agy-ctx-export.{json,csv,md}`) |
| `GET /api/events` | `session`, `intervalMs` (`1000..30000`, default `3000`) | Server-Sent Events stream emitting `event: snapshot`, `event: heartbeat`, and `event: error` (fast filesystem fingerprinting avoids re-parsing unchanged SQLite DBs) |

---

## 10. Bundled Agent Skills

When installed as an Antigravity plugin, `agy-ctx` provides two progressive-disclosure skills:

- **`agy-ctx-inspect`** (`skills/agy-ctx-inspect/SKILL.md`): Guides the agent to run minimal read-only `--json` diagnostics (`context`, `cache`, `usage`, `audit skills`) when you ask to diagnose context bloat, cache misses, compaction timing, or subagent costs.
- **`agy-ctx-setup`** (`skills/agy-ctx-setup/SKILL.md`): Guides installation, `doctor` health checks, `/statusline` configuration, strict plugin validation, dashboard launch, and opt-in hook toggling.

---

## 11. Lifecycle Hooks (`hooks.json`)

`hooks.json` ships **4 lifecycle hooks** designed for **0 extra LLM tokens on normal turns**: 2 Context Copilot hooks enabled by default (`"enabled": true`) and 2 legacy guardrail hooks disabled by default (`"enabled": false`).

| Hook Name | Lifecycle Event | Default | Behavior |
| --- | --- | :---: | --- |
| `agy-ctx-shortcut` | `PreInvocation` | `true` | Handles 0-token `!ctx` / `!ctx d` / `!ctx m` / `!ctx -h` cards, 0-token 3-tier `!ctx auto [on\|run\|off\|reset\|project] [chain]` switches, `!ctx coach` diagnostics, `!ctx new` / `!ctx go` Clean Handoff, and an 85% mid-turn soft brake. |
| `agy-ctx-governor` | `Stop` | `true` | 4-dimensional balanced auto-sentinel (budget, compaction count, cache hit drop, duplicate reads) + opt-in 3-tier Auto-Handoff (`critical`-only, anti-duplicate lock, 3-hop chain cap) protected by 5 concurrency safety guards (`fullyIdle`, main session only, hysteresis). |
| `agy-ctx-context-guard` | `PreInvocation` (`invocationNum === 0` only) | `false` | Legacy guardrail (reads `transcriptPath` only). Emits a single debounced warning at `80%` effective budget and a single critical notice at `90%`. Resets below `70%` (`10%` hysteresis) via `<artifactDirectoryPath>/scratch/.agy-ctx-hook-state.json`. |
| `agy-ctx-reread-guard` | `PreToolUse` (`read_file\|view_file`) | `false` | Legacy guardrail (reads `transcriptPath` only). Prompts (`{"decision": "ask", "reason": "..."}`) on `>=3` consecutive overlapping reads of an unchanged file; resets immediately after any intervening edit. |

### Activation Precedence & How to Toggle

`src/hooks/guardrail-hook.mjs` evaluates activation in strict order (failing closed to disabled and failing open `{}` with exit `0` on any error):

1. **Environment Variable (also works as an instant emergency kill-switch)**:
   ```bash
   # Enable both hooks for the current shell session
   export AGY_CTX_HOOKS_ENABLED=1

   # Emergency kill-switch (overrides config files and hooks.json)
   export AGY_CTX_HOOKS_ENABLED=0
   ```
2. **Per-Plugin Data Config (`<PLUGIN_DATA>/config.json`)**:
   ```json
   {
     "hooks": {
       "agy-ctx-context-guard": { "enabled": true },
       "agy-ctx-reread-guard": { "enabled": false }
     }
   }
   ```
3. **Plugin Manifest (`hooks.json`)**: Edit `"enabled": false` to `"enabled": true` on only the desired hook entry.
