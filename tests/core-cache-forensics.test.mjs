import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  CACHE_MISS_CAUSES,
  DEFAULT_TTL_PRIORS_MS,
  SURVIVAL_BUCKETS,
  analyzeCacheForensics,
  buildSurvivalCurve,
  computeCacheWarmth,
  estimateModelTtl,
} from '../src/core/cache-forensics.mjs';
import { readConversationDb } from '../src/core/sqlite-reader.mjs';
import { readTranscript } from '../src/core/transcript-reader.mjs';
import {
  createSyntheticConversationDb,
  createSyntheticTranscript,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const BASE_TIME_MS = Date.UTC(2026, 2, 10, 12, 0, 0);

function quoteArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = JSON.stringify(v);
  }
  return out;
}

/**
 * Helper to create a synthetic transcript-like object for fast deterministic unit tests.
 */
function makeTranscriptTimeline(turns, extras = {}) {
  return {
    turns: turns.map((t, idx) => {
      const inputTokens = t.inputTokens ?? 2_000;
      const cacheReadTokens = t.cacheReadTokens ?? 18_000;
      const outputTokens = t.outputTokens ?? 400;
      const measuredContextTokens = inputTokens + cacheReadTokens;
      return {
        turnIndex: t.turnIndex ?? idx,
        stepIndex: t.stepIndex ?? idx * 2 + 1,
        timestampMs: t.timestampMs ?? BASE_TIME_MS + idx * 15_000,
        model: t.model ?? 'gemini-4-neon-high',
        responseModel: t.responseModel ?? null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        measuredContextTokens,
        isMeasured: t.isMeasured ?? measuredContextTokens > 0,
        toolCalls: t.toolCalls ?? [],
        hasSkillLoad: t.hasSkillLoad ?? false,
        loadedSkills: t.loadedSkills ?? [],
        planModeTransition: t.planModeTransition ?? null,
        hadErrorSincePrevTurn: t.hadErrorSincePrevTurn ?? false,
        hadSystemMessageSincePrevTurn: t.hadSystemMessageSincePrevTurn ?? false,
        hadRewindSincePrevTurn: t.hadRewindSincePrevTurn ?? false,
        toolSetSignature: t.toolSetSignature ?? '',
        ...(t.declaredToolSetSignature !== undefined
          ? { declaredToolSetSignature: t.declaredToolSetSignature }
          : {}),
      };
    }),
    checkpoints: extras.checkpoints ?? [],
    rewindEvents: extras.rewindEvents ?? [],
    skillLoads: extras.skillLoads ?? [],
    planModeEvents: extras.planModeEvents ?? [],
    systemMessages: extras.systemMessages ?? [],
    errorEvents: extras.errorEvents ?? [],
  };
}

/**
 * Helper to generate synthetic survival observations around a true TTL.
 */
function generateSyntheticTtlDataset({
  trueTtlMs,
  baseTimestampMs = BASE_TIME_MS,
  modelFamily = 'gemini-4-neon',
  hitsGapsMs,
  missGapsMs,
}) {
  const obs = [];
  const defaultHits =
    hitsGapsMs ??
    [0.15, 0.25, 0.4, 0.55, 0.65, 0.75, 0.82, 0.88, 0.92, 0.95].map((f) => Math.round(trueTtlMs * f));
  const defaultMisses =
    missGapsMs ??
    [1.05, 1.08, 1.12, 1.2, 1.3, 1.45, 1.65, 1.9, 2.2, 2.6].map((f) => Math.round(trueTtlMs * f));

  defaultHits.forEach((gapMs, idx) => {
    obs.push({
      gapMs,
      survived: true,
      timestampMs: baseTimestampMs + idx * 10_000,
      modelFamily,
      isCleanTtlSample: true,
    });
  });
  defaultMisses.forEach((gapMs, idx) => {
    obs.push({
      gapMs,
      survived: false,
      timestampMs: baseTimestampMs + (defaultHits.length + idx) * 10_000,
      modelFamily,
      isCleanTtlSample: true,
    });
  });
  return obs;
}

describe('cache-forensics constants', () => {
  it('exports frozen CACHE_MISS_CAUSES covering all 11 required causes', () => {
    assert.ok(Object.isFrozen(CACHE_MISS_CAUSES));
    const expected = [
      'rewind',
      'skill',
      'tools',
      'plan_mode',
      'system_message',
      'error',
      'ttl_expired',
      'likely_ttl_expired',
      'cache_evicted',
      'compaction',
      'model_switch',
    ];
    assert.deepEqual(Object.values(CACHE_MISS_CAUSES).sort(), expected.sort());
  });

  it('exports exact 8 frozen SURVIVAL_BUCKETS', () => {
    assert.ok(Object.isFrozen(SURVIVAL_BUCKETS));
    assert.equal(SURVIVAL_BUCKETS.length, 8);
    assert.deepEqual(
      SURVIVAL_BUCKETS.map((b) => [b.label, b.minMs, b.maxMs]),
      [
        ['0-1m', 0, 60_000],
        ['1-2m', 60_000, 120_000],
        ['2-3m', 120_000, 180_000],
        ['3-5m', 180_000, 300_000],
        ['5-7m', 300_000, 420_000],
        ['7-10m', 420_000, 600_000],
        ['10-15m', 600_000, 900_000],
        ['>15m', 900_000, Infinity],
      ],
    );
  });

  it('exports frozen DEFAULT_TTL_PRIORS_MS with provider/family defaults', () => {
    assert.ok(Object.isFrozen(DEFAULT_TTL_PRIORS_MS));
    assert.equal(DEFAULT_TTL_PRIORS_MS.gemini, 300_000);
    assert.equal(DEFAULT_TTL_PRIORS_MS.claude, 300_000);
    assert.equal(DEFAULT_TTL_PRIORS_MS.openai, 300_000);
    assert.equal(DEFAULT_TTL_PRIORS_MS.default, 300_000);
  });
});

describe('computeCacheWarmth', () => {
  it('returns warm, cooling, expired, and unknown at exact boundaries', () => {
    const ttlMs = 300_000;
    const t0 = BASE_TIME_MS;

    // Warm: 0ms elapsed
    const warmStart = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 });
    assert.equal(warmStart.status, 'warm');
    assert.equal(warmStart.elapsedMs, 0);
    assert.equal(warmStart.remainingMs, 300_000);
    assert.equal(warmStart.warmthPct, 100);

    // Warm: just under 70% (209,999ms)
    const warmEdge = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 + 209_999 });
    assert.equal(warmEdge.status, 'warm');
    assert.equal(warmEdge.remainingMs, 90_001);

    // Cooling: exact 70% boundary (210,000ms)
    const coolingEdge = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 + 210_000 });
    assert.equal(coolingEdge.status, 'cooling');
    assert.equal(coolingEdge.elapsedMs, 210_000);
    assert.equal(coolingEdge.remainingMs, 90_000);
    assert.equal(coolingEdge.warmthPct, 30);

    // Cooling: just under 100% (299,999ms)
    const coolingLate = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 + 299_999 });
    assert.equal(coolingLate.status, 'cooling');
    assert.equal(coolingLate.remainingMs, 1);

    // Expired: exact 100% boundary (300,000ms)
    const expiredEdge = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 + 300_000 });
    assert.equal(expiredEdge.status, 'expired');
    assert.equal(expiredEdge.remainingMs, 0);
    assert.equal(expiredEdge.warmthPct, 0);

    // Expired: well past TTL
    const expiredLate = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs, nowMs: t0 + 900_000 });
    assert.equal(expiredLate.status, 'expired');
    assert.equal(expiredLate.elapsedMs, 900_000);
    assert.equal(expiredLate.remainingMs, 0);
    assert.equal(expiredLate.warmthPct, 0);

    // Unknown: missing timestamp or invalid TTL
    const unknownNoTs = computeCacheWarmth({ lastTurnTimestampMs: null, ttlMs, nowMs: t0 });
    assert.equal(unknownNoTs.status, 'unknown');
    assert.equal(unknownNoTs.elapsedMs, null);
    assert.equal(unknownNoTs.remainingMs, null);
    assert.equal(unknownNoTs.warmthPct, null);

    const unknownBadTtl = computeCacheWarmth({ lastTurnTimestampMs: t0, ttlMs: 0, nowMs: t0 + 5_000 });
    assert.equal(unknownBadTtl.status, 'unknown');
    assert.equal(unknownBadTtl.ttlMs, null);

    // Clock skew (nowMs < lastTurnTimestampMs) clamps safely to warm 100%
    const skewed = computeCacheWarmth({ lastTurnTimestampMs: t0 + 5_000, ttlMs, nowMs: t0 });
    assert.equal(skewed.status, 'warm');
    assert.equal(skewed.elapsedMs, 0);
    assert.equal(skewed.warmthPct, 100);
  });
});

describe('buildSurvivalCurve', () => {
  it('places boundary values into exact [minMs, maxMs) buckets and rounds percentages', () => {
    const observations = [
      // 0-1m: 2 hits, 0 misses -> 100%
      { gapMs: 0, survived: true, isCleanTtlSample: true },
      { gapMs: 59_999, survived: true, isCleanTtlSample: true },
      // 1-2m: 1 hit, 1 miss -> 50%
      { gapMs: 60_000, survived: true, isCleanTtlSample: true },
      { gapMs: 119_999, survived: false, isCleanTtlSample: true },
      // 2-3m: 2 hits, 1 miss -> 66.7%
      { gapMs: 120_000, survived: true, isCleanTtlSample: true },
      { gapMs: 150_000, survived: true, isCleanTtlSample: true },
      { gapMs: 179_999, survived: false, isCleanTtlSample: true },
      // 3-5m: 1 hit, 0 misses -> 100%
      { gapMs: 180_000, survived: true, isCleanTtlSample: true },
      // 5-7m: 0 hits, 2 misses -> 0%
      { gapMs: 300_000, survived: false, isCleanTtlSample: true },
      { gapMs: 419_999, survived: false, isCleanTtlSample: true },
      // 7-10m: empty -> null
      // 10-15m: 1 miss -> 0%
      { gapMs: 600_000, survived: false, isCleanTtlSample: true },
      // >15m: 2 misses -> 0%
      { gapMs: 900_000, survived: false, isCleanTtlSample: true },
      { gapMs: 3_600_000, survived: false, isCleanTtlSample: true },
      // Dirty sample in 0-1m (must be excluded by default!)
      { gapMs: 10_000, survived: false, isCleanTtlSample: false, cause: CACHE_MISS_CAUSES.SKILL },
    ];

    const curve = buildSurvivalCurve(observations);
    assert.equal(curve.length, 8);

    assert.deepEqual(curve[0], {
      label: '0-1m',
      minMs: 0,
      maxMs: 60_000,
      hits: 2,
      misses: 0,
      total: 2,
      survivalRatePct: 100,
    });
    assert.equal(curve[1].label, '1-2m');
    assert.equal(curve[1].total, 2);
    assert.equal(curve[1].survivalRatePct, 50);

    assert.equal(curve[2].label, '2-3m');
    assert.equal(curve[2].total, 3);
    assert.equal(curve[2].survivalRatePct, 66.7);

    assert.equal(curve[3].label, '3-5m');
    assert.equal(curve[3].total, 1);
    assert.equal(curve[3].survivalRatePct, 100);

    assert.equal(curve[4].label, '5-7m');
    assert.equal(curve[4].misses, 2);
    assert.equal(curve[4].survivalRatePct, 0);

    assert.equal(curve[5].label, '7-10m');
    assert.equal(curve[5].total, 0);
    assert.equal(curve[5].survivalRatePct, null);

    assert.equal(curve[6].label, '10-15m');
    assert.equal(curve[6].total, 1);
    assert.equal(curve[6].survivalRatePct, 0);

    assert.equal(curve[7].label, '>15m');
    assert.equal(curve[7].total, 2);
    assert.equal(curve[7].survivalRatePct, 0);

    // includeAll: true includes the dirty sample in 0-1m
    const curveAll = buildSurvivalCurve(observations, { includeAll: true });
    assert.equal(curveAll[0].total, 3);
    assert.equal(curveAll[0].misses, 1);
    assert.equal(curveAll[0].survivalRatePct, 66.7);
  });
});

describe('estimateModelTtl adaptive MLE', () => {
  it('falls back to prior on empty or small/one-sided datasets', () => {
    const empty = estimateModelTtl([], { modelFamily: 'gemini-4-neon' });
    assert.equal(empty.ttlMs, 300_000);
    assert.equal(empty.confidence, 'prior');
    assert.equal(empty.sampleCount, 0);
    assert.equal(empty.effectiveSamples, 0);
    assert.equal(empty.logLikelihood, 0);
    assert.equal(empty.priorTtlMs, 300_000);

    // Single eviction at 25s must NOT collapse the 300s prior
    const singleEviction = estimateModelTtl(
      [{ gapMs: 25_000, survived: false, timestampMs: BASE_TIME_MS, isCleanTtlSample: true }],
      { modelFamily: 'gemini-4-neon' },
    );
    assert.equal(singleEviction.confidence, 'prior');
    assert.equal(singleEviction.ttlMs, 300_000);

    // Small bracketed sample (3 samples) stays confidence:'prior' and smoothly regularizes
    const smallBracketed = estimateModelTtl(
      [
        { gapMs: 120_000, survived: true, timestampMs: BASE_TIME_MS, isCleanTtlSample: true },
        { gapMs: 150_000, survived: true, timestampMs: BASE_TIME_MS + 1_000, isCleanTtlSample: true },
        { gapMs: 200_000, survived: false, timestampMs: BASE_TIME_MS + 2_000, isCleanTtlSample: true },
      ],
      { modelFamily: 'gemini-4-neon' },
    );
    assert.equal(smallBracketed.confidence, 'prior');
    assert.ok(smallBracketed.ttlMs < 300_000 && smallBracketed.ttlMs > 180_000);
  });

  it('converges sharply near 180s on a synthetic 3-minute TTL dataset', () => {
    const obs = generateSyntheticTtlDataset({
      trueTtlMs: 180_000,
      modelFamily: 'gemini-4-neon',
    });
    const res = estimateModelTtl(obs, { modelFamily: 'gemini-4-neon' });
    assert.equal(res.confidence, 'learned');
    assert.equal(res.sampleCount, obs.length);
    assert.ok(
      Math.abs(res.ttlMs - 180_000) <= 15_000,
      `Expected TTL near 180_000ms, got ${res.ttlMs}ms`,
    );
    assert.ok(Number.isFinite(res.logLikelihood) && res.logLikelihood < 0);
  });

  it('converges sharply near 480s on a synthetic 8-minute TTL dataset', () => {
    const obs = generateSyntheticTtlDataset({
      trueTtlMs: 480_000,
      modelFamily: 'claude-opus-5-5',
    });
    const res = estimateModelTtl(obs, { modelFamily: 'claude-opus-5-5' });
    assert.equal(res.confidence, 'learned');
    assert.equal(res.sampleCount, obs.length);
    assert.ok(
      Math.abs(res.ttlMs - 480_000) <= 25_000,
      `Expected TTL near 480_000ms, got ${res.ttlMs}ms`,
    );
  });

  it('weights recent observations much higher than exponentially decayed old observations', () => {
    const oldTimeMs = BASE_TIME_MS - 60 * 86_400_000; // 60 days old (~4.3 half-lives -> weight ~0.05)
    const oldObs = generateSyntheticTtlDataset({
      trueTtlMs: 180_000,
      baseTimestampMs: oldTimeMs,
      modelFamily: 'gemini-4-neon',
    });
    const recentObs = generateSyntheticTtlDataset({
      trueTtlMs: 480_000,
      baseTimestampMs: BASE_TIME_MS,
      modelFamily: 'gemini-4-neon',
    });

    const combined = [...oldObs, ...recentObs];
    const res = estimateModelTtl(combined, {
      modelFamily: 'gemini-4-neon',
      nowMs: BASE_TIME_MS + 600_000,
      halfLifeDays: 14,
    });

    assert.equal(res.confidence, 'learned');
    assert.equal(res.sampleCount, combined.length);
    // Effective samples should reflect decay of the 20 old samples (~1.0) + 20 recent (~20.0)
    assert.ok(res.effectiveSamples < combined.length - 15);
    assert.ok(
      Math.abs(res.ttlMs - 480_000) <= 30_000,
      `Expected recent 8m TTL (~480_000ms) to outweigh decayed 3m TTL, got ${res.ttlMs}ms`,
    );
  });

  it('honors manual override over learned TTL (by model ID or family)', () => {
    const obs = generateSyntheticTtlDataset({
      trueTtlMs: 180_000,
      modelFamily: 'gemini-4-neon',
    });

    const byFamily = estimateModelTtl(obs, {
      modelFamily: 'gemini-4-neon',
      ttlOverridesMs: { 'gemini-4-neon': 600_000 },
    });
    assert.equal(byFamily.confidence, 'override');
    assert.equal(byFamily.ttlMs, 600_000);

    const byModelId = estimateModelTtl(obs, {
      modelId: 'gemini-4-neon-high',
      modelFamily: 'gemini-4-neon',
      ttlOverridesMs: { 'gemini-4-neon-high': 420_000, 'gemini-4-neon': 600_000 },
    });
    assert.equal(byModelId.confidence, 'override');
    assert.equal(byModelId.ttlMs, 420_000);
  });

  it('excludes non-TTL breaks (skill, rewind, compaction, etc.) from TTL learning', () => {
    const cleanEightMin = generateSyntheticTtlDataset({
      trueTtlMs: 480_000,
      modelFamily: 'gemini-4-neon',
    });
    // Inject 40 noisy short-gap misses caused by skill/rewind with isCleanTtlSample: false
    const dirtyShortMisses = Array.from({ length: 40 }, (_, i) => ({
      gapMs: 15_000 + i * 500,
      survived: false,
      timestampMs: BASE_TIME_MS + i * 1_000,
      modelFamily: 'gemini-4-neon',
      isCleanTtlSample: false,
      cause: i % 2 === 0 ? CACHE_MISS_CAUSES.SKILL : CACHE_MISS_CAUSES.REWIND,
    }));

    const res = estimateModelTtl([...cleanEightMin, ...dirtyShortMisses], {
      modelFamily: 'gemini-4-neon',
    });
    assert.equal(res.confidence, 'learned');
    assert.equal(res.sampleCount, cleanEightMin.length);
    assert.ok(
      Math.abs(res.ttlMs - 480_000) <= 25_000,
      `Dirty skill/rewind samples polluted TTL: got ${res.ttlMs}ms`,
    );

    // Also test exclusion via cause field alone even when isCleanTtlSample is omitted
    const onlyDirtyByCause = Array.from({ length: 15 }, (_, i) => ({
      gapMs: 20_000,
      survived: false,
      timestampMs: BASE_TIME_MS + i * 1_000,
      modelFamily: 'gemini-4-neon',
      cause: CACHE_MISS_CAUSES.REWIND,
    }));
    const resDirtyOnly = estimateModelTtl(onlyDirtyByCause, { modelFamily: 'gemini-4-neon' });
    assert.equal(resDirtyOnly.sampleCount, 0);
    assert.equal(resDirtyOnly.confidence, 'prior');
    assert.equal(resDirtyOnly.ttlMs, 300_000);
  });
});

describe('analyzeCacheForensics root-cause attribution (all 11 causes)', () => {
  it('1. attributes compaction on checkpoint between turns (non-avoidable)', () => {
    const transcriptData = makeTranscriptTimeline(
      [
        { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 48_000 },
        { stepIndex: 5, timestampMs: BASE_TIME_MS + 20_000, inputTokens: 4_000, cacheReadTokens: 12_000 },
      ],
      {
        checkpoints: [
          {
            stepIndex: 3,
            type: 'CHECKPOINT',
            status: 'DONE',
            timestampMs: BASE_TIME_MS + 10_000,
          },
        ],
      },
    );

    const res = analyzeCacheForensics({ transcriptData, nowMs: BASE_TIME_MS + 30_000 });
    assert.equal(res.summary.breakCount, 1);
    assert.equal(res.summary.avoidableBreakCount, 0);
    assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.COMPACTION);
    assert.equal(res.events[0].isAvoidable, false);
    assert.equal(res.causesBreakdown.compaction.count, 1);
    // Wasted tokens bounded by actual fresh inputTokens (4,000), not 38,000 drop
    assert.equal(res.events[0].wastedTokens, 4_000);
    assert.equal(res.observations[0].isCleanTtlSample, false);
  });

  it('2. attributes model_switch on normalized model change (non-avoidable)', () => {
    const transcriptData = makeTranscriptTimeline([
      {
        stepIndex: 1,
        timestampMs: BASE_TIME_MS,
        model: 'gemini-4-neon-high',
        inputTokens: 2_000,
        cacheReadTokens: 28_000,
      },
      {
        stepIndex: 3,
        timestampMs: BASE_TIME_MS + 10_000,
        model: 'claude-opus-5-5-high',
        inputTokens: 31_000,
        cacheReadTokens: 0,
      },
    ]);

    const res = analyzeCacheForensics({ transcriptData, nowMs: BASE_TIME_MS + 20_000 });
    assert.equal(res.summary.breakCount, 1);
    assert.equal(res.summary.avoidableBreakCount, 0);
    assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.MODEL_SWITCH);
    assert.equal(res.events[0].prevModelId, 'gemini-4-neon-high');
    assert.equal(res.events[0].modelId, 'claude-opus-5-5-high');
    assert.equal(res.observations[0].isCleanTtlSample, false);
  });

  it('3. attributes rewind from real streamed transcript.jsonl with rewind', async () => {
    const tmp = createTempDir('agy-cf-rewind-');
    try {
      const tPath = path.join(tmp, 'transcript.jsonl');
      createSyntheticTranscript(tPath, {
        baseTimeMs: BASE_TIME_MS,
        records: [
          {
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS).toISOString(),
            content: 'Start task',
          },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 1_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 2_000,
            cache_read_tokens: 28_000,
            output_tokens: 300,
            tool_calls: [],
          },
          // Discarded branch
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 5_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 1_000,
            cache_read_tokens: 30_000,
            output_tokens: 100,
            tool_calls: [],
          },
          // Rewind back to step_index 2 -> cache breaks!
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 12_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 26_000,
            cache_read_tokens: 4_000,
            output_tokens: 250,
            tool_calls: [],
          },
        ],
      });

      const transcriptData = await readTranscript(tPath);
      const res = analyzeCacheForensics({ transcriptData, nowMs: BASE_TIME_MS + 20_000 });
      assert.equal(res.summary.totalMeasuredTurns, 2);
      assert.equal(res.summary.breakCount, 1);
      assert.equal(res.summary.avoidableBreakCount, 1);
      assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.REWIND);
      assert.equal(res.causesBreakdown.rewind.count, 1);
      assert.equal(res.observations[0].isCleanTtlSample, false);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('4. attributes skill load from real transcript SKILL.md read', async () => {
    const tmp = createTempDir('agy-cf-skill-');
    try {
      const tPath = path.join(tmp, 'transcript.jsonl');
      createSyntheticTranscript(tPath, {
        baseTimeMs: BASE_TIME_MS,
        records: [
          {
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS).toISOString(),
            content: 'Audit workspace',
          },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 1_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 2_000,
            cache_read_tokens: 28_000,
            output_tokens: 300,
            tool_calls: [
              {
                name: 'read_file',
                args: quoteArgs({ Path: '/workspace/synthetic-project/.agents/skills/audit/SKILL.md' }),
              },
            ],
          },
          {
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 2_000).toISOString(),
            content: '# Audit Skill\nFollow checklist.',
          },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 10_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 25_000,
            cache_read_tokens: 6_000,
            output_tokens: 200,
            tool_calls: [],
          },
        ],
      });

      const transcriptData = await readTranscript(tPath);
      const res = analyzeCacheForensics({ transcriptData, nowMs: BASE_TIME_MS + 20_000 });
      assert.equal(res.summary.breakCount, 1);
      assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.SKILL);
      assert.match(res.events[0].causeDetail, /audit/i);
      assert.equal(res.observations[0].isCleanTtlSample, false);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('5. attributes tools on DB declared tool breakdown change & transcript MCP/signature change, without false positives on core built-ins', () => {
    // (a) Transcript MCP tool introduction
    const transcriptMcp = makeTranscriptTimeline([
      {
        stepIndex: 1,
        timestampMs: BASE_TIME_MS,
        inputTokens: 2_000,
        cacheReadTokens: 28_000,
        toolCalls: [{ name: 'read_file' }],
        toolSetSignature: 'read_file',
      },
      {
        stepIndex: 3,
        timestampMs: BASE_TIME_MS + 10_000,
        inputTokens: 24_000,
        cacheReadTokens: 6_000,
        toolCalls: [{ name: 'mcp__synthetic__query' }],
        toolSetSignature: 'mcp__synthetic__query',
      },
    ]);
    const resMcp = analyzeCacheForensics({ transcriptData: transcriptMcp });
    assert.equal(resMcp.events.length, 1);
    assert.equal(resMcp.events[0].cause, CACHE_MISS_CAUSES.TOOLS);

    // (b) Explicit toolSetSignature change (declared signature without matching toolCalls)
    const transcriptExplicitSig = makeTranscriptTimeline([
      {
        stepIndex: 1,
        timestampMs: BASE_TIME_MS,
        inputTokens: 2_000,
        cacheReadTokens: 28_000,
        toolSetSignature: 'read_file,write_file',
      },
      {
        stepIndex: 3,
        timestampMs: BASE_TIME_MS + 10_000,
        inputTokens: 24_000,
        cacheReadTokens: 6_000,
        toolSetSignature: 'edit_file,read_file,write_file',
      },
    ]);
    const resExplicit = analyzeCacheForensics({ transcriptData: transcriptExplicitSig });
    assert.equal(resExplicit.events.length, 1);
    assert.equal(resExplicit.events[0].cause, CACHE_MISS_CAUSES.TOOLS);

    // (c) DB contextWindow.groups Tools / Mcp Tools mutation
    const tmp = createTempDir('agy-cf-tools-db-');
    try {
      const dbPath = path.join(tmp, 'tools.db');
      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            inputTokens: 2_000,
            cacheReadTokens: 28_000,
            tokenBreakdown: {
              groups: [
                {
                  name: 'Tools',
                  tokenType: 2,
                  tokenSource: 1,
                  numTokens: 5_000,
                  children: [{ label: 'read_file', numTokens: 5_000 }],
                },
              ],
              totalTokens: 30_000,
            },
          },
          {
            idx: 1,
            stepIndices: [3],
            inputTokens: 27_000,
            cacheReadTokens: 4_000,
            tokenBreakdown: {
              groups: [
                {
                  name: 'Tools',
                  tokenType: 2,
                  tokenSource: 1,
                  numTokens: 5_000,
                  children: [{ label: 'read_file', numTokens: 5_000 }],
                },
                {
                  name: 'Mcp Tools',
                  tokenType: 4,
                  tokenSource: 2,
                  numTokens: 2_500,
                  children: [{ label: 'mcp__new_server__search', numTokens: 2_500 }],
                },
              ],
              totalTokens: 31_000,
            },
          },
        ],
        steps: [
          { idx: 1, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS },
          { idx: 3, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 10_000 },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const resDb = analyzeCacheForensics({ dbData, nowMs: BASE_TIME_MS + 20_000 });
      assert.equal(resDb.events.length, 1);
      assert.equal(resDb.events[0].cause, CACHE_MISS_CAUSES.TOOLS);
    } finally {
      removeTempDir(tmp);
    }

    // (d) Normal built-in tool change (read_file -> edit_file) after 6 minutes must be ttl_expired, NOT tools!
    const transcriptNormal = makeTranscriptTimeline([
      {
        stepIndex: 1,
        timestampMs: BASE_TIME_MS,
        inputTokens: 2_000,
        cacheReadTokens: 28_000,
        toolCalls: [{ name: 'read_file' }],
        toolSetSignature: 'read_file',
      },
      {
        stepIndex: 3,
        timestampMs: BASE_TIME_MS + 360_000,
        inputTokens: 29_000,
        cacheReadTokens: 1_000,
        toolCalls: [{ name: 'edit_file' }],
        toolSetSignature: 'edit_file',
      },
    ]);
    const resNormal = analyzeCacheForensics({ transcriptData: transcriptNormal });
    assert.equal(resNormal.events.length, 1);
    assert.equal(resNormal.events[0].cause, CACHE_MISS_CAUSES.TTL_EXPIRED);

    // (e) Following an MCP tool turn with a plain no-tool turn after 6m must be ttl_expired (not tools!)
    const transcriptAfterMcp = makeTranscriptTimeline([
      {
        stepIndex: 1,
        timestampMs: BASE_TIME_MS,
        inputTokens: 2_000,
        cacheReadTokens: 28_000,
        toolCalls: [{ name: 'mcp__synthetic__query' }],
        toolSetSignature: 'mcp__synthetic__query',
      },
      {
        stepIndex: 3,
        timestampMs: BASE_TIME_MS + 360_000,
        inputTokens: 29_000,
        cacheReadTokens: 1_000,
        toolCalls: [],
        toolSetSignature: '',
      },
      {
        stepIndex: 5,
        timestampMs: BASE_TIME_MS + 375_000,
        inputTokens: 28_000,
        cacheReadTokens: 2_000,
        toolCalls: [{ name: 'mcp__synthetic__query' }],
        toolSetSignature: 'mcp__synthetic__query',
      },
    ]);
    const resAfterMcp = analyzeCacheForensics({ transcriptData: transcriptAfterMcp });
    assert.equal(resAfterMcp.events.length, 2);
    assert.equal(resAfterMcp.events[0].cause, CACHE_MISS_CAUSES.TTL_EXPIRED);
    // Repeated call to already-seen MCP tool at short gap is cache_evicted, not tools
    assert.equal(resAfterMcp.events[1].cause, CACHE_MISS_CAUSES.CACHE_EVICTED);
  });

  it('6. attributes plan_mode on enter_plan_mode/exit_plan_mode and plan system notices', async () => {
    const tmp = createTempDir('agy-cf-plan-');
    try {
      const tPath = path.join(tmp, 'transcript.jsonl');
      createSyntheticTranscript(tPath, {
        baseTimeMs: BASE_TIME_MS,
        records: [
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 2_000,
            cache_read_tokens: 28_000,
            output_tokens: 300,
            tool_calls: [
              { name: 'enter_plan_mode', args: quoteArgs({ Reason: 'Plan architecture' }) },
            ],
          },
          {
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 2_000).toISOString(),
            content: 'Entered plan mode.',
          },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 10_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 26_000,
            cache_read_tokens: 5_000,
            output_tokens: 400,
            tool_calls: [],
          },
        ],
      });

      const transcriptData = await readTranscript(tPath);
      const res = analyzeCacheForensics({ transcriptData });
      assert.equal(res.events.length, 1);
      assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.PLAN_MODE);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('7. attributes system_message injected between turns (transcript and DB-only)', () => {
    const transcriptData = makeTranscriptTimeline(
      [
        { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 28_000 },
        {
          stepIndex: 4,
          timestampMs: BASE_TIME_MS + 15_000,
          inputTokens: 25_000,
          cacheReadTokens: 5_000,
          hadSystemMessageSincePrevTurn: true,
        },
      ],
      {
        systemMessages: [
          { stepIndex: 3, timestampMs: BASE_TIME_MS + 8_000, chars: 240, isPlanNotice: false },
        ],
      },
    );
    const resT = analyzeCacheForensics({ transcriptData });
    assert.equal(resT.events.length, 1);
    assert.equal(resT.events[0].cause, CACHE_MISS_CAUSES.SYSTEM_MESSAGE);

    // DB-only system message (stepType 101)
    const tmp = createTempDir('agy-cf-sysmsg-db-');
    try {
      const dbPath = path.join(tmp, 'sysmsg.db');
      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 2_000, cacheReadTokens: 28_000 },
          { idx: 1, stepIndices: [3], inputTokens: 26_000, cacheReadTokens: 4_000 },
        ],
        steps: [
          { idx: 1, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS },
          { idx: 2, stepType: 101, status: 3, createdAtMs: BASE_TIME_MS + 5_000, message: 'Background notice' },
          { idx: 3, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 12_000 },
        ],
      });
      const dbData = readConversationDb(dbPath);
      const resDb = analyzeCacheForensics({ dbData });
      assert.equal(resDb.events.length, 1);
      assert.equal(resDb.events[0].cause, CACHE_MISS_CAUSES.SYSTEM_MESSAGE);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('8. attributes error on error step, generation error, or retry failure, without bleeding prior retry forward', () => {
    const tmp = createTempDir('agy-cf-err-db-');
    try {
      const dbPath = path.join(tmp, 'err.db');
      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 2_000, cacheReadTokens: 28_000 },
          // Turn 1: cache breaks AND had a retry failure -> attributed to 'error'
          {
            idx: 1,
            stepIndices: [3],
            inputTokens: 27_000,
            cacheReadTokens: 3_000,
            retryCount: 1,
            retryInfos: [{ error: 'UNAVAILABLE', reasonCode: 503, retryDelayMs: 1_000 }],
          },
          // Turn 2: 7 minutes later, NO error on turn 2 -> must attribute to 'ttl_expired', NOT 'error'!
          {
            idx: 2,
            stepIndices: [5],
            inputTokens: 29_000,
            cacheReadTokens: 1_000,
          },
        ],
        steps: [
          { idx: 1, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS },
          { idx: 3, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 15_000 },
          { idx: 5, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 15_000 + 420_000 },
        ],
      });
      const dbData = readConversationDb(dbPath);
      const res = analyzeCacheForensics({ dbData });
      assert.equal(res.events.length, 2);
      assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.ERROR);
      assert.equal(res.events[1].cause, CACHE_MISS_CAUSES.TTL_EXPIRED);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('9. attributes ttl_expired when gapMs >= estimatedTtlMs', () => {
    const transcriptData = makeTranscriptTimeline([
      { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 28_000 },
      { stepIndex: 3, timestampMs: BASE_TIME_MS + 305_000, inputTokens: 30_000, cacheReadTokens: 0 },
    ]);
    const res = analyzeCacheForensics({ transcriptData });
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].cause, CACHE_MISS_CAUSES.TTL_EXPIRED);
    assert.equal(res.events[0].gapMs, 305_000);
    assert.equal(res.observations[0].isCleanTtlSample, true);
  });

  it('10. attributes likely_ttl_expired when 0.70 * TTL <= gapMs < TTL (and respects learned 8m TTL)', () => {
    // Against default 300s prior: 240s = 80% -> likely_ttl_expired
    const tDefault = makeTranscriptTimeline([
      { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 28_000 },
      { stepIndex: 3, timestampMs: BASE_TIME_MS + 240_000, inputTokens: 28_000, cacheReadTokens: 2_000 },
    ]);
    const resDefault = analyzeCacheForensics({ transcriptData: tDefault });
    assert.equal(resDefault.events.length, 1);
    assert.equal(resDefault.events[0].cause, CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED);

    // With learned 8-minute (480s) historical TTL: 360s (6m) is 75% -> likely_ttl_expired!
    const history8m = generateSyntheticTtlDataset({
      trueTtlMs: 480_000,
      modelFamily: 'gemini-4-neon',
    });
    const tSixMin = makeTranscriptTimeline([
      { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 28_000 },
      { stepIndex: 3, timestampMs: BASE_TIME_MS + 360_000, inputTokens: 29_000, cacheReadTokens: 1_000 },
    ]);
    const resLearned = analyzeCacheForensics({
      transcriptData: tSixMin,
      historicalObservations: history8m,
    });
    assert.equal(resLearned.perModelTtl['gemini-4-neon'].confidence, 'learned');
    assert.equal(resLearned.events[0].cause, CACHE_MISS_CAUSES.LIKELY_TTL_EXPIRED);
  });

  it('11. attributes cache_evicted on short gap with no local invalidation, and notes responseModel routeVariant shift', () => {
    // Plain short-gap eviction (30s < 210s)
    const transcriptData = makeTranscriptTimeline([
      { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 28_000 },
      { stepIndex: 3, timestampMs: BASE_TIME_MS + 30_000, inputTokens: 29_000, cacheReadTokens: 1_000 },
    ]);
    const resPlain = analyzeCacheForensics({ transcriptData });
    assert.equal(resPlain.events.length, 1);
    assert.equal(resPlain.events[0].cause, CACHE_MISS_CAUSES.CACHE_EVICTED);
    assert.equal(resPlain.events[0].routeVariantShifted, false);
    assert.equal(resPlain.summary.avoidableBreakCount, 0);

    // Route variant shift (enum 1527 -> enum 1530, both normalize to gemini-4-hydrogen-high, routeVariant null -> 'tiered')
    const tmp = createTempDir('agy-cf-evict-route-');
    try {
      const dbPath = path.join(tmp, 'route-shift.db');
      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            modelEnum: 1527,
            responseModel: 'gemini-4-hydrogen',
            inputTokens: 2_000,
            cacheReadTokens: 38_000,
          },
          {
            idx: 1,
            stepIndices: [3],
            modelEnum: 1530,
            responseModel: 'gemini-4-hydrogen-tiered',
            inputTokens: 36_000,
            cacheReadTokens: 4_000,
          },
        ],
        steps: [
          { idx: 1, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS, generatorModelEnum: 1527 },
          { idx: 3, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 25_000, generatorModelEnum: 1530 },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const resRoute = analyzeCacheForensics({ dbData });
      assert.equal(resRoute.events.length, 1);
      assert.equal(resRoute.events[0].cause, CACHE_MISS_CAUSES.CACHE_EVICTED);
      assert.equal(resRoute.events[0].routeVariantShifted, true);
      assert.match(resRoute.events[0].causeDetail, /route variant|routing variant/i);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('respects exact priority order when multiple invalidations occur simultaneously', () => {
    // Compaction + model_switch + rewind -> compaction wins
    const tCompaction = makeTranscriptTimeline(
      [
        { stepIndex: 1, timestampMs: BASE_TIME_MS, model: 'gemini-4-neon-high', inputTokens: 2_000, cacheReadTokens: 30_000 },
        {
          stepIndex: 5,
          timestampMs: BASE_TIME_MS + 10_000,
          model: 'claude-opus-5-5-high',
          inputTokens: 28_000,
          cacheReadTokens: 2_000,
          hadRewindSincePrevTurn: true,
        },
      ],
      { checkpoints: [{ stepIndex: 3, type: 'CHECKPOINT', timestampMs: BASE_TIME_MS + 5_000 }] },
    );
    assert.equal(
      analyzeCacheForensics({ transcriptData: tCompaction }).events[0].cause,
      CACHE_MISS_CAUSES.COMPACTION,
    );

    // Plan mode system notice + generic system message -> plan_mode wins (#6 > #7)
    const tPlanVsSys = makeTranscriptTimeline(
      [
        { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 30_000 },
        {
          stepIndex: 4,
          timestampMs: BASE_TIME_MS + 10_000,
          inputTokens: 29_000,
          cacheReadTokens: 1_000,
          hadSystemMessageSincePrevTurn: true,
        },
      ],
      {
        planModeEvents: [{ action: 'review', source: 'system', stepIndex: 2, timestampMs: BASE_TIME_MS + 4_000 }],
        systemMessages: [{ stepIndex: 2, timestampMs: BASE_TIME_MS + 4_000, isPlanNotice: true }],
      },
    );
    assert.equal(
      analyzeCacheForensics({ transcriptData: tPlanVsSys }).events[0].cause,
      CACHE_MISS_CAUSES.PLAN_MODE,
    );
  });
});

describe('dual-source alignment, fallbacks, fork/unmeasured filtering, and edge cases', () => {
  it('aligns dual-source DB + transcript, ignores forked-clone steps & zero-prompt turns, and computes summary/warmth', async () => {
    const tmp = createTempDir('agy-cf-dual-');
    try {
      const dbPath = path.join(tmp, 'dual.db');
      const tPath = path.join(tmp, 'transcript.jsonl');

      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          // Cloned fork generation (linked to forked step 101) -> MUST be ignored!
          { idx: 0, stepIndices: [101], inputTokens: 50_000, cacheReadTokens: 0 },
          // Unmeasured zero-prompt generation -> MUST be ignored!
          { idx: 1, stepIndices: [0], inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 },
          // Real Turn 0 (step 1)
          { idx: 2, stepIndices: [1], inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 500 },
          // Real Turn 1 (step 3): warm hit
          { idx: 3, stepIndices: [3], inputTokens: 1_500, cacheReadTokens: 20_500, outputTokens: 400 },
          // Real Turn 2 (step 5): cache break caused by skill load from transcript (authoritative tokens from DB)
          { idx: 4, stepIndices: [5], inputTokens: 21_000, cacheReadTokens: 2_000, outputTokens: 300 },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, createdAtMs: BASE_TIME_MS },
          { idx: 1, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 1_000 },
          { idx: 2, stepType: 132, status: 3, createdAtMs: BASE_TIME_MS + 2_000 },
          { idx: 3, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 15_000 },
          { idx: 4, stepType: 132, status: 3, createdAtMs: BASE_TIME_MS + 16_000 },
          { idx: 5, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 30_000 },
        ],
        forkClonedSteps: { count: 2, originCascadeId: 'origin-fork-uuid' },
      });

      createSyntheticTranscript(tPath, {
        baseTimeMs: BASE_TIME_MS,
        records: [
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 1_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 1_900,
            cache_read_tokens: 17_900,
            output_tokens: 500,
            tool_calls: [{ name: 'read_file', args: quoteArgs({ Path: '/workspace/app/index.mjs' }) }],
          },
          {
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 2_000).toISOString(),
            content: 'export const x = 1;',
          },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 15_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 1_400,
            cache_read_tokens: 20_000,
            output_tokens: 400,
            tool_calls: [
              {
                name: 'read_file',
                args: quoteArgs({ Path: '/workspace/app/.agents/skills/perf-check/SKILL.md' }),
              },
            ],
          },
          {
            step_index: 4,
            type: 'GENERIC',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 16_000).toISOString(),
            content: '# Perf Check Skill',
          },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(BASE_TIME_MS + 30_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 20_000,
            cache_read_tokens: 2_000,
            output_tokens: 300,
            tool_calls: [],
          },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const transcriptData = await readTranscript(tPath);
      const res = analyzeCacheForensics({
        dbData,
        transcriptData,
        nowMs: BASE_TIME_MS + 60_000, // 30s after last turn -> warm
      });

      // Exactly 3 real measured turns (forked + zero-prompt ignored)
      assert.equal(res.summary.totalMeasuredTurns, 3);
      assert.equal(res.perTurn[0].source, 'dual');
      // Primary authoritative tokens come from DB (not transcript's slightly lower numbers)
      assert.equal(res.perTurn[0].inputTokens, 2_000);
      assert.equal(res.perTurn[0].cacheReadTokens, 18_000);
      assert.equal(res.perTurn[1].isCacheBreak, false);
      assert.equal(res.perTurn[2].isCacheBreak, true);
      assert.equal(res.perTurn[2].cause, CACHE_MISS_CAUSES.SKILL);

      assert.equal(res.summary.totalCacheReadTokens, 40_500);
      assert.equal(res.summary.totalFreshInputTokens, 24_500);
      assert.equal(res.summary.totalPromptTokens, 65_000);
      assert.equal(res.summary.totalSavedTokens, 40_500);
      assert.equal(res.summary.breakCount, 1);
      assert.equal(res.summary.avoidableBreakCount, 1);
      assert.ok(res.summary.cacheEfficiencyScore > 0 && res.summary.cacheEfficiencyScore < 100);

      // Warmth: 30s elapsed out of 300s TTL -> warm
      assert.equal(res.warmth.status, 'warm');
      assert.equal(res.warmth.elapsedMs, 30_000);
      assert.equal(res.warmth.remainingMs, 270_000);

      // Survival curve: turn 1 hit is clean (0-1m), turn 2 skill miss is dirty (excluded!)
      assert.equal(res.survivalCurve[0].hits, 1);
      assert.equal(res.survivalCurve[0].misses, 0);
      assert.equal(res.survivalCurve[0].survivalRatePct, 100);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('does NOT falsely flag a cache break when cacheRead stays >= prevTotalPrompt during a large fresh file read', () => {
    const transcriptData = makeTranscriptTimeline([
      { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 500, cacheReadTokens: 2_500, outputTokens: 200 },
      // Huge new 30,000-token file read -> cacheHitPct drops to 9.6%, yet 100% of prior 3,000 prompt stayed cached!
      { stepIndex: 3, timestampMs: BASE_TIME_MS + 10_000, inputTokens: 30_000, cacheReadTokens: 3_200, outputTokens: 300 },
    ]);
    const res = analyzeCacheForensics({ transcriptData });
    assert.equal(res.summary.breakCount, 0);
    assert.equal(res.perTurn[1].isCacheBreak, false);
    assert.equal(res.perTurn[1].cause, null);
    assert.equal(res.observations[0].survived, true);
  });

  it('handles DB-only mode, empty inputs, and single-turn sessions safely', () => {
    // Empty inputs
    const emptyRes = analyzeCacheForensics({});
    assert.equal(emptyRes.summary.totalMeasuredTurns, 0);
    assert.equal(emptyRes.summary.overallHitPct, null);
    assert.equal(emptyRes.summary.cacheEfficiencyScore, null);
    assert.equal(emptyRes.summary.breakCount, 0);
    assert.equal(emptyRes.events.length, 0);
    assert.equal(emptyRes.perTurn.length, 0);
    assert.deepEqual(emptyRes.perModelTtl, {});
    assert.equal(emptyRes.survivalCurve.length, 8);
    assert.equal(emptyRes.warmth.status, 'unknown');
    assert.equal(emptyRes.observations.length, 0);

    // Single-turn session
    const singleRes = analyzeCacheForensics({
      transcriptData: makeTranscriptTimeline([
        { stepIndex: 1, timestampMs: BASE_TIME_MS, inputTokens: 2_000, cacheReadTokens: 18_000 },
      ]),
      nowMs: BASE_TIME_MS + 240_000,
    });
    assert.equal(singleRes.summary.totalMeasuredTurns, 1);
    assert.equal(singleRes.summary.overallHitPct, 90);
    assert.equal(singleRes.summary.cacheEfficiencyScore, 90);
    assert.equal(singleRes.summary.breakCount, 0);
    assert.equal(singleRes.observations.length, 0);
    assert.equal(singleRes.warmth.status, 'cooling');

    // DB-only fallback with default synthetic DB from Wave 0 factory
    const tmp = createTempDir('agy-cf-dbonly-');
    try {
      const dbPath = path.join(tmp, 'dbonly.db');
      createSyntheticConversationDb(dbPath, { baseTimeMs: BASE_TIME_MS });
      const dbData = readConversationDb(dbPath);
      const dbOnly = analyzeCacheForensics({ dbData, nowMs: BASE_TIME_MS + 400_000 });
      assert.equal(dbOnly.summary.totalMeasuredTurns, 2);
      assert.equal(dbOnly.perTurn[0].source, 'db');
      assert.equal(dbOnly.summary.breakCount, 0);
      assert.equal(dbOnly.warmth.status, 'expired');
    } finally {
      removeTempDir(tmp);
    }
  });

  it('detects DB-only compaction, skill, plan_mode, and error_message without transcript', () => {
    const tmp = createTempDir('agy-cf-db-causes-');
    try {
      const dbPath = path.join(tmp, 'db-causes.db');
      createSyntheticConversationDb(dbPath, {
        baseTimeMs: BASE_TIME_MS,
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 2_000, cacheReadTokens: 38_000 },
          { idx: 1, stepIndices: [3], inputTokens: 35_000, cacheReadTokens: 5_000 }, // skill
          { idx: 2, stepIndices: [5], inputTokens: 36_000, cacheReadTokens: 4_000 }, // plan_mode
          { idx: 3, stepIndices: [8], inputTokens: 37_000, cacheReadTokens: 3_000 }, // error (step 7)
          { idx: 4, stepIndices: [10], inputTokens: 5_000, cacheReadTokens: 12_000 }, // compaction (step 9)
        ],
        steps: [
          {
            idx: 1,
            stepType: 15,
            status: 3,
            createdAtMs: BASE_TIME_MS,
            toolCalls: [
              {
                id: 'tc-skill',
                name: 'read_file',
                args: { Path: '/workspace/synthetic-project/.agents/skills/sec-check/SKILL.md' },
              },
            ],
          },
          { idx: 2, stepType: 132, status: 3, createdAtMs: BASE_TIME_MS + 1_000 },
          {
            idx: 3,
            stepType: 15,
            status: 3,
            createdAtMs: BASE_TIME_MS + 10_000,
            toolCalls: [{ id: 'tc-plan', name: 'enter_plan_mode', args: { Reason: 'Design' } }],
          },
          { idx: 4, stepType: 132, status: 3, createdAtMs: BASE_TIME_MS + 11_000 },
          { idx: 5, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 20_000 },
          {
            idx: 7,
            stepType: 17,
            status: 3,
            createdAtMs: BASE_TIME_MS + 25_000,
            shortError: 'ERR_TOOL_CRASH',
          },
          { idx: 8, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 30_000 },
          {
            idx: 9,
            stepType: 23,
            status: 3,
            createdAtMs: BASE_TIME_MS + 35_000,
            summary: 'Compacted prior session context.',
          },
          { idx: 10, stepType: 15, status: 3, createdAtMs: BASE_TIME_MS + 40_000 },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const res = analyzeCacheForensics({ dbData, nowMs: BASE_TIME_MS + 50_000 });
      assert.equal(res.summary.totalMeasuredTurns, 5);
      assert.equal(res.events.length, 4);
      assert.deepEqual(
        res.events.map((e) => e.cause),
        [
          CACHE_MISS_CAUSES.SKILL,
          CACHE_MISS_CAUSES.PLAN_MODE,
          CACHE_MISS_CAUSES.ERROR,
          CACHE_MISS_CAUSES.COMPACTION,
        ],
      );
      assert.equal(res.summary.avoidableBreakCount, 3);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('remains robust to occasional early eviction outliers during adaptive TTL estimation', () => {
    const obs = [
      ...generateSyntheticTtlDataset({ trueTtlMs: 480_000, modelFamily: 'gemini-4-neon' }),
      // Single unexpected short-gap server eviction outlier
      {
        gapMs: 20_000,
        survived: false,
        timestampMs: BASE_TIME_MS + 300_000,
        modelFamily: 'gemini-4-neon',
        isCleanTtlSample: true,
      },
    ];
    const res = estimateModelTtl(obs, { modelFamily: 'gemini-4-neon' });
    assert.equal(res.confidence, 'learned');
    assert.ok(
      Math.abs(res.ttlMs - 480_000) <= 35_000,
      `Outlier distorted learned 8m TTL too much: got ${res.ttlMs}ms`,
    );
  });
});
