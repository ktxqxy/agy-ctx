import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  CURRENCY_RATES,
  CURRENCY_SYMBOLS,
  DEFAULT_PRICING_TABLE,
  calculateTokenCost,
  convertCurrency,
  resolveModelPricing,
} from '../src/core/pricing.mjs';
import {
  analyzeSpeedMetrics,
  computeIqrStats,
  isBufferedTailFlush,
} from '../src/core/speed-metrics.mjs';
import {
  WINDOW_DURATION_MS,
  computeBucketPace,
  parseUsageJsonOutput,
  readAccountQuota,
} from '../src/core/quota-reader.mjs';
import {
  formatCurrency,
  formatDateKey,
  formatDuration,
  formatPercent,
  formatTokens,
  toCsvExport,
  toJsonExport,
  toMarkdownReport,
} from '../src/core/formatters.mjs';
import {
  LEDGER_CACHE_VERSION,
  aggregateUsageEntries,
  buildHeatmap52Weeks,
  buildUsageLedger,
  filterEntriesByRange,
} from '../src/core/usage-ledger.mjs';
import { readConversationDb } from '../src/core/sqlite-reader.mjs';
import {
  createSyntheticAppDataDir,
  createSyntheticConversationDb,
  createSyntheticTranscript,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function approxEqual(actual, expected, eps = 1e-6) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    `Expected ${actual} to be within ${eps} of ${expected}`,
  );
}

// ===========================================================================
// 1. Pricing Engine Tests
// ===========================================================================

describe('pricing.mjs', () => {
  it('covers built-in reference pricing for Gemini 4, Gemini 3.x, Claude 5.5/4.6/4.5, GPT-5/4o/OSS, and Orchestrators', () => {
    const requiredModels = [
      'gemini-4-neon-high',
      'gemini-4-carbon-medium',
      'gemini-helium-xhigh',
      'gemini-4-hydrogen-high',
      'gemini-4-argon-low',
      'gemini-3-8-flash-high',
      'gemini-3-1-pro-high',
      'gemini-3-1-flash',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-medium',
      'claude-haiku-5-5',
      'claude-opus-4-6-thinking',
      'claude-sonnet-4-6',
      'claude-opus-4-5',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-pro',
      'gpt-oss-120b-medium',
      'gpt-4o',
      'gpt-4o-mini',
    ];

    for (const modelId of requiredModels) {
      const resolved = resolveModelPricing(modelId);
      assert.equal(resolved.pricingSource, 'builtin-reference', `Expected builtin-reference for ${modelId}`);
      assert.ok(resolved.rates.input > 0);
      assert.ok(resolved.rates.output > 0);
      assert.ok(resolved.rates.cacheRead >= 0 && resolved.rates.cacheRead <= resolved.rates.input);
      assert.ok(resolved.rates.cacheWrite >= 0);
    }

    // Distinct sub-family variants should not collapse to parent family price
    const gpt5 = resolveModelPricing('gpt-5');
    const gpt5Mini = resolveModelPricing('gpt-5-mini');
    assert.ok(gpt5Mini.rates.input < gpt5.rates.input);
    assert.ok(DEFAULT_PRICING_TABLE['gemini-4-neon']);
    assert.ok(DEFAULT_PRICING_TABLE['claude-opus-5-5']);
  });

  it('returns transparent family-fallback for unrecognized future models and custom-override when overridden', () => {
    const fallbackGemini = resolveModelPricing('gemini-9-quantum-pro');
    assert.equal(fallbackGemini.pricingSource, 'family-fallback');
    assert.ok(fallbackGemini.rates.input > 0);

    const fallbackClaude = resolveModelPricing('claude-opus-7-0');
    assert.equal(fallbackClaude.pricingSource, 'family-fallback');
    assert.equal(fallbackClaude.rates.input, 15.0);

    const fallbackUnknown = resolveModelPricing('synthetic-local-llm');
    assert.equal(fallbackUnknown.pricingSource, 'family-fallback');

    const overridden = resolveModelPricing('gemini-4-neon-high', {
      'gemini-4-neon': { input: 4.0, cacheRead: 0.4, output: 20.0 },
    });
    assert.equal(overridden.pricingSource, 'custom-override');
    assert.equal(overridden.rates.input, 4.0);
    assert.equal(overridden.rates.cacheRead, 0.4);
    assert.equal(overridden.rates.output, 20.0);
  });

  it('calculates itemized USD cost, cache savings, and multi-currency conversion accurately', () => {
    // Claude Sonnet 5.5: input=3.0, cacheRead=0.3, cacheWrite=3.75, output=15.0 per 1M
    const res = calculateTokenCost(
      {
        freshInputTokens: 500_000,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 200_000,
        outputTokens: 100_000,
      },
      'claude-sonnet-5-5-high',
      { currency: 'CNY' },
    );

    approxEqual(res.inputCostUsd, 1.5);
    approxEqual(res.cacheReadCostUsd, 0.6);
    approxEqual(res.cacheWriteCostUsd, 0.75);
    approxEqual(res.outputCostUsd, 1.5);
    approxEqual(res.totalCostUsd, 4.35);
    // cacheSavedUsd = (2_000_000 / 1e6) * (3.0 - 0.3) = 5.40
    approxEqual(res.cacheSavedUsd, 5.4);
    assert.equal(res.currency, 'CNY');
    approxEqual(res.totalCost, 4.35 * CURRENCY_RATES.CNY);
    approxEqual(res.cacheSaved, 5.4 * CURRENCY_RATES.CNY);
    assert.equal(res.pricingSource, 'builtin-reference');
  });

  it('supports all 11 currencies, custom FX rates, and numeric Protobuf model enums', () => {
    const expectedCurrencies = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'HKD', 'TWD', 'KRW', 'SGD', 'AUD', 'CAD'];
    for (const code of expectedCurrencies) {
      assert.ok(CURRENCY_RATES[code] > 0, `Missing FX rate for ${code}`);
      assert.ok(typeof CURRENCY_SYMBOLS[code] === 'string' && CURRENCY_SYMBOLS[code].length > 0);
      approxEqual(convertCurrency(10, code), 10 * CURRENCY_RATES[code]);
    }

    // Custom FX rate override (case-insensitive)
    approxEqual(convertCurrency(10, 'eur', { EUR: 0.88 }), 8.8);

    // Numeric model enum 1532 -> gemini-4-neon-high
    const enumCost = calculateTokenCost(
      { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
      1532,
      { currency: 'JPY' },
    );
    approxEqual(enumCost.inputCostUsd, 2.5);
    approxEqual(enumCost.cacheReadCostUsd, 0.25);
    approxEqual(enumCost.outputCostUsd, 15.0);
    approxEqual(enumCost.cacheSavedUsd, 2.25);
    approxEqual(enumCost.totalCost, 17.75 * CURRENCY_RATES.JPY);
  });
});

// ===========================================================================
// 2. Speed Metrics Tests
// ===========================================================================

describe('speed-metrics.mjs', () => {
  it('detects buffered tail flushes across all distortion conditions', () => {
    assert.equal(isBufferedTailFlush({ outputTokens: 50, streamingMs: 0 }), true);
    assert.equal(isBufferedTailFlush({ outputTokens: 50, streamingMs: -10 }), true);
    assert.equal(isBufferedTailFlush({ outputTokens: 50, streamingMs: null }), true);
    assert.equal(isBufferedTailFlush({ outputTokens: 3, streamingMs: 500 }), true); // < 4 tokens
    assert.equal(isBufferedTailFlush({ outputTokens: 20, streamingMs: 90 }), true); // < 120ms & >= 15 tok
    assert.equal(isBufferedTailFlush({ outputTokens: 500, streamingMs: 500 }), true); // 1000 tok/s > 600
    assert.equal(isBufferedTailFlush({ outputTokens: 100, streamingMs: 2_000 }), false); // 50 tok/s valid
    assert.equal(
      isBufferedTailFlush({ outputTokens: 700, streamingMs: 1_000 }, { maxPlausibleTps: 800 }),
      false,
    );
  });

  it('computes Tukey 1.5x IQR stats gracefully for 0, 1, 2, 3, and N elements with outlier suppression', () => {
    const empty = computeIqrStats([]);
    assert.equal(empty.count, 0);
    assert.equal(empty.median, null);
    assert.equal(empty.peak, null);

    const one = computeIqrStats([42]);
    assert.equal(one.count, 1);
    assert.equal(one.inlierCount, 1);
    assert.equal(one.outlierCount, 0);
    assert.equal(one.median, 42);
    assert.equal(one.mean, 42);
    assert.equal(one.peak, 42);

    const two = computeIqrStats([40, 60]);
    assert.equal(two.inlierCount, 2);
    assert.equal(two.median, 50);
    assert.equal(two.mean, 50);

    const three = computeIqrStats([30, 50, 70]);
    assert.equal(three.inlierCount, 3);
    assert.equal(three.median, 50);
    assert.equal(three.q1, 40);
    assert.equal(three.q3, 60);

    // 7 normal values around 50 tok/s + 1 huge spike at 450 tok/s
    const spiked = computeIqrStats([48, 49, 50, 50, 51, 52, 53, 450]);
    assert.equal(spiked.count, 8);
    assert.equal(spiked.inlierCount, 7);
    assert.equal(spiked.outlierCount, 1);
    assert.ok(spiked.peak <= 53, `Peak should exclude outlier 450, got ${spiked.peak}`);
    assert.ok(spiked.mean > 49 && spiked.mean < 52);
  });

  it('analyzes streaming TPS, TTFT percentiles, error rates, retries, and route variants', () => {
    const gens = [
      { idx: 0, modelEnum: 1532, responseModel: 'gemini-4-neon', modelDisplayName: 'Gemini Neon (High)', usage: { outputTokens: 100 }, streamingMs: 2_000, ttftMs: 200, retryCount: 0 }, // 50 tps
      { idx: 1, modelEnum: 1532, responseModel: 'gemini-4-neon', modelDisplayName: 'Gemini Neon (High)', usage: { outputTokens: 110 }, streamingMs: 2_000, ttftMs: 300, retryCount: 1 }, // 55 tps
      { idx: 2, modelEnum: 1532, responseModel: 'gemini-4-neon', modelDisplayName: 'Gemini Neon (High)', usage: { outputTokens: 96 }, streamingMs: 2_000, ttftMs: 400, retryCount: 0 }, // 48 tps
      { idx: 3, modelEnum: 1532, responseModel: 'gemini-4-neon', modelDisplayName: 'Gemini Neon (High)', usage: { outputTokens: 104 }, streamingMs: 2_000, ttftMs: 500, retryCount: 0 }, // 52 tps
      { idx: 4, modelEnum: 1532, responseModel: 'gemini-4-neon', modelDisplayName: 'Gemini Neon (High)', usage: { outputTokens: 102 }, streamingMs: 2_000, ttftMs: 1_200, retryCount: 0 }, // 51 tps
      // IQR outlier (500 tok/s, below 600 plausible cap but far above ~51 tok/s cluster)
      { idx: 5, modelEnum: 1530, responseModel: 'gemini-4-hydrogen-tiered-high', modelDisplayName: 'Gemini Hydrogen (High)', usage: { outputTokens: 500 }, streamingMs: 1_000, ttftMs: 250, retryCount: 0 },
      // Buffered tail flush (40 tokens in 50ms)
      { idx: 6, modelEnum: 1530, responseModel: 'gemini-4-hydrogen-tiered-high', modelDisplayName: 'Gemini Hydrogen (High)', usage: { outputTokens: 40 }, streamingMs: 50, ttftMs: 350, retryCount: 2 },
      // Failed generation with error
      { idx: 7, modelEnum: 1402, responseModel: 'claude-opus-5-5', modelDisplayName: 'Claude Opus 5.5 (High)', usage: null, streamingMs: null, ttftMs: null, retryCount: 1, error: 'DEADLINE_EXCEEDED' },
    ];

    const summary = analyzeSpeedMetrics(gens);
    assert.equal(summary.sampleCount, 8);
    assert.equal(summary.bufferedFlushCount, 1);
    assert.equal(summary.validTpsSamples, 5);
    approxEqual(summary.avgTps, (50 + 55 + 48 + 52 + 51) / 5);
    approxEqual(summary.medianTps, 51);
    approxEqual(summary.peakTps, 55);

    assert.equal(summary.ttftSampleCount, 7);
    approxEqual(summary.ttftAvgMs, (200 + 300 + 400 + 500 + 1200 + 250 + 350) / 7);
    approxEqual(summary.ttftP50Ms, 350);
    assert.ok(summary.ttftP90Ms > 500 && summary.ttftP90Ms <= 1200);

    assert.equal(summary.errorCount, 1);
    approxEqual(summary.errorRatePct, 12.5);
    assert.equal(summary.totalRetries, 4);

    assert.equal(summary.routeVariants.length, 3);
    assert.equal(summary.routeVariants[0].model, 'gemini-4-neon-high');
    assert.equal(summary.routeVariants[0].count, 5);
    assert.equal(summary.routeVariants[1].responseModel, 'gemini-4-hydrogen-tiered-high');
    assert.equal(summary.routeVariants[1].count, 2);

    assert.equal(summary.perGeneration[5].isOutlier, true);
    assert.equal(summary.perGeneration[5].tps, null);
    assert.equal(summary.perGeneration[6].isBufferedFlush, true);
    assert.equal(summary.perGeneration[7].hasError, true);
  });

  it('integrates directly with generations decoded by readConversationDb', () => {
    const tmp = createTempDir('agy-ctx-speed-');
    try {
      const dbPath = path.join(tmp, 'conv-speed.db');
      createSyntheticConversationDb(dbPath, {
        cascadeId: 'conv-speed-001',
        generations: [
          { idx: 0, stepIndices: [1], outputTokens: 200, ttftMs: 400, streamingDurationMs: 2_000 },
          { idx: 1, stepIndices: [3], outputTokens: 300, ttftMs: 600, streamingDurationMs: 2_500 },
        ],
      });
      const decoded = readConversationDb(dbPath);
      const speed = analyzeSpeedMetrics(decoded.generations);
      assert.equal(speed.sampleCount, 2);
      assert.equal(speed.validTpsSamples, 2);
      approxEqual(speed.avgTps, 110); // (100 + 120) / 2
      approxEqual(speed.ttftAvgMs, 500);
    } finally {
      removeTempDir(tmp);
    }
  });
});

// ===========================================================================
// 3. Quota Reader Tests
// ===========================================================================

describe('quota-reader.mjs', () => {
  const nowMs = Date.UTC(2026, 2, 10, 12, 0, 0);

  function buildSampleUsageJson(refNowMs) {
    return {
      conversation_id: '00000000-0000-4000-8000-000000009999',
      status: 'SUCCESS',
      response: 'Quota summary',
      duration_seconds: 0.42,
      num_turns: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
      },
      command: {
        name: 'usage',
        data: {
          description: 'Account quota buckets',
          groups: [
            {
              name: 'Gemini Models',
              description: 'First-party Gemini quota pool',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Gemini 5h',
                  description: '5-hour rolling window',
                  window: '5h',
                  remaining_fraction: 0.8, // 20% used at 50% elapsed -> paceRatio 0.4 -> under-pace
                  reset_time: new Date(refNowMs + 2.5 * HOUR_MS).toISOString(),
                },
                {
                  id: 'gemini-weekly',
                  name: 'Gemini Weekly',
                  description: '7-day rolling window',
                  window: 'weekly',
                  remaining_fraction: 0.5, // 50% used at 50% elapsed -> paceRatio 1.0 -> on-pace
                  reset_time: new Date(refNowMs + 3.5 * DAY_MS).toISOString(),
                },
              ],
            },
            {
              name: 'Third-Party Models (Claude & GPT)',
              description: '3P quota pool',
              buckets: [
                {
                  id: '3p-5h',
                  name: '3P 5h',
                  description: '5-hour rolling window',
                  window: '5h',
                  remaining_fraction: 0.35, // 65% used at 50% elapsed -> paceRatio 1.3 -> fast
                  reset_time: new Date(refNowMs + 2.5 * HOUR_MS).toISOString(),
                },
                {
                  id: '3p-weekly',
                  name: '3P Weekly',
                  description: '7-day rolling window',
                  window: 'weekly',
                  remaining_fraction: 0.08, // <= 10% remaining -> critical
                  reset_time: new Date(refNowMs + 2 * DAY_MS).toISOString(),
                },
              ],
            },
          ],
        },
      },
    };
  }

  it('exposes exact window durations and parses protocol-spec §5 usage JSON accurately', () => {
    assert.equal(WINDOW_DURATION_MS['5h'], 5 * HOUR_MS);
    assert.equal(WINDOW_DURATION_MS.weekly, 7 * DAY_MS);

    const parsed = parseUsageJsonOutput(JSON.stringify(buildSampleUsageJson(nowMs)), nowMs);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.groups.length, 2);
    assert.equal(parsed.buckets.length, 4);

    assert.equal(parsed.byId['gemini-5h'].pool, 'gemini');
    assert.equal(parsed.byId['gemini-5h'].paceStatus, 'under-pace');
    approxEqual(parsed.byId['gemini-5h'].paceRatio, 0.4);
    assert.ok(parsed.byId['gemini-5h'].estimatedExhaustionMs > parsed.byId['gemini-5h'].resetInMs);

    assert.equal(parsed.byId['gemini-weekly'].pool, 'gemini');
    assert.equal(parsed.byId['gemini-weekly'].paceStatus, 'on-pace');
    approxEqual(parsed.byId['gemini-weekly'].paceRatio, 1.0);

    assert.equal(parsed.byId['3p-5h'].pool, '3p');
    assert.equal(parsed.byId['3p-5h'].paceStatus, 'fast');
    approxEqual(parsed.byId['3p-5h'].paceRatio, 1.3);
    assert.ok(parsed.byId['3p-5h'].estimatedExhaustionMs < parsed.byId['3p-5h'].resetInMs);

    assert.equal(parsed.byId['3p-weekly'].pool, '3p');
    assert.equal(parsed.byId['3p-weekly'].paceStatus, 'critical');
  });

  it('detects expired reset windows and unknown buckets safely', () => {
    const expired = computeBucketPace(
      {
        id: 'gemini-5h',
        name: 'Gemini 5h',
        window: '5h',
        remaining_fraction: 0.15,
        reset_time: new Date(nowMs - 60_000).toISOString(),
      },
      nowMs,
    );
    assert.equal(expired.isExpired, true);
    assert.equal(expired.paceStatus, 'expired');
    assert.equal(expired.remainingFraction, null);
    assert.equal(expired.usedFraction, null);
    assert.equal(expired.resetInMs, 0);

    const unknown = computeBucketPace(
      {
        id: 'custom-bucket',
        name: 'Custom',
      },
      nowMs,
    );
    assert.equal(unknown.paceStatus, 'unknown');
    assert.equal(unknown.remainingFraction, null);
  });

  it('caches within TTL, applies error backoff, and falls back to stale cache when offline', async () => {
    const cacheDir = createTempDir('agy-ctx-quota-');
    try {
      let callCount = 0;
      let shouldFail = false;

      const runner = async () => {
        callCount++;
        if (shouldFail) {
          return { stdout: '', stderr: 'offline: network unreachable', exitCode: 1 };
        }
        return {
          stdout: JSON.stringify(buildSampleUsageJson(nowMs)),
          stderr: '',
          exitCode: 0,
        };
      };

      // 1. Cold fetch succeeds
      const r1 = await readAccountQuota({ runner, cacheDir, ttlMs: 180_000, errorBackoffMs: 60_000, nowMs });
      assert.equal(r1.available, true);
      assert.equal(r1.fromCache, false);
      assert.equal(r1.stale, false);
      assert.equal(callCount, 1);

      // 2. Within TTL -> cached hit, runner NOT called
      const r2 = await readAccountQuota({
        runner,
        cacheDir,
        ttlMs: 180_000,
        errorBackoffMs: 60_000,
        nowMs: nowMs + 60_000,
      });
      assert.equal(r2.available, true);
      assert.equal(r2.fromCache, true);
      assert.equal(r2.stale, false);
      assert.equal(callCount, 1);

      // 3. After TTL expires, simulate offline failure -> falls back to stale cache + enters backoff
      shouldFail = true;
      const r3 = await readAccountQuota({
        runner,
        cacheDir,
        ttlMs: 180_000,
        errorBackoffMs: 60_000,
        nowMs: nowMs + 200_000,
      });
      assert.equal(r3.available, true);
      assert.equal(r3.fromCache, true);
      assert.equal(r3.stale, true);
      assert.match(r3.error, /offline/i);
      assert.equal(callCount, 2);

      // 4. Within error backoff window -> runner NOT called again
      const r4 = await readAccountQuota({
        runner,
        cacheDir,
        ttlMs: 180_000,
        errorBackoffMs: 60_000,
        nowMs: nowMs + 220_000,
      });
      assert.equal(r4.stale, true);
      assert.equal(r4.fromCache, true);
      assert.equal(callCount, 2);

      // 5. Completely cold failure (no prior success, runner throws) never throws
      const throwingRunner = async () => {
        throw new Error('ENOENT: agy not found');
      };
      const r5 = await readAccountQuota({ runner: throwingRunner, nowMs });
      assert.equal(r5.available, false);
      assert.equal(r5.buckets.length, 0);
      assert.match(r5.error, /ENOENT/);

      // 6. forceRefresh bypasses error backoff and refreshes once online again
      shouldFail = false;
      const r6 = await readAccountQuota({
        runner,
        cacheDir,
        ttlMs: 180_000,
        errorBackoffMs: 60_000,
        forceRefresh: true,
        nowMs: nowMs + 225_000,
      });
      assert.equal(r6.available, true);
      assert.equal(r6.fromCache, false);
      assert.equal(r6.stale, false);
      assert.equal(callCount, 3);

      // 7. Malformed JSON or non-SUCCESS status parsed gracefully without throwing
      assert.equal(parseUsageJsonOutput('not valid json', nowMs).ok, false);
      assert.equal(parseUsageJsonOutput({ status: 'ERROR', command: { data: { groups: [] } } }, nowMs).ok, false);

      // 8. Cached entry whose reset_time passes while within TTL flips to expired on re-evaluation
      const r7 = await readAccountQuota({
        runner,
        cacheDir,
        ttlMs: 10 * HOUR_MS,
        nowMs: nowMs + 3 * HOUR_MS, // past gemini-5h reset_time (+2.5h)
      });
      assert.equal(r7.fromCache, true);
      assert.equal(r7.byId['gemini-5h'].isExpired, true);
      assert.equal(r7.byId['gemini-5h'].paceStatus, 'expired');
      assert.equal(r7.byId['gemini-5h'].remainingFraction, null);
    } finally {
      removeTempDir(cacheDir);
    }
  });
});

// ===========================================================================
// 4. Formatters Tests
// ===========================================================================

describe('formatters.mjs', () => {
  it('formats tokens in EN (K/M/B) and ZH (万/亿)', () => {
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(950), '950');
    assert.equal(formatTokens(1_240), '1.2K');
    assert.equal(formatTokens(3_420_000), '3.4M');
    assert.equal(formatTokens(1_120_000_000), '1.1B');
    assert.equal(formatTokens(-2_500), '-2.5K');
    assert.equal(formatTokens(null), '—');
    assert.equal(formatTokens(Number.NaN), '—');

    assert.equal(formatTokens(9_500, { lang: 'zh' }), '9500');
    assert.equal(formatTokens(12_340, { lang: 'zh' }), '1.2万');
    assert.equal(formatTokens(340_000_000, { lang: 'zh' }), '3.4亿');
  });

  it('formats currencies, percentages, durations, and date keys', () => {
    assert.equal(formatCurrency(1.234, 'USD'), '$1.23');
    assert.equal(formatCurrency(8.9, 'CNY'), '¥8.90');
    assert.equal(formatCurrency(1.1, 'EUR'), '€1.10');
    assert.equal(formatCurrency(150.4, 'JPY'), '¥150');
    assert.equal(formatCurrency(1380.2, 'KRW'), '₩1380');
    assert.equal(formatCurrency(-4.5, 'USD'), '-$4.50');
    assert.equal(formatCurrency(null, 'USD'), '—');

    assert.equal(formatPercent(82.44), '82.4%');
    assert.equal(formatPercent(100, 0), '100%');
    assert.equal(formatPercent(null), '—');
    assert.equal(formatPercent(Number.NaN), '—');

    assert.equal(formatDuration(420), '420ms');
    assert.equal(formatDuration(3_200), '3.2s');
    assert.equal(formatDuration((4 * 60 + 12) * 1_000), '4m 12s');
    assert.equal(formatDuration((2 * 60 + 15) * 60_000), '2h 15m');
    assert.equal(formatDuration(28 * 3_600_000), '1d 4h');
    assert.equal(formatDuration(3_200, { lang: 'zh' }), '3.2秒');
    assert.equal(formatDuration(28 * 3_600_000, { lang: 'zh' }), '1天4小时');
    assert.equal(formatDuration(null), '—');

    const utcSample = Date.UTC(2026, 0, 15, 23, 30, 0);
    assert.equal(formatDateKey(utcSample, 'utc'), '2026-01-15');
    assert.equal(formatDateKey(utcSample, 'Asia/Tokyo'), '2026-01-16');
  });

  it('exports valid JSON, RFC 4180 escaped CSV, and bilingual Markdown reports', () => {
    const jsonText = toJsonExport({ a: 1 }, { pretty: false });
    assert.equal(jsonText, '{"a":1}');

    const csv = toCsvExport(
      [
        { name: 'alpha, "beta"', notes: 'line1\nline2', count: 42 },
        { name: 'plain', notes: null, count: 0 },
      ],
      [
        { key: 'name', label: 'Model Name' },
        { key: 'notes', label: 'Notes' },
        { key: 'count', label: 'Count' },
      ],
    );
    const expectedCsv = [
      'Model Name,Notes,Count',
      '"alpha, ""beta""","line1\nline2",42',
      'plain,,0',
    ].join('\n');
    assert.equal(csv, expectedCsv);

    const snapshot = {
      generatedAtMs: Date.UTC(2026, 0, 20, 12, 0, 0),
      range: '7d',
      totals: {
        sessions: 3,
        turns: 12,
        freshInputTokens: 25_000,
        cacheReadTokens: 225_000,
        cacheWriteTokens: 0,
        totalInputTokens: 250_000,
        outputTokens: 15_000,
        thinkingTokens: 8_000,
        compactionTokens: 40_000,
        totalTokens: 305_000,
        cacheHitPct: 90.0,
        costUsd: 0.42,
        cacheSavedUsd: 0.51,
        currency: 'USD',
        totalCost: 0.42,
        cacheSaved: 0.51,
      },
      byModel: [
        { modelId: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', turns: 12, totalTokens: 305_000, cacheHitPct: 90, costUsd: 0.42, totalCost: 0.42 },
      ],
      byWorkspace: [
        { workspace: '/workspace/synthetic-project', sessions: 3, turns: 12, totalTokens: 305_000, costUsd: 0.42, totalCost: 0.42 },
      ],
      parentVsSubagent: {
        parent: { sessions: 2, turns: 8, totalTokens: 220_000, costUsd: 0.30, totalCost: 0.30 },
        subagent: { sessions: 1, turns: 4, totalTokens: 85_000, costUsd: 0.12, totalCost: 0.12 },
      },
      speed: {
        sampleCount: 12,
        validTpsSamples: 10,
        bufferedFlushCount: 2,
        avgTps: 84.5,
        medianTps: 82.0,
        peakTps: 112.3,
        ttftAvgMs: 410,
        ttftP50Ms: 390,
        ttftP90Ms: 680,
        errorRatePct: 0,
        totalRetries: 1,
      },
      quota: {
        available: true,
        buckets: [
          { id: 'gemini-5h', name: 'Gemini 5h', pool: 'gemini', remainingFraction: 0.75, paceStatus: 'under-pace', resetInMs: 2 * HOUR_MS },
        ],
      },
    };

    const mdEn = toMarkdownReport(snapshot, { lang: 'en' });
    assert.match(mdEn, /Antigravity Usage & Token Intelligence Report/);
    assert.match(mdEn, /305\.0K/);
    assert.match(mdEn, /\$0\.42/);
    assert.match(mdEn, /Gemini Neon \(High\)/);
    assert.match(mdEn, /Account Quota/);

    const mdZh = toMarkdownReport(snapshot, { lang: 'zh', currency: 'CNY' });
    assert.match(mdZh, /Antigravity 用量与 Token 洞察报告/);
    assert.match(mdZh, /30\.5万/);
    assert.match(mdZh, /¥3\.0[45]/);
    assert.match(mdZh, /主会话 vs 子智能体/);
    assert.match(mdZh, /账号配额状态/);
  });
});

// ===========================================================================
// 5. Usage Ledger Tests
// ===========================================================================

describe('usage-ledger.mjs', () => {
  it('aggregates multi-root (cli + desktop), parent/subagent, transcript-only fallback, compaction separation, and fork-clone exclusion', async () => {
    const tmp = createTempDir('agy-ctx-ledger-multi-');
    try {
      const baseTimeMs = Date.UTC(2026, 2, 10, 10, 0, 0);
      const nowMs = Date.UTC(2026, 2, 10, 14, 0, 0);

      // Standard synthetic tree: parent (with checkpoint), child subagent, standalone Claude, desktop Hydrogen
      const appData = createSyntheticAppDataDir(tmp, { baseTimeMs, includeDesktop: true });

      // Add a forked conversation DB with cloned steps + cloned generation + cloned checkpoint
      // that MUST be ignored, plus 1 genuine post-fork generation that MUST be counted
      const forkedId = '00000000-0000-4000-8000-000000000505';
      const forkedDbPath = path.join(appData.cliDir, 'conversations', `${forkedId}.db`);
      createSyntheticConversationDb(forkedDbPath, {
        cascadeId: forkedId,
        trajectoryId: forkedId,
        baseTimeMs: baseTimeMs + 180_000,
        modelEnum: 1532,
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini Neon (High)',
        generations: [
          {
            idx: 0,
            stepIndices: [101], // points to cloned step -> must be excluded!
            inputTokens: 99_999,
            cacheReadTokens: 888_888,
            outputTokens: 7_777,
            ttftMs: 300,
            streamingDurationMs: 2_000,
          },
          {
            idx: 1,
            stepIndices: [1], // genuine post-fork step -> must be counted!
            inputTokens: 1_000,
            cacheReadTokens: 9_000,
            thinkingOutputTokens: 100,
            responseOutputTokens: 150,
            ttftMs: 410,
            streamingDurationMs: 1_500,
          },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, createdAtMs: baseTimeMs + 180_000, query: 'Post-fork query' },
          { idx: 1, stepType: 15, status: 3, createdAtMs: baseTimeMs + 181_000, completedAtMs: baseTimeMs + 182_500, response: 'Post-fork reply' },
        ],
        forkClonedSteps: [
          {
            idx: 100,
            stepType: 14,
            status: 3,
            createdAtMs: baseTimeMs - 10_000,
            sourceTrajectoryStepInfo: { stepIndex: 0, originCascadeId: 'origin-parent-999' },
          },
          {
            idx: 101,
            stepType: 15,
            status: 3,
            createdAtMs: baseTimeMs - 9_000,
            sourceTrajectoryStepInfo: { stepIndex: 1, originCascadeId: 'origin-parent-999' },
          },
          {
            idx: 102,
            stepType: 23, // Cloned CHECKPOINT -> must NOT add compaction tokens!
            status: 3,
            createdAtMs: baseTimeMs - 8_000,
            summary: 'Cloned compaction summary',
            modelUsage: { modelEnum: 1532, inputTokens: 50_000, cacheReadTokens: 400_000, outputTokens: 5_000 },
            sourceTrajectoryStepInfo: { stepIndex: 2, originCascadeId: 'origin-parent-999' },
          },
        ],
      });

      // Add a transcript-only conversation (no .db file at all!) to verify fallback to readTranscript
      const transcriptOnlyId = '00000000-0000-4000-8000-000000000606';
      const transcriptOnlyPath = path.join(
        appData.cliDir,
        'brain',
        transcriptOnlyId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      createSyntheticTranscript(transcriptOnlyPath, {
        model: 'gemini-4-argon-high',
        baseTimeMs: baseTimeMs + 240_000,
        includeCheckpoint: false,
      });

      const ledger = await buildUsageLedger({
        dataDirs: [appData.cliDir, appData.desktopDir],
        nowMs,
        tz: 'utc',
        currency: 'USD',
      });

      assert.equal(LEDGER_CACHE_VERSION, 1);
      // 6 sessions: parent, child, standalone, desktop, forked, transcript-only
      assert.equal(ledger.totals.sessions, 6);

      // Verify forked session only counted its 1 post-fork turn (not 99_999 / 888_888 / cloned checkpoint)
      const forkedSession = ledger.bySession.find((s) => s.conversationId === forkedId);
      assert.ok(forkedSession);
      assert.equal(forkedSession.turns, 1);
      assert.equal(forkedSession.freshInputTokens, 1_000);
      assert.equal(forkedSession.cacheReadTokens, 9_000);
      assert.equal(forkedSession.outputTokens, 250);
      assert.equal(forkedSession.compactionTokens, 0);

      // Verify parent session separated its CHECKPOINT compaction tokens (12_000 + 480_000 + 3_200 = 495_200)
      const parentSession = ledger.bySession.find(
        (s) => s.conversationId === appData.parentConversation.conversationId,
      );
      assert.ok(parentSession);
      assert.equal(parentSession.turns, 2); // 2 normal generations, checkpoint NOT counted as turn
      assert.equal(parentSession.freshInputTokens, 5_500);
      assert.equal(parentSession.cacheReadTokens, 39_500);
      assert.equal(parentSession.outputTokens, 1_450);
      assert.equal(parentSession.compactionTokens, 495_200);
      assert.equal(parentSession.totalTokens, 5_500 + 39_500 + 1_450 + 495_200);

      // Verify transcript-only session loaded cleanly via fallback
      const trSession = ledger.bySession.find((s) => s.conversationId === transcriptOnlyId);
      assert.ok(trSession);
      assert.equal(trSession.turns, 3); // 3 PLANNER_RESPONSE turns in default synthetic transcript
      assert.ok(trSession.models.includes('gemini-4-argon-high'));

      // Verify multi-root sources (cli + desktop)
      const sources = new Set(ledger.bySource.map((s) => s.sourceKind));
      assert.ok(sources.has('cli'));
      assert.ok(sources.has('desktop'));

      // Verify parent vs subagent split
      assert.equal(ledger.parentVsSubagent.subagent.sessions, 1);
      assert.equal(ledger.parentVsSubagent.parent.sessions, 5);
      assert.equal(
        ledger.parentVsSubagent.parent.totalTokens + ledger.parentVsSubagent.subagent.totalTokens,
        ledger.totals.totalTokens,
      );

      // Verify speed telemetry & periods & heatmap populated
      assert.ok(ledger.speed.sampleCount >= 9);
      assert.ok(ledger.speed.avgTps > 0);
      assert.equal(ledger.periods.today.sessions, 6);
      assert.equal(ledger.periods.allTime.totalTokens, ledger.totals.totalTokens);
      assert.ok(ledger.heatmap52w.weeks.length >= 52 && ledger.heatmap52w.weeks.length <= 53);
      assert.equal(ledger.heatmap52w.endDate, '2026-03-10');
      assert.equal(ledger.heatmap52w.activeDays, 1);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('hits incremental cache on second run (zero re-parses) and preserves >90d sessions in archive-90d.json after disk cleanup', async () => {
    const tmp = createTempDir('agy-ctx-ledger-cache-');
    const cacheDir = createTempDir('agy-ctx-cache-dir-');
    try {
      const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
      const oldTimeMs = nowMs - 105 * DAY_MS; // 105 days old (> 90d threshold)
      const recentTimeMs = nowMs - 2 * DAY_MS;

      const cliDir = path.join(tmp, 'antigravity-cli');
      const oldId = '00000000-0000-4000-8000-000000000701';
      const recentId = '00000000-0000-4000-8000-000000000702';

      const oldDbPath = path.join(cliDir, 'conversations', `${oldId}.db`);
      const recentDbPath = path.join(cliDir, 'conversations', `${recentId}.db`);

      createSyntheticConversationDb(oldDbPath, {
        cascadeId: oldId,
        trajectoryId: oldId,
        baseTimeMs: oldTimeMs,
        modelEnum: 1427,
        responseModel: 'gemini-4-carbon',
        modelDisplayName: 'Gemini Carbon (High)',
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 10_000, cacheReadTokens: 40_000, outputTokens: 2_000, ttftMs: 350, streamingDurationMs: 2_000 },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, createdAtMs: oldTimeMs },
          { idx: 1, stepType: 15, status: 3, createdAtMs: oldTimeMs + 1_000, completedAtMs: oldTimeMs + 3_000 },
        ],
      });

      createSyntheticConversationDb(recentDbPath, {
        cascadeId: recentId,
        trajectoryId: recentId,
        baseTimeMs: recentTimeMs,
        modelEnum: 1532,
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini Neon (High)',
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 5_000, cacheReadTokens: 20_000, outputTokens: 1_000, ttftMs: 300, streamingDurationMs: 1_500 },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, createdAtMs: recentTimeMs },
          { idx: 1, stepType: 15, status: 3, createdAtMs: recentTimeMs + 1_000, completedAtMs: recentTimeMs + 2_500 },
        ],
      });

      // Run 1: cold parse -> 2 misses, 0 hits; old session archived to archive-90d.json
      const run1 = await buildUsageLedger({
        dataDirs: [cliDir],
        cacheDir,
        nowMs,
        tz: 'utc',
      });
      assert.equal(run1.cacheStats.misses, 2);
      assert.equal(run1.cacheStats.hits, 0);
      assert.equal(run1.cacheStats.archivedLoaded, 0);
      assert.equal(run1.totals.sessions, 2);
      assert.equal(run1.totals.totalTokens, 52_000 + 26_000);
      assert.ok(fs.existsSync(path.join(cacheDir, 'archive-90d.json')));
      assert.ok(fs.existsSync(path.join(cacheDir, 'ledger-cache.json')));

      // Run 2: unchanged files -> 2 cache hits, 0 misses!
      const run2 = await buildUsageLedger({
        dataDirs: [cliDir],
        cacheDir,
        nowMs,
        tz: 'utc',
      });
      assert.equal(run2.cacheStats.hits, 2);
      assert.equal(run2.cacheStats.misses, 0);
      assert.equal(run2.cacheStats.archivedLoaded, 0);
      assert.equal(run2.totals.totalTokens, run1.totals.totalTokens);

      // Simulate host cleanup of the >90-day-old conversation DB
      fs.unlinkSync(oldDbPath);

      // Run 3: recent session hits cache, deleted old session transparently loads from archive-90d.json!
      const run3 = await buildUsageLedger({
        dataDirs: [cliDir],
        cacheDir,
        nowMs,
        tz: 'utc',
      });
      assert.equal(run3.cacheStats.hits, 1);
      assert.equal(run3.cacheStats.misses, 0);
      assert.equal(run3.cacheStats.archivedLoaded, 1);
      assert.equal(run3.totals.sessions, 2);
      assert.equal(run3.totals.totalTokens, 52_000 + 26_000);
      assert.equal(run3.periods.week.sessions, 1);
      assert.equal(run3.periods.allTime.sessions, 2);

      // Run 4: replacing recentDbPath with updated DB invalidates its cache entry and re-parses cleanly
      fs.unlinkSync(recentDbPath);
      createSyntheticConversationDb(recentDbPath, {
        cascadeId: recentId,
        trajectoryId: recentId,
        baseTimeMs: recentTimeMs,
        modelEnum: 1532,
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini Neon (High)',
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 5_000, cacheReadTokens: 20_000, outputTokens: 1_000, ttftMs: 300, streamingDurationMs: 1_500 },
          { idx: 1, stepIndices: [3], inputTokens: 2_000, cacheReadTokens: 8_000, outputTokens: 500, ttftMs: 280, streamingDurationMs: 1_200 },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, createdAtMs: recentTimeMs },
          { idx: 1, stepType: 15, status: 3, createdAtMs: recentTimeMs + 1_000, completedAtMs: recentTimeMs + 2_500 },
          { idx: 2, stepType: 14, status: 3, createdAtMs: recentTimeMs + 3_000 },
          { idx: 3, stepType: 15, status: 3, createdAtMs: recentTimeMs + 4_000, completedAtMs: recentTimeMs + 5_200 },
        ],
      });
      const run4 = await buildUsageLedger({
        dataDirs: [cliDir],
        cacheDir,
        nowMs,
        tz: 'utc',
      });
      assert.equal(run4.cacheStats.misses, 1);
      assert.equal(run4.cacheStats.hits, 0);
      assert.equal(run4.cacheStats.archivedLoaded, 1);
      assert.equal(run4.totals.totalTokens, 52_000 + 26_000 + 10_500);
    } finally {
      removeTempDir(tmp);
      removeTempDir(cacheDir);
    }
  });

  it('uses in-memory cache cleanly when cacheDir is omitted (no disk writes)', async () => {
    const tmp = createTempDir('agy-ctx-ledger-mem-');
    try {
      const nowMs = Date.UTC(2026, 4, 1, 12, 0, 0);
      const cliDir = path.join(tmp, 'antigravity-cli');
      const convId = '00000000-0000-4000-8000-000000000801';
      createSyntheticConversationDb(path.join(cliDir, 'conversations', `${convId}.db`), {
        cascadeId: convId,
        trajectoryId: convId,
        baseTimeMs: nowMs - HOUR_MS,
      });

      const first = await buildUsageLedger({ dataDirs: [cliDir], nowMs, tz: 'utc' });
      assert.equal(first.cacheStats.misses, 1);
      assert.equal(first.cacheStats.hits, 0);

      const second = await buildUsageLedger({ dataDirs: [cliDir], nowMs, tz: 'utc' });
      assert.equal(second.cacheStats.misses, 0);
      assert.equal(second.cacheStats.hits, 1);
      assert.equal(second.totals.totalTokens, first.totals.totalTokens);
    } finally {
      removeTempDir(tmp);
    }
  });

  it('filters entries cleanly across today, 24h, 7d, 30d, session, since/until, model, workspace, and source', () => {
    const nowMs = Date.UTC(2026, 3, 20, 15, 0, 0); // 2026-04-20 15:00 UTC
    const entries = [
      { conversationId: 'c-today', timestampMs: Date.UTC(2026, 3, 20, 10, 0, 0), model: 'gemini-4-neon-high', workspace: '/ws/alpha', sourceKind: 'cli', freshInputTokens: 1_000, cacheReadTokens: 4_000, outputTokens: 200 },
      { conversationId: 'c-3d', timestampMs: Date.UTC(2026, 3, 17, 12, 0, 0), model: 'claude-opus-5-5-high', workspace: '/ws/beta', sourceKind: 'desktop', freshInputTokens: 2_000, cacheReadTokens: 8_000, outputTokens: 400 },
      { conversationId: 'c-15d', timestampMs: Date.UTC(2026, 3, 5, 12, 0, 0), model: 'gemini-4-carbon-high', workspace: '/ws/alpha', sourceKind: 'cli', freshInputTokens: 3_000, cacheReadTokens: 12_000, outputTokens: 600 },
      { conversationId: 'c-60d', timestampMs: Date.UTC(2026, 1, 19, 12, 0, 0), model: 'gpt-5', workspace: '/ws/gamma', sourceKind: 'ide', freshInputTokens: 4_000, cacheReadTokens: 16_000, outputTokens: 800 },
    ];

    assert.deepEqual(
      filterEntriesByRange(entries, { range: 'today', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-today'],
    );
    assert.deepEqual(
      filterEntriesByRange(
        [
          ...entries,
          { conversationId: 'c-23h', timestampMs: nowMs - 23 * HOUR_MS, model: 'gemini-4-neon-high', workspace: '/ws/alpha', sourceKind: 'cli', freshInputTokens: 100, cacheReadTokens: 0, outputTokens: 10 },
          { conversationId: 'c-25h', timestampMs: nowMs - 25 * HOUR_MS, model: 'gemini-4-neon-high', workspace: '/ws/alpha', sourceKind: 'cli', freshInputTokens: 100, cacheReadTokens: 0, outputTokens: 10 },
        ],
        { range: '24h', tz: 'utc' },
        nowMs,
      ).map((e) => e.conversationId),
      ['c-today', 'c-23h'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { range: '7d', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-today', 'c-3d'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { range: '30d', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-today', 'c-3d', 'c-15d'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { range: 'session', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-today'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { since: '2026-04-05', until: '2026-04-17', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-3d', 'c-15d'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { model: 'claude', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-3d'],
    );
    assert.deepEqual(
      filterEntriesByRange(entries, { workspace: 'alpha', source: 'cli', tz: 'utc' }, nowMs).map((e) => e.conversationId),
      ['c-today', 'c-15d'],
    );

    const agg = aggregateUsageEntries(entries, { nowMs, tz: 'utc', currency: 'EUR' });
    assert.equal(agg.totals.sessions, 4);
    assert.equal(agg.byDay.length, 4);
    assert.equal(agg.byMonth.length, 2); // 2026-02 and 2026-04
    assert.equal(agg.byWeek.length, 4);
    assert.equal(agg.totals.currency, 'EUR');
    assert.ok(agg.totals.totalCost > 0);
  });

  it('builds a 52-53 week adaptive quantile heatmap with exact levels 0..4', () => {
    const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0); // 2026-05-20
    const dailyMap = new Map([
      ['2026-05-01', 1_000],  // <= Q1 -> level 1
      ['2026-05-02', 5_000],  // <= Q2 -> level 2
      ['2026-05-03', 20_000], // <= Q3 -> level 3
      ['2026-05-04', 90_000], // > Q3  -> level 4
      ['2026-05-20', 0],      // zero  -> level 0
    ]);

    const hm = buildHeatmap52Weeks(dailyMap, nowMs, { tz: 'utc' });
    assert.ok(hm.weeks.length >= 52 && hm.weeks.length <= 53);
    assert.equal(hm.endDate, '2026-05-20');
    assert.equal(hm.activeDays, 4);
    assert.equal(hm.totalTokens, 116_000);
    assert.equal(hm.maxDayTokens, 90_000);
    assert.equal(hm.thresholds.length, 3);
    assert.ok(hm.thresholds[0] <= hm.thresholds[1] && hm.thresholds[1] <= hm.thresholds[2]);

    const flat = hm.weeks.flat();
    const cellByDate = new Map(flat.map((c) => [c.date, c]));
    assert.equal(cellByDate.get('2026-05-01').level, 1);
    assert.equal(cellByDate.get('2026-05-02').level, 2);
    assert.equal(cellByDate.get('2026-05-03').level, 3);
    assert.equal(cellByDate.get('2026-05-04').level, 4);
    assert.equal(cellByDate.get('2026-05-20').level, 0);
    assert.equal(flat[flat.length - 1].date, '2026-05-20');

    // Empty heatmap handles zero active days gracefully
    const emptyHm = buildHeatmap52Weeks({}, nowMs, { tz: 'utc' });
    assert.equal(emptyHm.activeDays, 0);
    assert.equal(emptyHm.totalTokens, 0);
    assert.deepEqual(emptyHm.thresholds, [0, 0, 0]);
    assert.ok(emptyHm.weeks.flat().every((c) => c.level === 0));
  });
});
