/**
 * Anti-distortion streaming speed (tokens/sec) and latency (TTFT) telemetry analyzer.
 * Filters buffered tail flushes and applies Tukey 1.5x IQR fencing against speed spikes.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { resolveModelInfo } from './models.mjs';

const DEFAULT_MAX_PLAUSIBLE_TPS = 600;
const DEFAULT_MIN_BURST_MS = 120;
const DEFAULT_MIN_BURST_TOKENS = 15;
const DEFAULT_MIN_OUTPUT_TOKENS = 4;

/**
 * Computes linear-interpolated percentile (R-7 / NumPy default) on a pre-sorted numeric array.
 * @param {number[]} sorted
 * @param {number} p
 * @returns {number}
 */
function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

function extractStreamingMs(gen) {
  if (!gen || typeof gen !== 'object') return null;
  const raw = gen.streamingMs ?? gen.streamingDurationMs ?? gen.streaming_duration_ms;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function extractTtftMs(gen) {
  if (!gen || typeof gen !== 'object') return null;
  const raw = gen.ttftMs ?? gen.timeToFirstTokenMs ?? gen.ttft_ms;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function extractOutputTokens(gen) {
  if (!gen || typeof gen !== 'object') return 0;
  const usage = gen.usage && typeof gen.usage === 'object' ? gen.usage : null;
  const rawOutput = usage?.outputTokens ?? gen.outputTokens ?? gen.output_tokens;
  if (typeof rawOutput === 'number' && Number.isFinite(rawOutput) && rawOutput > 0) {
    return rawOutput;
  }
  const thinking = usage?.thinkingTokens ?? gen.thinkingTokens ?? 0;
  const response = usage?.responseTokens ?? gen.responseTokens ?? 0;
  const sum =
    (typeof thinking === 'number' && Number.isFinite(thinking) && thinking > 0 ? thinking : 0) +
    (typeof response === 'number' && Number.isFinite(response) && response > 0 ? response : 0);
  return sum;
}

function extractRetryCount(gen) {
  if (!gen || typeof gen !== 'object') return 0;
  const explicit =
    typeof gen.retryCount === 'number' && Number.isFinite(gen.retryCount) && gen.retryCount > 0
      ? Math.trunc(gen.retryCount)
      : 0;
  const listLen = Array.isArray(gen.retries) ? gen.retries.length : 0;
  return Math.max(explicit, listLen);
}

function hasGenerationError(gen) {
  if (!gen || typeof gen !== 'object') return false;
  if (gen.hasError === true) return true;
  if (typeof gen.error === 'string' && gen.error.trim().length > 0) return true;
  if (typeof gen.status === 'string' && gen.status.toUpperCase() === 'ERROR') return true;
  return false;
}

/**
 * Detects whether a generation's streaming speed sample represents a buffered tail flush
 * or implausible burst rather than true token-by-token streaming output.
 *
 * Returns `true` when:
 * - `streamingMs <= 0` (or missing / non-finite), OR
 * - `outputTokens < minOutputTokens` (default `4`), OR
 * - `streamingMs < minBurstMs && outputTokens >= minBurstTokens` (defaults `120ms`, `15` tokens), OR
 * - raw `outputTokens / (streamingMs / 1000) > maxPlausibleTps` (default `600` tok/s).
 *
 * @param {Record<string, any>} gen
 * @param {{
 *   maxPlausibleTps?: number,
 *   minBurstMs?: number,
 *   minBurstTokens?: number,
 *   minOutputTokens?: number,
 * }} [options]
 * @returns {boolean}
 */
export function isBufferedTailFlush(gen, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const maxPlausibleTps = safeOpts.maxPlausibleTps ?? DEFAULT_MAX_PLAUSIBLE_TPS;
  const minBurstMs = safeOpts.minBurstMs ?? DEFAULT_MIN_BURST_MS;
  const minBurstTokens = safeOpts.minBurstTokens ?? DEFAULT_MIN_BURST_TOKENS;
  const minOutputTokens = safeOpts.minOutputTokens ?? DEFAULT_MIN_OUTPUT_TOKENS;

  const streamingMs = extractStreamingMs(gen);
  const outputTokens = extractOutputTokens(gen);

  if (streamingMs === null || streamingMs <= 0) {
    return true;
  }
  if (outputTokens < minOutputTokens) {
    return true;
  }
  if (streamingMs < minBurstMs && outputTokens >= minBurstTokens) {
    return true;
  }

  const rawTps = outputTokens / (streamingMs / 1000);
  if (!Number.isFinite(rawTps) || rawTps > maxPlausibleTps) {
    return true;
  }

  return false;
}

/**
 * Computes Tukey 1.5x IQR distribution statistics and inlier/outlier counts.
 * Gracefully handles 0, 1, 2, 3, and N elements; filters extreme outliers via `[Q1 - 1.5*IQR, Q3 + 1.5*IQR]`
 * when `n >= 4` so `mean`, `min`, `median`, `p90`, and `peak` resist spike distortion.
 *
 * @param {number[]} values
 */
export function computeIqrStats(values) {
  const clean = Array.isArray(values)
    ? values.filter((v) => typeof v === 'number' && Number.isFinite(v))
    : [];

  if (clean.length === 0) {
    return {
      count: 0,
      inlierCount: 0,
      outlierCount: 0,
      min: null,
      q1: null,
      median: null,
      q3: null,
      p90: null,
      iqr: null,
      lowerFence: null,
      upperFence: null,
      mean: null,
      peak: null,
    };
  }

  const sorted = [...clean].sort((a, b) => a - b);
  const count = sorted.length;

  const q1 = percentileSorted(sorted, 0.25);
  const q3 = percentileSorted(sorted, 0.75);
  const iqr = q3 - q1;
  const lowerFence = q1 - 1.5 * iqr;
  const upperFence = q3 + 1.5 * iqr;

  let inliers;
  if (count < 4) {
    inliers = sorted;
  } else {
    inliers = sorted.filter((v) => v >= lowerFence && v <= upperFence);
    if (inliers.length === 0) {
      inliers = sorted;
    }
  }

  const inlierCount = inliers.length;
  const outlierCount = count - inlierCount;
  const sum = inliers.reduce((acc, v) => acc + v, 0);

  return {
    count,
    inlierCount,
    outlierCount,
    min: inliers[0],
    q1,
    median: percentileSorted(inliers, 0.5),
    q3,
    p90: percentileSorted(inliers, 0.9),
    iqr,
    lowerFence,
    upperFence,
    mean: sum / inlierCount,
    peak: inliers[inlierCount - 1],
  };
}

/**
 * Analyzes streaming throughput, TTFT latency percentiles, errors, retries, and model route variants
 * across an array of generation records (from `sqlite-reader.mjs` or normalized ledger entries).
 *
 * @param {Array<Record<string, any>>} generations
 * @param {{
 *   maxPlausibleTps?: number,
 *   minBurstMs?: number,
 *   minBurstTokens?: number,
 *   minOutputTokens?: number,
 * }} [options]
 */
export function analyzeSpeedMetrics(generations, options = {}) {
  const list = Array.isArray(generations) ? generations : [];
  const sampleCount = list.length;

  let bufferedFlushCount = 0;
  let errorCount = 0;
  let totalRetries = 0;

  /** @type {number[]} */
  const candidateTps = [];
  /** @type {number[]} */
  const ttftValues = [];
  /** @type {Map<string, { model: string, responseModel: string | null, displayName: string, count: number }>} */
  const routeMap = new Map();

  const perGeneration = [];

  for (let i = 0; i < list.length; i++) {
    const gen = list[i];
    if (!gen || typeof gen !== 'object') continue;

    const modelInfo = resolveModelInfo(
      gen.modelId ?? gen.model ?? gen.responseModel ?? gen.modelEnum ?? null,
      {
        modelEnum: gen.modelEnum,
        responseModel: gen.responseModel ?? gen.responseModelFull ?? undefined,
        displayName: gen.modelDisplayName ?? gen.displayName ?? undefined,
      },
    );

    const responseModel =
      typeof gen.responseModel === 'string' && gen.responseModel.trim()
        ? gen.responseModel.trim()
        : null;
    const displayName =
      typeof gen.modelDisplayName === 'string' && gen.modelDisplayName.trim()
        ? gen.modelDisplayName.trim()
        : modelInfo.displayName;

    const routeKey = `${modelInfo.id}\u0000${responseModel ?? ''}\u0000${displayName}`;
    const existingRoute = routeMap.get(routeKey);
    if (existingRoute) {
      existingRoute.count++;
    } else {
      routeMap.set(routeKey, {
        model: modelInfo.id,
        responseModel,
        displayName,
        count: 1,
      });
    }

    const outputTokens = extractOutputTokens(gen);
    const streamingMs = extractStreamingMs(gen);
    const ttftMs = extractTtftMs(gen);
    const retryCount = extractRetryCount(gen);
    const hasError = hasGenerationError(gen);

    if (hasError) errorCount++;
    totalRetries += retryCount;

    if (ttftMs !== null && ttftMs > 0) {
      ttftValues.push(ttftMs);
    }

    const rawTps =
      streamingMs !== null && streamingMs > 0 && outputTokens > 0
        ? outputTokens / (streamingMs / 1000)
        : null;

    const hasStreamOrOutput = outputTokens > 0 || streamingMs !== null;
    const buffered = hasStreamOrOutput ? isBufferedTailFlush(gen, options) : false;

    if (buffered) {
      bufferedFlushCount++;
    } else if (rawTps !== null && Number.isFinite(rawTps)) {
      candidateTps.push(rawTps);
    }

    perGeneration.push({
      idx: gen.idx ?? i,
      model: modelInfo.id,
      responseModel,
      displayName,
      outputTokens,
      streamingMs,
      ttftMs,
      rawTps,
      tps: !buffered && rawTps !== null ? rawTps : null,
      isBufferedFlush: buffered,
      isOutlier: false,
      hasError,
      retryCount,
    });
  }

  const tpsStats = computeIqrStats(candidateTps);

  // Annotate IQR outliers on perGeneration records
  if (tpsStats.outlierCount > 0 && tpsStats.lowerFence !== null && tpsStats.upperFence !== null) {
    for (const entry of perGeneration) {
      if (entry.tps !== null && (entry.tps < tpsStats.lowerFence || entry.tps > tpsStats.upperFence)) {
        entry.isOutlier = true;
        entry.tps = null;
      }
    }
  }

  let ttftAvgMs = null;
  let ttftP50Ms = null;
  let ttftP90Ms = null;
  if (ttftValues.length > 0) {
    const sortedTtft = [...ttftValues].sort((a, b) => a - b);
    const ttftSum = sortedTtft.reduce((acc, v) => acc + v, 0);
    ttftAvgMs = ttftSum / sortedTtft.length;
    ttftP50Ms = percentileSorted(sortedTtft, 0.5);
    ttftP90Ms = percentileSorted(sortedTtft, 0.9);
  }

  const routeVariants = Array.from(routeMap.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.model.localeCompare(b.model);
  });

  const errorRatePct = sampleCount > 0 ? (errorCount / sampleCount) * 100 : 0;

  return {
    sampleCount,
    validTpsSamples: tpsStats.inlierCount,
    bufferedFlushCount,
    avgTps: tpsStats.mean,
    medianTps: tpsStats.median,
    peakTps: tpsStats.peak,
    ttftSampleCount: ttftValues.length,
    ttftAvgMs,
    ttftP50Ms,
    ttftP90Ms,
    errorCount,
    errorRatePct,
    totalRetries,
    routeVariants,
    perGeneration,
  };
}
