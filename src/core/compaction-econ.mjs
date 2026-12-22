/**
 * Compaction Economics Engine:
 * - Read Amplification Factor
 * - LangWatch Cyclic Cost Model for mathematically optimal compaction threshold (T*)
 * - Compaction ROI & Post-Compaction 10-Turn File Re-Read Rework Scanner
 *
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { analyzeContext, estimateTokensFromBytes } from './context-analyzer.mjs';

export const DEFAULT_COMPACTION_ECON_OPTIONS = Object.freeze({
  freshInputCostWeight: 1.0,
  cachedReadCostWeight: 0.1,
  outputCostWeight: 5.0,
  summaryOutputTokens: 3_000,
  coldReworkTokens: 3_000,
  maxThresholdBudgetRatio: 0.92,
  empiricalDropThreshold: 0.3,
  reworkScanTurns: 10,
  curvePoints: 28,
});

function roundTo(num, decimals = 2) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 0;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

function roundPct(numerator, denominator) {
  if (!denominator || denominator <= 0 || !Number.isFinite(numerator)) return 0;
  return roundTo((numerator / denominator) * 100, 2);
}

/**
 * Computes Read Amplification: cumulative measured prompt input tokens divided by
 * unique net context tokens accumulated across measured turns (`1.0` fallback on <= 1 turn).
 *
 * @param {Array<{ usedTokens: number, isCompactionAfter?: boolean }>} measuredTrajectory
 * @returns {{ readAmplification: number, cumulativePromptTokens: number, uniqueNetContextTokens: number }}
 */
function computeReadAmplification(measuredTrajectory) {
  if (!Array.isArray(measuredTrajectory) || measuredTrajectory.length === 0) {
    return {
      readAmplification: 1.0,
      cumulativePromptTokens: 0,
      uniqueNetContextTokens: 0,
    };
  }

  if (measuredTrajectory.length === 1) {
    const first = measuredTrajectory[0].usedTokens;
    return {
      readAmplification: 1.0,
      cumulativePromptTokens: first,
      uniqueNetContextTokens: first,
    };
  }

  let cumulativePromptTokens = measuredTrajectory[0].usedTokens;
  let uniqueNetContextTokens = measuredTrajectory[0].usedTokens;

  for (let i = 1; i < measuredTrajectory.length; i++) {
    const prev = measuredTrajectory[i - 1].usedTokens;
    const cur = measuredTrajectory[i].usedTokens;
    cumulativePromptTokens += cur;
    const delta = cur - prev;
    if (delta > 0) {
      uniqueNetContextTokens += delta;
    }
  }

  const ratio =
    uniqueNetContextTokens > 0 ? cumulativePromptTokens / uniqueNetContextTokens : 1.0;

  return {
    readAmplification: Math.max(1.0, roundTo(ratio, 2)),
    cumulativePromptTokens,
    uniqueNetContextTokens,
  };
}

/**
 * Computes average positive per-turn context growth (`d`) across consecutive
 * non-compaction same-model turns.
 *
 * @param {Array<{ usedTokens: number, model: string, isCompactionAfter?: boolean }>} measuredTrajectory
 * @param {number} dropThreshold
 * @returns {{ avgGrowthPerTurnTokens: number, positiveDeltas: number[] }}
 */
function computeGrowthDelta(measuredTrajectory, dropThreshold) {
  const deltas = [];
  for (let i = 1; i < measuredTrajectory.length; i++) {
    const prev = measuredTrajectory[i - 1];
    const cur = measuredTrajectory[i];
    if (prev.isCompactionAfter) continue;
    if (prev.model && cur.model && prev.model !== 'unknown' && cur.model !== 'unknown' && prev.model !== cur.model) {
      continue;
    }
    const delta = cur.usedTokens - prev.usedTokens;
    if (delta > 0) {
      deltas.push(delta);
    } else if (prev.usedTokens > 0 && -delta / prev.usedTokens > dropThreshold) {
      // Skip compaction drop intervals
      continue;
    }
  }

  if (deltas.length === 0) {
    return { avgGrowthPerTurnTokens: 0, positiveDeltas: [] };
  }

  const sum = deltas.reduce((a, b) => a + b, 0);
  return {
    avgGrowthPerTurnTokens: Math.max(1, Math.round(sum / deltas.length)),
    positiveDeltas: deltas,
  };
}

/**
 * Evaluates LangWatch cyclic amortized cost per turn at candidate compaction threshold `T`.
 */
function evaluateCycleThreshold({
  thresholdTokens,
  baselineTokens,
  avgGrowthPerTurnTokens,
  cRead,
  cFresh,
  cOut,
  summaryOutputTokens,
  coldReworkTokens,
}) {
  const K = Math.max(1, Math.floor((thresholdTokens - baselineTokens) / avgGrowthPerTurnTokens));
  const endContext = baselineTokens + K * avgGrowthPerTurnTokens;

  // Sum_{j=0}^{K-1} (cRead * (B + j * d) + cFresh * d)
  const turnLoopCost =
    K * (cRead * baselineTokens + cFresh * avgGrowthPerTurnTokens) +
    cRead * avgGrowthPerTurnTokens * ((K * (K - 1)) / 2);

  // Compaction LLM call cost: reads endContext (cached) and generates summary
  const cCompact = cRead * endContext + cOut * summaryOutputTokens;

  // Post-compact cold-cache re-read penalty + expected rework re-reads
  const cCold = Math.max(0, cFresh - cRead) * baselineTokens + cFresh * coldReworkTokens;

  const totalCycleCost = turnLoopCost + cCompact + cCold;
  const amortizedCostPerTurn = totalCycleCost / K;

  return {
    thresholdTokens,
    turnsPerCycle: K,
    endContextTokens: endContext,
    cCompactTokensEq: Math.round(cCompact),
    cColdTokensEq: Math.round(cCold),
    amortizedCostPerTurn,
  };
}

/**
 * Detects all real compaction events (DB checkpoints, transcript checkpoints, and
 * empirical >30% same-model drops) and computes Compaction ROI including 10-turn file re-read rework.
 */
function analyzeCompactionEvents({
  dbData,
  transcriptData,
  measuredTrajectory,
  contextAnalysis,
  dropThreshold,
  reworkScanTurns,
}) {
  /** @type {Array<{ checkpointStepIndex: number, timestampMs: number | null, detectionSource: string, preCompactTokens: number, postCompactTokens: number | null, summarizationTokens: number, preTurnIdx: number | null, postTurnIdx: number | null, isEmpirical: boolean }>} */
  const events = [];

  const findTurnBefore = (stepIdx) => {
    let best = null;
    for (let i = 0; i < measuredTrajectory.length; i++) {
      if (measuredTrajectory[i].stepIndex < stepIdx) {
        best = { point: measuredTrajectory[i], idx: i };
      }
    }
    return best;
  };

  const findTurnAfter = (stepIdx) => {
    for (let i = 0; i < measuredTrajectory.length; i++) {
      if (measuredTrajectory[i].stepIndex > stepIdx) {
        return { point: measuredTrajectory[i], idx: i };
      }
    }
    return null;
  };

  // 1. Explicit DB checkpoints
  const dbCheckpoints = (dbData?.steps ?? [])
    .filter((s) => s.checkpoint?.isCompaction)
    .map((s) => ({
      stepIndex: s.idx,
      timestampMs: s.completedAtMs ?? s.createdAtMs ?? null,
      usage: s.checkpoint.usage ?? null,
      summaryChars: s.checkpoint.summaryLength ?? 0,
      source: 'db-checkpoint',
    }));

  // 2. Explicit transcript checkpoints
  const trCheckpoints = (transcriptData?.checkpoints ?? []).map((cp) => ({
    stepIndex: cp.stepIndex ?? -1,
    timestampMs: cp.timestampMs ?? null,
    usage:
      cp.inputTokens + cp.cacheReadTokens > 0 || cp.outputTokens > 0
        ? {
            totalPromptTokens: cp.inputTokens + cp.cacheReadTokens,
            outputTokens: cp.outputTokens,
          }
        : null,
    summaryChars: cp.summaryChars ?? 0,
    source: 'transcript-checkpoint',
  }));

  // Merge DB & transcript checkpoints, deduplicating identical step indices or same turn gap
  const explicitRaw = [...dbCheckpoints];
  for (const tcp of trCheckpoints) {
    if (tcp.stepIndex < 0) continue;
    const dup = explicitRaw.some((dcp) => {
      if (dcp.stepIndex === tcp.stepIndex) return true;
      const dBefore = findTurnBefore(dcp.stepIndex)?.idx ?? -1;
      const dAfter = findTurnAfter(dcp.stepIndex)?.idx ?? -1;
      const tBefore = findTurnBefore(tcp.stepIndex)?.idx ?? -1;
      const tAfter = findTurnAfter(tcp.stepIndex)?.idx ?? -1;
      return dBefore === tBefore && dAfter === tAfter && (dBefore >= 0 || dAfter >= 0);
    });
    if (!dup) {
      explicitRaw.push(tcp);
    }
  }

  explicitRaw.sort((a, b) => a.stepIndex - b.stepIndex);

  const coveredGaps = new Set();

  for (const cp of explicitRaw) {
    const before = findTurnBefore(cp.stepIndex);
    const after = findTurnAfter(cp.stepIndex);

    if (before && after) {
      coveredGaps.add(`${before.idx}->${after.idx}`);
    }

    const preCompactTokens =
      before?.point.usedTokens || cp.usage?.totalPromptTokens || 0;

    let postCompactTokens = after ? after.point.usedTokens : null;
    if (
      postCompactTokens === null &&
      contextAnalysis?.postCompactPending &&
      cp === explicitRaw[explicitRaw.length - 1]
    ) {
      postCompactTokens = contextAnalysis.usedTokens;
    }

    const summarizationTokens =
      cp.usage?.outputTokens || estimateTokensFromBytes(cp.summaryChars);

    events.push({
      checkpointStepIndex: cp.stepIndex,
      timestampMs: cp.timestampMs,
      detectionSource: cp.source,
      preCompactTokens,
      postCompactTokens,
      summarizationTokens,
      preTurnIdx: before ? before.idx : null,
      postTurnIdx: after ? after.idx : null,
      isEmpirical: false,
    });
  }

  // 3. Empirical >30% drops on same model without an explicit checkpoint
  for (let i = 1; i < measuredTrajectory.length; i++) {
    if (coveredGaps.has(`${i - 1}->${i}`)) continue;
    const prev = measuredTrajectory[i - 1];
    const cur = measuredTrajectory[i];
    if (prev.usedTokens <= 0 || cur.usedTokens <= 0) continue;
    const sameModel =
      prev.model === cur.model || prev.model === 'unknown' || cur.model === 'unknown';
    if (!sameModel) continue;

    const dropRatio = (prev.usedTokens - cur.usedTokens) / prev.usedTokens;
    if (dropRatio > dropThreshold) {
      const hasExplicitInside = events.some(
        (ev) => ev.checkpointStepIndex > prev.stepIndex && ev.checkpointStepIndex <= cur.stepIndex,
      );
      if (hasExplicitInside) continue;

      events.push({
        checkpointStepIndex: cur.stepIndex,
        timestampMs: cur.timestampMs ?? null,
        detectionSource: 'empirical-drop',
        preCompactTokens: prev.usedTokens,
        postCompactTokens: cur.usedTokens,
        summarizationTokens: 0,
        preTurnIdx: i - 1,
        postTurnIdx: i,
        isEmpirical: true,
      });
    }
  }

  events.sort((a, b) => a.checkpointStepIndex - b.checkpointStepIndex);

  // 4. Scan next `reworkScanTurns` (10) turns after each compaction for file re-read rework
  const fileReads = Array.isArray(transcriptData?.fileReads) ? transcriptData.fileReads : [];
  const trTurns = Array.isArray(transcriptData?.turns) ? transcriptData.turns : [];

  const compactions = events.map((ev, evIdx) => {
    const nextEvent = evIdx + 1 < events.length ? events[evIdx + 1] : null;
    const nextEventStep = nextEvent ? nextEvent.checkpointStepIndex : Number.POSITIVE_INFINITY;

    const freedTokens =
      ev.postCompactTokens !== null ? Math.max(0, ev.preCompactTokens - ev.postCompactTokens) : 0;
    const freedPct =
      ev.postCompactTokens !== null ? roundPct(freedTokens, ev.preCompactTokens) : 0;

    // Determine transcript turn boundary after compaction
    let firstPostTrTurnIdx = null;
    if (trTurns.length > 0) {
      for (const t of trTurns) {
        const sIdx = t.stepIndex ?? t.turnIndex;
        if (ev.isEmpirical ? sIdx >= ev.checkpointStepIndex : sIdx > ev.checkpointStepIndex) {
          firstPostTrTurnIdx = t.turnIndex;
          break;
        }
      }
    }

    const preFiles = new Set();
    for (const fr of fileReads) {
      const p = fr.normalizedPath ?? fr.filePath;
      if (!p) continue;
      const frStep = fr.stepIndex ?? 0;
      const isBefore = ev.isEmpirical
        ? frStep < ev.checkpointStepIndex &&
          (firstPostTrTurnIdx === null || fr.turnIndex < firstPostTrTurnIdx)
        : frStep < ev.checkpointStepIndex;
      if (isBefore) {
        preFiles.add(p);
      }
    }

    /** @type {Map<string, { path: string, count: number, estimatedTokens: number, turnIndices: number[] }>} */
    const rereadByPath = new Map();
    let rereadCount = 0;
    let reworkTokens = 0;

    if (preFiles.size > 0 && firstPostTrTurnIdx !== null) {
      const windowEndTurnIdx = firstPostTrTurnIdx + reworkScanTurns;
      for (const fr of fileReads) {
        const p = fr.normalizedPath ?? fr.filePath;
        if (!p || !preFiles.has(p)) continue;

        const frStep = fr.stepIndex ?? 0;
        const isAfterCp = ev.isEmpirical
          ? frStep >= ev.checkpointStepIndex
          : frStep > ev.checkpointStepIndex;
        if (!isAfterCp || frStep >= nextEventStep) continue;

        if (fr.turnIndex < firstPostTrTurnIdx || fr.turnIndex >= windowEndTurnIdx) continue;

        const estTokens = estimateTokensFromBytes(fr.charLength ?? 0);
        rereadCount += 1;
        reworkTokens += estTokens;

        let detail = rereadByPath.get(p);
        if (!detail) {
          detail = { path: p, count: 0, estimatedTokens: 0, turnIndices: [] };
          rereadByPath.set(p, detail);
        }
        detail.count += 1;
        detail.estimatedTokens += estTokens;
        detail.turnIndices.push(fr.turnIndex);
      }
    }

    const rereadDetails = Array.from(rereadByPath.values()).sort((a, b) => {
      if (b.estimatedTokens !== a.estimatedTokens) return b.estimatedTokens - a.estimatedTokens;
      return a.path.localeCompare(b.path);
    });
    const rereadFiles = rereadDetails.map((d) => d.path);

    const netFreedTokens = freedTokens - reworkTokens;
    const roiRatio = freedTokens > 0 ? roundTo(netFreedTokens / freedTokens, 3) : 0;

    return {
      checkpointStepIndex: ev.checkpointStepIndex,
      timestampMs: ev.timestampMs,
      detectionSource: ev.detectionSource,
      preCompactTokens: ev.preCompactTokens,
      postCompactTokens: ev.postCompactTokens,
      freedTokens,
      freedPct,
      summarizationTokens: ev.summarizationTokens,
      rereadFiles,
      rereadDetails,
      rereadCount,
      reworkTokens,
      netFreedTokens,
      roiRatio,
    };
  });

  // Aggregate ROI summary
  let totalFreedTokens = 0;
  let totalReworkTokens = 0;
  let totalNetFreedTokens = 0;
  let totalSummarizationTokens = 0;
  let totalRereadCount = 0;
  let sumFreedPct = 0;
  let sumRoiRatio = 0;

  for (const c of compactions) {
    totalFreedTokens += c.freedTokens;
    totalReworkTokens += c.reworkTokens;
    totalNetFreedTokens += c.netFreedTokens;
    totalSummarizationTokens += c.summarizationTokens;
    totalRereadCount += c.rereadCount;
    sumFreedPct += c.freedPct;
    sumRoiRatio += c.roiRatio;
  }

  const count = compactions.length;
  const roiSummary = {
    totalCompactions: count,
    totalFreedTokens,
    totalReworkTokens,
    totalNetFreedTokens,
    totalSummarizationTokens,
    totalRereadCount,
    avgFreedPct: count > 0 ? roundTo(sumFreedPct / count, 2) : 0,
    avgRoiRatio: count > 0 ? roundTo(sumRoiRatio / count, 3) : 0,
  };

  return { compactions, roiSummary };
}

/**
 * Analyzes compaction economics: read amplification, LangWatch cyclic optimal
 * compaction target (`T*`), timing recommendation, 10-turn projected savings,
 * and historical Compaction ROI with post-compaction file re-read rework detection.
 *
 * @param {{
 *   dbData?: ReturnType<import('./sqlite-reader.mjs').readConversationDb> | null,
 *   transcriptData?: Awaited<ReturnType<import('./transcript-reader.mjs').readTranscript>> | null,
 *   contextAnalysis?: ReturnType<typeof analyzeContext> | null,
 *   options?: Partial<typeof DEFAULT_COMPACTION_ECON_OPTIONS> & {
 *     baselineTokens?: number,
 *     avgGrowthPerTurnTokens?: number,
 *     currentUsedTokens?: number,
 *     effectiveBudgetTokens?: number,
 *     autoCompactTokens?: number,
 *     env?: Record<string, string | undefined>,
 *   },
 * }} [params]
 */
export function analyzeCompactionEconomics({
  dbData = null,
  transcriptData = null,
  contextAnalysis = null,
  options = {},
} = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const cfg = { ...DEFAULT_COMPACTION_ECON_OPTIONS, ...safeOpts };

  const ctx =
    contextAnalysis ??
    analyzeContext({
      dbData,
      transcriptData,
      env: safeOpts.env,
    });

  const trajectory = Array.isArray(ctx.turnTrajectory) ? ctx.turnTrajectory : [];
  const measuredTrajectory = trajectory.filter((pt) => pt && pt.usedTokens > 0);

  const effectiveBudgetTokens =
    typeof safeOpts.effectiveBudgetTokens === 'number' && safeOpts.effectiveBudgetTokens > 0
      ? Math.round(safeOpts.effectiveBudgetTokens)
      : ctx.effectiveBudgetTokens;

  const autoCompactTokens =
    typeof safeOpts.autoCompactTokens === 'number' && safeOpts.autoCompactTokens > 0
      ? Math.round(safeOpts.autoCompactTokens)
      : ctx.autoCompactTokens;

  const currentUsedTokens =
    typeof safeOpts.currentUsedTokens === 'number' && safeOpts.currentUsedTokens >= 0
      ? Math.round(safeOpts.currentUsedTokens)
      : ctx.usedTokens;

  // 1. Read amplification
  const { readAmplification, cumulativePromptTokens, uniqueNetContextTokens } =
    computeReadAmplification(measuredTrajectory);

  // 2. Compaction ROI & historical compaction events
  const { compactions, roiSummary } = analyzeCompactionEvents({
    dbData,
    transcriptData,
    measuredTrajectory,
    contextAnalysis: ctx,
    dropThreshold: cfg.empiricalDropThreshold,
    reworkScanTurns: cfg.reworkScanTurns,
  });

  // 3. Determine post-compact baseline `B` and average growth per turn `d`
  const growthInfo = computeGrowthDelta(measuredTrajectory, cfg.empiricalDropThreshold);
  const avgGrowthPerTurnTokens =
    typeof safeOpts.avgGrowthPerTurnTokens === 'number' && safeOpts.avgGrowthPerTurnTokens > 0
      ? Math.round(safeOpts.avgGrowthPerTurnTokens)
      : growthInfo.avgGrowthPerTurnTokens;

  let baselineTokens = 0;
  if (typeof safeOpts.baselineTokens === 'number' && safeOpts.baselineTokens > 0) {
    baselineTokens = Math.round(safeOpts.baselineTokens);
  } else {
    const postCompactSamples = compactions
      .map((c) => c.postCompactTokens)
      .filter((v) => typeof v === 'number' && v > 0);

    if (postCompactSamples.length > 0) {
      baselineTokens = Math.round(
        postCompactSamples.reduce((a, b) => a + b, 0) / postCompactSamples.length,
      );
    } else if (ctx.dimensionMap) {
      const staticBaseline =
        (ctx.dimensionMap.systemPrompt ?? 0) +
        (ctx.dimensionMap.skills ?? 0) +
        (ctx.dimensionMap.rules ?? 0) +
        (ctx.dimensionMap.mcpTools ?? 0);
      if (staticBaseline > 0) {
        baselineTokens = staticBaseline + cfg.summaryOutputTokens;
      }
    }

    if (baselineTokens <= 0 && measuredTrajectory.length > 0) {
      baselineTokens = Math.min(
        measuredTrajectory[0].usedTokens,
        Math.round(effectiveBudgetTokens * 0.15),
      );
    }
  }

  baselineTokens = Math.max(
    1_000,
    Math.min(baselineTokens, Math.max(1_000, Math.floor(effectiveBudgetTokens * 0.5))),
  );

  // Insufficient data guard
  if (
    effectiveBudgetTokens <= 0 ||
    avgGrowthPerTurnTokens <= 0 ||
    (measuredTrajectory.length < 2 &&
      !(typeof safeOpts.avgGrowthPerTurnTokens === 'number' && safeOpts.avgGrowthPerTurnTokens > 0))
  ) {
    return {
      readAmplification,
      cumulativePromptTokens,
      uniqueNetContextTokens,
      optimalTargetTokens: null,
      optimalBandTokens: null,
      optimalBandPct: null,
      avgGrowthPerTurnTokens,
      baselineTokens,
      currentUsedTokens,
      turnsUntilOptimal: null,
      turnsUntilAutoCompact:
        avgGrowthPerTurnTokens > 0
          ? Math.max(0, Math.ceil((autoCompactTokens - currentUsedTokens) / avgGrowthPerTurnTokens))
          : null,
      recommendation: 'insufficient-data',
      estimatedSavingsNext10TurnsTokens: 0,
      amortizedCurve: [],
      compactions,
      roiSummary,
    };
  }

  // 4. Effective cached read rate (incorporates observed cache-hit ratio if not explicitly overridden)
  const cFresh = cfg.freshInputCostWeight;
  let cRead = cfg.cachedReadCostWeight;
  if (safeOpts.cachedReadCostWeight === undefined && measuredTrajectory.length >= 2) {
    let sumCacheRead = 0;
    let sumPrompt = 0;
    for (let i = 1; i < measuredTrajectory.length; i++) {
      const pt = measuredTrajectory[i];
      sumCacheRead += pt.cacheReadTokens ?? 0;
      sumPrompt += (pt.inputTokens ?? 0) + (pt.cacheReadTokens ?? 0);
    }
    if (sumPrompt > 0) {
      const observedCacheHitRatio = Math.max(0, Math.min(1, sumCacheRead / sumPrompt));
      cRead =
        observedCacheHitRatio * cfg.cachedReadCostWeight +
        (1 - observedCacheHitRatio) * cfg.freshInputCostWeight;
    }
  }

  const cOut = cfg.outputCostWeight;
  const summaryOutputTokens = cfg.summaryOutputTokens;
  const coldReworkTokens =
    safeOpts.coldReworkTokens !== undefined
      ? safeOpts.coldReworkTokens
      : roiSummary.totalCompactions > 0 && roiSummary.totalReworkTokens > 0
        ? Math.round(roiSummary.totalReworkTokens / roiSummary.totalCompactions)
        : cfg.coldReworkTokens;

  // 5. LangWatch Cyclic Cost Search across [minT, maxT] clamped to [B + 2*d, effectiveBudget * 0.92]
  const maxT = Math.max(1, Math.round(effectiveBudgetTokens * cfg.maxThresholdBudgetRatio));
  const minT = Math.min(maxT, Math.round(baselineTokens + 2 * avgGrowthPerTurnTokens));

  const candidateSet = new Set();
  const numPoints = Math.max(8, Math.floor(cfg.curvePoints));
  if (minT >= maxT) {
    candidateSet.add(maxT);
  } else {
    for (let i = 0; i <= numPoints; i++) {
      const t = Math.round(minT + ((maxT - minT) * i) / numPoints);
      candidateSet.add(t);
    }
    // Include analytical optimum inside [minT, maxT] for precision
    const fixedCycleCost =
      cFresh * baselineTokens + cOut * summaryOutputTokens + cFresh * coldReworkTokens;
    if (cRead > 0) {
      const kStar = Math.sqrt((2 * fixedCycleCost) / (cRead * avgGrowthPerTurnTokens));
      const tStar = Math.round(baselineTokens + kStar * avgGrowthPerTurnTokens);
      if (tStar >= minT && tStar <= maxT) {
        candidateSet.add(tStar);
      }
    }
  }

  const sortedCandidates = Array.from(candidateSet).sort((a, b) => a - b);
  const evaluations = sortedCandidates.map((thresholdTokens) =>
    evaluateCycleThreshold({
      thresholdTokens,
      baselineTokens,
      avgGrowthPerTurnTokens,
      cRead,
      cFresh,
      cOut,
      summaryOutputTokens,
      coldReworkTokens,
    }),
  );

  let best = evaluations[0];
  for (let i = 1; i < evaluations.length; i++) {
    if (evaluations[i].amortizedCostPerTurn < best.amortizedCostPerTurn) {
      best = evaluations[i];
    }
  }

  const optimalTargetTokens = best.thresholdTokens;

  // Optimal band: thresholds within 5% of minimum amortized cost, bounded cleanly around T*
  const costCeiling = best.amortizedCostPerTurn * 1.05;
  const nearOptimal = evaluations.filter((e) => e.amortizedCostPerTurn <= costCeiling);

  const rawLow = nearOptimal.length > 0 ? nearOptimal[0].thresholdTokens : optimalTargetTokens;
  const rawHigh =
    nearOptimal.length > 0
      ? nearOptimal[nearOptimal.length - 1].thresholdTokens
      : optimalTargetTokens;

  const bandLow = Math.max(
    minT,
    Math.min(optimalTargetTokens, Math.round(Math.max(rawLow, optimalTargetTokens * 0.85))),
  );
  const bandHigh = Math.min(
    maxT,
    Math.max(optimalTargetTokens, Math.round(Math.min(rawHigh, optimalTargetTokens * 1.15))),
  );

  const optimalBandTokens = [bandLow, bandHigh];
  const optimalBandPct = [
    roundPct(bandLow, effectiveBudgetTokens),
    roundPct(bandHigh, effectiveBudgetTokens),
  ];

  // 6. Turns remaining & actionable recommendation
  const turnsUntilOptimal = Math.max(
    0,
    Math.ceil((optimalTargetTokens - currentUsedTokens) / avgGrowthPerTurnTokens),
  );
  const turnsUntilAutoCompact = Math.max(
    0,
    Math.ceil((autoCompactTokens - currentUsedTokens) / avgGrowthPerTurnTokens),
  );

  /** @type {'stay' | 'prepare' | 'compact-now' | 'overdue'} */
  let recommendation;
  if (currentUsedTokens > bandHigh || currentUsedTokens >= effectiveBudgetTokens * 0.85) {
    recommendation = 'overdue';
  } else if (
    currentUsedTokens >= optimalTargetTokens ||
    (currentUsedTokens >= bandLow && turnsUntilOptimal <= 1)
  ) {
    recommendation = 'compact-now';
  } else if (currentUsedTokens >= bandLow || turnsUntilOptimal <= 3) {
    recommendation = 'prepare';
  } else {
    recommendation = 'stay';
  }

  // 7. Projected 10-turn savings if compacting now vs staying uncompacted
  const horizon = 10;
  let costNoCompact = 0;
  let costCompactNow =
    cRead * currentUsedTokens +
    cOut * summaryOutputTokens +
    Math.max(0, cFresh - cRead) * baselineTokens +
    cFresh * coldReworkTokens;

  for (let j = 0; j < horizon; j++) {
    costNoCompact +=
      cRead * (currentUsedTokens + j * avgGrowthPerTurnTokens) +
      cFresh * avgGrowthPerTurnTokens;
    costCompactNow +=
      cRead * (baselineTokens + j * avgGrowthPerTurnTokens) +
      cFresh * avgGrowthPerTurnTokens;
  }

  const estimatedSavingsNext10TurnsTokens = Math.max(
    0,
    Math.round(costNoCompact - costCompactNow),
  );

  const amortizedCurve = evaluations.map((ev) => ({
    thresholdTokens: ev.thresholdTokens,
    pctOfBudget: roundPct(ev.thresholdTokens, effectiveBudgetTokens),
    turnsPerCycle: ev.turnsPerCycle,
    amortizedCostPerTurn: Math.round(ev.amortizedCostPerTurn),
  }));

  return {
    readAmplification,
    cumulativePromptTokens,
    uniqueNetContextTokens,
    optimalTargetTokens,
    optimalBandTokens,
    optimalBandPct,
    avgGrowthPerTurnTokens,
    baselineTokens,
    currentUsedTokens,
    turnsUntilOptimal,
    turnsUntilAutoCompact,
    recommendation,
    estimatedSavingsNext10TurnsTokens,
    amortizedCurve,
    compactions,
    roiSummary,
  };
}
