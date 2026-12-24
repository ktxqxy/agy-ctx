/**
 * @fileoverview Main CLI command router, argument parser, bilingual (EN/ZH) terminal
 * views, and exporters for `agy-ctx`.
 *
 * Uses ONLY Node.js built-ins (`node:util`, `node:fs`, `node:path`, `node:url`)
 * and zero-dependency internal core modules. Never calls `process.exit()` directly
 * so both CLI binary execution and in-process tests run cleanly.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CACHE_MISS_CAUSES,
  DIMENSION_LABELS,
  auditStartupTax,
  buildUsageLedger,
  createHandoffConversation,
  formatCurrency,
  formatDuration,
  formatPercent,
  formatTokens,
  loadHandoffConfig,
  loadSessionSnapshot,
  readAccountQuota,
  toCsvExport,
  toJsonExport,
  toMarkdownReport,
} from '../core/index.mjs';
import { formatDoctorReport, runDoctor } from './doctor.mjs';
import {
  renderHeatmap,
  renderProgressBar,
  renderSectionHeader,
  renderStackedBar,
  renderTable,
  styleText,
} from './render-table.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..', '..');

function loadCliVersion() {
  try {
    const raw = fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return '1.0.0';
}

export const CLI_VERSION = loadCliVersion();

export const SUBCOMMANDS = Object.freeze([
  'context',
  'usage',
  'cache',
  'audit',
  'statusline',
  'tui',
  'serve',
  'export',
  'handoff',
  'doctor',
  'install',
  'uninstall',
]);

const SUBCOMMAND_SET = new Set(SUBCOMMANDS);
const VALID_LANGS = new Set(['en', 'zh']);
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
const VALID_USAGE_BY = new Set(['model', 'workspace', 'session', 'source', 'day']);
const VALID_EXPORT_FORMATS = new Set(['json', 'csv', 'md']);
const VALID_EXPORT_SCOPES = new Set(['session', 'usage', 'all']);
const VALID_AUDIT_TARGETS = new Set(['skills', 'startup']);
const VALID_STATUSLINE_LINES = new Set(['auto', '1', '2']);
const VALID_STATUSLINE_STYLES = new Set(['pills', 'lines', 'classic']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const GLOBAL_OPTIONS = Object.freeze({
  json: { type: 'boolean', default: false },
  lang: { type: 'string' },
  currency: { type: 'string' },
  ascii: { type: 'boolean', default: false },
  'no-color': { type: 'boolean', default: false },
  home: { type: 'string' },
  'data-dir': { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
});

const GLOBAL_VALUE_FLAGS = new Set(['--lang', '--currency', '--home', '--data-dir']);

const COMMAND_OPTIONS = Object.freeze({
  context: {
    session: { type: 'string' },
    workspace: { type: 'string' },
    hogs: { type: 'boolean', default: false },
    'compact-econ': { type: 'boolean', default: false },
    subagents: { type: 'boolean', default: false },
  },
  usage: {
    range: { type: 'string' },
    since: { type: 'string' },
    until: { type: 'string' },
    by: { type: 'string' },
    model: { type: 'string' },
    workspace: { type: 'string' },
    source: { type: 'string' },
    heatmap: { type: 'boolean', default: false },
    quota: { type: 'boolean', default: false },
    'cache-dir': { type: 'string' },
  },
  cache: {
    session: { type: 'string' },
    'ttl-override': { type: 'string' },
    events: { type: 'boolean', default: false },
    survival: { type: 'boolean', default: false },
  },
  audit: {
    workspace: { type: 'string' },
  },
  statusline: {
    lines: { type: 'string' },
    style: { type: 'string' },
    width: { type: 'string' },
    live: { type: 'boolean', default: false },
    session: { type: 'string' },
  },
  tui: {
    session: { type: 'string' },
    range: { type: 'string' },
    once: { type: 'boolean', default: false },
    width: { type: 'string' },
    height: { type: 'string' },
  },
  serve: {
    port: { type: 'string' },
    host: { type: 'string' },
    open: { type: 'boolean', default: false },
  },
  export: {
    format: { type: 'string' },
    scope: { type: 'string' },
    range: { type: 'string' },
    session: { type: 'string' },
    out: { type: 'string' },
    by: { type: 'string' },
  },
  handoff: {
    title: { type: 'string' },
    prompt: { type: 'string' },
    'prompt-file': { type: 'string' },
    stdin: { type: 'boolean', default: false },
    model: { type: 'string' },
    tag: { type: 'string', multiple: true },
    'project-id': { type: 'string' },
    'environment-id': { type: 'string' },
    session: { type: 'string' },
    'artifact-dir': { type: 'string' },
    workspace: { type: 'string' },
    'workspace-file': { type: 'boolean', default: false },
    'workspace-filename': { type: 'string' },
    'no-scratch': { type: 'boolean', default: false },
    'anchor-only': { type: 'boolean', default: false },
    'archive-source': { type: 'boolean', default: false },
    'keep-source': { type: 'boolean', default: false },
    'inherit-auto': { type: 'string' },
    'chain-hops-left': { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
  doctor: {
    'check-quota': { type: 'boolean', default: false },
  },
  install: {
    statusline: { type: 'boolean', default: false },
    plugin: { type: 'boolean', default: false },
    'with-mcp': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    scope: { type: 'string' },
    all: { type: 'boolean', default: false },
  },
  uninstall: {
    statusline: { type: 'boolean', default: false },
    plugin: { type: 'boolean', default: false },
    'with-mcp': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    scope: { type: 'string' },
    all: { type: 'boolean', default: false },
  },
});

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

const DIMENSION_TONES = Object.freeze({
  systemPrompt: 'blue',
  skills: 'cyan',
  rules: 'magenta',
  mcpTools: 'amber',
  files: 'green',
  terminal: 'red',
  web: 'accent',
  thinking: 'warn',
  assistant: 'ok',
  userMessages: 'muted',
});

const CAUSE_LABELS = Object.freeze({
  en: {
    [CACHE_MISS_CAUSES.TTL_EXPIRED]: 'TTL Expired',
    [CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED]: 'Likely TTL Expired',
    [CACHE_MISS_CAUSES.CACHE_EVICTED]: 'Cache Evicted (Provider)',
    [CACHE_MISS_CAUSES.SKILL]: 'Skill Loaded',
    [CACHE_MISS_CAUSES.TOOLS]: 'Tool Schema Changed',
    [CACHE_MISS_CAUSES.PLAN_MODE]: 'Plan Mode Switch',
    [CACHE_MISS_CAUSES.SYSTEM_MESSAGE]: 'System Message Injected',
    [CACHE_MISS_CAUSES.REWIND]: 'Conversation Rewind',
    [CACHE_MISS_CAUSES.ERROR]: 'Turn Error / Retry',
    [CACHE_MISS_CAUSES.COMPACTION]: 'Compaction Reset',
    [CACHE_MISS_CAUSES.MODEL_SWITCH]: 'Model Switched',
  },
  zh: {
    [CACHE_MISS_CAUSES.TTL_EXPIRED]: '缓存 TTL 过期',
    [CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED]: '疑似 TTL 过期',
    [CACHE_MISS_CAUSES.CACHE_EVICTED]: '服务端缓存驱逐',
    [CACHE_MISS_CAUSES.SKILL]: '动态加载 Skill',
    [CACHE_MISS_CAUSES.TOOLS]: '工具集/Schema 变化',
    [CACHE_MISS_CAUSES.PLAN_MODE]: 'Plan 模式切换',
    [CACHE_MISS_CAUSES.SYSTEM_MESSAGE]: '系统消息注入',
    [CACHE_MISS_CAUSES.REWIND]: '对话回退 (Rewind)',
    [CACHE_MISS_CAUSES.ERROR]: '轮次错误/重试',
    [CACHE_MISS_CAUSES.COMPACTION]: '上下文压缩重置',
    [CACHE_MISS_CAUSES.MODEL_SWITCH]: '模型切换',
  },
});

const PRIMARY_SEVEN_CAUSES = Object.freeze([
  CACHE_MISS_CAUSES.TTL_EXPIRED,
  CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED,
  CACHE_MISS_CAUSES.CACHE_EVICTED,
  CACHE_MISS_CAUSES.SKILL,
  CACHE_MISS_CAUSES.TOOLS,
  CACHE_MISS_CAUSES.PLAN_MODE,
  CACHE_MISS_CAUSES.SYSTEM_MESSAGE,
]);

const COMPACT_REC_META = Object.freeze({
  stay: { tone: 'ok', en: 'STAY — Plenty of efficient headroom', zh: '保持现状 — 仍有充足高效余量' },
  prepare: { tone: 'accent', en: 'PREPARE — Approaching optimal compaction band', zh: '准备压缩 — 接近最优压缩区间' },
  'compact-now': { tone: 'warn', en: 'COMPACT NOW — Inside economic optimum band', zh: '建议立即压缩 — 已达经济最优点' },
  overdue: { tone: 'danger', en: 'OVERDUE — High read amplification / near limit', zh: '已超期 — 读放大偏高 / 逼近阈值' },
});

const WARMTH_META = Object.freeze({
  warm: { tone: 'ok', en: 'WARM', zh: '温热 (命中期)' },
  cooling: { tone: 'warn', en: 'COOLING', zh: '冷却中 (临近失效)' },
  expired: { tone: 'danger', en: 'EXPIRED', zh: '已过期 (冷启动)' },
  unknown: { tone: 'muted', en: 'UNKNOWN', zh: '未知' },
});

/**
 * Writes text safely to a writable stream or mock writer.
 * @param {{ write?: (chunk: string) => unknown } | null | undefined} stream
 * @param {string} text
 */
function writeStream(stream, text) {
  if (!stream || typeof stream.write !== 'function') return;
  try {
    stream.write(text);
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'EPIPE') {
      return;
    }
    throw err;
  }
}

/**
 * Checks whether a host string is strictly loopback (`127.0.0.1`, `localhost`, or `::1`).
 * @param {string} host
 * @returns {boolean}
 */
function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Parses a positive finite integer from string flag input.
 * @param {string | undefined} raw
 * @param {{ min?: number, max?: number }} [bounds]
 * @returns {number | null}
 */
function parseIntegerFlag(raw, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null) return null;
  if (!/^-?\d+$/.test(String(raw).trim())) return null;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

/**
 * Pre-scans `argv` to identify the first positional subcommand token before invoking
 * strict `node:util` `parseArgs` with merged global + subcommand option schema.
 *
 * @param {string[]} argv
 * @returns {string | null}
 */
function detectSubcommandToken(argv) {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      return argv[i + 1] ?? null;
    }
    if (!token.startsWith('-') || token === '-') {
      return token;
    }
    if (token.includes('=')) {
      continue;
    }
    if (GLOBAL_VALUE_FLAGS.has(token)) {
      i += 1; // skip value of global option appearing before subcommand
    }
  }
  return null;
}

/**
 * Parses CLI arguments using Node's built-in `parseArgs` with global and subcommand schemas.
 * Never throws; returns a structured result with `ok: boolean` and `exitCode`.
 *
 * @param {string[]} [argv=[]]
 * @returns {{
 *   ok: boolean,
 *   subcommand: string | null,
 *   positionals: string[],
 *   flags: Record<string, any>,
 *   lang: 'en' | 'zh',
 *   currency: string,
 *   error: string | null,
 *   exitCode: number,
 * }}
 */
export function parseCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const candidateSub = detectSubcommandToken(args);
  const hasKnownSub = candidateSub !== null && SUBCOMMAND_SET.has(candidateSub);

  const mergedOptions = {
    ...GLOBAL_OPTIONS,
    ...(hasKnownSub ? COMMAND_OPTIONS[candidateSub] : {}),
  };

  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: mergedOptions,
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    // Allow unknown subcommand error to surface cleanly if candidate wasn't a valid subcommand
    if (candidateSub !== null && !hasKnownSub && !candidateSub.startsWith('-')) {
      return {
        ok: false,
        subcommand: candidateSub,
        positionals: [],
        flags: {},
        lang: 'en',
        currency: 'USD',
        error: `Unknown subcommand: "${candidateSub}". Run \`agy-ctx --help\` for available commands.`,
        exitCode: 2,
      };
    }
    return {
      ok: false,
      subcommand: hasKnownSub ? candidateSub : null,
      positionals: [],
      flags: {},
      lang: 'en',
      currency: 'USD',
      error: err instanceof Error ? err.message : String(err),
      exitCode: 2,
    };
  }

  const values = parsed.values ?? {};
  const positionals = parsed.positionals ?? [];
  const subcommand = positionals.length > 0 ? positionals[0] : null;
  const restPositionals = positionals.slice(1);

  const rawLang = typeof values.lang === 'string' ? values.lang.trim().toLowerCase() : 'en';
  if (!VALID_LANGS.has(rawLang)) {
    return {
      ok: false,
      subcommand,
      positionals: restPositionals,
      flags: values,
      lang: 'en',
      currency: 'USD',
      error: `Invalid --lang "${values.lang}". Expected "en" or "zh".`,
      exitCode: 2,
    };
  }

  const currency =
    typeof values.currency === 'string' && values.currency.trim()
      ? values.currency.trim().toUpperCase()
      : 'USD';

  if (subcommand !== null && !SUBCOMMAND_SET.has(subcommand)) {
    return {
      ok: false,
      subcommand,
      positionals: restPositionals,
      flags: values,
      lang: /** @type {'en' | 'zh'} */ (rawLang),
      currency,
      error:
        rawLang === 'zh'
          ? `未知子命令: "${subcommand}"。请运行 \`agy-ctx --help\` 查看可用命令。`
          : `Unknown subcommand: "${subcommand}". Run \`agy-ctx --help\` for available commands.`,
      exitCode: 2,
    };
  }

  return {
    ok: true,
    subcommand,
    positionals: restPositionals,
    flags: values,
    lang: /** @type {'en' | 'zh'} */ (rawLang),
    currency,
    error: null,
    exitCode: 0,
  };
}

/**
 * Renders top-level or subcommand-specific bilingual CLI help text.
 *
 * @param {string | null | undefined} subcommand
 * @param {{ lang?: 'en' | 'zh' }} [options]
 * @returns {string}
 */
export function renderHelp(subcommand = null, { lang = 'en' } = {}) {
  const isZh = lang === 'zh';

  if (subcommand === 'context') {
    return isZh
      ? [
          `agy-ctx context — 单会话上下文窗口与 10 维拆解分析 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx context [选项]',
          '',
          '选项:',
          '  --session <id>        指定会话 ID (默认最新会话)',
          '  --workspace <dir>     附带工作区 Turn-0 启动税审计',
          '  --hogs                展开 Top Context Hogs 与重复读文件分析',
          '  --compact-econ        展开压缩经济学与历史 Compaction ROI',
          '  --subagents           展示子智能体汇总树',
          '  --json                输出原始结构化 JSON',
          '  --lang <en|zh>        输出语言 (默认 en)',
          '  --ascii / --no-color  纯 ASCII / 禁用 ANSI 颜色',
          '',
        ].join('\n')
      : [
          `agy-ctx context — Session context window & 10-dimension breakdown (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx context [options]',
          '',
          'Options:',
          '  --session <id>        Inspect a specific conversation ID (default: latest)',
          '  --workspace <dir>     Include workspace Turn-0 startup tax audit',
          '  --hogs                Expand Top Context Hogs & duplicate file reads',
          '  --compact-econ        Expand compaction economics & historical ROI',
          '  --subagents           Show subagent rollup breakdown',
          '  --json                Output structured JSON',
          '  --lang <en|zh>        Display language (default: en)',
          '  --ascii / --no-color  ASCII-only borders / disable ANSI colors',
          '',
        ].join('\n');
  }

  if (subcommand === 'usage') {
    return isZh
      ? [
          `agy-ctx usage — 多会话用量账本、费用、速率与热力图 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx usage [选项]',
          '',
          '选项:',
          '  --range <r>           时间范围: session|today|24h|7d|30d|daily|weekly|monthly|all',
          '  --since <date>        起始日期/时间戳 (YYYY-MM-DD 或 ISO)',
          '  --until <date>        截止日期/时间戳',
          '  --by <dim>            分组维度: model|workspace|session|source|day (默认 model)',
          '  --model <filter>      按模型过滤',
          '  --workspace <filter>  按工作区过滤',
          '  --source <filter>     按来源过滤 (cli|desktop|ide|custom)',
          '  --heatmap             显示 52 周活动热力图',
          '  --quota               附加账号配额节奏 (调用只读 agy usage --json)',
          '  --cache-dir <dir>     增量解析磁盘缓存目录',
          '  --currency <code>     计价币种 (USD|CNY|EUR|JPY 等)',
          '  --json                输出结构化 JSON',
          '',
        ].join('\n')
      : [
          `agy-ctx usage — Multi-session token ledger, cost, speed & heatmap (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx usage [options]',
          '',
          'Options:',
          '  --range <r>           Time range: session|today|24h|7d|30d|daily|weekly|monthly|all',
          '  --since <date>        Start date/timestamp (YYYY-MM-DD or ISO)',
          '  --until <date>        End date/timestamp',
          '  --by <dim>            Breakdown: model|workspace|session|source|day (default: model)',
          '  --model <filter>      Filter by model ID/name',
          '  --workspace <filter>  Filter by workspace path',
          '  --source <filter>     Filter by source (cli|desktop|ide|custom)',
          '  --heatmap             Render 52-week activity heatmap',
          '  --quota               Include live account quota pace',
          '  --cache-dir <dir>     Disk cache directory for incremental indexing',
          '  --currency <code>     Display currency (USD|CNY|EUR|JPY, etc.)',
          '  --json                Output structured JSON',
          '',
        ].join('\n');
  }

  if (subcommand === 'cache') {
    return isZh
      ? [
          `agy-ctx cache — Prompt Cache 失效归因、自适应 TTL 与生存曲线 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx cache [选项]',
          '',
          '选项:',
          '  --session <id>        指定会话 ID (默认最新会话)',
          '  --ttl-override <sec>  手动覆盖 TTL (秒)',
          '  --events              展开缓存失效事件时间线',
          '  --survival            展开 8 区间经验生存曲线',
          '  --json                输出结构化 JSON',
          '',
        ].join('\n')
      : [
          `agy-ctx cache — Prompt-cache forensics, adaptive TTL & survival curve (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx cache [options]',
          '',
          'Options:',
          '  --session <id>        Inspect a specific conversation ID (default: latest)',
          '  --ttl-override <sec>  Override TTL in seconds',
          '  --events              Expand cache break events timeline',
          '  --survival            Expand 8-bucket empirical survival curve',
          '  --json                Output structured JSON',
          '',
        ].join('\n');
  }

  if (subcommand === 'audit') {
    return isZh
      ? [
          `agy-ctx audit — Turn-0 启动税与 Skills/Rules/MCP 审计 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx audit [skills|startup] [--workspace <dir>] [--json]',
          '',
        ].join('\n')
      : [
          `agy-ctx audit — Turn-0 startup tax & Skills/Rules/MCP audit (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx audit [skills|startup] [--workspace <dir>] [--json]',
          '',
        ].join('\n');
  }

  if (subcommand === 'export') {
    return isZh
      ? [
          `agy-ctx export — 导出 JSON / RFC 4180 CSV / 双语 Markdown 报告 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx export [--format json|csv|md] [--scope session|usage|all] [--range <r>] [--session <id>] [--out <file>]',
          '',
        ].join('\n')
      : [
          `agy-ctx export — Export JSON / RFC 4180 CSV / Markdown reports (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx export [--format json|csv|md] [--scope session|usage|all] [--range <r>] [--session <id>] [--out <file>]',
          '',
        ].join('\n');
  }

  if (subcommand === 'serve') {
    return isZh
      ? [
          `agy-ctx serve — 启动本地回环 (127.0.0.1) HTTP/SSE 实时监控看板 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx serve [--port <num>] [--host 127.0.0.1|localhost|::1] [--open]',
          '安全约束: 仅允许绑定本地回环地址，拒绝 0.0.0.0 或外部网卡地址。',
          '',
        ].join('\n')
      : [
          `agy-ctx serve — Start loopback-only HTTP/SSE live monitor server (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx serve [--port <num>] [--host 127.0.0.1|localhost|::1] [--open]',
          'Security: Strictly enforces loopback hosts only (rejects non-loopback binds).',
          '',
        ].join('\n');
  }

  if (subcommand === 'handoff') {
    return isZh
      ? [
          `agy-ctx handoff — Clean Handoff 锚点落盘与自动创建新对话 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx handoff [create|anchor] [选项]',
          '',
          '选项:',
          '  --title <text>             新对话标题',
          '  --prompt <text>            直接传入交接提示词正文',
          '  --prompt-file <path>       从文件读取交接提示词（推荐，免转义）',
          '  --stdin                    从标准输入读取交接提示词',
          '  --model <id|alias>         指定新对话模型（默认自动匹配当前会话档位，避免降级）',
          '  --tag <tag>                添加对话标签（可重复传入）',
          '  --project-id <id>          目标项目 ID（默认继承 $ANTIGRAVITY_PROJECT_ID）',
          '  --environment-id <id>      目标环境 ID（需配合 --project-id）',
          '  --session <id>             源会话 ID（默认 $ANTIGRAVITY_CONVERSATION_ID）',
          '  --artifact-dir <dir>       会话 artifact 目录（默认落盘至 scratch/handoff-<id>.md）',
          '  --workspace <dir>          工作区目录（配合 --workspace-file）',
          '  --workspace-file           显式开启同步写入工作区 .agy-handoff.md（默认关闭）',
          '  --workspace-filename <f>   自定义工作区锚点文件名（默认 .agy-handoff.md）',
          '  --no-scratch               不写 scratch 锚点文件',
          '  --anchor-only              仅落盘锚点文件，不调用 ConversationService',
          '  --archive-source           新对话创建成功后自动归档隐藏旧会话（可逆、保留记录）',
          '  --keep-source              覆盖配置，保留旧会话在活跃列表',
          '  --inherit-auto <on|run>    链式续航：向接班新对话预置自动交接模式',
          '  --chain-hops-left <n>      链式续航剩余接力棒数（0 表示到期自动停用）',
          '  --dry-run                  预览路径与请求体，不写文件也不调 API',
          '  --force                    跳过活跃子智能体并发门禁（慎用）',
          '  --json                     输出结构化 JSON',
          '',
        ].join('\n')
      : [
          `agy-ctx handoff — Persist handoff anchor & create a clean Antigravity conversation (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx handoff [create|anchor] [options]',
          '',
          'Options:',
          '  --title <text>             New conversation title',
          '  --prompt <text>            Handoff prompt body',
          '  --prompt-file <path>       Read handoff prompt from a file (recommended)',
          '  --stdin                    Read handoff prompt from stdin',
          '  --model <id|alias>         Target model or tier alias (default: infer from current session)',
          '  --tag <tag>                Conversation tag (repeatable)',
          '  --project-id <id>          Target project ID (default: $ANTIGRAVITY_PROJECT_ID)',
          '  --environment-id <id>      Target environment ID (requires --project-id)',
          '  --session <id>             Source conversation ID (default: $ANTIGRAVITY_CONVERSATION_ID)',
          '  --artifact-dir <dir>       Artifact directory for scratch/handoff-<id>.md',
          '  --workspace <dir>          Workspace directory (used with --workspace-file)',
          '  --workspace-file           Opt-in to also write .agy-handoff.md in workspace (default: off)',
          '  --workspace-filename <f>   Custom workspace anchor filename (default: .agy-handoff.md)',
          '  --no-scratch               Skip writing scratch anchor file',
          '  --anchor-only              Write anchor file(s) only without calling ConversationService',
          '  --archive-source           Archive (hide, reversible) source conversation after creation succeeds',
          '  --keep-source              Keep source conversation in active list (overrides config)',
          '  --inherit-auto <on|run>    Pre-seed successor conversation auto-handoff mode',
          '  --chain-hops-left <n>      Remaining chain handoff hops for successor (0 disables)',
          '  --dry-run                  Preview paths & request payload without side effects',
          '  --force                    Bypass active child subagent guard (use with care)',
          '  --json                     Emit structured JSON',
          '',
        ].join('\n');
  }

  if (subcommand === 'doctor') {
    return isZh
      ? [
          `agy-ctx doctor — 只读系统环境与 WAL 安全自检 (v${CLI_VERSION})`,
          '',
          '用法: agy-ctx doctor [--check-quota] [--json]',
          '',
        ].join('\n')
      : [
          `agy-ctx doctor — Read-only runtime, data root & WAL safety check (v${CLI_VERSION})`,
          '',
          'Usage: agy-ctx doctor [--check-quota] [--json]',
          '',
        ].join('\n');
  }

  if (subcommand === 'statusline' || subcommand === 'tui' || subcommand === 'install' || subcommand === 'uninstall') {
    const descMap = {
      statusline: isZh
        ? 'agy-ctx statusline [--lines auto|1|2] [--style pills|lines|classic] [--width <cols>] [--live]'
        : 'agy-ctx statusline [--lines auto|1|2] [--style pills|lines|classic] [--width <cols>] [--live]',
      tui: isZh
        ? 'agy-ctx tui [--session <id>] [--range <r>] [--once] [--width <cols>] [--height <rows>]'
        : 'agy-ctx tui [--session <id>] [--range <r>] [--once] [--width <cols>] [--height <rows>]',
      install: isZh
        ? 'agy-ctx install [--statusline] [--plugin] [--dry-run]'
        : 'agy-ctx install [--statusline] [--plugin] [--dry-run]',
      uninstall: isZh
        ? 'agy-ctx uninstall [--statusline] [--plugin] [--dry-run]'
        : 'agy-ctx uninstall [--statusline] [--plugin] [--dry-run]',
    };
    return `${descMap[subcommand]} (v${CLI_VERSION})\n`;
  }

  return isZh
    ? [
        `agy-ctx v${CLI_VERSION} — Antigravity 上下文与 Token 智能分析套件 (零依赖)`,
        '',
        '用法: agy-ctx <子命令> [选项]',
        '',
        '子命令:',
        '  context      单会话上下文窗口、10 维占比、Hogs、压缩经济学与子智能体',
        '  usage        多会话用量账本、5 周期汇总、费用、速率与 52 周热力图',
        '  cache        Prompt Cache 命中率、温度倒计时、自适应 TTL 与生存曲线',
        '  audit        工作区 Turn-0 启动税与 Skills/Rules/MCP 审计',
        '  statusline   渲染 Antigravity CLI 底部状态栏',
        '  tui          交互式全屏 ANSI 终端看板',
        '  serve        本地回环 (127.0.0.1) HTTP/SSE 实时看板服务',
        '  export       导出 JSON / RFC 4180 CSV / 双语 Markdown 报告',
        '  handoff      Clean Handoff 锚点落盘与本地 ConversationService 自动建新对话',
        '  doctor       只读系统环境与 WAL 零修改自检',
        '  install      安装 CLI 状态栏 / 插件集成',
        '  uninstall    卸载 CLI 状态栏 / 插件集成',
        '',
        '全局选项:',
        '  --json                输出结构化 JSON',
        '  --lang <en|zh>        显示语言 (默认: en)',
        '  --currency <code>     计价币种 (默认: USD)',
        '  --ascii               使用纯 ASCII 边框与进度条',
        '  --no-color            禁用 ANSI 颜色输出',
        '  --home <dir>          指定主目录 (用于隔离数据发现)',
        '  --data-dir <dir>      指定 Antigravity 数据目录 (可重复传入)',
        '  -h, --help            显示帮助信息',
        '  -v, --version         显示版本号',
        '',
      ].join('\n')
    : [
        `agy-ctx v${CLI_VERSION} — Antigravity Context & Token Intelligence Suite (Zero-Dependency)`,
        '',
        'Usage: agy-ctx <subcommand> [options]',
        '',
        'Subcommands:',
        '  context      Session context window, 10-dim breakdown, hogs, compaction econ & subagents',
        '  usage        Multi-session usage ledger, 5-period summary, cost, speed & 52w heatmap',
        '  cache        Prompt-cache forensics, warmth countdown, adaptive TTL & survival curve',
        '  audit        Workspace Turn-0 startup tax & Skills/Rules/MCP audit',
        '  statusline   Render Antigravity CLI statusline',
        '  tui          Interactive ANSI terminal dashboard',
        '  serve        Loopback-only (127.0.0.1) HTTP/SSE live monitor server',
        '  export       Export JSON / RFC 4180 CSV / Bilingual Markdown report',
        '  handoff      Persist handoff anchor & create a new conversation via ConversationService',
        '  doctor       Read-only runtime, data root & WAL safety diagnostics',
        '  install      Install CLI statusline / plugin integration',
        '  uninstall    Uninstall CLI statusline / plugin integration',
        '',
        'Global Options:',
        '  --json                Emit machine-readable JSON',
        '  --lang <en|zh>        Display language (default: en)',
        '  --currency <code>     Currency code (default: USD)',
        '  --ascii               Use pure ASCII borders and bars',
        '  --no-color            Disable ANSI colors',
        '  --home <dir>          Override home directory for discovery',
        '  --data-dir <dir>      Add custom Antigravity data directory (repeatable)',
        '  -h, --help            Show help',
        '  -v, --version         Show version',
        '',
      ].join('\n');
}

/**
 * Builds discovery options while preserving strict isolation whenever `--home` or `--data-dir`
 * is specified (never leaking host `ANTIGRAVITY_APP_DATA_DIR` unless `io.env` was explicitly passed).
 */
function buildDiscoveryOptions(flags, io) {
  const opts = {};
  if (typeof flags.home === 'string' && flags.home.trim()) {
    opts.homeDir = flags.home.trim();
  }
  if (Array.isArray(flags['data-dir']) && flags['data-dir'].length > 0) {
    opts.dataDirs = flags['data-dir'];
  }
  if (io && io.env !== undefined) {
    opts.env = io.env;
  }
  return opts;
}

/**
 * Shortens a UUID or long conversation ID for compact table display.
 * @param {string | null | undefined} id
 */
function shortId(id) {
  if (typeof id !== 'string' || !id) return '—';
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

// ---------------------------------------------------------------------------
// Subcommand Renderers & Handlers
// ---------------------------------------------------------------------------

function formatContextView(snapshot, { lang, color, ascii, flags }) {
  const isZh = lang === 'zh';
  const lines = [];

  if (!snapshot.found) {
    lines.push(renderSectionHeader(isZh ? '上下文窗口分析' : 'Context Window Analysis', { ascii, color }));
    lines.push(
      styleText(
        isZh
          ? '未发现可分析的 Antigravity 会话。请检查 --home / --data-dir 或先启动一次会话。'
          : 'No Antigravity conversation found. Check --home / --data-dir or start a session first.',
        'warn',
        { color },
      ),
    );
    return lines.join('\n') + '\n';
  }

  const ctx = snapshot.context;
  const modelName = ctx.modelInfo?.displayName || ctx.modelInfo?.id || 'Unknown';
  const title = isZh
    ? `上下文窗口分析 · ${shortId(snapshot.conversationId)}`
    : `Context Window Analysis · ${shortId(snapshot.conversationId)}`;
  lines.push(renderSectionHeader(title, { ascii, color }));

  // Model & Budget Summary
  const usedStr = formatTokens(ctx.usedTokens, { lang });
  const budgetStr = formatTokens(ctx.effectiveBudgetTokens, { lang });
  const physStr = formatTokens(ctx.physicalWindowTokens, { lang });
  const freeStr = formatTokens(ctx.freeSpaceTokens, { lang });
  const bar = renderProgressBar(ctx.usedPct, { width: 28, ascii, color });

  const kvLines = [
    `${styleText(isZh ? '模型:' : 'Model:', 'bold', { color })} ${styleText(modelName, 'accent', { color })} ${styleText(`(${ctx.modelInfo?.id ?? 'unknown'})`, 'muted', { color })}`,
    `${styleText(isZh ? '预算用量:' : 'Effective Budget:', 'bold', { color })} ${bar} ${styleText(`${usedStr} / ${budgetStr}`, 'bold', { color })} (${formatPercent(ctx.usedPct)}) · ${isZh ? '剩余' : 'Free'} ${freeStr}`,
    `${styleText(isZh ? '物理窗口:' : 'Physical Window:', 'bold', { color })} ${usedStr} / ${physStr} (${formatPercent(ctx.physicalUsedPct)}) · ${isZh ? '自动压缩线' : 'Auto-Compact'}: ${formatTokens(ctx.autoCompactTokens, { lang })}`,
    `${styleText(isZh ? '数据来源:' : 'Provenance:', 'bold', { color })} dataSource=${styleText(ctx.dataSource, 'cyan', { color })} | budgetSource=${styleText(ctx.budgetSource, 'cyan', { color })} | source=${snapshot.sourceKind ?? '—'}${snapshot.dbReadMode ? ` (${snapshot.dbReadMode})` : ''}${ctx.postCompactPending ? styleText(isZh ? ' [压缩后待首轮实测]' : ' [Post-Compact Pending]', 'warn', { color }) : ''}`,
  ];
  lines.push(...kvLines);
  lines.push('');

  // 10-Dimension Breakdown Bar + Table
  lines.push(renderSectionHeader(isZh ? '10 维上下文占比拆解' : '10-Dimension Context Breakdown', { ascii, color }));
  const stackedSegments = (ctx.dimensions ?? []).map((d) => ({
    key: d.key,
    label: isZh ? (DIMENSION_LABELS_ZH[d.key] ?? d.label) : (DIMENSION_LABELS[d.key] ?? d.label),
    tokens: d.tokens,
    tone: DIMENSION_TONES[d.key] ?? 'blue',
  }));
  lines.push(
    `  ${renderStackedBar(stackedSegments, { width: 48, ascii, color, total: ctx.effectiveBudgetTokens })}  ${styleText(`${formatPercent(ctx.usedPct)} ${isZh ? '已用' : 'used'}`, 'muted', { color })}`,
  );
  lines.push('');

  const dimRows = (ctx.dimensions ?? []).map((d) => ({
    dimension: isZh ? (DIMENSION_LABELS_ZH[d.key] ?? d.label) : d.label,
    tokens: formatTokens(d.tokens, { lang }),
    pctUsed: formatPercent(d.pctOfUsed),
    pctBudget: formatPercent(d.pctOfBudget),
    bar: renderProgressBar(d.pctOfUsed, { width: 12, ascii, color }),
  }));
  dimRows.push({
    dimension: styleText(isZh ? '合计' : 'Total', 'bold', { color }),
    tokens: styleText(formatTokens(ctx.usedTokens, { lang }), 'bold', { color }),
    pctUsed: styleText(ctx.usedTokens > 0 ? '100.0%' : '0.0%', 'bold', { color }),
    pctBudget: styleText(formatPercent(ctx.usedPct), 'bold', { color }),
    bar: '',
  });

  lines.push(
    renderTable(
      [
        { key: 'dimension', label: isZh ? '维度' : 'Dimension', align: 'left', minWidth: 14 },
        { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 8 },
        { key: 'pctUsed', label: isZh ? '占已用%' : '% Used', align: 'right', minWidth: 7 },
        { key: 'pctBudget', label: isZh ? '占预算%' : '% Budget', align: 'right', minWidth: 8 },
        { key: 'bar', label: isZh ? '分布条' : 'Share', align: 'left', minWidth: 12 },
      ],
      dimRows,
      { ascii, color, maxWidth: 96 },
    ),
  );

  // Top Context Hogs
  const hogs = Array.isArray(ctx.topHogs) ? ctx.topHogs : [];
  if (hogs.length > 0 || flags.hogs) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? 'Top 上下文大户 (Context Hogs)' : 'Top Context Hogs', { ascii, color }));
    if (hogs.length === 0) {
      lines.push(styleText(isZh ? '暂无显著单步上下文大户记录。' : 'No significant single-step context hogs recorded.', 'muted', { color }));
    } else {
      const displayHogs = hogs.slice(0, flags.hogs ? 10 : 5);
      lines.push(
        renderTable(
          [
            { key: 'rank', label: '#', align: 'right', minWidth: 2 },
            { key: 'category', label: isZh ? '类别' : 'Category', align: 'left', minWidth: 8 },
            { key: 'toolName', label: isZh ? '工具' : 'Tool', align: 'left', minWidth: 10 },
            { key: 'target', label: isZh ? '目标' : 'Target', align: 'left', minWidth: 14, maxWidth: 40 },
            { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 7 },
            { key: 'share', label: isZh ? '占比' : 'Share', align: 'right', minWidth: 6 },
          ],
          displayHogs.map((h) => ({
            rank: String(h.rank),
            category: h.category,
            toolName: h.toolName,
            target: h.target,
            tokens: formatTokens(h.estimatedTokens, { lang }),
            share: formatPercent(h.shareOfUsedPct),
          })),
          { ascii, color, maxWidth: 104 },
        ),
      );
    }
  }

  // Duplicate File Reads
  const dup = ctx.duplicateReads;
  if (dup && (dup.duplicateReadCount > 0 || flags.hogs)) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '重复文件读取检测' : 'Duplicate File Reads', { ascii, color }));
    if (dup.duplicateReadCount === 0) {
      lines.push(styleText(isZh ? '未检测到未修改前的重复文件读取。' : 'No redundant file reads detected.', 'ok', { color }));
    } else {
      lines.push(
        `${isZh ? '重复读取次数' : 'Redundant reads'}: ${styleText(String(dup.duplicateReadCount), 'warn', { color })} · ${isZh ? '估算浪费' : 'Estimated waste'}: ${styleText(formatTokens(dup.wastedTokens, { lang }), 'warn', { color })}`,
      );
      lines.push(
        renderTable(
          [
            { key: 'path', label: isZh ? '文件路径' : 'File Path', align: 'left', minWidth: 16, maxWidth: 52 },
            { key: 'readCount', label: isZh ? '读取次数' : 'Reads', align: 'right', minWidth: 5 },
            { key: 'redundantReads', label: isZh ? '冗余次数' : 'Redundant', align: 'right', minWidth: 8 },
            { key: 'wasted', label: isZh ? '估算浪费' : 'Est. Waste', align: 'right', minWidth: 9 },
          ],
          (dup.files ?? []).slice(0, 8).map((f) => ({
            path: f.path,
            readCount: String(f.readCount),
            redundantReads: String(f.redundantReads),
            wasted: formatTokens(f.estimatedWastedTokens, { lang }),
          })),
          { ascii, color, maxWidth: 100 },
        ),
      );
    }
  }

  // Orchestrator Split
  if (ctx.orchestrator?.isOrchestrator) {
    const o = ctx.orchestrator;
    lines.push('');
    lines.push(renderSectionHeader(isZh ? 'Orchestrator 规划/执行双侧拆分' : 'Orchestrator Planner / Executor Split', { ascii, color }));
    lines.push(
      renderTable(
        [
          { key: 'side', label: isZh ? '角色' : 'Side', align: 'left', minWidth: 10 },
          { key: 'model', label: isZh ? '模型' : 'Model', align: 'left', minWidth: 14 },
          { key: 'generations', label: isZh ? '生成次' : 'Gens', align: 'right', minWidth: 5 },
          { key: 'latest', label: isZh ? '最近用量' : 'Latest', align: 'right', minWidth: 8 },
          { key: 'peak', label: isZh ? '峰值用量' : 'Peak', align: 'right', minWidth: 8 },
          { key: 'compactions', label: isZh ? '压缩次' : 'Compacts', align: 'right', minWidth: 7 },
        ],
        [
          {
            side: isZh ? '规划侧 (Planner)' : 'Planner',
            model: o.planner?.model ?? '—',
            generations: String(o.planner?.generations ?? 0),
            latest: formatTokens(o.planner?.latestUsedTokens ?? 0, { lang }),
            peak: formatTokens(o.planner?.maxUsedTokens ?? 0, { lang }),
            compactions: String(o.planner?.compactions ?? 0),
          },
          {
            side: isZh ? '执行侧 (Executor)' : 'Executor',
            model: o.executor?.model ?? '—',
            generations: String(o.executor?.generations ?? 0),
            latest: formatTokens(o.executor?.latestUsedTokens ?? 0, { lang }),
            peak: formatTokens(o.executor?.maxUsedTokens ?? 0, { lang }),
            compactions: String(o.executor?.compactions ?? 0),
          },
        ],
        { ascii, color, maxWidth: 100 },
      ),
    );
  }

  // Compaction Economics
  const comp = snapshot.compaction;
  if (comp) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '压缩经济学与 Compaction ROI' : 'Compaction Economics & ROI', { ascii, color }));
    const recInfo = COMPACT_REC_META[comp.recommendation] ?? COMPACT_REC_META.stay;
    const bandLow = comp.optimalBandTokens?.[0];
    const bandHigh = comp.optimalBandTokens?.[1];
    const bandPctLow = comp.optimalBandPct?.[0];
    const bandPctHigh = comp.optimalBandPct?.[1];
    const ampStr =
      typeof comp.readAmplification === 'number' && Number.isFinite(comp.readAmplification)
        ? `${comp.readAmplification.toFixed(2)}x`
        : '—';

    lines.push(
      `${styleText(isZh ? '建议动作:' : 'Recommendation:', 'bold', { color })} ${styleText(isZh ? recInfo.zh : recInfo.en, recInfo.tone, { color })}`,
    );
    lines.push(
      `${isZh ? '最优压缩目标 (T*)' : 'Optimal Target (T*)'}: ${styleText(formatTokens(comp.optimalTargetTokens, { lang }), 'bold', { color })}` +
        (bandLow != null && bandHigh != null
          ? ` (${isZh ? '最优区间' : 'Band'}: ${formatTokens(bandLow, { lang })}–${formatTokens(bandHigh, { lang })}, ${formatPercent(bandPctLow)}–${formatPercent(bandPctHigh)})`
          : ''),
    );
    lines.push(
      `${isZh ? '读放大倍数' : 'Read Amplification'}: ${styleText(ampStr, 'cyan', { color })} (${formatTokens(comp.cumulativePromptTokens, { lang })} / ${formatTokens(comp.uniqueNetContextTokens, { lang })})` +
        ` · ${isZh ? '距最优轮数' : 'Turns to T*'}: ${comp.turnsUntilOptimal ?? '—'}` +
        ` · ${isZh ? '距自动压缩' : 'Turns to Auto'}: ${comp.turnsUntilAutoCompact ?? '—'}`,
    );

    const roi = comp.roiSummary;
    if (roi && (roi.totalCompactions > 0 || flags['compact-econ'])) {
      lines.push(
        `${isZh ? '历史压缩 ROI' : 'Compaction ROI'}: ${roi.totalCompactions} ${isZh ? '次' : 'compaction(s)'}` +
          ` · ${isZh ? '释放' : 'Freed'} ${formatTokens(roi.totalFreedTokens, { lang })}` +
          ` · ${isZh ? '重读返工' : 'Rework'} ${formatTokens(roi.totalReworkTokens, { lang })}` +
          ` · ${isZh ? '净释放' : 'Net Freed'} ${formatTokens(roi.totalNetFreedTokens, { lang })}` +
          ` · ${isZh ? '平均 ROI' : 'Avg ROI'} ${typeof roi.avgRoiRatio === 'number' ? `${(roi.avgRoiRatio * 100).toFixed(1)}%` : '—'}`,
      );
    }
    if (flags['compact-econ'] && comp.estimatedSavingsNext10TurnsTokens > 0) {
      lines.push(
        `${isZh ? '立即压缩未来 10 轮预计节省' : 'Est. 10-turn savings if compacting now'}: ${styleText(formatTokens(comp.estimatedSavingsNext10TurnsTokens, { lang }), 'ok', { color })}`,
      );
    }
  }

  // Subagent Rollup
  const sub = snapshot.subagents;
  if (sub && (sub.children.length > 0 || flags.subagents)) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '子智能体汇总 (Subagent Rollup)' : 'Subagent Rollup', { ascii, color }));
    const comb = sub.combinedTotal;
    lines.push(
      `${isZh ? '总智能体数' : 'Agents'}: ${comb.agentCount} (${isZh ? '子智能体' : 'children'}: ${sub.children.length})` +
        ` · ${isZh ? '总 Token' : 'Combined Tokens'}: ${formatTokens(comb.totalTokens, { lang })}` +
        ` · ${isZh ? '子智能体占比' : 'Subagent Share'}: ${formatPercent(comb.subagentSharePct)}` +
        ` · ${isZh ? '综合缓存命中' : 'Combined Hit%'}: ${formatPercent(comb.cacheHitPct)}`,
    );

    if (sub.children.length > 0) {
      lines.push(
        renderTable(
          [
            { key: 'role', label: isZh ? '角色/类型' : 'Role / Type', align: 'left', minWidth: 10 },
            { key: 'depth', label: isZh ? '层级' : 'Depth', align: 'right', minWidth: 4 },
            { key: 'model', label: isZh ? '模型' : 'Model', align: 'left', minWidth: 12 },
            { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
            { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 8 },
            { key: 'fill', label: isZh ? '填充%' : 'Fill%', align: 'right', minWidth: 6 },
            { key: 'hit', label: isZh ? '缓存%' : 'Hit%', align: 'right', minWidth: 6 },
            { key: 'errors', label: isZh ? '错误' : 'Err', align: 'right', minWidth: 4 },
          ],
          sub.children.map((c) => ({
            role: c.role || c.typeName || shortId(c.conversationId),
            depth: String(c.depth),
            model: c.model,
            turns: String(c.turns),
            tokens: formatTokens(c.totalTokens, { lang }),
            fill: formatPercent(c.contextFillPct),
            hit: formatPercent(c.cacheHitPct),
            errors: String(c.errorCount),
          })),
          { ascii, color, maxWidth: 104 },
        ),
      );
    }

    if (Array.isArray(sub.alerts) && sub.alerts.length > 0) {
      for (const alert of sub.alerts) {
        const tone = alert.severity === 'critical' ? 'danger' : 'warn';
        lines.push(`  ${styleText(ascii ? '[!]' : '⚠', tone, { color })} ${alert.message}`);
      }
    }
  }

  return lines.join('\n') + '\n';
}

function formatUsageView(ledger, { lang, currency, color, ascii, by, showHeatmap, quota }) {
  const isZh = lang === 'zh';
  const lines = [];
  const totals = ledger.totals ?? {};

  const title = isZh
    ? `用量账本与 Token 洞察 · 范围=${ledger.range} · 币种=${currency}`
    : `Usage Ledger & Token Intelligence · range=${ledger.range} · ${currency}`;
  lines.push(renderSectionHeader(title, { ascii, color }));

  // 5-Period Summary Table
  const p = ledger.periods ?? {};
  const periodRows = [
    { key: 'today', label: isZh ? '今日 (Today)' : 'Today', data: p.today },
    { key: 'week', label: isZh ? '近 7 天 (7d)' : 'Last 7d', data: p.week },
    { key: 'month', label: isZh ? '近 30 天 (30d)' : 'Last 30d', data: p.month },
    { key: 'year', label: isZh ? '近 1 年 (365d)' : 'Last 365d', data: p.year },
    { key: 'allTime', label: isZh ? '全部 (All-Time)' : 'All-Time', data: p.allTime },
  ].map(({ label, data }) => ({
    period: label,
    sessions: String(data?.sessions ?? 0),
    turns: String(data?.turns ?? 0),
    tokens: formatTokens(data?.totalTokens ?? 0, { lang }),
    hit: formatPercent(data?.cacheHitPct ?? 0),
    cost: formatCurrency(data?.totalCost ?? 0, currency),
    saved: formatCurrency(data?.cacheSaved ?? 0, currency),
  }));

  lines.push(
    renderTable(
      [
        { key: 'period', label: isZh ? '周期' : 'Period', align: 'left', minWidth: 12 },
        { key: 'sessions', label: isZh ? '会话' : 'Sessions', align: 'right', minWidth: 6 },
        { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
        { key: 'tokens', label: isZh ? '总 Token' : 'Total Tokens', align: 'right', minWidth: 10 },
        { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
        { key: 'cost', label: isZh ? '估算费用' : 'Est. Cost', align: 'right', minWidth: 9 },
        { key: 'saved', label: isZh ? '缓存节省' : 'Cache Saved', align: 'right', minWidth: 10 },
      ],
      periodRows,
      { ascii, color, maxWidth: 104, title: isZh ? '5 周期速览' : '5-Period Summary' },
    ),
  );

  // Active Range Token Split & Cost
  lines.push('');
  lines.push(renderSectionHeader(isZh ? '当前范围 Token 拆解与费用' : 'Active Range Token Split & Cost', { ascii, color }));
  const tokenSplitParts = [
    `${isZh ? '新输入' : 'Fresh'}: ${formatTokens(totals.freshInputTokens ?? 0, { lang })}`,
    `${isZh ? '缓存读取' : 'CacheRead'}: ${formatTokens(totals.cacheReadTokens ?? 0, { lang })}`,
    ...(totals.cacheWriteTokens > 0
      ? [`${isZh ? '缓存写入' : 'CacheWrite'}: ${formatTokens(totals.cacheWriteTokens, { lang })}`]
      : []),
    `${isZh ? '输出' : 'Output'}: ${formatTokens(totals.outputTokens ?? 0, { lang })}`,
    `${isZh ? '思考' : 'Thinking'}: ${formatTokens(totals.thinkingTokens ?? 0, { lang })}`,
    `${isZh ? '压缩' : 'Compaction'}: ${formatTokens(totals.compactionTokens ?? 0, { lang })}`,
  ];
  lines.push(`  ${tokenSplitParts.join(' · ')}`);
  lines.push(
    `  ${styleText(isZh ? '总计:' : 'Total:', 'bold', { color })} ${formatTokens(totals.totalTokens ?? 0, { lang })} (${totals.sessions ?? 0} ${isZh ? '会话' : 'sessions'}, ${totals.turns ?? 0} ${isZh ? '轮' : 'turns'})` +
      ` · ${isZh ? '缓存命中率' : 'Cache Hit'}: ${styleText(formatPercent(totals.cacheHitPct ?? 0), 'ok', { color })}` +
      ` · ${isZh ? '费用' : 'Cost'}: ${styleText(formatCurrency(totals.totalCost ?? 0, currency), 'bold', { color })}` +
      ` · ${isZh ? '节省' : 'Saved'}: ${styleText(formatCurrency(totals.cacheSaved ?? 0, currency), 'ok', { color })}`,
  );

  // Selected Breakdown Table (--by)
  lines.push('');
  const byTitleMap = {
    model: isZh ? '按模型分布' : 'Breakdown by Model',
    workspace: isZh ? '按工作区分布' : 'Breakdown by Workspace',
    session: isZh ? '按会话分布' : 'Breakdown by Session',
    source: isZh ? '按来源分布' : 'Breakdown by Source',
    day: isZh ? '按日分布' : 'Breakdown by Day',
  };
  lines.push(renderSectionHeader(byTitleMap[by] ?? byTitleMap.model, { ascii, color }));

  if (by === 'workspace') {
    const rows = (ledger.byWorkspace ?? []).map((r) => ({
      workspace: r.workspace,
      sessions: String(r.sessions ?? 0),
      turns: String(r.turns ?? 0),
      tokens: formatTokens(r.totalTokens ?? 0, { lang }),
      hit: formatPercent(r.cacheHitPct ?? 0),
      cost: formatCurrency(r.totalCost ?? 0, currency),
    }));
    lines.push(
      rows.length > 0
        ? renderTable(
            [
              { key: 'workspace', label: isZh ? '工作区' : 'Workspace', align: 'left', minWidth: 16, maxWidth: 44 },
              { key: 'sessions', label: isZh ? '会话' : 'Sessions', align: 'right', minWidth: 6 },
              { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
              { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 9 },
              { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
              { key: 'cost', label: isZh ? '费用' : 'Cost', align: 'right', minWidth: 8 },
            ],
            rows,
            { ascii, color, maxWidth: 104 },
          )
        : styleText(isZh ? '当前范围内无记录。' : 'No entries in selected range.', 'muted', { color }),
    );
  } else if (by === 'session') {
    const rows = (ledger.bySession ?? []).slice(0, 20).map((r) => ({
      session: shortId(r.conversationId),
      source: r.sourceKind ?? '—',
      workspace: r.workspace ?? '—',
      turns: String(r.turns ?? 0),
      tokens: formatTokens(r.totalTokens ?? 0, { lang }),
      hit: formatPercent(r.cacheHitPct ?? 0),
      cost: formatCurrency(r.totalCost ?? 0, currency),
    }));
    lines.push(
      rows.length > 0
        ? renderTable(
            [
              { key: 'session', label: isZh ? '会话' : 'Session', align: 'left', minWidth: 12 },
              { key: 'source', label: isZh ? '来源' : 'Source', align: 'left', minWidth: 7 },
              { key: 'workspace', label: isZh ? '工作区' : 'Workspace', align: 'left', minWidth: 12, maxWidth: 32 },
              { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
              { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 9 },
              { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
              { key: 'cost', label: isZh ? '费用' : 'Cost', align: 'right', minWidth: 8 },
            ],
            rows,
            { ascii, color, maxWidth: 108 },
          )
        : styleText(isZh ? '当前范围内无记录。' : 'No entries in selected range.', 'muted', { color }),
    );
  } else if (by === 'source') {
    const rows = (ledger.bySource ?? []).map((r) => ({
      source: r.sourceKind,
      sessions: String(r.sessions ?? 0),
      turns: String(r.turns ?? 0),
      tokens: formatTokens(r.totalTokens ?? 0, { lang }),
      hit: formatPercent(r.cacheHitPct ?? 0),
      cost: formatCurrency(r.totalCost ?? 0, currency),
    }));
    lines.push(
      rows.length > 0
        ? renderTable(
            [
              { key: 'source', label: isZh ? '来源' : 'Source', align: 'left', minWidth: 10 },
              { key: 'sessions', label: isZh ? '会话' : 'Sessions', align: 'right', minWidth: 6 },
              { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
              { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 9 },
              { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
              { key: 'cost', label: isZh ? '费用' : 'Cost', align: 'right', minWidth: 8 },
            ],
            rows,
            { ascii, color, maxWidth: 96 },
          )
        : styleText(isZh ? '当前范围内无记录。' : 'No entries in selected range.', 'muted', { color }),
    );
  } else if (by === 'day') {
    const rows = (ledger.byDay ?? []).slice(-30).map((r) => ({
      date: r.date,
      sessions: String(r.sessions ?? 0),
      turns: String(r.turns ?? 0),
      tokens: formatTokens(r.totalTokens ?? 0, { lang }),
      hit: formatPercent(r.cacheHitPct ?? 0),
      cost: formatCurrency(r.totalCost ?? 0, currency),
    }));
    lines.push(
      rows.length > 0
        ? renderTable(
            [
              { key: 'date', label: isZh ? '日期' : 'Date', align: 'left', minWidth: 10 },
              { key: 'sessions', label: isZh ? '会话' : 'Sessions', align: 'right', minWidth: 6 },
              { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
              { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 9 },
              { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
              { key: 'cost', label: isZh ? '费用' : 'Cost', align: 'right', minWidth: 8 },
            ],
            rows,
            { ascii, color, maxWidth: 96 },
          )
        : styleText(isZh ? '当前范围内无记录。' : 'No entries in selected range.', 'muted', { color }),
    );
  } else {
    const rows = (ledger.byModel ?? []).map((r) => ({
      model: r.displayName || r.modelId,
      turns: String(r.turns ?? 0),
      tokens: formatTokens(r.totalTokens ?? 0, { lang }),
      hit: formatPercent(r.cacheHitPct ?? 0),
      cost: formatCurrency(r.totalCost ?? 0, currency),
      saved: formatCurrency(r.cacheSaved ?? 0, currency),
    }));
    lines.push(
      rows.length > 0
        ? renderTable(
            [
              { key: 'model', label: isZh ? '模型' : 'Model', align: 'left', minWidth: 14, maxWidth: 34 },
              { key: 'turns', label: isZh ? '轮次' : 'Turns', align: 'right', minWidth: 5 },
              { key: 'tokens', label: 'Tokens', align: 'right', minWidth: 9 },
              { key: 'hit', label: isZh ? '缓存%' : 'Cache%', align: 'right', minWidth: 7 },
              { key: 'cost', label: isZh ? '费用' : 'Cost', align: 'right', minWidth: 8 },
              { key: 'saved', label: isZh ? '缓存节省' : 'Saved', align: 'right', minWidth: 8 },
            ],
            rows,
            { ascii, color, maxWidth: 104 },
          )
        : styleText(isZh ? '当前范围内无记录。' : 'No entries in selected range.', 'muted', { color }),
    );
  }

  // Speed & Latency Summary
  const sp = ledger.speed;
  if (sp && sp.sampleCount > 0) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '流式输出速率与首字延迟' : 'Streaming Speed & Latency', { ascii, color }));
    const avgTps = sp.avgTps != null ? `${sp.avgTps.toFixed(1)} tok/s` : '—';
    const peakTps = sp.peakTps != null ? `${sp.peakTps.toFixed(1)} tok/s` : '—';
    const ttftP50 = formatDuration(sp.ttftP50Ms, { lang });
    const ttftP90 = formatDuration(sp.ttftP90Ms, { lang });
    lines.push(
      `  ${isZh ? '平均速率' : 'Avg Speed'}: ${styleText(avgTps, 'accent', { color })} · ` +
        `${isZh ? '峰值速率' : 'Peak Speed'}: ${styleText(peakTps, 'cyan', { color })} · ` +
        `TTFT P50/P90: ${ttftP50} / ${ttftP90} · ` +
        `${isZh ? '错误率' : 'Error%'}: ${formatPercent(sp.errorRatePct ?? 0)} · ` +
        `${isZh ? '重试' : 'Retries'}: ${sp.totalRetries ?? 0}`,
    );
  }

  // Optional 52-Week Activity Heatmap
  if (showHeatmap && ledger.heatmap52w) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '52 周 Token 活动热力图' : '52-Week Activity Heatmap', { ascii, color }));
    lines.push(renderHeatmap(ledger.heatmap52w, { ascii, color, maxWeeks: 26, lang }));
  }

  // Optional Account Quota Pace
  if (quota) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '账号配额与消耗节奏' : 'Account Quota Pace', { ascii, color }));
    if (quota.available && Array.isArray(quota.buckets) && quota.buckets.length > 0) {
      lines.push(
        renderTable(
          [
            { key: 'name', label: isZh ? '配额桶' : 'Bucket', align: 'left', minWidth: 14 },
            { key: 'pool', label: isZh ? '池' : 'Pool', align: 'left', minWidth: 6 },
            { key: 'remaining', label: isZh ? '剩余%' : 'Remaining', align: 'right', minWidth: 9 },
            { key: 'pace', label: isZh ? '节奏' : 'Pace', align: 'left', minWidth: 10 },
            { key: 'reset', label: isZh ? '重置倒计时' : 'Resets In', align: 'right', minWidth: 10 },
          ],
          quota.buckets.map((b) => ({
            name: b.name || b.id,
            pool: b.pool || 'unknown',
            remaining: b.remainingFraction != null ? formatPercent(b.remainingFraction * 100) : '—',
            pace: b.paceStatus || 'unknown',
            reset: formatDuration(b.resetInMs, { lang }),
          })),
          { ascii, color, maxWidth: 96 },
        ),
      );
    } else {
      lines.push(
        styleText(
          isZh
            ? `配额信息暂不可用: ${quota.error || '未检测到 agy CLI 登录状态'}`
            : `Account quota unavailable: ${quota.error || 'agy CLI not reachable'}`,
          'muted',
          { color },
        ),
      );
    }
  }

  return lines.join('\n') + '\n';
}

function formatCacheView(snapshot, { lang, color, ascii, flags }) {
  const isZh = lang === 'zh';
  const lines = [];

  if (!snapshot.found) {
    lines.push(renderSectionHeader(isZh ? 'Prompt Cache 取证分析' : 'Prompt-Cache Forensics', { ascii, color }));
    lines.push(
      styleText(
        isZh ? '未发现可分析的 Antigravity 会话。' : 'No Antigravity conversation found.',
        'warn',
        { color },
      ),
    );
    return lines.join('\n') + '\n';
  }

  const cf = snapshot.cache;
  const s = cf.summary ?? {};
  const warmth = cf.warmth ?? {};
  const warmthInfo = WARMTH_META[warmth.status] ?? WARMTH_META.unknown;

  lines.push(
    renderSectionHeader(
      isZh
        ? `Prompt Cache 取证 · ${shortId(snapshot.conversationId)}`
        : `Prompt-Cache Forensics · ${shortId(snapshot.conversationId)}`,
      { ascii, color },
    ),
  );

  lines.push(
    `${styleText(isZh ? '总体命中率:' : 'Overall Hit Rate:', 'bold', { color })} ${styleText(formatPercent(s.overallHitPct), 'ok', { color })}` +
      ` · ${isZh ? '效率评分' : 'Efficiency Score'}: ${formatPercent(s.cacheEfficiencyScore)}` +
      ` · ${isZh ? '实测轮次' : 'Measured Turns'}: ${s.totalMeasuredTurns ?? 0}`,
  );
  lines.push(
    `${isZh ? '缓存节省 Token' : 'Saved (CacheRead)'}: ${styleText(formatTokens(s.totalSavedTokens ?? 0, { lang }), 'ok', { color })}` +
      ` · ${isZh ? '失效浪费 Token' : 'Wasted Tokens'}: ${styleText(formatTokens(s.totalWastedTokens ?? 0, { lang }), (s.totalWastedTokens ?? 0) > 0 ? 'warn' : 'muted', { color })}` +
      ` · ${isZh ? '失效次数' : 'Breaks'}: ${s.breakCount ?? 0} (${isZh ? '可避免' : 'avoidable'}: ${s.avoidableBreakCount ?? 0})`,
  );

  const warmthBar =
    typeof warmth.warmthPct === 'number'
      ? renderProgressBar(warmth.warmthPct, { width: 16, ascii, color })
      : '';
  lines.push(
    `${styleText(isZh ? '缓存温度:' : 'Cache Warmth:', 'bold', { color })} ${styleText(isZh ? warmthInfo.zh : warmthInfo.en, warmthInfo.tone, { color })}` +
      (warmthBar ? ` ${warmthBar}` : '') +
      ` · ${isZh ? '剩余有效' : 'Remaining'}: ${formatDuration(warmth.remainingMs, { lang })}` +
      ` / TTL ${formatDuration(warmth.ttlMs, { lang })}`,
  );

  // Adaptive Learned TTL per Model
  const ttlEntries = Object.entries(cf.perModelTtl ?? {});
  if (ttlEntries.length > 0) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '按模型自适应 TTL 估计' : 'Adaptive Learned TTL per Model', { ascii, color }));
    lines.push(
      renderTable(
        [
          { key: 'family', label: isZh ? '模型族' : 'Model Family', align: 'left', minWidth: 14 },
          { key: 'ttl', label: isZh ? '估计 TTL' : 'Estimated TTL', align: 'right', minWidth: 10 },
          { key: 'confidence', label: isZh ? '来源/置信' : 'Confidence', align: 'left', minWidth: 10 },
          { key: 'samples', label: isZh ? '有效样本' : 'Samples', align: 'right', minWidth: 8 },
          { key: 'prior', label: isZh ? '先验 TTL' : 'Prior TTL', align: 'right', minWidth: 10 },
        ],
        ttlEntries.map(([family, info]) => ({
          family,
          ttl: formatDuration(info.ttlMs, { lang }),
          confidence: info.confidence,
          samples: `${info.sampleCount ?? 0} (${info.effectiveSamples ?? 0})`,
          prior: formatDuration(info.priorTtlMs, { lang }),
        })),
        { ascii, color, maxWidth: 96 },
      ),
    );
  }

  // 7-Cause Breakdown Table (+ any non-zero structural causes)
  lines.push('');
  lines.push(renderSectionHeader(isZh ? '缓存失效根因拆解' : 'Cache Miss Cause Breakdown', { ascii, color }));
  const breakdown = cf.causesBreakdown ?? {};
  const causeKeys = [...PRIMARY_SEVEN_CAUSES];
  for (const k of Object.keys(breakdown)) {
    if (!causeKeys.includes(k) && (breakdown[k]?.count ?? 0) > 0) {
      causeKeys.push(k);
    }
  }
  const causeLabels = CAUSE_LABELS[lang] ?? CAUSE_LABELS.en;
  lines.push(
    renderTable(
      [
        { key: 'cause', label: isZh ? '根因类别' : 'Root Cause', align: 'left', minWidth: 20 },
        { key: 'count', label: isZh ? '次数' : 'Count', align: 'right', minWidth: 6 },
        { key: 'share', label: isZh ? '占比' : 'Share%', align: 'right', minWidth: 7 },
        { key: 'wasted', label: isZh ? '浪费 Token' : 'Wasted Tokens', align: 'right', minWidth: 12 },
      ],
      causeKeys.map((k) => {
        const row = breakdown[k] ?? { count: 0, sharePct: 0, wastedTokens: 0 };
        return {
          cause: causeLabels[k] ?? k,
          count: String(row.count ?? 0),
          share: formatPercent(row.sharePct ?? 0),
          wasted: formatTokens(row.wastedTokens ?? 0, { lang }),
        };
      }),
      { ascii, color, maxWidth: 96 },
    ),
  );

  // Break Events Timeline
  const events = Array.isArray(cf.events) ? cf.events : [];
  if (events.length > 0 || flags.events) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '缓存失效事件时间线' : 'Cache Break Events Timeline', { ascii, color }));
    if (events.length === 0) {
      lines.push(styleText(isZh ? '当前会话未发生显著缓存失效事件。' : 'No cache break events observed in this session.', 'ok', { color }));
    } else {
      const slice = flags.events ? events : events.slice(0, 10);
      lines.push(
        renderTable(
          [
            { key: 'turn', label: isZh ? '轮次' : 'Turn', align: 'right', minWidth: 4 },
            { key: 'cause', label: isZh ? '根因' : 'Cause', align: 'left', minWidth: 14 },
            { key: 'gap', label: isZh ? '间隔' : 'Idle Gap', align: 'right', minWidth: 8 },
            { key: 'hit', label: isZh ? '命中%' : 'Hit%', align: 'right', minWidth: 6 },
            { key: 'wasted', label: isZh ? '浪费' : 'Wasted', align: 'right', minWidth: 8 },
            { key: 'detail', label: isZh ? '说明' : 'Detail', align: 'left', minWidth: 16, maxWidth: 42 },
          ],
          slice.map((ev) => ({
            turn: `#${ev.turnIndex}`,
            cause: causeLabels[ev.cause] ?? ev.cause,
            gap: formatDuration(ev.gapMs, { lang }),
            hit: formatPercent(ev.cacheHitPct),
            wasted: formatTokens(ev.wastedTokens, { lang }),
            detail: ev.causeDetail ?? '',
          })),
          { ascii, color, maxWidth: 112 },
        ),
      );
    }
  }

  // 8-Bucket Empirical Survival Curve Chart
  const curve = Array.isArray(cf.survivalCurve) ? cf.survivalCurve : [];
  if (curve.length > 0) {
    lines.push('');
    lines.push(renderSectionHeader(isZh ? '8 区间经验缓存生存曲线' : '8-Bucket Empirical Cache Survival Curve', { ascii, color }));
    lines.push(
      renderTable(
        [
          { key: 'bucket', label: isZh ? '间隔区间' : 'Gap Bucket', align: 'left', minWidth: 8 },
          { key: 'chart', label: isZh ? '生存率图示' : 'Survival Chart', align: 'left', minWidth: 20 },
          { key: 'rate', label: isZh ? '生存率' : 'Survival%', align: 'right', minWidth: 8 },
          { key: 'counts', label: isZh ? '命中/总计' : 'Hits/Total', align: 'right', minWidth: 10 },
        ],
        curve.map((b) => ({
          bucket: b.label,
          chart:
            b.survivalRatePct !== null
              ? renderProgressBar(b.survivalRatePct, { width: 20, ascii, color })
              : styleText((ascii ? '-' : '░').repeat(20), 'muted', { color }),
          rate: b.survivalRatePct !== null ? formatPercent(b.survivalRatePct) : '—',
          counts: `${b.hits}/${b.total}`,
        })),
        { ascii, color, maxWidth: 88 },
      ),
    );
  }

  return lines.join('\n') + '\n';
}

function formatAuditView(audit, { lang, color, ascii }) {
  const isZh = lang === 'zh';
  const lines = [];
  const cats = audit.categories ?? {};

  lines.push(
    renderSectionHeader(
      isZh ? 'Turn-0 启动税与工作区定制审计' : 'Turn-0 Startup Tax & Workspace Customization Audit',
      { ascii, color },
    ),
  );
  lines.push(
    `${styleText(isZh ? '工作区:' : 'Workspace:', 'bold', { color })} ${audit.workspaceDir ?? '—'} · ${isZh ? '扫描文件数' : 'Files scanned'}: ${audit.totalFilesScanned ?? 0} · ${audit.estimationRule ?? ''}`,
  );
  lines.push(
    `${styleText(isZh ? 'Turn-0 常驻基线:' : 'Turn-0 Always-On Baseline:', 'bold', { color })} ${styleText(formatTokens(audit.totalBaselineTokens ?? 0, { lang }), 'warn', { color })}` +
      ` (${isZh ? '指令' : 'Instructions'}: ${formatTokens(cats.workspaceInstructions ?? 0, { lang })}, ` +
      `${isZh ? '规则' : 'Rules'}: ${formatTokens(cats.rules ?? 0, { lang })}, ` +
      `${isZh ? '技能索引' : 'Skills Index'}: ${formatTokens(cats.skillsIndex ?? 0, { lang })}, ` +
      `MCP: ${formatTokens(cats.mcpSchemas ?? 0, { lang })})`,
  );
  lines.push(
    `${styleText(isZh ? '按需加载池:' : 'On-Demand Pool:', 'bold', { color })} ${styleText(formatTokens(audit.totalOnDemandTokens ?? 0, { lang }), 'cyan', { color })}` +
      ` (${isZh ? '技能正文' : 'Skills Body'}: ${formatTokens(cats.skillsFullBody ?? 0, { lang })})`,
  );
  lines.push('');

  const items = Array.isArray(audit.items) ? audit.items : [];
  if (items.length === 0) {
    lines.push(styleText(isZh ? '未发现工作区或全局 Skills/Rules/MCP 配置文件。' : 'No workspace or global Skills/Rules/MCP items discovered.', 'muted', { color }));
  } else {
    lines.push(
      renderTable(
        [
          { key: 'name', label: isZh ? '名称' : 'Name', align: 'left', minWidth: 12, maxWidth: 26 },
          { key: 'kind', label: isZh ? '类型' : 'Kind', align: 'left', minWidth: 10 },
          { key: 'scope', label: isZh ? '作用域' : 'Scope', align: 'left', minWidth: 8 },
          { key: 'mode', label: isZh ? '加载方式' : 'Loading', align: 'left', minWidth: 9 },
          { key: 'tokens', label: 'Est. Tokens', align: 'right', minWidth: 9 },
          { key: 'relPath', label: isZh ? '路径' : 'Path', align: 'left', minWidth: 14, maxWidth: 34 },
        ],
        items.map((item) => ({
          name: item.name,
          kind: item.kind,
          scope: item.scope,
          mode: item.alwaysOn
            ? styleText(isZh ? '常驻 Turn-0' : 'Always-On', 'warn', { color })
            : styleText(isZh ? '按需加载' : 'On-Demand', 'ok', { color }),
          tokens: formatTokens(item.estimatedTokens ?? 0, { lang }),
          relPath: item.relativePath ?? '',
        })),
        { ascii, color, maxWidth: 112 },
      ),
    );
  }

  const warnings = Array.isArray(audit.warnings) ? audit.warnings : [];
  if (warnings.length > 0) {
    lines.push('');
    lines.push(styleText(isZh ? '优化告警与建议:' : 'Actionable Warnings:', 'bold', { color }));
    const mark = ascii ? '[!]' : '⚠';
    for (const w of warnings) {
      lines.push(`  ${styleText(mark, 'warn', { color })} ${w}`);
    }
  }

  return lines.join('\n') + '\n';
}

function buildExportMarkdown({ scope, session, usage, lang, currency }) {
  const isZh = lang === 'zh';
  const sections = [];

  if (usage) {
    sections.push(toMarkdownReport(usage, { lang, currency }).trimEnd());
  }

  if (session) {
    if (!usage) {
      // Build standalone markdown report for session scope using toMarkdownReport on session totals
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

  // Default CSV export for usage/all: bySession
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

/**
 * Main CLI execution entrypoint. Never invokes `process.exit()`.
 *
 * @param {string[]} [argv=[]]
 * @param {{
 *   stdout?: { write: (s: string) => unknown },
 *   stderr?: { write: (s: string) => unknown },
 *   stdin?: NodeJS.ReadableStream,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   nowMs?: number,
 *   runner?: (cmd: string, args: string[], opts?: Record<string, any>) => Promise<any> | any,
 * }} [io]
 * @returns {Promise<number>} Exit code (`0` = ok, `1` = runtime/health error, `2` = usage/validation error)
 */
export async function runCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const effectiveEnv = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const nowMs =
    typeof io.nowMs === 'number' && Number.isFinite(io.nowMs) ? io.nowMs : Date.now();

  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    writeStream(stderr, `Error: ${parsed.error}\n`);
    return parsed.exitCode || 2;
  }

  const { subcommand, positionals, flags, lang, currency } = parsed;
  const isZh = lang === 'zh';
  const ascii = Boolean(flags.ascii);
  const noColorEnv =
    typeof effectiveEnv?.NO_COLOR === 'string' && effectiveEnv.NO_COLOR.length > 0;
  const color = !flags['no-color'] && !noColorEnv;

  if (flags.version) {
    if (flags.json) {
      writeStream(stdout, toJsonExport({ name: 'agy-ctx', version: CLI_VERSION }) + '\n');
    } else {
      writeStream(stdout, `agy-ctx v${CLI_VERSION}\n`);
    }
    return 0;
  }

  if (flags.help || subcommand === null) {
    writeStream(stdout, renderHelp(subcommand, { lang }));
    return 0;
  }

  const discoveryOpts = buildDiscoveryOptions(flags, io);

  try {
    switch (subcommand) {
      case 'context': {
        const snapshot = await loadSessionSnapshot({
          ...discoveryOpts,
          conversationId: flags.session,
          workspaceDir: flags.workspace,
          currency,
          includeSubagents: true,
          includeStartupTax: Boolean(flags.workspace),
          nowMs,
        });

        if (flags.json) {
          writeStream(stdout, toJsonExport(snapshot) + '\n');
          return 0;
        }

        writeStream(stdout, formatContextView(snapshot, { lang, color, ascii, flags }));
        return 0;
      }

      case 'usage': {
        const range = typeof flags.range === 'string' ? flags.range.trim().toLowerCase() : 'all';
        if (!VALID_RANGES.has(range)) {
          writeStream(
            stderr,
            `Error: Invalid --range "${flags.range}". Expected one of: ${[...VALID_RANGES].join(', ')}.\n`,
          );
          return 2;
        }
        const by = typeof flags.by === 'string' ? flags.by.trim().toLowerCase() : 'model';
        if (!VALID_USAGE_BY.has(by)) {
          writeStream(
            stderr,
            `Error: Invalid --by "${flags.by}". Expected one of: ${[...VALID_USAGE_BY].join(', ')}.\n`,
          );
          return 2;
        }

        const ledger = await buildUsageLedger({
          ...discoveryOpts,
          range,
          since: flags.since,
          until: flags.until,
          model: flags.model,
          workspace: flags.workspace,
          source: flags.source,
          currency,
          cacheDir: flags['cache-dir'],
          nowMs,
        });

        let quota = null;
        if (flags.quota) {
          quota = await readAccountQuota({
            ...(io.runner ? { runner: io.runner } : {}),
            nowMs,
          });
        }

        if (flags.json) {
          const payload = quota ? { ...ledger, quota } : ledger;
          writeStream(stdout, toJsonExport(payload) + '\n');
          return 0;
        }

        writeStream(
          stdout,
          formatUsageView(ledger, {
            lang,
            currency,
            color,
            ascii,
            by,
            showHeatmap: Boolean(flags.heatmap),
            quota,
          }),
        );
        return 0;
      }

      case 'cache': {
        let cacheOptions;
        if (flags['ttl-override'] !== undefined) {
          const sec = Number(flags['ttl-override']);
          if (!Number.isFinite(sec) || sec <= 0) {
            writeStream(
              stderr,
              `Error: Invalid --ttl-override "${flags['ttl-override']}". Expected a positive number of seconds.\n`,
            );
            return 2;
          }
          cacheOptions = { ttlOverrideMs: Math.round(sec * 1_000) };
        }

        const snapshot = await loadSessionSnapshot({
          ...discoveryOpts,
          conversationId: flags.session,
          currency,
          includeSubagents: false,
          cacheOptions,
          nowMs,
        });

        if (flags.json) {
          writeStream(
            stdout,
            toJsonExport({
              found: snapshot.found,
              conversationId: snapshot.conversationId,
              generatedAtMs: snapshot.generatedAtMs,
              cache: snapshot.cache,
            }) + '\n',
          );
          return 0;
        }

        writeStream(stdout, formatCacheView(snapshot, { lang, color, ascii, flags }));
        return 0;
      }

      case 'audit': {
        const target = (positionals[0] ?? 'skills').toLowerCase();
        if (!VALID_AUDIT_TARGETS.has(target)) {
          writeStream(
            stderr,
            `Error: Unknown audit target "${positionals[0]}". Expected "skills" or "startup".\n`,
          );
          return 2;
        }

        const workspaceDir = flags.workspace ? path.resolve(flags.workspace) : cwd;
        const audit = auditStartupTax(workspaceDir, {
          ...(discoveryOpts.homeDir ? { homeDir: discoveryOpts.homeDir } : {}),
          ...(discoveryOpts.env ? { env: discoveryOpts.env } : {}),
        });

        if (flags.json) {
          writeStream(stdout, toJsonExport({ target, ...audit }) + '\n');
          return 0;
        }

        writeStream(stdout, formatAuditView(audit, { lang, color, ascii }));
        return 0;
      }

      case 'statusline': {
        const linesOpt = typeof flags.lines === 'string' ? flags.lines.trim().toLowerCase() : 'auto';
        if (!VALID_STATUSLINE_LINES.has(linesOpt)) {
          writeStream(stderr, `Error: Invalid --lines "${flags.lines}". Expected auto, 1, or 2.\n`);
          return 2;
        }
        const styleOpt = typeof flags.style === 'string' ? flags.style.trim().toLowerCase() : 'pills';
        if (!VALID_STATUSLINE_STYLES.has(styleOpt)) {
          writeStream(
            stderr,
            `Error: Invalid --style "${flags.style}". Expected pills, lines, or classic.\n`,
          );
          return 2;
        }
        let widthOpt;
        if (flags.width !== undefined) {
          widthOpt = parseIntegerFlag(flags.width, { min: 20, max: 1000 });
          if (widthOpt === null) {
            writeStream(stderr, `Error: Invalid --width "${flags.width}". Expected integer >= 20.\n`);
            return 2;
          }
        }

        const mod = await import('./statusline.mjs');
        const result = await mod.runStatuslineCli(
          {
            ...discoveryOpts,
            lines: linesOpt,
            style: styleOpt,
            width: widthOpt,
            live: Boolean(flags.live),
            session: flags.session,
            lang,
            currency,
            ascii,
            color,
            json: Boolean(flags.json),
            nowMs,
          },
          { ...io, stdout, stderr, env: effectiveEnv, cwd },
        );
        return typeof result === 'number' ? result : 0;
      }

      case 'tui': {
        let widthOpt;
        if (flags.width !== undefined) {
          widthOpt = parseIntegerFlag(flags.width, { min: 40, max: 1000 });
          if (widthOpt === null) {
            writeStream(stderr, `Error: Invalid --width "${flags.width}". Expected integer >= 40.\n`);
            return 2;
          }
        }
        let heightOpt;
        if (flags.height !== undefined) {
          heightOpt = parseIntegerFlag(flags.height, { min: 10, max: 500 });
          if (heightOpt === null) {
            writeStream(stderr, `Error: Invalid --height "${flags.height}". Expected integer >= 10.\n`);
            return 2;
          }
        }
        const range = typeof flags.range === 'string' ? flags.range.trim().toLowerCase() : 'all';
        if (!VALID_RANGES.has(range)) {
          writeStream(
            stderr,
            `Error: Invalid --range "${flags.range}". Expected one of: ${[...VALID_RANGES].join(', ')}.\n`,
          );
          return 2;
        }

        const mod = await import('./tui.mjs');
        const result = await mod.runTui(
          {
            ...discoveryOpts,
            session: flags.session,
            range,
            once: Boolean(flags.once),
            width: widthOpt,
            height: heightOpt,
            lang,
            currency,
            ascii,
            color,
            nowMs,
          },
          { ...io, stdout, stderr, env: effectiveEnv, cwd },
        );
        return typeof result === 'number' ? result : 0;
      }

      case 'serve': {
        const host = typeof flags.host === 'string' && flags.host.trim() ? flags.host.trim() : '127.0.0.1';
        if (!isLoopbackHost(host)) {
          const msg = isZh
            ? `安全拒绝: --host "${host}" 非本地回环地址。agy-ctx serve 仅允许绑定 127.0.0.1、localhost 或 ::1。`
            : `Security error: --host "${host}" is not a loopback address. \`agy-ctx serve\` strictly allows 127.0.0.1, localhost, or ::1 only.`;
          writeStream(stderr, `${msg}\n`);
          return 2;
        }

        let port = 3847;
        if (flags.port !== undefined) {
          const parsedPort = parseIntegerFlag(flags.port, { min: 0, max: 65535 });
          if (parsedPort === null) {
            writeStream(stderr, `Error: Invalid --port "${flags.port}". Expected integer 0..65535.\n`);
            return 2;
          }
          port = parsedPort;
        }

        let serverMod;
        try {
          serverMod = await import('../../sidecars/monitor/server.mjs');
        } catch (err) {
          writeStream(
            stderr,
            `Error: Monitor sidecar server module is unavailable (${err instanceof Error ? err.message : String(err)}).\n`,
          );
          return 1;
        }

        const starter =
          serverMod.startMonitorServer ??
          serverMod.startServer ??
          serverMod.runMonitorServer ??
          serverMod.default;
        if (typeof starter !== 'function') {
          writeStream(stderr, 'Error: Monitor sidecar server module does not export a start function.\n');
          return 1;
        }

        const res = await starter(
          {
            ...discoveryOpts,
            host,
            port,
            open: Boolean(flags.open),
            lang,
            currency,
          },
          { ...io, stdout, stderr, env: effectiveEnv, cwd },
        );
        return typeof res === 'number' ? res : 0;
      }

      case 'export': {
        const format = typeof flags.format === 'string' ? flags.format.trim().toLowerCase() : 'json';
        if (!VALID_EXPORT_FORMATS.has(format)) {
          writeStream(
            stderr,
            `Error: Invalid --format "${flags.format}". Expected json, csv, or md.\n`,
          );
          return 2;
        }
        const scope = typeof flags.scope === 'string' ? flags.scope.trim().toLowerCase() : 'all';
        if (!VALID_EXPORT_SCOPES.has(scope)) {
          writeStream(
            stderr,
            `Error: Invalid --scope "${flags.scope}". Expected session, usage, or all.\n`,
          );
          return 2;
        }
        const range = typeof flags.range === 'string' ? flags.range.trim().toLowerCase() : 'all';
        if (!VALID_RANGES.has(range)) {
          writeStream(
            stderr,
            `Error: Invalid --range "${flags.range}". Expected one of: ${[...VALID_RANGES].join(', ')}.\n`,
          );
          return 2;
        }
        const by = flags.by ? String(flags.by).trim().toLowerCase() : undefined;
        if (by !== undefined && !VALID_USAGE_BY.has(by)) {
          writeStream(
            stderr,
            `Error: Invalid --by "${flags.by}". Expected one of: ${[...VALID_USAGE_BY].join(', ')}.\n`,
          );
          return 2;
        }

        let session = null;
        let usage = null;
        if (scope === 'session' || scope === 'all') {
          session = await loadSessionSnapshot({
            ...discoveryOpts,
            conversationId: flags.session,
            currency,
            includeSubagents: true,
            nowMs,
          });
        }
        if (scope === 'usage' || scope === 'all') {
          usage = await buildUsageLedger({
            ...discoveryOpts,
            range,
            conversationId: flags.session,
            currency,
            nowMs,
          });
        }

        let outputText;
        if (format === 'json') {
          const payload =
            scope === 'session'
              ? session
              : scope === 'usage'
                ? usage
                : { generatedAtMs: nowMs, scope: 'all', range, currency, session, usage };
          outputText = toJsonExport(payload, { pretty: true }) + '\n';
        } else if (format === 'csv') {
          outputText = buildExportCsv({ scope, session, usage, by });
        } else {
          outputText = buildExportMarkdown({ scope, session, usage, lang, currency });
        }

        if (typeof flags.out === 'string' && flags.out.trim()) {
          const outPath = path.resolve(cwd, flags.out.trim());
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, outputText, 'utf8');
          const bytes = Buffer.byteLength(outputText, 'utf8');
          if (flags.json) {
            writeStream(
              stdout,
              toJsonExport({ ok: true, outPath, format, scope, bytes }) + '\n',
            );
          } else {
            const msg = isZh
              ? `已导出 (${format.toUpperCase()}, ${scope}, ${bytes} 字节) -> ${outPath}`
              : `Exported (${format.toUpperCase()}, ${scope}, ${bytes} bytes) -> ${outPath}`;
            writeStream(stdout, `${msg}\n`);
          }
          return 0;
        }

        writeStream(stdout, outputText);
        return 0;
      }

      case 'handoff': {
        const actionRaw = (positionals[0] || 'create').trim().toLowerCase();
        if (actionRaw !== 'create' && actionRaw !== 'anchor') {
          writeStream(
            stderr,
            isZh
              ? `Error: 无效的 handoff 动作 "${positionals[0]}"，期望 "create" 或 "anchor"。\n`
              : `Error: Invalid handoff action "${positionals[0]}". Expected "create" or "anchor".\n`,
          );
          return 2;
        }

        const anchorOnly = actionRaw === 'anchor' || Boolean(flags['anchor-only']);
        let promptText = typeof flags.prompt === 'string' ? flags.prompt : '';

        if (!promptText && typeof flags['prompt-file'] === 'string' && flags['prompt-file'].trim()) {
          const promptFilePath = path.resolve(cwd, flags['prompt-file'].trim());
          if (!fs.existsSync(promptFilePath)) {
            writeStream(
              stderr,
              isZh
                ? `Error: 找不到交接提示词文件 "${promptFilePath}"。\n`
                : `Error: Handoff prompt file not found: "${promptFilePath}".\n`,
            );
            return 2;
          }
          promptText = fs.readFileSync(promptFilePath, 'utf8');
        } else if (!promptText && (flags.stdin || (io.stdin && !io.stdin.isTTY))) {
          const chunks = [];
          for await (const chunk of io.stdin) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          }
          promptText = Buffer.concat(chunks).toString('utf8');
        }

        if (!promptText.trim()) {
          writeStream(
            stderr,
            isZh
              ? 'Error: 交接提示词为空。请通过 --prompt、--prompt-file 或 --stdin 提供正文。\n'
              : 'Error: Handoff prompt is empty. Provide --prompt, --prompt-file, or --stdin.\n',
          );
          return 2;
        }

        const handoffCfg = loadHandoffConfig(effectiveEnv);
        const sourceSessionId =
          (typeof flags.session === 'string' && flags.session.trim()) ||
          effectiveEnv?.ANTIGRAVITY_CONVERSATION_ID ||
          undefined;

        let snapshot = null;
        try {
          snapshot = await loadSessionSnapshot({
            ...discoveryOpts,
            conversationId: sourceSessionId,
            includeSubagents: false,
            includeStartupTax: false,
            includeQuota: false,
            nowMs,
          });
        } catch {
          snapshot = null;
        }

        const workspaceDir =
          (typeof flags.workspace === 'string' && flags.workspace.trim()) ||
          snapshot?.workspaceDir ||
          cwd;

        const writeWorkspaceFile = flags['workspace-file']
          ? true
          : handoffCfg.writeWorkspaceHandoffFile;
        const writeScratchAnchor = flags['no-scratch'] ? false : handoffCfg.writeScratchAnchor;
        const archiveSource = flags['keep-source']
          ? false
          : flags['archive-source']
            ? true
            : handoffCfg.postHandoffOldSession === 'archive';
        const inheritAutoMode =
          typeof flags['inherit-auto'] === 'string' && flags['inherit-auto'].trim()
            ? flags['inherit-auto'].trim().toLowerCase()
            : null;
        const inheritChainHops =
          flags['chain-hops-left'] !== undefined ? Number(flags['chain-hops-left']) : 0;

        const result = await createHandoffConversation({
          prompt: promptText,
          title: flags.title,
          model: flags.model,
          tags: Array.isArray(flags.tag) && flags.tag.length > 0 ? flags.tag : undefined,
          projectId: flags['project-id'],
          environmentId: flags['environment-id'],
          sourceConversationId: sourceSessionId,
          artifactDir: flags['artifact-dir'],
          workspaceDir,
          writeScratchAnchor,
          writeWorkspaceFile,
          workspaceFilename: flags['workspace-filename'] || handoffCfg.workspaceHandoffFilename,
          archiveSource,
          inheritAutoMode,
          inheritChainHops,
          anchorOnly,
          dryRun: Boolean(flags['dry-run']),
          force: Boolean(flags.force),
          config: handoffCfg,
          snapshot,
          env: effectiveEnv,
          nowMs,
          transport: io.handoffTransport,
        });

        if (flags.json) {
          writeStream(stdout, toJsonExport(result) + '\n');
          return result.ok ? 0 : 1;
        }

        const lines = [];
        if (result.dryRun) {
          lines.push(
            isZh
              ? `[DRY-RUN] Clean Handoff 预览 (${result.anchorOnly ? '仅落盘锚点' : '创建新对话'})`
              : `[DRY-RUN] Clean Handoff preview (${result.anchorOnly ? 'anchor-only' : 'create conversation'})`,
          );
          lines.push(`  Title:   ${result.title}`);
          lines.push(`  Model:   ${result.model}${result.detectedModel ? ` (detected: ${result.detectedModel})` : ''}`);
          if (result.projectId) lines.push(`  Project: ${result.projectId}`);
          if (result.scratchPath) lines.push(`  Scratch: ${result.scratchPath}`);
          if (result.workspacePath) lines.push(`  Workspace File: ${result.workspacePath}`);
        } else if (result.ok) {
          lines.push(
            result.created
              ? isZh
                ? `已创建新对话: ${result.conversationId} (${result.conversationLink})`
                : `Created new conversation: ${result.conversationId} (${result.conversationLink})`
              : isZh
                ? '已保存 Clean Handoff 锚点文件。'
                : 'Saved Clean Handoff anchor file.',
          );
          lines.push(`  Title:   ${result.title}`);
          lines.push(`  Model:   ${result.model}`);
          if (result.sourceArchived) {
            lines.push(
              isZh
                ? '  旧会话:  已自动归档隐藏 (archived: true, tag: handed-off)'
                : '  Source:  archived (hidden from active list, reversible)',
            );
          }
          if (result.scratchPath) lines.push(`  Scratch: ${result.scratchPath}`);
          if (result.workspacePath) lines.push(`  Workspace File: ${result.workspacePath}`);
        } else {
          lines.push(`Error (${result.code || 'HANDOFF_FAILED'}): ${result.error}`);
          if (result.scratchPath) lines.push(`  Saved Anchor: ${result.scratchPath}`);
          if (result.workspacePath) lines.push(`  Workspace File: ${result.workspacePath}`);
          if (result.fallbackHint) lines.push(`  Hint: ${result.fallbackHint}`);
        }
        writeStream(result.ok ? stdout : stderr, `${lines.join('\n')}\n`);
        return result.ok ? 0 : 1;
      }

      case 'doctor': {
        const report = await runDoctor({
          ...discoveryOpts,
          checkQuota: Boolean(flags['check-quota']),
          runner: io.runner,
          nowMs,
        });

        if (flags.json) {
          writeStream(stdout, toJsonExport(report) + '\n');
        } else {
          writeStream(stdout, formatDoctorReport(report, { lang, color, ascii }));
        }
        return report.ok ? 0 : 1;
      }

      case 'install':
      case 'uninstall': {
        let installMod;
        try {
          installMod = await import('../../scripts/install.mjs');
        } catch (err) {
          writeStream(
            stderr,
            `Error: Lifecycle installer script is unavailable (${err instanceof Error ? err.message : String(err)}).\n`,
          );
          return 1;
        }

        const handler =
          installMod.runInstallCli ??
          (subcommand === 'install' ? installMod.install : installMod.uninstall) ??
          installMod.default;
        if (typeof handler !== 'function') {
          writeStream(stderr, `Error: scripts/install.mjs does not export a handler for "${subcommand}".\n`);
          return 1;
        }

        const res = await handler(
          {
            action: subcommand,
            ...discoveryOpts,
            statusline: Boolean(flags.statusline),
            plugin: Boolean(flags.plugin),
            withMcp: Boolean(flags['with-mcp']),
            dryRun: Boolean(flags['dry-run']),
            force: Boolean(flags.force),
            yes: Boolean(flags.yes),
            scope: flags.scope,
            all: Boolean(flags.all),
            lang,
            json: Boolean(flags.json),
          },
          { ...io, stdout, stderr, env: effectiveEnv, cwd },
        );
        return typeof res === 'number' ? res : 0;
      }

      default: {
        writeStream(stderr, `Error: Unknown subcommand "${subcommand}".\n`);
        return 2;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeStream(stderr, `Error: ${msg}\n`);
    return 1;
  }
}
