---
name: agy-ctx-setup
description: >-
  Installs, configures, verifies, troubleshoots, or uninstalls agy-ctx,
  including /statusline setup, Aux Pane or TUI dashboards, plugin validation,
  and opt-in guardrail hooks. Use when the user asks to set up, check health,
  customize, or remove agy-ctx.
---

# Setup, Verify & Configure `agy-ctx`

Use this runbook to verify environment health, install or remove `/statusline` integration, validate the plugin bundle, launch live dashboards, or toggle optional guardrails.

## Step 1: Run Diagnostics (`doctor`)

Verify runtime prerequisites and read-only host data access before making any configuration changes:

```bash
node "$PLUGIN_ROOT/bin/agy-ctx.mjs" doctor
```

Confirm all checks pass (use `--json` for structured output):
- Node.js `>=22.13.0` with built-in `node:sqlite` support.
- Read-only SQLite WAL access (never opens host `.db` files in read-write mode).
- Discovered Antigravity data roots (CLI, Desktop, or IDE) and readable transcripts.

## Step 2: Configure `/statusline`

Preview first with `--dry-run`, then install:

```bash
node "$PLUGIN_ROOT/scripts/install.mjs" install --statusline --dry-run
node "$PLUGIN_ROOT/scripts/install.mjs" install --statusline
```

- The installer automatically creates a timestamped backup of `settings.json` before writing changes.
- Preview or customize `/statusline` rendering directly:
  ```bash
  node "$PLUGIN_ROOT/bin/agy-ctx.mjs" statusline --style pills --lines auto
  ```
  - `--style`: `pills` (default), `lines`, or `classic`.
  - `--lines`: `auto`, `1`, or `2`.
  - `--ascii`: pure ASCII fallback for terminals without Nerd Fonts.
  - `--no-color` / `--lang en|zh`: disable ANSI styling or switch labels.
- To cleanly remove `/statusline` wiring later:
  ```bash
  node "$PLUGIN_ROOT/scripts/install.mjs" uninstall --statusline
  ```

## Step 3: Validate the Plugin Bundle

Confirm strict Antigravity plugin compliance (0 errors, 0 warnings):

```bash
agy plugin validate --strict "$PLUGIN_ROOT"
```

## Step 4: Launch Live Dashboards (Aux Pane & TUI)

- **Native Aux Pane / Local Web Dashboard** (binds strictly to `127.0.0.1`, zero external network requests):
  - Open the `agy-ctx` Aux Pane directly inside Antigravity, or start the standalone local server:
    ```bash
    node "$PLUGIN_ROOT/bin/agy-ctx.mjs" serve
    ```
- **Interactive Terminal Dashboard (ANSI TUI)**:
  ```bash
  node "$PLUGIN_ROOT/bin/agy-ctx.mjs" tui
  ```
  Add `--once` to print a single static snapshot frame without entering interactive mode.

## Step 5: Lifecycle Hooks (`hooks.json` — 4 Hooks Total)

`$PLUGIN_ROOT/hooks.json` ships 4 hooks with 0-token normal-turn overhead:
- **Context Copilot Hooks (enabled by default)**:
  - `agy-ctx-shortcut` (`PreInvocation`): handles 0-token `!ctx` / `!ctx d` / `!ctx m` / `!ctx -h` cards, 0-token 3-tier `!ctx auto [on|run|off|reset|project] [chain]` toggles, `!ctx coach`, `!ctx new` / `!ctx go`, and 85% mid-turn soft brake.
  - `agy-ctx-governor` (`Stop`): 4-dimensional balanced auto-sentinel + opt-in 3-tier Auto-Handoff (`critical`-only, 3-hop chain cap, anti-duplicate lock) with 5 concurrency guards (main session & `fullyIdle` only).
- **Legacy Guardrail Hooks (disabled by default, `"enabled": false`)**:
  - `agy-ctx-context-guard` (`PreInvocation`): debounced context warning at `80%` and critical notice at `90%` (`invocationNum === 0` only).
  - `agy-ctx-reread-guard` (`PreToolUse` on `read_file|view_file`): prompts (`"decision": "ask"`) on 3+ consecutive overlapping reads of an unchanged file.

To toggle hooks explicitly:
1. Edit `$PLUGIN_ROOT/hooks.json` and change `"enabled"` on only the desired hook(s).
2. For the legacy guardrail hooks, you can also export `AGY_CTX_HOOKS_ENABLED=0` as an instant emergency kill-switch.

## Verification & Troubleshooting

- Re-run `node "$PLUGIN_ROOT/bin/agy-ctx.mjs" doctor` and `agy plugin validate --strict "$PLUGIN_ROOT"` after changes to confirm a clean state.
- If glyphs render as boxes in `/statusline` or `tui`, pass `--ascii`.
- Never echo raw personal home paths, usernames, or OAuth tokens when sharing diagnostic results.
