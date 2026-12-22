/**
 * Adaptive `/statusline` Engine for `agy-ctx`.
 * Strictly conforms to the Antigravity `/statusline` stdin JSON contract:
 *   - Pure stdin render fast-path (< 30ms cold start; lazy-loads core snapshot only on `--live`).
 *   - Strict privacy red line: strips `session_id`, `conversation_id`, `transcript_path`, `email`
 *     immediately upon parse and never logs, persists, or renders them.
 *   - Exact ANSI-stripped + CJK double-width visual-width enforcement (never wraps).
 *   - 3 visual styles (`pills`, `lines`, `classic`), adaptive 1-2 line layout, strict ASCII fallback,
 *     bilingual `en`/`zh`, `NO_COLOR`, and multi-currency conversion.
 *
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { formatCurrency, formatDuration, formatPercent, formatTokens } from '../core/formatters.mjs';
import { resolveEffectiveContextBudget, resolveModelInfo } from '../core/models.mjs';
import { convertCurrency } from '../core/pricing.mjs';

export const STATUSLINE_STYLES = Object.freeze(['pills', 'lines', 'classic']);

const DEFAULT_TERMINAL_WIDTH = 100;
const MIN_TERMINAL_WIDTH = 10;
const TWO_LINE_MIN_WIDTH = 80;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const DEFAULT_STDIN_TIMEOUT_MS = 1500;

const SENSITIVE_KEYS = new Set([
  'session_id',
  'sessionid',
  'conversation_id',
  'conversationid',
  'transcript_path',
  'transcriptpath',
  'email',
  'user_email',
  'useremail',
  'account_email',
  'accountemail',
]);

const ASCII_CURRENCY_SYMBOLS = Object.freeze({
  USD: '$',
  CNY: 'CNY ',
  EUR: 'EUR ',
  GBP: 'GBP ',
  JPY: 'JPY ',
  HKD: 'HK$',
  TWD: 'NT$',
  KRW: 'KRW ',
  SGD: 'S$',
  AUD: 'A$',
  CAD: 'C$',
});

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

const I18N = Object.freeze({
  en: Object.freeze({
    noModel: 'No Model',
    noModelShort: 'Model?',
    ctx: 'Ctx',
    cache: 'Cache',
    cacheShort: 'C',
    quota: 'Quota',
    wk: 'wk',
    subagents: (n) => (n === 1 ? '1 sub' : `${n} subs`),
    subagentsShort: (n) => `sub:${n}`,
    tasks: (n) => (n === 1 ? '1 task' : `${n} tasks`),
    tasksShort: (n) => `bg:${n}`,
    confirm: 'CONFIRM!',
    confirmShort: 'CONF!',
    sandbox: 'sandbox',
    sandboxNet: 'sandbox:net',
    sandboxOffline: 'sandbox:off',
    sandboxShort: 'sbx',
    cycleModes: Object.freeze({
      plan: 'plan',
      auto: 'auto',
      'accept-edits': 'edits',
    }),
    states: Object.freeze({
      working: 'working',
      tool_use: 'tool_use',
      reviewing: 'reviewing',
      authenticating: 'auth',
      initializing: 'init',
      error: 'error',
      idle: 'idle',
    }),
    statesShort: Object.freeze({
      working: 'work',
      tool_use: 'tool',
      reviewing: 'rev',
      authenticating: 'auth',
      initializing: 'init',
      error: 'err',
      idle: 'idle',
    }),
  }),
  zh: Object.freeze({
    noModel: '待选模型',
    noModelShort: '无模型',
    ctx: '上下文',
    cache: '缓存',
    cacheShort: '缓',
    quota: '配额',
    wk: '周',
    subagents: (n) => `${n}子代理`,
    subagentsShort: (n) => `子:${n}`,
    tasks: (n) => `${n}任务`,
    tasksShort: (n) => `任:${n}`,
    confirm: '待确认!',
    confirmShort: '确认!',
    sandbox: '沙箱',
    sandboxNet: '沙箱:联网',
    sandboxOffline: '沙箱:离线',
    sandboxShort: '沙箱',
    cycleModes: Object.freeze({
      plan: '规划',
      auto: '自动',
      'accept-edits': '改写',
    }),
    states: Object.freeze({
      working: '运行中',
      tool_use: '调工具',
      reviewing: '审查中',
      authenticating: '认证中',
      initializing: '初始化',
      error: '错误',
      idle: '空闲',
    }),
    statesShort: Object.freeze({
      working: '运行',
      tool_use: '工具',
      reviewing: '审查',
      authenticating: '认证',
      initializing: '初始',
      error: '错误',
      idle: '空闲',
    }),
  }),
});

// ---------------------------------------------------------------------------
// ANSI Stripping & Exact Visual-Width Measurement (CJK / Grapheme Aware)
// ---------------------------------------------------------------------------

// Matches CSI, OSC, DCS/APC/PM/SOS, and 2-byte ESC sequences.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /(?:\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]|\x1B[@-Z\\-_])/g;
const PRINTABLE_ASCII_ONLY = /^[\x20-\x7E]*$/;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_RE = /\p{Regional_Indicator}/u;
const COMBINING_MARK_RE = /^\p{Mark}$/u;

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

/**
 * Strips all ANSI escape sequences (SGR, CSI, OSC) from a string.
 * @param {unknown} str
 * @returns {string}
 */
export function stripAnsi(str) {
  if (str == null) return '';
  const text = typeof str === 'string' ? str : String(str);
  if (!text.includes('\x1B')) return text;
  return text.replace(ANSI_PATTERN, '');
}

/**
 * Determines whether a Unicode code point occupies 2 terminal columns
 * (East Asian Wide / Fullwidth).
 * @param {number} cp
 * @returns {boolean}
 */
function isEastAsianWideCodePoint(cp) {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo init. consonants
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals .. CJK Symbols
    (cp >= 0x3040 && cp <= 0x3247) || // Hiragana, Katakana, Bopomofo, Enclosed CJK
    (cp >= 0x3250 && cp <= 0x4dbf) || // CJK Ext A
    (cp >= 0x4e00 && cp <= 0xa4c6) || // CJK Unified Ideographs + Yi
    (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6b) || // CJK Compatibility Forms & Small Forms
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII / Punctuation
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbols
    (cp >= 0x1b000 && cp <= 0x1b001) || // Kana Supplement
    (cp >= 0x1f200 && cp <= 0x1f251) || // Enclosed Ideographic Supplement
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Extensions B..G
  );
}

/**
 * Determines whether a single code point has zero visual width in terminals.
 * @param {number} cp
 * @param {string} ch
 * @returns {boolean}
 */
function isZeroWidthCodePoint(cp, ch) {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  if (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0x00ad
  ) {
    return true;
  }
  return COMBINING_MARK_RE.test(ch);
}

/**
 * Computes the visual column width of a single grapheme cluster.
 * @param {string} grapheme
 * @returns {number}
 */
function graphemeWidth(grapheme) {
  if (!grapheme) return 0;

  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return 0;
  }

  // Emoji / pictographs / keycaps / flag pairs render double-width in terminals
  if (grapheme.includes('\u20e3')) return 2;
  if (REGIONAL_INDICATOR_RE.test(grapheme)) return 2;
  if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme)) {
    // Explicit text presentation selector (U+FE0E) narrows non-wide symbols
    if (grapheme.includes('\uFE0E')) return 1;
    return 2;
  }

  // Find primary visible code point in cluster
  for (const ch of grapheme) {
    const cp = ch.codePointAt(0);
    if (cp == null) continue;
    if (isZeroWidthCodePoint(cp, ch)) continue;
    return isEastAsianWideCodePoint(cp) ? 2 : 1;
  }

  return 0;
}

/**
 * Iterates grapheme clusters of a plain (ANSI-stripped) string.
 * @param {string} clean
 * @returns {string[]}
 */
function splitGraphemes(clean) {
  if (!clean) return [];
  if (PRINTABLE_ASCII_ONLY.test(clean)) {
    return clean.split('');
  }
  if (graphemeSegmenter) {
    const out = [];
    for (const seg of graphemeSegmenter.segment(clean)) {
      out.push(seg.segment);
    }
    return out;
  }
  return Array.from(clean);
}

/**
 * Measures the exact terminal column width of a string (ANSI-stripped, CJK & emoji double-width aware).
 * @param {unknown} str
 * @returns {number}
 */
export function measureVisualWidth(str) {
  const clean = stripAnsi(str);
  if (!clean) return 0;
  if (PRINTABLE_ASCII_ONLY.test(clean)) return clean.length;

  let width = 0;
  if (graphemeSegmenter) {
    for (const { segment } of graphemeSegmenter.segment(clean)) {
      width += graphemeWidth(segment);
    }
  } else {
    for (const ch of clean) {
      width += graphemeWidth(ch);
    }
  }
  return width;
}

/**
 * Truncates a plain string so its visual width is `<= maxWidth`, appending `ellipsis` when truncated.
 * Never splits surrogate pairs, combining marks, or double-width CJK characters.
 * @param {string} plain
 * @param {number} maxWidth
 * @param {string} [ellipsis='...']
 * @returns {string}
 */
function truncatePlainToWidth(plain, maxWidth, ellipsis = '...') {
  const target = Math.max(0, Math.floor(maxWidth));
  if (target === 0) return '';
  if (measureVisualWidth(plain) <= target) return plain;

  const ellWidth = measureVisualWidth(ellipsis);
  if (target <= ellWidth) {
    // Fit as many graphemes from the string itself without ellipsis
    let acc = '';
    let w = 0;
    for (const g of splitGraphemes(plain)) {
      const gw = graphemeWidth(g);
      if (w + gw > target) break;
      acc += g;
      w += gw;
    }
    return acc;
  }

  const budget = target - ellWidth;
  let acc = '';
  let w = 0;
  for (const g of splitGraphemes(plain)) {
    const gw = graphemeWidth(g);
    if (w + gw > budget) break;
    acc += g;
    w += gw;
  }
  return acc + ellipsis;
}

/**
 * Hard safety-net truncation preserving ANSI escape sequences and ensuring
 * `measureVisualWidth(result) <= maxWidth`.
 * @param {string} str
 * @param {number} maxWidth
 * @param {boolean} noColor
 * @returns {string}
 */
function hardClampAnsiLine(str, maxWidth, noColor) {
  const target = Math.max(0, Math.floor(maxWidth));
  if (measureVisualWidth(str) <= target) return str;
  if (target === 0) return '';

  // Tokenize into ANSI sequences and plain runs
  const parts = [];
  let lastIdx = 0;
  ANSI_PATTERN.lastIndex = 0;
  let match;
  while ((match = ANSI_PATTERN.exec(str)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ isAnsi: false, text: str.slice(lastIdx, match.index) });
    }
    parts.push({ isAnsi: true, text: match[0] });
    lastIdx = ANSI_PATTERN.lastIndex;
  }
  if (lastIdx < str.length) {
    parts.push({ isAnsi: false, text: str.slice(lastIdx) });
  }

  let out = '';
  let used = 0;
  let sawAnsi = false;

  for (const part of parts) {
    if (part.isAnsi) {
      if (!noColor) {
        out += part.text;
        sawAnsi = true;
      }
      continue;
    }
    for (const g of splitGraphemes(part.text)) {
      const gw = graphemeWidth(g);
      if (used + gw > target) {
        if (sawAnsi && !noColor) out += '\x1b[0m';
        return out;
      }
      out += g;
      used += gw;
    }
  }

  if (sawAnsi && !noColor && !out.endsWith('\x1b[0m')) {
    out += '\x1b[0m';
  }
  return out;
}

/**
 * Converts a plain string into strictly printable ASCII (`0x20..0x7E`).
 * Used exclusively when `--ascii` (or `AGY_CTX_ASCII=1`) is enabled.
 * @param {string} str
 * @returns {string}
 */
function toStrictAsciiPlain(str) {
  if (!str) return '';
  if (PRINTABLE_ASCII_ONLY.test(str)) return str;

  const replaced = str
    .replace(/[—–]/g, '-')
    .replace(/[·•]/g, '|')
    .replace(/…/g, '...')
    .replace(/[│┃]/g, '|')
    .replace(/‹/g, '<')
    .replace(/›/g, '>')
    .replace(/¥/g, 'CNY ')
    .replace(/€/g, 'EUR ')
    .replace(/£/g, 'GBP ')
    .replace(/₩/g, 'KRW ');

  let out = '';
  for (let i = 0; i < replaced.length; i++) {
    const code = replaced.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += replaced[i];
    }
  }
  return out;
}

/**
 * Ensures any non-ANSI characters in a rendered line are strictly printable ASCII (`0x20..0x7E`).
 * @param {string} line
 * @returns {string}
 */
function enforceStrictAsciiLine(line) {
  if (!line.includes('\x1B')) {
    return toStrictAsciiPlain(line);
  }
  let out = '';
  let lastIdx = 0;
  ANSI_PATTERN.lastIndex = 0;
  let match;
  while ((match = ANSI_PATTERN.exec(line)) !== null) {
    if (match.index > lastIdx) {
      out += toStrictAsciiPlain(line.slice(lastIdx, match.index));
    }
    out += match[0];
    lastIdx = ANSI_PATTERN.lastIndex;
  }
  if (lastIdx < line.length) {
    out += toStrictAsciiPlain(line.slice(lastIdx));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Privacy-First Input Sanitizer & Parser
// ---------------------------------------------------------------------------

/**
 * Recursively clones plain JSON structures while stripping all sensitive host keys
 * (`session_id`, `conversation_id`, `transcript_path`, `email`, and camelCase equivalents).
 * @param {unknown} value
 * @param {number} [depth=0]
 * @returns {unknown}
 */
function sanitizeDeep(value, depth = 0) {
  if (depth > 16 || value == null) return value;
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item, depth + 1));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (
      SENSITIVE_KEYS.has(lower) ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      continue;
    }
    out[key] = sanitizeDeep(val, depth + 1);
  }
  return out;
}

/**
 * Safely parses raw Antigravity `/statusline` stdin JSON (or pre-parsed object) into a
 * privacy-sanitized object. Immediately strips `session_id`, `conversation_id`,
 * `transcript_path`, and `email`. Never throws on empty, null, partial, or malformed input.
 *
 * @param {string | Record<string, unknown> | null | undefined} rawText
 * @returns {Record<string, any>}
 */
export function parseStatuslineInput(rawText) {
  if (rawText == null) return {};

  let parsed = null;
  if (typeof rawText === 'string') {
    const trimmed = rawText.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  } else if (typeof rawText === 'object' && !Array.isArray(rawText)) {
    parsed = rawText;
  } else {
    return {};
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  return /** @type {Record<string, any>} */ (sanitizeDeep(parsed, 0));
}

// ---------------------------------------------------------------------------
// Numeric / Option Normalization Helpers
// ---------------------------------------------------------------------------

function toFiniteNonNeg(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return val;
}

function toFinitePositive(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return null;
  return val;
}

function parsePositiveInt(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const n = Number.parseInt(val.trim(), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function normalizeStyle(rawStyle) {
  if (typeof rawStyle === 'string') {
    const lower = rawStyle.trim().toLowerCase();
    if (STATUSLINE_STYLES.includes(lower)) return lower;
  }
  return 'pills';
}

function normalizeLang(rawLang) {
  return typeof rawLang === 'string' && rawLang.trim().toLowerCase() === 'zh' ? 'zh' : 'en';
}

function normalizeCurrency(rawCurrency) {
  if (typeof rawCurrency === 'string' && rawCurrency.trim()) {
    return rawCurrency.trim().toUpperCase();
  }
  return 'USD';
}

function resolveOptions(payload, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const env = safeOpts.env && typeof safeOpts.env === 'object' ? safeOpts.env : process.env;

  const style = normalizeStyle(safeOpts.style);
  const lang = normalizeLang(safeOpts.lang);
  const currency = normalizeCurrency(safeOpts.currency);

  const ascii =
    typeof safeOpts.ascii === 'boolean'
      ? safeOpts.ascii
      : env?.AGY_CTX_ASCII === '1';

  const noColor =
    typeof safeOpts.noColor === 'boolean'
      ? safeOpts.noColor
      : typeof safeOpts.color === 'boolean'
        ? !safeOpts.color
        : Boolean((env?.NO_COLOR != null && env.NO_COLOR !== '') || env?.TERM === 'dumb');

  const rawWidth =
    parsePositiveInt(safeOpts.width) ??
    parsePositiveInt(safeOpts.terminalWidth) ??
    parsePositiveInt(payload?.terminal_width) ??
    parsePositiveInt(safeOpts.stdoutColumns) ??
    parsePositiveInt(env?.COLUMNS) ??
    DEFAULT_TERMINAL_WIDTH;

  const terminalWidth = Math.max(MIN_TERMINAL_WIDTH, rawWidth);

  let linesMode = 'auto';
  if (safeOpts.lines === 1 || safeOpts.lines === '1') {
    linesMode = 1;
  } else if (safeOpts.lines === 2 || safeOpts.lines === '2') {
    linesMode = 2;
  }

  const lineCount =
    linesMode === 1
      ? 1
      : linesMode === 2
        ? 2
        : terminalWidth < TWO_LINE_MIN_WIDTH
          ? 1
          : 2;

  const nowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();

  return {
    style,
    lang,
    currency,
    ascii,
    noColor,
    terminalWidth,
    linesMode,
    lineCount,
    nowMs,
    env,
    customRates: safeOpts.customRates ?? null,
    source: typeof safeOpts.source === 'string' ? safeOpts.source : null,
  };
}

// ---------------------------------------------------------------------------
// Structured Model Builder
// ---------------------------------------------------------------------------

function formatShortModelName(displayName, effort) {
  if (!displayName) return null;
  let short = displayName.trim();
  short = short.replace(/^Gemini\s+/i, '');
  short = short.replace(/^Claude\s+/i, '');
  short = short.replace(/^Orchestrator\s*/i, 'Orch ');
  short = short.replace(/\((XHigh|High|Medium|Low)\)/gi, (_, lvl) => {
    const u = lvl.toLowerCase();
    if (u === 'xhigh') return '(XH)';
    if (u === 'high') return '(H)';
    if (u === 'medium') return '(M)';
    if (u === 'low') return '(L)';
    return `(${lvl})`;
  });
  short = short.replace(/\s+/g, ' ').trim();
  if (effort && !/\((XH|H|M|L)\)/i.test(short)) {
    const tag =
      effort === 'xhigh' ? 'XH' : effort === 'high' ? 'H' : effort === 'medium' ? 'M' : effort === 'low' ? 'L' : null;
    if (tag) short = `${short} (${tag})`;
  }
  return short;
}

function buildModelSection(payload) {
  const rawModel = payload.model && typeof payload.model === 'object' && !Array.isArray(payload.model)
    ? payload.model
    : null;

  const rawId = typeof rawModel?.id === 'string' && rawModel.id.trim() ? rawModel.id.trim() : null;
  const rawDisplay =
    typeof rawModel?.display_name === 'string' && rawModel.display_name.trim()
      ? rawModel.display_name.trim()
      : null;
  const rawEffort =
    typeof rawModel?.effort === 'string' && rawModel.effort.trim()
      ? rawModel.effort.trim().toLowerCase()
      : null;

  const hasModel = Boolean(rawId || rawDisplay);
  const info = hasModel
    ? resolveModelInfo(rawId ?? rawDisplay, {
        displayName: rawDisplay ?? undefined,
        effort: rawEffort ?? undefined,
      })
    : null;

  let displayName = rawDisplay ?? info?.displayName ?? null;
  const effort = rawEffort ?? info?.effort ?? null;

  // Append effort to displayName only if effort is present and not already shown in parentheses
  if (displayName && effort && !/\([^)]*\)\s*$/.test(displayName)) {
    const effortLabel =
      effort === 'xhigh'
        ? 'XHigh'
        : effort.charAt(0).toUpperCase() + effort.slice(1);
    displayName = `${displayName} (${effortLabel})`;
  }

  const cycleMode =
    typeof payload.cycle_mode === 'string' && payload.cycle_mode.trim()
      ? payload.cycle_mode.trim().toLowerCase()
      : null;

  const agentName =
    payload.agent && typeof payload.agent === 'object' && typeof payload.agent.name === 'string' && payload.agent.name.trim()
      ? payload.agent.name.trim()
      : null;

  return {
    id: info?.id ?? rawId ?? null,
    displayName,
    shortName: formatShortModelName(displayName, effort),
    effort,
    provider: info?.provider ?? 'unknown',
    quotaPool: info?.quotaPool ?? 'unknown',
    isOrchestrator: Boolean(info?.isOrchestrator),
    cycleMode,
    agentName,
    _modelInfo: info,
  };
}

function resolveContextLevel(usedPct) {
  if (typeof usedPct !== 'number' || !Number.isFinite(usedPct)) return 'unknown';
  if (usedPct >= 85) return 'red';
  if (usedPct >= 65) return 'amber';
  return 'green';
}

function buildContextAndCacheSections(payload, modelSection, resolvedOpts) {
  const cw =
    payload.context_window &&
    typeof payload.context_window === 'object' &&
    !Array.isArray(payload.context_window)
      ? payload.context_window
      : null;

  const cu =
    cw?.current_usage &&
    typeof cw.current_usage === 'object' &&
    !Array.isArray(cw.current_usage)
      ? cw.current_usage
      : null;

  const budgetCalc = resolveEffectiveContextBudget({
    modelId: modelSection.id,
    hostMaxContextTokens: toFinitePositive(cw?.effective_budget_tokens ?? cw?.max_context_tokens),
    env: resolvedOpts.env,
    hints: {
      displayName: modelSection.displayName ?? undefined,
      effort: modelSection.effort ?? undefined,
    },
  });

  const payloadWindowSize = toFinitePositive(cw?.context_window_size);
  const physicalWindowTokens =
    payloadWindowSize ?? (modelSection.id ? budgetCalc.physicalWindowTokens : null);

  // Parse current_usage tokens & cache hit%
  let cacheSection = {
    available: false,
    hitPct: null,
    inputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    outputTokens: null,
    level: 'unknown',
  };

  let usedTokens = null;
  if (cu) {
    const inputTokens = toFiniteNonNeg(cu.input_tokens ?? cu.inputTokens) ?? 0;
    const cacheReadTokens =
      toFiniteNonNeg(
        cu.cache_read_input_tokens ?? cu.cache_read_tokens ?? cu.cacheReadTokens,
      ) ?? 0;
    const cacheCreationTokens =
      toFiniteNonNeg(
        cu.cache_creation_input_tokens ?? cu.cache_creation_tokens ?? cu.cacheWriteTokens,
      ) ?? 0;
    const outputTokens = toFiniteNonNeg(cu.output_tokens ?? cu.outputTokens) ?? 0;

    usedTokens = inputTokens + cacheReadTokens + cacheCreationTokens;

    const cacheDenom = inputTokens + cacheReadTokens;
    const hitPct =
      cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 1000) / 10 : null;
    const cacheLevel =
      hitPct == null ? 'unknown' : hitPct >= 75 ? 'green' : hitPct >= 40 ? 'amber' : 'red';

    cacheSection = {
      available: cacheDenom > 0,
      hitPct,
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      outputTokens,
      level: cacheLevel,
    };
  }

  // Authoritative used_percentage from host when present
  let usedPct = toFiniteNonNeg(cw?.used_percentage);
  let remainingPct = toFiniteNonNeg(cw?.remaining_percentage);

  if (usedPct == null && remainingPct != null) {
    usedPct = Math.max(0, Math.round((100 - remainingPct) * 10) / 10);
  }

  // Determine effective budget denominator aligned with active auto-compact ceiling
  let budgetTokens = null;
  if (budgetCalc.budgetSource === 'env-override' || budgetCalc.budgetSource === 'host-reported') {
    budgetTokens = budgetCalc.effectiveBudgetTokens;
  } else {
    const autoCompactDefault = modelSection.id ? budgetCalc.autoCompactTokens : null;
    if (usedTokens != null && usedTokens > 0 && usedPct != null && usedPct > 0) {
      // Check whether host percentage aligns with autoCompactDefault or physicalWindowTokens
      const pctVsAuto = autoCompactDefault ? (usedTokens / autoCompactDefault) * 100 : null;
      const pctVsPhysical = physicalWindowTokens ? (usedTokens / physicalWindowTokens) * 100 : null;

      if (pctVsAuto != null && Math.abs(pctVsAuto - usedPct) <= 2.5) {
        budgetTokens = autoCompactDefault;
      } else if (pctVsPhysical != null && Math.abs(pctVsPhysical - usedPct) <= 2.5) {
        budgetTokens = physicalWindowTokens;
      } else if (usedPct >= 2) {
        const inferred = Math.round(usedTokens / (usedPct / 100));
        budgetTokens =
          physicalWindowTokens != null ? Math.min(physicalWindowTokens, inferred) : inferred;
      } else {
        budgetTokens = autoCompactDefault ?? physicalWindowTokens;
      }
    } else {
      budgetTokens = autoCompactDefault ?? physicalWindowTokens;
    }
  }

  // Backfill usedPct from usedTokens / budgetTokens if host omitted used_percentage
  if (usedPct == null && usedTokens != null && budgetTokens != null && budgetTokens > 0) {
    usedPct = Math.round((usedTokens / budgetTokens) * 1000) / 10;
  }

  // Estimate usedTokens from usedPct when current_usage is null (e.g., partial snapshot)
  let usedTokensEstimated = false;
  if (usedTokens == null && usedPct != null && budgetTokens != null && budgetTokens > 0) {
    usedTokens = Math.round((usedPct / 100) * budgetTokens);
    usedTokensEstimated = true;
  }

  if (remainingPct == null && usedPct != null) {
    remainingPct = Math.max(0, Math.round((100 - usedPct) * 10) / 10);
  }

  const exceeds200k =
    typeof payload.exceeds_200k_tokens === 'boolean'
      ? payload.exceeds_200k_tokens
      : usedTokens != null && usedTokens > 200_000;

  const contextSection = {
    usedTokens,
    usedTokensEstimated,
    budgetTokens,
    physicalWindowTokens,
    usedPct,
    remainingPct,
    level: resolveContextLevel(usedPct),
    exceeds200k,
    totalInputTokens: toFiniteNonNeg(cw?.total_input_tokens),
    totalOutputTokens: toFiniteNonNeg(cw?.total_output_tokens),
    hasCurrentUsage: Boolean(cu),
  };

  return { contextSection, cacheSection };
}

function formatStatuslineCurrency(amount, currency, ascii) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  if (!ascii) {
    return formatCurrency(amount, currency);
  }
  const code = normalizeCurrency(currency);
  const decimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const symbol = Object.prototype.hasOwnProperty.call(ASCII_CURRENCY_SYMBOLS, code)
    ? ASCII_CURRENCY_SYMBOLS[code]
    : `${code} `;
  const roundedZero = Math.abs(amount) < Math.pow(10, -(decimals + 1));
  const sign = !roundedZero && amount < 0 ? '-' : '';
  const abs = roundedZero ? 0 : Math.abs(amount);
  return `${sign}${symbol}${abs.toFixed(decimals)}`;
}

function buildCostSection(payload, resolvedOpts) {
  const rawCost =
    payload.cost && typeof payload.cost === 'object' && !Array.isArray(payload.cost)
      ? payload.cost
      : null;

  const totalUsd = toFiniteNonNeg(rawCost?.total_usd);
  if (totalUsd == null) {
    return {
      available: false,
      totalUsd: null,
      subagentUsd: null,
      currency: resolvedOpts.currency,
      totalAmount: null,
      subagentAmount: null,
      formatted: null,
      estimated: false,
    };
  }

  const subagentUsd = toFiniteNonNeg(rawCost?.subagent_usd);
  const totalAmount = convertCurrency(totalUsd, resolvedOpts.currency, resolvedOpts.customRates);
  const subagentAmount =
    subagentUsd != null
      ? convertCurrency(subagentUsd, resolvedOpts.currency, resolvedOpts.customRates)
      : null;
  const estimated = Boolean(rawCost?.estimated);
  const formattedBase = formatStatuslineCurrency(
    totalAmount,
    resolvedOpts.currency,
    resolvedOpts.ascii,
  );
  const formatted = formattedBase ? (estimated ? `~${formattedBase}` : formattedBase) : null;

  return {
    available: true,
    totalUsd,
    subagentUsd,
    currency: resolvedOpts.currency,
    totalAmount,
    subagentAmount,
    formatted,
    estimated,
  };
}

function inferBucketPool(id) {
  const lower = String(id ?? '').toLowerCase();
  if (lower.startsWith('gemini') || lower.includes('gemini')) return 'gemini';
  if (lower.startsWith('3p') || lower.includes('claude') || lower.includes('gpt')) return '3p';
  return 'unknown';
}

function inferBucketWindow(id, explicitWindow) {
  const w = typeof explicitWindow === 'string' ? explicitWindow.trim().toLowerCase() : '';
  if (w === '5h' || w === '5hr' || w === '5-hour') return '5h';
  if (w === 'weekly' || w === '7d' || w === '1w') return 'weekly';
  const lower = String(id ?? '').toLowerCase();
  if (lower.endsWith('-5h') || lower.includes('5h')) return '5h';
  if (lower.endsWith('-weekly') || lower.includes('weekly') || lower.endsWith('-7d')) return 'weekly';
  return 'other';
}

function resolveQuotaLevel(remainingPct) {
  if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return 'unknown';
  if (remainingPct <= 15) return 'red';
  if (remainingPct <= 35) return 'amber';
  return 'green';
}

function buildQuotaSection(payload, modelSection, resolvedOpts) {
  const rawQuota = payload.quota;
  if (!rawQuota || typeof rawQuota !== 'object') {
    return {
      pool: modelSection.quotaPool !== 'unknown' ? modelSection.quotaPool : null,
      primary: null,
      buckets: [],
      skippedCount: 0,
    };
  }

  /** @type {Array<[string, any]>} */
  const entries = Array.isArray(rawQuota)
    ? rawQuota
        .filter((b) => b && typeof b === 'object' && typeof b.id === 'string')
        .map((b) => [b.id, b])
    : Object.entries(rawQuota);

  const validBuckets = [];
  let skippedCount = 0;

  for (const [id, bucket] of entries) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
      skippedCount += 1;
      continue;
    }

    // 1. Skip disabled buckets
    if (bucket.disabled === true) {
      skippedCount += 1;
      continue;
    }

    // 2. Check reset expiry
    const rawResetTime = typeof bucket.reset_time === 'string' && bucket.reset_time.trim()
      ? bucket.reset_time.trim()
      : null;
    const resetTimeMs = rawResetTime ? Date.parse(rawResetTime) : Number.NaN;
    const hasResetTime = Number.isFinite(resetTimeMs);

    const hasResetSec =
      typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds);

    if (hasResetTime && resetTimeMs <= resolvedOpts.nowMs) {
      skippedCount += 1;
      continue;
    }
    if (!hasResetTime && hasResetSec && bucket.reset_in_seconds <= 0) {
      skippedCount += 1;
      continue;
    }

    const resetInMs = hasResetSec && bucket.reset_in_seconds > 0
      ? Math.round(bucket.reset_in_seconds * 1000)
      : hasResetTime
        ? Math.max(0, resetTimeMs - resolvedOpts.nowMs)
        : null;

    // 3. Parse remaining fraction / amount
    const rawFrac =
      typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
        ? Math.max(0, Math.min(1, bucket.remaining_fraction))
        : null;
    const rawAmount =
      typeof bucket.remaining_amount === 'number' && Number.isFinite(bucket.remaining_amount)
        ? bucket.remaining_amount
        : null;

    if (rawFrac == null && rawAmount == null) {
      skippedCount += 1;
      continue;
    }

    const remainingPct = rawFrac != null ? Math.round(rawFrac * 1000) / 10 : null;
    const pool = inferBucketPool(id);
    const window = inferBucketWindow(id, bucket.window);

    validBuckets.push({
      id,
      pool,
      window,
      remainingFraction: rawFrac,
      remainingPct,
      remainingAmount: rawAmount,
      resetTime: rawResetTime,
      resetInMs,
      level: resolveQuotaLevel(remainingPct),
    });
  }

  // Match active model pool strictly when known; fall back to first available pool when unknown
  let activePool = modelSection.quotaPool !== 'unknown' ? modelSection.quotaPool : null;
  if (!activePool && validBuckets.length > 0) {
    const hasGemini = validBuckets.some((b) => b.pool === 'gemini');
    const has3p = validBuckets.some((b) => b.pool === '3p');
    activePool = hasGemini ? 'gemini' : has3p ? '3p' : validBuckets[0].pool;
  }

  const matched = activePool
    ? validBuckets.filter((b) => b.pool === activePool)
    : validBuckets;

  // Order 5h before weekly before other
  const windowRank = { '5h': 0, weekly: 1, other: 2 };
  matched.sort((a, b) => (windowRank[a.window] ?? 2) - (windowRank[b.window] ?? 2));

  return {
    pool: activePool,
    primary: matched[0] ?? null,
    buckets: matched,
    skippedCount,
  };
}

function buildVcsSection(payload) {
  const vcs =
    payload.vcs && typeof payload.vcs === 'object' && !Array.isArray(payload.vcs)
      ? payload.vcs
      : null;

  if (!vcs) {
    return { present: false, type: null, branch: null, dirty: false, client: null };
  }

  const type = typeof vcs.type === 'string' && vcs.type.trim() ? vcs.type.trim() : null;
  const branch = typeof vcs.branch === 'string' && vcs.branch.trim() ? vcs.branch.trim() : null;
  const dirty = Boolean(vcs.dirty);
  const client = typeof vcs.client === 'string' && vcs.client.trim() ? vcs.client.trim() : null;

  return {
    present: Boolean(branch || type),
    type,
    branch,
    dirty,
    client,
  };
}

function buildActivitySection(payload) {
  const rawState =
    typeof payload.agent_state === 'string' && payload.agent_state.trim()
      ? payload.agent_state.trim().toLowerCase()
      : null;

  const rawSubs = Array.isArray(payload.subagents) ? payload.subagents : [];
  let subagentsRunning = 0;
  let subagentsTotal = 0;
  for (const sub of rawSubs) {
    if (!sub || typeof sub !== 'object') continue;
    subagentsTotal += 1;
    if (String(sub.status ?? '').toLowerCase() === 'running') {
      subagentsRunning += 1;
    }
  }

  const taskCount = parsePositiveInt(payload.task_count) ?? 0;
  const pendingInputCount = parsePositiveInt(payload.pending_input_count) ?? 0;
  const artifactCount = parsePositiveInt(payload.artifact_count) ?? 0;
  const toolConfirmationPending = payload.tool_confirmation_pending === true;

  const rawSandbox =
    payload.sandbox && typeof payload.sandbox === 'object' && !Array.isArray(payload.sandbox)
      ? payload.sandbox
      : null;
  const sandbox = rawSandbox
    ? {
        enabled: rawSandbox.enabled === true,
        allowNetwork: rawSandbox.allow_network === true,
      }
    : null;

  const vimMode =
    payload.vim && typeof payload.vim === 'object' && typeof payload.vim.mode === 'string' && payload.vim.mode.trim()
      ? payload.vim.mode.trim().toUpperCase()
      : null;

  const battleStatus =
    payload.battle && typeof payload.battle === 'object' && typeof payload.battle.status === 'string' && payload.battle.status.trim()
      ? payload.battle.status.trim().toLowerCase()
      : null;

  return {
    agentState: rawState,
    subagentsRunning,
    subagentsTotal,
    taskCount,
    pendingInputCount,
    artifactCount,
    toolConfirmationPending,
    sandbox,
    vimMode,
    battleStatus,
  };
}

/**
 * Builds the structured, privacy-sanitized statusline telemetry model from raw stdin text
 * or a payload object.
 *
 * @param {string | Record<string, unknown> | null | undefined} payload
 * @param {Record<string, any>} [options]
 * @returns {{
 *   model: Record<string, any>,
 *   context: Record<string, any>,
 *   cache: Record<string, any>,
 *   cost: Record<string, any>,
 *   quota: Record<string, any>,
 *   vcs: Record<string, any>,
 *   activity: Record<string, any>,
 *   meta: Record<string, any>,
 * }}
 */
export function buildStatuslineModel(payload, options = {}) {
  const safePayload = parseStatuslineInput(payload);
  const resolved = resolveOptions(safePayload, options);
  const hasPayload = Object.keys(safePayload).length > 0;

  const modelWithInternal = buildModelSection(safePayload);
  const { contextSection, cacheSection } = buildContextAndCacheSections(
    safePayload,
    modelWithInternal,
    resolved,
  );
  const costSection = buildCostSection(safePayload, resolved);
  const quotaSection = buildQuotaSection(safePayload, modelWithInternal, resolved);
  const vcsSection = buildVcsSection(safePayload);
  const activitySection = buildActivitySection(safePayload);

  const { _modelInfo, ...modelSection } = modelWithInternal;

  return {
    model: modelSection,
    context: contextSection,
    cache: cacheSection,
    cost: costSection,
    quota: quotaSection,
    vcs: vcsSection,
    activity: activitySection,
    meta: {
      source: resolved.source ?? (hasPayload ? 'stdin' : 'empty'),
      hasPayload,
      version: typeof safePayload.version === 'string' ? safePayload.version : null,
      product: typeof safePayload.product === 'string' ? safePayload.product : null,
      planTier: typeof safePayload.plan_tier === 'string' ? safePayload.plan_tier : null,
      style: resolved.style,
      lang: resolved.lang,
      currency: resolved.currency,
      terminalWidth: resolved.terminalWidth,
      lineCount: resolved.lineCount,
      ascii: resolved.ascii,
      noColor: resolved.noColor,
    },
  };
}

// ---------------------------------------------------------------------------
// Styling & Segment Formatting Helpers
// ---------------------------------------------------------------------------

const ANSI_RESET = '\x1b[0m';

function getStyleAnsi(tone, style, noColor) {
  if (noColor) return { open: '', close: '' };

  if (style === 'pills') {
    const pillPalette = {
      model: '\x1b[48;5;237m\x1b[1;38;5;117m',
      green: '\x1b[48;5;236m\x1b[38;5;114m',
      amber: '\x1b[48;5;58m\x1b[1;38;5;220m',
      red: '\x1b[48;5;52m\x1b[1;38;5;210m',
      cyan: '\x1b[48;5;236m\x1b[38;5;80m',
      cost: '\x1b[48;5;236m\x1b[38;5;222m',
      vcs: '\x1b[48;5;236m\x1b[38;5;150m',
      vcsDirty: '\x1b[48;5;236m\x1b[38;5;221m',
      pulse: '\x1b[48;5;236m\x1b[38;5;147m',
      confirm: '\x1b[48;5;166m\x1b[1;38;5;255m',
      error: '\x1b[48;5;160m\x1b[1;38;5;255m',
      muted: '\x1b[48;5;235m\x1b[38;5;248m',
    };
    return { open: pillPalette[tone] ?? pillPalette.muted, close: ANSI_RESET };
  }

  const fgPalette = {
    model: '\x1b[1;38;5;117m',
    green: '\x1b[38;5;114m',
    amber: '\x1b[1;38;5;220m',
    red: '\x1b[1;38;5;203m',
    cyan: '\x1b[38;5;80m',
    cost: '\x1b[38;5;222m',
    vcs: '\x1b[38;5;150m',
    vcsDirty: '\x1b[38;5;221m',
    pulse: '\x1b[38;5;147m',
    confirm: '\x1b[1;38;5;208m',
    error: '\x1b[1;38;5;203m',
    muted: '\x1b[38;5;246m',
  };
  return { open: fgPalette[tone] ?? fgPalette.muted, close: ANSI_RESET };
}

function wrapSegment(text, tone, ctx) {
  const safeText = ctx.ascii ? toStrictAsciiPlain(text) : text;
  const { open, close } = getStyleAnsi(tone, ctx.style, ctx.noColor);

  if (ctx.style === 'pills') {
    if (ctx.noColor) {
      return ctx.ascii ? `<${safeText}>` : `‹${safeText}›`;
    }
    return `${open} ${safeText} ${close}`;
  }

  if (ctx.style === 'classic') {
    return `${open}[${safeText}]${close}`;
  }

  // `lines` style
  return `${open}${safeText}${close}`;
}

function getSegmentOverhead(ctx) {
  if (ctx.style === 'pills') return 2; // ' text ' or '‹text›' or '<text>'
  if (ctx.style === 'classic') return 2; // '[text]'
  return 0; // 'lines'
}

function getSeparator(ctx) {
  if (ctx.style === 'lines') {
    const rule = ctx.ascii ? '|' : '│';
    return ctx.noColor ? ` ${rule} ` : `\x1b[38;5;240m ${rule} \x1b[0m`;
  }
  return ' ';
}

function formatCompactTokens(tokens, ctx) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return ctx.ascii ? '-' : '—';
  const effectiveLang = ctx.ascii ? 'en' : ctx.lang;
  const abs = Math.abs(tokens);
  const precision =
    effectiveLang === 'zh'
      ? abs >= 1e6
        ? 0
        : 1
      : abs >= 1e5 && abs < 1e6
        ? 0
        : 1;
  return formatTokens(tokens, { lang: effectiveLang, precision });
}

function formatCompactPct(pct, ascii) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return ascii ? '-' : '—';
  const decimals = pct > 0 && pct < 1 ? 1 : 0;
  return formatPercent(pct, decimals);
}

function formatCompactCountdown(ms, ctx) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const effectiveLang = ctx.ascii ? 'en' : ctx.lang;
  // Round to whole minutes when >= 60s for concise quota reset countdowns
  const normalizedMs = ms >= 60_000 ? Math.round(ms / 60_000) * 60_000 : ms;
  const raw = formatDuration(normalizedMs, { lang: effectiveLang });
  return effectiveLang === 'en' ? raw.replace(/\s+/g, '') : raw;
}

function buildProgressBar(pct, barWidth, ctx) {
  const clamped = typeof pct === 'number' && Number.isFinite(pct)
    ? Math.max(0, Math.min(100, pct))
    : 0;
  const filled = Math.round((clamped / 100) * barWidth);
  const empty = Math.max(0, barWidth - filled);

  if (ctx.ascii) {
    const inner = '#'.repeat(filled) + '-'.repeat(empty);
    return ctx.style === 'classic' ? inner : `[${inner}]`;
  }
  return '█'.repeat(filled) + '░'.repeat(empty);
}

// ---------------------------------------------------------------------------
// Line 1 & Line 2 Segment Definitions
// ---------------------------------------------------------------------------

function buildLine1Segments(model, ctx) {
  const t = I18N[ctx.effectiveLang];
  const segments = [];

  // 1. Model display name + effort/cycle mode badge (Priority 1)
  const modeLabel = model.model.cycleMode
    ? t.cycleModes[model.model.cycleMode] ?? model.model.cycleMode
    : null;
  const modeBadge = modeLabel
    ? ctx.style === 'classic'
      ? `/${modeLabel}`
      : ` [${modeLabel}]`
    : '';
  const modeBadgeCompact = modeLabel ? `:${modeLabel}` : '';

  const fullModel = model.model.displayName
    ? `${model.model.displayName}${modeBadge}`
    : `${t.noModel}${modeBadge}`;
  const medModel = model.model.shortName
    ? `${model.model.shortName}${modeBadgeCompact}`
    : `${t.noModelShort}${modeBadgeCompact}`;
  const compactModel = model.model.shortName ?? t.noModelShort;
  const microModel = truncatePlainToWidth(compactModel, 12, ctx.ascii ? '..' : '…');

  segments.push({
    id: 'model',
    order: 1,
    priority: 1,
    tone: model.model.displayName ? 'model' : 'muted',
    variants: dedupeVariants([fullModel, medModel, compactModel, microModel]),
  });

  // 2. Context bar + usedPct% + used/budget (Priority 2)
  const cx = model.context;
  const ctxTone =
    cx.level === 'red' ? 'red' : cx.level === 'amber' ? 'amber' : cx.level === 'green' ? 'green' : 'muted';
  const pctStr = formatCompactPct(cx.usedPct, ctx.ascii);
  const ratioStr =
    cx.usedTokens != null && cx.budgetTokens != null
      ? `${formatCompactTokens(cx.usedTokens, ctx)}/${formatCompactTokens(cx.budgetTokens, ctx)}`
      : cx.usedTokens != null
        ? formatCompactTokens(cx.usedTokens, ctx)
        : null;

  const ctxPrefix = ctx.style === 'classic' ? `${t.ctx} ` : '';
  const barFull = buildProgressBar(cx.usedPct ?? 0, 8, ctx);
  const barMed = buildProgressBar(cx.usedPct ?? 0, 5, ctx);

  const ctxVariants = [];
  if (cx.usedPct != null) {
    if (ratioStr) {
      ctxVariants.push(`${ctxPrefix}${barFull} ${pctStr} ${ratioStr}`);
      ctxVariants.push(`${ctxPrefix}${barMed} ${pctStr} ${ratioStr}`);
      ctxVariants.push(`${t.ctx} ${pctStr} ${ratioStr}`);
      ctxVariants.push(`${ctxPrefix}${barMed} ${pctStr}`);
    } else {
      ctxVariants.push(`${ctxPrefix}${barFull} ${pctStr}`);
      ctxVariants.push(`${ctxPrefix}${barMed} ${pctStr}`);
    }
    ctxVariants.push(`${ctxPrefix || `${t.ctx} `}${pctStr}`);
    ctxVariants.push(pctStr);
  } else {
    ctxVariants.push(`${t.ctx} ${ctx.ascii ? '-' : '—'}`);
    ctxVariants.push(ctx.ascii ? '-' : '—');
  }

  segments.push({
    id: 'context',
    order: 2,
    priority: 2,
    tone: ctxTone,
    variants: dedupeVariants(ctxVariants),
  });

  // 3. Cache hit% when current_usage is present (Priority 3)
  if (model.cache.available && model.cache.hitPct != null) {
    const cachePct = formatCompactPct(model.cache.hitPct, ctx.ascii);
    const cacheTone =
      model.cache.level === 'green'
        ? 'cyan'
        : model.cache.level === 'amber'
          ? 'amber'
          : model.cache.level === 'red'
            ? 'red'
            : 'muted';
    segments.push({
      id: 'cache',
      order: 3,
      priority: 3,
      tone: cacheTone,
      variants: dedupeVariants([
        `${t.cache} ${cachePct}`,
        `${t.cacheShort}:${cachePct}`,
      ]),
    });
  }

  // 4. Session cost (Priority 4)
  if (model.cost.available && model.cost.formatted) {
    segments.push({
      id: 'cost',
      order: 4,
      priority: 4,
      tone: 'cost',
      variants: [model.cost.formatted],
    });
  }

  return segments;
}

function formatQuotaBucket(bucket, ctx, includeCountdown) {
  const t = I18N[ctx.effectiveLang];
  const label = bucket.window === '5h' ? '5h' : bucket.window === 'weekly' ? t.wk : bucket.id;
  const val =
    bucket.remainingPct != null
      ? formatCompactPct(bucket.remainingPct, ctx.ascii)
      : bucket.remainingAmount != null
        ? String(bucket.remainingAmount)
        : ctx.ascii
          ? '-'
          : '—';
  if (!includeCountdown) return `${label} ${val}`;
  const cd = formatCompactCountdown(bucket.resetInMs, ctx);
  return cd ? `${label} ${val} (${cd})` : `${label} ${val}`;
}

function buildLine2Segments(model, ctx) {
  const t = I18N[ctx.effectiveLang];
  const segments = [];
  const act = model.activity;

  // 1. Active Quota Pool (display order 1, retention priority 2)
  if (model.quota.buckets.length > 0) {
    const primary = model.quota.buckets[0];
    const secondary = model.quota.buckets[1] ?? null;
    const dot = ctx.ascii ? ' / ' : ' · ';
    const worstLevel = model.quota.buckets.some((b) => b.level === 'red')
      ? 'red'
      : model.quota.buckets.some((b) => b.level === 'amber')
        ? 'amber'
        : 'green';

    const variants = [];
    if (secondary) {
      variants.push(
        `${t.quota} ${formatQuotaBucket(primary, ctx, true)}${dot}${formatQuotaBucket(secondary, ctx, true)}`,
      );
      variants.push(
        `${formatQuotaBucket(primary, ctx, true)}${dot}${formatQuotaBucket(secondary, ctx, false)}`,
      );
      variants.push(formatQuotaBucket(primary, ctx, true));
      variants.push(formatQuotaBucket(primary, ctx, false));
    } else {
      variants.push(`${t.quota} ${formatQuotaBucket(primary, ctx, true)}`);
      variants.push(formatQuotaBucket(primary, ctx, true));
      variants.push(formatQuotaBucket(primary, ctx, false));
    }

    segments.push({
      id: 'quota',
      order: 1,
      priority: 2,
      tone: worstLevel,
      variants: dedupeVariants(variants),
    });
  }

  // 2. VCS branch + dirty marker `*` (display order 2, retention priority 4)
  if (model.vcs.branch) {
    const dirtySuffix = model.vcs.dirty ? '*' : '';
    const prefix = model.vcs.type ? `${model.vcs.type}:` : '';
    const fullBranch = `${prefix}${model.vcs.branch}${dirtySuffix}`;
    const plainBranch = `${model.vcs.branch}${dirtySuffix}`;
    const ell = ctx.ascii ? '..' : '…';
    const truncMed =
      measureVisualWidth(model.vcs.branch) > 16
        ? `${truncatePlainToWidth(model.vcs.branch, 16, ell)}${dirtySuffix}`
        : plainBranch;
    const truncShort =
      measureVisualWidth(model.vcs.branch) > 10
        ? `${truncatePlainToWidth(model.vcs.branch, 10, ell)}${dirtySuffix}`
        : plainBranch;

    segments.push({
      id: 'vcs',
      order: 2,
      priority: 4,
      tone: model.vcs.dirty ? 'vcsDirty' : 'vcs',
      variants: dedupeVariants([fullBranch, plainBranch, truncMed, truncShort]),
    });
  } else if (model.vcs.present && model.vcs.dirty && model.vcs.type) {
    segments.push({
      id: 'vcs',
      order: 2,
      priority: 5,
      tone: 'vcsDirty',
      variants: [`${model.vcs.type}*`],
    });
  }

  // 3a. Tool Confirmation Pending (display order 3, retention priority 1 — urgent!)
  if (act.toolConfirmationPending) {
    segments.push({
      id: 'confirm',
      order: 3,
      priority: 1,
      tone: 'confirm',
      variants: dedupeVariants([t.confirm, t.confirmShort]),
    });
  }

  // 3b. Active Subagents (display order 4, retention priority 5)
  if (act.subagentsRunning > 0) {
    segments.push({
      id: 'subagents',
      order: 4,
      priority: 5,
      tone: 'pulse',
      variants: dedupeVariants([
        t.subagents(act.subagentsRunning),
        t.subagentsShort(act.subagentsRunning),
      ]),
    });
  }

  // 3c. Background Tasks (display order 5, retention priority 6)
  if (act.taskCount > 0) {
    segments.push({
      id: 'tasks',
      order: 5,
      priority: 6,
      tone: 'pulse',
      variants: dedupeVariants([t.tasks(act.taskCount), t.tasksShort(act.taskCount)]),
    });
  }

  // 3d. Sandbox badge (display order 6, retention priority 7)
  if (act.sandbox?.enabled) {
    const fullSbx = act.sandbox.allowNetwork ? t.sandboxNet : t.sandboxOffline;
    segments.push({
      id: 'sandbox',
      order: 6,
      priority: 7,
      tone: 'muted',
      variants: dedupeVariants([fullSbx, t.sandbox, t.sandboxShort]),
    });
  }

  // 4. Agent state (display order 7, retention priority 1 if error else 3)
  const stateKey = act.agentState ?? 'idle';
  const stateLabel = t.states[stateKey] ?? stateKey;
  const stateShort = t.statesShort[stateKey] ?? stateLabel;

  let stateTone = 'muted';
  let marker = ctx.ascii ? 'o' : '○';
  if (stateKey === 'error') {
    stateTone = 'error';
    marker = ctx.ascii ? '!' : '●';
  } else if (stateKey === 'working' || stateKey === 'tool_use') {
    stateTone = 'cyan';
    marker = ctx.ascii ? '*' : '●';
  } else if (stateKey === 'reviewing' || stateKey === 'authenticating' || stateKey === 'initializing') {
    stateTone = 'amber';
    marker = ctx.ascii ? '*' : '●';
  }

  segments.push({
    id: 'state',
    order: 7,
    priority: stateKey === 'error' ? 1 : 3,
    tone: stateTone,
    variants: dedupeVariants([`${marker} ${stateLabel}`, stateLabel, stateShort]),
  });

  return segments;
}

function dedupeVariants(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !item.length) continue;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Width-Bounded Adaptive Line Fitter
// ---------------------------------------------------------------------------

function fitSegmentsToLine(rawSegments, maxWidth, ctx) {
  if (!rawSegments || rawSegments.length === 0) return '';

  const sep = getSeparator(ctx);
  const sepWidth = measureVisualWidth(sep);
  const overhead = getSegmentOverhead(ctx);

  const items = rawSegments
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((seg) => ({
      ...seg,
      variantIdx: 0,
      rendered: null,
      width: 0,
    }));

  const refreshItem = (item) => {
    const raw = item.variants[item.variantIdx] ?? item.variants[item.variants.length - 1] ?? '';
    item.rendered = wrapSegment(raw, item.tone, ctx);
    item.width = measureVisualWidth(item.rendered);
  };

  for (const item of items) {
    refreshItem(item);
  }

  const totalLineWidth = () => {
    if (items.length === 0) return 0;
    let sum = 0;
    for (const item of items) sum += item.width;
    return sum + sepWidth * (items.length - 1);
  };

  // Phase 1 & 2: progressively shrink lowest-priority segments, then drop lowest-priority segments
  while (totalLineWidth() > maxWidth) {
    // Find lowest-priority item (highest priority number; tie-break rightmost) that can shrink
    let shrinkIdx = -1;
    let worstPri = -1;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.variantIdx + 1 < it.variants.length) {
        if (it.priority >= worstPri) {
          worstPri = it.priority;
          shrinkIdx = i;
        }
      }
    }

    if (shrinkIdx !== -1) {
      items[shrinkIdx].variantIdx += 1;
      refreshItem(items[shrinkIdx]);
      continue;
    }

    // All remaining items are at their shortest variant: drop lowest-priority segment if > 1 remain
    if (items.length > 1) {
      let dropIdx = -1;
      let dropPri = -1;
      for (let i = 0; i < items.length; i++) {
        if (items[i].priority >= dropPri) {
          dropPri = items[i].priority;
          dropIdx = i;
        }
      }
      items.splice(dropIdx, 1);
      continue;
    }

    // Only 1 segment remains and still exceeds maxWidth: truncate inner text cleanly
    const only = items[0];
    const innerBudget = Math.max(1, maxWidth - overhead);
    const baseText = only.variants[only.variants.length - 1] ?? '';
    const ell = ctx.ascii ? '..' : '…';
    const truncated = truncatePlainToWidth(
      ctx.ascii ? toStrictAsciiPlain(baseText) : baseText,
      innerBudget,
      ell,
    );
    only.rendered = wrapSegment(truncated, only.tone, ctx);
    only.width = measureVisualWidth(only.rendered);
    break;
  }

  let line = items.map((it) => it.rendered).join(sep);

  if (ctx.ascii) {
    line = enforceStrictAsciiLine(line);
  }

  // Final mathematical safety net guaranteeing `measureVisualWidth(line) <= maxWidth`
  if (measureVisualWidth(line) > maxWidth) {
    line = hardClampAnsiLine(line, maxWidth, ctx.noColor);
  }

  return line;
}

/**
 * Renders the adaptive 1- or 2-line statusline string from raw stdin JSON or a payload object.
 * Every returned line is strictly bounded to `terminalWidth` visual columns and, when `--ascii`
 * (or `AGY_CTX_ASCII=1`) is enabled, contains exclusively printable ASCII after ANSI stripping.
 *
 * @param {string | Record<string, unknown> | null | undefined} payload
 * @param {Record<string, any>} [options]
 * @returns {string}
 */
export function renderStatusline(payload, options = {}) {
  const model = buildStatuslineModel(payload, options);
  const ctx = {
    style: model.meta.style,
    lang: model.meta.lang,
    effectiveLang: model.meta.ascii ? 'en' : model.meta.lang,
    ascii: model.meta.ascii,
    noColor: model.meta.noColor,
    terminalWidth: model.meta.terminalWidth,
    lineCount: model.meta.lineCount,
  };

  const line1Segments = buildLine1Segments(model, ctx);

  if (ctx.lineCount === 1) {
    // In 1-line mode, keep primary Line 1 telemetry rich (never let optional Line 2 badges
    // crush the context bar/ratio). Urgent alerts (tool confirmation / error) join core segments;
    // remaining Line 2 pulse badges are opportunistically appended only if spare columns allow.
    const line2Candidates = buildLine2Segments(model, ctx);
    const core = line1Segments.slice();
    const optionalPulse = [];
    let orderCursor = 10;

    for (const seg of line2Candidates) {
      if (seg.id === 'confirm' || (seg.id === 'state' && model.activity.agentState === 'error')) {
        core.push({ ...seg, order: orderCursor++, priority: 3 });
      } else if (seg.id === 'quota') {
        optionalPulse.push({ ...seg, order: orderCursor++, priority: 6 });
      } else if (seg.id === 'vcs') {
        optionalPulse.push({ ...seg, order: orderCursor++, priority: 7 });
      } else if (seg.id === 'state' && model.activity.agentState && model.activity.agentState !== 'idle') {
        optionalPulse.push({ ...seg, order: orderCursor++, priority: 8 });
      }
    }

    let line = fitSegmentsToLine(core, ctx.terminalWidth, ctx);
    const sep = getSeparator(ctx);
    const sepW = measureVisualWidth(sep);

    for (const bonus of optionalPulse) {
      const currentW = measureVisualWidth(line);
      const remaining = ctx.terminalWidth - currentW - sepW;
      if (remaining <= 0) break;
      for (const variant of bonus.variants) {
        const wrapped = wrapSegment(variant, bonus.tone, ctx);
        const w = measureVisualWidth(wrapped);
        if (w <= remaining) {
          line = `${line}${sep}${wrapped}`;
          break;
        }
      }
    }

    if (ctx.ascii) line = enforceStrictAsciiLine(line);
    if (measureVisualWidth(line) > ctx.terminalWidth) {
      line = hardClampAnsiLine(line, ctx.terminalWidth, ctx.noColor);
    }
    return line;
  }

  const line2Segments = buildLine2Segments(model, ctx);
  const line1 = fitSegmentsToLine(line1Segments, ctx.terminalWidth, ctx);
  const line2 = fitSegmentsToLine(line2Segments, ctx.terminalWidth, ctx);
  return `${line1}\n${line2}`;
}

// ---------------------------------------------------------------------------
// CLI Runner & Opt-In `--live` Fallback Adapter
// ---------------------------------------------------------------------------

/**
 * Safely reads stdin without ever blocking on a TTY or exceeding the host timeout budget.
 * @param {unknown} stdin
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function readStdinSafe(stdin, timeoutMs = DEFAULT_STDIN_TIMEOUT_MS) {
  if (typeof stdin === 'string') return Promise.resolve(stdin);
  if (!stdin || typeof stdin !== 'object') return Promise.resolve('');
  if (stdin.isTTY === true) return Promise.resolve('');
  if (typeof stdin.on !== 'function') return Promise.resolve('');

  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks = [];

    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(text);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (totalBytes + buf.length > MAX_STDIN_BYTES) {
        const remaining = Math.max(0, MAX_STDIN_BYTES - totalBytes);
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        finish(Buffer.concat(chunks).toString('utf8'));
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = () => {
      finish(chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '');
    };

    const cleanup = () => {
      if (typeof stdin.off === 'function') {
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        stdin.off('close', onEnd);
        stdin.off('error', onError);
      } else if (typeof stdin.removeListener === 'function') {
        stdin.removeListener('data', onData);
        stdin.removeListener('end', onEnd);
        stdin.removeListener('close', onEnd);
        stdin.removeListener('error', onError);
      }
    };

    const timer = setTimeout(() => {
      finish(chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '');
    }, Math.max(50, timeoutMs));
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.on('error', onError);
    if (typeof stdin.resume === 'function') {
      stdin.resume();
    }
  });
}

/**
 * Converts a `loadSessionSnapshot` result into a strictly privacy-safe statusline payload
 * (never copies `conversationId`, `dbPath`, `transcriptPath`, `workspaceDir`, or `email`).
 * @param {Record<string, any> | null} snapshot
 * @returns {Record<string, any>}
 */
function snapshotToStatuslinePayload(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.found) {
    return {};
  }

  const ctx = snapshot.context ?? {};
  const tok = snapshot.tokens ?? {};
  const modelInfo = ctx.modelInfo ?? null;

  const usedTokens = typeof ctx.usedTokens === 'number' && Number.isFinite(ctx.usedTokens) ? ctx.usedTokens : 0;
  let currentUsage = null;
  if (usedTokens > 0 || (tok.totalInputTokens ?? 0) > 0) {
    const cacheHitFrac =
      typeof tok.cacheHitPct === 'number' && Number.isFinite(tok.cacheHitPct)
        ? Math.max(0, Math.min(1, tok.cacheHitPct / 100))
        : 0;
    const basePrompt = usedTokens > 0 ? usedTokens : tok.totalInputTokens;
    const cacheRead = Math.round(basePrompt * cacheHitFrac);
    const freshInput = Math.max(0, basePrompt - cacheRead);
    currentUsage = {
      input_tokens: freshInput,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: tok.cacheWriteTokens ?? 0,
      output_tokens: tok.outputTokens ?? 0,
    };
  }

  const quotaMap = {};
  if (snapshot.quota?.available && Array.isArray(snapshot.quota.buckets)) {
    for (const b of snapshot.quota.buckets) {
      if (!b || !b.id || b.isExpired) continue;
      quotaMap[b.id] = {
        remaining_fraction: b.remainingFraction,
        reset_time: b.resetTime ?? undefined,
        reset_in_seconds:
          typeof b.resetInMs === 'number' && Number.isFinite(b.resetInMs)
            ? Math.round(b.resetInMs / 1000)
            : undefined,
      };
    }
  }

  const branch =
    snapshot.workspaces?.[0]?.branch ??
    snapshot.workspaces?.[0]?.recordedBranch ??
    null;
  const subagentChildren = Array.isArray(snapshot.subagents?.children)
    ? snapshot.subagents.children.map((c) => ({
        name: c.subagentType ?? 'worker',
        role: c.role ?? 'subagent',
        status: c.status === 'running' ? 'running' : 'completed',
      }))
    : [];

  return parseStatuslineInput({
    product: 'antigravity',
    model: modelInfo && modelInfo.id !== 'unknown'
      ? {
          id: modelInfo.id,
          display_name: modelInfo.displayName,
          effort: modelInfo.effort ?? undefined,
        }
      : null,
    agent_state: 'idle',
    context_window: {
      context_window_size: ctx.physicalWindowTokens ?? 0,
      effective_budget_tokens: ctx.effectiveBudgetTokens ?? undefined,
      used_percentage: ctx.usedPct ?? 0,
      remaining_percentage: ctx.remainingPct ?? 100,
      total_input_tokens: tok.totalInputTokens ?? 0,
      total_output_tokens: tok.outputTokens ?? 0,
      current_usage: currentUsage,
    },
    exceeds_200k_tokens: usedTokens > 200_000,
    cost:
      typeof tok.costUsd === 'number' && Number.isFinite(tok.costUsd)
        ? { total_usd: tok.costUsd, estimated: true }
        : undefined,
    quota: Object.keys(quotaMap).length > 0 ? quotaMap : undefined,
    vcs: branch ? { type: 'git', branch, dirty: false } : undefined,
    subagents: subagentChildren.length > 0 ? subagentChildren : undefined,
  });
}

/**
 * Executes the `/statusline` CLI workflow:
 *   1. Reads JSON snapshot from `io.stdin` (or falls back to `loadSessionSnapshot` when `options.live`).
 *   2. Renders adaptive 1-2 line statusline text (or sanitized JSON when `options.json`).
 *   3. Writes to `io.stdout` and always returns exit code `0` (circuit-breaker safe).
 *
 * @param {Record<string, any>} [options]
 * @param {{ stdin?: any, stdout?: any, stderr?: any, env?: Record<string, string | undefined> }} [io]
 * @returns {Promise<number>}
 */
export async function runStatuslineCli(options = {}, io = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const safeIo = io && typeof io === 'object' ? io : {};
  const stdout = safeIo.stdout ?? process.stdout;
  const stdin = Object.prototype.hasOwnProperty.call(safeIo, 'stdin')
    ? safeIo.stdin
    : process.stdin;
  const env = safeIo.env ?? safeOpts.env ?? process.env;

  try {
    const rawStdin = await readStdinSafe(stdin, safeOpts.stdinTimeoutMs ?? DEFAULT_STDIN_TIMEOUT_MS);
    let payload = parseStatuslineInput(rawStdin);
    let source = Object.keys(payload).length > 0 ? 'stdin' : 'empty';

    if (safeOpts.live === true && source === 'empty') {
      try {
        const loader =
          typeof safeOpts.loadSessionSnapshot === 'function'
            ? safeOpts.loadSessionSnapshot
            : (await import('../core/index.mjs')).loadSessionSnapshot;

        const snapshot = await loader({
          conversationId: safeOpts.conversationId,
          dbPath: safeOpts.dbPath,
          transcriptPath: safeOpts.transcriptPath,
          workspaceDir: safeOpts.workspaceDir,
          homeDir: safeOpts.homeDir,
          dataDirs: safeOpts.dataDirs,
          env,
          currency: safeOpts.currency,
          includeSubagents: true,
          includeStartupTax: false,
          includeQuota: Boolean(safeOpts.includeQuota),
          quotaOptions: safeOpts.quotaOptions,
          nowMs: safeOpts.nowMs,
        });

        const livePayload = snapshotToStatuslinePayload(snapshot);
        if (Object.keys(livePayload).length > 0) {
          payload = livePayload;
          source = 'live';
        }
      } catch {
        // Non-fatal fallback: keep empty safe payload
      }
    }

    const renderOpts = {
      ...safeOpts,
      env,
      source,
      stdoutColumns:
        safeOpts.width == null && safeOpts.terminalWidth == null && payload.terminal_width == null
          ? parsePositiveInt(stdout?.columns) ?? undefined
          : undefined,
    };

    if (safeOpts.json === true) {
      const model = buildStatuslineModel(payload, renderOpts);
      stdout.write(JSON.stringify(model, null, 2) + '\n');
    } else {
      const rendered = renderStatusline(payload, renderOpts);
      stdout.write(rendered + '\n');
    }
  } catch {
    // Circuit-breaker protection: NEVER fail non-zero or crash the host statusline
    try {
      const fallback = renderStatusline({}, { ...safeOpts, env, source: 'empty' });
      stdout.write(fallback + '\n');
    } catch {
      // Ignore unwriteable stdout
    }
  }

  return 0;
}
