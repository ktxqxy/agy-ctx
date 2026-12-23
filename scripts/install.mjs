#!/usr/bin/env node
/**
 * @fileoverview Cross-platform zero-dependency installer & uninstaller for `agy-ctx`.
 *
 * Registers the `agy-ctx` Antigravity plugin under `<homeDir>/.gemini/config/plugins/agy-ctx`
 * and optionally wires `/statusline` inside `<homeDir>/.gemini/antigravity-cli/settings.json`
 * with automatic pre-install backup, idempotent re-installs, and clean state restoration on
 * uninstall.
 *
 * Strictly zero third-party dependencies (Node.js built-ins only) and never touches host
 * SQLite `.db` files or `app.asar`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(THIS_DIR, '..');

const VALID_STYLES = new Set(['pills', 'lines', 'classic']);
const VALID_LINES = new Set(['auto', '1', '2']);
const VALID_LANGS = new Set(['en', 'zh']);

const COPY_EXCLUDED_DIRS = new Set([
  '.git',
  '.github',
  'node_modules',
  'dist',
  'coverage',
  '.agy-ctx-cache',
  'tmp',
  'tests',
]);

const COPY_EXCLUDED_FILES = new Set([
  '.DS_Store',
  'AGENTS.md',
  'GEMINI.md',
]);

/**
 * Reads the package version from `<repoRoot>/package.json`.
 * @param {string} repoRoot
 * @returns {string}
 */
function readPackageVersion(repoRoot) {
  try {
    const raw = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return '1.0.0';
}

/**
 * Resolves the target home directory cleanly so isolated `HOME=$(mktemp -d)` works reliably.
 * @param {{ homeDir?: string, home?: string, env?: Record<string, string | undefined> }} options
 * @returns {string}
 */
function resolveHomeDir(options = {}) {
  const explicit =
    typeof options.homeDir === 'string' && options.homeDir.trim()
      ? options.homeDir.trim()
      : typeof options.home === 'string' && options.home.trim()
        ? options.home.trim()
        : null;
  if (explicit) {
    return path.resolve(explicit);
  }
  const env = options.env ?? process.env;
  const fromEnv =
    (typeof env?.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : null) ??
    (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim() ? env.USERPROFILE.trim() : null);
  return path.resolve(fromEnv ?? os.homedir());
}

/**
 * Safely checks whether a path exists on disk (including broken symlinks via `lstatSync`).
 * @param {string} targetPath
 * @returns {fs.Stats | null}
 */
function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Safely checks whether a file exists (`statSync`).
 * @param {string} targetPath
 * @returns {boolean}
 */
function fileExists(targetPath) {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

/**
 * Quotes a single command-line argument safely for POSIX `/bin/sh` or Windows `cmd.exe`.
 * @param {string} value
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
function quoteCommandArg(value, platform = process.platform) {
  const str = String(value);
  if (platform === 'win32') {
    if (str.length > 0 && /^[A-Za-z0-9_./:\\-]+$/.test(str)) {
      return str;
    }
    return `"${str.replace(/"/g, '""')}"`;
  }
  if (str.length > 0 && /^[A-Za-z0-9_./:@+=,-]+$/.test(str)) {
    return str;
  }
  return `"${str.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * Builds the `statusLine.command` string with properly quoted Node and CLI paths + flags.
 * @param {{
 *   nodeBin: string,
 *   cliScriptPath: string,
 *   style: string,
 *   lines: string,
 *   ascii: boolean,
 *   platform?: string,
 * }} params
 * @returns {string}
 */
function buildStatuslineCommand({ nodeBin, cliScriptPath, style, lines, ascii, platform = process.platform }) {
  const parts = [
    quoteCommandArg(nodeBin, platform),
    quoteCommandArg(cliScriptPath, platform),
    'statusline',
    '--style',
    style,
    '--lines',
    lines,
  ];
  if (ascii) {
    parts.push('--ascii');
  }
  return parts.join(' ');
}

/**
 * Reads and validates a JSON object file if it exists.
 * @param {string} filePath
 * @returns {{ exists: boolean, raw: string | null, data: Record<string, any> | null }}
 */
function readJsonObjectFile(filePath) {
  if (!fileExists(filePath)) {
    return { exists: false, raw: null, data: null };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return { exists: true, raw, data: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON in "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected top-level JSON object in "${filePath}".`);
  }
  return { exists: true, raw, data: parsed };
}

/**
 * Reads the install state marker safely (returns `null` if missing or unreadable).
 * @param {string} markerPath
 * @returns {Record<string, any> | null}
 */
function readInstallMarker(markerPath) {
  try {
    if (!fileExists(markerPath)) return null;
    const raw = fs.readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Deep-clones plain JSON-serializable values.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Recursively copies clean plugin files from `srcDir` into `destDir`, omitting
 * development/git/test artifacts.
 * @param {string} srcDir
 * @param {string} destDir
 */
function copyPluginDirectory(srcDir, destDir) {
  const resolvedSrc = path.resolve(srcDir);
  const resolvedDest = path.resolve(destDir);
  if (resolvedDest === resolvedSrc || resolvedDest.startsWith(resolvedSrc + path.sep)) {
    throw new Error(`Refusing to copy plugin into a subdirectory of itself: ${resolvedDest}`);
  }

  fs.mkdirSync(resolvedDest, { recursive: true });

  const walk = (relDir) => {
    const absSrcDir = relDir ? path.join(resolvedSrc, relDir) : resolvedSrc;
    const absDestDir = relDir ? path.join(resolvedDest, relDir) : resolvedDest;
    fs.mkdirSync(absDestDir, { recursive: true });

    const entries = fs.readdirSync(absSrcDir, { withFileTypes: true });
    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (COPY_EXCLUDED_DIRS.has(entry.name)) continue;
        walk(relPath);
      } else if (entry.isFile()) {
        if (COPY_EXCLUDED_FILES.has(entry.name)) continue;
        if (entry.name.endsWith('.zip') || entry.name.endsWith('.bak')) continue;
        if (relPath === 'scripts/package-release.mjs' || relPath === 'scripts/check-invariants.mjs') {
          continue;
        }
        const srcFile = path.join(absSrcDir, entry.name);
        const destFile = path.join(absDestDir, entry.name);
        fs.copyFileSync(srcFile, destFile);
        if (process.platform !== 'win32') {
          const st = fs.statSync(srcFile);
          if ((st.mode & 0o111) !== 0 || relPath === 'bin/agy-ctx.mjs' || relPath === 'install.sh') {
            fs.chmodSync(destFile, 0o755);
          }
        }
      }
    }
  };

  walk('');
}

/**
 * Determines whether plugin and/or statusline targets should be processed.
 * Default when neither `--plugin` nor `--statusline` is explicitly passed: both
 * (with `--no-statusline` opting out of statusline).
 *
 * @param {Record<string, any>} options
 * @returns {{ targetPlugin: boolean, targetStatusline: boolean }}
 */
function resolveTargets(options = {}) {
  const noStatusline = Boolean(options.noStatusline ?? options['no-statusline']);
  if (options.all === true) {
    return { targetPlugin: true, targetStatusline: !noStatusline };
  }
  const explicitPlugin = Boolean(options.plugin);
  const explicitStatusline = Boolean(options.statusline);
  if (explicitPlugin || explicitStatusline) {
    return {
      targetPlugin: explicitPlugin,
      targetStatusline: explicitStatusline && !noStatusline,
    };
  }
  return {
    targetPlugin: true,
    targetStatusline: !noStatusline,
  };
}

/**
 * Builds canonical target paths under `<homeDir>`.
 * @param {string} homeDir
 */
function resolveInstallPaths(homeDir) {
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const pluginParentDir = path.join(configDir, 'plugins');
  const pluginDest = path.join(pluginParentDir, 'agy-ctx');
  const mcpConfigPath = path.join(configDir, 'mcp_config.json');
  const mcpBackupPath = path.join(configDir, 'mcp_config.json.agy-ctx.bak');
  const cliConfigDir = path.join(geminiDir, 'antigravity-cli');
  const settingsPath = path.join(cliConfigDir, 'settings.json');
  const backupPath = path.join(cliConfigDir, 'settings.json.agy-ctx.bak');
  const markerPath = path.join(cliConfigDir, '.agy-ctx-install.json');
  const cacheDir = path.join(cliConfigDir, '.agy-ctx-cache');

  return {
    geminiDir,
    configDir,
    pluginParentDir,
    pluginDest,
    mcpConfigPath,
    mcpBackupPath,
    cliConfigDir,
    settingsPath,
    backupPath,
    markerPath,
    cacheDir,
  };
}

function isAgyCtxMcpEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const args = Array.isArray(entry.args) ? entry.args.join(' ') : '';
  return args.includes('agy-ctx-mcp.mjs');
}

/**
 * Checks whether a `statusLine` entry appears to be managed by `agy-ctx`.
 * @param {any} statusLineObj
 * @returns {boolean}
 */
function isAgyCtxStatusline(statusLineObj) {
  if (!statusLineObj || typeof statusLineObj !== 'object') return false;
  const cmd = typeof statusLineObj.command === 'string' ? statusLineObj.command : '';
  return cmd.includes('agy-ctx') && cmd.includes('statusline');
}

/**
 * Installs `agy-ctx` plugin registration and/or Antigravity CLI `/statusline` configuration.
 *
 * @param {{
 *   homeDir?: string,
 *   home?: string,
 *   repoRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   nodeBin?: string,
 *   platform?: string,
 *   style?: 'pills' | 'lines' | 'classic',
 *   lines?: 'auto' | '1' | '2',
 *   ascii?: boolean,
 *   noStatusline?: boolean,
 *   statusline?: boolean,
 *   plugin?: boolean,
 *   all?: boolean,
 *   copy?: boolean,
 *   force?: boolean,
 *   dryRun?: boolean,
 * }} [options]
 */
export function install(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const style = typeof safeOpts.style === 'string' ? safeOpts.style.trim().toLowerCase() : 'pills';
  if (!VALID_STYLES.has(style)) {
    throw new Error(`Invalid --style "${safeOpts.style}". Expected pills, lines, or classic.`);
  }
  const lines = typeof safeOpts.lines === 'string' ? safeOpts.lines.trim().toLowerCase() : 'auto';
  if (!VALID_LINES.has(lines)) {
    throw new Error(`Invalid --lines "${safeOpts.lines}". Expected auto, 1, or 2.`);
  }

  const ascii = Boolean(safeOpts.ascii);
  const withMcp = Boolean(safeOpts.withMcp ?? safeOpts['with-mcp']);
  const dryRun = Boolean(safeOpts.dryRun ?? safeOpts['dry-run']);
  const platform = typeof safeOpts.platform === 'string' ? safeOpts.platform : process.platform;
  const preferCopy = Boolean(safeOpts.copy) || platform === 'win32';
  const homeDir = resolveHomeDir(safeOpts);
  const repoRoot = safeOpts.repoRoot ? path.resolve(safeOpts.repoRoot) : DEFAULT_REPO_ROOT;
  const nodeBin = typeof safeOpts.nodeBin === 'string' && safeOpts.nodeBin.trim()
    ? safeOpts.nodeBin.trim()
    : process.execPath;
  const version = readPackageVersion(repoRoot);
  const { targetPlugin, targetStatusline } = resolveTargets(safeOpts);
  const paths = resolveInstallPaths(homeDir);
  const existingMarker = readInstallMarker(paths.markerPath);
  const actions = [];

  // 1. Register plugin into <homeDir>/.gemini/config/plugins/agy-ctx
  let pluginMethod = null;
  let pluginChanged = false;
  if (targetPlugin) {
    const existingPluginStat = safeLstat(paths.pluginDest);
    if (dryRun) {
      pluginMethod = preferCopy ? 'copy' : 'symlink';
      pluginChanged = true;
      actions.push(
        `[dry-run] Register plugin at ${paths.pluginDest} via ${pluginMethod}${existingPluginStat ? ' (replacing existing)' : ''}`,
      );
    } else {
      fs.mkdirSync(paths.pluginParentDir, { recursive: true });
      if (existingPluginStat) {
        fs.rmSync(paths.pluginDest, { recursive: true, force: true });
      }
      if (preferCopy) {
        copyPluginDirectory(repoRoot, paths.pluginDest);
        pluginMethod = 'copy';
      } else {
        try {
          fs.symlinkSync(repoRoot, paths.pluginDest, 'dir');
          pluginMethod = 'symlink';
        } catch {
          copyPluginDirectory(repoRoot, paths.pluginDest);
          pluginMethod = 'copy';
        }
      }
      pluginChanged = true;
      actions.push(`Registered plugin at ${paths.pluginDest} (${pluginMethod})`);
    }
  }

  // 2. Configure /statusline in <homeDir>/.gemini/antigravity-cli/settings.json
  let statuslineCommand = null;
  let statuslineChanged = false;
  let backupCreated = false;
  let createdSettingsFile = existingMarker?.createdSettingsFile ?? false;
  let hadPreviousStatusLine = existingMarker?.hadPreviousStatusLine ?? false;
  let previousStatusLine = existingMarker ? cloneJson(existingMarker.previousStatusLine ?? null) : null;

  if (targetStatusline) {
    const cliScriptPath =
      targetPlugin && pluginMethod === 'copy'
        ? path.join(paths.pluginDest, 'bin', 'agy-ctx.mjs')
        : path.join(repoRoot, 'bin', 'agy-ctx.mjs');

    statuslineCommand = buildStatuslineCommand({
      nodeBin,
      cliScriptPath,
      style,
      lines,
      ascii,
      platform,
    });

    const newStatusLine = {
      type: 'command',
      command: statuslineCommand,
      enabled: true,
      padding: 0,
      stack_with_default: false,
    };

    const existingSettings = readJsonObjectFile(paths.settingsPath);
    const hasExistingMarkerStatusline = Boolean(existingMarker?.statuslineInstalled);

    if (!hasExistingMarkerStatusline) {
      createdSettingsFile = !existingSettings.exists;
      if (
        existingSettings.exists &&
        existingSettings.data &&
        Object.prototype.hasOwnProperty.call(existingSettings.data, 'statusLine') &&
        existingSettings.data.statusLine !== undefined
      ) {
        hadPreviousStatusLine = true;
        previousStatusLine = cloneJson(existingSettings.data.statusLine);
      } else {
        hadPreviousStatusLine = false;
        previousStatusLine = null;
      }
    }

    const backupAlreadyExists = fileExists(paths.backupPath);
    const shouldCreateBackup = existingSettings.exists && !backupAlreadyExists;

    if (dryRun) {
      if (shouldCreateBackup) {
        actions.push(`[dry-run] Backup ${paths.settingsPath} -> ${paths.backupPath}`);
      }
      actions.push(`[dry-run] Configure statusLine in ${paths.settingsPath}`);
      statuslineChanged = true;
    } else {
      fs.mkdirSync(paths.cliConfigDir, { recursive: true });
      if (shouldCreateBackup) {
        fs.copyFileSync(paths.settingsPath, paths.backupPath);
        backupCreated = true;
        actions.push(`Backed up existing settings.json to ${paths.backupPath}`);
      }

      const nextSettings = existingSettings.data ? { ...existingSettings.data } : {};
      nextSettings.statusLine = newStatusLine;
      fs.writeFileSync(paths.settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, 'utf8');
      statuslineChanged = true;
      actions.push(`Configured statusLine in ${paths.settingsPath}`);
    }
  }

  // 2b. Optionally register opt-in read-only MCP server (`--with-mcp`)
  let mcpChanged = false;
  let mcpBackupCreated = false;
  let mcpScriptPath = null;
  let createdMcpConfigFile = existingMarker?.createdMcpConfigFile ?? false;
  let hadPreviousMcpEntry = existingMarker?.hadPreviousMcpEntry ?? false;
  let previousMcpEntry = existingMarker ? cloneJson(existingMarker.previousMcpEntry ?? null) : null;

  if (withMcp) {
    mcpScriptPath =
      targetPlugin && pluginMethod === 'copy'
        ? path.join(paths.pluginDest, 'src', 'mcp', 'agy-ctx-mcp.mjs')
        : path.join(repoRoot, 'src', 'mcp', 'agy-ctx-mcp.mjs');

    const existingMcp = readJsonObjectFile(paths.mcpConfigPath);
    const hasExistingMarkerMcp = Boolean(existingMarker?.mcpInstalled);
    const currentServers =
      existingMcp.data &&
      typeof existingMcp.data.mcpServers === 'object' &&
      existingMcp.data.mcpServers &&
      !Array.isArray(existingMcp.data.mcpServers)
        ? existingMcp.data.mcpServers
        : {};

    if (!hasExistingMarkerMcp) {
      createdMcpConfigFile = !existingMcp.exists;
      if (Object.prototype.hasOwnProperty.call(currentServers, 'agy_ctx')) {
        hadPreviousMcpEntry = true;
        previousMcpEntry = cloneJson(currentServers.agy_ctx);
      } else {
        hadPreviousMcpEntry = false;
        previousMcpEntry = null;
      }
    }

    const mcpBackupExists = fileExists(paths.mcpBackupPath);
    const shouldBackupMcp = existingMcp.exists && !mcpBackupExists;

    if (dryRun) {
      if (shouldBackupMcp) {
        actions.push(`[dry-run] Backup ${paths.mcpConfigPath} -> ${paths.mcpBackupPath}`);
      }
      actions.push(`[dry-run] Register opt-in MCP server "agy_ctx" in ${paths.mcpConfigPath}`);
      mcpChanged = true;
    } else {
      fs.mkdirSync(paths.configDir, { recursive: true });
      if (shouldBackupMcp) {
        fs.copyFileSync(paths.mcpConfigPath, paths.mcpBackupPath);
        mcpBackupCreated = true;
        actions.push(`Backed up existing mcp_config.json to ${paths.mcpBackupPath}`);
      }
      const nextMcp = existingMcp.data ? { ...existingMcp.data } : {};
      const nextServers =
        nextMcp.mcpServers && typeof nextMcp.mcpServers === 'object' && !Array.isArray(nextMcp.mcpServers)
          ? { ...nextMcp.mcpServers }
          : {};
      nextServers.agy_ctx = {
        command: nodeBin,
        args: [mcpScriptPath],
      };
      nextMcp.mcpServers = nextServers;
      fs.writeFileSync(paths.mcpConfigPath, `${JSON.stringify(nextMcp, null, 2)}\n`, 'utf8');
      mcpChanged = true;
      actions.push(`Registered opt-in MCP server "agy_ctx" in ${paths.mcpConfigPath}`);
    }
  }

  // 3. Persist install state marker <homeDir>/.gemini/antigravity-cli/.agy-ctx-install.json
  const markerPayload = {
    version,
    installedAt: new Date().toISOString(),
    pluginDest: paths.pluginDest,
    pluginInstalled: targetPlugin ? true : Boolean(existingMarker?.pluginInstalled),
    pluginMethod: targetPlugin ? pluginMethod : (existingMarker?.pluginMethod ?? null),
    statuslineInstalled: targetStatusline ? true : Boolean(existingMarker?.statuslineInstalled),
    createdSettingsFile,
    hadPreviousStatusLine,
    previousStatusLine,
    mcpInstalled: withMcp ? true : Boolean(existingMarker?.mcpInstalled),
    mcpConfigPath: paths.mcpConfigPath,
    createdMcpConfigFile,
    hadPreviousMcpEntry,
    previousMcpEntry,
  };

  if (dryRun) {
    actions.push(`[dry-run] Write install marker ${paths.markerPath}`);
  } else if (targetPlugin || targetStatusline || withMcp) {
    fs.mkdirSync(paths.cliConfigDir, { recursive: true });
    fs.writeFileSync(paths.markerPath, `${JSON.stringify(markerPayload, null, 2)}\n`, 'utf8');
    actions.push(`Wrote install marker ${paths.markerPath}`);
  }

  return {
    ok: true,
    action: 'install',
    version,
    dryRun,
    homeDir,
    repoRoot,
    plugin: {
      requested: targetPlugin,
      method: pluginMethod,
      dest: paths.pluginDest,
      changed: pluginChanged,
    },
    statusline: {
      requested: targetStatusline,
      settingsPath: paths.settingsPath,
      backupPath: paths.backupPath,
      backupCreated,
      command: statuslineCommand,
      style,
      lines,
      ascii,
      changed: statuslineChanged,
    },
    mcp: {
      requested: withMcp,
      configPath: paths.mcpConfigPath,
      backupPath: paths.mcpBackupPath,
      backupCreated: mcpBackupCreated,
      scriptPath: mcpScriptPath,
      changed: mcpChanged,
    },
    markerPath: paths.markerPath,
    marker: markerPayload,
    actions,
  };
}

/**
 * Cleanly removes `agy-ctx` plugin registration and/or reverts `/statusline` in `settings.json`.
 * Strictly idempotent: zero errors when already uninstalled.
 *
 * @param {{
 *   homeDir?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   statusline?: boolean,
 *   plugin?: boolean,
 *   all?: boolean,
 *   keepBackup?: boolean,
 *   dryRun?: boolean,
 * }} [options]
 */
export function uninstall(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const dryRun = Boolean(safeOpts.dryRun ?? safeOpts['dry-run']);
  const keepBackup = Boolean(safeOpts.keepBackup ?? safeOpts['keep-backup']);
  const homeDir = resolveHomeDir(safeOpts);
  const { targetPlugin, targetStatusline } = resolveTargets({ ...safeOpts, noStatusline: false });
  const paths = resolveInstallPaths(homeDir);
  const marker = readInstallMarker(paths.markerPath);
  const actions = [];

  // 1. Remove plugin symlink or copied directory
  let pluginRemoved = false;
  const pluginDest =
    typeof marker?.pluginDest === 'string' && marker.pluginDest.trim()
      ? marker.pluginDest.trim()
      : paths.pluginDest;

  if (targetPlugin) {
    const st = safeLstat(pluginDest);
    if (st) {
      if (dryRun) {
        actions.push(`[dry-run] Remove plugin at ${pluginDest}`);
      } else {
        fs.rmSync(pluginDest, { recursive: true, force: true });
        actions.push(`Removed plugin at ${pluginDest}`);
      }
      pluginRemoved = true;
    }
  }

  // 2. Revert settings.json statusLine
  let statuslineChanged = false;
  let restoredPrevious = false;
  let removedSettingsFile = false;
  const backupExists = fileExists(paths.backupPath);

  if (targetStatusline && fileExists(paths.settingsPath)) {
    const existingSettings = readJsonObjectFile(paths.settingsPath);
    const current = existingSettings.data ? { ...existingSettings.data } : {};
    const hasStatusLine = Object.prototype.hasOwnProperty.call(current, 'statusLine');

    let backupData = null;
    if (!marker && backupExists) {
      try {
        backupData = readJsonObjectFile(paths.backupPath).data;
      } catch {
        backupData = null;
      }
    }

    let shouldMutateSettings = false;
    let shouldDeleteSettingsFile = false;

    if (marker?.hadPreviousStatusLine === true && marker.previousStatusLine !== undefined) {
      current.statusLine = cloneJson(marker.previousStatusLine);
      restoredPrevious = true;
      shouldMutateSettings = true;
    } else if (
      !marker &&
      backupData &&
      Object.prototype.hasOwnProperty.call(backupData, 'statusLine') &&
      backupData.statusLine !== undefined
    ) {
      current.statusLine = cloneJson(backupData.statusLine);
      restoredPrevious = true;
      shouldMutateSettings = true;
    } else if (hasStatusLine && (marker || isAgyCtxStatusline(current.statusLine))) {
      delete current.statusLine;
      shouldMutateSettings = true;
      const remainingKeys = Object.keys(current);
      if (
        remainingKeys.length === 0 &&
        (marker?.createdSettingsFile === true || (!marker && !backupExists))
      ) {
        shouldDeleteSettingsFile = true;
      }
    }

    if (shouldDeleteSettingsFile) {
      if (dryRun) {
        actions.push(`[dry-run] Remove empty ${paths.settingsPath}`);
      } else {
        fs.unlinkSync(paths.settingsPath);
        actions.push(`Removed ${paths.settingsPath} (created by agy-ctx and now empty)`);
      }
      removedSettingsFile = true;
      statuslineChanged = true;
    } else if (shouldMutateSettings) {
      if (dryRun) {
        actions.push(
          restoredPrevious
            ? `[dry-run] Restore previous statusLine in ${paths.settingsPath}`
            : `[dry-run] Remove statusLine from ${paths.settingsPath}`,
        );
      } else {
        fs.writeFileSync(paths.settingsPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
        actions.push(
          restoredPrevious
            ? `Restored previous statusLine in ${paths.settingsPath}`
            : `Removed statusLine from ${paths.settingsPath}`,
        );
      }
      statuslineChanged = true;
    }
  }

  // 2b. Revert opt-in MCP entry in mcp_config.json if installed
  let mcpChanged = false;
  let mcpBackupRemoved = false;
  const targetMcp = targetPlugin || Boolean(safeOpts.withMcp ?? safeOpts['with-mcp']);
  const mcpBackupExists = fileExists(paths.mcpBackupPath);

  if (targetMcp && fileExists(paths.mcpConfigPath)) {
    const existingMcp = readJsonObjectFile(paths.mcpConfigPath);
    const currentMcp = existingMcp.data ? { ...existingMcp.data } : {};
    const currentServers =
      currentMcp.mcpServers && typeof currentMcp.mcpServers === 'object' && !Array.isArray(currentMcp.mcpServers)
        ? { ...currentMcp.mcpServers }
        : null;

    if (currentServers && Object.prototype.hasOwnProperty.call(currentServers, 'agy_ctx')) {
      const managedByUs = Boolean(marker?.mcpInstalled) || isAgyCtxMcpEntry(currentServers.agy_ctx);
      if (managedByUs) {
        let shouldDeleteMcpFile = false;
        if (marker?.hadPreviousMcpEntry === true && marker.previousMcpEntry !== undefined) {
          currentServers.agy_ctx = cloneJson(marker.previousMcpEntry);
          currentMcp.mcpServers = currentServers;
        } else {
          delete currentServers.agy_ctx;
          currentMcp.mcpServers = currentServers;
          const remainingServers = Object.keys(currentServers).length;
          const remainingTopKeys = Object.keys(currentMcp).filter((k) => k !== 'mcpServers').length;
          if (remainingServers === 0 && remainingTopKeys === 0 && marker?.createdMcpConfigFile === true) {
            shouldDeleteMcpFile = true;
          }
        }

        if (shouldDeleteMcpFile) {
          if (dryRun) {
            actions.push(`[dry-run] Remove empty ${paths.mcpConfigPath}`);
          } else {
            fs.unlinkSync(paths.mcpConfigPath);
            actions.push(`Removed ${paths.mcpConfigPath} (created by agy-ctx and now empty)`);
          }
        } else if (dryRun) {
          actions.push(`[dry-run] Remove opt-in MCP server "agy_ctx" from ${paths.mcpConfigPath}`);
        } else {
          fs.writeFileSync(paths.mcpConfigPath, `${JSON.stringify(currentMcp, null, 2)}\n`, 'utf8');
          actions.push(`Removed opt-in MCP server "agy_ctx" from ${paths.mcpConfigPath}`);
        }
        mcpChanged = true;
      }
    }
  }

  if (targetMcp && !keepBackup && mcpBackupExists) {
    if (dryRun) {
      actions.push(`[dry-run] Remove backup ${paths.mcpBackupPath}`);
    } else {
      fs.unlinkSync(paths.mcpBackupPath);
      actions.push(`Removed backup ${paths.mcpBackupPath}`);
    }
    mcpBackupRemoved = true;
  }

  // 3. Clean up backup, marker, and empty cache directory
  let backupRemoved = false;
  if (targetStatusline && !keepBackup && backupExists) {
    if (dryRun) {
      actions.push(`[dry-run] Remove backup ${paths.backupPath}`);
    } else {
      fs.unlinkSync(paths.backupPath);
      actions.push(`Removed backup ${paths.backupPath}`);
    }
    backupRemoved = true;
  }

  let markerRemoved = false;
  if (fileExists(paths.markerPath)) {
    const remainingPlugin = targetPlugin ? false : Boolean(marker?.pluginInstalled);
    const remainingStatusline = targetStatusline ? false : Boolean(marker?.statuslineInstalled);

    if (!remainingPlugin && !remainingStatusline) {
      if (dryRun) {
        actions.push(`[dry-run] Remove install marker ${paths.markerPath}`);
      } else {
        fs.unlinkSync(paths.markerPath);
        actions.push(`Removed install marker ${paths.markerPath}`);
      }
      markerRemoved = true;
    } else if (!dryRun && marker) {
      const updatedMarker = {
        ...marker,
        pluginInstalled: remainingPlugin,
        statuslineInstalled: remainingStatusline,
        ...(targetStatusline
          ? { createdSettingsFile: false, hadPreviousStatusLine: false, previousStatusLine: null }
          : {}),
      };
      fs.writeFileSync(paths.markerPath, `${JSON.stringify(updatedMarker, null, 2)}\n`, 'utf8');
      actions.push(`Updated install marker ${paths.markerPath}`);
    }
  }

  let cacheCleaned = false;
  if (targetPlugin && targetStatusline) {
    const cacheStat = safeLstat(paths.cacheDir);
    if (cacheStat?.isDirectory()) {
      try {
        const entries = fs.readdirSync(paths.cacheDir);
        if (entries.length === 0) {
          if (dryRun) {
            actions.push(`[dry-run] Remove empty cache directory ${paths.cacheDir}`);
          } else {
            fs.rmdirSync(paths.cacheDir);
            actions.push(`Removed empty cache directory ${paths.cacheDir}`);
          }
          cacheCleaned = true;
        }
      } catch {
        // Ignore cache cleanup errors
      }
    }
  }

  const alreadyUninstalled =
    !pluginRemoved && !statuslineChanged && !mcpChanged && !backupRemoved && !mcpBackupRemoved && !markerRemoved && !cacheCleaned;

  return {
    ok: true,
    action: 'uninstall',
    dryRun,
    homeDir,
    plugin: {
      requested: targetPlugin,
      dest: pluginDest,
      removed: pluginRemoved,
    },
    statusline: {
      requested: targetStatusline,
      settingsPath: paths.settingsPath,
      restoredPrevious,
      removedSettingsFile,
      changed: statuslineChanged,
    },
    mcp: {
      requested: targetMcp,
      configPath: paths.mcpConfigPath,
      changed: mcpChanged,
      backupRemoved: mcpBackupRemoved,
    },
    backupRemoved,
    markerRemoved,
    cacheCleaned,
    alreadyUninstalled,
    actions,
  };
}

/**
 * Formats CLI help for `scripts/install.mjs`.
 * @param {'en' | 'zh'} [lang='en']
 * @returns {string}
 */
function renderInstallHelp(lang = 'en') {
  if (lang === 'zh') {
    return [
      'agy-ctx 跨平台零依赖安装器',
      '',
      '用法: node scripts/install.mjs <install|uninstall> [选项]',
      '',
      '安装选项:',
      '  --style <pills|lines|classic>  状态栏样式 (默认: pills)',
      '  --lines <auto|1|2>             状态栏行数模式 (默认: auto)',
      '  --ascii                        状态栏启用纯 ASCII 输出',
      '  --no-statusline                仅注册插件，不修改 settings.json 状态栏',
      '  --with-mcp                     可选注册只读 agy_ctx MCP 工具（默认关闭）',
      '  --plugin                       仅处理插件注册/卸载',
      '  --statusline                   仅处理状态栏配置/卸载',
      '  --copy                         以目录复制代替符号链接',
      '  --home <dir>                   覆盖目标主目录 (支持隔离测试)',
      '  --dry-run                      仅预览计划操作，不写入磁盘',
      '  --json                         输出结构化 JSON',
      '',
      '卸载选项:',
      '  --keep-backup                  卸载时保留 settings.json.agy-ctx.bak',
      '',
    ].join('\n');
  }
  return [
    'agy-ctx Cross-Platform Zero-Dependency Installer',
    '',
    'Usage: node scripts/install.mjs <install|uninstall> [options]',
    '',
    'Install options:',
    '  --style <pills|lines|classic>  Statusline visual style (default: pills)',
    '  --lines <auto|1|2>             Statusline line mode (default: auto)',
    '  --ascii                        Use ASCII-only statusline output',
    '  --no-statusline                Register plugin only; skip settings.json statusLine',
    '  --with-mcp                     Opt-in register read-only agy_ctx MCP server (default: off)',
    '  --plugin                       Target plugin registration only',
    '  --statusline                   Target statusline settings only',
    '  --copy                         Copy plugin directory instead of symlinking',
    '  --home <dir>                   Override target home directory',
    '  --dry-run                      Preview planned changes without writing files',
    '  --json                         Emit machine-readable JSON',
    '',
    'Uninstall options:',
    '  --keep-backup                  Keep settings.json.agy-ctx.bak on uninstall',
    '',
  ].join('\n');
}

/**
 * Parses CLI argument array into normalized installer options.
 * @param {string[]} argv
 */
function parseInstallArgv(argv) {
  const opts = {
    action: null,
    style: 'pills',
    lines: 'auto',
    ascii: false,
    noStatusline: false,
    withMcp: false,
    plugin: false,
    statusline: false,
    all: false,
    copy: false,
    force: false,
    yes: false,
    keepBackup: false,
    dryRun: false,
    json: false,
    help: false,
    lang: 'en',
    homeDir: undefined,
    scope: undefined,
  };

  const VALUE_FLAGS = new Set(['--style', '--lines', '--home', '--lang', '--scope', '--node-bin']);

  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '--ascii') {
      opts.ascii = true;
      continue;
    }
    if (token === '--no-statusline') {
      opts.noStatusline = true;
      continue;
    }
    if (token === '--with-mcp') {
      opts.withMcp = true;
      continue;
    }
    if (token === '--statusline') {
      opts.statusline = true;
      continue;
    }
    if (token === '--plugin') {
      opts.plugin = true;
      continue;
    }
    if (token === '--all') {
      opts.all = true;
      continue;
    }
    if (token === '--copy') {
      opts.copy = true;
      continue;
    }
    if (token === '--force') {
      opts.force = true;
      continue;
    }
    if (token === '--yes' || token === '-y') {
      opts.yes = true;
      continue;
    }
    if (token === '--keep-backup') {
      opts.keepBackup = true;
      continue;
    }
    if (token === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (token === '--json') {
      opts.json = true;
      continue;
    }
    if (token === '--uninstall') {
      opts.action = 'uninstall';
      continue;
    }

    let flagName = token;
    let flagValue;
    const eqIdx = token.indexOf('=');
    if (token.startsWith('--') && eqIdx !== -1) {
      flagName = token.slice(0, eqIdx);
      flagValue = token.slice(eqIdx + 1);
    }

    if (VALUE_FLAGS.has(flagName)) {
      if (flagValue === undefined) {
        if (i + 1 >= argv.length) {
          return { ok: false, error: `Missing value for option "${flagName}".` };
        }
        flagValue = String(argv[++i]);
      }
      if (flagName === '--style') opts.style = flagValue;
      else if (flagName === '--lines') opts.lines = flagValue;
      else if (flagName === '--home') opts.homeDir = flagValue;
      else if (flagName === '--lang') opts.lang = flagValue.trim().toLowerCase();
      else if (flagName === '--scope') opts.scope = flagValue;
      else if (flagName === '--node-bin') opts.nodeBin = flagValue;
      continue;
    }

    if (token.startsWith('-')) {
      return { ok: false, error: `Unknown option "${token}".` };
    }

    if (!opts.action && (token === 'install' || token === 'uninstall')) {
      opts.action = token;
      continue;
    }

    return { ok: false, error: `Unexpected argument "${token}". Expected "install" or "uninstall".` };
  }

  if (!VALID_LANGS.has(opts.lang)) {
    return { ok: false, error: `Invalid --lang "${opts.lang}". Expected "en" or "zh".` };
  }

  return { ok: true, options: opts };
}

/**
 * Formats a concise human-readable install/uninstall summary.
 * @param {ReturnType<typeof install> | ReturnType<typeof uninstall>} result
 * @param {'en' | 'zh'} lang
 * @returns {string}
 */
function formatSummary(result, lang = 'en') {
  const isZh = lang === 'zh';
  const lines = [];
  const dryPrefix = result.dryRun ? (isZh ? '[演练] ' : '[DRY-RUN] ') : '';

  if (result.action === 'install') {
    lines.push(
      isZh
        ? `${dryPrefix}agy-ctx v${result.version} 安装完成`
        : `${dryPrefix}agy-ctx v${result.version} installed`,
    );
    if (result.plugin.requested) {
      lines.push(
        isZh
          ? `  • 插件目录: ${result.plugin.dest} (${result.plugin.method})`
          : `  • Plugin: ${result.plugin.dest} (${result.plugin.method})`,
      );
    }
    if (result.statusline.requested) {
      lines.push(
        isZh
          ? `  • 状态栏配置: ${result.statusline.settingsPath}`
          : `  • Statusline: ${result.statusline.settingsPath}`,
      );
      if (result.statusline.backupCreated) {
        lines.push(
          isZh
            ? `  • 配置备份: ${result.statusline.backupPath}`
            : `  • Backup: ${result.statusline.backupPath}`,
        );
      }
    }
    if (result.mcp?.requested) {
      lines.push(
        isZh
          ? `  • 可选 MCP (agy_ctx): ${result.mcp.configPath}`
          : `  • Opt-in MCP (agy_ctx): ${result.mcp.configPath}`,
      );
    }
  } else {
    if (result.alreadyUninstalled) {
      lines.push(
        isZh
          ? `${dryPrefix}agy-ctx 未检测到已安装组件（已是干净状态）`
          : `${dryPrefix}agy-ctx is already uninstalled (nothing to remove)`,
      );
    } else {
      lines.push(
        isZh ? `${dryPrefix}agy-ctx 卸载完成` : `${dryPrefix}agy-ctx uninstalled`,
      );
      for (const act of result.actions) {
        lines.push(`  • ${act}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Runs the installer CLI. Accepts EITHER:
 *  - a CLI `argv` string array (direct invocation: `node scripts/install.mjs install ...`), OR
 *  - a structured options object from `src/cli/commands.mjs` (`{ action: 'install' | 'uninstall', ... }`).
 *
 * @param {string[] | Record<string, any>} [argvOrOptions=[]]
 * @param {{
 *   stdout?: { write: (s: string) => unknown },
 *   stderr?: { write: (s: string) => unknown },
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 * }} [io={}]
 * @returns {Promise<number>} Exit code (`0` = ok, `1` = runtime error, `2` = usage error)
 */
export async function runInstallCli(argvOrOptions = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;

  let opts;
  if (Array.isArray(argvOrOptions)) {
    const parsed = parseInstallArgv(argvOrOptions);
    if (!parsed.ok) {
      stderr.write(`Error: ${parsed.error}\n`);
      return 2;
    }
    opts = parsed.options;
  } else if (argvOrOptions && typeof argvOrOptions === 'object') {
    opts = {
      action: argvOrOptions.action ?? 'install',
      style: argvOrOptions.style ?? 'pills',
      lines: argvOrOptions.lines ?? 'auto',
      ascii: Boolean(argvOrOptions.ascii),
      noStatusline: Boolean(argvOrOptions.noStatusline ?? argvOrOptions['no-statusline']),
      withMcp: Boolean(argvOrOptions.withMcp ?? argvOrOptions['with-mcp']),
      plugin: Boolean(argvOrOptions.plugin),
      statusline: Boolean(argvOrOptions.statusline),
      all: Boolean(argvOrOptions.all),
      copy: Boolean(argvOrOptions.copy),
      force: Boolean(argvOrOptions.force),
      yes: Boolean(argvOrOptions.yes),
      keepBackup: Boolean(argvOrOptions.keepBackup ?? argvOrOptions['keep-backup']),
      dryRun: Boolean(argvOrOptions.dryRun ?? argvOrOptions['dry-run']),
      json: Boolean(argvOrOptions.json),
      help: Boolean(argvOrOptions.help),
      lang: VALID_LANGS.has(argvOrOptions.lang) ? argvOrOptions.lang : 'en',
      homeDir: argvOrOptions.homeDir ?? argvOrOptions.home,
      repoRoot: argvOrOptions.repoRoot,
      nodeBin: argvOrOptions.nodeBin,
      platform: argvOrOptions.platform,
    };
  } else {
    stderr.write('Error: Invalid installer invocation arguments.\n');
    return 2;
  }

  if (opts.help || !opts.action) {
    stdout.write(renderInstallHelp(opts.lang));
    return opts.help ? 0 : 2;
  }

  if (opts.action !== 'install' && opts.action !== 'uninstall') {
    stderr.write(`Error: Unknown installer action "${opts.action}". Expected "install" or "uninstall".\n`);
    return 2;
  }

  try {
    const result =
      opts.action === 'install'
        ? install({ ...opts, env: opts.env ?? env })
        : uninstall({ ...opts, env: opts.env ?? env });

    if (opts.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(formatSummary(result, opts.lang));
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr.write(`Error: ${msg}\n`);
    return msg.startsWith('Invalid --') ? 2 : 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectExecution()) {
  runInstallCli(process.argv.slice(2), {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
  }).then((code) => {
    process.exitCode = code;
  });
}
