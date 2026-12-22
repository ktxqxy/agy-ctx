/**
 * Bilingual (EN/ZH) human-readable formatters and JSON / RFC 4180 CSV / Markdown exporters.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { CURRENCY_SYMBOLS, convertCurrency } from './pricing.mjs';

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

function pad2(n) {
  return String(n).padStart(2, '0');
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Formats a token count concisely in English (`K`/`M`/`B`) or Chinese (`万`/`亿`).
 *
 * @param {number | null | undefined} n
 * @param {{ lang?: 'en' | 'zh', precision?: number }} [options]
 * @returns {string}
 */
export function formatTokens(n, options = { lang: 'en', precision: 1 }) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  const lang = options?.lang === 'zh' ? 'zh' : 'en';
  const precision =
    typeof options?.precision === 'number' && Number.isFinite(options.precision) && options.precision >= 0
      ? Math.trunc(options.precision)
      : 1;

  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);

  if (lang === 'zh') {
    if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(precision)}亿`;
    if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(precision)}万`;
    return `${abs === 0 ? '' : sign}${Math.round(abs)}`;
  }

  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(precision)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(precision)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(precision)}K`;
  return `${abs === 0 ? '' : sign}${Math.round(abs)}`;
}

/**
 * Formats a numeric monetary amount with currency symbol and locale-appropriate decimals
 * (0 decimals for JPY/KRW, 2 decimals by default for other currencies).
 *
 * @param {number | null | undefined} amount
 * @param {string} [currency='USD']
 * @param {{ decimals?: number }} [options]
 * @returns {string}
 */
export function formatCurrency(amount, currency = 'USD', options = {}) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const code =
    typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD';
  const defaultDecimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const decimals =
    typeof options?.decimals === 'number' && Number.isFinite(options.decimals) && options.decimals >= 0
      ? Math.trunc(options.decimals)
      : defaultDecimals;

  const symbol = Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, code)
    ? CURRENCY_SYMBOLS[code]
    : `${code} `;

  const roundedZero = Math.abs(amount) < Math.pow(10, -(decimals + 1));
  const sign = !roundedZero && amount < 0 ? '-' : '';
  const abs = roundedZero ? 0 : Math.abs(amount);

  return `${sign}${symbol}${abs.toFixed(decimals)}`;
}

/**
 * Formats a percentage value (`82.4%`), returning `'—'` for null/NaN/non-finite inputs.
 *
 * @param {number | null | undefined} pct
 * @param {number} [decimals=1]
 * @returns {string}
 */
export function formatPercent(pct, decimals = 1) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—';
  const d =
    typeof decimals === 'number' && Number.isFinite(decimals) && decimals >= 0
      ? Math.trunc(decimals)
      : 1;
  return `${pct.toFixed(d)}%`;
}

/**
 * Formats a duration in milliseconds (`420ms`, `3.2s`, `4m 12s`, `2h 15m`, `1d 4h`)
 * with English or Chinese units.
 *
 * @param {number | null | undefined} ms
 * @param {{ lang?: 'en' | 'zh' }} [options]
 * @returns {string}
 */
export function formatDuration(ms, options = { lang: 'en' }) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const lang = options?.lang === 'zh' ? 'zh' : 'en';
  const clamped = Math.max(0, ms);

  if (clamped < 1_000) {
    return `${Math.round(clamped)}ms`;
  }

  if (clamped < 60_000) {
    const secStr = (clamped / 1_000).toFixed(1);
    if (Number(secStr) < 60) {
      return lang === 'zh' ? `${secStr}秒` : `${secStr}s`;
    }
  }

  if (clamped < 3_600_000) {
    const totalSec = Math.round(clamped / 1_000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) {
      if (lang === 'zh') {
        return secs > 0 ? `${mins}分${secs}秒` : `${mins}分`;
      }
      return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
    }
  }

  if (clamped < 86_400_000) {
    const totalMin = Math.round(clamped / 60_000);
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (hours < 24) {
      if (lang === 'zh') {
        return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
      }
      return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    }
  }

  const totalHours = Math.round(clamped / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (lang === 'zh') {
    return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
  }
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Formats an epoch timestamp (or Date / ISO string) into a `'YYYY-MM-DD'` date key.
 * Supports `'local'`, `'utc'`/`'UTC'`, or an IANA timezone name.
 *
 * @param {number | Date | string | null | undefined} ms
 * @param {string} [tz='local']
 * @returns {string | null}
 */
export function formatDateKey(ms, tz = 'local') {
  let date = null;
  if (ms instanceof Date) {
    date = ms;
  } else if (typeof ms === 'number' && Number.isFinite(ms)) {
    date = new Date(ms);
  } else if (typeof ms === 'string' && ms.trim()) {
    const parsed = Date.parse(ms.trim());
    if (Number.isFinite(parsed)) date = new Date(parsed);
  }

  if (!date || Number.isNaN(date.getTime())) return null;

  const normalizedTz = typeof tz === 'string' && tz.trim() ? tz.trim() : 'local';
  if (normalizedTz.toLowerCase() === 'utc') {
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  }
  if (normalizedTz.toLowerCase() === 'local') {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: normalizedTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fall back to local date formatting if IANA tz string is invalid
  }

  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Serializes any data payload to JSON string.
 *
 * @param {unknown} data
 * @param {{ pretty?: boolean }} [options]
 * @returns {string}
 */
export function toJsonExport(data, { pretty = true } = {}) {
  return JSON.stringify(data, null, pretty ? 2 : 0);
}

function escapeCsvField(rawValue) {
  if (rawValue === null || rawValue === undefined) return '';
  const str = typeof rawValue === 'object' ? JSON.stringify(rawValue) : String(rawValue);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Exports tabular row objects to RFC 4180 compliant CSV text.
 *
 * @param {Array<Record<string, unknown>>} rows
 * @param {Array<string | { key: string, label?: string, format?: (val: unknown, row: Record<string, unknown>) => unknown }>} [columns]
 * @param {{ lineEnding?: string }} [options]
 * @returns {string}
 */
export function toCsvExport(rows, columns, options = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const lineEnding = typeof options?.lineEnding === 'string' ? options.lineEnding : '\n';

  let colSpecs;
  if (Array.isArray(columns) && columns.length > 0) {
    colSpecs = columns.map((col) =>
      typeof col === 'string'
        ? { key: col, label: col, format: null }
        : {
            key: String(col.key),
            label: col.label != null ? String(col.label) : String(col.key),
            format: typeof col.format === 'function' ? col.format : null,
          },
    );
  } else if (safeRows.length > 0 && safeRows[0] && typeof safeRows[0] === 'object') {
    colSpecs = Object.keys(safeRows[0]).map((key) => ({ key, label: key, format: null }));
  } else {
    return '';
  }

  const lines = [colSpecs.map((c) => escapeCsvField(c.label)).join(',')];
  for (const row of safeRows) {
    const safeRow = row && typeof row === 'object' ? row : {};
    const cells = colSpecs.map((c) => {
      const raw = safeRow[c.key];
      const val = c.format ? c.format(raw, safeRow) : raw;
      return escapeCsvField(val);
    });
    lines.push(cells.join(','));
  }

  return lines.join(lineEnding);
}

const MD_LABELS = Object.freeze({
  en: {
    title: 'Antigravity Usage & Token Intelligence Report',
    generatedAt: 'Generated',
    range: 'Range',
    currency: 'Currency',
    summaryHeading: 'Summary',
    metric: 'Metric',
    value: 'Value',
    sessions: 'Sessions',
    turns: 'Turns',
    totalTokens: 'Total Tokens',
    freshInput: 'Fresh Input',
    cacheRead: 'Cache Read',
    cacheWrite: 'Cache Write',
    outputTokens: 'Output Tokens',
    thinkingTokens: 'Thinking Tokens',
    compactionTokens: 'Compaction Tokens',
    cacheHitRate: 'Cache Hit Rate',
    estCost: 'Estimated Cost',
    cacheSaved: 'Cache Savings',
    byModelHeading: 'Usage by Model',
    model: 'Model',
    tokens: 'Tokens',
    cost: 'Cost',
    byWorkspaceHeading: 'Usage by Workspace',
    workspace: 'Workspace',
    parentVsSubagentHeading: 'Parent vs Subagent',
    role: 'Role',
    parent: 'Parent',
    subagent: 'Subagent',
    speedHeading: 'Streaming Speed & Latency',
    samples: 'Generations',
    validTpsSamples: 'Valid TPS Samples',
    bufferedFlushes: 'Buffered Flushes Filtered',
    avgTps: 'Avg Speed',
    medianTps: 'Median Speed',
    peakTps: 'Peak Speed',
    ttftAvg: 'TTFT Avg',
    ttftP50: 'TTFT P50',
    ttftP90: 'TTFT P90',
    errorRate: 'Error Rate',
    retries: 'Total Retries',
    quotaHeading: 'Account Quota',
    bucket: 'Bucket',
    pool: 'Pool',
    remaining: 'Remaining',
    pace: 'Pace',
    resetsIn: 'Resets In',
  },
  zh: {
    title: 'Antigravity 用量与 Token 洞察报告',
    generatedAt: '生成时间',
    range: '统计范围',
    currency: '计价币种',
    summaryHeading: '核心汇总',
    metric: '指标',
    value: '数值',
    sessions: '会话数',
    turns: '轮次数',
    totalTokens: '总 Token',
    freshInput: '新输入 Token',
    cacheRead: '缓存命中 Token',
    cacheWrite: '缓存写入 Token',
    outputTokens: '输出 Token',
    thinkingTokens: '思考 Token',
    compactionTokens: '压缩消耗 Token',
    cacheHitRate: '缓存命中率',
    estCost: '估算费用',
    cacheSaved: '缓存节省',
    byModelHeading: '按模型分布',
    model: '模型',
    tokens: 'Token 数',
    cost: '费用',
    byWorkspaceHeading: '按工作区分布',
    workspace: '工作区',
    parentVsSubagentHeading: '主会话 vs 子智能体',
    role: '角色',
    parent: '主会话',
    subagent: '子智能体',
    speedHeading: '流式速度与延迟',
    samples: '生成次数',
    validTpsSamples: '有效速率样本',
    bufferedFlushes: '过滤缓冲突发',
    avgTps: '平均速度',
    medianTps: '中位速度',
    peakTps: '峰值速度',
    ttftAvg: '首字延迟均值',
    ttftP50: '首字延迟 P50',
    ttftP90: '首字延迟 P90',
    errorRate: '错误率',
    retries: '重试次数',
    quotaHeading: '账号配额状态',
    bucket: '配额桶',
    pool: '配额池',
    remaining: '剩余比例',
    pace: '消耗节奏',
    resetsIn: '重置倒计时',
  },
});

/**
 * Generates a concise bilingual Markdown report from a usage ledger or session snapshot.
 *
 * @param {Record<string, any>} snapshot
 * @param {{ lang?: 'en' | 'zh', currency?: string, title?: string }} [options]
 * @returns {string}
 */
export function toMarkdownReport(snapshot, options = { lang: 'en' }) {
  const safeSnap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const lang = options?.lang === 'zh' ? 'zh' : 'en';
  const t = MD_LABELS[lang];
  const totals = safeSnap.totals && typeof safeSnap.totals === 'object' ? safeSnap.totals : {};
  const sourceCurrency =
    typeof totals.currency === 'string' && totals.currency.trim()
      ? totals.currency.trim().toUpperCase()
      : 'USD';
  const currency =
    typeof options?.currency === 'string' && options.currency.trim()
      ? options.currency.trim().toUpperCase()
      : sourceCurrency;
  const resolveDisplayCost = (row, usdKey, localKey) => {
    if (currency === sourceCurrency && typeof row?.[localKey] === 'number') {
      return row[localKey];
    }
    if (typeof row?.[usdKey] === 'number') {
      return convertCurrency(row[usdKey], currency, options?.customRates ?? null);
    }
    if (typeof row?.[localKey] === 'number') {
      return row[localKey];
    }
    return 0;
  };

  const lines = [];
  lines.push(`# ${options?.title ?? t.title}`);
  lines.push('');

  const metaParts = [];
  if (safeSnap.generatedAtMs) {
    metaParts.push(`**${t.generatedAt}**: ${new Date(safeSnap.generatedAtMs).toISOString()}`);
  }
  if (safeSnap.range) {
    const rangeLabel =
      typeof safeSnap.range === 'string'
        ? safeSnap.range
        : safeSnap.range.range ?? 'all';
    metaParts.push(`**${t.range}**: \`${rangeLabel}\``);
  }
  metaParts.push(`**${t.currency}**: \`${currency}\``);
  lines.push(metaParts.join(' | '));
  lines.push('');

  // Summary table
  lines.push(`## ${t.summaryHeading}`);
  lines.push('');
  lines.push(`| ${t.metric} | ${t.value} |`);
  lines.push('| --- | ---: |');
  const summaryRows = [
    [t.sessions, totals.sessions != null ? String(totals.sessions) : '0'],
    [t.turns, totals.turns != null ? String(totals.turns) : '0'],
    [t.totalTokens, formatTokens(totals.totalTokens ?? 0, { lang })],
    [t.freshInput, formatTokens(totals.freshInputTokens ?? 0, { lang })],
    [t.cacheRead, formatTokens(totals.cacheReadTokens ?? 0, { lang })],
    ...(totals.cacheWriteTokens > 0
      ? [[t.cacheWrite, formatTokens(totals.cacheWriteTokens, { lang })]]
      : []),
    [t.outputTokens, formatTokens(totals.outputTokens ?? 0, { lang })],
    ...(totals.thinkingTokens > 0
      ? [[t.thinkingTokens, formatTokens(totals.thinkingTokens, { lang })]]
      : []),
    ...(totals.compactionTokens > 0
      ? [[t.compactionTokens, formatTokens(totals.compactionTokens, { lang })]]
      : []),
    [t.cacheHitRate, formatPercent(totals.cacheHitPct ?? 0)],
    [t.estCost, formatCurrency(resolveDisplayCost(totals, 'costUsd', 'totalCost'), currency)],
    [t.cacheSaved, formatCurrency(resolveDisplayCost(totals, 'cacheSavedUsd', 'cacheSaved'), currency)],
  ];
  for (const [label, val] of summaryRows) {
    lines.push(`| ${escapeMdCell(label)} | ${escapeMdCell(val)} |`);
  }
  lines.push('');

  // By Model
  if (Array.isArray(safeSnap.byModel) && safeSnap.byModel.length > 0) {
    lines.push(`## ${t.byModelHeading}`);
    lines.push('');
    lines.push(`| ${t.model} | ${t.turns} | ${t.tokens} | ${t.cacheHitRate} | ${t.cost} |`);
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const row of safeSnap.byModel) {
      lines.push(
        `| ${escapeMdCell(row.displayName || row.modelId || 'unknown')} | ${row.turns ?? 0} | ${formatTokens(row.totalTokens ?? 0, { lang })} | ${formatPercent(row.cacheHitPct ?? 0)} | ${formatCurrency(resolveDisplayCost(row, 'costUsd', 'totalCost'), currency)} |`,
      );
    }
    lines.push('');
  }

  // By Workspace
  if (Array.isArray(safeSnap.byWorkspace) && safeSnap.byWorkspace.length > 0) {
    lines.push(`## ${t.byWorkspaceHeading}`);
    lines.push('');
    lines.push(`| ${t.workspace} | ${t.sessions} | ${t.turns} | ${t.tokens} | ${t.cost} |`);
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const row of safeSnap.byWorkspace) {
      lines.push(
        `| ${escapeMdCell(row.workspace || 'unknown')} | ${row.sessions ?? 0} | ${row.turns ?? 0} | ${formatTokens(row.totalTokens ?? 0, { lang })} | ${formatCurrency(resolveDisplayCost(row, 'costUsd', 'totalCost'), currency)} |`,
      );
    }
    lines.push('');
  }

  // Parent vs Subagent
  if (safeSnap.parentVsSubagent && (safeSnap.parentVsSubagent.parent || safeSnap.parentVsSubagent.subagent)) {
    const p = safeSnap.parentVsSubagent.parent ?? {};
    const s = safeSnap.parentVsSubagent.subagent ?? {};
    if ((p.totalTokens ?? 0) > 0 || (s.totalTokens ?? 0) > 0) {
      lines.push(`## ${t.parentVsSubagentHeading}`);
      lines.push('');
      lines.push(`| ${t.role} | ${t.sessions} | ${t.turns} | ${t.tokens} | ${t.cost} |`);
      lines.push('| --- | ---: | ---: | ---: | ---: |');
      lines.push(
        `| ${t.parent} | ${p.sessions ?? 0} | ${p.turns ?? 0} | ${formatTokens(p.totalTokens ?? 0, { lang })} | ${formatCurrency(resolveDisplayCost(p, 'costUsd', 'totalCost'), currency)} |`,
      );
      lines.push(
        `| ${t.subagent} | ${s.sessions ?? 0} | ${s.turns ?? 0} | ${formatTokens(s.totalTokens ?? 0, { lang })} | ${formatCurrency(resolveDisplayCost(s, 'costUsd', 'totalCost'), currency)} |`,
      );
      lines.push('');
    }
  }

  // Speed & Latency
  if (safeSnap.speed && safeSnap.speed.sampleCount > 0) {
    const sp = safeSnap.speed;
    lines.push(`## ${t.speedHeading}`);
    lines.push('');
    lines.push(`| ${t.metric} | ${t.value} |`);
    lines.push('| --- | ---: |');
    lines.push(`| ${t.samples} | ${sp.sampleCount} |`);
    lines.push(`| ${t.validTpsSamples} | ${sp.validTpsSamples ?? 0} |`);
    lines.push(`| ${t.bufferedFlushes} | ${sp.bufferedFlushCount ?? 0} |`);
    lines.push(`| ${t.avgTps} | ${sp.avgTps != null ? `${sp.avgTps.toFixed(1)} tok/s` : '—'} |`);
    lines.push(`| ${t.medianTps} | ${sp.medianTps != null ? `${sp.medianTps.toFixed(1)} tok/s` : '—'} |`);
    lines.push(`| ${t.peakTps} | ${sp.peakTps != null ? `${sp.peakTps.toFixed(1)} tok/s` : '—'} |`);
    lines.push(`| ${t.ttftAvg} | ${formatDuration(sp.ttftAvgMs, { lang })} |`);
    lines.push(`| ${t.ttftP50} | ${formatDuration(sp.ttftP50Ms, { lang })} |`);
    lines.push(`| ${t.ttftP90} | ${formatDuration(sp.ttftP90Ms, { lang })} |`);
    lines.push(`| ${t.errorRate} | ${formatPercent(sp.errorRatePct ?? 0)} |`);
    lines.push(`| ${t.retries} | ${sp.totalRetries ?? 0} |`);
    lines.push('');
  }

  // Quota
  if (safeSnap.quota?.available && Array.isArray(safeSnap.quota.buckets) && safeSnap.quota.buckets.length > 0) {
    lines.push(`## ${t.quotaHeading}`);
    lines.push('');
    lines.push(`| ${t.bucket} | ${t.pool} | ${t.remaining} | ${t.pace} | ${t.resetsIn} |`);
    lines.push('| --- | --- | ---: | --- | ---: |');
    for (const b of safeSnap.quota.buckets) {
      const rem = b.remainingFraction != null ? formatPercent(b.remainingFraction * 100) : '—';
      lines.push(
        `| ${escapeMdCell(b.name || b.id)} | ${escapeMdCell(b.pool || 'unknown')} | ${rem} | ${escapeMdCell(b.paceStatus || 'unknown')} | ${formatDuration(b.resetInMs, { lang })} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}
