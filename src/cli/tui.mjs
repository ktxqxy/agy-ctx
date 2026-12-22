/**
 * @fileoverview Zero-dependency 4-Tab Interactive ANSI Terminal Dashboard (`agy-ctx tui`).
 * Pure, deterministic frame renderer + state machine with strict CJK-aware geometry invariants,
 * full EN/ZH bilingual support, ASCII fallback, NO_COLOR support, and safe TTY restoration.
 *
 * Node.js >= 22.13 ESM; zero third-party runtime dependencies.
 */

import path from 'node:path';
import {
  CACHE_MISS_CAUSES,
  CONTEXT_DIMENSIONS,
  auditStartupTax,
  buildUsageLedger,
  convertCurrency,
  formatCurrency,
  formatDuration,
  formatPercent,
  formatTokens,
  loadSessionSnapshot,
  readAccountQuota,
} from '../core/index.mjs';

export const TUI_TABS = Object.freeze(['context', 'usage', 'cache', 'audit']);

const ANSI_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const ANSI_TOKEN_RE = /(\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_]))/g;

// ---------------------------------------------------------------------------
// 1. ANSI Styling & Color Helpers
// ---------------------------------------------------------------------------

const SGR = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  black: '\x1b[30m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightCyan: '\x1b[96m',
  brightWhite: '\x1b[97m',
  bgCyan: '\x1b[46m',
  bgBlue: '\x1b[44m',
});

function createStyler(enabled) {
  const wrap = (code) => (text) => {
    const s = String(text ?? '');
    if (!enabled || s.length === 0) return s;
    return `${code}${s}${SGR.reset}`;
  };
  return {
    enabled,
    bold: wrap(SGR.bold),
    dim: wrap(SGR.dim),
    cyan: wrap(SGR.cyan),
    brightCyan: wrap(`${SGR.bold}${SGR.brightCyan}`),
    green: wrap(SGR.green),
    brightGreen: wrap(`${SGR.bold}${SGR.brightGreen}`),
    yellow: wrap(SGR.yellow),
    brightYellow: wrap(`${SGR.bold}${SGR.brightYellow}`),
    red: wrap(SGR.red),
    brightRed: wrap(`${SGR.bold}${SGR.brightRed}`),
    magenta: wrap(SGR.magenta),
    blue: wrap(SGR.blue),
    gray: wrap(SGR.gray),
    white: wrap(SGR.brightWhite),
    activeTab: wrap(`${SGR.bold}${SGR.black}${SGR.bgCyan}`),
    headerBadge: wrap(`${SGR.bold}${SGR.cyan}`),
    inverse: wrap(SGR.inverse),
  };
}

// ---------------------------------------------------------------------------
// 2. CJK-Aware Visual Width, ANSI Stripping, ASCII Sanitization & Truncation
// ---------------------------------------------------------------------------

/**
 * Strips all ANSI escape sequences (CSI/SGR/OSC) from a string.
 * @param {string} str
 * @returns {string}
 */
export function stripAnsi(str) {
  if (typeof str !== 'string' || str.length === 0) return '';
  return str.replace(ANSI_ESC_RE, '');
}

/**
 * Returns terminal column width (0, 1, or 2) of a Unicode code point.
 * Handles East Asian Wide / Fullwidth CJK characters and zero-width combining marks.
 * @param {number} cp
 * @returns {number}
 */
function charDisplayWidth(cp) {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;

  // Combining marks, variation selectors, and zero-width format characters
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  ) {
    return 0;
  }

  // East Asian Wide & Fullwidth ranges (CJK, Hangul, Kana, Fullwidth punctuation/forms)
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0x33ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4cf) ||
      (cp >= 0xa960 && cp <= 0xa97f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1fbff) ||
      (cp >= 0x20000 && cp <= 0x2fffd) ||
      (cp >= 0x30000 && cp <= 0x3fffd))
  ) {
    return 2;
  }

  return 1;
}

/**
 * Computes CJK-aware terminal visual width of a string (ignoring ANSI escape codes).
 * @param {string} str
 * @returns {number}
 */
export function visualWidth(str) {
  const plain = stripAnsi(String(str ?? ''));
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += charDisplayWidth(cp);
    }
  }
  return width;
}

const ASCII_CHAR_REPLACEMENTS = Object.freeze({
  '—': '-',
  '–': '-',
  '…': '...',
  '→': '->',
  '←': '<-',
  '↑': '^',
  '↓': 'v',
  '▲': '^',
  '▼': 'v',
  '▸': '>',
  '•': '*',
  '·': '.',
  '●': '*',
  '○': 'o',
  '─': '-',
  '│': '|',
  '┌': '+',
  '┐': '+',
  '└': '+',
  '┘': '+',
  '├': '+',
  '┤': '+',
  '█': '#',
  '▓': '#',
  '▒': '=',
  '░': '-',
  '▪': '*',
  '×': 'x',
  '¥': 'CNY ',
  '€': 'EUR ',
  '£': 'GBP ',
  '₩': 'KRW ',
  '₹': 'INR ',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '\u00a0': ' ',
});

/**
 * Converts text to strictly printable ASCII (0x20..0x7E) while preserving ANSI SGR codes
 * if `preserveAnsi` is true.
 * @param {string} input
 * @param {boolean} [preserveAnsi=false]
 * @returns {string}
 */
function toPrintableAscii(input, preserveAnsi = false) {
  const raw = String(input ?? '');
  if (!preserveAnsi) {
    return sanitizePlainAscii(stripAnsi(raw));
  }
  const tokens = raw.split(ANSI_TOKEN_RE);
  let out = '';
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.startsWith('\x1b')) {
      out += tok;
    } else {
      out += sanitizePlainAscii(tok);
    }
  }
  return out;
}

function sanitizePlainAscii(str) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp >= 0x20 && cp <= 0x7e) {
      out += ch;
    } else if (Object.prototype.hasOwnProperty.call(ASCII_CHAR_REPLACEMENTS, ch)) {
      out += ASCII_CHAR_REPLACEMENTS[ch];
    } else if (cp === 0x09) {
      out += ' ';
    } else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      // Drop control chars cleanly
    } else {
      out += '?';
    }
  }
  return out;
}

/**
 * Truncates a string (possibly containing ANSI escapes and CJK double-width characters)
 * so its visual width is strictly `<= maxWidth`. Always closes dangling ANSI styles.
 * @param {string} str
 * @param {number} maxWidth
 * @param {boolean} [ascii=false]
 * @returns {string}
 */
function truncateAnsi(str, maxWidth, ascii = false) {
  const targetMax = Math.max(0, Math.floor(maxWidth));
  if (targetMax === 0) return '';
  const input = String(str ?? '').replace(/[\r\n]+/g, ' ');
  if (visualWidth(input) <= targetMax) {
    return input;
  }

  const ell = ascii ? (targetMax >= 4 ? '..' : '.') : targetMax >= 2 ? '…' : '';
  const ellWidth = visualWidth(ell);
  const contentLimit = Math.max(0, targetMax - ellWidth);

  const tokens = input.split(ANSI_TOKEN_RE);
  let out = '';
  let usedWidth = 0;
  let sawAnsi = false;
  let truncated = false;

  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.startsWith('\x1b')) {
      if (!truncated) {
        out += tok;
        sawAnsi = true;
      }
      continue;
    }
    if (truncated) break;

    for (const ch of tok) {
      const cp = ch.codePointAt(0);
      const cw = cp !== undefined ? charDisplayWidth(cp) : 0;
      if (usedWidth + cw > contentLimit) {
        truncated = true;
        break;
      }
      out += ch;
      usedWidth += cw;
    }
  }

  if (truncated && ell) {
    out += ell;
  }
  if (sawAnsi && !out.endsWith(SGR.reset)) {
    out += SGR.reset;
  }
  return out;
}

/**
 * Pads a string on the right with spaces to reach exact `targetWidth` visual columns
 * (truncating first if it exceeds `targetWidth`).
 */
function padRight(str, targetWidth, ascii = false) {
  const w = Math.max(0, Math.floor(targetWidth));
  const clipped = truncateAnsi(str, w, ascii);
  const gap = Math.max(0, w - visualWidth(clipped));
  return gap > 0 ? clipped + ' '.repeat(gap) : clipped;
}

/**
 * Pads a string on the left with spaces to reach exact `targetWidth` visual columns.
 */
function padLeft(str, targetWidth, ascii = false) {
  const w = Math.max(0, Math.floor(targetWidth));
  const clipped = truncateAnsi(str, w, ascii);
  const gap = Math.max(0, w - visualWidth(clipped));
  return gap > 0 ? ' '.repeat(gap) + clipped : clipped;
}

/**
 * Places `left` on the left and `right` on the right within `width` columns without ever overflowing.
 */
function flexRow(left, right, width, ascii = false) {
  const w = Math.max(1, Math.floor(width));
  const rightRaw = String(right ?? '');
  const leftRaw = String(left ?? '');
  const rightW = visualWidth(rightRaw);

  if (rightW === 0) {
    return truncateAnsi(leftRaw, w, ascii);
  }
  if (rightW >= w) {
    return truncateAnsi(rightRaw, w, ascii);
  }
  const minGap = w >= 20 ? 1 : 0;
  const maxLeftW = Math.max(0, w - rightW - minGap);
  const clippedLeft = maxLeftW > 0 ? truncateAnsi(leftRaw, maxLeftW, ascii) : '';
  const gap = Math.max(0, w - visualWidth(clippedLeft) - rightW);
  return `${clippedLeft}${' '.repeat(gap)}${rightRaw}`;
}

/**
 * Final invariant-enforcing line normalizer:
 * guarantees single line, respects `color`, enforces strictly printable ASCII when `ascii: true`,
 * and guarantees `visualWidth(line) <= width`.
 */
function finalizeLine(rawLine, width, { ascii, color, pad = false }) {
  let line = String(rawLine ?? '').replace(/[\r\n]+/g, ' ');
  if (!color) {
    line = stripAnsi(line);
  }
  if (ascii) {
    line = toPrintableAscii(line, color);
  }
  if (visualWidth(line) > width) {
    line = truncateAnsi(line, width, ascii);
    if (!color) {
      line = stripAnsi(line);
    }
  }
  if (pad) {
    const gap = Math.max(0, width - visualWidth(line));
    if (gap > 0) line += ' '.repeat(gap);
  }
  return line;
}

/**
 * Truncates a long file/workspace path from the left (keeping filename/tail visible).
 */
function shortenPath(rawPath, maxWidth, ascii = false) {
  const s = String(rawPath ?? '').replace(/\\/g, '/').trim();
  if (!s) return ascii ? '-' : '—';
  if (visualWidth(s) <= maxWidth) return s;
  if (maxWidth <= 4) return truncateAnsi(s, maxWidth, ascii);

  const prefix = ascii ? '..' : '…';
  const prefixW = visualWidth(prefix);
  const budget = maxWidth - prefixW;
  const chars = Array.from(s);
  let tail = '';
  let tailW = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cp = chars[i].codePointAt(0);
    const cw = cp !== undefined ? charDisplayWidth(cp) : 0;
    if (tailW + cw > budget) break;
    tail = chars[i] + tail;
    tailW += cw;
  }
  return prefix + tail;
}

// ---------------------------------------------------------------------------
// 3. Safe Formatting Wrappers & Visual Gauges
// ---------------------------------------------------------------------------

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function dash(ascii) {
  return ascii ? '-' : '—';
}

function fmtTokens(n, { lang, ascii }) {
  if (!isFiniteNum(n)) return dash(ascii);
  const res = formatTokens(n, { lang: ascii ? 'en' : lang, precision: 1 });
  return ascii ? toPrintableAscii(res, false) : res;
}

function fmtPercent(pct, { ascii, decimals = 1 }) {
  if (!isFiniteNum(pct)) return dash(ascii);
  const res = formatPercent(pct, decimals);
  return ascii ? toPrintableAscii(res, false) : res;
}

function fmtDuration(ms, { lang, ascii }) {
  if (!isFiniteNum(ms)) return dash(ascii);
  const res = formatDuration(ms, { lang: ascii ? 'en' : lang });
  return ascii ? toPrintableAscii(res, false) : res;
}

function fmtCurrency(amount, currency, { ascii }) {
  if (!isFiniteNum(amount)) return dash(ascii);
  const code = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD';
  const raw = formatCurrency(amount, code);
  if (!ascii) return raw;
  // Preserve exact currency code for non-ASCII symbols (e.g. ¥ -> CNY / JPY)
  if (raw.includes('¥')) {
    return raw.replace('¥', `${code === 'JPY' ? 'JPY' : 'CNY'} `);
  }
  return toPrintableAscii(raw, false);
}

function fmtTps(tps, { ascii }) {
  if (!isFiniteNum(tps)) return dash(ascii);
  return `${tps.toFixed(1)} t/s`;
}

function resolveCost(row, currency) {
  if (!row || typeof row !== 'object') return 0;
  const target = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD';
  if (row.currency === target && isFiniteNum(row.totalCost)) return row.totalCost;
  if (isFiniteNum(row.costUsd)) return convertCurrency(row.costUsd, target);
  if (isFiniteNum(row.totalCost)) return row.totalCost;
  return 0;
}

function resolveSavedCost(row, currency) {
  if (!row || typeof row !== 'object') return 0;
  const target = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD';
  if (row.currency === target && isFiniteNum(row.cacheSaved)) return row.cacheSaved;
  if (isFiniteNum(row.cacheSavedUsd)) return convertCurrency(row.cacheSavedUsd, target);
  if (isFiniteNum(row.cacheSaved)) return row.cacheSaved;
  return 0;
}

/**
 * Renders a horizontal progress bar of exact visual width `barWidth`.
 */
function renderBar(ratio, barWidth, { ascii, style, fillStyle }) {
  const w = Math.max(0, Math.floor(barWidth));
  if (w === 0) return '';
  const clamped = isFiniteNum(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const filled = Math.round(clamped * w);
  const empty = Math.max(0, w - filled);
  const fillChar = ascii ? '#' : '█';
  const emptyChar = ascii ? '-' : '░';
  const fillFn = fillStyle ?? style.cyan;
  return (
    (filled > 0 ? fillFn(fillChar.repeat(filled)) : '') +
    (empty > 0 ? style.gray(emptyChar.repeat(empty)) : '')
  );
}

function severityStyle(pct, style) {
  if (!isFiniteNum(pct)) return style.gray;
  if (pct >= 85) return style.brightRed;
  if (pct >= 65) return style.brightYellow;
  return style.brightGreen;
}

// ---------------------------------------------------------------------------
// 4. Bilingual Labels (EN / ZH)
// ---------------------------------------------------------------------------

const I18N = Object.freeze({
  en: {
    appTitle: 'agy-ctx',
    noSession: 'No Session',
    noSessionHint: 'No Antigravity session detected in configured data roots.',
    tabsFull: ['1:Context', '2:Usage', '3:Cache', '4:Audit & Agents'],
    tabsShort: ['1:Ctx', '2:Use', '3:Cch', '4:Aud'],
    footerWideUnicode:
      '[1-4] Tabs  [j/k] Scroll  [r] Refresh  [L] EN/中文  [a] ASCII  [?] Help  [q] Quit',
    footerWideAscii:
      '[1-4] Tabs  [j/k] Scroll  [r] Refresh  [L] EN/ZH  [a] ASCII  [?] Help  [q] Quit',
    footerFullUnicode:
      '[1-4] Tabs [j/k] Scroll [r] Refresh [L] EN/中文 [a] ASCII [?] Help [q] Quit',
    footerFullAscii:
      '[1-4] Tabs [j/k] Scroll [r] Refresh [L] EN/ZH [a] ASCII [?] Help [q] Quit',
    footerMedUnicode: '[1-4]Tab [j/k]Scr [r]Ref [L]EN/中 [a]ASC [?]Help [q]Quit',
    footerMedAscii: '[1-4]Tab [j/k]Scr [r]Ref [L]Lang [a]ASC [?]Help [q]Quit',
    footerNarrow: '1-4:Tab j/k:Scr r:Ref L:Lng ?:Hlp q:Quit',
    refreshing: 'Refreshing...',
    helpTitle: 'Keyboard Shortcuts',
    helpCloseHint: 'Press ? or Esc to close help',
    helpBindings: [
      ['1 - 4', 'Switch tabs (Context / Usage / Cache / Audit)'],
      ['Tab / l / ->', 'Next tab'],
      ['S-Tab / h / <-', 'Previous tab'],
      ['j / k / Up/Dn', 'Scroll viewport down / up'],
      ['r', 'Refresh telemetry snapshot now'],
      ['L', 'Toggle language (EN / ZH)'],
      ['a', 'Toggle ASCII / Unicode mode'],
      ['?', 'Toggle this help overlay'],
      ['Esc / q / ^C', 'Close help or quit TUI'],
    ],
    // Tab 1: Context
    secContextWindow: 'CONTEXT WINDOW',
    secDimensions: '10-DIMENSION BREAKDOWN',
    secCompaction: 'COMPACTION ECONOMICS',
    secTopHogs: 'TOP CONTEXT HOGS',
    secDupReads: 'DUPLICATE FILE READS',
    usedLabel: 'Used',
    budgetLabel: 'Budget',
    physicalLabel: 'Physical',
    freeLabel: 'Free',
    overflowLabel: 'Overflow',
    sourceLabel: 'Source',
    postCompactTag: 'POST-COMPACT EST',
    orchestratorLabel: 'Orchestrator',
    plannerLabel: 'Planner',
    executorLabel: 'Executor',
    optimalTarget: 'Optimal Target',
    recommendation: 'Recommendation',
    readAmp: 'Read Amp',
    growthRate: 'Growth/Turn',
    turnsToOpt: 'To Optimal',
    turnsToAuto: 'To Auto-Compact',
    projSavings: '10-Turn Save',
    compactionRoi: 'Compaction ROI',
    compactions: 'compactions',
    freedAvg: 'avg freed',
    rework: 'rework',
    noHogs: 'No measurable tool context hogs in current session.',
    noDupReads: 'No redundant file reads detected.',
    dupReadsSummary: 'redundant reads',
    wastedLabel: 'wasted',
    dimensions: {
      systemPrompt: 'System Prompt',
      skills: 'Skills',
      rules: 'Rules',
      mcpTools: 'MCP Tools',
      files: 'Files',
      terminal: 'Terminal',
      web: 'Web',
      thinking: 'Thinking',
      assistant: 'Assistant',
      userMessages: 'User Messages',
    },
    dimensionsShort: {
      systemPrompt: 'System',
      skills: 'Skills',
      rules: 'Rules',
      mcpTools: 'MCP',
      files: 'Files',
      terminal: 'Term',
      web: 'Web',
      thinking: 'Think',
      assistant: 'Asst',
      userMessages: 'User',
    },
    recs: {
      stay: 'STAY',
      prepare: 'PREPARE',
      'compact-now': 'COMPACT NOW',
      overdue: 'OVERDUE',
      'insufficient-data': 'INSUFFICIENT DATA',
    },
    // Tab 2: Usage
    secPeriods: '5-PERIOD USAGE SUMMARY',
    secTokenCost: 'TOKENS & COST',
    secSpeed: 'SPEED & HEALTH',
    secModels: 'TOP MODELS',
    secWorkspaces: 'TOP WORKSPACES',
    secHeatmap: 'ACTIVITY HEATMAP',
    periodNames: {
      today: 'Today',
      week: 'Week',
      month: 'Month',
      year: 'Year',
      allTime: 'All',
    },
    freshInput: 'Fresh In',
    cacheRead: 'Cache Rd',
    output: 'Output',
    thinking: 'Thinking',
    compactionTok: 'Compact',
    total: 'Total',
    cost: 'Cost',
    cacheSaved: 'Cache Saved',
    hitRate: 'Hit',
    turns: 'Turns',
    sessions: 'Sess',
    avgSpeed: 'Avg',
    medSpeed: 'Med',
    peakSpeed: 'Peak',
    ttft: 'TTFT',
    errorRate: 'Errors',
    retries: 'Retries',
    buffered: 'Buffered Filtered',
    noUsageData: 'No usage ledger records available.',
    activeDays: 'active days',
    peakDay: 'peak',
    less: 'Less',
    more: 'More',
    // Tab 3: Cache
    secCacheSummary: 'CACHE EFFICIENCY & WARMTH',
    secModelTtl: 'ADAPTIVE PER-MODEL TTL',
    secCauses: '7-CAUSE MISS ATTRIBUTION',
    secSurvival: '8-BUCKET SURVIVAL CURVE',
    secBreakEvents: 'RECENT CACHE BREAKS',
    overallHit: 'Overall Hit',
    effScore: 'Score',
    savedTok: 'Saved',
    wastedTok: 'Wasted',
    breaks: 'Breaks',
    avoidable: 'avoidable',
    warmth: 'Warmth',
    remaining: 'rem',
    elapsed: 'idle',
    warmthStatus: {
      warm: 'WARM',
      cooling: 'COOLING',
      expired: 'EXPIRED',
      unknown: 'UNKNOWN',
    },
    causeLabels: {
      rewind: 'Rewind',
      skill: 'Skill Load',
      tools: 'Tool Change',
      plan_mode: 'Plan Mode',
      system_message: 'System Msg',
      error: 'Error/Retry',
      ttl_expired: 'TTL Expired',
      likely_ttl_expired: 'Likely TTL',
      cache_evicted: 'Evicted',
      compaction: 'Compaction',
      model_switch: 'Model Switch',
    },
    noTtlData: 'No model TTL observations yet.',
    noBreakEvents: 'No cache breaks observed in current session.',
    samples: 'samples',
    // Tab 4: Audit & Agents
    secStartupTax: 'STARTUP TAX AUDIT',
    secSubagents: 'SUBAGENT ROLLUP & ALERTS',
    secQuota: 'ACCOUNT QUOTA POOL',
    turn0Baseline: 'Turn-0 Always-On',
    onDemand: 'On-Demand',
    filesScanned: 'Scanned',
    wsInstructions: 'Instructions',
    alwaysRules: 'Rules',
    skillIndex: 'Skill Index',
    mcpSchemas: 'MCP Schemas',
    skillBodies: 'Skill Bodies',
    noStartupTax: 'No workspace startup tax audit data loaded.',
    parentAgent: 'Parent',
    childrenAgents: 'Children',
    combinedAgents: 'Combined',
    subagentShare: 'Subagent Share',
    maxDepth: 'Max Depth',
    noSubagents: 'No child subagents invoked in this session.',
    noAlerts: 'No runaway subagent alerts.',
    runawayAlerts: 'Runaway Alerts',
    quotaUnavailable: 'Account quota unavailable (run with quota enabled to inspect live 5h/7d pools).',
    resetsIn: 'resets',
    exhaustIn: 'est empty',
    paceLabels: {
      'under-pace': 'UNDER',
      'on-pace': 'ON-PACE',
      fast: 'FAST',
      critical: 'CRIT',
      expired: 'EXPIRED',
      unknown: 'UNKNOWN',
    },
  },
  zh: {
    appTitle: 'agy-ctx',
    noSession: '无活跃会话',
    noSessionHint: '在已配置的数据目录中未检测到 Antigravity 会话。',
    tabsFull: ['1:上下文', '2:用量', '3:缓存', '4:审计与代理'],
    tabsShort: ['1:上下文', '2:用量', '3:缓存', '4:审计'],
    footerWideUnicode:
      '[1-4] 切换  [j/k] 滚动  [r] 刷新  [L] EN/中文  [a] ASCII  [?] 帮助  [q] 退出',
    footerWideAscii:
      '[1-4] Tabs  [j/k] Scroll  [r] Refresh  [L] EN/ZH  [a] ASCII  [?] Help  [q] Quit',
    footerFullUnicode:
      '[1-4] 切换 [j/k] 滚动 [r] 刷新 [L] EN/中文 [a] ASCII [?] 帮助 [q] 退出',
    footerFullAscii:
      '[1-4] Tabs [j/k] Scroll [r] Refresh [L] EN/ZH [a] ASCII [?] Help [q] Quit',
    footerMedUnicode: '[1-4]切换 [j/k]滚动 [r]刷新 [L]中英 [a]ASCII [?]帮助 [q]退出',
    footerMedAscii: '[1-4]Tab [j/k]Scr [r]Ref [L]Lang [a]ASC [?]Help [q]Quit',
    footerNarrow: '1-4:切 j/k:滚 r:刷 L:语 ?:助 q:退',
    refreshing: '刷新中...',
    helpTitle: '快捷键帮助',
    helpCloseHint: '按 ? 或 Esc 关闭帮助面板',
    helpBindings: [
      ['1 - 4', '切换标签页 (上下文 / 用量 / 缓存 / 审计)'],
      ['Tab / l / →', '下一个标签页'],
      ['S-Tab / h / ←', '上一个标签页'],
      ['j / k / ↑↓', '向下 / 向上滚动内容'],
      ['r', '立即刷新当前遥测快照'],
      ['L', '切换界面语言 (中/英)'],
      ['a', '切换 ASCII / Unicode 显示模式'],
      ['?', '打开 / 关闭快捷键帮助'],
      ['Esc / q / ^C', '关闭帮助或退出界面'],
    ],
    // Tab 1: Context
    secContextWindow: '上下文窗口',
    secDimensions: '10 维度精确拆解',
    secCompaction: '压缩经济学',
    secTopHogs: '上下文占用大户',
    secDupReads: '重复读文件告警',
    usedLabel: '已用',
    budgetLabel: '有效预算',
    physicalLabel: '物理上限',
    freeLabel: '剩余',
    overflowLabel: '超额',
    sourceLabel: '数据源',
    postCompactTag: '压缩后估算',
    orchestratorLabel: '编排器',
    plannerLabel: '规划端',
    executorLabel: '执行端',
    optimalTarget: '最优压缩点',
    recommendation: '操作建议',
    readAmp: '读放大倍数',
    growthRate: '每轮增长',
    turnsToOpt: '距最优点',
    turnsToAuto: '距自动压缩',
    projSavings: '未来10轮可省',
    compactionRoi: '历史压缩 ROI',
    compactions: '次压缩',
    freedAvg: '平均释放',
    rework: '返工重读',
    noHogs: '当前会话暂无可测量的工具占用大户。',
    noDupReads: '未检测到重复读取文件。',
    dupReadsSummary: '次重复读取',
    wastedLabel: '浪费',
    dimensions: {
      systemPrompt: '系统提示词',
      skills: '技能指令',
      rules: '规则约束',
      mcpTools: 'MCP 工具',
      files: '文件读写',
      terminal: '终端输出',
      web: '网页抓取',
      thinking: '推理思考',
      assistant: '助手回复',
      userMessages: '用户消息',
    },
    dimensionsShort: {
      systemPrompt: '系统',
      skills: '技能',
      rules: '规则',
      mcpTools: 'MCP',
      files: '文件',
      terminal: '终端',
      web: '网页',
      thinking: '思考',
      assistant: '回复',
      userMessages: '用户',
    },
    recs: {
      stay: '继续观察',
      prepare: '准备压缩',
      'compact-now': '建议立即压缩',
      overdue: '已超阈值',
      'insufficient-data': '样本不足',
    },
    // Tab 2: Usage
    secPeriods: '五周期用量总览',
    secTokenCost: 'Token 构成与费用',
    secSpeed: '生成速度与健康度',
    secModels: '热门模型',
    secWorkspaces: '热门工作区',
    secHeatmap: '活跃热力图',
    periodNames: {
      today: '今日',
      week: '近7天',
      month: '近30天',
      year: '近1年',
      allTime: '累计',
    },
    freshInput: '新输入',
    cacheRead: '缓存读',
    output: '输出',
    thinking: '思考',
    compactionTok: '压缩',
    total: '总计',
    cost: '费用',
    cacheSaved: '缓存节省',
    hitRate: '命中',
    turns: '轮次',
    sessions: '会话',
    avgSpeed: '均值',
    medSpeed: '中位',
    peakSpeed: '峰值',
    ttft: '首字延迟',
    errorRate: '错误率',
    retries: '重试',
    buffered: '过滤突发',
    noUsageData: '暂无用量台账记录。',
    activeDays: '活跃天',
    peakDay: '峰值',
    less: '低',
    more: '高',
    // Tab 3: Cache
    secCacheSummary: '缓存命中与保鲜倒计时',
    secModelTtl: '自适应分模型 TTL',
    secCauses: '7 类失效归因',
    secSurvival: '8 分桶实证生存曲线',
    secBreakEvents: '近期缓存失效事件',
    overallHit: '总命中率',
    effScore: '效率分',
    savedTok: '节省',
    wastedTok: '浪费',
    breaks: '失效',
    avoidable: '可避免',
    warmth: '缓存热度',
    remaining: '剩',
    elapsed: '已闲置',
    warmthStatus: {
      warm: '温热',
      cooling: '冷却中',
      expired: '已过期',
      unknown: '未知',
    },
    causeLabels: {
      rewind: '对话回溯',
      skill: '技能加载',
      tools: '工具变更',
      plan_mode: '计划模式',
      system_message: '系统消息',
      error: '报错重试',
      ttl_expired: 'TTL 过期',
      likely_ttl_expired: '疑似过期',
      cache_evicted: '服务端驱逐',
      compaction: '上下文压缩',
      model_switch: '模型切换',
    },
    noTtlData: '暂无模型 TTL 观测样本。',
    noBreakEvents: '当前会话未观察到缓存失效事件。',
    samples: '样本',
    // Tab 4: Audit & Agents
    secStartupTax: '启动税审计',
    secSubagents: '子智能体汇总与告警',
    secQuota: '账号配额池',
    turn0Baseline: 'Turn-0 常驻基线',
    onDemand: '按需加载',
    filesScanned: '已扫描',
    wsInstructions: '工作区指令',
    alwaysRules: '常驻规则',
    skillIndex: '技能索引',
    mcpSchemas: 'MCP 声明',
    skillBodies: '技能正文',
    noStartupTax: '未加载工作区启动税审计数据。',
    parentAgent: '主会话',
    childrenAgents: '子代理合计',
    combinedAgents: '总计',
    subagentShare: '子代理占比',
    maxDepth: '最大深度',
    noSubagents: '本会话未调用子智能体。',
    noAlerts: '无失控子智能体告警。',
    runawayAlerts: '失控告警',
    quotaUnavailable: '账号配额暂不可用（开启配额读取后可查看 5h/7d 实时余量）。',
    resetsIn: '重置',
    exhaustIn: '预计耗尽',
    paceLabels: {
      'under-pace': '充裕',
      'on-pace': '均衡',
      fast: '偏快',
      critical: '告急',
      expired: '已重置',
      unknown: '未知',
    },
  },
});

function resolveTabIndex(rawTab) {
  if (typeof rawTab === 'number' && Number.isFinite(rawTab)) {
    const n = Math.trunc(rawTab);
    if (n >= 0 && n < TUI_TABS.length) return n;
  }
  if (typeof rawTab === 'string') {
    const trimmed = rawTab.trim().toLowerCase();
    const byName = TUI_TABS.indexOf(trimmed);
    if (byName >= 0) return byName;
    if (/^[1-4]$/.test(trimmed)) return Number(trimmed) - 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 5. Pure State Machine (`createTuiState`, `reduceTuiAction`)
// ---------------------------------------------------------------------------

/**
 * Creates a clean, immutable-friendly TUI state object.
 *
 * @param {{
 *   snapshot?: any,
 *   ledger?: any,
 *   startupTax?: any,
 *   quota?: any,
 *   options?: {
 *     tab?: number | string,
 *     lang?: 'en' | 'zh',
 *     ascii?: boolean,
 *     color?: boolean,
 *     noColor?: boolean,
 *     currency?: string,
 *     range?: string,
 *     nowMs?: number,
 *     statusNotice?: string,
 *     env?: Record<string, string | undefined>,
 *   }
 * }} [params]
 */
export function createTuiState({ snapshot = null, ledger = null, startupTax = null, quota = null, options = {} } = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const env = safeOpts.env ?? process.env;

  let color;
  if (safeOpts.color === false || safeOpts.noColor === true) {
    color = false;
  } else if (safeOpts.color === true) {
    color = true;
  } else {
    color = !(env && typeof env.NO_COLOR === 'string' && env.NO_COLOR.length > 0);
  }

  const lang = safeOpts.lang === 'zh' ? 'zh' : 'en';
  const ascii = Boolean(safeOpts.ascii);
  const currency =
    typeof safeOpts.currency === 'string' && safeOpts.currency.trim()
      ? safeOpts.currency.trim().toUpperCase()
      : 'USD';
  const range =
    typeof safeOpts.range === 'string' && safeOpts.range.trim()
      ? safeOpts.range.trim()
      : (typeof ledger?.range === 'string' && ledger.range ? ledger.range : '7d');
  const lastRefreshMs =
    isFiniteNum(safeOpts.nowMs)
      ? safeOpts.nowMs
      : isFiniteNum(snapshot?.generatedAtMs)
        ? snapshot.generatedAtMs
        : isFiniteNum(ledger?.generatedAtMs)
          ? ledger.generatedAtMs
          : Date.now();

  return {
    activeTab: resolveTabIndex(safeOpts.tab),
    scrollOffset: 0,
    showHelp: false,
    lang,
    ascii,
    color,
    currency,
    range,
    lastRefreshMs,
    data: {
      snapshot: snapshot ?? null,
      ledger: ledger ?? null,
      startupTax: startupTax ?? snapshot?.startupTax ?? null,
      quota: quota ?? snapshot?.quota ?? null,
    },
    statusNotice: typeof safeOpts.statusNotice === 'string' ? safeOpts.statusNotice : '',
  };
}

/**
 * Pure key-event reducer for the 4-tab TUI. Never mutates `state`.
 *
 * @param {ReturnType<typeof createTuiState>} state
 * @param {string | Buffer} keyInput
 * @returns {{ state: ReturnType<typeof createTuiState>, shouldQuit: boolean, shouldRefresh: boolean }}
 */
export function reduceTuiAction(state, keyInput) {
  const key = Buffer.isBuffer(keyInput) ? keyInput.toString('utf8') : String(keyInput ?? '');
  if (!key) {
    return { state, shouldQuit: false, shouldRefresh: false };
  }

  // Direct tab select: '1'..'4'
  if (key === '1' || key === '2' || key === '3' || key === '4') {
    const nextTab = Number(key) - 1;
    return {
      state: {
        ...state,
        activeTab: nextTab,
        scrollOffset: 0,
        showHelp: false,
        statusNotice: '',
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Next tab: Tab, Right arrow (CSI/SS3), 'l'
  if (key === '\t' || key === '\x1b[C' || key === '\x1bOC' || key === 'l') {
    return {
      state: {
        ...state,
        activeTab: (state.activeTab + 1) % TUI_TABS.length,
        scrollOffset: 0,
        showHelp: false,
        statusNotice: '',
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Previous tab: Shift+Tab, Left arrow (CSI/SS3), 'h'
  if (key === '\x1b[Z' || key === '\x1b[D' || key === '\x1bOD' || key === 'h') {
    return {
      state: {
        ...state,
        activeTab: (state.activeTab - 1 + TUI_TABS.length) % TUI_TABS.length,
        scrollOffset: 0,
        showHelp: false,
        statusNotice: '',
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Scroll down: Down arrow (CSI/SS3), 'j'
  if (key === '\x1b[B' || key === '\x1bOB' || key === 'j') {
    return {
      state: {
        ...state,
        scrollOffset: Math.max(0, state.scrollOffset + 1),
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Scroll up: Up arrow (CSI/SS3), 'k'
  if (key === '\x1b[A' || key === '\x1bOA' || key === 'k') {
    return {
      state: {
        ...state,
        scrollOffset: Math.max(0, state.scrollOffset - 1),
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Page Down / Page Up convenience
  if (key === '\x1b[6~') {
    return {
      state: {
        ...state,
        scrollOffset: Math.max(0, state.scrollOffset + 5),
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }
  if (key === '\x1b[5~') {
    return {
      state: {
        ...state,
        scrollOffset: Math.max(0, state.scrollOffset - 5),
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Refresh
  if (key === 'r') {
    const notice = state.lang === 'zh' && !state.ascii ? I18N.zh.refreshing : I18N.en.refreshing;
    return {
      state: {
        ...state,
        statusNotice: notice,
      },
      shouldQuit: false,
      shouldRefresh: true,
    };
  }

  // Toggle language EN <-> ZH
  if (key === 'L') {
    return {
      state: {
        ...state,
        lang: state.lang === 'zh' ? 'en' : 'zh',
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Toggle ASCII mode
  if (key === 'a') {
    return {
      state: {
        ...state,
        ascii: !state.ascii,
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Toggle Help overlay
  if (key === '?') {
    return {
      state: {
        ...state,
        showHelp: !state.showHelp,
        scrollOffset: 0,
      },
      shouldQuit: false,
      shouldRefresh: false,
    };
  }

  // Quit: 'q' or Ctrl+C
  if (key === 'q' || key === '\x03') {
    return {
      state,
      shouldQuit: true,
      shouldRefresh: false,
    };
  }

  // Escape: close help if open, else quit
  if (key === '\x1b') {
    if (state.showHelp) {
      return {
        state: {
          ...state,
          showHelp: false,
          scrollOffset: 0,
        },
        shouldQuit: false,
        shouldRefresh: false,
      };
    }
    return {
      state,
      shouldQuit: true,
      shouldRefresh: false,
    };
  }

  return { state, shouldQuit: false, shouldRefresh: false };
}

// ---------------------------------------------------------------------------
// 6. Chrome Renderers (Header, Tab Bar, Divider, Help Overlay, Footer)
// ---------------------------------------------------------------------------

function sectionHeading(title, ctx) {
  const { width, ascii, style } = ctx;
  const marker = ascii ? '==' : '▸';
  const line = `${style.brightCyan(marker)} ${style.bold(title)}`;
  const usedW = visualWidth(line);
  const rem = width - usedW - 1;
  if (rem >= 3) {
    const rule = (ascii ? '-' : '─').repeat(rem);
    return `${line} ${style.gray(rule)}`;
  }
  return line;
}

function renderHeader(state, ctx) {
  const { width, ascii, style, t } = ctx;
  const snap = state.data?.snapshot;
  const modelName =
    snap?.found && snap?.context?.modelInfo?.displayName
      ? snap.context.modelInfo.displayName
      : snap?.context?.modelInfo?.id && snap.context.modelInfo.id !== 'unknown'
        ? snap.context.modelInfo.id
        : t.noSession;

  const rawSource = snap?.found ? (snap?.context?.dataSource ?? 'empty') : 'empty';
  const shortSourceMap = {
    'provider-usage': 'usage',
    'post-compact-estimate': 'compact-est',
    'client-estimate': 'client-est',
    transcript: 'jsonl',
    empty: 'empty',
  };
  const badgeText = width < 58 ? (shortSourceMap[rawSource] ?? rawSource) : rawSource;
  const sourceBadge = style.cyan(`[${badgeText}]`);
  const rangeTag = width >= 72 ? ` ${style.dim(state.range)}` : '';
  const right = `${sourceBadge}${rangeTag}`;

  const sep = ascii ? ' | ' : ' · ';
  const left = `${style.brightCyan(t.appTitle)}${style.gray(sep)}${style.white(modelName)}`;
  return flexRow(left, right, width, ascii);
}

function renderTabBar(state, ctx) {
  const { width, ascii, style, t } = ctx;
  const labels = width < 56 ? t.tabsShort : t.tabsFull;
  const parts = labels.map((label, idx) => {
    const active = idx === state.activeTab;
    if (active) {
      if (style.enabled) {
        return style.activeTab(` ${label} `);
      }
      return `[${label}]`;
    }
    return style.dim(width < 56 ? ` ${label} ` : ` ${label} `);
  });
  const sep = width < 50 ? '' : ' ';
  return parts.join(sep);
}

function renderDivider(state, totalLines, effectiveScroll, viewportHeight, ctx) {
  const { width, ascii, style } = ctx;
  const ruleChar = ascii ? '-' : '─';

  let leftTag = '';
  if (state.statusNotice) {
    leftTag = ` [${state.statusNotice}] `;
  }

  let rightTag = '';
  if (totalLines > viewportHeight) {
    const start = effectiveScroll + 1;
    const end = Math.min(totalLines, effectiveScroll + viewportHeight);
    const arrow =
      effectiveScroll === 0
        ? (ascii ? 'v' : '▼')
        : end >= totalLines
          ? (ascii ? '^' : '▲')
          : (ascii ? '^v' : '▲▼');
    rightTag = ` ${start}-${end}/${totalLines} ${arrow} `;
  }

  const leftW = visualWidth(leftTag);
  const rightW = visualWidth(rightTag);
  const avail = width - leftW - rightW;

  if (avail >= 2) {
    return (
      (leftTag ? style.yellow(leftTag) : '') +
      style.gray(ruleChar.repeat(avail)) +
      (rightTag ? style.dim(rightTag) : '')
    );
  }
  return style.gray(ruleChar.repeat(Math.max(1, width)));
}

function renderFooter(ctx) {
  const { width, ascii, style, t } = ctx;
  let text;
  if (width >= 84) {
    text = ascii ? t.footerWideAscii : t.footerWideUnicode;
  } else if (width >= 76) {
    text = ascii ? t.footerFullAscii : t.footerFullUnicode;
  } else if (width >= 54) {
    text = ascii ? t.footerMedAscii : t.footerMedUnicode;
  } else {
    text = t.footerNarrow;
  }
  return style.dim(text);
}

function buildHelpOverlayLines(ctx) {
  const { width, ascii, style, t } = ctx;
  const lines = [];
  const boxW = Math.max(12, Math.min(width, 72));
  const innerW = Math.max(8, boxW - 4);
  const tl = ascii ? '+' : '┌';
  const tr = ascii ? '+' : '┐';
  const bl = ascii ? '+' : '└';
  const br = ascii ? '+' : '┘';
  const h = ascii ? '-' : '─';
  const v = ascii ? '|' : '│';

  const topTitle = ` ${t.helpTitle} `;
  const titleW = visualWidth(topTitle);
  const remTop = Math.max(0, boxW - 2 - titleW);
  const leftBar = h.repeat(Math.min(2, remTop));
  const rightBar = h.repeat(Math.max(0, remTop - leftBar.length));
  lines.push(style.cyan(`${tl}${leftBar}`) + style.brightCyan(topTitle) + style.cyan(`${rightBar}${tr}`));

  const keyColW = Math.max(10, Math.min(16, Math.floor(innerW * 0.38)));
  const descColW = Math.max(4, innerW - keyColW - 1);

  for (const [k, desc] of t.helpBindings) {
    const keyPart = padRight(style.brightYellow(k), keyColW, ascii);
    const descPart = padRight(desc, descColW, ascii);
    lines.push(`${style.cyan(v)} ${keyPart} ${descPart} ${style.cyan(v)}`);
  }

  const hintText = padRight(style.dim(t.helpCloseHint), innerW, ascii);
  lines.push(`${style.cyan(v)} ${hintText} ${style.cyan(v)}`);
  lines.push(style.cyan(`${bl}${h.repeat(Math.max(0, boxW - 2))}${br}`));

  return lines;
}

// ---------------------------------------------------------------------------
// 7. Tab 1: Context Window, 10-Dimension Breakdown, Compaction Econ, Hogs, Dups
// ---------------------------------------------------------------------------

function buildContextTabLines(state, ctx) {
  const { width, ascii, lang, style, t } = ctx;
  const snap = state.data?.snapshot;
  const c = snap?.context;
  const comp = snap?.compaction;
  const lines = [];

  if (!snap || !c) {
    lines.push(sectionHeading(t.secContextWindow, ctx));
    lines.push(style.dim(t.noSessionHint));
    return lines;
  }

  // 1. Context Window Gauge
  lines.push(sectionHeading(t.secContextWindow, ctx));
  const usedPct = isFiniteNum(c.usedPct) ? c.usedPct : 0;
  const physPct = isFiniteNum(c.physicalUsedPct) ? c.physicalUsedPct : 0;
  const pctText = fmtPercent(usedPct, { ascii });
  const ratioText = `${fmtTokens(c.usedTokens, { lang, ascii })}/${fmtTokens(c.effectiveBudgetTokens, { lang, ascii })}`;
  const gaugeSuffix = ` ${pctText} (${ratioText})`;
  const barW = Math.max(6, Math.min(34, width - visualWidth(gaugeSuffix) - 3));
  const bar = renderBar(usedPct / 100, barW, {
    ascii,
    style,
    fillStyle: severityStyle(usedPct, style),
  });
  lines.push(`[${bar}]${severityStyle(usedPct, style)(` ${pctText}`)} ${style.dim(`(${ratioText})`)}`);

  const spacePart =
    c.overflowTokens > 0
      ? style.brightRed(`${t.overflowLabel}: ${fmtTokens(c.overflowTokens, { lang, ascii })}`)
      : `${t.freeLabel}: ${style.green(fmtTokens(c.freeSpaceTokens, { lang, ascii }))}`;

  const physPart = `${t.physicalLabel}: ${fmtTokens(c.physicalWindowTokens, { lang, ascii })} (${fmtPercent(physPct, { ascii })})`;
  const srcPart = `${t.sourceLabel}: ${c.dataSource || 'empty'}${c.postCompactPending ? ` [${t.postCompactTag}]` : ''}`;

  if (width >= 68) {
    lines.push(`${spacePart}  ${style.dim('|')}  ${physPart}`);
    lines.push(style.dim(`${srcPart}  |  ${t.budgetLabel}: ${c.budgetSource || dash(ascii)}`));
  } else {
    lines.push(`${spacePart} ${style.dim('|')} ${fmtTokens(c.physicalWindowTokens, { lang, ascii })}`);
    lines.push(style.dim(srcPart));
  }

  if (c.orchestrator?.isOrchestrator) {
    const p = c.orchestrator.planner ?? {};
    const e = c.orchestrator.executor ?? {};
    lines.push(
      `${style.magenta(t.orchestratorLabel)}: ${t.plannerLabel} ${fmtTokens(p.latestUsedTokens ?? 0, { lang, ascii })} (${p.generations ?? 0}) / ${t.executorLabel} ${fmtTokens(e.latestUsedTokens ?? 0, { lang, ascii })} (${e.generations ?? 0})`,
    );
  }

  lines.push('');

  // 2. 10-Dimension Breakdown
  lines.push(sectionHeading(t.secDimensions, ctx));
  const dims =
    Array.isArray(c.dimensions) && c.dimensions.length > 0
      ? c.dimensions
      : CONTEXT_DIMENSIONS.map((key) => ({ key, tokens: 0, pctOfUsed: 0 }));

  const compact = width < 54;
  const labelW = compact ? 8 : 14;
  const pctW = 6;
  const tokW = compact ? 6 : 8;
  const dimBarW = Math.max(4, Math.min(28, width - labelW - pctW - tokW - 4));

  for (const dim of dims) {
    const labelMap = compact ? t.dimensionsShort : t.dimensions;
    const rawLabel = labelMap[dim.key] ?? dim.label ?? dim.key;
    const labelCell = padRight(rawLabel, labelW, ascii);
    const pct = isFiniteNum(dim.pctOfUsed) ? dim.pctOfUsed : 0;
    const dBar = renderBar(pct / 100, dimBarW, {
      ascii,
      style,
      fillStyle: pct >= 35 ? style.yellow : style.cyan,
    });
    const pctCell = padLeft(fmtPercent(pct, { ascii }), pctW, ascii);
    const tokCell = padLeft(fmtTokens(dim.tokens ?? 0, { lang, ascii }), tokW, ascii);
    lines.push(`${labelCell} ${dBar} ${pctCell} ${style.dim(tokCell)}`);
  }

  lines.push('');

  // 3. Compaction Economics Card
  lines.push(sectionHeading(t.secCompaction, ctx));
  if (comp) {
    const recKey = comp.recommendation || 'insufficient-data';
    const recText = t.recs[recKey] ?? recKey.toUpperCase();
    const recColor =
      recKey === 'overdue'
        ? style.brightRed
        : recKey === 'compact-now'
          ? style.brightYellow
          : recKey === 'prepare'
            ? style.yellow
            : recKey === 'stay'
              ? style.brightGreen
              : style.dim;

    const optStr = isFiniteNum(comp.optimalTargetTokens)
      ? fmtTokens(comp.optimalTargetTokens, { lang, ascii })
      : dash(ascii);
    const bandStr =
      Array.isArray(comp.optimalBandTokens) && comp.optimalBandTokens.length === 2
        ? ` (${fmtTokens(comp.optimalBandTokens[0], { lang, ascii })}-${fmtTokens(comp.optimalBandTokens[1], { lang, ascii })})`
        : '';
    const ampStr = isFiniteNum(comp.readAmplification) ? `${comp.readAmplification.toFixed(2)}x` : dash(ascii);
    const growthStr =
      isFiniteNum(comp.avgGrowthPerTurnTokens) && comp.avgGrowthPerTurnTokens > 0
        ? `+${fmtTokens(comp.avgGrowthPerTurnTokens, { lang, ascii })}`
        : dash(ascii);

    lines.push(`${t.recommendation}: ${recColor(recText)}  ${t.optimalTarget}: ${style.white(optStr)}${width >= 60 ? style.dim(bandStr) : ''}`);
    lines.push(
      `${t.readAmp}: ${style.cyan(ampStr)}  ${t.growthRate}: ${growthStr}  ${t.projSavings}: ${style.green(fmtTokens(comp.estimatedSavingsNext10TurnsTokens ?? 0, { lang, ascii }))}`,
    );

    const turnsOpt = isFiniteNum(comp.turnsUntilOptimal) ? `${comp.turnsUntilOptimal}` : dash(ascii);
    const turnsAuto = isFiniteNum(comp.turnsUntilAutoCompact) ? `${comp.turnsUntilAutoCompact}` : dash(ascii);
    const roi = comp.roiSummary ?? {};
    const roiCount = roi.totalCompactions ?? 0;
    const roiRatioStr = isFiniteNum(roi.avgRoiRatio) ? `${Math.round(roi.avgRoiRatio * 100)}%` : dash(ascii);

    if (roiCount > 0) {
      lines.push(
        `${t.compactionRoi}: ${roiCount} ${t.compactions}, ${t.freedAvg} ${fmtPercent(roi.avgFreedPct ?? 0, { ascii })}, ${t.rework} ${fmtTokens(roi.totalReworkTokens ?? 0, { lang, ascii })} (ROI ${roiRatioStr})`,
      );
    } else {
      lines.push(
        style.dim(`${t.turnsToOpt}: ${turnsOpt}  |  ${t.turnsToAuto}: ${turnsAuto}  |  ${t.compactionRoi}: 0 ${t.compactions}`),
      );
    }
  } else {
    lines.push(style.dim(dash(ascii)));
  }

  lines.push('');

  // 4. Top Context Hogs
  lines.push(sectionHeading(t.secTopHogs, ctx));
  const hogs = Array.isArray(c.topHogs) ? c.topHogs.slice(0, 6) : [];
  if (hogs.length === 0) {
    lines.push(style.dim(t.noHogs));
  } else {
    const shareW = 6;
    const hTokW = compact ? 6 : 8;
    const catW = compact ? 6 : 10;
    const targetW = Math.max(8, width - 3 - catW - hTokW - shareW - 4);
    for (const hog of hogs) {
      const rank = `#${hog.rank ?? 0}`;
      const cat = padRight(String(hog.toolName || hog.category || 'tool'), catW, ascii);
      const tgt = padRight(shortenPath(hog.target || '', targetW, ascii), targetW, ascii);
      const tok = padLeft(fmtTokens(hog.estimatedTokens ?? 0, { lang, ascii }), hTokW, ascii);
      const shr = padLeft(fmtPercent(hog.shareOfUsedPct ?? 0, { ascii }), shareW, ascii);
      lines.push(`${style.dim(rank)} ${style.cyan(cat)} ${tgt} ${tok} ${style.dim(shr)}`);
    }
  }

  lines.push('');

  // 5. Duplicate File Reads Alert
  lines.push(sectionHeading(t.secDupReads, ctx));
  const dups = c.duplicateReads;
  if (!dups || (dups.duplicateReadCount ?? 0) === 0) {
    lines.push(style.green(t.noDupReads));
  } else {
    lines.push(
      style.brightYellow(
        `${dups.duplicateReadCount} ${t.dupReadsSummary} (${fmtTokens(dups.wastedTokens ?? 0, { lang, ascii })} ${t.wastedLabel})`,
      ),
    );
    const files = Array.isArray(dups.files) ? dups.files.slice(0, 4) : [];
    const fTokW = 8;
    const fCntW = 7;
    const pathW = Math.max(10, width - fTokW - fCntW - 4);
    for (const f of files) {
      const p = padRight(shortenPath(f.path, pathW, ascii), pathW, ascii);
      const cnt = padLeft(`${f.readCount ?? 0}x(+${f.redundantReads ?? 0})`, fCntW, ascii);
      const wt = padLeft(fmtTokens(f.estimatedWastedTokens ?? 0, { lang, ascii }), fTokW, ascii);
      lines.push(`  ${p} ${style.yellow(cnt)} ${style.dim(wt)}`);
    }
  }

  return lines;
}

// ---------------------------------------------------------------------------
// 8. Tab 2: Usage Ledger, 5-Period Strip, Cost/Savings, Speed, Models, Heatmap
// ---------------------------------------------------------------------------

function buildUsageTabLines(state, ctx) {
  const { width, ascii, lang, style, t } = ctx;
  const ledger = state.data?.ledger;
  const snap = state.data?.snapshot;
  const currency = state.currency;
  const lines = [];

  const totals = ledger?.totals ?? snap?.tokens ?? null;
  const speed = ledger?.speed?.sampleCount > 0 ? ledger.speed : (snap?.speed ?? ledger?.speed ?? null);

  // 1. 5-Period Summary Strip
  lines.push(sectionHeading(t.secPeriods, ctx));
  const periods = ledger?.periods;
  if (periods) {
    const keys = ['today', 'week', 'month', 'year', 'allTime'];
    if (width >= 76) {
      // Compact 5-column header + tokens + cost rows
      const colW = Math.floor((width - 4) / 5);
      const row1 = keys.map((k) => padRight(style.bold(t.periodNames[k]), colW, ascii)).join(' ');
      const row2 = keys
        .map((k) => padRight(style.cyan(fmtTokens(periods[k]?.totalTokens ?? 0, { lang, ascii })), colW, ascii))
        .join(' ');
      const row3 = keys
        .map((k) => padRight(style.green(fmtCurrency(resolveCost(periods[k], currency), currency, { ascii })), colW, ascii))
        .join(' ');
      const row4 = keys
        .map((k) => padRight(style.dim(`${periods[k]?.sessions ?? 0}s/${periods[k]?.turns ?? 0}t`), colW, ascii))
        .join(' ');
      lines.push(row1, row2, row3, row4);
    } else {
      const pW = 8;
      const tW = 8;
      const cW = 9;
      const sW = Math.max(6, width - pW - tW - cW - 3);
      for (const k of keys) {
        const p = periods[k] ?? {};
        const name = padRight(t.periodNames[k], pW, ascii);
        const tok = padLeft(fmtTokens(p.totalTokens ?? 0, { lang, ascii }), tW, ascii);
        const cost = padLeft(fmtCurrency(resolveCost(p, currency), currency, { ascii }), cW, ascii);
        const meta = padLeft(`${p.sessions ?? 0}s/${p.turns ?? 0}t`, sW, ascii);
        lines.push(`${style.bold(name)} ${style.cyan(tok)} ${style.green(cost)} ${style.dim(meta)}`);
      }
    }
  } else {
    lines.push(style.dim(t.noUsageData));
  }

  lines.push('');

  // 2. Token Breakdown + Cost & Cache Savings
  lines.push(sectionHeading(t.secTokenCost, ctx));
  if (totals) {
    const costStr = fmtCurrency(resolveCost(totals, currency), currency, { ascii });
    const savedStr = fmtCurrency(resolveSavedCost(totals, currency), currency, { ascii });
    const hitStr = fmtPercent(totals.cacheHitPct ?? 0, { ascii });

    lines.push(
      `${t.total}: ${style.white(fmtTokens(totals.totalTokens ?? 0, { lang, ascii }))}  ${t.cost}: ${style.brightYellow(costStr)}  ${t.cacheSaved}: ${style.brightGreen(savedStr)}`,
    );
    lines.push(
      `${t.freshInput}: ${fmtTokens(totals.freshInputTokens ?? 0, { lang, ascii })}  ${t.cacheRead}: ${style.cyan(fmtTokens(totals.cacheReadTokens ?? 0, { lang, ascii }))} (${hitStr})`,
    );
    lines.push(
      `${t.output}: ${fmtTokens(totals.outputTokens ?? 0, { lang, ascii })}  ${t.thinking}: ${fmtTokens(totals.thinkingTokens ?? 0, { lang, ascii })}  ${t.compactionTok}: ${fmtTokens(totals.compactionTokens ?? 0, { lang, ascii })}`,
    );
  } else {
    lines.push(style.dim(t.noUsageData));
  }

  lines.push('');

  // 3. Speed & Health
  lines.push(sectionHeading(t.secSpeed, ctx));
  if (speed && (speed.sampleCount ?? 0) > 0) {
    lines.push(
      `${t.avgSpeed}: ${style.cyan(fmtTps(speed.avgTps, { ascii }))}  ${t.medSpeed}: ${fmtTps(speed.medianTps, { ascii })}  ${t.peakSpeed}: ${style.green(fmtTps(speed.peakTps, { ascii }))}`,
    );
    lines.push(
      `${t.ttft} P50/P90: ${fmtDuration(speed.ttftP50Ms, { lang, ascii })}/${fmtDuration(speed.ttftP90Ms, { lang, ascii })}  ${t.errorRate}: ${fmtPercent(speed.errorRatePct ?? 0, { ascii })}  ${t.retries}: ${speed.totalRetries ?? 0}`,
    );
    if (width >= 56 && (speed.bufferedFlushCount ?? 0) > 0) {
      lines.push(
        style.dim(`${t.buffered}: ${speed.bufferedFlushCount} (${speed.validTpsSamples ?? 0}/${speed.sampleCount} valid)`),
      );
    }
  } else {
    lines.push(style.dim(`${t.avgSpeed}: ${dash(ascii)}  ${t.ttft}: ${dash(ascii)}  ${t.errorRate}: 0.0%`));
  }

  lines.push('');

  // 4. Top Models
  lines.push(sectionHeading(t.secModels, ctx));
  const models = Array.isArray(ledger?.byModel) ? ledger.byModel.slice(0, 5) : [];
  if (models.length === 0) {
    lines.push(style.dim(t.noUsageData));
  } else {
    const compact = width < 56;
    const costW = compact ? 7 : 9;
    const hitW = compact ? 0 : 6;
    const tokW = compact ? 7 : 8;
    const turnW = compact ? 4 : 6;
    const nameW = Math.max(8, width - costW - hitW - tokW - turnW - (compact ? 3 : 4));
    for (const m of models) {
      const nm = padRight(m.displayName || m.modelId || 'unknown', nameW, ascii);
      const tr = padLeft(`${m.turns ?? 0}t`, turnW, ascii);
      const tk = padLeft(fmtTokens(m.totalTokens ?? 0, { lang, ascii }), tokW, ascii);
      const cs = padLeft(fmtCurrency(resolveCost(m, currency), currency, { ascii }), costW, ascii);
      if (compact) {
        lines.push(`${nm} ${style.dim(tr)} ${style.cyan(tk)} ${style.green(cs)}`);
      } else {
        const ht = padLeft(fmtPercent(m.cacheHitPct ?? 0, { ascii }), hitW, ascii);
        lines.push(`${nm} ${style.dim(tr)} ${style.cyan(tk)} ${style.dim(ht)} ${style.green(cs)}`);
      }
    }
  }

  lines.push('');

  // 5. Top Workspaces
  lines.push(sectionHeading(t.secWorkspaces, ctx));
  const workspaces = Array.isArray(ledger?.byWorkspace) ? ledger.byWorkspace.slice(0, 4) : [];
  if (workspaces.length === 0) {
    lines.push(style.dim(t.noUsageData));
  } else {
    const costW = width < 56 ? 7 : 9;
    const tokW = width < 56 ? 7 : 8;
    const sessW = 5;
    const wsW = Math.max(8, width - costW - tokW - sessW - 3);
    for (const ws of workspaces) {
      const shortWs =
        ws.workspace && ws.workspace !== 'unknown'
          ? path.basename(String(ws.workspace).replace(/\\/g, '/')) || ws.workspace
          : 'unknown';
      const name = padRight(shortenPath(shortWs, wsW, ascii), wsW, ascii);
      const ss = padLeft(`${ws.sessions ?? 0}s`, sessW, ascii);
      const tk = padLeft(fmtTokens(ws.totalTokens ?? 0, { lang, ascii }), tokW, ascii);
      const cs = padLeft(fmtCurrency(resolveCost(ws, currency), currency, { ascii }), costW, ascii);
      lines.push(`${name} ${style.dim(ss)} ${style.cyan(tk)} ${style.green(cs)}`);
    }
  }

  lines.push('');

  // 6. Compact Activity Heatmap Strip
  lines.push(sectionHeading(t.secHeatmap, ctx));
  const hm = ledger?.heatmap52w;
  if (hm && Array.isArray(hm.weeks) && hm.weeks.length > 0) {
    const glyphs = ascii ? ['.', ':', '-', '=', '#'] : ['·', '░', '▒', '▓', '█'];
    const colorizeCell = (lvl) => {
      const ch = glyphs[Math.max(0, Math.min(4, lvl | 0))];
      if (!style.enabled) return ch;
      if (lvl <= 0) return style.gray(ch);
      if (lvl === 1) return style.dim(style.green(ch));
      if (lvl === 2) return style.green(ch);
      if (lvl === 3) return style.brightGreen(ch);
      return style.brightCyan(ch);
    };

    const maxCols = Math.max(8, Math.min(hm.weeks.length, width - 8));
    const recentWeeks = hm.weeks.slice(-maxCols);
    if (width >= 52) {
      const dayLabels = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
      for (let d = 0; d < 7; d++) {
        let row = `${style.dim(dayLabels[d])} `;
        for (const wk of recentWeeks) {
          const cell = wk[d];
          row += cell ? colorizeCell(cell.level) : ' ';
        }
        lines.push(row);
      }
    } else {
      // Ultra-compact single-line weekly max intensity strip for 40-col terminals
      let strip = '';
      for (const wk of recentWeeks) {
        let maxLvl = 0;
        for (const cell of wk) {
          if ((cell?.level ?? 0) > maxLvl) maxLvl = cell.level;
        }
        strip += colorizeCell(maxLvl);
      }
      lines.push(`${t.less} ${strip} ${t.more}`);
    }
    lines.push(
      style.dim(
        `${hm.activeDays ?? 0} ${t.activeDays}  |  ${t.peakDay}: ${fmtTokens(hm.maxDayTokens ?? 0, { lang, ascii })}  |  ${t.less} ${glyphs.join('')} ${t.more}`,
      ),
    );
  } else {
    lines.push(style.dim(t.noUsageData));
  }

  return lines;
}

// ---------------------------------------------------------------------------
// 9. Tab 3: Cache Forensics, Warmth, Per-Model TTL, 7-Cause, 8-Bucket Curve
// ---------------------------------------------------------------------------

const PRIMARY_SEVEN_CAUSES = Object.freeze([
  CACHE_MISS_CAUSES.TTL_EXPIRED,
  CACHE_MISS_CAUSES.REWIND,
  CACHE_MISS_CAUSES.SKILL,
  CACHE_MISS_CAUSES.TOOLS,
  CACHE_MISS_CAUSES.PLAN_MODE,
  CACHE_MISS_CAUSES.SYSTEM_MESSAGE,
  CACHE_MISS_CAUSES.ERROR,
]);

const EXTRA_CAUSES = Object.freeze([
  CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED,
  CACHE_MISS_CAUSES.CACHE_EVICTED,
  CACHE_MISS_CAUSES.COMPACTION,
  CACHE_MISS_CAUSES.MODEL_SWITCH,
]);

function buildCacheTabLines(state, ctx) {
  const { width, ascii, lang, style, t } = ctx;
  const snap = state.data?.snapshot;
  const cache = snap?.cache;
  const lines = [];

  if (!cache) {
    lines.push(sectionHeading(t.secCacheSummary, ctx));
    lines.push(style.dim(t.noSessionHint));
    return lines;
  }

  const sum = cache.summary ?? {};
  const warmth = cache.warmth ?? {};

  // 1. Overall Hit%, Saved vs Wasted, Warmth Countdown Bar
  lines.push(sectionHeading(t.secCacheSummary, ctx));
  const hitStr = fmtPercent(sum.overallHitPct, { ascii });
  const scoreStr = isFiniteNum(sum.cacheEfficiencyScore) ? `${sum.cacheEfficiencyScore.toFixed(1)}` : dash(ascii);
  const hitStyle =
    !isFiniteNum(sum.overallHitPct)
      ? style.dim
      : sum.overallHitPct >= 75
        ? style.brightGreen
        : sum.overallHitPct >= 45
          ? style.brightYellow
          : style.brightRed;

  lines.push(
    `${t.overallHit}: ${hitStyle(hitStr)}  ${t.effScore}: ${style.cyan(scoreStr)}  ${t.breaks}: ${sum.breakCount ?? 0} (${sum.avoidableBreakCount ?? 0} ${t.avoidable})`,
  );
  lines.push(
    `${t.savedTok}: ${style.green(fmtTokens(sum.totalSavedTokens ?? 0, { lang, ascii }))}  ${t.wastedTok}: ${style.yellow(fmtTokens(sum.totalWastedTokens ?? 0, { lang, ascii }))}`,
  );

  // Warmth countdown bar
  const wStatus = warmth.status || 'unknown';
  const wLabel = t.warmthStatus[wStatus] ?? wStatus.toUpperCase();
  const wStyle =
    wStatus === 'warm'
      ? style.brightGreen
      : wStatus === 'cooling'
        ? style.brightYellow
        : wStatus === 'expired'
          ? style.brightRed
          : style.dim;
  const wPct = isFiniteNum(warmth.warmthPct) ? warmth.warmthPct : 0;
  const remStr = isFiniteNum(warmth.remainingMs) ? fmtDuration(warmth.remainingMs, { lang, ascii }) : dash(ascii);
  const ttlStr = isFiniteNum(warmth.ttlMs) ? fmtDuration(warmth.ttlMs, { lang, ascii }) : dash(ascii);
  const wSuffix = ` ${wLabel} ${remStr}/${ttlStr}`;
  const wBarW = Math.max(5, Math.min(24, width - visualWidth(t.warmth) - visualWidth(wSuffix) - 4));
  const wBar = renderBar(wPct / 100, wBarW, { ascii, style, fillStyle: wStyle });
  lines.push(`${t.warmth}: [${wBar}] ${wStyle(wLabel)} ${style.dim(`${remStr}/${ttlStr}`)}`);

  lines.push('');

  // 2. Adaptive Per-Model TTL Table
  lines.push(sectionHeading(t.secModelTtl, ctx));
  const ttlEntries = cache.perModelTtl && typeof cache.perModelTtl === 'object' ? Object.entries(cache.perModelTtl) : [];
  if (ttlEntries.length === 0) {
    lines.push(style.dim(t.noTtlData));
  } else {
    const compact = width < 52;
    const ttlColW = compact ? 7 : 9;
    const confColW = compact ? 6 : 9;
    const sampColW = compact ? 7 : 11;
    const famW = Math.max(8, width - ttlColW - confColW - sampColW - 3);
    for (const [family, info] of ttlEntries.slice(0, 5)) {
      const fam = padRight(family, famW, ascii);
      const ttlVal = padLeft(fmtDuration(info?.ttlMs, { lang, ascii }), ttlColW, ascii);
      const conf = padLeft(String(info?.confidence ?? 'prior'), confColW, ascii);
      const samp = padLeft(
        `${info?.sampleCount ?? 0}${compact ? 'n' : ` ${t.samples}`}`,
        sampColW,
        ascii,
      );
      const cStyle =
        info?.confidence === 'learned'
          ? style.green
          : info?.confidence === 'override'
            ? style.cyan
            : style.dim;
      lines.push(`${fam} ${style.white(ttlVal)} ${cStyle(conf)} ${style.dim(samp)}`);
    }
  }

  lines.push('');

  // 3. 7-Cause Attribution Breakdown
  lines.push(sectionHeading(t.secCauses, ctx));
  const cb = cache.causesBreakdown ?? {};
  const causeKeys = [
    ...PRIMARY_SEVEN_CAUSES,
    ...EXTRA_CAUSES.filter((k) => (cb[k]?.count ?? 0) > 0),
  ];
  const compactCause = width < 52;
  const cLblW = compactCause ? 10 : 14;
  const cCntW = 4;
  const cPctW = 6;
  const cTokW = compactCause ? 6 : 8;
  const cBarW = Math.max(4, Math.min(20, width - cLblW - cCntW - cPctW - cTokW - 4));

  for (const key of causeKeys) {
    const rec = cb[key] ?? { count: 0, wastedTokens: 0, sharePct: 0 };
    const lbl = padRight(t.causeLabels[key] ?? key, cLblW, ascii);
    const bar = renderBar((rec.sharePct ?? 0) / 100, cBarW, {
      ascii,
      style,
      fillStyle: rec.count > 0 ? style.yellow : style.gray,
    });
    const cnt = padLeft(String(rec.count ?? 0), cCntW, ascii);
    const pct = padLeft(fmtPercent(rec.sharePct ?? 0, { ascii }), cPctW, ascii);
    const wt = padLeft(fmtTokens(rec.wastedTokens ?? 0, { lang, ascii }), cTokW, ascii);
    lines.push(`${lbl} ${bar} ${cnt} ${pct} ${style.dim(wt)}`);
  }

  lines.push('');

  // 4. 8-Bucket Empirical Survival Curve
  lines.push(sectionHeading(t.secSurvival, ctx));
  const curve = Array.isArray(cache.survivalCurve) ? cache.survivalCurve : [];
  if (curve.length === 0) {
    lines.push(style.dim(dash(ascii)));
  } else {
    const bLblW = 7;
    const bPctW = 6;
    const bCntW = width < 52 ? 6 : 9;
    const bBarW = Math.max(4, Math.min(28, width - bLblW - bPctW - bCntW - 3));

    for (const bucket of curve) {
      const lbl = padRight(bucket.label ?? '', bLblW, ascii);
      const hasData = (bucket.total ?? 0) > 0 && isFiniteNum(bucket.survivalRatePct);
      const rate = hasData ? bucket.survivalRatePct : 0;
      const bar = renderBar(rate / 100, bBarW, {
        ascii,
        style,
        fillStyle: !hasData
          ? style.gray
          : rate >= 75
            ? style.green
            : rate >= 40
              ? style.yellow
              : style.red,
      });
      const pctStr = padLeft(hasData ? fmtPercent(rate, { ascii }) : dash(ascii), bPctW, ascii);
      const cntStr = padLeft(`${bucket.hits ?? 0}/${bucket.total ?? 0}`, bCntW, ascii);
      lines.push(`${lbl} ${bar} ${pctStr} ${style.dim(cntStr)}`);
    }
  }

  lines.push('');

  // 5. Recent Cache Break Events
  lines.push(sectionHeading(t.secBreakEvents, ctx));
  const events = Array.isArray(cache.events) ? cache.events.slice(-6).reverse() : [];
  if (events.length === 0) {
    lines.push(style.green(t.noBreakEvents));
  } else {
    const compactEv = width < 54;
    for (const ev of events) {
      const turnTag = `T${ev.turnIndex ?? 0}`;
      const causeName = t.causeLabels[ev.cause] ?? ev.cause ?? 'unknown';
      const gapStr = fmtDuration(ev.gapMs, { lang, ascii });
      const wasteStr = fmtTokens(ev.wastedTokens ?? 0, { lang, ascii });
      const hitStrEv = fmtPercent(ev.cacheHitPct, { ascii });
      const avoidMark = ev.isAvoidable ? style.red('!') : style.dim('.');
      if (compactEv) {
        lines.push(`${avoidMark} ${turnTag} ${style.yellow(causeName)} ${gapStr} -${wasteStr}`);
      } else {
        lines.push(
          `${avoidMark} ${padRight(turnTag, 4, ascii)} ${padRight(style.yellow(causeName), 13, ascii)} gap:${padRight(gapStr, 8, ascii)} hit:${padRight(hitStrEv, 6, ascii)} -${wasteStr}`,
        );
      }
    }
  }

  return lines;
}

// ---------------------------------------------------------------------------
// 10. Tab 4: Audit & Agents (Startup Tax, Subagent Rollup, Account Quota Pool)
// ---------------------------------------------------------------------------

function buildAuditTabLines(state, ctx) {
  const { width, ascii, lang, style, t } = ctx;
  const snap = state.data?.snapshot;
  const tax = state.data?.startupTax ?? snap?.startupTax ?? null;
  const subs = snap?.subagents ?? null;
  const quota = state.data?.quota ?? snap?.quota ?? null;
  const lines = [];

  // 1. Startup Tax Audit
  lines.push(sectionHeading(t.secStartupTax, ctx));
  if (tax) {
    const cats = tax.categories ?? {};
    lines.push(
      `${t.turn0Baseline}: ${style.brightYellow(fmtTokens(tax.totalBaselineTokens ?? 0, { lang, ascii }))}  ${t.onDemand}: ${style.cyan(fmtTokens(tax.totalOnDemandTokens ?? 0, { lang, ascii }))}  ${style.dim(`(${tax.totalFilesScanned ?? 0} ${t.filesScanned})`)}`,
    );
    lines.push(
      style.dim(
        `${t.wsInstructions}:${fmtTokens(cats.workspaceInstructions ?? 0, { lang, ascii })}  ${t.alwaysRules}:${fmtTokens(cats.rules ?? 0, { lang, ascii })}  ${t.skillIndex}:${fmtTokens(cats.skillsIndex ?? 0, { lang, ascii })}  ${t.mcpSchemas}:${fmtTokens(cats.mcpSchemas ?? 0, { lang, ascii })}  ${t.skillBodies}:${fmtTokens(cats.skillsFullBody ?? 0, { lang, ascii })}`,
      ),
    );

    const topItems = Array.isArray(tax.items)
      ? [...tax.items]
          .filter((i) => (i?.estimatedTokens ?? 0) > 0)
          .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0))
          .slice(0, 5)
      : [];

    if (topItems.length > 0) {
      const tokW = 7;
      const modeW = width < 52 ? 4 : 8;
      const kindW = width < 52 ? 6 : 12;
      const nameW = Math.max(8, width - tokW - modeW - kindW - 4);
      for (const item of topItems) {
        const nm = padRight(item.name || item.relativePath || 'item', nameW, ascii);
        const kd = padRight(item.kind || '', kindW, ascii);
        const md = padLeft(item.alwaysOn ? (width < 52 ? 'T0' : 'always') : (width < 52 ? 'OD' : 'demand'), modeW, ascii);
        const tk = padLeft(fmtTokens(item.estimatedTokens ?? 0, { lang, ascii }), tokW, ascii);
        lines.push(` ${nm} ${style.dim(kd)} ${item.alwaysOn ? style.yellow(md) : style.dim(md)} ${tk}`);
      }
    }

    if (Array.isArray(tax.warnings) && tax.warnings.length > 0) {
      for (const warn of tax.warnings.slice(0, 3)) {
        lines.push(style.yellow(`! ${warn}`));
      }
    }
  } else {
    lines.push(style.dim(t.noStartupTax));
  }

  lines.push('');

  // 2. Subagent Rollup & Runaway Alerts
  lines.push(sectionHeading(t.secSubagents, ctx));
  if (subs && subs.parent) {
    const p = subs.parent;
    const ch = subs.childrenAggregate ?? {};
    const comb = subs.combinedTotal ?? {};

    lines.push(
      `${t.parentAgent}: ${fmtTokens(p.totalTokens ?? 0, { lang, ascii })} (${p.turns ?? 0}t)  ${t.childrenAgents}: ${style.cyan(fmtTokens(ch.totalTokens ?? 0, { lang, ascii }))} (${ch.count ?? 0}x, ${ch.turns ?? 0}t)`,
    );
    lines.push(
      `${t.combinedAgents}: ${style.white(fmtTokens(comb.totalTokens ?? 0, { lang, ascii }))}  ${t.subagentShare}: ${fmtPercent(comb.subagentSharePct ?? 0, { ascii })}  ${t.maxDepth}: ${ch.maxDepth ?? 0}`,
    );

    const children = Array.isArray(subs.children) ? subs.children.slice(0, 5) : [];
    if (children.length === 0) {
      lines.push(style.dim(t.noSubagents));
    } else {
      const compact = width < 54;
      const tokW = 7;
      const fillW = compact ? 0 : 6;
      const turnW = 5;
      const sepOverhead = compact ? 6 : 7;
      const roleW = Math.max(8, width - tokW - fillW - turnW - sepOverhead);
      for (const child of children) {
        const dTag = `D${child.depth ?? 1}`;
        const label = child.role || child.typeName || String(child.conversationId || '').slice(0, 8) || 'child';
        const r = padRight(label, roleW, ascii);
        const tr = padLeft(`${child.turns ?? 0}t`, turnW, ascii);
        const tk = padLeft(fmtTokens(child.totalTokens ?? 0, { lang, ascii }), tokW, ascii);
        const fl = compact ? '' : ` ${style.dim(padLeft(fmtPercent(child.contextFillPct ?? 0, { ascii }), fillW, ascii))}`;
        const alertFlag = Array.isArray(child.alerts) && child.alerts.length > 0 ? style.brightRed('!') : ' ';
        lines.push(`${alertFlag}${style.dim(dTag)} ${r} ${tr} ${style.cyan(tk)}${fl}`);
      }
    }

    const alerts = Array.isArray(subs.alerts) ? subs.alerts : [];
    if (alerts.length === 0) {
      lines.push(style.green(t.noAlerts));
    } else {
      lines.push(style.brightRed(`${t.runawayAlerts} (${alerts.length}):`));
      for (const al of alerts.slice(0, 4)) {
        const sev = al.severity === 'critical' ? style.brightRed('[CRIT]') : style.brightYellow('[WARN]');
        lines.push(` ${sev} ${al.code || 'ALERT'}: ${al.message || ''}`);
      }
    }
  } else {
    lines.push(style.dim(t.noSubagents));
  }

  lines.push('');

  // 3. Account Quota Pool (5h / 7d)
  lines.push(sectionHeading(t.secQuota, ctx));
  if (quota?.available && Array.isArray(quota.buckets) && quota.buckets.length > 0) {
    const compact = width < 56;
    for (const b of quota.buckets.slice(0, 8)) {
      const poolLabel = b.pool && b.pool !== 'unknown' ? b.pool.toUpperCase() : '';
      const winLabel = b.window === 'weekly' ? '7d' : (b.window || '');
      const titleBase = b.name || b.id || 'bucket';
      const hasWinInTitle = winLabel && titleBase.toLowerCase().includes(winLabel.toLowerCase());
      const suffixTag = !hasWinInTitle && winLabel ? ` (${winLabel})` : '';
      const label = compact ? `${poolLabel || titleBase} ${winLabel}`.trim() : `${titleBase}${suffixTag}`;
      const remPct = isFiniteNum(b.remainingFraction) ? b.remainingFraction * 100 : null;
      const paceKey = b.paceStatus || 'unknown';
      const paceText = t.paceLabels[paceKey] ?? paceKey.toUpperCase();
      const paceStyle =
        paceKey === 'critical'
          ? style.brightRed
          : paceKey === 'fast'
            ? style.brightYellow
            : paceKey === 'under-pace' || paceKey === 'on-pace'
              ? style.brightGreen
              : style.dim;

      const lblW = compact ? 10 : 18;
      const pctW = 6;
      const paceW = compact ? 6 : 8;
      const resetStr = b.isExpired
        ? paceText
        : isFiniteNum(b.resetInMs)
          ? fmtDuration(b.resetInMs, { lang, ascii })
          : dash(ascii);
      const resetW = compact ? 6 : 10;
      const barW = Math.max(4, Math.min(20, width - lblW - pctW - paceW - resetW - 4));

      const bar = renderBar(remPct !== null ? remPct / 100 : 0, barW, {
        ascii,
        style,
        fillStyle: paceStyle,
      });
      const line = `${padRight(label, lblW, ascii)} ${bar} ${padLeft(fmtPercent(remPct, { ascii }), pctW, ascii)} ${paceStyle(padLeft(paceText, paceW, ascii))} ${style.dim(padLeft(resetStr, resetW, ascii))}`;
      lines.push(line);

      if (!compact && isFiniteNum(b.estimatedExhaustionMs) && !b.isExpired) {
        lines.push(
          style.dim(`  ${t.resetsIn}: ${resetStr}  |  ${t.exhaustIn}: ${fmtDuration(b.estimatedExhaustionMs, { lang, ascii })}`),
        );
      }
    }
    if (quota.stale) {
      lines.push(style.yellow('[stale cached quota]'));
    }
  } else {
    lines.push(style.dim(t.quotaUnavailable));
  }

  return lines;
}

// ---------------------------------------------------------------------------
// 11. Master Deterministic Frame Renderer (`renderTuiFrame`)
// ---------------------------------------------------------------------------

/**
 * Pure deterministic renderer for the 4-Tab TUI dashboard.
 *
 * Hard geometry invariants:
 * - Output has at most `height` lines (exact `height` lines when `height >= 1`).
 * - Every line satisfies `visualWidth(line) <= width`.
 * - Zero `'NaN'` or `'undefined'` leaks.
 * - Strictly printable ASCII (`0x20..0x7E`) after stripping ANSI SGR when `state.ascii === true`.
 * - Zero ANSI escape sequences when `state.color === false`.
 *
 * @param {ReturnType<typeof createTuiState>} state
 * @param {{ width?: number, height?: number }} [dimensions]
 * @returns {string}
 */
export function renderTuiFrame(state, { width = 80, height = 24 } = {}) {
  const safeState = state && typeof state === 'object' ? state : createTuiState();
  const safeW = Math.max(1, Number.isFinite(width) ? Math.floor(width) : 80);
  const safeH = Math.max(1, Number.isFinite(height) ? Math.floor(height) : 24);

  const ascii = Boolean(safeState.ascii);
  const color = Boolean(safeState.color);
  // In strict ASCII mode, use English dictionary so output is guaranteed 100% printable ASCII
  const effectiveLang = ascii ? 'en' : (safeState.lang === 'zh' ? 'zh' : 'en');
  const t = I18N[effectiveLang];
  const style = createStyler(color);

  const ctx = {
    width: safeW,
    height: safeH,
    ascii,
    color,
    lang: effectiveLang,
    style,
    t,
  };

  const viewportHeight = Math.max(1, safeH - 4);

  let contentLines;
  if (safeState.showHelp) {
    contentLines = buildHelpOverlayLines(ctx);
  } else {
    const tabIdx = resolveTabIndex(safeState.activeTab);
    if (tabIdx === 0) {
      contentLines = buildContextTabLines(safeState, ctx);
    } else if (tabIdx === 1) {
      contentLines = buildUsageTabLines(safeState, ctx);
    } else if (tabIdx === 2) {
      contentLines = buildCacheTabLines(safeState, ctx);
    } else {
      contentLines = buildAuditTabLines(safeState, ctx);
    }
  }

  const maxScroll = Math.max(0, contentLines.length - viewportHeight);
  const effectiveScroll = Math.max(0, Math.min(Math.floor(safeState.scrollOffset || 0), maxScroll));
  const visibleSlice = contentLines.slice(effectiveScroll, effectiveScroll + viewportHeight);
  while (visibleSlice.length < viewportHeight) {
    visibleSlice.push('');
  }

  const rawLines = [
    renderHeader(safeState, ctx),
    renderTabBar(safeState, ctx),
    renderDivider(safeState, contentLines.length, effectiveScroll, viewportHeight, ctx),
    ...visibleSlice,
    renderFooter(ctx),
  ];

  const bounded = rawLines.slice(0, safeH);
  while (bounded.length < safeH) {
    bounded.push('');
  }

  const finalLines = bounded.map((line) => finalizeLine(line, safeW, { ascii, color }));
  return finalLines.join('\n');
}

// ---------------------------------------------------------------------------
// 12. Data Loader & Interactive / One-Shot TUI Runtime (`runTui`)
// ---------------------------------------------------------------------------

/**
 * Splits a raw stdin chunk into individual keystrokes / ANSI escape sequences.
 * @param {string} chunk
 * @returns {string[]}
 */
function tokenizeKeyChunk(chunk) {
  const keys = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === '\x1b') {
      // CSI sequence: ESC [ ... final byte 0x40..0x7E
      if (i + 1 < chunk.length && chunk[i + 1] === '[') {
        let j = i + 2;
        while (j < chunk.length && (chunk.charCodeAt(j) < 0x40 || chunk.charCodeAt(j) > 0x7e)) {
          j++;
        }
        if (j < chunk.length) {
          keys.push(chunk.slice(i, j + 1));
          i = j + 1;
          continue;
        }
      }
      // SS3 sequence: ESC O <final>
      if (i + 2 < chunk.length && chunk[i + 1] === 'O') {
        keys.push(chunk.slice(i, i + 3));
        i += 3;
        continue;
      }
      keys.push('\x1b');
      i += 1;
      continue;
    }
    keys.push(chunk[i]);
    i += 1;
  }
  return keys;
}

async function loadTuiData(options = {}) {
  if (typeof options.loader === 'function') {
    return options.loader(options);
  }

  const nowMs = isFiniteNum(options.nowMs) ? options.nowMs : Date.now();
  const hasExplicitRoots = Array.isArray(options.dataDirs) && options.dataDirs.length > 0;
  const hasExplicitTarget = hasExplicitRoots || Boolean(options.dbPath || options.transcriptPath);
  const includeDefaults = options.includeDefaults ?? !hasExplicitTarget;
  const includeGlobal = options.includeGlobal ?? !hasExplicitTarget;

  const snapshot =
    options.snapshot !== undefined
      ? options.snapshot
      : await loadSessionSnapshot({
          conversationId: options.conversationId,
          dbPath: options.dbPath,
          transcriptPath: options.transcriptPath,
          workspaceDir: options.workspaceDir,
          homeDir: options.homeDir,
          dataDirs: options.dataDirs,
          env: options.env,
          includeEnv: options.includeEnv,
          currency: options.currency ?? 'USD',
          includeSubagents: options.includeSubagents !== false,
          includeStartupTax: false,
          includeQuota: false,
          nowMs,
        });

  const ledger =
    options.ledger !== undefined
      ? options.ledger
      : await buildUsageLedger({
          dataDirs: options.dataDirs,
          homeDir: options.homeDir,
          env: options.env,
          includeDefaults,
          includeEnv: options.includeEnv,
          range: options.range ?? '7d',
          currency: options.currency ?? 'USD',
          cacheDir: options.cacheDir,
          bypassCache: options.bypassCache,
          nowMs,
        });

  const wsDir = options.workspaceDir ?? snapshot?.workspaceDir ?? null;
  const startupTax =
    options.startupTax !== undefined
      ? options.startupTax
      : wsDir
        ? auditStartupTax(wsDir, {
            homeDir: options.homeDir,
            dataDirs: options.dataDirs,
            env: options.env,
            includeDefaults,
            includeEnv: options.includeEnv,
            includeGlobal,
          })
        : null;

  const shouldFetchQuota = Boolean(options.includeQuota || options.quotaOptions);
  const quota =
    options.quota !== undefined
      ? options.quota
      : shouldFetchQuota
        ? await readAccountQuota({ ...(options.quotaOptions ?? {}), nowMs })
        : null;

  return { snapshot, ledger, startupTax, quota, loadedAtMs: nowMs };
}

/**
 * Runs the 4-Tab Interactive ANSI TUI (or renders a single deterministic frame when
 * `options.once` is true or stdout/stdin is non-TTY).
 *
 * Always restores cursor & exits alternate screen on exit, SIGINT, SIGTERM, or error.
 *
 * @param {Record<string, any>} [options]
 * @param {{
 *   stdin?: NodeJS.ReadStream | any,
 *   stdout?: NodeJS.WriteStream | any,
 *   stderr?: NodeJS.WriteStream | any,
 *   isTTY?: boolean,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runTui(options = {}, io = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const isTTY =
    typeof io.isTTY === 'boolean' ? io.isTTY : Boolean(stdout?.isTTY && stdin?.isTTY);

  const getSize = () => ({
    width: Math.max(
      1,
      isFiniteNum(safeOpts.width)
        ? Math.floor(safeOpts.width)
        : isFiniteNum(stdout?.columns)
          ? stdout.columns
          : 80,
    ),
    height: Math.max(
      1,
      isFiniteNum(safeOpts.height)
        ? Math.floor(safeOpts.height)
        : isFiniteNum(stdout?.rows)
          ? stdout.rows
          : 24,
    ),
  });

  const initialData = await loadTuiData(safeOpts);
  let state = createTuiState({
    snapshot: initialData.snapshot,
    ledger: initialData.ledger,
    startupTax: initialData.startupTax,
    quota: initialData.quota,
    options: {
      ...safeOpts,
      nowMs: initialData.loadedAtMs,
    },
  });

  // Non-interactive / single-frame mode: deterministic output, zero raw-mode side effects
  if (safeOpts.once || !isTTY) {
    const frame = renderTuiFrame(state, getSize());
    stdout.write(`${frame}\n`);
    return 0;
  }

  // Interactive TTY mode
  const wasRaw = Boolean(stdin?.isRaw);
  let closed = false;
  let refreshing = false;
  let refreshTimer = null;

  const paint = () => {
    if (closed) return;
    const frame = renderTuiFrame(state, getSize());
    const lines = frame.split('\n');
    const rendered = '\x1b[H' + lines.map((l) => `${l}\x1b[K`).join('\r\n') + '\x1b[J';
    stdout.write(rendered);
  };

  const triggerRefresh = async () => {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      const fresh = await loadTuiData({ ...safeOpts, nowMs: Date.now() });
      if (closed) return;
      state = {
        ...state,
        lastRefreshMs: fresh.loadedAtMs,
        statusNotice: '',
        data: {
          snapshot: fresh.snapshot,
          ledger: fresh.ledger,
          startupTax: fresh.startupTax,
          quota: fresh.quota,
        },
      };
      paint();
    } catch {
      if (!closed) {
        state = {
          ...state,
          statusNotice: state.lang === 'zh' && !state.ascii ? '刷新失败' : 'Refresh error',
        };
        paint();
      }
    } finally {
      refreshing = false;
    }
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const finish = () => {
    if (closed) return;
    closed = true;
    resolveExit(0);
  };

  const onData = (chunk) => {
    if (closed) return;
    const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    const keys = tokenizeKeyChunk(str);
    let needRefresh = false;
    for (const key of keys) {
      const res = reduceTuiAction(state, key);
      state = res.state;
      if (res.shouldQuit) {
        finish();
        return;
      }
      if (res.shouldRefresh) {
        needRefresh = true;
      }
    }
    paint();
    if (needRefresh) {
      void triggerRefresh();
    }
  };

  const onResize = () => paint();
  const onSignal = () => finish();

  try {
    stdout.write('\x1b[?1049h\x1b[?25l');
    if (typeof stdin?.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    if (typeof stdin?.resume === 'function') {
      stdin.resume();
    }

    stdin?.on?.('data', onData);
    stdout?.on?.('resize', onResize);
    if (process.platform !== 'win32') {
      process.on('SIGWINCH', onResize);
    }
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    paint();

    const intervalMs =
      typeof safeOpts.refreshIntervalMs === 'number' && Number.isFinite(safeOpts.refreshIntervalMs)
        ? safeOpts.refreshIntervalMs
        : 3_000;
    if (intervalMs > 0) {
      refreshTimer = setInterval(() => {
        void triggerRefresh();
      }, intervalMs);
      if (typeof refreshTimer.unref === 'function') {
        refreshTimer.unref();
      }
    }

    return await exitPromise;
  } finally {
    closed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    stdin?.off?.('data', onData);
    stdout?.off?.('resize', onResize);
    if (process.platform !== 'win32') {
      process.off('SIGWINCH', onResize);
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);

    try {
      if (typeof stdin?.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      if (typeof stdin?.pause === 'function') {
        stdin.pause();
      }
    } catch {
      // Ignore TTY restoration errors if stream already closed
    }

    try {
      stdout.write('\x1b[?25h\x1b[?1049l');
    } catch {
      // Ignore write errors on closed stdout
    }
  }
}
