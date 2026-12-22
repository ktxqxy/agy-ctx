/**
 * @fileoverview Zero-dependency ANSI terminal rendering helpers for `agy-ctx`.
 * Features colorblind-safe Okabe-Ito-inspired 256-color ANSI palette, accurate
 * East-Asian CJK double-width visual width math, automatic `NO_COLOR` & `--ascii`
 * degradation, progress bars, stacked context bars, tables, heatmaps, and headers.
 */

import { formatTokens } from '../core/formatters.mjs';

const RESET = '\x1b[0m';

/**
 * Matches CSI / SGR sequences, OSC sequences (terminated by BEL or ST), and single ESC codes.
 */
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const ANSI_STICKY_REGEX = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/y;

/**
 * Okabe-Ito-inspired colorblind-safe ANSI 256-color SGR codes.
 * Selected for high contrast and distinguishability across deuteranopia,
 * protanopia, tritanopia, and monochrome terminals.
 */
const TONE_CODES = Object.freeze({
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  accent: '\x1b[38;5;74m', // Okabe-Ito Sky Blue (#56B4E9)
  cyan: '\x1b[38;5;74m', // Okabe-Ito Sky Blue
  blue: '\x1b[38;5;32m', // Okabe-Ito Blue (#0072B2)
  ok: '\x1b[38;5;36m', // Okabe-Ito Bluish Green (#009E73)
  green: '\x1b[38;5;36m', // Okabe-Ito Bluish Green
  warn: '\x1b[38;5;214m', // Okabe-Ito Orange (#E69F00)
  amber: '\x1b[38;5;214m', // Okabe-Ito Orange
  danger: '\x1b[38;5;166m', // Okabe-Ito Vermillion (#D55E00)
  red: '\x1b[38;5;166m', // Okabe-Ito Vermillion
  magenta: '\x1b[38;5;175m', // Okabe-Ito Reddish Purple (#CC79A7)
  muted: '\x1b[38;5;245m', // Neutral Mid-Gray
});

const STACKED_PALETTE = Object.freeze([
  { tone: 'blue', asciiChar: '#', monoChar: '█' },
  { tone: 'cyan', asciiChar: '=', monoChar: '▓' },
  { tone: 'green', asciiChar: '+', monoChar: '▒' },
  { tone: 'amber', asciiChar: '*', monoChar: '█' },
  { tone: 'magenta', asciiChar: ':', monoChar: '▓' },
  { tone: 'red', asciiChar: '!', monoChar: '▒' },
  { tone: 'accent', asciiChar: '~', monoChar: '▪' },
  { tone: 'ok', asciiChar: '^', monoChar: '█' },
  { tone: 'warn', asciiChar: 'o', monoChar: '▓' },
  { tone: 'muted', asciiChar: 'x', monoChar: '▒' },
]);

/**
 * Resolves whether ANSI colors should be emitted, automatically honoring
 * `color === false` and `NO_COLOR` (no-color.org standard).
 *
 * @param {boolean | undefined} colorOpt
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function shouldUseColor(colorOpt, env = process.env) {
  if (colorOpt === false) return false;
  if (env && typeof env.NO_COLOR === 'string' && env.NO_COLOR.length > 0) {
    return false;
  }
  return true;
}

/**
 * Strips ANSI escape sequences (SGR, CSI, OSC) from a string.
 *
 * @param {unknown} str
 * @returns {string}
 */
export function stripAnsi(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(ANSI_REGEX, '');
}

/**
 * Returns the terminal column display width (`0`, `1`, or `2`) of a Unicode code point.
 * Accurately handles control characters, combining marks, zero-width joiners,
 * East-Asian CJK ideographs, fullwidth punctuation, Hangul, Kana, and wide emoji
 * while keeping box-drawing and block characters width `1`.
 *
 * @param {number} codePoint
 * @returns {0 | 1 | 2}
 */
export function charVisualWidth(codePoint) {
  if (typeof codePoint !== 'number' || !Number.isInteger(codePoint) || codePoint < 0) {
    return 0;
  }

  // ASCII fast path
  if (codePoint >= 0x20 && codePoint < 0x7f) {
    return 1;
  }

  // C0 & C1 control characters and DEL
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
    return 0;
  }

  // Zero-width, combining marks, variation selectors, bidi formatting, BOM
  if (
    codePoint === 0x00ad || // soft hyphen
    (codePoint >= 0x0300 && codePoint <= 0x036f) || // Combining Diacritical Marks
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) || // Combining Diacritical Marks Extended
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) || // Combining Diacritical Marks Supplement
    (codePoint >= 0x200b && codePoint <= 0x200f) || // ZWSP, ZWNJ, ZWJ, LRM, RLM
    (codePoint >= 0x202a && codePoint <= 0x202e) || // Bidi embedding/override
    (codePoint >= 0x2060 && codePoint <= 0x206f) || // Word joiner, invisible ops
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) || // Combining Diacritical Marks for Symbols
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) || // Variation Selectors
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) || // Combining Half Marks
    codePoint === 0xfeff || // BOM / ZWNBSP
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef) // Variation Selectors Supplement
  ) {
    return 0;
  }

  // East Asian Wide (W) and Fullwidth (F) ranges + Supplementary CJK & Wide Emoji
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) || // Hangul Jamo init
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) || // CJK Radicals, Kangxi, Symbols & Punctuation (excl. 0x303F)
    (codePoint >= 0x3040 && codePoint <= 0xa4cf) || // Hiragana, Katakana, Bopomofo, CJK Ext A, CJK Unified, Yi
    (codePoint >= 0xa960 && codePoint <= 0xa97c) || // Hangul Jamo Extended-A
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) || // Hangul Syllables
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK Compatibility Ideographs
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) || // Vertical forms
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) || // CJK Compatibility Forms & Small Form Variants
    (codePoint >= 0xff00 && codePoint <= 0xff60) || // Fullwidth Forms
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) || // Fullwidth Symbol Variants
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) || // Misc Symbols & Pictographs, Emoticons
    (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) || // Transport & Map Symbols
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) || // Supplemental Symbols & Pictographs
    (codePoint >= 0x1fa00 && codePoint <= 0x1faff) || // Symbols & Pictographs Extended-A
    (codePoint >= 0x20000 && codePoint <= 0x2fffd) || // CJK Unified Ideographs Ext B–F
    (codePoint >= 0x30000 && codePoint <= 0x3fffd) // CJK Unified Ideographs Ext G+
  ) {
    return 2;
  }

  return 1;
}

/**
 * Computes the visual terminal column width of a string, ignoring ANSI escape codes.
 *
 * @param {unknown} str
 * @returns {number}
 */
export function visualWidth(str) {
  const clean = stripAnsi(str);
  let width = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += charVisualWidth(cp);
    }
  }
  return width;
}

/**
 * Truncates a string to fit within `maxWidth` terminal columns while preserving
 * ANSI codes cleanly and avoiding split double-width CJK characters.
 *
 * @param {unknown} str
 * @param {number} maxWidth
 * @param {string} [suffix='…']
 * @returns {string}
 */
export function truncateVisual(str, maxWidth, suffix = '…') {
  const raw = str === null || str === undefined ? '' : String(str);
  const limit = Math.max(0, Math.floor(Number(maxWidth) || 0));
  if (limit === 0) return '';
  if (visualWidth(raw) <= limit) return raw;

  const safeSuffix = typeof suffix === 'string' ? suffix : '…';
  const suffixWidth = visualWidth(safeSuffix);

  if (suffixWidth >= limit) {
    // Fit as much of the suffix itself as possible
    let acc = '';
    let w = 0;
    for (const ch of stripAnsi(safeSuffix)) {
      const cw = charVisualWidth(ch.codePointAt(0));
      if (w + cw > limit) break;
      acc += ch;
      w += cw;
    }
    return acc;
  }

  const budget = limit - suffixWidth;
  let out = '';
  let accWidth = 0;
  let sawAnsi = false;
  let i = 0;

  while (i < raw.length) {
    if (raw.charCodeAt(i) === 0x1b) {
      ANSI_STICKY_REGEX.lastIndex = i;
      const match = ANSI_STICKY_REGEX.exec(raw);
      if (match) {
        out += match[0];
        sawAnsi = true;
        i += match[0].length;
        continue;
      }
    }

    const cp = raw.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = charVisualWidth(cp);

    if (accWidth + cw > budget) {
      break;
    }

    out += ch;
    accWidth += cw;
    i += ch.length;
  }

  out += safeSuffix;
  if (sawAnsi && !out.endsWith(RESET)) {
    out += RESET;
  }
  return out;
}

/**
 * Pads a string with spaces to reach `targetWidth` terminal columns.
 * Never truncates; if already `>= targetWidth`, returns the string unchanged.
 *
 * @param {unknown} str
 * @param {number} targetWidth
 * @param {'left' | 'right' | 'center'} [align='left']
 * @returns {string}
 */
export function padVisual(str, targetWidth, align = 'left') {
  const raw = str === null || str === undefined ? '' : String(str);
  const target = Math.max(0, Math.floor(Number(targetWidth) || 0));
  const current = visualWidth(raw);
  if (current >= target) return raw;

  const pad = target - current;
  if (align === 'right') {
    return ' '.repeat(pad) + raw;
  }
  if (align === 'center') {
    const leftPad = Math.floor(pad / 2);
    const rightPad = pad - leftPad;
    return ' '.repeat(leftPad) + raw + ' '.repeat(rightPad);
  }
  return raw + ' '.repeat(pad);
}

/**
 * Styles text with a named colorblind-safe ANSI tone, respecting `{ color: false }` and `NO_COLOR`.
 *
 * @param {unknown} text
 * @param {keyof typeof TONE_CODES | string} tone
 * @param {{ color?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function styleText(text, tone, options = {}) {
  const raw = text === null || text === undefined ? '' : String(text);
  if (!raw) return '';
  if (!shouldUseColor(options?.color, options?.env)) return raw;
  const code = Object.prototype.hasOwnProperty.call(TONE_CODES, tone) ? TONE_CODES[tone] : null;
  if (!code) return raw;
  return `${code}${raw}${RESET}`;
}

/**
 * Convenience ANSI styling helpers keyed by tone name, plus raw `.codes` and `.reset`.
 */
export const ansi = Object.freeze({
  reset: RESET,
  codes: TONE_CODES,
  bold: (text, color) => styleText(text, 'bold', { color }),
  dim: (text, color) => styleText(text, 'dim', { color }),
  accent: (text, color) => styleText(text, 'accent', { color }),
  ok: (text, color) => styleText(text, 'ok', { color }),
  warn: (text, color) => styleText(text, 'warn', { color }),
  danger: (text, color) => styleText(text, 'danger', { color }),
  muted: (text, color) => styleText(text, 'muted', { color }),
  cyan: (text, color) => styleText(text, 'cyan', { color }),
  blue: (text, color) => styleText(text, 'blue', { color }),
  amber: (text, color) => styleText(text, 'amber', { color }),
  red: (text, color) => styleText(text, 'red', { color }),
  green: (text, color) => styleText(text, 'green', { color }),
  magenta: (text, color) => styleText(text, 'magenta', { color }),
});

/**
 * Renders a percentage progress bar with automatic severity coloring (`<70%` ok, `70-84%` warn, `>=85%` danger).
 * Visual width is guaranteed to equal `width`.
 *
 * @param {number | null | undefined} pct
 * @param {{ width?: number, ascii?: boolean, color?: boolean }} [options]
 * @returns {string}
 */
export function renderProgressBar(pct, { width = 20, ascii = false, color = true } = {}) {
  const barWidth = Math.max(1, Math.floor(Number(width) || 20));
  const safePct = typeof pct === 'number' && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const filled = Math.max(0, Math.min(barWidth, Math.round((safePct / 100) * barWidth)));
  const empty = barWidth - filled;

  const fillChar = ascii ? '#' : '█';
  const emptyChar = ascii ? '-' : '░';
  const fillTone = safePct >= 85 ? 'danger' : safePct >= 70 ? 'warn' : 'ok';

  const filledStr = filled > 0 ? styleText(fillChar.repeat(filled), fillTone, { color }) : '';
  const emptyStr = empty > 0 ? styleText(emptyChar.repeat(empty), 'muted', { color }) : '';
  return filledStr + emptyStr;
}

/**
 * Largest-remainder integer allocation for bar column widths.
 * @param {number[]} weights
 * @param {number} totalSlots
 * @returns {number[]}
 */
function allocateBarSlots(weights, totalSlots) {
  const sum = weights.reduce((acc, w) => acc + (w > 0 ? w : 0), 0);
  if (sum <= 0 || totalSlots <= 0) {
    return weights.map(() => 0);
  }
  const exact = weights.map((w) => (w > 0 ? (w / sum) * totalSlots : 0));
  const floors = exact.map((e) => Math.floor(e));
  let remainder = totalSlots - floors.reduce((a, b) => a + b, 0);

  const order = exact
    .map((e, idx) => ({ idx, frac: e - floors[idx], weight: weights[idx] }))
    .filter((item) => item.weight > 0)
    .sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.idx - b.idx);

  for (let k = 0; k < remainder && order.length > 0; k++) {
    floors[order[k % order.length].idx] += 1;
  }
  return floors;
}

/**
 * Renders a multi-segment stacked horizontal bar (e.g., 10-dimension context breakdown).
 * Visual width is guaranteed to equal `width`.
 *
 * @param {Array<{ key?: string, label?: string, tokens?: number, value?: number, share?: number, tone?: string, char?: string }>} segments
 * @param {{ width?: number, ascii?: boolean, color?: boolean, total?: number }} [options]
 * @returns {string}
 */
export function renderStackedBar(segments, { width = 36, ascii = false, color = true, total } = {}) {
  const barWidth = Math.max(1, Math.floor(Number(width) || 36));
  const list = Array.isArray(segments) ? segments : [];
  const useColor = shouldUseColor(color);
  const emptyChar = ascii ? '-' : '░';

  const weights = list.map((seg) => {
    const v = seg?.tokens ?? seg?.value ?? seg?.share ?? 0;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  });

  const segSum = weights.reduce((a, b) => a + b, 0);
  if (segSum <= 0) {
    return styleText(emptyChar.repeat(barWidth), 'muted', { color });
  }

  const denominator =
    typeof total === 'number' && Number.isFinite(total) && total > segSum ? total : segSum;
  const filledSlots = Math.min(barWidth, Math.round((segSum / denominator) * barWidth));
  const freeSlots = Math.max(0, barWidth - filledSlots);

  const slots = allocateBarSlots(weights, filledSlots);
  let bar = '';

  for (let i = 0; i < list.length; i++) {
    const count = slots[i];
    if (count <= 0) continue;
    const seg = list[i] ?? {};
    const pal = STACKED_PALETTE[i % STACKED_PALETTE.length];
    const tone = seg.tone || pal.tone;
    const glyph =
      typeof seg.char === 'string' && seg.char.length > 0
        ? seg.char
        : ascii
          ? pal.asciiChar
          : useColor
            ? '█'
            : pal.monoChar;
    bar += styleText(glyph.repeat(count), tone, { color });
  }

  if (freeSlots > 0) {
    bar += styleText(emptyChar.repeat(freeSlots), 'muted', { color });
  }

  return bar;
}

/**
 * Renders a clean bordered Unicode or ASCII table with CJK-aware alignment and
 * automatic width fitting within `maxWidth`.
 *
 * @param {Array<string | { key: string, label?: string, align?: 'left' | 'right' | 'center', minWidth?: number, maxWidth?: number, format?: (val: unknown, row: Record<string, unknown>) => string }>} columns
 * @param {Array<Record<string, unknown> | unknown[]>} rows
 * @param {{ ascii?: boolean, color?: boolean, maxWidth?: number, title?: string }} [options]
 * @returns {string}
 */
export function renderTable(columns, rows, { ascii = false, color = true, maxWidth = 100, title } = {}) {
  const safeCols = Array.isArray(columns)
    ? columns.map((col, idx) =>
        typeof col === 'string'
          ? { key: col, label: col, align: 'left', minWidth: 3, maxWidth: null, format: null, idx }
          : {
              key: col.key ?? String(idx),
              label: col.label !== undefined ? String(col.label) : String(col.key ?? idx),
              align: col.align === 'right' || col.align === 'center' ? col.align : 'left',
              minWidth: typeof col.minWidth === 'number' && col.minWidth > 0 ? Math.floor(col.minWidth) : 3,
              maxWidth: typeof col.maxWidth === 'number' && col.maxWidth > 0 ? Math.floor(col.maxWidth) : null,
              format: typeof col.format === 'function' ? col.format : null,
              idx,
            },
      )
    : [];

  if (safeCols.length === 0) return '';

  const safeRows = Array.isArray(rows) ? rows : [];
  const formattedRows = safeRows.map((row) =>
    safeCols.map((col) => {
      const rawVal = Array.isArray(row) ? row[col.idx] : row?.[col.key];
      const val = col.format ? col.format(rawVal, row) : rawVal;
      if (val === null || val === undefined) return '';
      return String(val).replace(/\r?\n/g, ' ');
    }),
  );

  // Measure natural column widths
  const widths = safeCols.map((col, cIdx) => {
    let w = Math.max(col.minWidth, visualWidth(col.label));
    for (const r of formattedRows) {
      const cw = visualWidth(r[cIdx]);
      if (cw > w) w = cw;
    }
    if (col.maxWidth !== null && w > col.maxWidth) {
      w = col.maxWidth;
    }
    return w;
  });

  // Shrink widest columns if table exceeds maxWidth: totalWidth = sum(widths) + 3*cols + 1
  const overhead = safeCols.length * 3 + 1;
  const targetMax = Math.max(overhead + safeCols.length * 3, Math.floor(Number(maxWidth) || 100));
  let totalWidth = widths.reduce((a, b) => a + b, 0) + overhead;

  while (totalWidth > targetMax) {
    let widestIdx = -1;
    let widestExcess = 0;
    for (let i = 0; i < widths.length; i++) {
      const floor = Math.min(safeCols[i].minWidth, 4);
      const excess = widths[i] - floor;
      if (excess > widestExcess) {
        widestExcess = excess;
        widestIdx = i;
      }
    }
    if (widestIdx === -1) break;
    widths[widestIdx] -= 1;
    totalWidth -= 1;
  }

  const box = ascii
    ? {
        tl: '+',
        tm: '+',
        tr: '+',
        ml: '+',
        mm: '+',
        mr: '+',
        bl: '+',
        bm: '+',
        br: '+',
        h: '-',
        v: '|',
      }
    : {
        tl: '┌',
        tm: '┬',
        tr: '┐',
        ml: '├',
        mm: '┼',
        mr: '┤',
        bl: '└',
        bm: '┴',
        br: '┘',
        h: '─',
        v: '│',
      };

  const makeRule = (left, mid, right) => {
    const line = left + widths.map((w) => box.h.repeat(w + 2)).join(mid) + right;
    return styleText(line, 'muted', { color });
  };

  const vBar = styleText(box.v, 'muted', { color });
  const truncSuffix = ascii ? '..' : '…';

  const lines = [];
  if (typeof title === 'string' && title.trim()) {
    lines.push(styleText(title.trim(), 'bold', { color }));
  }

  lines.push(makeRule(box.tl, box.tm, box.tr));

  const headerCells = safeCols.map((col, idx) => {
    const cell = padVisual(truncateVisual(col.label, widths[idx], truncSuffix), widths[idx], col.align);
    return ` ${styleText(cell, 'bold', { color })} `;
  });
  lines.push(vBar + headerCells.join(vBar) + vBar);
  lines.push(makeRule(box.ml, box.mm, box.mr));

  for (const row of formattedRows) {
    const cells = safeCols.map((col, idx) => {
      const fitted = truncateVisual(row[idx], widths[idx], truncSuffix);
      const padded = padVisual(fitted, widths[idx], col.align);
      return ` ${padded} `;
    });
    lines.push(vBar + cells.join(vBar) + vBar);
  }

  lines.push(makeRule(box.bl, box.bm, box.br));
  return lines.join('\n');
}

const HEATMAP_LEVEL_TONES = Object.freeze(['muted', 'cyan', 'blue', 'ok', 'amber']);
const HEATMAP_UNICODE_CHARS = Object.freeze(['·', '░', '▒', '▓', '█']);
const HEATMAP_ASCII_CHARS = Object.freeze(['.', ':', '+', '#', '@']);
const MONTH_NAMES_EN = Object.freeze([
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]);

/**
 * Renders a compact terminal activity heatmap from `buildHeatmap52Weeks()` output.
 *
 * @param {{
 *   startDate?: string,
 *   endDate?: string,
 *   activeDays?: number,
 *   totalTokens?: number,
 *   maxDayTokens?: number,
 *   weeks?: Array<Array<{ date: string, tokens: number, level: number }>>,
 * }} heatmap52w
 * @param {{ ascii?: boolean, color?: boolean, maxWeeks?: number, lang?: 'en' | 'zh' }} [options]
 * @returns {string}
 */
export function renderHeatmap(heatmap52w, { ascii = false, color = true, maxWeeks = 26, lang = 'en' } = {}) {
  const isZh = lang === 'zh';
  const allWeeks = Array.isArray(heatmap52w?.weeks) ? heatmap52w.weeks : [];
  if (allWeeks.length === 0) {
    return styleText(isZh ? '暂无活动热力图数据' : 'No activity heatmap data available', 'muted', { color });
  }

  const limit = Math.max(1, Math.min(allWeeks.length, Math.floor(Number(maxWeeks) || 26)));
  const visibleWeeks = allWeeks.slice(allWeeks.length - limit);
  const chars = ascii ? HEATMAP_ASCII_CHARS : HEATMAP_UNICODE_CHARS;

  // Build month label row (2 chars per week column: glyph + space)
  const labelPrefix = '    '; // 4 columns for day label + space
  const monthBuf = new Array(visibleWeeks.length * 2 + 4).fill(' ');
  let lastMonth = '';
  for (let w = 0; w < visibleWeeks.length; w++) {
    const firstDay = visibleWeeks[w]?.[0];
    if (!firstDay?.date) continue;
    const monthPart = firstDay.date.slice(5, 7);
    if (monthPart !== lastMonth) {
      lastMonth = monthPart;
      const monthIdx = Number.parseInt(monthPart, 10) - 1;
      const tag = isZh ? `${monthIdx + 1}M` : (MONTH_NAMES_EN[monthIdx] ?? monthPart);
      const colPos = w * 2;
      // Avoid overlapping previous label
      if (colPos === 0 || monthBuf[colPos - 1] === ' ') {
        for (let k = 0; k < tag.length && colPos + k < monthBuf.length; k++) {
          monthBuf[colPos + k] = tag[k];
        }
      }
    }
  }

  const dayLabels = isZh
    ? ['日 ', '一 ', '二 ', '三 ', '四 ', '五 ', '六 ']
    : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const lines = [];
  lines.push(styleText(labelPrefix + monthBuf.join('').trimEnd(), 'muted', { color }));

  for (let dow = 0; dow < 7; dow++) {
    const showLabel = dow === 1 || dow === 3 || dow === 5;
    const rowLabel = showLabel ? padVisual(dayLabels[dow], 3, 'left') : '   ';
    const cells = [];
    for (let w = 0; w < visibleWeeks.length; w++) {
      const cell = visibleWeeks[w]?.[dow];
      if (!cell) {
        cells.push(' ');
        continue;
      }
      const lvl = Math.max(0, Math.min(4, Math.floor(Number(cell.level) || 0)));
      cells.push(styleText(chars[lvl], HEATMAP_LEVEL_TONES[lvl], { color }));
    }
    lines.push(`${styleText(rowLabel, 'muted', { color })} ${cells.join(' ')}`);
  }

  const legendGlyphs = [0, 1, 2, 3, 4]
    .map((lvl) => styleText(chars[lvl], HEATMAP_LEVEL_TONES[lvl], { color }))
    .join(' ');
  const lessLabel = isZh ? '低' : 'Less';
  const moreLabel = isZh ? '高' : 'More';
  const activeDays = heatmap52w?.activeDays ?? 0;
  const totalTok = formatTokens(heatmap52w?.totalTokens ?? 0, { lang });
  const maxTok = formatTokens(heatmap52w?.maxDayTokens ?? 0, { lang });
  const summaryText = isZh
    ? `活跃天数: ${activeDays} | 总计: ${totalTok} | 单日峰值: ${maxTok}`
    : `Active days: ${activeDays} | Total: ${totalTok} | Peak day: ${maxTok}`;

  lines.push(
    `${labelPrefix}${styleText(lessLabel, 'muted', { color })} ${legendGlyphs} ${styleText(moreLabel, 'muted', { color })}  ${styleText(summaryText, 'dim', { color })}`,
  );

  return lines.join('\n');
}

/**
 * Renders a crisp section header bar with accurate CJK visual width accounting.
 *
 * @param {string} title
 * @param {{ ascii?: boolean, color?: boolean, width?: number }} [options]
 * @returns {string}
 */
export function renderSectionHeader(title, { ascii = false, color = true, width = 76 } = {}) {
  const safeTitle = String(title ?? '').trim();
  const targetWidth = Math.max(16, Math.floor(Number(width) || 76));
  const ruleChar = ascii ? '-' : '─';
  const lead = ruleChar.repeat(2);
  const titleVisual = visualWidth(safeTitle);
  const trailingCount = Math.max(2, targetWidth - 4 - titleVisual);
  const trail = ruleChar.repeat(trailingCount);

  return `${styleText(lead, 'muted', { color })} ${styleText(safeTitle, 'accent', { color })} ${styleText(trail, 'muted', { color })}`;
}
