/**
 * @fileoverview Zero-dependency dual-mode Aux Pane Sidecar & Loopback HTTP/SSE Server
 * for `agy-ctx` (Antigravity Context & Token Intelligence Suite).
 *
 * Modes:
 *  1. Antigravity Host Sidecar SDK mode (`sidecar_sdk` `SidecarApp` when `ANTIGRAVITY_SIDECAR_WEB_PORT`
 *     is set and `sidecar_sdk` is importable).
 *  2. Antigravity Host Sidecar HTTP fallback mode (`node:http` bound strictly to `127.0.0.1` on
 *     `ANTIGRAVITY_SIDECAR_WEB_PORT`, validating `ANTIGRAVITY_SIDECAR_UI_TOKEN` when present).
 *  3. Standalone CLI / local web UI mode (`agy-ctx serve`, `node:http` bound strictly to
 *     loopback hosts `127.0.0.1`, `localhost`, or `::1`).
 *
 * Strictly read-only: never mutates host databases, never touches `app.asar`, never issues
 * outbound network requests, and never leaks raw home directory paths in API payloads.
 */

import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  auditStartupTax,
  buildUsageLedger,
  discoverConversations,
  discoverDataRoots,
  findConversationArtifacts,
  formatPercent,
  formatTokens,
  loadSessionSnapshot,
  readAccountQuota,
  readConversationSummariesDb,
  toCsvExport,
  toJsonExport,
  toMarkdownReport,
} from '../../src/core/index.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..', '..');
const DEFAULT_PUBLIC_DIR = path.join(THIS_DIR, 'public');
const DEFAULT_ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');

const SERVICE_NAME = 'agy-ctx-monitor';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3847;
const DEFAULT_SSE_INTERVAL_MS = 3_000;
const MIN_SSE_INTERVAL_MS = 1_000;
const MAX_SSE_INTERVAL_MS = 30_000;
const DEFAULT_MAX_SSE_CLIENTS = 16;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const VALID_RANGES = new Set([
  'session',
  'today',
  '24h',
  '7d',
  '30d',
  'daily',
  'weekly',
  'monthly',
  'all',
]);
const VALID_EXPORT_FORMATS = new Set(['json', 'csv', 'md']);
const VALID_EXPORT_SCOPES = new Set(['session', 'usage', 'all']);
const VALID_EXPORT_BY = new Set(['model', 'workspace', 'session', 'source', 'day']);
const VALID_LANGS = new Set(['en', 'zh']);

const DIMENSION_LABELS_ZH = Object.freeze({
  systemPrompt: '系统提示词',
  skills: '技能 (Skills)',
  rules: '规则 (Rules)',
  mcpTools: 'MCP 工具',
  files: '文件读写',
  terminal: '终端输出',
  web: '网页检索',
  thinking: '思考过程',
  assistant: '助手回复',
  userMessages: '用户消息',
});

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
});

const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' vscode-webview: antigravity: http://127.0.0.1:* http://localhost:*",
});

function loadServiceVersion() {
  try {
    const raw = fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback version when package.json is unavailable
  }
  return '1.0.0';
}

const SERVICE_VERSION = loadServiceVersion();

// ---------------------------------------------------------------------------
// Exported Pure Helpers
// ---------------------------------------------------------------------------

/**
 * Checks whether a bind host is strictly a loopback address (`127.0.0.1`, `localhost`, `::1`).
 * Rejects wildcard (`0.0.0.0`, `::`), LAN IPs, and external hostnames.
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Resolves Antigravity host sidecar runtime environment metadata.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{
 *   mode: 'sidecar' | 'standalone',
 *   isHostSidecar: boolean,
 *   webPort: number | null,
 *   uiToken: string | null,
 *   hasUiToken: boolean,
 *   appDataDir: string | null,
 *   conversationId: string | null,
 * }}
 */
export function resolveSidecarMode(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const rawWebPort =
    typeof safeEnv.ANTIGRAVITY_SIDECAR_WEB_PORT === 'string'
      ? safeEnv.ANTIGRAVITY_SIDECAR_WEB_PORT.trim()
      : '';
  const parsedWebPort = /^\d+$/.test(rawWebPort) ? Number.parseInt(rawWebPort, 10) : null;
  const hasValidWebPort =
    parsedWebPort !== null && parsedWebPort >= 1 && parsedWebPort <= 65535;

  const uiToken =
    typeof safeEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN === 'string' &&
    safeEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN.trim()
      ? safeEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN.trim()
      : null;

  const appDataDir =
    typeof safeEnv.ANTIGRAVITY_APP_DATA_DIR === 'string' &&
    safeEnv.ANTIGRAVITY_APP_DATA_DIR.trim()
      ? safeEnv.ANTIGRAVITY_APP_DATA_DIR.trim()
      : null;

  const conversationId =
    typeof safeEnv.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    safeEnv.ANTIGRAVITY_CONVERSATION_ID.trim()
      ? safeEnv.ANTIGRAVITY_CONVERSATION_ID.trim()
      : null;

  const isHostSidecar = hasValidWebPort;

  return {
    mode: isHostSidecar ? 'sidecar' : 'standalone',
    isHostSidecar,
    webPort: hasValidWebPort ? parsedWebPort : null,
    uiToken,
    hasUiToken: Boolean(uiToken),
    appDataDir,
    conversationId,
  };
}

// ---------------------------------------------------------------------------
// Internal Security, Privacy & Formatting Utilities
// ---------------------------------------------------------------------------

function normalizeSlashes(p) {
  return String(p).replace(/\\/g, '/');
}

function collectHomePrefixes(options, env) {
  const candidates = [
    options?.homeDir,
    env?.HOME,
    env?.USERPROFILE,
    os.homedir(),
  ];
  const seen = new Set();
  const prefixes = [];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = normalizeSlashes(path.resolve(raw.trim())).replace(/\/+$/, '');
    if (!resolved || resolved === '/' || seen.has(resolved)) continue;
    seen.add(resolved);
    prefixes.push(resolved);
  }
  // Match longest prefix first
  prefixes.sort((a, b) => b.length - a.length);
  return prefixes;
}

/**
 * Replaces any home directory prefix (plain path or `file://` URI) with `~`
 * so API payloads never leak raw absolute user home directory paths.
 *
 * @param {string | null | undefined} rawValue
 * @param {string[]} homePrefixes
 * @returns {string | null}
 */
function sanitizePathForApi(rawValue, homePrefixes) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  let isFileUri = false;
  let working = trimmed;
  if (working.toLowerCase().startsWith('file://')) {
    isFileUri = true;
    try {
      working = decodeURIComponent(working.slice('file://'.length));
    } catch {
      working = working.slice('file://'.length);
    }
  }

  const normalized = normalizeSlashes(working);
  for (const prefix of homePrefixes) {
    if (normalized === prefix) {
      return '~';
    }
    if (normalized.startsWith(`${prefix}/`)) {
      const suffix = normalized.slice(prefix.length + 1);
      return `~/${suffix}`;
    }
  }

  return isFileUri ? normalized : trimmed;
}

/**
 * Extracts only the privacy-safe workspace folder basename (never full home paths).
 *
 * @param {string | null | undefined} rawWorkspace
 * @returns {string | null}
 */
function extractWorkspaceName(rawWorkspace) {
  if (typeof rawWorkspace !== 'string') return null;
  let cleaned = rawWorkspace.trim();
  if (!cleaned || cleaned === 'unknown') return null;

  if (cleaned.toLowerCase().startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(cleaned.slice('file://'.length));
    } catch {
      cleaned = cleaned.slice('file://'.length);
    }
  }
  cleaned = normalizeSlashes(cleaned).replace(/\/+$/, '');
  if (!cleaned || cleaned === '~' || cleaned === '/') return null;

  const base = path.posix.basename(cleaned);
  return base && base !== '.' && base !== '..' ? base : null;
}

function sanitizeSnapshotForApi(snapshot, homePrefixes) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const sanitized = { ...snapshot };

  if (typeof sanitized.workspaceDir === 'string') {
    sanitized.workspaceDir = sanitizePathForApi(sanitized.workspaceDir, homePrefixes);
  }

  if (Array.isArray(sanitized.workspaces)) {
    sanitized.workspaces = sanitized.workspaces.map((ws) => {
      if (!ws || typeof ws !== 'object') return ws;
      return {
        ...ws,
        workspaceFolderUri: sanitizePathForApi(ws.workspaceFolderUri, homePrefixes),
        gitRootUri: sanitizePathForApi(ws.gitRootUri, homePrefixes),
        normalizedPath: sanitizePathForApi(ws.normalizedPath, homePrefixes),
      };
    });
  }

  if (sanitized.startupTax && typeof sanitized.startupTax === 'object') {
    sanitized.startupTax = sanitizeAuditForApi(sanitized.startupTax, homePrefixes);
  }

  if (sanitized.context && typeof sanitized.context === 'object') {
    const ctx = { ...sanitized.context };
    if (ctx.startupTax && typeof ctx.startupTax === 'object') {
      ctx.startupTax = sanitizeAuditForApi(ctx.startupTax, homePrefixes);
    }
    if (Array.isArray(ctx.topHogs)) {
      ctx.topHogs = ctx.topHogs.map((hog) => {
        if (!hog || typeof hog !== 'object') return hog;
        return {
          ...hog,
          ...(typeof hog.label === 'string'
            ? { label: sanitizePathForApi(hog.label, homePrefixes) ?? hog.label }
            : {}),
          ...(typeof hog.filePath === 'string'
            ? { filePath: sanitizePathForApi(hog.filePath, homePrefixes) }
            : {}),
        };
      });
    }
    if (Array.isArray(ctx.duplicateReads)) {
      ctx.duplicateReads = ctx.duplicateReads.map((dup) => {
        if (!dup || typeof dup !== 'object') return dup;
        return {
          ...dup,
          ...(typeof dup.filePath === 'string'
            ? { filePath: sanitizePathForApi(dup.filePath, homePrefixes) ?? dup.filePath }
            : {}),
        };
      });
    }
    sanitized.context = ctx;
  }

  return sanitized;
}

function sanitizeAuditForApi(audit, homePrefixes) {
  if (!audit || typeof audit !== 'object') return audit;
  const sanitizedWs = sanitizePathForApi(audit.workspaceDir, homePrefixes);
  return {
    ...audit,
    workspaceDir: sanitizedWs,
    workspaceLabel: extractWorkspaceName(audit.workspaceDir),
    items: Array.isArray(audit.items)
      ? audit.items.map((item) => {
          if (!item || typeof item !== 'object') return item;
          return {
            ...item,
            relativePath:
              typeof item.relativePath === 'string'
                ? sanitizePathForApi(item.relativePath, homePrefixes)
                : item.relativePath,
          };
        })
      : [],
  };
}

function sanitizeUsageForApi(ledger, homePrefixes) {
  if (!ledger || typeof ledger !== 'object') return ledger;
  return {
    ...ledger,
    byWorkspace: Array.isArray(ledger.byWorkspace)
      ? ledger.byWorkspace.map((row) => ({
          ...row,
          workspace:
            typeof row.workspace === 'string'
              ? sanitizePathForApi(row.workspace, homePrefixes) ?? row.workspace
              : row.workspace,
        }))
      : [],
    bySession: Array.isArray(ledger.bySession)
      ? ledger.bySession.map((row) => ({
          ...row,
          workspace:
            typeof row.workspace === 'string'
              ? sanitizePathForApi(row.workspace, homePrefixes) ?? row.workspace
              : row.workspace,
        }))
      : [],
  };
}

function createEmptyAudit() {
  return {
    workspaceDir: null,
    workspaceLabel: null,
    totalBaselineTokens: 0,
    totalOnDemandTokens: 0,
    totalFilesScanned: 0,
    categories: {
      rules: 0,
      skillsIndex: 0,
      skillsFullBody: 0,
      mcpSchemas: 0,
      workspaceInstructions: 0,
    },
    items: [],
    warnings: [],
    estimationRule: 'ceil(utf8Bytes / 4)',
  };
}

function safeTokenEquals(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractRequestToken(req, searchParams) {
  const headerToken = req.headers?.['x-antigravity-ui-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const queryToken = searchParams.get('token');
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return null;
}

function parseBoolParam(raw, defaultValue = false) {
  if (raw === null || raw === undefined || raw === '') return defaultValue;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return defaultValue;
}

function isSafeConversationId(id) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    return false;
  }
  return true;
}

function shortId(id) {
  if (typeof id !== 'string' || !id) return '—';
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function buildExportCsv({ scope, session, usage, by }) {
  if (scope === 'session') {
    const dims = session?.context?.dimensions ?? [];
    return (
      toCsvExport(dims, [
        { key: 'key', label: 'dimension' },
        { key: 'label', label: 'label' },
        { key: 'tokens', label: 'tokens' },
        { key: 'pctOfUsed', label: 'pct_of_used' },
        { key: 'pctOfBudget', label: 'pct_of_budget' },
      ]) + '\n'
    );
  }

  const dim = by || 'session';
  if (dim === 'model') {
    const rows = usage?.byModel ?? [];
    return (
      toCsvExport(rows, [
        { key: 'modelId', label: 'model_id' },
        { key: 'displayName', label: 'display_name' },
        { key: 'turns', label: 'turns' },
        { key: 'freshInputTokens', label: 'fresh_input_tokens' },
        { key: 'cacheReadTokens', label: 'cache_read_tokens' },
        { key: 'outputTokens', label: 'output_tokens' },
        { key: 'totalTokens', label: 'total_tokens' },
        { key: 'cacheHitPct', label: 'cache_hit_pct' },
        { key: 'totalCost', label: 'total_cost' },
        { key: 'currency', label: 'currency' },
      ]) + '\n'
    );
  }

  if (dim === 'workspace') {
    const rows = usage?.byWorkspace ?? [];
    return (
      toCsvExport(rows, [
        { key: 'workspace', label: 'workspace' },
        { key: 'sessions', label: 'sessions' },
        { key: 'turns', label: 'turns' },
        { key: 'totalTokens', label: 'total_tokens' },
        { key: 'cacheHitPct', label: 'cache_hit_pct' },
        { key: 'totalCost', label: 'total_cost' },
        { key: 'currency', label: 'currency' },
      ]) + '\n'
    );
  }

  if (dim === 'day') {
    const rows = usage?.byDay ?? [];
    return (
      toCsvExport(rows, [
        { key: 'date', label: 'date' },
        { key: 'sessions', label: 'sessions' },
        { key: 'turns', label: 'turns' },
        { key: 'totalTokens', label: 'total_tokens' },
        { key: 'cacheHitPct', label: 'cache_hit_pct' },
        { key: 'totalCost', label: 'total_cost' },
        { key: 'currency', label: 'currency' },
      ]) + '\n'
    );
  }

  if (dim === 'source') {
    const rows = usage?.bySource ?? [];
    return (
      toCsvExport(rows, [
        { key: 'sourceKind', label: 'source_kind' },
        { key: 'sessions', label: 'sessions' },
        { key: 'turns', label: 'turns' },
        { key: 'totalTokens', label: 'total_tokens' },
        { key: 'cacheHitPct', label: 'cache_hit_pct' },
        { key: 'totalCost', label: 'total_cost' },
        { key: 'currency', label: 'currency' },
      ]) + '\n'
    );
  }

  const rows = usage?.bySession ?? [];
  return (
    toCsvExport(rows, [
      { key: 'conversationId', label: 'conversation_id' },
      { key: 'sourceKind', label: 'source_kind' },
      { key: 'workspace', label: 'workspace' },
      { key: 'isSubagent', label: 'is_subagent' },
      { key: 'turns', label: 'turns' },
      { key: 'freshInputTokens', label: 'fresh_input_tokens' },
      { key: 'cacheReadTokens', label: 'cache_read_tokens' },
      { key: 'outputTokens', label: 'output_tokens' },
      { key: 'totalTokens', label: 'total_tokens' },
      { key: 'cacheHitPct', label: 'cache_hit_pct' },
      { key: 'totalCost', label: 'total_cost' },
      { key: 'currency', label: 'currency' },
    ]) + '\n'
  );
}

function buildExportMarkdown({ session, usage, lang, currency }) {
  const isZh = lang === 'zh';
  const sections = [];

  if (usage) {
    sections.push(toMarkdownReport(usage, { lang, currency }).trimEnd());
  }

  if (session) {
    if (!usage) {
      const sessionPseudoLedger = {
        generatedAtMs: session.generatedAtMs,
        range: 'session',
        totals: {
          sessions: session.found ? 1 : 0,
          ...(session.tokens ?? {}),
        },
        speed: session.speed,
      };
      sections.push(
        toMarkdownReport(sessionPseudoLedger, {
          lang,
          currency,
          title: isZh
            ? `Antigravity 单会话上下文报告 (${shortId(session.conversationId)})`
            : `Antigravity Session Context Report (${shortId(session.conversationId)})`,
        }).trimEnd(),
      );
    }

    if (session.found && session.context) {
      const ctx = session.context;
      const ctxLines = [
        '',
        `## ${isZh ? '单会话上下文窗口拆解' : 'Session Context Window Breakdown'}`,
        '',
        `- **${isZh ? '会话 ID' : 'Conversation ID'}**: \`${session.conversationId}\``,
        `- **${isZh ? '模型' : 'Model'}**: ${ctx.modelInfo?.displayName || ctx.modelInfo?.id || 'Unknown'}`,
        `- **${isZh ? '已用 / 有效预算' : 'Used / Effective Budget'}**: ${formatTokens(ctx.usedTokens, { lang })} / ${formatTokens(ctx.effectiveBudgetTokens, { lang })} (${formatPercent(ctx.usedPct)})`,
        `- **${isZh ? '物理窗口' : 'Physical Window'}**: ${formatTokens(ctx.physicalWindowTokens, { lang })} (${formatPercent(ctx.physicalUsedPct)})`,
        `- **${isZh ? '数据来源' : 'Provenance'}**: \`${ctx.dataSource}\` / \`${ctx.budgetSource}\``,
        '',
        `| ${isZh ? '维度' : 'Dimension'} | Tokens | ${isZh ? '占已用%' : '% Used'} | ${isZh ? '占预算%' : '% Budget'} |`,
        '| --- | ---: | ---: | ---: |',
        ...(ctx.dimensions ?? []).map((d) => {
          const dimLabel = isZh ? (DIMENSION_LABELS_ZH[d.key] ?? d.label) : d.label;
          return `| ${dimLabel} | ${d.tokens} | ${formatPercent(d.pctOfUsed)} | ${formatPercent(d.pctOfBudget)} |`;
        }),
      ];
      sections.push(ctxLines.join('\n'));
    }
  }

  return sections.join('\n\n').trimEnd() + '\n';
}

/**
 * Inspects a raw request URL path (prior to WHATWG URL normalization) to catch
 * literal and percent-encoded path traversal attempts (`..`, `%2e%2e`, null bytes, backslashes).
 *
 * @param {string} rawUrl
 * @returns {{ ok: boolean, status?: number, error?: string, pathname?: string }}
 */
function inspectRawRequestPath(rawUrl) {
  const safeUrl = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/';
  const queryIdx = safeUrl.indexOf('?');
  const hashIdx = safeUrl.indexOf('#');
  let endIdx = safeUrl.length;
  if (queryIdx !== -1 && queryIdx < endIdx) endIdx = queryIdx;
  if (hashIdx !== -1 && hashIdx < endIdx) endIdx = hashIdx;
  const rawPath = safeUrl.slice(0, endIdx) || '/';

  if (
    rawPath.includes('\0') ||
    /%00/i.test(rawPath) ||
    rawPath.includes('\\') ||
    /%5c/i.test(rawPath)
  ) {
    return { ok: false, status: 403, error: 'Forbidden path sequence' };
  }

  // Check raw segments before decoding
  const rawSegments = rawPath.split('/');
  for (const seg of rawSegments) {
    if (seg === '..' || seg === '.') {
      if (seg === '..') {
        return { ok: false, status: 403, error: 'Path traversal blocked' };
      }
    }
  }

  // Decode once and check again (catches `%2e%2e`, `%2e.`, `.%2e`, `%2f..`)
  let decodedOnce;
  try {
    decodedOnce = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, status: 400, error: 'Malformed URL encoding' };
  }

  if (decodedOnce.includes('\0') || decodedOnce.includes('\\')) {
    return { ok: false, status: 403, error: 'Forbidden path sequence' };
  }
  for (const seg of decodedOnce.split('/')) {
    if (seg === '..') {
      return { ok: false, status: 403, error: 'Path traversal blocked' };
    }
  }

  // Also guard against double-encoded `%252e%252e`
  try {
    const decodedTwice = decodeURIComponent(decodedOnce);
    if (decodedTwice.includes('\0') || decodedTwice.includes('\\')) {
      return { ok: false, status: 403, error: 'Forbidden path sequence' };
    }
    for (const seg of decodedTwice.split('/')) {
      if (seg === '..') {
        return { ok: false, status: 403, error: 'Path traversal blocked' };
      }
    }
  } catch {
    // Ignore non-double-encoded literal `%` sequences if single decode succeeded
  }

  return { ok: true, pathname: decodedOnce };
}

/**
 * Safely resolves a static file strictly inside `rootDir` (blocks `..` and symlink escapes).
 *
 * @param {string} rootDir
 * @param {string} relativeFilePath
 * @returns {{ ok: boolean, status?: number, filePath?: string, contentType?: string }}
 */
function resolveSafeStaticFile(rootDir, relativeFilePath) {
  const resolvedRoot = path.resolve(rootDir);
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return { ok: false, status: 404 };
  }

  const cleanRel = relativeFilePath.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.includes('\\')) {
    return { ok: false, status: 403 };
  }

  const candidate = path.resolve(resolvedRoot, cleanRel);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, status: 403 };
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    return { ok: false, status: 404 };
  }

  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { ok: false, status: 404 };
  }

  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
    return { ok: false, status: 403 };
  }

  let stat;
  try {
    stat = lstat.isSymbolicLink() ? fs.statSync(realCandidate) : lstat;
  } catch {
    return { ok: false, status: 404 };
  }

  if (!stat.isFile()) {
    return { ok: false, status: 404 };
  }

  const ext = path.extname(realCandidate).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) {
    return { ok: false, status: 403 };
  }

  return { ok: true, filePath: realCandidate, contentType };
}

function buildDiscoveryOptions(options) {
  const opts = {};
  if (typeof options.homeDir === 'string' && options.homeDir.trim()) {
    opts.homeDir = options.homeDir.trim();
  }
  if (Array.isArray(options.dataDirs) && options.dataDirs.length > 0) {
    opts.dataDirs = options.dataDirs;
  }
  if (options.env !== undefined) {
    opts.env = options.env;
  } else if (options.includeEnv !== undefined) {
    opts.includeEnv = options.includeEnv;
  } else if (opts.homeDir || opts.dataDirs) {
    // Isolate test/custom data roots from host ANTIGRAVITY_APP_DATA_DIR
    opts.includeEnv = false;
  }
  return opts;
}

function sendJson(res, statusCode, payload, { isHead = false, extraHeaders = {} } = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

function sendText(res, statusCode, text, contentType, { isHead = false, extraHeaders = {} } = {}) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': body.length,
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

function sendBuffer(res, statusCode, buf, contentType, { isHead = false, extraHeaders = {} } = {}) {
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': buf.length,
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(buf);
}

// ---------------------------------------------------------------------------
// Core Monitor Data Services (shared by HTTP handler and SidecarApp SDK)
// ---------------------------------------------------------------------------

function createMonitorServices(options = {}) {
  const env = options.env ?? process.env;
  const modeInfo = resolveSidecarMode(env);
  const discoveryOpts = buildDiscoveryOptions(options);
  const homePrefixes = collectHomePrefixes(options, env);
  const defaultCurrency =
    typeof options.currency === 'string' && options.currency.trim()
      ? options.currency.trim().toUpperCase()
      : 'USD';
  const defaultConversationId =
    options.conversationId ?? modeInfo.conversationId ?? null;
  const defaultWorkspaceDir =
    typeof options.workspaceDir === 'string' && options.workspaceDir.trim()
      ? options.workspaceDir.trim()
      : null;
  const quotaOptions = options.quotaOptions ?? {};
  const sqliteOptions = options.sqliteOptions;
  const cacheDir = options.cacheDir;
  const getNowMs = () =>
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const startedAtMs = Date.now();
  const bindingState = {
    mode: options.mode ?? (modeInfo.isHostSidecar ? 'sidecar-http' : 'standalone'),
    host: options.host ?? DEFAULT_HOST,
    port: typeof options.port === 'number' ? options.port : (modeInfo.webPort ?? DEFAULT_PORT),
  };

  function setBindingInfo({ mode, host, port }) {
    if (mode !== undefined) bindingState.mode = mode;
    if (host !== undefined) bindingState.host = host;
    if (port !== undefined) bindingState.port = port;
  }

  /**
   * Reads `conversation_summaries.db` across discovered roots to map `conversationId -> workspace`.
   * Strictly read-only; swallows errors per-root so corrupt/missing summaries never break listing.
   *
   * @returns {Map<string, { workspaceName: string | null, rawWorkspace: string | null }>}
   */
  function loadSummaryWorkspaceMap() {
    const map = new Map();
    const roots = discoverDataRoots({ ...discoveryOpts, onlyExisting: true });
    for (const root of roots) {
      if (!root.hasSummariesDb) continue;
      try {
        const summaries = readConversationSummariesDb(root.summariesDbPath, sqliteOptions);
        for (const row of summaries) {
          if (!row?.conversationId || map.has(row.conversationId)) continue;
          const rawWs =
            (Array.isArray(row.normalizedWorkspaces) && row.normalizedWorkspaces[0]) ||
            (Array.isArray(row.workspaceUris) && row.workspaceUris[0]) ||
            null;
          map.set(row.conversationId, {
            workspaceName: extractWorkspaceName(rawWs),
            rawWorkspace: typeof rawWs === 'string' ? rawWs : null,
          });
        }
      } catch {
        // Non-fatal: continue without summary enrichment for this root
      }
    }
    return map;
  }

  function getHealth() {
    return {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      mode: bindingState.mode,
      host: bindingState.host,
      port: bindingState.port,
      uptimeMs: Math.max(0, Date.now() - startedAtMs),
    };
  }

  function getSessions(query = {}) {
    const nowMs = getNowMs();
    const sourceFilter =
      typeof query.source === 'string' && query.source.trim()
        ? query.source.trim().toLowerCase()
        : undefined;
    let limit;
    if (query.limit !== undefined && query.limit !== null && query.limit !== '') {
      const parsed = Number.parseInt(String(query.limit), 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        limit = parsed;
      }
    }

    const discovered = discoverConversations({
      ...discoveryOpts,
      ...(sourceFilter ? { sourceKind: sourceFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const summaryMap = loadSummaryWorkspaceMap();

    const sessions = discovered.map((c) => {
      const meta = summaryMap.get(c.conversationId);
      return {
        conversationId: c.conversationId,
        sourceKind: c.sourceKind,
        mtimeMs: c.mtimeMs,
        sizeBytes: c.sizeBytes,
        hasDb: Boolean(c.dbPath),
        hasTranscript: Boolean(c.transcriptPath || c.transcriptFullPath),
        hasActiveWal: Boolean(c.hasActiveWal),
        workspaceName: meta?.workspaceName ?? null,
      };
    });

    let activeConversationId = null;
    if (
      defaultConversationId &&
      sessions.some((s) => s.conversationId === defaultConversationId)
    ) {
      activeConversationId = defaultConversationId;
    } else if (sessions.length > 0) {
      activeConversationId = sessions[0].conversationId;
    } else if (defaultConversationId) {
      activeConversationId = defaultConversationId;
    }

    return {
      generatedAtMs: nowMs,
      count: sessions.length,
      activeConversationId,
      sessions,
    };
  }

  async function getSnapshot(query = {}) {
    const nowMs = getNowMs();
    const rawSession = typeof query.session === 'string' ? query.session.trim() : '';
    let requestedSession = null;
    if (rawSession && rawSession !== 'latest' && rawSession !== 'auto') {
      if (!isSafeConversationId(rawSession)) {
        const err = new Error('Invalid session parameter');
        err.statusCode = 400;
        throw err;
      }
      requestedSession = rawSession;
    }

    const currency =
      typeof query.currency === 'string' && query.currency.trim()
        ? query.currency.trim().toUpperCase()
        : defaultCurrency;

    const rawWorkspace = typeof query.workspace === 'string' ? query.workspace.trim() : '';
    if (rawWorkspace.includes('\0')) {
      const err = new Error('Invalid workspace parameter');
      err.statusCode = 400;
      throw err;
    }

    const includeQuota = parseBoolParam(query.quota, false);
    const hasExplicitAudit = query.audit !== undefined && query.audit !== null && query.audit !== '';
    const includeStartupTax = hasExplicitAudit
      ? parseBoolParam(query.audit, false)
      : Boolean(rawWorkspace);

    const discovered = discoverConversations(discoveryOpts);
    let conversationId = requestedSession;
    if (!conversationId && defaultConversationId) {
      if (discovered.some((c) => c.conversationId === defaultConversationId)) {
        conversationId = defaultConversationId;
      }
    }

    const rawSnapshot = await loadSessionSnapshot({
      ...discoveryOpts,
      ...(conversationId ? { conversationId } : {}),
      ...(rawWorkspace ? { workspaceDir: rawWorkspace } : {}),
      currency,
      includeSubagents: true,
      includeStartupTax,
      includeQuota,
      contextOptions: {
        ...discoveryOpts,
        ...(options.contextOptions ?? {}),
      },
      quotaOptions,
      sqliteOptions,
      nowMs,
    });

    const workspaceLabel = extractWorkspaceName(rawSnapshot.workspaceDir);
    const sanitized = sanitizeSnapshotForApi(rawSnapshot, homePrefixes);

    return {
      ...sanitized,
      workspaceLabel,
      sessionsCount: discovered.length,
    };
  }

  async function getUsage(query = {}) {
    const nowMs = getNowMs();
    const range =
      typeof query.range === 'string' && query.range.trim()
        ? query.range.trim().toLowerCase()
        : 'all';
    if (!VALID_RANGES.has(range)) {
      const err = new Error(
        `Invalid range "${query.range}". Expected one of: ${[...VALID_RANGES].join(', ')}.`,
      );
      err.statusCode = 400;
      throw err;
    }

    const currency =
      typeof query.currency === 'string' && query.currency.trim()
        ? query.currency.trim().toUpperCase()
        : defaultCurrency;
    const includeQuota = parseBoolParam(query.quota, false);

    const ledger = await buildUsageLedger({
      ...discoveryOpts,
      range,
      since: query.since || undefined,
      until: query.until || undefined,
      source: query.source || undefined,
      model: query.model || undefined,
      workspace: query.workspace || undefined,
      conversationId: query.session || undefined,
      currency,
      cacheDir,
      sqliteOptions,
      nowMs,
    });

    const sanitizedLedger = sanitizeUsageForApi(ledger, homePrefixes);

    if (includeQuota) {
      const quota = await readAccountQuota({ ...quotaOptions, nowMs });
      return { ...sanitizedLedger, quota };
    }

    return sanitizedLedger;
  }

  async function getAudit(query = {}) {
    const rawWorkspace = typeof query.workspace === 'string' ? query.workspace.trim() : '';
    if (rawWorkspace.includes('\0')) {
      const err = new Error('Invalid workspace parameter');
      err.statusCode = 400;
      throw err;
    }

    let targetWorkspace = rawWorkspace || defaultWorkspaceDir || null;

    if (!targetWorkspace) {
      const rawSession = typeof query.session === 'string' ? query.session.trim() : '';
      let sessionId = null;
      if (rawSession && rawSession !== 'latest' && rawSession !== 'auto') {
        if (!isSafeConversationId(rawSession)) {
          const err = new Error('Invalid session parameter');
          err.statusCode = 400;
          throw err;
        }
        sessionId = rawSession;
      }

      const discovered = discoverConversations(discoveryOpts);
      const chosenId =
        sessionId ||
        (defaultConversationId && discovered.some((c) => c.conversationId === defaultConversationId)
          ? defaultConversationId
          : discovered[0]?.conversationId ?? null);

      if (chosenId) {
        const summaryMap = loadSummaryWorkspaceMap();
        targetWorkspace = summaryMap.get(chosenId)?.rawWorkspace ?? null;

        if (!targetWorkspace) {
          try {
            const snap = await loadSessionSnapshot({
              ...discoveryOpts,
              conversationId: chosenId,
              includeSubagents: false,
              includeStartupTax: false,
              includeQuota: false,
              sqliteOptions,
              nowMs: getNowMs(),
            });
            targetWorkspace = snap?.workspaceDir ?? null;
          } catch {
            targetWorkspace = null;
          }
        }
      }
    }

    if (!targetWorkspace) {
      return createEmptyAudit();
    }

    const rawAudit = auditStartupTax(targetWorkspace, discoveryOpts);
    return sanitizeAuditForApi(rawAudit, homePrefixes);
  }

  async function getExport(query = {}) {
    const nowMs = getNowMs();
    const format =
      typeof query.format === 'string' && query.format.trim()
        ? query.format.trim().toLowerCase()
        : 'json';
    if (!VALID_EXPORT_FORMATS.has(format)) {
      const err = new Error(`Invalid format "${query.format}". Expected json, csv, or md.`);
      err.statusCode = 400;
      throw err;
    }

    const scope =
      typeof query.scope === 'string' && query.scope.trim()
        ? query.scope.trim().toLowerCase()
        : 'all';
    if (!VALID_EXPORT_SCOPES.has(scope)) {
      const err = new Error(`Invalid scope "${query.scope}". Expected session, usage, or all.`);
      err.statusCode = 400;
      throw err;
    }

    const range =
      typeof query.range === 'string' && query.range.trim()
        ? query.range.trim().toLowerCase()
        : '7d';
    if (!VALID_RANGES.has(range)) {
      const err = new Error(
        `Invalid range "${query.range}". Expected one of: ${[...VALID_RANGES].join(', ')}.`,
      );
      err.statusCode = 400;
      throw err;
    }

    const lang =
      typeof query.lang === 'string' && query.lang.trim()
        ? query.lang.trim().toLowerCase()
        : 'en';
    if (!VALID_LANGS.has(lang)) {
      const err = new Error(`Invalid lang "${query.lang}". Expected en or zh.`);
      err.statusCode = 400;
      throw err;
    }

    const by =
      typeof query.by === 'string' && query.by.trim()
        ? query.by.trim().toLowerCase()
        : undefined;
    if (by !== undefined && !VALID_EXPORT_BY.has(by)) {
      const err = new Error(
        `Invalid by "${query.by}". Expected one of: ${[...VALID_EXPORT_BY].join(', ')}.`,
      );
      err.statusCode = 400;
      throw err;
    }

    const currency =
      typeof query.currency === 'string' && query.currency.trim()
        ? query.currency.trim().toUpperCase()
        : defaultCurrency;

    let session = null;
    let usage = null;

    if (scope === 'session' || scope === 'all') {
      session = await getSnapshot({
        session: query.session,
        currency,
      });
    }
    if (scope === 'usage' || scope === 'all') {
      usage = await getUsage({
        range,
        currency,
        session: query.session,
      });
    }

    if (format === 'json') {
      const payload =
        scope === 'session'
          ? session
          : scope === 'usage'
            ? usage
            : { generatedAtMs: nowMs, scope: 'all', range, currency, session, usage };
      return {
        body: toJsonExport(payload, { pretty: true }) + '\n',
        contentType: 'application/json; charset=utf-8',
        filename: 'agy-ctx-export.json',
      };
    }

    if (format === 'csv') {
      return {
        body: buildExportCsv({ scope, session, usage, by }),
        contentType: 'text/csv; charset=utf-8',
        filename: 'agy-ctx-export.csv',
      };
    }

    return {
      body: buildExportMarkdown({ session, usage, lang, currency }),
      contentType: 'text/markdown; charset=utf-8',
      filename: 'agy-ctx-export.md',
    };
  }

  /**
   * Computes a lightweight filesystem fingerprint for fast SSE change detection
   * without re-parsing SQLite on every poll tick.
   *
   * @param {string | null} requestedSession
   */
  function computeFastFingerprint(requestedSession) {
    const discovered = discoverConversations(discoveryOpts);
    const targetId =
      requestedSession && requestedSession !== 'latest' && requestedSession !== 'auto'
        ? requestedSession
        : defaultConversationId &&
            discovered.some((c) => c.conversationId === defaultConversationId)
          ? defaultConversationId
          : discovered[0]?.conversationId ?? null;

    if (!targetId) {
      return `none|${discovered.length}`;
    }

    const art = findConversationArtifacts(targetId, discoveryOpts);
    if (!art) {
      return `missing:${targetId}|${discovered.length}`;
    }
    return `${art.conversationId}|${art.mtimeMs}|${art.sizeBytes}|${art.hasActiveWal ? 1 : 0}|${discovered.length}`;
  }

  function computeSnapshotFingerprint(snapshot) {
    if (!snapshot) return 'null';
    return JSON.stringify([
      snapshot.found,
      snapshot.conversationId,
      snapshot.mtimeMs,
      snapshot.sessionsCount,
      snapshot.context?.usedTokens ?? 0,
      snapshot.context?.effectiveBudgetTokens ?? 0,
      snapshot.tokens?.turns ?? 0,
      snapshot.tokens?.totalTokens ?? 0,
      snapshot.cache?.hitRatePct ?? null,
    ]);
  }

  return {
    modeInfo,
    setBindingInfo,
    getHealth,
    getSessions,
    getSnapshot,
    getUsage,
    getAudit,
    getExport,
    computeFastFingerprint,
    computeSnapshotFingerprint,
  };
}

// ---------------------------------------------------------------------------
// HTTP Request Handler Factory
// ---------------------------------------------------------------------------

/**
 * Creates a standalone `node:http` request handler serving static Aux Pane UI assets,
 * read-only REST analytics endpoints, and SSE live snapshots with full security headers.
 *
 * The returned handler function also exposes `.close()` (to terminate active SSE streams
 * and clear polling timers), `.getActiveSseCount()`, and `.setBindingInfo(...)`.
 *
 * @param {object} [options]
 */
export function createMonitorHandler(options = {}) {
  const env = options.env ?? process.env;
  const modeInfo = resolveSidecarMode(env);
  const publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
  const assetsDir = path.resolve(options.assetsDir ?? DEFAULT_ASSETS_DIR);
  const maxSseClients =
    typeof options.maxSseClients === 'number' &&
    Number.isFinite(options.maxSseClients) &&
    options.maxSseClients >= 1
      ? Math.trunc(options.maxSseClients)
      : DEFAULT_MAX_SSE_CLIENTS;
  const minSseIntervalMs =
    typeof options.minSseIntervalMs === 'number' &&
    Number.isFinite(options.minSseIntervalMs) &&
    options.minSseIntervalMs >= 10
      ? Math.trunc(options.minSseIntervalMs)
      : MIN_SSE_INTERVAL_MS;

  const uiToken =
    typeof options.uiToken === 'string' && options.uiToken.trim()
      ? options.uiToken.trim()
      : modeInfo.uiToken;
  const strictApiToken = Boolean(options.strictApiToken);

  const services = createMonitorServices(options);
  /** @type {Set<{ close: () => void }>} */
  const activeSseClients = new Set();

  function closeAllSseClients() {
    for (const client of Array.from(activeSseClients)) {
      client.close();
    }
    activeSseClients.clear();
  }

  function queryObjFromSearchParams(searchParams) {
    const obj = {};
    for (const [k, v] of searchParams.entries()) {
      obj[k] = v;
    }
    return obj;
  }

  function handleSseStream(req, res, searchParams) {
    if (activeSseClients.size >= maxSseClients) {
      sendJson(res, 429, {
        ok: false,
        error: `Maximum concurrent SSE clients (${maxSseClients}) reached`,
      });
      return;
    }

    const rawSession = searchParams.get('session')?.trim() || '';
    if (
      rawSession &&
      rawSession !== 'latest' &&
      rawSession !== 'auto' &&
      !isSafeConversationId(rawSession)
    ) {
      sendJson(res, 400, { ok: false, error: 'Invalid session parameter' });
      return;
    }

    const rawInterval = searchParams.get('intervalMs');
    let intervalMs = DEFAULT_SSE_INTERVAL_MS;
    if (rawInterval !== null && rawInterval !== '') {
      const parsed = Number.parseInt(rawInterval, 10);
      if (Number.isFinite(parsed)) {
        intervalMs = parsed;
      }
    }
    intervalMs = Math.max(minSseIntervalMs, Math.min(MAX_SSE_INTERVAL_MS, intervalMs));

    const query = queryObjFromSearchParams(searchParams);

    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    req.socket?.setNoDelay?.(true);
    res.flushHeaders?.();

    let closed = false;
    let timer = null;
    let inFlight = false;
    let lastFastFp = null;
    let lastSnapshotFp = null;

    const writeEvent = (eventName, payload) => {
      if (closed || res.writableEnded || res.destroyed) return false;
      try {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        return true;
      } catch {
        return false;
      }
    };

    const client = {
      close: () => {
        if (closed) return;
        closed = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        activeSseClients.delete(client);
        try {
          if (!res.writableEnded) {
            res.end();
          }
        } catch {
          // Ignore close write errors
        }
        try {
          req.socket?.destroy();
        } catch {
          // Ignore socket destroy errors
        }
      },
    };

    activeSseClients.add(client);

    const onDisconnect = () => {
      if (closed) return;
      closed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      activeSseClients.delete(client);
    };

    req.on('close', onDisconnect);
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);

    const emitSnapshot = async (forceEmit) => {
      if (closed || inFlight) return;
      inFlight = true;
      try {
        const fastFp = services.computeFastFingerprint(rawSession || null);
        if (!forceEmit && fastFp === lastFastFp) {
          writeEvent('heartbeat', { ts: Date.now() });
          return;
        }

        const snapshot = await services.getSnapshot(query);
        if (closed) return;

        const snapFp = services.computeSnapshotFingerprint(snapshot);
        lastFastFp = fastFp;

        if (forceEmit || snapFp !== lastSnapshotFp) {
          lastSnapshotFp = snapFp;
          writeEvent('snapshot', snapshot);
        } else {
          writeEvent('heartbeat', { ts: Date.now() });
        }
      } catch (err) {
        if (!closed) {
          writeEvent('error', {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            ts: Date.now(),
          });
        }
      } finally {
        inFlight = false;
      }
    };

    // Emit initial snapshot immediately on connect, then poll periodically
    void emitSnapshot(true);

    timer = setInterval(() => {
      void emitSnapshot(false);
    }, intervalMs);
  }

  async function handler(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const isHead = method === 'HEAD';

    // 1. Inspect raw URL before WHATWG normalization to block path traversal
    const rawCheck = inspectRawRequestPath(req.url || '/');
    if (!rawCheck.ok) {
      sendJson(res, rawCheck.status ?? 403, { ok: false, error: rawCheck.error }, { isHead });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' }, { isHead });
      return;
    }

    const pathname = rawCheck.pathname || '/';
    const searchParams = parsedUrl.searchParams;

    // 2. Enforce UI token on state-changing/sensitive routes when ANTIGRAVITY_SIDECAR_UI_TOKEN is set
    if (uiToken) {
      const providedToken = extractRequestToken(req, searchParams);
      const isStateChanging = method !== 'GET' && method !== 'HEAD';
      const isSensitiveRoute =
        pathname === '/api/export' ||
        ((pathname === '/api/audit' || pathname === '/api/snapshot') &&
          Boolean(searchParams.get('workspace'))) ||
        (strictApiToken && pathname.startsWith('/api/'));

      if (isStateChanging || isSensitiveRoute) {
        if (!providedToken || !safeTokenEquals(uiToken, providedToken)) {
          sendJson(
            res,
            401,
            { ok: false, error: 'Unauthorized: missing or invalid Antigravity UI token' },
            { isHead },
          );
          return;
        }
      } else if (pathname.startsWith('/api/') && providedToken !== null) {
        // Fail closed if a client supplies an invalid token on any API route
        if (!safeTokenEquals(uiToken, providedToken)) {
          sendJson(
            res,
            401,
            { ok: false, error: 'Unauthorized: invalid Antigravity UI token' },
            { isHead },
          );
          return;
        }
      }
    }

    // 3. Strictly read-only HTTP methods
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { ok: false, error: `Method ${method} not allowed (read-only server)` },
        { isHead: false, extraHeaders: { Allow: 'GET, HEAD' } },
      );
      return;
    }

    try {
      // 4. Health & REST/SSE API routes
      if (pathname === '/health') {
        sendJson(res, 200, services.getHealth(), { isHead });
        return;
      }

      if (pathname === '/api/sessions') {
        const data = services.getSessions(queryObjFromSearchParams(searchParams));
        sendJson(res, 200, data, { isHead });
        return;
      }

      if (pathname === '/api/snapshot') {
        const data = await services.getSnapshot(queryObjFromSearchParams(searchParams));
        sendJson(res, 200, data, { isHead });
        return;
      }

      if (pathname === '/api/usage') {
        const data = await services.getUsage(queryObjFromSearchParams(searchParams));
        sendJson(res, 200, data, { isHead });
        return;
      }

      if (pathname === '/api/audit') {
        const data = await services.getAudit(queryObjFromSearchParams(searchParams));
        sendJson(res, 200, data, { isHead });
        return;
      }

      if (pathname === '/api/export') {
        const exported = await services.getExport(queryObjFromSearchParams(searchParams));
        sendText(res, 200, exported.body, exported.contentType, {
          isHead,
          extraHeaders: {
            'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${exported.filename}"`,
          },
        });
        return;
      }

      if (pathname === '/api/events') {
        if (isHead) {
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, no-transform',
          });
          res.end();
          return;
        }
        handleSseStream(req, res, searchParams);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: `Unknown API endpoint: ${pathname}` }, { isHead });
        return;
      }

      // 5. Static asset routes
      if (pathname === '/logo.svg') {
        const resolved = resolveSafeStaticFile(assetsDir, 'logo.svg');
        if (!resolved.ok) {
          sendJson(res, resolved.status ?? 404, { ok: false, error: 'Logo not found' }, { isHead });
          return;
        }
        const buf = fs.readFileSync(resolved.filePath);
        sendBuffer(res, 200, buf, 'image/svg+xml', {
          isHead,
          extraHeaders: { 'Cache-Control': 'no-cache' },
        });
        return;
      }

      const relStaticPath = pathname === '/' ? 'index.html' : pathname.slice(1);
      const resolvedStatic = resolveSafeStaticFile(publicDir, relStaticPath);
      if (!resolvedStatic.ok) {
        const status = resolvedStatic.status ?? 404;
        sendJson(
          res,
          status,
          { ok: false, error: status === 403 ? 'Forbidden' : 'Not found' },
          { isHead },
        );
        return;
      }

      const fileBytes = fs.readFileSync(resolvedStatic.filePath);
      sendBuffer(res, 200, fileBytes, resolvedStatic.contentType, {
        isHead,
        extraHeaders: { 'Cache-Control': 'no-cache' },
      });
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, statusCode, { ok: false, error: message }, { isHead });
    }
  }

  handler.close = closeAllSseClients;
  handler.getActiveSseCount = () => activeSseClients.size;
  handler.setBindingInfo = services.setBindingInfo;
  handler.services = services;

  return handler;
}

// ---------------------------------------------------------------------------
// Dual-Mode Server Launcher (`sidecar_sdk` + Loopback `node:http`)
// ---------------------------------------------------------------------------

async function tryLoadSidecarSdk(customLoader) {
  if (typeof customLoader === 'function') {
    return await customLoader();
  }
  try {
    return await import('sidecar_sdk');
  } catch {
    return null;
  }
}

function readStaticHtmlForSdk(publicDir) {
  const resolved = resolveSafeStaticFile(publicDir, 'index.html');
  if (resolved.ok) {
    return fs.readFileSync(resolved.filePath, 'utf8');
  }
  return '<!doctype html><html><head><meta charset="utf-8"><title>AGY Context Monitor</title></head><body><main id="app">AGY Context Monitor</main></body></html>';
}

function formatHostUrl(host, port) {
  const normalized = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${normalized}:${port}`;
}

function tryOpenBrowser(url) {
  try {
    const platform = process.platform;
    let cmd;
    let args;
    if (platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Ignore missing browser opener in headless environments
    });
    child.unref();
  } catch {
    // Non-fatal in headless environments
  }
}

/**
 * Starts the `agy-ctx` Aux Pane sidecar / standalone loopback HTTP+SSE monitor server.
 *
 * Strictly enforces loopback-only host binding (`127.0.0.1`, `localhost`, `::1`).
 * Throws an explicit Error if a non-loopback host is requested.
 *
 * @param {object} [options]
 * @param {object} [io]
 * @returns {Promise<{
 *   server: import('node:http').Server | object,
 *   host: string,
 *   port: number,
 *   url: string,
 *   mode: 'sidecar-sdk' | 'sidecar-http' | 'standalone',
 *   close: () => Promise<void>,
 * }>}
 */
export async function startMonitorServer(options = {}, io = {}) {
  const runtimeEnv = options.env ?? io.env ?? process.env;
  const explicitEnv = options.env;
  const modeInfo = resolveSidecarMode(runtimeEnv);

  const requestedHost =
    typeof options.host === 'string' && options.host.trim()
      ? options.host.trim()
      : DEFAULT_HOST;

  if (!isLoopbackHost(requestedHost)) {
    throw new Error(
      `Security error: refusing to bind to non-loopback host "${requestedHost}". Only 127.0.0.1, localhost, and ::1 are permitted.`,
    );
  }

  // 1. Host Sidecar SDK mode (when running under Antigravity host with `sidecar_sdk` available)
  if (options.preferSidecarSdk !== false && modeInfo.isHostSidecar) {
    const sdk = await tryLoadSidecarSdk(options.sidecarSdkLoader);
    if (sdk && typeof sdk.SidecarApp === 'function') {
      const app = new sdk.SidecarApp();
      const publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
      const services = createMonitorServices({
        ...options,
        ...(explicitEnv !== undefined ? { env: explicitEnv } : {}),
        mode: 'sidecar-sdk',
        host: DEFAULT_HOST,
        port: modeInfo.webPort,
        conversationId:
          options.conversationId ?? app.config?.conversationId ?? modeInfo.conversationId,
      });

      const extractQuery = (data) => {
        if (!data || typeof data !== 'object') return {};
        if (data.query && typeof data.query === 'object') return data.query;
        return data;
      };

      app.page('/', () => readStaticHtmlForSdk(publicDir));
      app.api('/health', () => services.getHealth(), 'GET');
      app.api('/api/sessions', (data) => services.getSessions(extractQuery(data)), 'GET');
      app.api('/api/snapshot', (data) => services.getSnapshot(extractQuery(data)), 'GET');
      app.api('/api/usage', (data) => services.getUsage(extractQuery(data)), 'GET');
      app.api('/api/audit', (data) => services.getAudit(extractQuery(data)), 'GET');
      app.api(
        '/api/export',
        async (data) => {
          const exported = await services.getExport(extractQuery(data));
          if (typeof sdk.Response === 'function') {
            return new sdk.Response(exported.body, {
              status: 200,
              headers: {
                ...BASE_SECURITY_HEADERS,
                'Content-Type': exported.contentType,
                'Cache-Control': 'no-store',
                'Content-Disposition': `attachment; filename="${exported.filename}"`,
              },
            });
          }
          return exported;
        },
        'GET',
      );

      if (typeof app.run === 'function') {
        await app.run();
      }

      const sdkPort = modeInfo.webPort ?? DEFAULT_PORT;
      const sdkUrl = formatHostUrl(DEFAULT_HOST, sdkPort);
      let closed = false;

      return {
        server: app,
        host: DEFAULT_HOST,
        port: sdkPort,
        url: sdkUrl,
        mode: 'sidecar-sdk',
        close: async () => {
          if (closed) return;
          closed = true;
          if (typeof app.close === 'function') {
            await app.close();
          } else if (typeof app.stop === 'function') {
            await app.stop();
          }
        },
      };
    }
  }

  // 2. Standalone or Host Sidecar HTTP fallback (`node:http`, strictly loopback)
  const effectiveMode = modeInfo.isHostSidecar ? 'sidecar-http' : 'standalone';
  const targetHost = modeInfo.isHostSidecar && !options.host ? DEFAULT_HOST : requestedHost;
  const rawPort =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : modeInfo.isHostSidecar
        ? modeInfo.webPort
        : DEFAULT_PORT;

  if (!Number.isSafeInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`Invalid port "${options.port}". Expected an integer between 0 and 65535.`);
  }

  const handler = createMonitorHandler({
    ...options,
    ...(explicitEnv !== undefined ? { env: explicitEnv } : {}),
    mode: effectiveMode,
    host: targetHost,
    port: rawPort,
  });

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });

  /** @type {Set<import('node:net').Socket>} */
  const openSockets = new Set();
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => {
      openSockets.delete(socket);
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(rawPort, targetHost);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : rawPort;
  const actualHost = typeof addr === 'object' && addr && addr.address ? targetHost : targetHost;
  const url = formatHostUrl(actualHost, actualPort);

  handler.setBindingInfo({
    mode: effectiveMode,
    host: actualHost,
    port: actualPort,
  });

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolveClose) => {
      handler.close();
      for (const socket of openSockets) {
        try {
          socket.destroy();
        } catch {
          // Ignore socket destroy errors
        }
      }
      openSockets.clear();
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      if (!server.listening) {
        resolveClose();
        return;
      }
      server.close(() => {
        resolveClose();
      });
    });
    return closePromise;
  };

  if (io?.stdout && typeof io.stdout.write === 'function') {
    const isZh = options.lang === 'zh';
    const banner = isZh
      ? `AGY Context Monitor 已启动 (${effectiveMode}): ${url}\n`
      : `AGY Context Monitor listening (${effectiveMode}): ${url}\n`;
    io.stdout.write(banner);
  }

  if (options.open === true) {
    tryOpenBrowser(url);
  }

  return {
    server,
    host: actualHost,
    port: actualPort,
    url,
    mode: effectiveMode,
    close,
  };
}

/** Alias exported for seamless compatibility with `src/cli/commands.mjs`. */
export const startServer = startMonitorServer;

// ---------------------------------------------------------------------------
// Direct Invocation Bootstrap (CLI / Antigravity Sidecar Runner)
// ---------------------------------------------------------------------------

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath === selfPath;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

function parseDirectArgv(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--port=')) {
      opts.port = Number.parseInt(arg.slice('--port='.length), 10);
    } else if (arg === '--home' && argv[i + 1]) {
      opts.homeDir = argv[++i];
    } else if (arg.startsWith('--home=')) {
      opts.homeDir = arg.slice('--home='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDirs = [...(opts.dataDirs ?? []), argv[++i]];
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDirs = [...(opts.dataDirs ?? []), arg.slice('--data-dir='.length)];
    } else if (arg === '--currency' && argv[i + 1]) {
      opts.currency = argv[++i];
    } else if (arg.startsWith('--currency=')) {
      opts.currency = arg.slice('--currency='.length);
    }
  }
  return opts;
}

if (isDirectExecution()) {
  const cliOpts = parseDirectArgv(process.argv.slice(2));
  startMonitorServer(cliOpts)
    .then((handle) => {
      process.stderr.write(`[${SERVICE_NAME}] listening on ${handle.url} (mode=${handle.mode})\n`);
      const shutdown = () => {
        void handle.close().finally(() => {
          process.exitCode = 0;
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[${SERVICE_NAME}] fatal: ${msg}\n`);
      process.exitCode = 1;
    });
}
