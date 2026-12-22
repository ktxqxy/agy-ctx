/**
 * Prompt-cache forensics, adaptive time-decayed TTL MLE engine,
 * 8-bucket survival curve, and cache warmth countdown for `agy-ctx`.
 *
 * Pure analytics module with zero runtime dependencies (Node.js >= 22.13 ESM).
 */

import { normalizeModelId, resolveModelInfo } from './models.mjs';

const MS_PER_DAY = 86_400_000;
const MIN_GRID_TTL_MS = 30_000;
const MAX_GRID_TTL_MS = 3_600_000;

const DEFAULT_HALF_LIFE_DAYS = 14;
const DEFAULT_LOGISTIC_SLOPE = 0.15;
const DEFAULT_NOISE_EPSILON = 0.005;
const DEFAULT_PRIOR_SIGMA = 0.75;
const DEFAULT_PRIOR_STRENGTH = 1.0;
const DEFAULT_MIN_EFFECTIVE_SAMPLES = 5;

const DEFAULT_DROP_RATIO_THRESHOLD = 0.8;
const DEFAULT_MIN_DROP_TOKENS = 1_000;
const DEFAULT_LOW_HIT_PCT_THRESHOLD = 50;
const DEFAULT_MIN_WARM_PROMPT_TOKENS = 2_000;
const DEFAULT_WARM_RATIO_THRESHOLD = 0.7;

const DB_STEP_TYPE_PLANNER_RESPONSE = 15;
const DB_STEP_TYPE_ERROR_MESSAGE = 17;
const DB_STEP_TYPE_CHECKPOINT = 23;
const DB_STEP_TYPE_SYSTEM_MESSAGE = 101;

const FILE_READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read_resource',
]);

const PLAN_MODE_TOOL_NAMES = new Set(['enter_plan_mode', 'exit_plan_mode']);

const CORE_BUILTIN_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read_resource',
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'find',
  'run_command',
  'command_status',
  'send_command_input',
  'search_web',
  'read_url_content',
  'browser_subagent',
  'enter_plan_mode',
  'exit_plan_mode',
  'invoke_subagent',
  'spawn_subagent',
  'swarm',
  'send_message',
  'schedule',
  'manage_task',
  'manage_subagents',
  'generate_image',
  'notify_user',
  'task_boundary',
]);

/**
 * Canonical prompt-cache miss / break root causes.
 */
export const CACHE_MISS_CAUSES = Object.freeze({
  REWIND: 'rewind',
  SKILL: 'skill',
  TOOLS: 'tools',
  PLAN_MODE: 'plan_mode',
  SYSTEM_MESSAGE: 'system_message',
  ERROR: 'error',
  TTL_EXPIRED: 'ttl_expired',
  LIKELY_TTL_EXPIRED: 'likely_ttl_expired',
  CACHE_EVICTED: 'cache_evicted',
  COMPACTION: 'compaction',
  MODEL_SWITCH: 'model_switch',
});

const ALL_CAUSE_VALUES = Object.freeze(Object.values(CACHE_MISS_CAUSES));

/**
 * Structural / causal invalidations excluded from clean TTL survival learning.
 */
const NON_TTL_CAUSES = new Set([
  CACHE_MISS_CAUSES.REWIND,
  CACHE_MISS_CAUSES.SKILL,
  CACHE_MISS_CAUSES.TOOLS,
  CACHE_MISS_CAUSES.PLAN_MODE,
  CACHE_MISS_CAUSES.SYSTEM_MESSAGE,
  CACHE_MISS_CAUSES.ERROR,
  CACHE_MISS_CAUSES.COMPACTION,
  CACHE_MISS_CAUSES.MODEL_SWITCH,
]);

/**
 * Expected structural resets and provider-side evictions not counted as locally avoidable breaks.
 */
const NON_AVOIDABLE_CAUSES = new Set([
  CACHE_MISS_CAUSES.COMPACTION,
  CACHE_MISS_CAUSES.MODEL_SWITCH,
  CACHE_MISS_CAUSES.CACHE_EVICTED,
]);

/**
 * Exact 8 inter-turn gap buckets `[minMs, maxMs)` for cache survival curves.
 */
export const SURVIVAL_BUCKETS = Object.freeze([
  Object.freeze({ label: '0-1m', minMs: 0, maxMs: 60_000 }),
  Object.freeze({ label: '1-2m', minMs: 60_000, maxMs: 120_000 }),
  Object.freeze({ label: '2-3m', minMs: 120_000, maxMs: 180_000 }),
  Object.freeze({ label: '3-5m', minMs: 180_000, maxMs: 300_000 }),
  Object.freeze({ label: '5-7m', minMs: 300_000, maxMs: 420_000 }),
  Object.freeze({ label: '7-10m', minMs: 420_000, maxMs: 600_000 }),
  Object.freeze({ label: '10-15m', minMs: 600_000, maxMs: 900_000 }),
  Object.freeze({ label: '>15m', minMs: 900_000, maxMs: Infinity }),
]);

/**
 * Default prompt-cache TTL priors (in milliseconds) per provider / family.
 */
export const DEFAULT_TTL_PRIORS_MS = Object.freeze({
  gemini: 300_000,
  google: 300_000,
  claude: 300_000,
  anthropic: 300_000,
  openai: 300_000,
  gpt: 300_000,
  default: 300_000,
});

/**
 * Precomputed coarse candidate grid from 30s to 60m for fast MLE search.
 */
const COARSE_TTL_GRID_MS = (() => {
  const grid = [];
  for (let t = MIN_GRID_TTL_MS; t <= 600_000; t += 5_000) {
    grid.push(t);
  }
  for (let t = 615_000; t <= 1_800_000; t += 15_000) {
    grid.push(t);
  }
  for (let t = 1_830_000; t <= MAX_GRID_TTL_MS; t += 30_000) {
    grid.push(t);
  }
  return Object.freeze(grid);
})();

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function roundTo(value, decimals = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isPositiveFinite(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isNonNegativeFinite(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function toNonNegNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function formatDurationShort(ms) {
  if (!isNonNegativeFinite(ms)) return 'unknown';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs === 0 ? `${mins}m` : `${mins}m${secs}s`;
}

function resolveBroadFamilyKey(modelIdOrFamily, provider) {
  const lower = typeof modelIdOrFamily === 'string' ? modelIdOrFamily.toLowerCase() : '';
  const prov = typeof provider === 'string' ? provider.toLowerCase() : '';
  if (lower.includes('gemini') || prov === 'google') return 'gemini';
  if (lower.includes('claude') || prov === 'anthropic') return 'claude';
  if (lower.includes('gpt') || /^o[134](?:-|$)/.test(lower) || prov === 'openai') return 'openai';
  return 'default';
}

function resolvePriorTtlMs(modelFamily, provider, options = {}) {
  if (isPositiveFinite(options.priorTtlMs)) {
    return Math.round(options.priorTtlMs);
  }
  const priors =
    options.ttlPriorsMs && typeof options.ttlPriorsMs === 'object'
      ? { ...DEFAULT_TTL_PRIORS_MS, ...options.ttlPriorsMs }
      : DEFAULT_TTL_PRIORS_MS;

  const candidates = [];
  if (typeof options.modelId === 'string' && options.modelId) {
    candidates.push(options.modelId, normalizeModelId(options.modelId));
  }
  if (typeof modelFamily === 'string' && modelFamily) {
    candidates.push(modelFamily, modelFamily.toLowerCase());
  }
  const broad = resolveBroadFamilyKey(modelFamily ?? options.modelId, provider ?? options.provider);
  if (broad) candidates.push(broad);
  if (typeof provider === 'string' && provider) {
    candidates.push(provider.toLowerCase());
  }
  if (typeof options.provider === 'string' && options.provider) {
    candidates.push(options.provider.toLowerCase());
  }
  candidates.push('default');

  for (const key of candidates) {
    if (key && isPositiveFinite(priors[key])) {
      return Math.round(priors[key]);
    }
  }
  return DEFAULT_TTL_PRIORS_MS.default;
}

function resolveOverrideTtlMs(modelId, modelFamily, provider, options = {}) {
  if (isPositiveFinite(options.ttlOverrideMs)) {
    return Math.round(options.ttlOverrideMs);
  }
  const overrides = options.ttlOverridesMs;
  if (!overrides || typeof overrides !== 'object') return null;

  const candidates = [];
  if (typeof modelId === 'string' && modelId) {
    candidates.push(modelId, normalizeModelId(modelId));
  }
  if (typeof modelFamily === 'string' && modelFamily) {
    candidates.push(modelFamily, modelFamily.toLowerCase());
  }
  const broad = resolveBroadFamilyKey(modelFamily ?? modelId, provider);
  if (broad && broad !== 'default') {
    candidates.push(broad);
  }
  if (typeof provider === 'string' && provider) {
    candidates.push(provider.toLowerCase());
  }
  candidates.push('*', 'default');

  for (const key of candidates) {
    if (key && isPositiveFinite(overrides[key])) {
      return Math.round(overrides[key]);
    }
  }

  // Fallback: match normalized keys (e.g. display names / aliases in ttlOverridesMs)
  const candidateSet = new Set(candidates.filter(Boolean).map((c) => c.toLowerCase()));
  for (const [rawKey, rawVal] of Object.entries(overrides)) {
    if (!isPositiveFinite(rawVal)) continue;
    const normKey = normalizeModelId(rawKey);
    if (candidateSet.has(rawKey.toLowerCase()) || candidateSet.has(normKey)) {
      return Math.round(rawVal);
    }
  }
  return null;
}

function isCleanObservation(obs) {
  if (!obs || typeof obs !== 'object') return false;
  if (!isNonNegativeFinite(obs.gapMs) || typeof obs.survived !== 'boolean') return false;
  if (obs.isCleanTtlSample !== undefined) {
    return Boolean(obs.isCleanTtlSample);
  }
  if (obs.cause && NON_TTL_CAUSES.has(obs.cause)) {
    return false;
  }
  return true;
}

function logisticSurvivalProb(gapMs, ttlMs, slope) {
  const z = (gapMs - ttlMs) / (slope * ttlMs);
  if (z >= 0) {
    const ez = Math.exp(-z);
    return ez / (1 + ez);
  }
  const ez = Math.exp(z);
  return 1 / (1 + ez);
}

function computeWeightedLogLikelihood(weightedSamples, ttlMs, slope, noiseEpsilon) {
  let ll = 0;
  const scale = 1 - 2 * noiseEpsilon;
  for (let i = 0; i < weightedSamples.length; i++) {
    const sample = weightedSamples[i];
    const pRaw = logisticSurvivalProb(sample.gapMs, ttlMs, slope);
    const pSurvive = scale * pRaw + noiseEpsilon;
    ll += sample.weight * Math.log(sample.survived ? pSurvive : 1 - pSurvive);
  }
  return ll;
}

function computeLogPrior(ttlMs, priorTtlMs, priorSigma, priorStrength) {
  if (priorStrength <= 0 || priorSigma <= 0) return 0;
  const logRatio = Math.log(ttlMs / priorTtlMs);
  return -0.5 * priorStrength * (logRatio / priorSigma) ** 2;
}

// ---------------------------------------------------------------------------
// Export 1: Adaptive TTL MLE Engine
// ---------------------------------------------------------------------------

/**
 * Estimates the empirical prompt-cache TTL for a model family using exponentially
 * time-decayed maximum likelihood estimation over a smooth logistic survival model
 * regularized by a mild log-normal prior centered at `priorTtlMs`.
 *
 * Only clean TTL observations (`isCleanTtlSample !== false` and no non-TTL structural cause)
 * participate in estimation. Manual overrides via `options.ttlOverridesMs` take precedence.
 *
 * @param {Array<{
 *   gapMs: number,
 *   survived: boolean,
 *   timestampMs?: number | null,
 *   modelFamily?: string | null,
 *   modelId?: string | null,
 *   provider?: string | null,
 *   isCleanTtlSample?: boolean,
 *   cause?: string | null,
 * }>} observations
 * @param {{
 *   modelId?: string | null,
 *   modelFamily?: string | null,
 *   provider?: string | null,
 *   nowMs?: number | null,
 *   halfLifeDays?: number,
 *   slope?: number,
 *   noiseEpsilon?: number,
 *   priorTtlMs?: number,
 *   ttlPriorsMs?: Record<string, number>,
 *   priorSigma?: number,
 *   priorStrength?: number,
 *   minEffectiveSamples?: number,
 *   ttlOverrideMs?: number,
 *   ttlOverridesMs?: Record<string, number>,
 * }} [options]
 * @returns {{
 *   ttlMs: number,
 *   confidence: 'override' | 'learned' | 'prior',
 *   sampleCount: number,
 *   effectiveSamples: number,
 *   logLikelihood: number,
 *   priorTtlMs: number,
 * }}
 */
export function estimateModelTtl(observations, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const list = Array.isArray(observations) ? observations : [];

  const cleanObs = [];
  let inferredFamily = safeOpts.modelFamily ?? null;
  let inferredModelId = safeOpts.modelId ?? null;
  let inferredProvider = safeOpts.provider ?? null;
  let maxTimestampMs = null;

  for (const obs of list) {
    if (!obs || typeof obs !== 'object') continue;
    if (!inferredFamily && typeof obs.modelFamily === 'string' && obs.modelFamily) {
      inferredFamily = obs.modelFamily;
    }
    if (!inferredModelId && typeof obs.modelId === 'string' && obs.modelId) {
      inferredModelId = obs.modelId;
    }
    if (!inferredProvider && typeof obs.provider === 'string' && obs.provider) {
      inferredProvider = obs.provider;
    }
    if (!isCleanObservation(obs)) continue;
    cleanObs.push(obs);
    if (typeof obs.timestampMs === 'number' && Number.isFinite(obs.timestampMs)) {
      if (maxTimestampMs === null || obs.timestampMs > maxTimestampMs) {
        maxTimestampMs = obs.timestampMs;
      }
    }
  }

  const halfLifeDays = isPositiveFinite(safeOpts.halfLifeDays)
    ? safeOpts.halfLifeDays
    : DEFAULT_HALF_LIFE_DAYS;
  const slope = isPositiveFinite(safeOpts.slope) ? safeOpts.slope : DEFAULT_LOGISTIC_SLOPE;
  const noiseEpsilon =
    typeof safeOpts.noiseEpsilon === 'number' &&
    Number.isFinite(safeOpts.noiseEpsilon) &&
    safeOpts.noiseEpsilon > 0 &&
    safeOpts.noiseEpsilon < 0.25
      ? safeOpts.noiseEpsilon
      : DEFAULT_NOISE_EPSILON;
  const priorSigma = isPositiveFinite(safeOpts.priorSigma)
    ? safeOpts.priorSigma
    : DEFAULT_PRIOR_SIGMA;
  const priorStrength =
    typeof safeOpts.priorStrength === 'number' &&
    Number.isFinite(safeOpts.priorStrength) &&
    safeOpts.priorStrength >= 0
      ? safeOpts.priorStrength
      : DEFAULT_PRIOR_STRENGTH;
  const minEffectiveSamples = isPositiveFinite(safeOpts.minEffectiveSamples)
    ? safeOpts.minEffectiveSamples
    : DEFAULT_MIN_EFFECTIVE_SAMPLES;

  const priorTtlMs = resolvePriorTtlMs(inferredFamily, inferredProvider, safeOpts);

  const referenceNowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : maxTimestampMs;

  const weightedSamples = [];
  let effectiveSamples = 0;
  let effectiveHits = 0;
  let effectiveMisses = 0;

  for (const obs of cleanObs) {
    let weight = 1;
    if (
      referenceNowMs !== null &&
      typeof obs.timestampMs === 'number' &&
      Number.isFinite(obs.timestampMs)
    ) {
      const ageMs = Math.max(0, referenceNowMs - obs.timestampMs);
      const ageDays = ageMs / MS_PER_DAY;
      weight = Math.exp((-ageDays * Math.LN2) / halfLifeDays);
    }
    weightedSamples.push({
      gapMs: obs.gapMs,
      survived: obs.survived,
      weight,
    });
    effectiveSamples += weight;
    if (obs.survived) {
      effectiveHits += weight;
    } else {
      effectiveMisses += weight;
    }
  }

  // Manual override takes highest precedence
  const overrideMs = resolveOverrideTtlMs(inferredModelId, inferredFamily, inferredProvider, safeOpts);
  if (overrideMs !== null) {
    const ll =
      weightedSamples.length > 0
        ? computeWeightedLogLikelihood(weightedSamples, overrideMs, slope, noiseEpsilon)
        : 0;
    return {
      ttlMs: overrideMs,
      confidence: 'override',
      sampleCount: cleanObs.length,
      effectiveSamples: roundTo(effectiveSamples, 3) ?? 0,
      logLikelihood: roundTo(ll, 4) ?? 0,
      priorTtlMs,
    };
  }

  if (weightedSamples.length === 0 || effectiveSamples <= 0) {
    return {
      ttlMs: priorTtlMs,
      confidence: 'prior',
      sampleCount: 0,
      effectiveSamples: 0,
      logLikelihood: 0,
      priorTtlMs,
    };
  }

  // Coarse grid search over [30s, 60m]
  let bestGridIdx = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < COARSE_TTL_GRID_MS.length; i++) {
    const candidate = COARSE_TTL_GRID_MS[i];
    const score =
      computeWeightedLogLikelihood(weightedSamples, candidate, slope, noiseEpsilon) +
      computeLogPrior(candidate, priorTtlMs, priorSigma, priorStrength);
    if (score > bestScore) {
      bestScore = score;
      bestGridIdx = i;
    }
  }

  // 1-second local refinement around best coarse candidate
  const lowerBound =
    bestGridIdx > 0 ? COARSE_TTL_GRID_MS[bestGridIdx - 1] : MIN_GRID_TTL_MS;
  const upperBound =
    bestGridIdx < COARSE_TTL_GRID_MS.length - 1
      ? COARSE_TTL_GRID_MS[bestGridIdx + 1]
      : MAX_GRID_TTL_MS;

  let mapTtlMs = COARSE_TTL_GRID_MS[bestGridIdx];
  let mapScore = bestScore;

  for (let candidate = lowerBound; candidate <= upperBound; candidate += 1_000) {
    const score =
      computeWeightedLogLikelihood(weightedSamples, candidate, slope, noiseEpsilon) +
      computeLogPrior(candidate, priorTtlMs, priorSigma, priorStrength);
    if (score > mapScore) {
      mapScore = score;
      mapTtlMs = candidate;
    }
  }

  const priorScore =
    computeWeightedLogLikelihood(weightedSamples, priorTtlMs, slope, noiseEpsilon) +
    computeLogPrior(priorTtlMs, priorTtlMs, priorSigma, priorStrength);
  const scoreImprovement = mapScore - priorScore;

  const hasBothOutcomes = effectiveHits >= 1 && effectiveMisses >= 1;
  const hasStrongOneSidedEvidence =
    effectiveSamples >= minEffectiveSamples * 1.5 && scoreImprovement >= 2.0;

  let confidence;
  let finalTtlMs;

  if (effectiveSamples >= minEffectiveSamples && (hasBothOutcomes || hasStrongOneSidedEvidence)) {
    confidence = 'learned';
    finalTtlMs = Math.round(mapTtlMs);
  } else {
    confidence = 'prior';
    if (effectiveHits > 0 && effectiveMisses > 0) {
      // Smoothly shrink bracketed small samples toward prior in log-space
      const blend = Math.min(0.65, (effectiveSamples / minEffectiveSamples) * 0.65);
      finalTtlMs = Math.round(
        Math.exp(Math.log(priorTtlMs) * (1 - blend) + Math.log(mapTtlMs) * blend),
      );
    } else {
      // One-sided small samples (e.g. a single eviction or only short hits) cannot bracket TTL
      finalTtlMs = priorTtlMs;
    }
  }

  const finalLogLikelihood = computeWeightedLogLikelihood(
    weightedSamples,
    finalTtlMs,
    slope,
    noiseEpsilon,
  );

  return {
    ttlMs: finalTtlMs,
    confidence,
    sampleCount: cleanObs.length,
    effectiveSamples: roundTo(effectiveSamples, 3) ?? 0,
    logLikelihood: roundTo(finalLogLikelihood, 4) ?? 0,
    priorTtlMs,
  };
}

// ---------------------------------------------------------------------------
// Export 2: 8-Bucket Survival Curve
// ---------------------------------------------------------------------------

/**
 * Aggregates cache survival observations into the exact 8 `SURVIVAL_BUCKETS`.
 * Defaults to clean TTL samples (`isCleanTtlSample !== false` and no non-TTL structural cause);
 * pass `{ includeAll: true }` to include all valid inter-turn gaps, or `{ fallbackToAll: true }`
 * to fall back to all valid gaps when zero clean samples exist.
 *
 * @param {Array<{ gapMs: number, survived: boolean, isCleanTtlSample?: boolean, cause?: string | null }>} observations
 * @param {{ includeAll?: boolean, fallbackToAll?: boolean }} [options]
 * @returns {Array<{
 *   label: string,
 *   minMs: number,
 *   maxMs: number,
 *   hits: number,
 *   misses: number,
 *   total: number,
 *   survivalRatePct: number | null,
 * }>}
 */
export function buildSurvivalCurve(observations, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const includeAll = safeOpts.includeAll === true;
  const fallbackToAll = safeOpts.fallbackToAll === true;
  const list = Array.isArray(observations) ? observations : [];

  const valid = list.filter(
    (obs) =>
      obs &&
      typeof obs === 'object' &&
      isNonNegativeFinite(obs.gapMs) &&
      typeof obs.survived === 'boolean',
  );

  let selected;
  if (includeAll) {
    selected = valid;
  } else {
    const clean = valid.filter(isCleanObservation);
    selected = clean.length > 0 || !fallbackToAll ? clean : valid;
  }

  const counts = SURVIVAL_BUCKETS.map((b) => ({
    label: b.label,
    minMs: b.minMs,
    maxMs: b.maxMs,
    hits: 0,
    misses: 0,
    total: 0,
    survivalRatePct: null,
  }));

  for (const obs of selected) {
    const gap = obs.gapMs;
    for (let i = 0; i < counts.length; i++) {
      const bucket = counts[i];
      if (gap >= bucket.minMs && gap < bucket.maxMs) {
        bucket.total++;
        if (obs.survived) {
          bucket.hits++;
        } else {
          bucket.misses++;
        }
        break;
      }
    }
  }

  for (const bucket of counts) {
    bucket.survivalRatePct =
      bucket.total === 0 ? null : roundTo((bucket.hits / bucket.total) * 100, 1);
  }

  return counts;
}

// ---------------------------------------------------------------------------
// Export 3: Cache Warmth Countdown
// ---------------------------------------------------------------------------

/**
 * Computes the live prompt-cache warmth state and remaining countdown.
 *
 * - `'warm'` when `elapsedMs < ttlMs * 0.70`
 * - `'cooling'` when `0.70 <= elapsedMs / ttlMs < 1.0`
 * - `'expired'` when `elapsedMs >= ttlMs`
 * - `'unknown'` when `lastTurnTimestampMs` or `ttlMs` is missing/invalid
 *
 * @param {{
 *   lastTurnTimestampMs?: number | null,
 *   ttlMs?: number | null,
 *   nowMs?: number | null,
 * }} [params]
 * @returns {{
 *   status: 'warm' | 'cooling' | 'expired' | 'unknown',
 *   elapsedMs: number | null,
 *   remainingMs: number | null,
 *   ttlMs: number | null,
 *   warmthPct: number | null,
 * }}
 */
export function computeCacheWarmth({
  lastTurnTimestampMs = null,
  ttlMs = DEFAULT_TTL_PRIORS_MS.default,
  nowMs = Date.now(),
} = {}) {
  const validTtlMs = isPositiveFinite(ttlMs) ? Math.round(ttlMs) : null;

  if (
    !isPositiveFinite(lastTurnTimestampMs) ||
    validTtlMs === null ||
    typeof nowMs !== 'number' ||
    !Number.isFinite(nowMs)
  ) {
    return {
      status: 'unknown',
      elapsedMs: null,
      remainingMs: null,
      ttlMs: validTtlMs,
      warmthPct: null,
    };
  }

  const elapsedMs = Math.max(0, Math.round(nowMs - lastTurnTimestampMs));
  const ratio = elapsedMs / validTtlMs;
  const remainingMs = Math.max(0, validTtlMs - elapsedMs);
  const warmthPct = roundTo(Math.max(0, Math.min(100, (1 - ratio) * 100)), 1);

  let status;
  if (ratio < DEFAULT_WARM_RATIO_THRESHOLD) {
    status = 'warm';
  } else if (ratio < 1.0) {
    status = 'cooling';
  } else {
    status = 'expired';
  }

  return {
    status,
    elapsedMs,
    remainingMs,
    ttlMs: validTtlMs,
    warmthPct,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers for dual-source alignment & causal signal detection
// ---------------------------------------------------------------------------

function safeJsonParse(str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function extractPathFromArgsObject(args) {
  if (!args || typeof args !== 'object') return null;
  const keys = [
    'Path',
    'path',
    'AbsolutePath',
    'absolutePath',
    'absolute_path',
    'TargetFile',
    'targetFile',
    'FilePath',
    'filePath',
    'Uri',
    'uri',
  ];
  for (const k of keys) {
    const val = args[k];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().replace(/\\/g, '/');
    }
  }
  return null;
}

function extractSkillNameFromPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  if (!/(?:^|\/)skills\//i.test(filePath) && !/(?:^|\/)SKILL\.md$/i.test(filePath)) {
    return null;
  }
  const dirMatch = /(?:^|\/)skills\/([^/]+)/i.exec(filePath);
  if (dirMatch) return dirMatch[1].replace(/\.md$/i, '');
  const parentMatch = /(?:^|\/)([^/]+)\/SKILL\.md$/i.exec(filePath);
  if (parentMatch) return parentMatch[1];
  return 'skill';
}

function isDynamicOrMcpToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const lower = name.trim().toLowerCase();
  if (PLAN_MODE_TOOL_NAMES.has(lower)) return false;
  if (lower.startsWith('mcp__') || lower === 'call_mcp_tool' || lower === 'list_resources') {
    return true;
  }
  if (/tool_search|search_tools|load_tool|mcp_/i.test(lower)) {
    return true;
  }
  return !CORE_BUILTIN_TOOLS.has(lower);
}

/**
 * Builds a canonical signature of declared tool definitions from DB `contextWindow.groups`.
 * Returns `null` when the generation has no `Tools` / `Mcp Tools` breakdown.
 */
function buildDbToolBreakdownSignature(contextWindow) {
  if (!contextWindow || !Array.isArray(contextWindow.groups) || contextWindow.groups.length === 0) {
    return null;
  }

  const relevant = [];
  let totalToolTokens = 0;

  for (const g of contextWindow.groups) {
    if (!g || typeof g !== 'object') continue;
    const name = typeof g.name === 'string' ? g.name : '';
    const isToolGroup =
      g.tokenType === 2 ||
      g.tokenType === 4 ||
      /^tools$/i.test(name) ||
      /mcp\s*tools/i.test(name);
    if (!isToolGroup) continue;

    const childNames = Array.isArray(g.children)
      ? g.children
          .map((c) => (c && typeof c.name === 'string' ? c.name : ''))
          .filter(Boolean)
          .sort()
      : [];
    const tokens = toNonNegNumber(g.numTokens);
    totalToolTokens += tokens;
    relevant.push({
      key: `${name.toLowerCase()}|t${g.tokenType ?? 0}`,
      childSig: childNames.join(','),
      tokens,
    });
  }

  if (relevant.length === 0) return null;
  relevant.sort((a, b) => a.key.localeCompare(b.key));
  return {
    childSignature: relevant.map((r) => `${r.key}=[${r.childSig}]`).join(';'),
    totalToolTokens,
  };
}

function getStepTimestampMs(step) {
  if (!step || typeof step !== 'object') return null;
  const candidates = [
    step.createdAtMs,
    step.startedAtMs,
    step.finishedGeneratingAtMs,
    step.completedAtMs,
  ];
  for (const ts of candidates) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return null;
}

/**
 * Normalizes a turn's invoked/declared tool signature from transcript data.
 */
function analyzeTranscriptToolSignature(tTurn) {
  if (!tTurn || typeof tTurn !== 'object') {
    return {
      explicitDeclaredSig: null,
      dynamicTools: [],
      rawToolSetSig: null,
    };
  }

  // Explicit declared tool-set field if provided
  if (typeof tTurn.declaredToolSetSignature === 'string') {
    return {
      explicitDeclaredSig: tTurn.declaredToolSetSignature,
      dynamicTools: [],
      rawToolSetSig: tTurn.declaredToolSetSignature,
    };
  }

  const rawSig = typeof tTurn.toolSetSignature === 'string' ? tTurn.toolSetSignature.trim() : null;
  const calls = Array.isArray(tTurn.toolCalls) ? tTurn.toolCalls : null;

  if (rawSig !== null) {
    const invokedSig =
      calls !== null
        ? [...new Set(calls.map((c) => (c && typeof c.name === 'string' ? c.name : '')).filter(Boolean))]
            .sort()
            .join(',')
        : null;

    // If toolSetSignature was supplied without matching invoked toolCalls, treat it as an explicit declared set
    if (calls === null || (rawSig.length > 0 && invokedSig !== rawSig)) {
      return {
        explicitDeclaredSig: rawSig,
        dynamicTools: [],
        rawToolSetSig: rawSig,
      };
    }

    const dynamicNames = rawSig
      .split(',')
      .map((s) => s.trim())
      .filter(isDynamicOrMcpToolName)
      .sort();

    return {
      explicitDeclaredSig: null,
      dynamicTools: dynamicNames,
      rawToolSetSig: rawSig,
    };
  }

  if (calls !== null) {
    const dynamicNames = [
      ...new Set(
        calls
          .map((c) => (c && typeof c.name === 'string' ? c.name : ''))
          .filter(isDynamicOrMcpToolName),
      ),
    ].sort();
    return {
      explicitDeclaredSig: null,
      dynamicTools: dynamicNames,
      rawToolSetSig: null,
    };
  }

  return {
    explicitDeclaredSig: null,
    dynamicTools: [],
    rawToolSetSig: null,
  };
}

/**
 * Extracts normalized measured turns from dual-source (`dbData` + `transcriptData`),
 * DB-only, or transcript-only inputs.
 */
function extractAlignedTurns(dbData, transcriptData) {
  const dbSteps = Array.isArray(dbData?.steps) ? dbData.steps : [];
  const dbGenerations = Array.isArray(dbData?.generations) ? dbData.generations : [];
  const transcriptTurns = Array.isArray(transcriptData?.turns) ? transcriptData.turns : [];

  const dbStepByIdx = new Map();
  const dbStepByExecId = new Map();
  for (const s of dbSteps) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.idx === 'number') {
      dbStepByIdx.set(s.idx, s);
    }
    if (s.executionId) {
      const existing = dbStepByExecId.get(s.executionId);
      if (!existing || s.stepType === DB_STEP_TYPE_PLANNER_RESPONSE) {
        dbStepByExecId.set(s.executionId, s);
      }
    }
  }

  const transcriptTurnByStepIdx = new Map();
  for (const t of transcriptTurns) {
    if (t && typeof t.stepIndex === 'number') {
      transcriptTurnByStepIdx.set(t.stepIndex, t);
    }
  }
  const consumedTranscriptTurnIndices = new Set();

  function matchTranscriptTurn(stepIndex, timestampMs) {
    if (typeof stepIndex === 'number') {
      const exact = transcriptTurnByStepIdx.get(stepIndex);
      if (exact && !consumedTranscriptTurnIndices.has(exact.turnIndex)) {
        consumedTranscriptTurnIndices.add(exact.turnIndex);
        return exact;
      }
    }
    if (typeof timestampMs === 'number' && Number.isFinite(timestampMs)) {
      let best = null;
      let bestDelta = 2_000;
      for (const t of transcriptTurns) {
        if (!t || consumedTranscriptTurnIndices.has(t.turnIndex)) continue;
        if (typeof t.timestampMs !== 'number' || !Number.isFinite(t.timestampMs)) continue;
        const delta = Math.abs(t.timestampMs - timestampMs);
        if (delta <= bestDelta) {
          bestDelta = delta;
          best = t;
        }
      }
      if (best) {
        consumedTranscriptTurnIndices.add(best.turnIndex);
        return best;
      }
    }
    return null;
  }

  const turns = [];
  const failedDbGenerations = [];

  if (dbGenerations.length > 0) {
    for (const gen of dbGenerations) {
      if (!gen || typeof gen !== 'object') continue;

      const linkedSteps = Array.isArray(gen.stepIndices)
        ? gen.stepIndices.map((idx) => dbStepByIdx.get(idx)).filter(Boolean)
        : [];

      let primaryStep =
        linkedSteps.find((s) => s.stepType === DB_STEP_TYPE_PLANNER_RESPONSE) ??
        linkedSteps[0] ??
        (gen.executionId ? dbStepByExecId.get(gen.executionId) : null) ??
        null;

      // Ignore forked-clone steps
      if (
        (primaryStep && primaryStep.isClonedFromFork) ||
        (linkedSteps.length > 0 && linkedSteps.every((s) => s.isClonedFromFork))
      ) {
        continue;
      }

      const stepIndex =
        primaryStep?.idx ??
        (Array.isArray(gen.stepIndices) && typeof gen.stepIndices[0] === 'number'
          ? gen.stepIndices[0]
          : null);

      const inputTokens = toNonNegNumber(gen.usage?.inputTokens);
      const cacheReadTokens = toNonNegNumber(gen.usage?.cacheReadTokens);
      const outputTokens = toNonNegNumber(gen.usage?.outputTokens);
      const totalPromptTokens = inputTokens + cacheReadTokens;

      const dbTimestampMs =
        getStepTimestampMs(primaryStep) ??
        (linkedSteps.length > 0 ? getStepTimestampMs(linkedSteps[0]) : null);

      if (!gen.usage || totalPromptTokens <= 0) {
        if (gen.error || (gen.retryCount ?? 0) > 0 || (Array.isArray(gen.retries) && gen.retries.length > 0)) {
          failedDbGenerations.push({
            generationIdx: gen.idx ?? null,
            stepIndex,
            timestampMs: dbTimestampMs,
            error: gen.error ?? gen.retries?.[0]?.error ?? 'generation_failed',
          });
        }
        continue;
      }

      const tTurn = matchTranscriptTurn(stepIndex, dbTimestampMs);
      const timestampMs = dbTimestampMs ?? tTurn?.timestampMs ?? null;

      const rawModelInput =
        gen.responseModel ??
        gen.modelEnum ??
        primaryStep?.generatorModelEnum ??
        tTurn?.model ??
        null;
      const modelInfo = resolveModelInfo(rawModelInput, {
        modelEnum: gen.modelEnum ?? primaryStep?.generatorModelEnum ?? undefined,
        responseModel: gen.responseModel ?? undefined,
        displayName: gen.modelDisplayName ?? undefined,
      });

      const dbToolSig = buildDbToolBreakdownSignature(gen.contextWindow);
      const tToolInfo = analyzeTranscriptToolSignature(tTurn);

      turns.push({
        turnIndex: turns.length,
        stepIndex,
        generationIdx: typeof gen.idx === 'number' ? gen.idx : null,
        transcriptTurnIndex: tTurn?.turnIndex ?? null,
        source: tTurn ? 'dual' : 'db',
        timestampMs,
        modelId: modelInfo.id,
        modelFamily: modelInfo.family,
        provider: modelInfo.provider,
        displayName: modelInfo.displayName,
        responseModel: gen.responseModel ?? null,
        responseModelFull: gen.responseModelFull ?? null,
        routeVariant: modelInfo.routeVariant ?? null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalPromptTokens,
        hasGenError: Boolean(gen.error),
        hasGenRetry: Boolean(
          (gen.retryCount ?? 0) > 0 || (Array.isArray(gen.retries) && gen.retries.length > 0),
        ),
        genErrorDetail:
          gen.error ??
          gen.retries?.[0]?.error ??
          ((gen.retryCount ?? 0) > 0 ? `retryCount=${gen.retryCount}` : null),
        dbToolSig,
        dbSkillsTokens: extractDbSkillsTokens(gen.contextWindow),
        transcriptTurn: tTurn,
        tToolInfo,
        dbStep: primaryStep,
      });
    }
  } else if (dbSteps.length > 0 && transcriptTurns.length === 0) {
    // DB-only fallback when `gen_metadata` is empty but planner steps carry `modelUsage`
    for (const s of dbSteps) {
      if (!s || s.isClonedFromFork || s.stepType !== DB_STEP_TYPE_PLANNER_RESPONSE) continue;
      if (!s.modelUsage) continue;
      const inputTokens = toNonNegNumber(s.modelUsage.inputTokens);
      const cacheReadTokens = toNonNegNumber(s.modelUsage.cacheReadTokens);
      const outputTokens = toNonNegNumber(s.modelUsage.outputTokens);
      const totalPromptTokens = inputTokens + cacheReadTokens;
      if (totalPromptTokens <= 0) continue;

      const modelInfo = resolveModelInfo(s.modelUsage.modelEnum ?? s.generatorModelEnum ?? null, {
        modelEnum: s.modelUsage.modelEnum ?? s.generatorModelEnum ?? undefined,
      });

      turns.push({
        turnIndex: turns.length,
        stepIndex: typeof s.idx === 'number' ? s.idx : null,
        generationIdx: null,
        transcriptTurnIndex: null,
        source: 'db',
        timestampMs: getStepTimestampMs(s),
        modelId: modelInfo.id,
        modelFamily: modelInfo.family,
        provider: modelInfo.provider,
        displayName: modelInfo.displayName,
        responseModel: null,
        responseModelFull: null,
        routeVariant: modelInfo.routeVariant ?? null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalPromptTokens,
        hasGenError: Boolean(s.errorInfo),
        hasGenRetry: false,
        genErrorDetail: s.errorInfo?.shortError ?? null,
        dbToolSig: null,
        dbSkillsTokens: null,
        transcriptTurn: null,
        tToolInfo: analyzeTranscriptToolSignature(null),
        dbStep: s,
      });
    }
  } else if (transcriptTurns.length > 0) {
    // Transcript-only mode
    for (const tTurn of transcriptTurns) {
      if (!tTurn || typeof tTurn !== 'object') continue;
      const inputTokens = toNonNegNumber(tTurn.inputTokens);
      const cacheReadTokens = toNonNegNumber(tTurn.cacheReadTokens);
      const outputTokens = toNonNegNumber(tTurn.outputTokens);
      const totalPromptTokens = inputTokens + cacheReadTokens;
      if (totalPromptTokens <= 0 || tTurn.isMeasured === false) continue;

      const modelInfo = resolveModelInfo(tTurn.model ?? null, {
        responseModel: typeof tTurn.responseModel === 'string' ? tTurn.responseModel : undefined,
      });

      turns.push({
        turnIndex: turns.length,
        stepIndex: typeof tTurn.stepIndex === 'number' ? tTurn.stepIndex : null,
        generationIdx: null,
        transcriptTurnIndex: typeof tTurn.turnIndex === 'number' ? tTurn.turnIndex : null,
        source: 'transcript',
        timestampMs:
          typeof tTurn.timestampMs === 'number' && Number.isFinite(tTurn.timestampMs)
            ? tTurn.timestampMs
            : null,
        modelId: modelInfo.id,
        modelFamily: modelInfo.family,
        provider: modelInfo.provider,
        displayName: modelInfo.displayName,
        responseModel: typeof tTurn.responseModel === 'string' ? tTurn.responseModel : null,
        responseModelFull: null,
        routeVariant: modelInfo.routeVariant ?? null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalPromptTokens,
        hasGenError: false,
        hasGenRetry: false,
        genErrorDetail: null,
        dbToolSig: null,
        dbSkillsTokens: null,
        transcriptTurn: tTurn,
        tToolInfo: analyzeTranscriptToolSignature(tTurn),
        dbStep: null,
      });
    }
  }

  return { turns, failedDbGenerations };
}

function extractDbSkillsTokens(contextWindow) {
  if (!contextWindow || !Array.isArray(contextWindow.groups)) return null;
  for (const g of contextWindow.groups) {
    if (!g || typeof g !== 'object') continue;
    if (g.tokenType === 5 || /^skills$/i.test(g.name ?? '')) {
      const childNames = Array.isArray(g.children)
        ? g.children.map((c) => c?.name ?? '').filter(Boolean).sort().join(',')
        : '';
      return { numTokens: toNonNegNumber(g.numTokens), childSig: childNames };
    }
  }
  return null;
}

/**
 * Checks whether an event falls between `prev` and `cur` using step indices when available,
 * falling back to timestamps.
 * `inclusiveStart` includes events emitted during `prev` (e.g. tool calls executed after `prev`).
 * `inclusiveEnd` includes events recorded right at `cur`.
 */
function isEventBetween(evStepIdx, evTimestampMs, prev, cur, { inclusiveStart = false, inclusiveEnd = false } = {}) {
  if (
    typeof evStepIdx === 'number' &&
    typeof prev.stepIndex === 'number' &&
    typeof cur.stepIndex === 'number'
  ) {
    const afterStart = inclusiveStart ? evStepIdx >= prev.stepIndex : evStepIdx > prev.stepIndex;
    const beforeEnd = inclusiveEnd ? evStepIdx <= cur.stepIndex : evStepIdx < cur.stepIndex;
    return afterStart && beforeEnd;
  }

  if (
    typeof evTimestampMs === 'number' &&
    Number.isFinite(evTimestampMs) &&
    typeof prev.timestampMs === 'number' &&
    Number.isFinite(prev.timestampMs) &&
    typeof cur.timestampMs === 'number' &&
    Number.isFinite(cur.timestampMs)
  ) {
    const afterStart = inclusiveStart ? evTimestampMs >= prev.timestampMs : evTimestampMs > prev.timestampMs;
    const beforeEnd = inclusiveEnd ? evTimestampMs <= cur.timestampMs : evTimestampMs < cur.timestampMs;
    return afterStart && beforeEnd;
  }

  return false;
}

/**
 * Inspects DB + Transcript timelines between `prev` and `cur` and returns detected
 * structural / local invalidation causes in exact attribution priority order (1..8).
 */
function detectLocalInvalidations(prev, cur, context) {
  const { dbSteps, failedDbGenerations, transcriptData, seenDynamicTools } = context;

  const tTurns = Array.isArray(transcriptData?.turns) ? transcriptData.turns : [];
  const tCheckpoints = Array.isArray(transcriptData?.checkpoints) ? transcriptData.checkpoints : [];
  const tRewinds = Array.isArray(transcriptData?.rewindEvents) ? transcriptData.rewindEvents : [];
  const tSkillLoads = Array.isArray(transcriptData?.skillLoads) ? transcriptData.skillLoads : [];
  const tPlanEvents = Array.isArray(transcriptData?.planModeEvents) ? transcriptData.planModeEvents : [];
  const tSystemMessages = Array.isArray(transcriptData?.systemMessages) ? transcriptData.systemMessages : [];
  const tErrorEvents = Array.isArray(transcriptData?.errorEvents) ? transcriptData.errorEvents : [];

  const prevTIdx = prev.transcriptTurnIndex;
  const curTIdx = cur.transcriptTurnIndex;
  const hasTranscriptTurnSpan = typeof prevTIdx === 'number' && typeof curTIdx === 'number';

  // Helper: transcript turns strictly after prev up to cur (inclusive of cur)
  const turnsAfterPrevToCur = hasTranscriptTurnSpan
    ? tTurns.filter((t) => t && typeof t.turnIndex === 'number' && t.turnIndex > prevTIdx && t.turnIndex <= curTIdx)
    : cur.transcriptTurn
      ? [cur.transcriptTurn]
      : [];

  // Helper: transcript turns from prev (inclusive) strictly before cur
  const turnsFromPrevBeforeCur = hasTranscriptTurnSpan
    ? tTurns.filter((t) => t && typeof t.turnIndex === 'number' && t.turnIndex >= prevTIdx && t.turnIndex < curTIdx)
    : prev.transcriptTurn
      ? [prev.transcriptTurn]
      : [];

  const activeDbSteps = dbSteps.filter((s) => s && !s.isClonedFromFork);

  // 1. compaction
  let compactionDetail = null;
  for (const s of activeDbSteps) {
    const isCp =
      (s.stepType === DB_STEP_TYPE_CHECKPOINT && (s.checkpoint?.isCompaction || !s.checkpoint?.isCleared)) ||
      Boolean(s.checkpoint?.isCompaction);
    if (!isCp) continue;
    if (isEventBetween(s.idx, getStepTimestampMs(s), prev, cur)) {
      compactionDetail = `Context compaction checkpoint at step ${s.idx}`;
      break;
    }
  }
  if (!compactionDetail) {
    for (const cp of tCheckpoints) {
      if (isEventBetween(cp.stepIndex, cp.timestampMs, prev, cur)) {
        compactionDetail = `Transcript checkpoint (${cp.type ?? 'CHECKPOINT'}) at step ${cp.stepIndex ?? '?'}`;
        break;
      }
    }
  }

  // 2. model_switch
  let modelSwitchDetail = null;
  if (
    prev.modelId &&
    cur.modelId &&
    prev.modelId !== 'unknown' &&
    cur.modelId !== 'unknown' &&
    prev.modelId !== cur.modelId
  ) {
    modelSwitchDetail = `Model switched from ${prev.modelId} to ${cur.modelId}`;
  }

  // 3. rewind
  let rewindDetail = null;
  for (const t of turnsAfterPrevToCur) {
    if (t.hadRewindSincePrevTurn) {
      rewindDetail = `Conversation rewind occurred before turn ${cur.turnIndex}`;
      break;
    }
  }
  if (!rewindDetail) {
    for (const ev of tRewinds) {
      if (
        isEventBetween(ev.targetStepIndex, ev.timestampMs, prev, cur, {
          inclusiveStart: false,
          inclusiveEnd: true,
        })
      ) {
        rewindDetail = `Rewind to step ${ev.targetStepIndex} (discarded ${ev.discardedCount ?? 0} steps)`;
        break;
      }
    }
  }

  // 4. skill
  let skillDetail = null;
  for (const sl of tSkillLoads) {
    if (isEventBetween(sl.stepIndex, sl.timestampMs, prev, cur, { inclusiveStart: true })) {
      skillDetail = `Skill loaded: ${sl.skillName ?? sl.filePath ?? 'unknown'}`;
      break;
    }
  }
  if (!skillDetail) {
    for (const t of turnsFromPrevBeforeCur) {
      if (t.hasSkillLoad) {
        const names = Array.isArray(t.loadedSkills) && t.loadedSkills.length > 0 ? t.loadedSkills.join(', ') : 'skill';
        skillDetail = `Skill loaded: ${names}`;
        break;
      }
    }
  }
  if (!skillDetail && activeDbSteps.length > 0) {
    for (const s of activeDbSteps) {
      if (!isEventBetween(s.idx, getStepTimestampMs(s), prev, cur, { inclusiveStart: true })) continue;
      const callsToCheck = [];
      if (s.toolCall) callsToCheck.push(s.toolCall);
      if (Array.isArray(s.plannerToolCalls)) callsToCheck.push(...s.plannerToolCalls);
      for (const tc of callsToCheck) {
        if (!tc || !FILE_READ_TOOL_NAMES.has((tc.name ?? '').toLowerCase())) continue;
        const parsedArgs = safeJsonParse(tc.argumentsJson);
        const filePath = extractPathFromArgsObject(parsedArgs);
        const skillName = extractSkillNameFromPath(filePath);
        if (skillName) {
          skillDetail = `Skill loaded (DB): ${skillName}`;
          break;
        }
      }
      if (skillDetail) break;
    }
  }
  if (!skillDetail && prev.dbSkillsTokens && cur.dbSkillsTokens) {
    if (
      cur.dbSkillsTokens.childSig !== prev.dbSkillsTokens.childSig ||
      cur.dbSkillsTokens.numTokens > prev.dbSkillsTokens.numTokens + 50
    ) {
      skillDetail = `Skills breakdown expanded (${prev.dbSkillsTokens.numTokens} -> ${cur.dbSkillsTokens.numTokens} tokens)`;
    }
  }

  // 5. tools
  let toolsDetail = null;
  if (prev.dbToolSig && cur.dbToolSig) {
    // Authoritative DB Tools / Mcp Tools breakdown comparison
    if (prev.dbToolSig.childSignature !== cur.dbToolSig.childSignature) {
      toolsDetail = `Declared tool definitions changed (${prev.dbToolSig.totalToolTokens} -> ${cur.dbToolSig.totalToolTokens} tokens)`;
    } else if (Math.abs(cur.dbToolSig.totalToolTokens - prev.dbToolSig.totalToolTokens) >= 50) {
      toolsDetail = `Declared tool schema token footprint changed (${prev.dbToolSig.totalToolTokens} -> ${cur.dbToolSig.totalToolTokens} tokens)`;
    }
  } else if (prev.tToolInfo.explicitDeclaredSig !== null || cur.tToolInfo.explicitDeclaredSig !== null) {
    const a = prev.tToolInfo.explicitDeclaredSig ?? prev.tToolInfo.rawToolSetSig ?? '';
    const b = cur.tToolInfo.explicitDeclaredSig ?? cur.tToolInfo.rawToolSetSig ?? '';
    if (a !== b) {
      toolsDetail = `Tool set signature changed (${a || 'none'} -> ${b || 'none'})`;
    }
  } else if (cur.tToolInfo.dynamicTools.length > 0) {
    const newlyIntroduced = cur.tToolInfo.dynamicTools.filter((name) => !seenDynamicTools.has(name));
    if (newlyIntroduced.length > 0) {
      toolsDetail = `Dynamic/MCP tools newly introduced (${newlyIntroduced.join(', ')})`;
    }
  }

  // 6. plan_mode
  let planModeDetail = null;
  for (const ev of tPlanEvents) {
    if (isEventBetween(ev.stepIndex, ev.timestampMs, prev, cur, { inclusiveStart: true })) {
      planModeDetail = `Plan mode transition (${ev.action ?? 'change'}) via ${ev.toolName ?? ev.source ?? 'event'}`;
      break;
    }
  }
  if (!planModeDetail) {
    for (const t of turnsFromPrevBeforeCur) {
      if (t.planModeTransition) {
        planModeDetail = `Plan mode transition (${t.planModeTransition})`;
        break;
      }
    }
  }
  if (!planModeDetail && activeDbSteps.length > 0) {
    for (const s of activeDbSteps) {
      if (!isEventBetween(s.idx, getStepTimestampMs(s), prev, cur, { inclusiveStart: true })) continue;
      const callsToCheck = [];
      if (s.toolCall) callsToCheck.push(s.toolCall);
      if (Array.isArray(s.plannerToolCalls)) callsToCheck.push(...s.plannerToolCalls);
      for (const tc of callsToCheck) {
        const lowerName = (tc?.name ?? '').toLowerCase();
        if (PLAN_MODE_TOOL_NAMES.has(lowerName)) {
          planModeDetail = `Plan mode tool invoked (DB): ${tc.name}`;
          break;
        }
      }
      if (planModeDetail) break;
    }
  }

  // 7. system_message
  let systemMessageDetail = null;
  for (const t of turnsAfterPrevToCur) {
    if (t.hadSystemMessageSincePrevTurn) {
      systemMessageDetail = `System message injected between turns ${prev.turnIndex} and ${cur.turnIndex}`;
      break;
    }
  }
  if (!systemMessageDetail) {
    for (const sm of tSystemMessages) {
      if (isEventBetween(sm.stepIndex, sm.timestampMs, prev, cur)) {
        systemMessageDetail = `System message injected at step ${sm.stepIndex ?? '?'} (${sm.chars ?? 0} chars)`;
        break;
      }
    }
  }
  if (!systemMessageDetail && activeDbSteps.length > 0) {
    for (const s of activeDbSteps) {
      if (s.stepType === DB_STEP_TYPE_SYSTEM_MESSAGE && isEventBetween(s.idx, getStepTimestampMs(s), prev, cur)) {
        systemMessageDetail = `System message step at idx ${s.idx}`;
        break;
      }
    }
  }

  // 8. error
  let errorDetail = null;
  for (const t of turnsAfterPrevToCur) {
    if (t.hadErrorSincePrevTurn) {
      errorDetail = `Error occurred between turns ${prev.turnIndex} and ${cur.turnIndex}`;
      break;
    }
  }
  if (!errorDetail) {
    for (const ev of tErrorEvents) {
      if (isEventBetween(ev.stepIndex, ev.timestampMs, prev, cur, { inclusiveStart: true })) {
        errorDetail = `Error event at step ${ev.stepIndex ?? '?'}: ${ev.error ?? ev.status ?? ev.type ?? 'error'}`;
        break;
      }
    }
  }
  if (!errorDetail && activeDbSteps.length > 0) {
    for (const s of activeDbSteps) {
      if (
        (s.stepType === DB_STEP_TYPE_ERROR_MESSAGE || s.errorInfo != null) &&
        isEventBetween(s.idx, getStepTimestampMs(s), prev, cur, { inclusiveStart: true })
      ) {
        errorDetail = `Error step at idx ${s.idx}: ${s.errorInfo?.shortError ?? 'ERROR_MESSAGE'}`;
        break;
      }
    }
  }
  if (!errorDetail && failedDbGenerations.length > 0) {
    for (const fg of failedDbGenerations) {
      const betweenGenIdx =
        typeof fg.generationIdx === 'number' &&
        typeof prev.generationIdx === 'number' &&
        typeof cur.generationIdx === 'number' &&
        fg.generationIdx > prev.generationIdx &&
        fg.generationIdx < cur.generationIdx;
      if (betweenGenIdx || isEventBetween(fg.stepIndex, fg.timestampMs, prev, cur, { inclusiveStart: true })) {
        errorDetail = `Failed generation before turn ${cur.turnIndex}: ${fg.error}`;
        break;
      }
    }
  }
  if (!errorDetail && (prev.hasGenError || cur.hasGenError || cur.hasGenRetry)) {
    errorDetail = `Generation error / retry: ${cur.genErrorDetail ?? prev.genErrorDetail ?? 'retry_failure'}`;
  }

  // Priority-ordered resolution (1..8)
  const orderedChecks = [
    [CACHE_MISS_CAUSES.COMPACTION, compactionDetail],
    [CACHE_MISS_CAUSES.MODEL_SWITCH, modelSwitchDetail],
    [CACHE_MISS_CAUSES.REWIND, rewindDetail],
    [CACHE_MISS_CAUSES.SKILL, skillDetail],
    [CACHE_MISS_CAUSES.TOOLS, toolsDetail],
    [CACHE_MISS_CAUSES.PLAN_MODE, planModeDetail],
    [CACHE_MISS_CAUSES.SYSTEM_MESSAGE, systemMessageDetail],
    [CACHE_MISS_CAUSES.ERROR, errorDetail],
  ];

  let structuralCause = null;
  let structuralDetail = null;
  for (const [cause, detail] of orderedChecks) {
    if (detail) {
      structuralCause = cause;
      structuralDetail = detail;
      break;
    }
  }

  return {
    structuralCause,
    structuralDetail,
    hasAnyLocalInvalidation: structuralCause !== null,
  };
}

function detectRouteVariantShift(prev, cur) {
  if (prev.modelId !== cur.modelId) return { shifted: false, detail: null };
  if (prev.routeVariant !== cur.routeVariant) {
    return {
      shifted: true,
      detail: `responseModel route variant shifted (${prev.routeVariant ?? 'standard'} -> ${cur.routeVariant ?? 'standard'})`,
    };
  }
  if (prev.responseModel && cur.responseModel && prev.responseModel !== cur.responseModel) {
    return {
      shifted: true,
      detail: `responseModel routing variant shifted (${prev.responseModel} -> ${cur.responseModel})`,
    };
  }
  if (
    prev.responseModelFull &&
    cur.responseModelFull &&
    prev.responseModelFull !== cur.responseModelFull
  ) {
    return {
      shifted: true,
      detail: `responseModelFull shifted (${prev.responseModelFull} -> ${cur.responseModelFull})`,
    };
  }
  return { shifted: false, detail: null };
}

function createEmptyCausesBreakdown() {
  const breakdown = {};
  for (const cause of ALL_CAUSE_VALUES) {
    breakdown[cause] = { count: 0, wastedTokens: 0, sharePct: 0 };
  }
  return breakdown;
}

// ---------------------------------------------------------------------------
// Export 4: End-to-End Cache Forensics Engine
// ---------------------------------------------------------------------------

/**
 * Performs comprehensive prompt-cache forensics over dual-source (`dbData` + `transcriptData`),
 * DB-only, or transcript-only conversation data, integrated with adaptive per-model TTL
 * learning, 8-bucket survival curve aggregation, and live cache warmth countdown.
 *
 * @param {{
 *   dbData?: Record<string, any> | null,
 *   transcriptData?: Record<string, any> | null,
 *   historicalObservations?: Array<Record<string, any>> | null,
 *   nowMs?: number | null,
 *   options?: {
 *     minDropTokens?: number,
 *     dropRatioThreshold?: number,
 *     lowHitPctThreshold?: number,
 *     minWarmPromptTokens?: number,
 *     halfLifeDays?: number,
 *     slope?: number,
 *     priorTtlMs?: number,
 *     ttlPriorsMs?: Record<string, number>,
 *     ttlOverrideMs?: number,
 *     ttlOverridesMs?: Record<string, number>,
 *     minEffectiveSamples?: number,
 *     includeAll?: boolean,
 *     fallbackToAll?: boolean,
 *   },
 * }} [params]
 */
export function analyzeCacheForensics({
  dbData = null,
  transcriptData = null,
  historicalObservations = [],
  nowMs = null,
  options = {},
} = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const minDropTokens = isNonNegativeFinite(safeOpts.minDropTokens)
    ? safeOpts.minDropTokens
    : DEFAULT_MIN_DROP_TOKENS;
  const dropRatioThreshold = isPositiveFinite(safeOpts.dropRatioThreshold)
    ? safeOpts.dropRatioThreshold
    : DEFAULT_DROP_RATIO_THRESHOLD;
  const lowHitPctThreshold = isPositiveFinite(safeOpts.lowHitPctThreshold)
    ? safeOpts.lowHitPctThreshold
    : DEFAULT_LOW_HIT_PCT_THRESHOLD;
  const minWarmPromptTokens = isNonNegativeFinite(safeOpts.minWarmPromptTokens)
    ? safeOpts.minWarmPromptTokens
    : DEFAULT_MIN_WARM_PROMPT_TOKENS;

  const { turns, failedDbGenerations } = extractAlignedTurns(dbData, transcriptData);
  const dbSteps = Array.isArray(dbData?.steps) ? dbData.steps : [];

  const normalizedHistory = Array.isArray(historicalObservations)
    ? historicalObservations
        .filter((o) => o && typeof o === 'object' && isNonNegativeFinite(o.gapMs) && typeof o.survived === 'boolean')
        .map((o) => {
          const info = resolveModelInfo(o.modelFamily ?? o.modelId ?? o.model ?? null);
          return {
            gapMs: o.gapMs,
            survived: o.survived,
            timestampMs:
              typeof o.timestampMs === 'number' && Number.isFinite(o.timestampMs)
                ? o.timestampMs
                : null,
            modelId: typeof o.modelId === 'string' && o.modelId ? normalizeModelId(o.modelId) : info.id,
            modelFamily:
              typeof o.modelFamily === 'string' && o.modelFamily
                ? resolveModelInfo(o.modelFamily).family
                : info.family,
            provider: typeof o.provider === 'string' && o.provider ? o.provider : info.provider,
            isCleanTtlSample: isCleanObservation(o),
            cause: typeof o.cause === 'string' ? o.cause : null,
          };
        })
    : [];

  // Pass 1: Compute per-turn token deltas, cache break status, structural invalidations, and clean observations
  const pass1Records = [];
  const sessionObservations = [];
  const seenDynamicTools = new Set();

  for (let i = 0; i < turns.length; i++) {
    const cur = turns[i];
    const prev = i > 0 ? turns[i - 1] : null;
    const cacheHitPct =
      cur.totalPromptTokens > 0 ? roundTo((cur.cacheReadTokens / cur.totalPromptTokens) * 100, 1) : null;

    if (!prev) {
      for (const name of cur.tToolInfo.dynamicTools) {
        seenDynamicTools.add(name);
      }
      pass1Records.push({
        turn: cur,
        prev: null,
        cacheHitPct,
        gapMs: null,
        expectedCacheableTokens: 0,
        cacheDropTokens: 0,
        wastedTokens: 0,
        isCacheBreak: false,
        invalidation: {
          structuralCause: null,
          structuralDetail: null,
          hasAnyLocalInvalidation: false,
        },
        isCleanTtlSample: false,
        observation: null,
      });
      continue;
    }

    const gapMs =
      prev.timestampMs !== null && cur.timestampMs !== null
        ? Math.max(0, Math.round(cur.timestampMs - prev.timestampMs))
        : null;

    const prevTotalPrompt = prev.totalPromptTokens;
    const expectedCacheableTokens = prevTotalPrompt + prev.outputTokens;
    const cacheDropTokens = Math.max(0, prevTotalPrompt - cur.cacheReadTokens);

    const significantDrop =
      cur.cacheReadTokens < prevTotalPrompt * dropRatioThreshold &&
      cacheDropTokens >= minDropTokens;

    const lowWarmHit =
      cacheHitPct !== null &&
      cacheHitPct < lowHitPctThreshold &&
      prevTotalPrompt >= minWarmPromptTokens &&
      cur.cacheReadTokens < prevTotalPrompt * 0.95;

    const isCacheBreak = significantDrop || lowWarmHit;
    const wastedTokens = isCacheBreak
      ? Math.min(cur.inputTokens, Math.max(0, expectedCacheableTokens - cur.cacheReadTokens))
      : 0;

    const invalidation = detectLocalInvalidations(prev, cur, {
      dbSteps,
      failedDbGenerations,
      transcriptData,
      seenDynamicTools,
    });

    for (const name of cur.tToolInfo.dynamicTools) {
      seenDynamicTools.add(name);
    }

    const isCleanTtlSample =
      gapMs !== null && prevTotalPrompt > 0 && !invalidation.hasAnyLocalInvalidation;

    let obs = null;
    if (gapMs !== null) {
      obs = {
        turnIndex: cur.turnIndex,
        stepIndex: cur.stepIndex,
        gapMs,
        survived: !isCacheBreak,
        timestampMs: cur.timestampMs,
        modelId: cur.modelId,
        modelFamily: cur.modelFamily,
        provider: cur.provider,
        isCleanTtlSample,
        cause: null,
      };
      sessionObservations.push(obs);
    }

    pass1Records.push({
      turn: cur,
      prev,
      cacheHitPct,
      gapMs,
      expectedCacheableTokens,
      cacheDropTokens,
      wastedTokens,
      isCacheBreak,
      invalidation,
      isCleanTtlSample,
      observation: obs,
    });
  }

  // TTL Estimation Step: group historical + current observations per modelFamily
  const allObservations = [...normalizedHistory, ...sessionObservations];
  const obsByFamily = new Map();
  const metaByFamily = new Map();

  for (const t of turns) {
    if (!obsByFamily.has(t.modelFamily)) {
      obsByFamily.set(t.modelFamily, []);
    }
    metaByFamily.set(t.modelFamily, {
      modelId: t.modelId,
      modelFamily: t.modelFamily,
      provider: t.provider,
    });
  }

  for (const obs of allObservations) {
    const fam = obs.modelFamily || 'unknown';
    if (!obsByFamily.has(fam)) {
      obsByFamily.set(fam, []);
    }
    obsByFamily.get(fam).push(obs);
    if (!metaByFamily.has(fam)) {
      metaByFamily.set(fam, {
        modelId: obs.modelId ?? null,
        modelFamily: fam,
        provider: obs.provider ?? null,
      });
    }
  }

  const perModelTtl = {};
  const ttlOptionsBase = {
    ...safeOpts,
    ...(typeof nowMs === 'number' && Number.isFinite(nowMs) ? { nowMs } : {}),
  };

  for (const [family, famObs] of obsByFamily.entries()) {
    const meta = metaByFamily.get(family) ?? { modelId: null, modelFamily: family, provider: null };
    perModelTtl[family] = estimateModelTtl(famObs, {
      ...ttlOptionsBase,
      modelId: meta.modelId,
      modelFamily: family,
      provider: meta.provider,
    });
  }

  // Pass 2: Final cause attribution, events, perTurn records, and summary aggregation
  const causesBreakdown = createEmptyCausesBreakdown();
  const events = [];
  const perTurn = [];

  let totalCacheReadTokens = 0;
  let totalFreshInputTokens = 0;
  let totalPromptTokens = 0;
  let totalWastedTokens = 0;
  let breakCount = 0;
  let avoidableBreakCount = 0;

  for (const rec of pass1Records) {
    const { turn: cur, prev, cacheHitPct, gapMs, expectedCacheableTokens, cacheDropTokens, wastedTokens, isCacheBreak, invalidation } = rec;

    totalCacheReadTokens += cur.cacheReadTokens;
    totalFreshInputTokens += cur.inputTokens;
    totalPromptTokens += cur.totalPromptTokens;

    const modelTtlEntry = perModelTtl[cur.modelFamily];
    const estimatedTtlMs =
      modelTtlEntry?.ttlMs ?? resolvePriorTtlMs(cur.modelFamily, cur.provider, safeOpts);

    let cause = null;
    let causeDetail = null;
    let routeVariantShifted = false;

    if (isCacheBreak && prev) {
      if (invalidation.structuralCause !== null) {
        cause = invalidation.structuralCause;
        causeDetail = invalidation.structuralDetail;
      } else if (gapMs !== null && gapMs >= estimatedTtlMs) {
        cause = CACHE_MISS_CAUSES.TTL_EXPIRED;
        causeDetail = `Idle gap ${formatDurationShort(gapMs)} exceeded estimated TTL ${formatDurationShort(estimatedTtlMs)}`;
      } else if (gapMs !== null && gapMs >= estimatedTtlMs * DEFAULT_WARM_RATIO_THRESHOLD) {
        cause = CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED;
        causeDetail = `Idle gap ${formatDurationShort(gapMs)} was in cooling zone (>=70% of estimated TTL ${formatDurationShort(estimatedTtlMs)})`;
      } else {
        cause = CACHE_MISS_CAUSES.CACHE_EVICTED;
        const routeCheck = detectRouteVariantShift(prev, cur);
        routeVariantShifted = routeCheck.shifted;
        if (routeCheck.shifted) {
          causeDetail = `Cache evicted after short gap ${formatDurationShort(gapMs)} with no local invalidation; ${routeCheck.detail}`;
        } else {
          causeDetail = `Cache evicted after short gap ${formatDurationShort(gapMs)} (<70% of estimated TTL ${formatDurationShort(estimatedTtlMs)}) with no local invalidation`;
        }
      }

      if (rec.observation) {
        rec.observation.cause = cause;
      }

      const isAvoidable = !NON_AVOIDABLE_CAUSES.has(cause);
      breakCount++;
      if (isAvoidable) avoidableBreakCount++;
      totalWastedTokens += wastedTokens;

      causesBreakdown[cause].count++;
      causesBreakdown[cause].wastedTokens += wastedTokens;

      events.push({
        turnIndex: cur.turnIndex,
        stepIndex: cur.stepIndex,
        timestampMs: cur.timestampMs,
        modelId: cur.modelId,
        modelFamily: cur.modelFamily,
        responseModel: cur.responseModel,
        prevModelId: prev.modelId,
        prevResponseModel: prev.responseModel,
        routeVariantShifted,
        gapMs,
        estimatedTtlMs,
        cacheHitPct,
        prevTotalPromptTokens: prev.totalPromptTokens,
        expectedCacheableTokens,
        cacheReadTokens: cur.cacheReadTokens,
        inputTokens: cur.inputTokens,
        cacheDropTokens,
        wastedTokens,
        cause,
        causeDetail,
        isAvoidable,
      });
    }

    perTurn.push({
      turnIndex: cur.turnIndex,
      stepIndex: cur.stepIndex,
      generationIdx: cur.generationIdx,
      source: cur.source,
      timestampMs: cur.timestampMs,
      modelId: cur.modelId,
      modelFamily: cur.modelFamily,
      provider: cur.provider,
      displayName: cur.displayName,
      responseModel: cur.responseModel,
      routeVariant: cur.routeVariant,
      inputTokens: cur.inputTokens,
      cacheReadTokens: cur.cacheReadTokens,
      outputTokens: cur.outputTokens,
      totalPromptTokens: cur.totalPromptTokens,
      cacheHitPct,
      gapMs,
      expectedCacheableTokens,
      cacheDropTokens,
      wastedTokens,
      isCacheBreak,
      cause,
      causeDetail,
      estimatedTtlMs: prev ? estimatedTtlMs : null,
      isCleanTtlSample: rec.isCleanTtlSample,
    });
  }

  for (const cause of ALL_CAUSE_VALUES) {
    causesBreakdown[cause].sharePct =
      breakCount > 0 ? roundTo((causesBreakdown[cause].count / breakCount) * 100, 1) : 0;
  }

  const totalMeasuredTurns = perTurn.length;
  const overallHitPct =
    totalPromptTokens > 0 ? roundTo((totalCacheReadTokens / totalPromptTokens) * 100, 1) : null;
  const totalSavedTokens = totalCacheReadTokens;

  let cacheEfficiencyScore = null;
  if (totalMeasuredTurns === 1 && overallHitPct !== null) {
    cacheEfficiencyScore = overallHitPct;
  } else if (totalMeasuredTurns > 1 && overallHitPct !== null) {
    const transitions = totalMeasuredTurns - 1;
    const retentionPct = Math.max(0, (1 - avoidableBreakCount / transitions) * 100);
    cacheEfficiencyScore = roundTo(
      Math.max(0, Math.min(100, overallHitPct * 0.7 + retentionPct * 0.3)),
      1,
    );
  }

  const survivalCurve = buildSurvivalCurve(allObservations, safeOpts);

  const lastTurn = perTurn.length > 0 ? perTurn[perTurn.length - 1] : null;
  const activeTtlMs = lastTurn
    ? (perModelTtl[lastTurn.modelFamily]?.ttlMs ??
      resolvePriorTtlMs(lastTurn.modelFamily, lastTurn.provider, safeOpts))
    : resolvePriorTtlMs(null, null, safeOpts);

  const warmthNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const warmth = computeCacheWarmth({
    lastTurnTimestampMs: lastTurn?.timestampMs ?? null,
    ttlMs: activeTtlMs,
    nowMs: warmthNowMs,
  });

  return {
    summary: {
      totalMeasuredTurns,
      overallHitPct,
      totalCacheReadTokens,
      totalFreshInputTokens,
      totalPromptTokens,
      totalSavedTokens,
      totalWastedTokens,
      breakCount,
      avoidableBreakCount,
      cacheEfficiencyScore,
    },
    causesBreakdown,
    events,
    perTurn,
    perModelTtl,
    survivalCurve,
    warmth,
    observations: sessionObservations,
  };
}
