/**
 * Subagent Tree Rollup & Runaway Subagent Alert Engine.
 * Recursively discovers and aggregates parent + child + nested subagent telemetry
 * with strict cycle detection and recursion depth caps.
 *
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { estimateTokensFromBytes } from './context-analyzer.mjs';
import { resolveEffectiveContextBudget } from './models.mjs';

export const DEFAULT_SUBAGENT_THRESHOLDS = Object.freeze({
  maxContextFillPct: 80,
  maxTurns: 25,
  minCacheHitPct: 40,
  maxNestingDepth: 3,
  maxErrorRatePct: 25,
});

const DEFAULT_MAX_DEPTH = 6;
const STEP_TYPE_ERROR_MESSAGE = 17;

function roundPct(numerator, denominator) {
  if (!denominator || denominator <= 0 || !Number.isFinite(numerator)) return 0;
  return Number(((numerator / denominator) * 100).toFixed(2));
}

/**
 * Discovers direct child subagent references from SQLite `steps.subagentCalls`,
 * optional `dbData` child lists (`childConversationIds` / `children`),
 * `transcriptData.subagentInvocations`, and optional `knownChildrenByParent` map.
 *
 * @param {string | null} parentId
 * @param {any} dbData
 * @param {any} transcriptData
 * @param {Map<string, Array<string | { conversationId: string, role?: string | null, typeName?: string | null, model?: string | null }>> | Record<string, any> | null} knownChildrenByParent
 * @returns {Array<{ conversationId: string, role: string | null, typeName: string | null, model: string | null }>}
 */
function discoverDirectChildRefs(parentId, dbData, transcriptData, knownChildrenByParent) {
  /** @type {Map<string, { conversationId: string, role: string | null, typeName: string | null, model: string | null }>} */
  const byId = new Map();

  const upsert = (conversationId, meta = {}) => {
    if (typeof conversationId !== 'string' || !conversationId.trim()) return;
    const id = conversationId.trim();
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, {
        conversationId: id,
        role: typeof meta.role === 'string' && meta.role.trim() ? meta.role.trim() : null,
        typeName:
          typeof meta.typeName === 'string' && meta.typeName.trim() ? meta.typeName.trim() : null,
        model: typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : null,
      });
    } else {
      if (!prev.role && typeof meta.role === 'string' && meta.role.trim()) {
        prev.role = meta.role.trim();
      }
      if (!prev.typeName && typeof meta.typeName === 'string' && meta.typeName.trim()) {
        prev.typeName = meta.typeName.trim();
      }
      if (!prev.model && typeof meta.model === 'string' && meta.model.trim()) {
        prev.model = meta.model.trim();
      }
    }
  };

  // 1. SQLite steps.subagentCalls
  for (const step of dbData?.steps ?? []) {
    for (const call of step.subagentCalls ?? []) {
      if (call && typeof call.conversationId === 'string') {
        upsert(call.conversationId, {
          role: call.role,
          typeName: call.typeName,
        });
      }
    }
  }

  // 2. Explicit dbData child lists (if populated by caller or summary index)
  if (Array.isArray(dbData?.childConversationIds)) {
    for (const id of dbData.childConversationIds) {
      if (typeof id === 'string') upsert(id);
    }
  }
  if (Array.isArray(dbData?.children)) {
    for (const entry of dbData.children) {
      if (typeof entry === 'string') {
        upsert(entry);
      } else if (entry && typeof entry === 'object' && typeof entry.conversationId === 'string') {
        upsert(entry.conversationId, entry);
      }
    }
  }

  // 3. Transcript subagentInvocations
  for (const inv of transcriptData?.subagentInvocations ?? []) {
    if (inv && typeof inv.conversationId === 'string') {
      upsert(inv.conversationId, {
        role: inv.role,
        typeName: inv.typeName,
        model: inv.model,
      });
    }
  }

  // 4. Optional external parent->children map (e.g. from conversation_summaries.db)
  if (parentId && knownChildrenByParent) {
    const list =
      knownChildrenByParent instanceof Map
        ? knownChildrenByParent.get(parentId)
        : knownChildrenByParent[parentId];
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (typeof entry === 'string') {
          upsert(entry);
        } else if (entry && typeof entry === 'object' && typeof entry.conversationId === 'string') {
          upsert(entry.conversationId, entry);
        }
      }
    }
  }

  return Array.from(byId.values());
}

/**
 * Computes metrics for a single agent node (parent or child subagent).
 */
function computeNodeMetrics({
  conversationId,
  parentConversationId,
  depth,
  refMeta,
  dbData,
  transcriptData,
  env,
}) {
  const generations = Array.isArray(dbData?.generations) ? dbData.generations : [];
  const dbSteps = Array.isArray(dbData?.steps) ? dbData.steps : [];
  const trTurns = Array.isArray(transcriptData?.turns) ? transcriptData.turns : [];

  const role = refMeta?.role ?? dbData?.metadata?.subagentSpec?.role ?? null;
  const typeName = refMeta?.typeName ?? dbData?.metadata?.subagentSpec?.typeName ?? null;

  // Resolve active model & effective context budget
  let latestModelGen = null;
  let hostMaxContextTokens = null;
  for (const g of generations) {
    if (g.modelEnum != null || g.responseModel || g.modelDisplayName) {
      latestModelGen = g;
    }
    if (g.contextWindow?.maxContextTokens > 0) {
      hostMaxContextTokens = g.contextWindow.maxContextTokens;
    }
  }

  let latestTrModel = null;
  for (const t of trTurns) {
    if (t.model) latestTrModel = t.model;
  }

  const budget = resolveEffectiveContextBudget({
    modelId: latestModelGen?.responseModel ?? latestTrModel ?? refMeta?.model ?? null,
    modelEnum: latestModelGen?.modelEnum ?? null,
    hostMaxContextTokens,
    env,
    hints: {
      responseModel: latestModelGen?.responseModel ?? undefined,
      displayName: latestModelGen?.modelDisplayName ?? undefined,
    },
  });

  let turns = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let peakContextTokens = 0;

  if (generations.length > 0) {
    turns = generations.length;
    for (const g of generations) {
      const inp = g.usage?.inputTokens ?? 0;
      const cache = g.usage?.cacheReadTokens ?? 0;
      const out = g.usage?.outputTokens ?? 0;
      const think = g.usage?.thinkingTokens ?? 0;

      inputTokens += inp;
      cacheReadTokens += cache;
      outputTokens += out;
      thinkingTokens += think;

      const ctxUsed =
        g.usage && g.usage.totalPromptTokens > 0
          ? g.usage.totalPromptTokens
          : (g.contextWindow?.estimatedTokensUsed ?? 0);
      if (ctxUsed > peakContextTokens) peakContextTokens = ctxUsed;
    }
  } else if (trTurns.length > 0) {
    turns = trTurns.length;
    for (const t of trTurns) {
      inputTokens += t.inputTokens ?? 0;
      cacheReadTokens += t.cacheReadTokens ?? 0;
      outputTokens += t.outputTokens ?? 0;
      thinkingTokens += estimateTokensFromBytes(t.thinkingChars ?? 0);
      if (t.measuredContextTokens > peakContextTokens) {
        peakContextTokens = t.measuredContextTokens;
      }
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalPromptTokens = inputTokens + cacheReadTokens;
  const contextFillPct = roundPct(peakContextTokens, budget.effectiveBudgetTokens);
  const cacheHitPct = roundPct(cacheReadTokens, totalPromptTokens);

  const dbCompactions =
    typeof dbData?.summary?.compactionCount === 'number'
      ? dbData.summary.compactionCount
      : dbSteps.filter((s) => s.checkpoint?.isCompaction).length;
  const trCompactions = Array.isArray(transcriptData?.checkpoints)
    ? transcriptData.checkpoints.length
    : 0;
  const compactionCount = Math.max(dbCompactions, trCompactions);

  // Error counting (combine DB step/gen errors and transcript errorEvents without double-counting)
  let dbErrors = 0;
  for (const s of dbSteps) {
    if (s.stepType === STEP_TYPE_ERROR_MESSAGE || s.errorInfo != null) {
      dbErrors += 1;
    }
  }
  for (const g of generations) {
    if (g.error) dbErrors += 1;
  }
  const trErrors = Array.isArray(transcriptData?.errorEvents)
    ? transcriptData.errorEvents.length
    : 0;
  const errorCount = Math.max(dbErrors, trErrors);

  let totalToolCalls = 0;
  for (const t of trTurns) {
    totalToolCalls += Array.isArray(t.toolCalls) ? t.toolCalls.length : 0;
  }
  const opDenom = Math.max(turns, totalToolCalls, errorCount);
  const errorRatePct = roundPct(errorCount, opDenom);

  return {
    conversationId,
    parentConversationId,
    role,
    typeName,
    model: budget.modelInfo.id,
    depth,
    turns,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    peakContextTokens,
    effectiveBudgetTokens: budget.effectiveBudgetTokens,
    contextFillPct,
    cacheHitPct,
    compactionCount,
    errorCount,
    errorRatePct,
    alerts: [],
  };
}

/**
 * Evaluates runaway subagent alert thresholds for a child node.
 */
function evaluateChildAlerts(node, thresholds, minTurnsForCacheAlert) {
  const alerts = [];

  if (node.contextFillPct >= thresholds.maxContextFillPct) {
    alerts.push({
      code: 'HIGH_CONTEXT_FILL',
      severity: node.contextFillPct >= 92 ? 'critical' : 'warning',
      conversationId: node.conversationId,
      role: node.role,
      depth: node.depth,
      value: node.contextFillPct,
      threshold: thresholds.maxContextFillPct,
      message: `Subagent ${node.role ?? node.conversationId} reached ${node.contextFillPct}% context fill (threshold ${thresholds.maxContextFillPct}%)`,
    });
  }

  if (node.turns >= thresholds.maxTurns) {
    alerts.push({
      code: 'EXCESSIVE_TURNS',
      severity: node.turns >= Math.ceil(thresholds.maxTurns * 1.5) ? 'critical' : 'warning',
      conversationId: node.conversationId,
      role: node.role,
      depth: node.depth,
      value: node.turns,
      threshold: thresholds.maxTurns,
      message: `Subagent ${node.role ?? node.conversationId} ran ${node.turns} turns (threshold ${thresholds.maxTurns})`,
    });
  }

  if (
    node.turns >= minTurnsForCacheAlert &&
    node.inputTokens + node.cacheReadTokens > 0 &&
    node.cacheHitPct < thresholds.minCacheHitPct
  ) {
    alerts.push({
      code: 'LOW_CACHE_HIT',
      severity: node.cacheHitPct < 20 ? 'critical' : 'warning',
      conversationId: node.conversationId,
      role: node.role,
      depth: node.depth,
      value: node.cacheHitPct,
      threshold: thresholds.minCacheHitPct,
      message: `Subagent ${node.role ?? node.conversationId} had low cache hit rate ${node.cacheHitPct}% (min ${thresholds.minCacheHitPct}%)`,
    });
  }

  if (node.depth >= thresholds.maxNestingDepth) {
    alerts.push({
      code: 'DEEP_NESTING',
      severity: node.depth > thresholds.maxNestingDepth ? 'critical' : 'warning',
      conversationId: node.conversationId,
      role: node.role,
      depth: node.depth,
      value: node.depth,
      threshold: thresholds.maxNestingDepth,
      message: `Subagent ${node.role ?? node.conversationId} nested at depth ${node.depth} (max ${thresholds.maxNestingDepth})`,
    });
  }

  if (node.errorCount > 0 && node.errorRatePct >= thresholds.maxErrorRatePct) {
    alerts.push({
      code: 'HIGH_ERROR_RATE',
      severity: node.errorRatePct >= 50 ? 'critical' : 'warning',
      conversationId: node.conversationId,
      role: node.role,
      depth: node.depth,
      value: node.errorRatePct,
      threshold: thresholds.maxErrorRatePct,
      message: `Subagent ${node.role ?? node.conversationId} hit ${node.errorRatePct}% error rate (${node.errorCount} errors, threshold ${thresholds.maxErrorRatePct}%)`,
    });
  }

  return alerts;
}

/**
 * Recursively discovers and aggregates parent + child + nested subagent token
 * usage, context fill, cache efficiency, errors, and runaway subagent alerts.
 *
 * @param {{
 *   rootConversationId?: string | null,
 *   rootDbData?: ReturnType<import('./sqlite-reader.mjs').readConversationDb> | null,
 *   rootTranscriptData?: Awaited<ReturnType<import('./transcript-reader.mjs').readTranscript>> | null,
 *   childLoader?: ((childId: string, ctx: { depth: number, parentId: string, ref: { conversationId: string, role: string | null, typeName: string | null, model: string | null } }) => any) | null,
 *   options?: {
 *     maxDepth?: number,
 *     thresholds?: Partial<typeof DEFAULT_SUBAGENT_THRESHOLDS>,
 *     minTurnsForCacheAlert?: number,
 *     knownChildrenByParent?: Map<string, any> | Record<string, any> | null,
 *     env?: Record<string, string | undefined>,
 *   },
 * }} [params]
 */
export async function analyzeSubagents({
  rootConversationId = null,
  rootDbData = null,
  rootTranscriptData = null,
  childLoader = null,
  options = {},
} = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const maxDepth =
    typeof safeOpts.maxDepth === 'number' && safeOpts.maxDepth >= 0
      ? Math.floor(safeOpts.maxDepth)
      : DEFAULT_MAX_DEPTH;
  const thresholds = {
    ...DEFAULT_SUBAGENT_THRESHOLDS,
    ...(safeOpts.thresholds && typeof safeOpts.thresholds === 'object' ? safeOpts.thresholds : {}),
  };
  const minTurnsForCacheAlert =
    typeof safeOpts.minTurnsForCacheAlert === 'number' && safeOpts.minTurnsForCacheAlert >= 1
      ? Math.floor(safeOpts.minTurnsForCacheAlert)
      : 2;
  const knownChildrenByParent = safeOpts.knownChildrenByParent ?? null;
  const env = safeOpts.env ?? process.env;

  const rootId =
    (typeof rootConversationId === 'string' && rootConversationId.trim()) ||
    rootDbData?.conversationId ||
    'root';

  const parent = computeNodeMetrics({
    conversationId: rootId,
    parentConversationId: null,
    depth: 0,
    refMeta: null,
    dbData: rootDbData,
    transcriptData: rootTranscriptData,
    env,
  });

  const visited = new Set([rootId]);
  const children = [];
  const allAlerts = [];
  const cycleSkippedIds = [];
  let cyclesDetected = 0;
  let depthCapHits = 0;

  async function walkChildren(parentId, parentDbData, parentTranscriptData, nextDepth) {
    const refs = discoverDirectChildRefs(
      parentId,
      parentDbData,
      parentTranscriptData,
      knownChildrenByParent,
    );

    for (const ref of refs) {
      if (visited.has(ref.conversationId)) {
        cyclesDetected += 1;
        cycleSkippedIds.push(ref.conversationId);
        continue;
      }

      if (nextDepth > maxDepth) {
        depthCapHits += 1;
        continue;
      }

      visited.add(ref.conversationId);

      let childDbData = null;
      let childTranscriptData = null;

      if (typeof childLoader === 'function') {
        try {
          const loaded = await childLoader(ref.conversationId, {
            depth: nextDepth,
            parentId,
            ref,
          });
          if (loaded && typeof loaded === 'object') {
            childDbData = loaded.dbData ?? loaded.db ?? null;
            childTranscriptData = loaded.transcriptData ?? loaded.transcript ?? null;
          }
        } catch {
          // Gracefully degrade if child conversation data is unavailable or unreadable
        }
      }

      const childNode = computeNodeMetrics({
        conversationId: ref.conversationId,
        parentConversationId: parentId,
        depth: nextDepth,
        refMeta: ref,
        dbData: childDbData,
        transcriptData: childTranscriptData,
        env,
      });

      const nodeAlerts = evaluateChildAlerts(childNode, thresholds, minTurnsForCacheAlert);
      childNode.alerts = nodeAlerts;
      allAlerts.push(...nodeAlerts);
      children.push(childNode);

      if (childDbData || childTranscriptData || knownChildrenByParent) {
        await walkChildren(ref.conversationId, childDbData, childTranscriptData, nextDepth + 1);
      }
    }
  }

  await walkChildren(rootId, rootDbData, rootTranscriptData, 1);

  // Aggregate child metrics
  let childTurns = 0;
  let childInput = 0;
  let childCacheRead = 0;
  let childOutput = 0;
  let childThinking = 0;
  let childTotal = 0;
  let childPeakContext = 0;
  let childCompactions = 0;
  let childErrors = 0;
  let maxObservedDepth = 0;

  for (const c of children) {
    childTurns += c.turns;
    childInput += c.inputTokens;
    childCacheRead += c.cacheReadTokens;
    childOutput += c.outputTokens;
    childThinking += c.thinkingTokens;
    childTotal += c.totalTokens;
    if (c.peakContextTokens > childPeakContext) childPeakContext = c.peakContextTokens;
    childCompactions += c.compactionCount;
    childErrors += c.errorCount;
    if (c.depth > maxObservedDepth) maxObservedDepth = c.depth;
  }

  const childrenAggregate = {
    count: children.length,
    maxDepth: maxObservedDepth,
    turns: childTurns,
    inputTokens: childInput,
    cacheReadTokens: childCacheRead,
    outputTokens: childOutput,
    thinkingTokens: childThinking,
    totalTokens: childTotal,
    peakContextTokens: childPeakContext,
    cacheHitPct: roundPct(childCacheRead, childInput + childCacheRead),
    compactionCount: childCompactions,
    errorCount: childErrors,
    alertCount: allAlerts.length,
  };

  const combinedInput = parent.inputTokens + childInput;
  const combinedCacheRead = parent.cacheReadTokens + childCacheRead;
  const combinedOutput = parent.outputTokens + childOutput;
  const combinedThinking = parent.thinkingTokens + childThinking;
  const combinedTotalTokens = parent.totalTokens + childTotal;

  const combinedTotal = {
    agentCount: 1 + children.length,
    turns: parent.turns + childTurns,
    inputTokens: combinedInput,
    cacheReadTokens: combinedCacheRead,
    outputTokens: combinedOutput,
    thinkingTokens: combinedThinking,
    totalTokens: combinedTotalTokens,
    peakContextTokens: Math.max(parent.peakContextTokens, childPeakContext),
    cacheHitPct: roundPct(combinedCacheRead, combinedInput + combinedCacheRead),
    compactionCount: parent.compactionCount + childCompactions,
    errorCount: parent.errorCount + childErrors,
    subagentSharePct: roundPct(childTotal, combinedTotalTokens),
  };

  return {
    rootConversationId: rootId,
    parent,
    children,
    childrenAggregate,
    combinedTotal,
    alerts: allAlerts,
    cyclesDetected,
    cycleSkippedIds,
    depthCapHits,
    thresholds,
  };
}
