---
name: agy-ctx-inspect
description: >-
  Inspects Antigravity context usage, top hogs, duplicate file reads, prompt
  cache misses and TTL, compaction ROI, Turn-0 skill/rule tax, subagent cost
  rollups, and cross-session token spend. Use when the user asks to diagnose
  context bloat, cache efficiency, or token usage.
---

# Inspect Context & Token Telemetry (`agy-ctx`)

Use this runbook to diagnose context pressure, prompt cache performance, compaction timing, startup overhead, subagent cost, or cross-session token spend using read-only `agy-ctx` commands.

## Command Invocation

Prefer the bundled CLI via `$PLUGIN_ROOT` (falls back to `agy-ctx` if installed on `PATH`):

```bash
CLI="node \"${PLUGIN_ROOT}/bin/agy-ctx.mjs\""
```

Always pass `--json` when gathering data so you can cite exact figures cleanly.

## Diagnostic Workflow

Run only the command(s) needed for the user's question (progressive disclosure):

1. **Current Session Context, Top Hogs, Duplicate Reads, Compaction & Subagents**
   ```bash
   node "$PLUGIN_ROOT/bin/agy-ctx.mjs" context --json
   ```
   - Optional flags: `--session <id>` to inspect a specific conversation, `--workspace <dir>` to include workspace startup tax.
   - Extracts:
     - `context`: `usedTokens`, `effectiveBudgetTokens`, `physicalWindowTokens`, `usedPct`, `dataSource`, `dimensions` (10-dimension exact apportionment), `topHogs`, `duplicateReads`, `orchestrator` split.
     - `compaction`: `optimalTargetTokens`, `optimalBandTokens`, `recommendation`, `turnsUntilOptimal`, `turnsUntilAutoCompact`, `readAmplification`, `roiSummary`.
     - `subagents`: parent + child rollup totals, overhead share, and high-cost alerts.

2. **Prompt Cache Forensics, TTL & Warmth**
   ```bash
   node "$PLUGIN_ROOT/bin/agy-ctx.mjs" cache --json
   ```
   - Extracts: 7-cause miss attribution (`cold_start`, `ttl_expired`, `model_switch`, `tool_set_change`, `compaction`, `rewind`, `prefix_mutation`), adaptive per-model TTL estimate, survival curve, and current cache warmth (`warm` / `cooling` / `cold`).

3. **Cross-Session Token Usage, Cost, Speed & Heatmap**
   ```bash
   node "$PLUGIN_ROOT/bin/agy-ctx.mjs" usage --range 7d --json
   ```
   - Supported ranges: `session`, `today`, `24h`, `7d`, `30d`, `all`.
   - Groupings: `--by model|workspace|session|source|day`; add `--heatmap` for 52-week activity or `--currency USD|CNY|EUR`.

4. **Turn-0 Startup Tax (Skills, Rules & MCP Schemas)**
   ```bash
   node "$PLUGIN_ROOT/bin/agy-ctx.mjs" audit skills --json
   ```
   - Separates always-on Turn-0 baseline tokens (always-on rules, workspace instructions, skill frontmatter index, enabled MCP schemas) from on-demand skill bodies and conditional rules.

5. **Clean Handoff Anchor, Automated New Conversation & Reversible Archiving (Only After User Authorization or Active Auto-Handoff)**
   ```bash
   node "$PLUGIN_ROOT/bin/agy-ctx.mjs" handoff create --title "<title>" --prompt-file "<draft-file>" --json
   ```
   - Persists a git-clean scratch anchor (`scratch/handoff-<shortId>.md`; add `--workspace-file` only if explicitly requested), verifies no running child subagents via local `ConversationService/ListConversations`, and calls `ConversationService/CreateConversation` over loopback while preserving `projectId` and model tier.
   - Add `--archive-source` (or set `handoff.postHandoffOldSession: "archive"`) to reversibly hide the old conversation (`archived: true`) after creation succeeds; pass `--inherit-auto <on|run> --chain-hops-left <n>` when chaining. Use `--dry-run` to preview or `agy-ctx handoff anchor` for anchor-only mode.

## Interpreting Key Signals

- **`context.dataSource`**:
  - `provider-usage`: Authoritative provider-reported prompt tokens from SQLite telemetry.
  - `post-compact-estimate`: Transitional estimate right after a compaction checkpoint before the next provider turn completes; explicitly note it is a post-compact estimate.
  - `client-estimate`: Client-side context window breakdown when provider usage is absent.
  - `transcript`: Derived from `transcript.jsonl` when SQLite telemetry is unavailable.
  - `empty`: No measured turns exist yet.
- **Compaction Recommendations**:
  - Always check `compaction.optimalTargetTokens`, `compaction.optimalBandTokens`, `compaction.recommendation` (`stay` | `prepare` | `compact-now` | `overdue` | `insufficient-data`), and `compaction.roiSummary` (post-compact file re-read rework) before recommending `/compact`.
  - If `recommendation` is `stay`, advise against premature compaction (which triggers cold-cache re-read rework).
  - If `recommendation` is `compact-now` or `overdue`, report current usage vs `optimalTargetTokens`, top context hogs, and estimated 10-turn savings.

## Privacy & Reporting Rules

- **Strict privacy**: Never print raw personal home directories, usernames, emails, OAuth tokens, or raw conversation excerpts. Report basenames or workspace-relative paths and numeric telemetry only.
- **Read-only guarantee**: Never modify host SQLite `.db` files or `transcript.jsonl`.
- **Actionable summary**: Lead with the headline metrics (used/budget %, cache hit %, cost), then list the top 1–3 concrete actions (e.g., trim a bloated always-on rule, stop re-reading unchanged files, or run `/compact` at a clean checkpoint).
