# Contributing to `agy-ctx`

Thank you for your interest in contributing to **agy-ctx** (Antigravity Context & Token Intelligence Suite)!

Because `agy-ctx` reads sensitive local developer telemetry directly alongside live Antigravity processes, every contribution must strictly uphold our **zero-dependency**, **read-only host safety**, **originality**, and **privacy** standards.

---

## Development Requirements

- **Node.js `>=22.13.0`** (with built-in `node:sqlite` and `node:test`).
- **Git** and optionally the **Antigravity CLI (`agy`)** for running `agy plugin validate --strict .`.
- **No `npm install` required**: `package.json` enforces `"dependencies": {}` and zero third-party packages.

---

## Project Layout

```text
agy-ctx/
├── assets/                   # SVG brand logo (logo.svg)
├── bin/agy-ctx.mjs           # Executable CLI entrypoint
├── docs/
│   ├── ARCHITECTURE.md       # System architecture & extension guide
│   ├── MANUAL.md             # User & power-user manual
│   └── specs/                # Canonical as-built technical specifications
├── scripts/                  # Installer, invariant checker & release packager
├── sidecars/monitor/         # Dual-mode Aux Pane sidecar & vanilla ESM web UI
├── skills/                   # Bundled progressive-disclosure Agent Skills
├── src/
│   ├── core/                 # Zero-dep Protobuf, WAL SQLite, analytics & ledger engine
│   ├── cli/                  # CLI router, doctor, /statusline & 4-tab ANSI TUI
│   └── hooks/                # Opt-in disabled-by-default guardrail hooks
├── tests/                    # Built-in node:test suites & synthetic fixture factory
├── hooks.json                # Plugin hook manifest (default disabled)
├── package.json              # Package metadata (dependencies: {})
└── plugin.json               # Native Antigravity plugin manifest
```

---

## Coding & Safety Rules (Non-Negotiable)

1. **Zero Runtime Dependencies**: Import **only** Node.js built-in modules (`node:sqlite`, `node:http`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:util`, `node:test`, `node:assert/strict`, `node:child_process`, `node:url`, etc.) and internal project files. Never add entries to `dependencies`.
2. **100% Original Code**: Write clean, idiomatic Node.js ESM (`type: "module"`). Never copy-paste code from third-party repositories.
3. **Read-Only Host Safety**:
   - Never open Antigravity host `.db` files in read-write mode.
   - Always route SQLite reads through `withReadOnlySqlite()` in `src/core/sqlite-reader.mjs`.
   - Never touch `app.asar`, never inject CDP, and never issue outbound network requests.
   - Bind HTTP/SSE servers strictly to loopback (`127.0.0.1`, `localhost`, or `::1`).
4. **Strict Privacy & Synthetic Fixtures Only**:
   - Never hardcode personal usernames, home paths, email addresses, OAuth tokens, or real conversation excerpts anywhere in code, tests, fixtures, or docs.
   - Generate all test databases and transcripts synthetically via `tests/fixtures/factory.mjs`.
5. **Deterministic Terminal & UI Geometry**:
   - Preserve CJK double-width visual alignment, `--ascii` strict printable ASCII fallback, and `--no-color` / `NO_COLOR` compliance in CLI, `/statusline`, and TUI views.
   - Keep `sidecars/monitor/public/` free of external CDNs, build steps, frameworks, and unsafe `innerHTML` sinks.
6. **Documentation & Policy Sync (Mandatory)**: Whenever you add or change CLI flags, API routes, metrics, schemas, **governor health thresholds, `/compact` vs New Chat decision logic, or Auto-Handoff policies**, you **MUST** update `README.md`, `README.zh-CN.md`, `docs/MANUAL.md`, `docs/ARCHITECTURE.md`, and the corresponding as-built spec in `docs/specs/` in the same commit.

---

## Local Verification Commands

Run all three verification gates before opening a pull request:

```bash
# 1. Automated invariant audit (zero deps, privacy, read-only SQLite, loopback checks)
node scripts/check-invariants.mjs

# 2. Full unit & integration test suite (built-in node:test)
node --test tests/*.test.mjs

# 3. Strict Antigravity plugin validation (requires `agy` CLI; expects 0 errors, 0 warnings)
agy plugin validate --strict .
```

You can also run the read-only environment doctor directly:

```bash
node bin/agy-ctx.mjs doctor
```

---

## Commit Conventions

Follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(core): add <model> enum mapping and pricing rates`
- `fix(tui): clamp CJK width on narrow 60-col terminals`
- `docs(manual): clarify adaptive MLE TTL prior parameters`
- `test(cache): add synthetic route-variant eviction case`
- `chore(ci): verify Node 22.13 matrix checks`

Keep commits focused, atomic, and free of untracked artifacts or temporary files.

---

## Pull Request Checklist

- [ ] Node.js `>=22.13` ESM with **zero** third-party runtime dependencies (`package.json` `dependencies: {}`).
- [ ] All tests use synthetic fixtures only — zero personal paths, emails, tokens, or real conversation data.
- [ ] `node scripts/check-invariants.mjs` passes cleanly.
- [ ] `node --test tests/*.test.mjs` passes with 100% green tests.
- [ ] `agy plugin validate --strict .` passes with 0 errors and 0 warnings (when `agy` is available).
- [ ] Bilingual (`en` / `zh`) labels, `--ascii`, `--no-color`, and `--json` behavior verified for any CLI/TUI/statusline changes.
- [ ] Documentation (`README.md`, `README.zh-CN.md`, `docs/MANUAL.md`, `docs/ARCHITECTURE.md`, `docs/specs/`) updated in the same commit to match as-built behavior (including any governor threshold or handoff policy changes).
