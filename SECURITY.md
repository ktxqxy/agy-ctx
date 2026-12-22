# Security & Privacy Policy

`agy-ctx` is engineered from first principles to inspect local Antigravity telemetry with **zero external exposure**, **zero host database mutation**, and **zero PII leakage**.

---

## Security & Privacy Architecture

### 1. 100% Local, Offline & Read-Only Processing

- **Zero Outbound Network Calls**: `agy-ctx` never contacts external telemetry servers, analytics endpoints, update servers, or third-party CDNs. The Aux Pane sidecar sets `NODE_USE_ENV_PROXY=0` and serves all frontend assets locally.
- **No Binary Patching or Injection**: `agy-ctx` never modifies `app.asar`, never injects Chrome DevTools Protocol (CDP) hooks, and never alters Antigravity runtime binaries.
- **Zero Runtime Dependencies**: `package.json` has `"dependencies": {}`, eliminating third-party npm supply-chain risk.

### 2. SQLite WAL Read-Only Safety (Zero Host DB Writes)

Host Antigravity conversation databases (`conversations/*.db`, `conversation_summaries.db`) are **never** opened in read-write mode:

- **Immutable Fast Path**: When no active `-wal` (`size > 0`) or `-journal` (`size > 0`) exists, databases open via `file:<encoded>?mode=ro&immutable=1` with `{ readOnly: true }`, and `(size, mtimeMs)` is verified before and after reading.
- **Bounded Temporary WAL Staging**: Whenever active `-wal`/`-journal` files exist or mid-read mutation is detected, `agy-ctx` enforces a strict copy budget (`<=256 MiB`), copies the database snapshot to a unique temp directory under `os.tmpdir()`, opens it with `{ readOnly: true }` and `PRAGMA query_only = ON`, and unconditionally deletes the temp directory in `finally`.
- **Content Non-Retention**: Protobuf step decoders measure prompt, thinking, response, and summary byte lengths only — raw conversation bodies are never copied into analytics snapshots or exports.

### 3. Loopback-Only Web Server, CSP, Path-Traversal & UI Token Hardening

`sidecars/monitor/server.mjs` and `agy-ctx serve` enforce strict HTTP hardening:

- **Loopback Binding Only**: Only `127.0.0.1`, `localhost`, and `::1` are allowed. Wildcard addresses (`0.0.0.0`, `::`) and external interfaces are explicitly rejected with an error.
- **Read-Only HTTP Methods**: Only `GET` and `HEAD` are permitted; all mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) return `405 Method Not Allowed`.
- **Security Headers**: Every HTTP response sets:
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: SAMEORIGIN`
  - `Referrer-Policy: no-referrer`
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' vscode-webview: antigravity: http://127.0.0.1:* http://localhost:*`
- **Path Traversal & Symlink Defense**: Raw request URLs are validated *before* WHATWG URL normalization to block `..`, `%2e%2e`, double-encoded `%252e%252e`, backslashes (`\`, `%5c`), and null bytes (`\0`, `%00`). Static files are further checked with `fs.realpathSync()` containment inside `public/` (or `assets/logo.svg`) and a strict MIME allowlist.
- **Constant-Time Sidecar UI Token Verification**: When hosted by Antigravity with `ANTIGRAVITY_SIDECAR_UI_TOKEN` configured, sensitive routes (`/api/export`, workspace-scoped `/api/audit` and `/api/snapshot`, any non-GET method, and any caller-supplied token on `/api/*`) are validated using `crypto.timingSafeEqual` against `X-Antigravity-UI-Token`, `Authorization: Bearer`, or `?token=`.
- **Zero Unsafe DOM Sinks**: The vanilla browser ESM UI (`sidecars/monitor/public/app.js`) constructs all elements and SVG charts with safe DOM APIs and never uses `innerHTML`.

### 4. `/statusline` & API Privacy / PII Stripping

- **`/statusline` Immediate Stripping**: `parseStatuslineInput()` recursively removes `session_id`, `conversation_id`, `transcript_path`, `email`, `user_email`, and `account_email` (and camelCase variants) plus prototype-pollution keys (`__proto__`, `constructor`, `prototype`) immediately upon JSON parse. These values are never logged, persisted, or rendered.
- **Home Path Sanitization**: Aux Pane API responses and Startup Tax audits replace user home directory prefixes with `~` and expose workspace basenames rather than raw user home paths.

### 5. Opt-In Disabled-by-Default Guardrail Hooks

- Both hooks in `hooks.json` (`agy-ctx-context-guard` and `agy-ctx-reread-guard`) ship with `"enabled": false`.
- Even when opted in, `src/hooks/guardrail-hook.mjs` reads only `transcriptPath` (never SQLite `.db`), returns strictly protojson-compliant responses with zero extra keys, fails open (`{}` + exit `0`) on any error, and honors `AGY_CTX_HOOKS_ENABLED=0` as an immediate kill-switch.

---

## Supported Versions

| Version | Supported |
| --- | :---: |
| `1.0.x` | Yes |

---

## Reporting a Vulnerability

If you discover a security vulnerability, privacy leak, path-traversal bypass, or SQLite write-safety issue in `agy-ctx`:

1. **Do not open a public issue** containing exploit details or real personal telemetry.
2. Report privately via **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab at `https://github.com/agy-ctx/agy-ctx/security/advisories/new`).
3. Include:
   - Affected component (e.g., `sidecars/monitor/server.mjs`, `src/cli/statusline.mjs`, `src/core/sqlite-reader.mjs`)
   - Node.js version and OS
   - Minimal reproduction using **synthetic data only**
   - Expected vs actual behavior

We aim to acknowledge reports within 48 hours and publish a verified fix along with a regression test in `tests/`.
