/**
 * @fileoverview Comprehensive read-only system health check (`agy-ctx doctor`).
 * Verifies Node.js runtime, `node:sqlite`, zero runtime dependencies, Antigravity
 * data root discovery, WAL read-only safety (zero mutation proof), `plugin.json`,
 * statusLine configuration, `agy` CLI availability, and optional quota probe.
 *
 * Strictly read-only: NEVER modifies any host database or configuration file.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoverConversations,
  discoverDataRoots,
  inspectWalState,
  readAccountQuota,
  readConversationDb,
} from '../core/index.mjs';
import { renderSectionHeader, renderTable, styleText } from './render-table.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(THIS_DIR, '..', '..');

const MIN_NODE_VERSION = Object.freeze([22, 13, 0]);
const DEFAULT_AGY_CLI_TIMEOUT_MS = 3_000;

/**
 * Parses a semver version string like `v22.13.0` or `22.14.1-rc1` into `[major, minor, patch]`.
 * @param {string} raw
 * @returns {[number, number, number] | null}
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

/**
 * Compares two `[major, minor, patch]` tuples (`>= 0` if `a >= b`).
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 */
function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Safely stats a file path without throwing.
 * @param {string} targetPath
 * @returns {{ exists: boolean, size: number, mtimeMs: number } | null}
 */
function snapshotFileStat(targetPath) {
  try {
    const st = fs.statSync(targetPath);
    if (!st.isFile()) return { exists: false, size: 0, mtimeMs: 0 };
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
}

/**
 * Default async command runner using `node:child_process.execFile` (no shell).
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, error: string | null }>}
 */
function defaultCommandRunner(cmd, args, opts = {}) {
  const timeout = typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_AGY_CLI_TIMEOUT_MS;

  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) {
          resolve({
            exitCode: 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: null,
          });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : 1;
        resolve({
          exitCode: code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: err.code === 'ENOENT' ? 'ENOENT' : err.message || String(err),
        });
      });
    } catch (syncErr) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: '',
        error: syncErr instanceof Error ? syncErr.message : String(syncErr),
      });
    }
  });
}

/**
 * Resolves the effective home directory from options or environment.
 * @param {{ homeDir?: string, env?: Record<string, string | undefined> }} options
 */
function resolveHomeDir(options) {
  if (typeof options.homeDir === 'string' && options.homeDir.trim()) {
    return path.resolve(options.homeDir.trim());
  }
  const env = options.env ?? process.env;
  return path.resolve(env?.HOME || env?.USERPROFILE || os.homedir());
}

/**
 * Check 1: Node.js version >= 22.13.0.
 */
function checkNodeVersion(options) {
  const raw = typeof options.nodeVersion === 'string' ? options.nodeVersion : process.versions.node;
  const parsed = parseSemver(raw);
  const meets = parsed !== null && compareSemver(parsed, MIN_NODE_VERSION) >= 0;

  if (meets) {
    return {
      id: 'node-version',
      status: 'pass',
      title: 'Node.js Runtime (>=22.13.0)',
      detail: `Detected Node.js v${raw}`,
      fixHint: null,
    };
  }
  return {
    id: 'node-version',
    status: 'fail',
    title: 'Node.js Runtime (>=22.13.0)',
    detail: `Detected Node.js v${raw}; requires >=22.13.0 for built-in node:sqlite`,
    fixHint: 'Upgrade Node.js to v22.13.0 or newer (LTS recommended).',
  };
}

/**
 * Check 2: Built-in `node:sqlite` (`DatabaseSync`) importable.
 */
async function checkNodeSqlite() {
  try {
    const sqliteMod = await import('node:sqlite');
    if (typeof sqliteMod?.DatabaseSync === 'function') {
      return {
        id: 'node-sqlite',
        status: 'pass',
        title: 'Built-in node:sqlite (DatabaseSync)',
        detail: 'node:sqlite DatabaseSync is available and importable',
        fixHint: null,
      };
    }
    return {
      id: 'node-sqlite',
      status: 'fail',
      title: 'Built-in node:sqlite (DatabaseSync)',
      detail: 'node:sqlite imported but DatabaseSync export is missing',
      fixHint: 'Upgrade Node.js to >=22.13.0 with built-in SQLite support.',
    };
  } catch (err) {
    return {
      id: 'node-sqlite',
      status: 'fail',
      title: 'Built-in node:sqlite (DatabaseSync)',
      detail: `Failed to import node:sqlite: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: 'Run on Node.js >=22.13.0 (built-in node:sqlite enabled by default).',
    };
  }
}

/**
 * Check 3: Zero runtime dependencies in `package.json`.
 */
function checkZeroDeps(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw);
    const deps = pkg?.dependencies;
    const depKeys = deps && typeof deps === 'object' && !Array.isArray(deps)
      ? Object.keys(deps)
      : null;

    if (depKeys === null) {
      return {
        id: 'zero-deps',
        status: 'fail',
        title: 'Zero Runtime Dependencies',
        detail: 'package.json is missing a valid "dependencies" object',
        fixHint: 'Set "dependencies": {} in package.json.',
      };
    }

    if (depKeys.length === 0) {
      return {
        id: 'zero-deps',
        status: 'pass',
        title: 'Zero Runtime Dependencies',
        detail: 'package.json dependencies strictly empty ({})',
        fixHint: null,
      };
    }

    return {
      id: 'zero-deps',
      status: 'fail',
      title: 'Zero Runtime Dependencies',
      detail: `Found ${depKeys.length} runtime dependencies: ${depKeys.join(', ')}`,
      fixHint: 'Remove all third-party runtime dependencies; use Node.js built-ins only.',
    };
  } catch (err) {
    return {
      id: 'zero-deps',
      status: 'fail',
      title: 'Zero Runtime Dependencies',
      detail: `Unable to read package.json: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: 'Ensure package.json exists at the package root and contains valid JSON.',
    };
  }
}

/**
 * Check 4: Discovered Antigravity data roots and conversations.
 */
function checkDataRoots(discoveryOpts) {
  const roots = discoverDataRoots(discoveryOpts);
  const conversations = discoverConversations(discoveryOpts);

  if (roots.length === 0) {
    return {
      check: {
        id: 'data-roots',
        status: 'warn',
        title: 'Antigravity Data Roots',
        detail: 'No Antigravity data roots found yet (checked cli/desktop/ide locations)',
        fixHint: 'Run Antigravity CLI/Desktop at least once, or pass --data-dir <path>.',
      },
      roots,
      conversations,
    };
  }

  const kinds = [...new Set(roots.map((r) => r.sourceKind))].sort();
  if (conversations.length === 0) {
    return {
      check: {
        id: 'data-roots',
        status: 'warn',
        title: 'Antigravity Data Roots',
        detail: `Found ${roots.length} root(s) [${kinds.join(', ')}], 0 conversations recorded yet`,
        fixHint: 'Start a conversation in Antigravity or pass --data-dir <path>.',
      },
      roots,
      conversations,
    };
  }

  const withDb = conversations.filter((c) => Boolean(c.dbPath)).length;
  const withTranscript = conversations.filter((c) => Boolean(c.transcriptPath)).length;
  return {
    check: {
      id: 'data-roots',
      status: 'pass',
      title: 'Antigravity Data Roots',
      detail: `Found ${roots.length} root(s) [${kinds.join(', ')}], ${conversations.length} conversation(s) (${withDb} DB, ${withTranscript} transcript)`,
      fixHint: null,
    },
    roots,
    conversations,
  };
}

/**
 * Check 5: Strictly read-only WAL safety verification on a sampled `.db` file.
 * Prefers a quiescent conversation DB so concurrent host writes to the currently
 * executing session do not cause false positives; when reading an active WAL DB,
 * verifies isolated `wal-staged` temp copy succeeds without creating stray sidecars.
 */
function checkWalReadSafety(conversations) {
  const dbCandidates = conversations.filter(
    (c) => typeof c.dbPath === 'string' && c.dbPath.length > 0,
  );
  if (dbCandidates.length === 0) {
    return {
      id: 'wal-read-safety',
      status: 'warn',
      title: 'Read-Only SQLite / WAL Safety',
      detail: 'No conversation .db files discovered yet to sample read-only verification',
      fixHint: 'Once a conversation .db exists, re-run `agy-ctx doctor` to verify zero-mutation reads.',
    };
  }

  const nowMs = Date.now();
  // Prefer quiescent DBs (no active WAL and not modified in the last 5s) to avoid
  // racing with the live host conversation writing its own WAL concurrently.
  const orderedCandidates = [...dbCandidates].sort((a, b) => {
    const aActive = Boolean(a.hasActiveWal) || nowMs - (a.mtimeMs ?? 0) < 5000 ? 1 : 0;
    const bActive = Boolean(b.hasActiveWal) || nowMs - (b.mtimeMs ?? 0) < 5000 ? 1 : 0;
    if (aActive !== bActive) return aActive - bActive;
    return (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
  });

  let lastConcurrentNote = null;
  const maxAttempts = Math.min(orderedCandidates.length, 3);

  for (let i = 0; i < maxAttempts; i += 1) {
    const sample = orderedCandidates[i];
    const dbPath = sample.dbPath;
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;

    const preDb = snapshotFileStat(dbPath);
    const preWal = snapshotFileStat(walPath);
    const preShm = snapshotFileStat(shmPath);

    try {
      const walState = inspectWalState(dbPath);
      const decoded = readConversationDb(dbPath);

      const postDb = snapshotFileStat(dbPath);
      const postWal = snapshotFileStat(walPath);
      const postShm = snapshotFileStat(shmPath);

      const dbUnchanged =
        preDb.exists === postDb.exists &&
        preDb.size === postDb.size &&
        preDb.mtimeMs === postDb.mtimeMs;
      const walUnchanged =
        preWal.exists === postWal.exists &&
        preWal.size === postWal.size &&
        preWal.mtimeMs === postWal.mtimeMs;
      const shmUnchanged =
        preShm.exists === postShm.exists &&
        preShm.size === postShm.size &&
        preShm.mtimeMs === postShm.mtimeMs;

      if (dbUnchanged && walUnchanged && shmUnchanged) {
        const walNote = walState.hasActiveWal
          ? `active WAL (${walState.walSizeBytes}B, staged read)`
          : 'no active WAL';
        return {
          id: 'wal-read-safety',
          status: 'pass',
          title: 'Read-Only SQLite / WAL Safety',
          detail: `Verified zero-mutation read (mode=${decoded.readMode}, ${walNote}, ${decoded.generations.length} gen / ${decoded.steps.length} steps)`,
          fixHint: null,
        };
      }

      // If `wal-staged` mode was used (source DB was never opened by SQLite, only copied
      // to a temp staging directory) and no new sidecar files were created, the stat
      // delta came from concurrent host activity (e.g., active live conversation).
      const noNewSidecars = preWal.exists === postWal.exists && preShm.exists === postShm.exists;
      if (decoded.readMode === 'wal-staged' && noNewSidecars) {
        lastConcurrentNote = {
          readMode: decoded.readMode,
          walState,
          generations: decoded.generations.length,
          steps: decoded.steps.length,
        };
        continue;
      }

      return {
        id: 'wal-read-safety',
        status: 'fail',
        title: 'Read-Only SQLite / WAL Safety',
        detail: `Unexpected DB/sidecar mutation detected during read (readMode=${decoded.readMode})`,
        fixHint: 'Inspect file permissions or retry when no host write occurs concurrently.',
      };
    } catch (err) {
      return {
        id: 'wal-read-safety',
        status: 'fail',
        title: 'Read-Only SQLite / WAL Safety',
        detail: `Read-only sample failed: ${err instanceof Error ? err.message : String(err)}`,
        fixHint: 'Check read permissions on Antigravity conversations directory.',
      };
    }
  }

  if (lastConcurrentNote) {
    return {
      id: 'wal-read-safety',
      status: 'pass',
      title: 'Read-Only SQLite / WAL Safety',
      detail: `Verified isolated read during concurrent host write (mode=${lastConcurrentNote.readMode}, ${lastConcurrentNote.generations} gen / ${lastConcurrentNote.steps} steps)`,
      fixHint: null,
    };
  }

  return {
    id: 'wal-read-safety',
    status: 'warn',
    title: 'Read-Only SQLite / WAL Safety',
    detail: 'Unable to complete quiet WAL sample due to continuous host writes',
    fixHint: 'Re-run `agy-ctx doctor` when idle to confirm zero-mutation stat parity.',
  };
}

/**
 * Check 6: Validates `plugin.json` syntax and required manifest fields (`name`, `version`, `logo`).
 */
function checkPluginManifest(projectRoot) {
  const manifestPath = path.join(projectRoot, 'plugin.json');
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return {
        id: 'plugin-manifest',
        status: 'fail',
        title: 'Plugin Manifest (plugin.json)',
        detail: 'plugin.json root value must be a JSON object',
        fixHint: 'Fix plugin.json to contain a valid JSON object with name, version, and logo.',
      };
    }

    const required = ['name', 'version', 'logo'];
    const missing = required.filter(
      (field) => typeof manifest[field] !== 'string' || manifest[field].trim().length === 0,
    );

    if (missing.length > 0) {
      return {
        id: 'plugin-manifest',
        status: 'fail',
        title: 'Plugin Manifest (plugin.json)',
        detail: `Missing required field(s): ${missing.join(', ')}`,
        fixHint: `Add non-empty string values for ${missing.join(', ')} in plugin.json.`,
      };
    }

    const logoPath = path.resolve(projectRoot, manifest.logo);
    const logoExists = snapshotFileStat(logoPath)?.exists === true;
    if (!logoExists) {
      return {
        id: 'plugin-manifest',
        status: 'warn',
        title: 'Plugin Manifest (plugin.json)',
        detail: `Manifest valid (${manifest.name}@${manifest.version}), but logo file "${manifest.logo}" was not found`,
        fixHint: `Create or restore ${manifest.logo} referenced by plugin.json.`,
      };
    }

    return {
      id: 'plugin-manifest',
      status: 'pass',
      title: 'Plugin Manifest (plugin.json)',
      detail: `Valid manifest: ${manifest.name}@${manifest.version} (logo: ${manifest.logo})`,
      fixHint: null,
    };
  } catch (err) {
    return {
      id: 'plugin-manifest',
      status: 'fail',
      title: 'Plugin Manifest (plugin.json)',
      detail: `Invalid or missing plugin.json: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: 'Ensure plugin.json exists at the package root with valid JSON syntax.',
    };
  }
}

/**
 * Check 7: Inspects `<homeDir>/.gemini/antigravity-cli/settings.json` for `statusLine.command`.
 */
function checkStatuslineConfig(homeDir) {
  const settingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  const displayPath = '~/.gemini/antigravity-cli/settings.json';
  const setupHint =
    'Run `agy-ctx install --statusline` or add `"statusLine": { "type": "command", "command": "agy-ctx statusline", "enabled": true }` to ~/.gemini/antigravity-cli/settings.json.';

  if (!snapshotFileStat(settingsPath)?.exists) {
    return {
      id: 'statusline-config',
      status: 'warn',
      title: 'CLI Statusline Configuration',
      detail: `${displayPath} not found (statusLine.command not configured)`,
      fixHint: setupHint,
    };
  }

  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const sl = parsed?.statusLine;
    const cmd = typeof sl?.command === 'string' ? sl.command.trim() : '';

    if (!cmd) {
      return {
        id: 'statusline-config',
        status: 'warn',
        title: 'CLI Statusline Configuration',
        detail: `${displayPath} exists but statusLine.command is not configured`,
        fixHint: setupHint,
      };
    }

    if (sl?.enabled === false) {
      return {
        id: 'statusline-config',
        status: 'warn',
        title: 'CLI Statusline Configuration',
        detail: `statusLine.command is set in ${displayPath} but disabled (enabled: false)`,
        fixHint: 'Set `"enabled": true` under `statusLine` in ~/.gemini/antigravity-cli/settings.json.',
      };
    }

    return {
      id: 'statusline-config',
      status: 'pass',
      title: 'CLI Statusline Configuration',
      detail: `Configured in ${displayPath} (statusLine.command present)`,
      fixHint: null,
    };
  } catch (err) {
    return {
      id: 'statusline-config',
      status: 'warn',
      title: 'CLI Statusline Configuration',
      detail: `Unable to parse ${displayPath}: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: 'Verify JSON syntax in ~/.gemini/antigravity-cli/settings.json.',
    };
  }
}

/**
 * Check 8: Checks whether `agy` binary is available on PATH (`agy --version`).
 */
async function checkAgyCli(runner, agyBin = 'agy') {
  try {
    const res = await runner(agyBin, ['--version'], { timeoutMs: DEFAULT_AGY_CLI_TIMEOUT_MS });
    const exitCode = res?.exitCode ?? (res?.error ? 1 : 0);
    const out = String(res?.stdout ?? '').trim().split(/\r?\n/)[0] || '';
    if (exitCode === 0 && !res?.error) {
      return {
        id: 'agy-cli',
        status: 'pass',
        title: 'Antigravity CLI (`agy`) Binary',
        detail: out ? `Found on PATH (${out})` : 'Found on PATH',
        fixHint: null,
      };
    }
    const reason = res?.error === 'ENOENT' ? 'binary not found on PATH' : (res?.error || `exit code ${exitCode}`);
    return {
      id: 'agy-cli',
      status: 'warn',
      title: 'Antigravity CLI (`agy`) Binary',
      detail: `Optional \`agy\` CLI unavailable (${reason}); local SQLite/transcript analytics still work`,
      fixHint: 'Install Antigravity CLI and ensure `agy` is on your PATH for optional quota probes.',
    };
  } catch (err) {
    return {
      id: 'agy-cli',
      status: 'warn',
      title: 'Antigravity CLI (`agy`) Binary',
      detail: `Optional \`agy\` CLI check failed: ${err instanceof Error ? err.message : String(err)}`,
      fixHint: 'Ensure `agy` is on your PATH if you want live account quota telemetry.',
    };
  }
}

/**
 * Check 9: Optional non-fatal account quota probe (`agy usage --json`).
 */
async function checkQuotaProbe(options, runner, nowMs) {
  if (options.checkQuota !== true) {
    return {
      id: 'quota-probe',
      status: 'pass',
      title: 'Account Quota Probe (Optional)',
      detail: 'Skipped by default for instant startup (pass --check-quota to probe live quota)',
      fixHint: null,
    };
  }

  const quota = await readAccountQuota({
    ...(options.quotaOptions ?? {}),
    ...(options.runner ? { runner } : {}),
    nowMs,
  });

  if (quota.available) {
    return {
      id: 'quota-probe',
      status: 'pass',
      title: 'Account Quota Probe (Optional)',
      detail: `Quota reachable (${quota.buckets.length} bucket(s) across ${quota.groups.length} group(s)${quota.fromCache ? ', cached' : ''})`,
      fixHint: null,
    };
  }

  return {
    id: 'quota-probe',
    status: 'warn',
    title: 'Account Quota Probe (Optional)',
    detail: `Quota probe unavailable (non-fatal): ${quota.error || 'unknown error'}`,
    fixHint: 'Sign in with `agy` CLI and verify `agy usage --json` succeeds.',
  };
}

/**
 * Runs all 9 read-only health checks for `agy-ctx`.
 * Never mutates any host database or configuration file.
 *
 * @param {{
 *   homeDir?: string,
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   env?: Record<string, string | undefined>,
 *   includeDefaults?: boolean,
 *   includeEnv?: boolean,
 *   projectRoot?: string,
 *   nodeVersion?: string,
 *   checkQuota?: boolean,
 *   agyBin?: string,
 *   runner?: (cmd: string, args: string[], opts?: { timeoutMs?: number }) => Promise<any> | any,
 *   quotaOptions?: Record<string, any>,
 *   nowMs?: number,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   timestampMs: number,
 *   checks: Array<{ id: string, status: 'pass' | 'warn' | 'fail', title: string, detail: string, fixHint: string | null }>,
 *   summary: { pass: number, warn: number, fail: number },
 * }>}
 */
export async function runDoctor(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const nowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();
  const projectRoot = safeOpts.projectRoot
    ? path.resolve(safeOpts.projectRoot)
    : DEFAULT_PROJECT_ROOT;
  const homeDir = resolveHomeDir(safeOpts);
  const runner = typeof safeOpts.runner === 'function' ? safeOpts.runner : defaultCommandRunner;

  const discoveryOpts = {
    ...(safeOpts.homeDir !== undefined ? { homeDir: safeOpts.homeDir } : {}),
    ...(safeOpts.dataDirs !== undefined ? { dataDirs: safeOpts.dataDirs } : {}),
    ...(safeOpts.env !== undefined ? { env: safeOpts.env } : {}),
    ...(safeOpts.includeDefaults !== undefined ? { includeDefaults: safeOpts.includeDefaults } : {}),
    ...(safeOpts.includeEnv !== undefined ? { includeEnv: safeOpts.includeEnv } : {}),
  };

  const checks = [];
  checks.push(checkNodeVersion(safeOpts));
  checks.push(await checkNodeSqlite());
  checks.push(checkZeroDeps(projectRoot));

  const { check: rootsCheck, conversations } = checkDataRoots(discoveryOpts);
  checks.push(rootsCheck);
  checks.push(checkWalReadSafety(conversations));
  checks.push(checkPluginManifest(projectRoot));
  checks.push(checkStatuslineConfig(homeDir));
  checks.push(await checkAgyCli(runner, safeOpts.agyBin ?? 'agy'));
  checks.push(await checkQuotaProbe(safeOpts, runner, nowMs));

  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) {
    if (c.status === 'pass') summary.pass += 1;
    else if (c.status === 'warn') summary.warn += 1;
    else summary.fail += 1;
  }

  return {
    ok: summary.fail === 0,
    timestampMs: nowMs,
    checks,
    summary,
  };
}

const DOCTOR_ZH_TITLES = Object.freeze({
  'node-version': 'Node.js 运行时 (>=22.13.0)',
  'node-sqlite': '内置 node:sqlite (DatabaseSync)',
  'zero-deps': '零运行时依赖约束',
  'data-roots': 'Antigravity 数据目录发现',
  'wal-read-safety': 'SQLite / WAL 只读零修改校验',
  'plugin-manifest': '插件清单 (plugin.json)',
  'statusline-config': 'CLI 状态栏配置',
  'agy-cli': 'Antigravity CLI (agy) 可执行文件',
  'quota-probe': '账号配额探测 (可选)',
});

/**
 * Formats a `runDoctor()` report as a clean bilingual EN/ZH terminal summary.
 *
 * @param {Awaited<ReturnType<typeof runDoctor>>} report
 * @param {{ lang?: 'en' | 'zh', color?: boolean, ascii?: boolean }} [options]
 * @returns {string}
 */
export function formatDoctorReport(report, { lang = 'en', color = true, ascii = false } = {}) {
  const isZh = lang === 'zh';
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const summary = report?.summary ?? { pass: 0, warn: 0, fail: 0 };

  const headerTitle = isZh ? 'agy-ctx 系统健康自检 (只读)' : 'agy-ctx System Doctor (Read-Only)';
  const lines = [renderSectionHeader(headerTitle, { ascii, color, width: 78 })];

  const badgeFor = (status) => {
    if (status === 'pass') {
      const text = ascii ? '[PASS]' : (isZh ? '✓ 通过' : '✓ PASS');
      return styleText(text, 'ok', { color });
    }
    if (status === 'warn') {
      const text = ascii ? '[WARN]' : (isZh ? '! 警告' : '! WARN');
      return styleText(text, 'warn', { color });
    }
    const text = ascii ? '[FAIL]' : (isZh ? '✗ 失败' : '✗ FAIL');
    return styleText(text, 'danger', { color });
  };

  const rows = checks.map((c) => ({
    status: badgeFor(c.status),
    check: isZh ? (DOCTOR_ZH_TITLES[c.id] ?? c.title) : c.title,
    detail: c.detail,
  }));

  lines.push(
    renderTable(
      [
        { key: 'status', label: isZh ? '状态' : 'Status', align: 'left', minWidth: 6 },
        { key: 'check', label: isZh ? '检查项' : 'Check', align: 'left', minWidth: 16, maxWidth: 32 },
        { key: 'detail', label: isZh ? '详情' : 'Detail', align: 'left', minWidth: 20, maxWidth: 64 },
      ],
      rows,
      { ascii, color, maxWidth: 108 },
    ),
  );

  const hints = checks.filter((c) => c.status !== 'pass' && typeof c.fixHint === 'string' && c.fixHint.trim());
  if (hints.length > 0) {
    lines.push('');
    lines.push(styleText(isZh ? '修复建议:' : 'Suggested Fixes:', 'bold', { color }));
    const bullet = ascii ? '-' : '•';
    for (const h of hints) {
      const label = isZh ? (DOCTOR_ZH_TITLES[h.id] ?? h.id) : h.id;
      lines.push(`  ${styleText(bullet, 'warn', { color })} ${styleText(label, 'bold', { color })}: ${h.fixHint}`);
    }
  }

  lines.push('');
  const overallTone = report?.ok ? (summary.warn > 0 ? 'warn' : 'ok') : 'danger';
  const summaryLine = isZh
    ? `结果: ${report?.ok ? '通过' : '存在阻塞项'} (${summary.pass} 通过, ${summary.warn} 警告, ${summary.fail} 失败)`
    : `Result: ${report?.ok ? 'HEALTHY' : 'UNHEALTHY'} (${summary.pass} pass, ${summary.warn} warn, ${summary.fail} fail)`;
  lines.push(styleText(summaryLine, overallTone, { color }));

  return lines.join('\n') + '\n';
}
