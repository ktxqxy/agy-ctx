/**
 * Cross-session incremental usage & cost ledger engine across Desktop, CLI, IDE, and custom roots.
 * Supports `(filePath, mtimeMs, sizeBytes)` incremental caching, 90-day historical archive rollup,
 * fork-clone exclusion, compaction token separation, multi-dimension aggregation, and 52-week heatmaps.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { formatDateKey } from './formatters.mjs';
import { normalizeModelId, resolveModelInfo } from './models.mjs';
import { calculateTokenCost, convertCurrency } from './pricing.mjs';
import { discoverConversations } from './source-discovery.mjs';
import { analyzeSpeedMetrics } from './speed-metrics.mjs';
import { readConversationDb } from './sqlite-reader.mjs';
import { readTranscript } from './transcript-reader.mjs';

export const LEDGER_CACHE_VERSION = 1;

const DAY_MS = 86_400_000;
const DEFAULT_ARCHIVE_AGE_DAYS = 90;
const CACHE_FILENAME = 'ledger-cache.json';
const ARCHIVE_FILENAME = 'archive-90d.json';

/** @type {Map<string, { version: number, mtimeMs: number, sizeBytes: number, session: any }>} */
const inMemoryFileCache = new Map();

function toNonNegNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo]);
}

function parseDateOnlyKey(str) {
  if (typeof str !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!match) return null;
  return {
    key: match[0],
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function parseBoundaryMs(raw, endOfDay, tz) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.getTime();
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const dateOnly = parseDateOnlyKey(trimmed);
  if (dateOnly) {
    const h = endOfDay ? 23 : 0;
    const min = endOfDay ? 59 : 0;
    const sec = endOfDay ? 59 : 0;
    const ms = endOfDay ? 999 : 0;
    if (typeof tz === 'string' && tz.toLowerCase() === 'utc') {
      return Date.UTC(dateOnly.year, dateOnly.month - 1, dateOnly.day, h, min, sec, ms);
    }
    return new Date(dateOnly.year, dateOnly.month - 1, dateOnly.day, h, min, sec, ms).getTime();
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function toIsoWeek(dateKey) {
  const parts = dateKey.split('-').map(Number);
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  const dow = date.getUTCDay() || 7; // Mon=1 .. Sun=7
  const monday = new Date(date.getTime() - (dow - 1) * DAY_MS);
  const thursday = new Date(date.getTime() + (4 - dow) * DAY_MS);
  const isoYear = thursday.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const weekNo = Math.ceil(((thursday.getTime() - jan1) / DAY_MS + 1) / 7);
  const startDate = `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
  return {
    week: `${isoYear}-W${pad2(weekNo)}`,
    startDate,
  };
}

/**
 * Expands session wrapper records (with `events[]`) into flat normalized event entries,
 * while passing already-flat entries through with normalized field names.
 *
 * @param {Array<Record<string, any>>} entries
 */
function flattenAndNormalizeEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];

  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;

    if (Array.isArray(item.events)) {
      for (const ev of item.events) {
        if (!ev || typeof ev !== 'object') continue;
        out.push(
          normalizeFlatEntry({
            conversationId: item.conversationId,
            sourceKind: item.sourceKind ?? item.source,
            workspace: item.workspace,
            isSubagent: item.isSubagent,
            parentConversationId: item.parentConversationId ?? null,
            ...ev,
          }),
        );
      }
      continue;
    }

    out.push(normalizeFlatEntry(item));
  }

  return out;
}

function normalizeFlatEntry(raw) {
  const kind = raw.kind === 'compaction' ? 'compaction' : 'generation';
  const rawModel = raw.modelId ?? raw.model ?? raw.responseModel ?? raw.modelEnum ?? 'unknown';
  const modelInfo = resolveModelInfo(rawModel, {
    modelEnum: raw.modelEnum,
    responseModel: raw.responseModel ?? undefined,
    displayName: raw.displayName ?? raw.modelDisplayName ?? undefined,
  });

  const freshInputTokens = toNonNegNumber(
    raw.freshInputTokens ?? raw.inputTokens ?? raw.input_tokens,
  );
  const cacheReadTokens = toNonNegNumber(
    raw.cacheReadTokens ?? raw.cache_read_tokens ?? raw.cache_read_input_tokens,
  );
  const cacheWriteTokens = toNonNegNumber(
    raw.cacheWriteTokens ??
      raw.cacheCreationTokens ??
      raw.cache_creation_tokens ??
      raw.cache_creation_input_tokens,
  );

  let thinkingTokens = toNonNegNumber(raw.thinkingTokens ?? raw.thinkingOutputTokens);
  let responseTokens = toNonNegNumber(raw.responseTokens ?? raw.responseOutputTokens);
  let outputTokens = toNonNegNumber(raw.outputTokens ?? raw.output_tokens);

  if (outputTokens === 0 && (thinkingTokens > 0 || responseTokens > 0)) {
    outputTokens = thinkingTokens + responseTokens;
  } else if (outputTokens > 0 && thinkingTokens === 0 && responseTokens === 0) {
    responseTokens = outputTokens;
  }

  let compactionTokens = toNonNegNumber(raw.compactionTokens);
  if (kind === 'compaction' && compactionTokens === 0) {
    compactionTokens = freshInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  }

  let timestampMs = null;
  const rawTs = raw.timestampMs ?? raw.lastActivityMs ?? raw.createdAtMs ?? raw.date;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    timestampMs = rawTs;
  } else if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsed = Date.parse(rawTs.trim());
    if (Number.isFinite(parsed)) timestampMs = parsed;
  }

  return {
    conversationId:
      typeof raw.conversationId === 'string' && raw.conversationId.trim()
        ? raw.conversationId.trim()
        : 'unknown',
    sourceKind:
      typeof (raw.sourceKind ?? raw.source) === 'string' && String(raw.sourceKind ?? raw.source).trim()
        ? String(raw.sourceKind ?? raw.source).trim().toLowerCase()
        : 'custom',
    workspace:
      typeof raw.workspace === 'string' && raw.workspace.trim() ? raw.workspace.trim() : 'unknown',
    isSubagent: Boolean(raw.isSubagent),
    parentConversationId:
      typeof raw.parentConversationId === 'string' && raw.parentConversationId.trim()
        ? raw.parentConversationId.trim()
        : null,
    timestampMs,
    kind,
    modelId: modelInfo.id,
    displayName: raw.displayName ?? raw.modelDisplayName ?? modelInfo.displayName,
    family: modelInfo.family,
    provider: modelInfo.provider,
    quotaPool: modelInfo.quotaPool,
    responseModel:
      typeof raw.responseModel === 'string' && raw.responseModel.trim()
        ? raw.responseModel.trim()
        : null,
    modelEnum: typeof raw.modelEnum === 'number' ? raw.modelEnum : null,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    compactionTokens,
    ttftMs: typeof raw.ttftMs === 'number' && Number.isFinite(raw.ttftMs) ? raw.ttftMs : null,
    streamingMs:
      typeof (raw.streamingMs ?? raw.streamingDurationMs) === 'number' &&
      Number.isFinite(raw.streamingMs ?? raw.streamingDurationMs)
        ? (raw.streamingMs ?? raw.streamingDurationMs)
        : null,
    retryCount: toNonNegNumber(raw.retryCount),
    retries: Array.isArray(raw.retries) ? raw.retries : undefined,
    error: typeof raw.error === 'string' && raw.error ? raw.error : null,
    hasError: Boolean(raw.hasError || (typeof raw.error === 'string' && raw.error.trim())),
    idx: raw.idx ?? null,
    turnsWeight:
      typeof raw.turns === 'number' && Number.isFinite(raw.turns) && raw.turns > 0
        ? Math.trunc(raw.turns)
        : kind === 'generation'
          ? 1
          : 0,
  };
}

function matchesDimensionFilters(entry, spec) {
  if (spec.conversationId) {
    const allowed = Array.isArray(spec.conversationId)
      ? new Set(spec.conversationId.map(String))
      : new Set([String(spec.conversationId)]);
    if (!allowed.has(entry.conversationId)) return false;
  }

  const sourceFilter = spec.source ?? spec.sourceKind;
  if (sourceFilter) {
    const allowed = Array.isArray(sourceFilter)
      ? new Set(sourceFilter.map((s) => String(s).toLowerCase()))
      : new Set([String(sourceFilter).toLowerCase()]);
    if (!allowed.has(entry.sourceKind.toLowerCase())) return false;
  }

  if (spec.model) {
    const rawFilters = Array.isArray(spec.model) ? spec.model : [spec.model];
    const matched = rawFilters.some((f) => {
      if (!f) return true;
      const needle = String(f).trim().toLowerCase();
      const normNeedle = normalizeModelId(needle);
      return (
        entry.modelId.toLowerCase() === needle ||
        entry.modelId.toLowerCase() === normNeedle ||
        entry.family.toLowerCase() === needle ||
        entry.family.toLowerCase() === normNeedle ||
        entry.modelId.toLowerCase().includes(needle) ||
        entry.displayName.toLowerCase().includes(needle) ||
        (entry.responseModel && entry.responseModel.toLowerCase().includes(needle))
      );
    });
    if (!matched) return false;
  }

  if (spec.workspace) {
    const rawWs = Array.isArray(spec.workspace) ? spec.workspace : [spec.workspace];
    const entryWsLower = entry.workspace.toLowerCase();
    const matched = rawWs.some((w) => {
      if (!w) return true;
      const needle = String(w).trim().toLowerCase();
      return entryWsLower === needle || entryWsLower.includes(needle);
    });
    if (!matched) return false;
  }

  return true;
}

/**
 * Filters ledger entries by time range (`session`, `today`, `24h`, `7d`, `30d`, `daily`,
 * `weekly`, `monthly`, `all`), explicit `since`/`until` bounds, and `model`/`workspace`/`source`/`conversationId`.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {string | {
 *   range?: 'session' | 'today' | '24h' | '7d' | '30d' | 'daily' | 'weekly' | 'monthly' | 'all',
 *   since?: string | number | Date | null,
 *   until?: string | number | Date | null,
 *   model?: string | string[] | null,
 *   workspace?: string | string[] | null,
 *   source?: string | string[] | null,
 *   sourceKind?: string | string[] | null,
 *   conversationId?: string | string[] | null,
 *   tz?: string,
 * }} [rangeSpec]
 * @param {number} [nowMs=Date.now()]
 */
export function filterEntriesByRange(entries, rangeSpec = {}, nowMs = Date.now()) {
  const normalized = flattenAndNormalizeEntries(entries);
  const spec =
    typeof rangeSpec === 'string'
      ? { range: rangeSpec }
      : rangeSpec && typeof rangeSpec === 'object'
        ? rangeSpec
        : {};
  const tz = typeof spec.tz === 'string' && spec.tz.trim() ? spec.tz.trim() : 'local';
  const range =
    typeof spec.range === 'string' && spec.range.trim() ? spec.range.trim().toLowerCase() : 'all';

  // Apply dimension filters first (so `range: 'session'` picks the latest matching session)
  let filtered = normalized.filter((e) => matchesDimensionFilters(e, spec));

  if (range === 'session') {
    if (!spec.conversationId && filtered.length > 0) {
      let latestConvId = filtered[0].conversationId;
      let latestTs = filtered[0].timestampMs ?? -Infinity;
      for (const entry of filtered) {
        const ts = entry.timestampMs ?? -Infinity;
        if (ts > latestTs) {
          latestTs = ts;
          latestConvId = entry.conversationId;
        }
      }
      filtered = filtered.filter((e) => e.conversationId === latestConvId);
    }
  } else if (range === 'today' || range === 'daily') {
    const todayKey = formatDateKey(nowMs, tz);
    filtered = filtered.filter(
      (e) => e.timestampMs !== null && formatDateKey(e.timestampMs, tz) === todayKey,
    );
  } else if (range === '24h') {
    const cutoff = nowMs - 24 * 3_600_000;
    filtered = filtered.filter(
      (e) => e.timestampMs !== null && e.timestampMs >= cutoff && e.timestampMs <= nowMs,
    );
  } else if (range === '7d' || range === 'weekly') {
    const cutoff = nowMs - 7 * DAY_MS;
    filtered = filtered.filter(
      (e) => e.timestampMs !== null && e.timestampMs >= cutoff && e.timestampMs <= nowMs,
    );
  } else if (range === '30d' || range === 'monthly') {
    const cutoff = nowMs - 30 * DAY_MS;
    filtered = filtered.filter(
      (e) => e.timestampMs !== null && e.timestampMs >= cutoff && e.timestampMs <= nowMs,
    );
  }

  // Apply explicit `since` / `until` bounds
  const sinceDateOnly = typeof spec.since === 'string' ? parseDateOnlyKey(spec.since) : null;
  const untilDateOnly = typeof spec.until === 'string' ? parseDateOnlyKey(spec.until) : null;

  if (sinceDateOnly) {
    filtered = filtered.filter((e) => {
      if (e.timestampMs === null) return false;
      const key = formatDateKey(e.timestampMs, tz);
      return key !== null && key >= sinceDateOnly.key;
    });
  } else if (spec.since != null && spec.since !== '') {
    const sinceMs = parseBoundaryMs(spec.since, false, tz);
    if (sinceMs !== null) {
      filtered = filtered.filter((e) => e.timestampMs !== null && e.timestampMs >= sinceMs);
    }
  }

  if (untilDateOnly) {
    filtered = filtered.filter((e) => {
      if (e.timestampMs === null) return false;
      const key = formatDateKey(e.timestampMs, tz);
      return key !== null && key <= untilDateOnly.key;
    });
  } else if (spec.until != null && spec.until !== '') {
    const untilMs = parseBoundaryMs(spec.until, true, tz);
    if (untilMs !== null) {
      filtered = filtered.filter((e) => e.timestampMs !== null && e.timestampMs <= untilMs);
    }
  }

  return filtered;
}

/**
 * Generates a 52–53 week calendar heatmap ending on `nowMs` date with adaptive quartile
 * intensity levels `0..4` (`0` for zero tokens, `1..4` via Q1/Q2/Q3 over active days).
 *
 * @param {Map<string, number> | Record<string, number>} dailyTokenMap
 * @param {number} [nowMs=Date.now()]
 * @param {{ tz?: string }} [options]
 */
export function buildHeatmap52Weeks(dailyTokenMap, nowMs = Date.now(), options = {}) {
  const tz = typeof options?.tz === 'string' && options.tz.trim() ? options.tz.trim() : 'local';
  const lookup = (dateKey) => {
    if (!dailyTokenMap) return 0;
    if (dailyTokenMap instanceof Map) {
      return toNonNegNumber(dailyTokenMap.get(dateKey));
    }
    if (typeof dailyTokenMap === 'object') {
      return toNonNegNumber(dailyTokenMap[dateKey]);
    }
    return 0;
  };

  const endDate = formatDateKey(nowMs, tz) ?? formatDateKey(Date.now(), 'utc');
  const [ey, em, ed] = endDate.split('-').map(Number);
  const endUtcMs = Date.UTC(ey, em - 1, ed);
  const endDow = new Date(endUtcMs).getUTCDay(); // 0=Sun..6=Sat

  // 52 full weeks prior + current partial/full week ending on `endDate` (53 columns; 365..371 days)
  const endWeekSundayUtcMs = endUtcMs - endDow * DAY_MS;
  const startUtcMs = endWeekSundayUtcMs - 52 * 7 * DAY_MS;

  const days = [];
  const activeValues = [];
  let totalTokens = 0;
  let maxDayTokens = 0;

  for (let cursor = startUtcMs; cursor <= endUtcMs; cursor += DAY_MS) {
    const d = new Date(cursor);
    const dateKey = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const tokens = lookup(dateKey);
    days.push({ date: dateKey, tokens, level: 0 });
    if (tokens > 0) {
      activeValues.push(tokens);
      totalTokens += tokens;
      if (tokens > maxDayTokens) maxDayTokens = tokens;
    }
  }

  let q1 = 0;
  let q2 = 0;
  let q3 = 0;

  if (activeValues.length > 0) {
    activeValues.sort((a, b) => a - b);
    q1 = percentileSorted(activeValues, 0.25);
    q2 = percentileSorted(activeValues, 0.5);
    q3 = percentileSorted(activeValues, 0.75);

    for (const cell of days) {
      if (cell.tokens <= 0) {
        cell.level = 0;
      } else if (cell.tokens <= q1) {
        cell.level = 1;
      } else if (cell.tokens <= q2) {
        cell.level = 2;
      } else if (cell.tokens <= q3) {
        cell.level = 3;
      } else {
        cell.level = 4;
      }
    }
  }

  const weeks = [];
  for (let i = 0; i < days.length; i += 7) {
    weeks.push(days.slice(i, i + 7));
  }

  return {
    startDate: days[0]?.date ?? endDate,
    endDate,
    activeDays: activeValues.length,
    totalTokens,
    maxDayTokens,
    thresholds: [q1, q2, q3],
    weeks,
  };
}

function createTotalsAccumulator() {
  return {
    sessionIds: new Set(),
    turns: 0,
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    compactionTokens: 0,
    costUsd: 0,
    cacheSavedUsd: 0,
  };
}

function accumulateEntry(acc, entry, costInfo) {
  acc.sessionIds.add(entry.conversationId);

  if (entry.kind === 'compaction') {
    const cpTokens =
      entry.compactionTokens > 0
        ? entry.compactionTokens
        : entry.freshInputTokens +
          entry.cacheReadTokens +
          entry.cacheWriteTokens +
          entry.outputTokens;
    acc.compactionTokens += cpTokens;
  } else {
    acc.turns += entry.turnsWeight;
    acc.freshInputTokens += entry.freshInputTokens;
    acc.cacheReadTokens += entry.cacheReadTokens;
    acc.cacheWriteTokens += entry.cacheWriteTokens;
    acc.outputTokens += entry.outputTokens;
    acc.thinkingTokens += entry.thinkingTokens;
    acc.responseTokens += entry.responseTokens;
    acc.compactionTokens += entry.compactionTokens;
  }

  acc.costUsd += costInfo.totalCostUsd;
  acc.cacheSavedUsd += costInfo.cacheSavedUsd;
}

function finalizeTotals(acc, currency, customRates) {
  const totalInputTokens = acc.freshInputTokens + acc.cacheReadTokens + acc.cacheWriteTokens;
  const totalTokens = totalInputTokens + acc.outputTokens + acc.compactionTokens;
  const cacheHitPct = totalInputTokens > 0 ? (acc.cacheReadTokens / totalInputTokens) * 100 : 0;

  return {
    sessions: acc.sessionIds.size,
    turns: acc.turns,
    freshInputTokens: acc.freshInputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalInputTokens,
    outputTokens: acc.outputTokens,
    thinkingTokens: acc.thinkingTokens,
    responseTokens: acc.responseTokens,
    compactionTokens: acc.compactionTokens,
    totalTokens,
    cacheHitPct,
    costUsd: acc.costUsd,
    cacheSavedUsd: acc.cacheSavedUsd,
    currency,
    totalCost: convertCurrency(acc.costUsd, currency, customRates),
    cacheSaved: convertCurrency(acc.cacheSavedUsd, currency, customRates),
  };
}

function computeEntryCost(entry, pricingOptions) {
  if (
    entry.kind === 'compaction' &&
    entry.freshInputTokens === 0 &&
    entry.cacheReadTokens === 0 &&
    entry.cacheWriteTokens === 0 &&
    entry.outputTokens === 0 &&
    entry.compactionTokens > 0
  ) {
    return calculateTokenCost(
      { freshInputTokens: entry.compactionTokens },
      entry.modelId,
      pricingOptions,
    );
  }
  return calculateTokenCost(
    {
      freshInputTokens: entry.freshInputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      outputTokens: entry.outputTokens,
    },
    entry.modelId,
    pricingOptions,
  );
}

/**
 * Aggregates normalized ledger entries into totals, multi-dimension breakdowns,
 * parent vs subagent attribution, speed summary, 5-period quick summary, and 52-week heatmap.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {{
 *   currency?: string,
 *   customOverrides?: Record<string, any> | null,
 *   customPricing?: Record<string, any> | null,
 *   customRates?: Record<string, number> | null,
 *   nowMs?: number,
 *   tz?: string,
 *   allEntriesForPeriods?: Array<Record<string, any>>,
 * }} [options]
 */
export function aggregateUsageEntries(entries, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const currency =
    typeof safeOpts.currency === 'string' && safeOpts.currency.trim()
      ? safeOpts.currency.trim().toUpperCase()
      : 'USD';
  const nowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();
  const tz = typeof safeOpts.tz === 'string' && safeOpts.tz.trim() ? safeOpts.tz.trim() : 'local';
  const pricingOpts = {
    currency,
    customOverrides: safeOpts.customOverrides ?? safeOpts.customPricing ?? null,
    customRates: safeOpts.customRates ?? null,
  };

  const normalized = flattenAndNormalizeEntries(entries);

  const totalsAcc = createTotalsAccumulator();
  const parentAcc = createTotalsAccumulator();
  const subagentAcc = createTotalsAccumulator();

  /** @type {Map<string, { meta: any, acc: ReturnType<typeof createTotalsAccumulator> }>} */
  const modelMap = new Map();
  /** @type {Map<string, ReturnType<typeof createTotalsAccumulator>>} */
  const workspaceMap = new Map();
  /** @type {Map<string, { meta: any, models: Set<string>, acc: ReturnType<typeof createTotalsAccumulator> }>} */
  const sessionMap = new Map();
  /** @type {Map<string, ReturnType<typeof createTotalsAccumulator>>} */
  const sourceMap = new Map();
  /** @type {Map<string, ReturnType<typeof createTotalsAccumulator>>} */
  const dayMap = new Map();
  /** @type {Map<string, { startDate: string, acc: ReturnType<typeof createTotalsAccumulator> }>} */
  const weekMap = new Map();
  /** @type {Map<string, ReturnType<typeof createTotalsAccumulator>>} */
  const monthMap = new Map();

  const generationEvents = [];

  for (const entry of normalized) {
    const costInfo = computeEntryCost(entry, pricingOpts);
    accumulateEntry(totalsAcc, entry, costInfo);
    accumulateEntry(entry.isSubagent ? subagentAcc : parentAcc, entry, costInfo);

    if (entry.kind === 'generation') {
      generationEvents.push(entry);
    }

    // byModel
    let modelRec = modelMap.get(entry.modelId);
    if (!modelRec) {
      modelRec = {
        meta: {
          modelId: entry.modelId,
          displayName: entry.displayName,
          family: entry.family,
          provider: entry.provider,
          quotaPool: entry.quotaPool,
        },
        acc: createTotalsAccumulator(),
      };
      modelMap.set(entry.modelId, modelRec);
    }
    accumulateEntry(modelRec.acc, entry, costInfo);

    // byWorkspace
    let wsAcc = workspaceMap.get(entry.workspace);
    if (!wsAcc) {
      wsAcc = createTotalsAccumulator();
      workspaceMap.set(entry.workspace, wsAcc);
    }
    accumulateEntry(wsAcc, entry, costInfo);

    // bySession
    let sessRec = sessionMap.get(entry.conversationId);
    if (!sessRec) {
      sessRec = {
        meta: {
          conversationId: entry.conversationId,
          sourceKind: entry.sourceKind,
          workspace: entry.workspace,
          isSubagent: entry.isSubagent,
          parentConversationId: entry.parentConversationId,
          firstActivityMs: entry.timestampMs,
          lastActivityMs: entry.timestampMs,
        },
        models: new Set(),
        acc: createTotalsAccumulator(),
      };
      sessionMap.set(entry.conversationId, sessRec);
    }
    if (entry.timestampMs !== null) {
      if (sessRec.meta.firstActivityMs === null || entry.timestampMs < sessRec.meta.firstActivityMs) {
        sessRec.meta.firstActivityMs = entry.timestampMs;
      }
      if (sessRec.meta.lastActivityMs === null || entry.timestampMs > sessRec.meta.lastActivityMs) {
        sessRec.meta.lastActivityMs = entry.timestampMs;
      }
    }
    sessRec.models.add(entry.modelId);
    accumulateEntry(sessRec.acc, entry, costInfo);

    // bySource
    let srcAcc = sourceMap.get(entry.sourceKind);
    if (!srcAcc) {
      srcAcc = createTotalsAccumulator();
      sourceMap.set(entry.sourceKind, srcAcc);
    }
    accumulateEntry(srcAcc, entry, costInfo);

    // Time buckets (byDay, byWeek, byMonth)
    if (entry.timestampMs !== null) {
      const dateKey = formatDateKey(entry.timestampMs, tz);
      if (dateKey) {
        let dAcc = dayMap.get(dateKey);
        if (!dAcc) {
          dAcc = createTotalsAccumulator();
          dayMap.set(dateKey, dAcc);
        }
        accumulateEntry(dAcc, entry, costInfo);

        const isoWeek = toIsoWeek(dateKey);
        let wRec = weekMap.get(isoWeek.week);
        if (!wRec) {
          wRec = { startDate: isoWeek.startDate, acc: createTotalsAccumulator() };
          weekMap.set(isoWeek.week, wRec);
        }
        accumulateEntry(wRec.acc, entry, costInfo);

        const monthKey = dateKey.slice(0, 7);
        let mAcc = monthMap.get(monthKey);
        if (!mAcc) {
          mAcc = createTotalsAccumulator();
          monthMap.set(monthKey, mAcc);
        }
        accumulateEntry(mAcc, entry, costInfo);
      }
    }
  }

  const byModel = Array.from(modelMap.values())
    .map((r) => ({ ...r.meta, ...finalizeTotals(r.acc, currency, pricingOpts.customRates) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.modelId.localeCompare(b.modelId));

  const byWorkspace = Array.from(workspaceMap.entries())
    .map(([workspace, acc]) => ({
      workspace,
      ...finalizeTotals(acc, currency, pricingOpts.customRates),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.workspace.localeCompare(b.workspace));

  const bySession = Array.from(sessionMap.values())
    .map((r) => ({
      ...r.meta,
      models: Array.from(r.models).sort(),
      ...finalizeTotals(r.acc, currency, pricingOpts.customRates),
    }))
    .sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0));

  const bySource = Array.from(sourceMap.entries())
    .map(([sourceKind, acc]) => ({
      sourceKind,
      ...finalizeTotals(acc, currency, pricingOpts.customRates),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.sourceKind.localeCompare(b.sourceKind));

  const byDay = Array.from(dayMap.entries())
    .map(([date, acc]) => ({ date, ...finalizeTotals(acc, currency, pricingOpts.customRates) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const byWeek = Array.from(weekMap.entries())
    .map(([week, r]) => ({
      week,
      startDate: r.startDate,
      ...finalizeTotals(r.acc, currency, pricingOpts.customRates),
    }))
    .sort((a, b) => a.week.localeCompare(b.week));

  const byMonth = Array.from(monthMap.entries())
    .map(([month, acc]) => ({ month, ...finalizeTotals(acc, currency, pricingOpts.customRates) }))
    .sort((a, b) => a.month.localeCompare(b.month));

  // 5-period quick summary & 52-week heatmap
  const periodSourceEntries = safeOpts.allEntriesForPeriods
    ? flattenAndNormalizeEntries(safeOpts.allEntriesForPeriods)
    : normalized;

  const todayKey = formatDateKey(nowMs, tz);
  const weekCutoff = nowMs - 7 * DAY_MS;
  const monthCutoff = nowMs - 30 * DAY_MS;
  const yearCutoff = nowMs - 365 * DAY_MS;

  const periodAccs = {
    today: createTotalsAccumulator(),
    week: createTotalsAccumulator(),
    month: createTotalsAccumulator(),
    year: createTotalsAccumulator(),
    allTime: createTotalsAccumulator(),
  };

  /** @type {Map<string, number>} */
  const heatmapDailyTokens = new Map();

  for (const entry of periodSourceEntries) {
    const costInfo = computeEntryCost(entry, pricingOpts);
    accumulateEntry(periodAccs.allTime, entry, costInfo);

    if (entry.timestampMs !== null) {
      const dateKey = formatDateKey(entry.timestampMs, tz);
      if (dateKey) {
        const entryTokens =
          entry.kind === 'compaction'
            ? entry.compactionTokens ||
              entry.freshInputTokens +
                entry.cacheReadTokens +
                entry.cacheWriteTokens +
                entry.outputTokens
            : entry.freshInputTokens +
              entry.cacheReadTokens +
              entry.cacheWriteTokens +
              entry.outputTokens +
              entry.compactionTokens;
        heatmapDailyTokens.set(dateKey, (heatmapDailyTokens.get(dateKey) ?? 0) + entryTokens);

        if (dateKey === todayKey) {
          accumulateEntry(periodAccs.today, entry, costInfo);
        }
      }
      if (entry.timestampMs >= weekCutoff && entry.timestampMs <= nowMs) {
        accumulateEntry(periodAccs.week, entry, costInfo);
      }
      if (entry.timestampMs >= monthCutoff && entry.timestampMs <= nowMs) {
        accumulateEntry(periodAccs.month, entry, costInfo);
      }
      if (entry.timestampMs >= yearCutoff && entry.timestampMs <= nowMs) {
        accumulateEntry(periodAccs.year, entry, costInfo);
      }
    }
  }

  const periods = {
    today: finalizeTotals(periodAccs.today, currency, pricingOpts.customRates),
    week: finalizeTotals(periodAccs.week, currency, pricingOpts.customRates),
    month: finalizeTotals(periodAccs.month, currency, pricingOpts.customRates),
    year: finalizeTotals(periodAccs.year, currency, pricingOpts.customRates),
    allTime: finalizeTotals(periodAccs.allTime, currency, pricingOpts.customRates),
  };

  const heatmap52w = buildHeatmap52Weeks(heatmapDailyTokens, nowMs, { tz });
  const speed = analyzeSpeedMetrics(generationEvents);

  return {
    totals: finalizeTotals(totalsAcc, currency, pricingOpts.customRates),
    byModel,
    byWorkspace,
    bySession,
    bySource,
    byDay,
    byWeek,
    byMonth,
    parentVsSubagent: {
      parent: finalizeTotals(parentAcc, currency, pricingOpts.customRates),
      subagent: finalizeTotals(subagentAcc, currency, pricingOpts.customRates),
    },
    speed,
    periods,
    heatmap52w,
  };
}

// ---------------------------------------------------------------------------
// Conversation Parsing (SQLite primary -> Transcript fallback)
// ---------------------------------------------------------------------------

function parseSessionFromSqlite(conv) {
  const decoded = readConversationDb(conv.dbPath);
  const workspace =
    decoded.metadata.workspaces?.[0]?.normalizedPath ||
    decoded.metadata.workspaces?.[0]?.folderUri ||
    'unknown';
  const isSubagent = Boolean(
    decoded.metadata.parentConversationId ||
      decoded.metadata.nestingDepth > 0 ||
      decoded.metadata.subagentSpec ||
      decoded.sourceEnum === 16,
  );

  /** @type {Map<number, any>} */
  const stepByIdx = new Map();
  /** @type {Map<string, any[]>} */
  const stepsByExecId = new Map();
  const clonedStepIndices = new Set();
  const clonedExecIds = new Set();
  const nonClonedExecIds = new Set();

  for (const step of decoded.steps) {
    stepByIdx.set(step.idx, step);
    if (step.executionId) {
      let arr = stepsByExecId.get(step.executionId);
      if (!arr) {
        arr = [];
        stepsByExecId.set(step.executionId, arr);
      }
      arr.push(step);
    }
    if (step.isClonedFromFork) {
      clonedStepIndices.add(step.idx);
      if (step.executionId) clonedExecIds.add(step.executionId);
    } else if (step.executionId) {
      nonClonedExecIds.add(step.executionId);
    }
  }

  const fallbackTs =
    decoded.summary.latestMs ?? decoded.metadata.createdAtMs ?? conv.mtimeMs ?? null;

  /** @type {Array<Record<string, any>>} */
  const events = [];
  let lastKnownModelId = 'unknown';
  let lastKnownDisplayName = 'Unknown Model';

  for (const gen of decoded.generations) {
    // Exclude generations cloned from a fork parent
    if (
      Array.isArray(gen.stepIndices) &&
      gen.stepIndices.length > 0 &&
      gen.stepIndices.every((idx) => clonedStepIndices.has(idx))
    ) {
      continue;
    }
    if (
      gen.executionId &&
      clonedExecIds.has(gen.executionId) &&
      !nonClonedExecIds.has(gen.executionId)
    ) {
      continue;
    }
    if (
      gen.extraMeta?.fork_boundary_step_index != null &&
      Array.isArray(gen.stepIndices) &&
      gen.stepIndices.length > 0
    ) {
      const boundary = Number(gen.extraMeta.fork_boundary_step_index);
      if (Number.isFinite(boundary) && Math.max(...gen.stepIndices) < boundary) {
        continue;
      }
    }

    const modelInfo = resolveModelInfo(
      gen.responseModel ?? gen.modelEnum ?? gen.modelDisplayName ?? null,
      {
        modelEnum: gen.modelEnum,
        responseModel: gen.responseModel ?? gen.responseModelFull ?? undefined,
        displayName: gen.modelDisplayName ?? undefined,
      },
    );
    if (modelInfo.id !== 'unknown') {
      lastKnownModelId = modelInfo.id;
      lastKnownDisplayName = gen.modelDisplayName || modelInfo.displayName;
    }

    let ts = null;
    if (Array.isArray(gen.stepIndices)) {
      for (const sIdx of gen.stepIndices) {
        const s = stepByIdx.get(sIdx);
        if (!s || s.isClonedFromFork) continue;
        const candidate =
          s.completedAtMs ?? s.finishedGeneratingAtMs ?? s.createdAtMs ?? s.startedAtMs;
        if (typeof candidate === 'number' && Number.isFinite(candidate)) {
          ts = candidate;
          break;
        }
      }
    }
    if (ts === null && gen.executionId) {
      const execSteps = stepsByExecId.get(gen.executionId) ?? [];
      for (const s of execSteps) {
        if (s.isClonedFromFork) continue;
        const candidate =
          s.completedAtMs ?? s.finishedGeneratingAtMs ?? s.createdAtMs ?? s.startedAtMs;
        if (typeof candidate === 'number' && Number.isFinite(candidate)) {
          ts = candidate;
          break;
        }
      }
    }
    if (ts === null) ts = fallbackTs;

    const usage = gen.usage;
    events.push({
      kind: 'generation',
      idx: gen.idx,
      timestampMs: ts,
      modelId: modelInfo.id,
      modelEnum: gen.modelEnum,
      responseModel: gen.responseModel,
      displayName: gen.modelDisplayName || modelInfo.displayName,
      freshInputTokens: usage?.inputTokens ?? 0,
      cacheReadTokens: usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: usage?.outputTokens ?? 0,
      thinkingTokens: usage?.thinkingTokens ?? 0,
      responseTokens: usage?.responseTokens ?? 0,
      compactionTokens: 0,
      ttftMs: gen.ttftMs,
      streamingMs: gen.streamingMs,
      retryCount: gen.retryCount ?? 0,
      error: gen.error,
      hasError: Boolean(gen.error),
    });
  }

  // Separate CHECKPOINT compaction tokens (strictly ignoring cloned fork steps)
  for (const step of decoded.steps) {
    if (step.isClonedFromFork) continue;
    const isCheckpointStep = step.stepType === 23 || Boolean(step.checkpoint?.isCompaction);
    if (!isCheckpointStep) continue;

    const cpUsage = step.checkpoint?.usage ?? step.modelUsage;
    if (!cpUsage) continue;

    const cpTotal =
      (cpUsage.inputTokens ?? 0) + (cpUsage.cacheReadTokens ?? 0) + (cpUsage.outputTokens ?? 0);
    if (cpTotal <= 0) continue;

    const cpModelInfo = resolveModelInfo(
      cpUsage.modelEnum ?? step.generatorModelEnum ?? lastKnownModelId,
      {
        modelEnum: cpUsage.modelEnum ?? step.generatorModelEnum ?? undefined,
      },
    );

    const cpTs =
      step.completedAtMs ?? step.finishedGeneratingAtMs ?? step.createdAtMs ?? fallbackTs;

    events.push({
      kind: 'compaction',
      idx: step.idx,
      timestampMs: cpTs,
      modelId: cpModelInfo.id !== 'unknown' ? cpModelInfo.id : lastKnownModelId,
      modelEnum: cpUsage.modelEnum ?? step.generatorModelEnum ?? null,
      responseModel: null,
      displayName:
        cpModelInfo.id !== 'unknown' ? cpModelInfo.displayName : lastKnownDisplayName,
      freshInputTokens: cpUsage.inputTokens ?? 0,
      cacheReadTokens: cpUsage.cacheReadTokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: cpUsage.outputTokens ?? 0,
      thinkingTokens: cpUsage.thinkingTokens ?? 0,
      responseTokens: cpUsage.responseTokens ?? 0,
      compactionTokens: cpTotal,
      ttftMs: null,
      streamingMs: null,
      retryCount: 0,
      error: null,
      hasError: false,
    });
  }

  let createdAtMs = decoded.metadata.createdAtMs ?? null;
  let lastActivityMs = null;
  for (const ev of events) {
    if (typeof ev.timestampMs === 'number' && Number.isFinite(ev.timestampMs)) {
      if (createdAtMs === null || ev.timestampMs < createdAtMs) createdAtMs = ev.timestampMs;
      if (lastActivityMs === null || ev.timestampMs > lastActivityMs) lastActivityMs = ev.timestampMs;
    }
  }
  if (lastActivityMs === null) lastActivityMs = fallbackTs;
  if (createdAtMs === null) createdAtMs = lastActivityMs;

  return {
    conversationId: decoded.conversationId || conv.conversationId,
    sourceKind: conv.sourceKind,
    dataRoot: conv.dataRoot,
    filePath: conv.dbPath,
    readerKind: 'sqlite',
    mtimeMs: conv.mtimeMs,
    sizeBytes: conv.sizeBytes,
    workspace,
    isSubagent,
    parentConversationId: decoded.metadata.parentConversationId ?? null,
    rootConversationId: decoded.metadata.rootConversationId ?? null,
    nestingDepth: decoded.metadata.nestingDepth ?? 0,
    createdAtMs,
    lastActivityMs,
    events,
  };
}

function inferWorkspaceFromTranscript(transcript) {
  const firstPath =
    transcript.fileReads?.[0]?.filePath ?? transcript.fileEdits?.[0]?.filePath ?? null;
  if (!firstPath || typeof firstPath !== 'string') return 'unknown';
  const dir = path.posix.dirname(firstPath);
  return dir && dir !== '.' ? dir : 'unknown';
}

async function parseSessionFromTranscript(conv) {
  const targetPath = conv.transcriptPath || conv.transcriptFullPath;
  const parsed = await readTranscript(targetPath);
  const workspace = inferWorkspaceFromTranscript(parsed);
  const events = [];
  let lastModelId = 'unknown';
  let lastDisplayName = 'Unknown Model';

  for (const turn of parsed.turns) {
    const hasTokens =
      turn.inputTokens > 0 || turn.cacheReadTokens > 0 || turn.outputTokens > 0;
    if (!hasTokens && !turn.isMeasured) continue;

    const modelInfo = resolveModelInfo(turn.model ?? null);
    if (modelInfo.id !== 'unknown') {
      lastModelId = modelInfo.id;
      lastDisplayName = modelInfo.displayName;
    }

    events.push({
      kind: 'generation',
      idx: turn.stepIndex,
      timestampMs: turn.timestampMs ?? conv.mtimeMs ?? null,
      modelId: modelInfo.id,
      modelEnum: null,
      responseModel: turn.model ?? null,
      displayName: modelInfo.displayName,
      freshInputTokens: turn.inputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: turn.outputTokens,
      thinkingTokens: 0,
      responseTokens: turn.outputTokens,
      compactionTokens: 0,
      ttftMs: null,
      streamingMs: null,
      retryCount: 0,
      error: null,
      hasError: false,
    });
  }

  for (const cp of parsed.checkpoints) {
    const cpTotal = cp.inputTokens + cp.cacheReadTokens + cp.outputTokens;
    if (cpTotal <= 0) continue;
    events.push({
      kind: 'compaction',
      idx: cp.stepIndex,
      timestampMs: cp.timestampMs ?? conv.mtimeMs ?? null,
      modelId: lastModelId,
      modelEnum: null,
      responseModel: null,
      displayName: lastDisplayName,
      freshInputTokens: cp.inputTokens,
      cacheReadTokens: cp.cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: cp.outputTokens,
      thinkingTokens: 0,
      responseTokens: cp.outputTokens,
      compactionTokens: cpTotal,
      ttftMs: null,
      streamingMs: null,
      retryCount: 0,
      error: null,
      hasError: false,
    });
  }

  let createdAtMs = null;
  let lastActivityMs = null;
  for (const ev of events) {
    if (typeof ev.timestampMs === 'number' && Number.isFinite(ev.timestampMs)) {
      if (createdAtMs === null || ev.timestampMs < createdAtMs) createdAtMs = ev.timestampMs;
      if (lastActivityMs === null || ev.timestampMs > lastActivityMs) lastActivityMs = ev.timestampMs;
    }
  }
  if (lastActivityMs === null) lastActivityMs = conv.mtimeMs ?? null;
  if (createdAtMs === null) createdAtMs = lastActivityMs;

  return {
    conversationId: conv.conversationId,
    sourceKind: conv.sourceKind,
    dataRoot: conv.dataRoot,
    filePath: targetPath,
    readerKind: 'transcript',
    mtimeMs: conv.mtimeMs,
    sizeBytes: conv.sizeBytes,
    workspace,
    isSubagent: false,
    parentConversationId: null,
    rootConversationId: null,
    nestingDepth: 0,
    createdAtMs,
    lastActivityMs,
    events,
  };
}

async function parseDiscoveredConversation(conv) {
  if (conv.dbPath) {
    try {
      return parseSessionFromSqlite(conv);
    } catch {
      // Fall back to transcript if SQLite DB cannot be read
      if (conv.transcriptPath || conv.transcriptFullPath) {
        try {
          return await parseSessionFromTranscript(conv);
        } catch {
          return null;
        }
      }
      return null;
    }
  }
  if (conv.transcriptPath || conv.transcriptFullPath) {
    try {
      return await parseSessionFromTranscript(conv);
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Disk Cache & 90-Day Archive Persistence Helpers
// ---------------------------------------------------------------------------

function readJsonFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmpFile, filePath);
  } catch {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup failures on read-only paths
    }
  }
}

function loadDiskCache(cacheDir) {
  const filePath = path.join(cacheDir, CACHE_FILENAME);
  const parsed = readJsonFileSafe(filePath);
  if (
    parsed &&
    typeof parsed === 'object' &&
    parsed.version === LEDGER_CACHE_VERSION &&
    parsed.files &&
    typeof parsed.files === 'object'
  ) {
    return parsed.files;
  }
  return {};
}

function loadArchive90d(cacheDir) {
  const filePath = path.join(cacheDir, ARCHIVE_FILENAME);
  const parsed = readJsonFileSafe(filePath);
  if (
    parsed &&
    typeof parsed === 'object' &&
    parsed.version === LEDGER_CACHE_VERSION &&
    parsed.sessions &&
    typeof parsed.sessions === 'object'
  ) {
    return parsed.sessions;
  }
  return {};
}

/**
 * Discovers Antigravity conversations across Desktop, CLI, IDE, and custom roots,
 * parses changed conversations incrementally (cached by `filePath`, `mtimeMs`, `sizeBytes`),
 * maintains a 90-day archive rollup (`archive-90d.json`), and returns the full aggregated usage ledger.
 *
 * @param {{
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   includeDefaults?: boolean,
 *   includeEnv?: boolean,
 *   sourceKind?: string | string[],
 *   source?: string | string[],
 *   limit?: number,
 *   range?: 'session' | 'today' | '24h' | '7d' | '30d' | 'daily' | 'weekly' | 'monthly' | 'all',
 *   since?: string | number | Date | null,
 *   until?: string | number | Date | null,
 *   model?: string | string[] | null,
 *   workspace?: string | string[] | null,
 *   conversationId?: string | string[] | null,
 *   currency?: string,
 *   customOverrides?: Record<string, any> | null,
 *   customPricing?: Record<string, any> | null,
 *   customRates?: Record<string, number> | null,
 *   cacheDir?: string,
 *   bypassCache?: boolean,
 *   archiveAgeDays?: number,
 *   nowMs?: number,
 *   tz?: string,
 * }} [options]
 */
export async function buildUsageLedger(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const nowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();
  const tz = typeof safeOpts.tz === 'string' && safeOpts.tz.trim() ? safeOpts.tz.trim() : 'local';
  const bypassCache = safeOpts.bypassCache === true;
  const archiveAgeDays =
    typeof safeOpts.archiveAgeDays === 'number' &&
    Number.isFinite(safeOpts.archiveAgeDays) &&
    safeOpts.archiveAgeDays >= 0
      ? safeOpts.archiveAgeDays
      : DEFAULT_ARCHIVE_AGE_DAYS;
  const archiveCutoffMs = nowMs - archiveAgeDays * DAY_MS;

  const useDiskCache = typeof safeOpts.cacheDir === 'string' && safeOpts.cacheDir.trim().length > 0;
  const cacheDir = useDiskCache ? safeOpts.cacheDir.trim() : null;

  const diskCacheFiles = useDiskCache && !bypassCache ? loadDiskCache(cacheDir) : {};
  const archiveSessions = useDiskCache ? loadArchive90d(cacheDir) : {};

  const discovered = discoverConversations({
    dataDirs: safeOpts.dataDirs,
    homeDir: safeOpts.homeDir,
    env: safeOpts.env,
    includeDefaults: safeOpts.includeDefaults,
    includeEnv: safeOpts.includeEnv,
    sourceKind: safeOpts.sourceKind ?? safeOpts.source,
    limit: safeOpts.limit,
  });

  let hits = 0;
  let misses = 0;
  let archivedLoaded = 0;
  let archiveDirty = false;
  let cacheDirty = false;

  /** @type {Record<string, any>} */
  const nextDiskCacheFiles = {};
  const liveConversationIds = new Set();
  const allSessions = [];

  for (const conv of discovered) {
    const primaryFilePath = conv.dbPath || conv.transcriptPath || conv.transcriptFullPath;
    if (!primaryFilePath) continue;

    let cachedEntry = null;
    if (!bypassCache) {
      if (useDiskCache) {
        const candidate = diskCacheFiles[primaryFilePath];
        if (
          candidate &&
          candidate.mtimeMs === conv.mtimeMs &&
          candidate.sizeBytes === conv.sizeBytes &&
          candidate.session
        ) {
          cachedEntry = candidate.session;
        }
      } else {
        const candidate = inMemoryFileCache.get(primaryFilePath);
        if (
          candidate &&
          candidate.version === LEDGER_CACHE_VERSION &&
          candidate.mtimeMs === conv.mtimeMs &&
          candidate.sizeBytes === conv.sizeBytes &&
          candidate.session
        ) {
          cachedEntry = candidate.session;
        }
      }
    }

    let sessionRecord;
    if (cachedEntry) {
      hits++;
      sessionRecord = cachedEntry;
    } else {
      misses++;
      sessionRecord = await parseDiscoveredConversation(conv);
      if (!sessionRecord) continue;
      cacheDirty = true;

      if (!useDiskCache) {
        inMemoryFileCache.set(primaryFilePath, {
          version: LEDGER_CACHE_VERSION,
          mtimeMs: conv.mtimeMs,
          sizeBytes: conv.sizeBytes,
          session: sessionRecord,
        });
      }
    }

    if (useDiskCache) {
      nextDiskCacheFiles[primaryFilePath] = {
        mtimeMs: conv.mtimeMs,
        sizeBytes: conv.sizeBytes,
        session: sessionRecord,
      };
    }

    liveConversationIds.add(sessionRecord.conversationId);
    allSessions.push(sessionRecord);

    // Archive sessions older than archiveAgeDays (default 90 days) into archive-90d.json
    if (
      useDiskCache &&
      typeof sessionRecord.lastActivityMs === 'number' &&
      sessionRecord.lastActivityMs < archiveCutoffMs
    ) {
      const existingArchived = archiveSessions[sessionRecord.conversationId];
      if (
        !existingArchived ||
        existingArchived.mtimeMs !== sessionRecord.mtimeMs ||
        existingArchived.sizeBytes !== sessionRecord.sizeBytes
      ) {
        archiveSessions[sessionRecord.conversationId] = {
          conversationId: sessionRecord.conversationId,
          sourceKind: sessionRecord.sourceKind,
          workspace: sessionRecord.workspace,
          isSubagent: sessionRecord.isSubagent,
          parentConversationId: sessionRecord.parentConversationId,
          rootConversationId: sessionRecord.rootConversationId,
          nestingDepth: sessionRecord.nestingDepth,
          createdAtMs: sessionRecord.createdAtMs,
          lastActivityMs: sessionRecord.lastActivityMs,
          mtimeMs: sessionRecord.mtimeMs,
          sizeBytes: sessionRecord.sizeBytes,
          archivedAtMs: nowMs,
          events: sessionRecord.events,
        };
        archiveDirty = true;
      }
    }
  }

  // Merge archived sessions whose live `.db` / transcript files have been cleaned up
  if (useDiskCache) {
    for (const [convId, archivedSession] of Object.entries(archiveSessions)) {
      if (liveConversationIds.has(convId)) continue;
      if (!archivedSession || !Array.isArray(archivedSession.events)) continue;
      allSessions.push(archivedSession);
      archivedLoaded++;
    }

    // Persist incremental cache and 90-day archive rollup
    const isPartialDiscovery = Boolean(
      safeOpts.sourceKind != null || safeOpts.source != null || safeOpts.limit != null,
    );
    const persistedCacheFiles = isPartialDiscovery
      ? { ...diskCacheFiles, ...nextDiskCacheFiles }
      : nextDiskCacheFiles;
    const prevKeyCount = Object.keys(diskCacheFiles).length;
    const nextKeyCount = Object.keys(persistedCacheFiles).length;
    if (cacheDirty || prevKeyCount !== nextKeyCount) {
      writeJsonFileAtomic(path.join(cacheDir, CACHE_FILENAME), {
        version: LEDGER_CACHE_VERSION,
        updatedAtMs: nowMs,
        files: persistedCacheFiles,
      });
    }
    if (archiveDirty) {
      writeJsonFileAtomic(path.join(cacheDir, ARCHIVE_FILENAME), {
        version: LEDGER_CACHE_VERSION,
        updatedAtMs: nowMs,
        sessions: archiveSessions,
      });
    }
  }

  // Dimension-only filtered entries (used for 5-period summary & 52-week heatmap)
  const dimensionSpec = {
    model: safeOpts.model ?? null,
    workspace: safeOpts.workspace ?? null,
    source: safeOpts.source ?? safeOpts.sourceKind ?? null,
    conversationId: safeOpts.conversationId ?? null,
    range: 'all',
    tz,
  };
  const dimensionEntries = filterEntriesByRange(allSessions, dimensionSpec, nowMs);

  // Full range + dimension filtered entries
  const activeRangeSpec = {
    range: safeOpts.range ?? 'all',
    since: safeOpts.since ?? null,
    until: safeOpts.until ?? null,
    model: safeOpts.model ?? null,
    workspace: safeOpts.workspace ?? null,
    source: safeOpts.source ?? safeOpts.sourceKind ?? null,
    conversationId: safeOpts.conversationId ?? null,
    tz,
  };
  const filteredEntries = filterEntriesByRange(dimensionEntries, activeRangeSpec, nowMs);

  const aggregated = aggregateUsageEntries(filteredEntries, {
    currency: safeOpts.currency ?? 'USD',
    customOverrides: safeOpts.customOverrides ?? safeOpts.customPricing ?? null,
    customRates: safeOpts.customRates ?? null,
    nowMs,
    tz,
    allEntriesForPeriods: dimensionEntries,
  });

  return {
    generatedAtMs: nowMs,
    range: activeRangeSpec.range,
    totals: aggregated.totals,
    byModel: aggregated.byModel,
    byWorkspace: aggregated.byWorkspace,
    bySession: aggregated.bySession,
    bySource: aggregated.bySource,
    byDay: aggregated.byDay,
    byWeek: aggregated.byWeek,
    byMonth: aggregated.byMonth,
    parentVsSubagent: aggregated.parentVsSubagent,
    speed: aggregated.speed,
    periods: aggregated.periods,
    heatmap52w: aggregated.heatmap52w,
    cacheStats: {
      hits,
      misses,
      archivedLoaded,
    },
  };
}
