/**
 * @fileoverview Unified public entry point for the `agy-ctx` zero-dependency core engine.
 * Re-exports all Wave 0 + Wave 1 primitives and exposes high-level snapshot builders
 * consumed uniformly by CLI, /statusline, ANSI TUI, Aux Pane sidecar, and opt-in hooks.
 */

import {
  WIRE_TYPES,
  decodeFields,
  getField,
  getFields,
  getVarint,
  getBigVarint,
  getString,
  getBytes,
  getPackedVarints,
  decodeTimestampMs,
  decodeDurationMs,
  decodeStringMap,
  encodeVarint,
  encodeTag,
  encodeVarintField,
  encodeBytesField,
  encodeStringField,
  concatBytes,
} from './protobuf.mjs';

import {
  discoverDataRoots,
  discoverConversations,
  findConversationArtifacts,
  resolveWorkspaceCustomizationPaths,
} from './source-discovery.mjs';

import {
  inspectWalState,
  withReadOnlySqlite,
  readConversationDb,
  readConversationSummariesDb,
} from './sqlite-reader.mjs';

import {
  MODEL_CATALOG,
  MODEL_ENUM_MAP,
  EFFORT_LEVELS,
  enumToPlaceholderName,
  normalizeModelId,
  resolveModelInfo,
  parseCompactOverride,
  resolveEffectiveContextBudget,
} from './models.mjs';

import {
  FILE_READ_TOOLS,
  FILE_EDIT_TOOLS,
  SEARCH_TOOLS,
  SHELL_TOOLS,
  WEB_TOOLS,
  PLAN_TOOLS,
  SUBAGENT_TOOLS,
  MCP_TOOLS,
  unquoteToolArg,
  classifyTool,
  extractFilePath,
  readTranscript,
  TranscriptCache,
} from './transcript-reader.mjs';

import {
  CONTEXT_DIMENSIONS,
  DIMENSION_LABELS,
  BYTES_PER_TOKEN_ESTIMATE,
  largestRemainderAllocate,
  estimateTokensFromBytes,
  estimateTokensFromText,
  auditStartupTax,
  analyzeContext,
} from './context-analyzer.mjs';

import {
  DEFAULT_COMPACTION_ECON_OPTIONS,
  analyzeCompactionEconomics,
} from './compaction-econ.mjs';

import {
  DEFAULT_SUBAGENT_THRESHOLDS,
  analyzeSubagents,
} from './subagent-rollup.mjs';

import {
  CACHE_MISS_CAUSES,
  SURVIVAL_BUCKETS,
  DEFAULT_TTL_PRIORS_MS,
  estimateModelTtl,
  buildSurvivalCurve,
  computeCacheWarmth,
  analyzeCacheForensics,
} from './cache-forensics.mjs';

import {
  DEFAULT_PRICING_TABLE,
  CURRENCY_RATES,
  CURRENCY_SYMBOLS,
  resolveModelPricing,
  convertCurrency,
  calculateTokenCost,
} from './pricing.mjs';

import {
  isBufferedTailFlush,
  computeIqrStats,
  analyzeSpeedMetrics,
} from './speed-metrics.mjs';

import {
  WINDOW_DURATION_MS,
  computeBucketPace,
  parseUsageJsonOutput,
  readAccountQuota,
} from './quota-reader.mjs';

import {
  formatTokens,
  formatCurrency,
  formatPercent,
  formatDuration,
  formatDateKey,
  toJsonExport,
  toCsvExport,
  toMarkdownReport,
} from './formatters.mjs';

import {
  LEDGER_CACHE_VERSION,
  filterEntriesByRange,
  buildHeatmap52Weeks,
  aggregateUsageEntries,
  buildUsageLedger,
} from './usage-ledger.mjs';

import {
  DEFAULT_HANDOFF_CONFIG,
  normalizeHandoffConfig,
  loadHandoffConfig,
  parseLoopbackLsAddress,
  sanitizeWorkspaceFilename,
  resolveHandoffModel,
  resolveHandoffAnchorPaths,
  renderHandoffAnchorMarkdown,
  writeHandoffAnchor,
  callConversationService,
  checkActiveChildConversations,
  archiveSourceConversation,
  seedSuccessorAutoState,
  createHandoffConversation,
} from './handoff.mjs';

export {
  // Wave 0 — Protobuf & Discovery & Readers & Models
  WIRE_TYPES,
  decodeFields,
  getField,
  getFields,
  getVarint,
  getBigVarint,
  getString,
  getBytes,
  getPackedVarints,
  decodeTimestampMs,
  decodeDurationMs,
  decodeStringMap,
  encodeVarint,
  encodeTag,
  encodeVarintField,
  encodeBytesField,
  encodeStringField,
  concatBytes,
  discoverDataRoots,
  discoverConversations,
  findConversationArtifacts,
  resolveWorkspaceCustomizationPaths,
  inspectWalState,
  withReadOnlySqlite,
  readConversationDb,
  readConversationSummariesDb,
  MODEL_CATALOG,
  MODEL_ENUM_MAP,
  EFFORT_LEVELS,
  enumToPlaceholderName,
  normalizeModelId,
  resolveModelInfo,
  parseCompactOverride,
  resolveEffectiveContextBudget,
  FILE_READ_TOOLS,
  FILE_EDIT_TOOLS,
  SEARCH_TOOLS,
  SHELL_TOOLS,
  WEB_TOOLS,
  PLAN_TOOLS,
  SUBAGENT_TOOLS,
  MCP_TOOLS,
  unquoteToolArg,
  classifyTool,
  extractFilePath,
  readTranscript,
  TranscriptCache,
  // Wave 1 — Analytics Intelligence Engines
  CONTEXT_DIMENSIONS,
  DIMENSION_LABELS,
  BYTES_PER_TOKEN_ESTIMATE,
  largestRemainderAllocate,
  estimateTokensFromBytes,
  estimateTokensFromText,
  auditStartupTax,
  analyzeContext,
  DEFAULT_COMPACTION_ECON_OPTIONS,
  analyzeCompactionEconomics,
  DEFAULT_SUBAGENT_THRESHOLDS,
  analyzeSubagents,
  CACHE_MISS_CAUSES,
  SURVIVAL_BUCKETS,
  DEFAULT_TTL_PRIORS_MS,
  estimateModelTtl,
  buildSurvivalCurve,
  computeCacheWarmth,
  analyzeCacheForensics,
  DEFAULT_PRICING_TABLE,
  CURRENCY_RATES,
  CURRENCY_SYMBOLS,
  resolveModelPricing,
  convertCurrency,
  calculateTokenCost,
  isBufferedTailFlush,
  computeIqrStats,
  analyzeSpeedMetrics,
  WINDOW_DURATION_MS,
  computeBucketPace,
  parseUsageJsonOutput,
  readAccountQuota,
  formatTokens,
  formatCurrency,
  formatPercent,
  formatDuration,
  formatDateKey,
  toJsonExport,
  toCsvExport,
  toMarkdownReport,
  LEDGER_CACHE_VERSION,
  filterEntriesByRange,
  buildHeatmap52Weeks,
  aggregateUsageEntries,
  buildUsageLedger,
  // Phase 2 — Clean Handoff & ConversationService
  DEFAULT_HANDOFF_CONFIG,
  normalizeHandoffConfig,
  loadHandoffConfig,
  parseLoopbackLsAddress,
  sanitizeWorkspaceFilename,
  resolveHandoffModel,
  resolveHandoffAnchorPaths,
  renderHandoffAnchorMarkdown,
  writeHandoffAnchor,
  callConversationService,
  checkActiveChildConversations,
  archiveSourceConversation,
  seedSuccessorAutoState,
  createHandoffConversation,
};

const sharedTranscriptCache = new TranscriptCache({ maxEntries: 64 });

/**
 * Sum session-level token totals & cost from DB generations/checkpoints or transcript turns.
 * @param {object | null} dbData
 * @param {object | null} transcriptData
 * @param {object} [options]
 */
function summarizeSessionTokensAndCost(dbData, transcriptData, options = {}) {
  const currency = options.currency ?? 'USD';
  const customPricing = options.customPricing ?? null;
  const customRates = options.customRates ?? null;

  let freshInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
  let compactionTokens = 0;
  let turns = 0;
  let totalCostUsd = 0;
  let cacheSavedUsd = 0;

  if (dbData && Array.isArray(dbData.generations) && dbData.generations.length > 0) {
    const clonedIndices = new Set(
      (dbData.steps ?? []).filter((s) => s?.isClonedFromFork).map((s) => s.idx),
    );
    for (const gen of dbData.generations) {
      const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
      if (stepIndices.length > 0 && stepIndices.every((idx) => clonedIndices.has(idx))) {
        continue;
      }
      const u = gen.usage;
      if (!u) continue;
      const inTok = u.inputTokens || 0;
      const crTok = u.cacheReadTokens || 0;
      const outTok = u.outputTokens || 0;
      const thinkTok = u.thinkingTokens || 0;
      const respTok = u.responseTokens ?? Math.max(0, outTok - thinkTok);
      if (inTok + crTok + outTok === 0) continue;

      freshInputTokens += inTok;
      cacheReadTokens += crTok;
      outputTokens += outTok;
      thinkingTokens += thinkTok;
      responseTokens += respTok;
      turns += 1;

      const modelInfo = resolveModelInfo(
        gen.responseModel || gen.modelEnum || gen.modelDisplayName,
      );
      const cost = calculateTokenCost(
        {
          inputTokens: inTok,
          cacheReadTokens: crTok,
          cacheWriteTokens: 0,
          outputTokens: outTok,
        },
        modelInfo.id,
        { currency, customOverrides: customPricing, customRates },
      );
      totalCostUsd += cost.totalCostUsd;
      cacheSavedUsd += cost.cacheSavedUsd;
    }

    for (const step of dbData.steps ?? []) {
      if (step?.isClonedFromFork) continue;
      if (step?.checkpoint?.isCompaction && step.checkpoint.usage) {
        const cu = step.checkpoint.usage;
        const cIn = cu.inputTokens || 0;
        const cCr = cu.cacheReadTokens || 0;
        const cOut = cu.outputTokens || 0;
        compactionTokens += cIn + cCr + cOut;
        const modelInfo = resolveModelInfo(step.generatorModelEnum || cu.modelEnum);
        const cost = calculateTokenCost(
          { inputTokens: cIn, cacheReadTokens: cCr, outputTokens: cOut },
          modelInfo.id,
          { currency, customOverrides: customPricing, customRates },
        );
        totalCostUsd += cost.totalCostUsd;
        cacheSavedUsd += cost.cacheSavedUsd;
      }
    }
  } else if (transcriptData && Array.isArray(transcriptData.turns)) {
    for (const turn of transcriptData.turns) {
      if (!turn.isMeasured) continue;
      const inTok = turn.inputTokens || 0;
      const crTok = turn.cacheReadTokens || 0;
      const outTok = turn.outputTokens || 0;
      freshInputTokens += inTok;
      cacheReadTokens += crTok;
      outputTokens += outTok;
      responseTokens += outTok;
      turns += 1;
      const modelInfo = resolveModelInfo(turn.model);
      const cost = calculateTokenCost(
        { inputTokens: inTok, cacheReadTokens: crTok, outputTokens: outTok },
        modelInfo.id,
        { currency, customOverrides: customPricing, customRates },
      );
      totalCostUsd += cost.totalCostUsd;
      cacheSavedUsd += cost.cacheSavedUsd;
    }
    for (const cp of transcriptData.checkpoints ?? []) {
      compactionTokens += (cp.inputTokens || 0) + (cp.cacheReadTokens || 0) + (cp.outputTokens || 0);
    }
  }

  const totalInputTokens = freshInputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = totalInputTokens + outputTokens + compactionTokens;
  const cacheHitPct =
    totalInputTokens > 0 ? Math.round((cacheReadTokens / totalInputTokens) * 1000) / 10 : null;

  return {
    turns,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    compactionTokens,
    totalTokens,
    cacheHitPct,
    costUsd: Math.round(totalCostUsd * 1e6) / 1e6,
    cacheSavedUsd: Math.round(cacheSavedUsd * 1e6) / 1e6,
    currency,
    totalCost: convertCurrency(totalCostUsd, currency, customRates),
    cacheSaved: convertCurrency(cacheSavedUsd, currency, customRates),
  };
}

/**
 * Load and analyze a single conversation (defaults to the most recent discovered conversation).
 * Consumed uniformly by CLI, TUI, Aux Pane sidecar, and optional hooks.
 *
 * @param {object} [options]
 * @param {string} [options.conversationId]
 * @param {string} [options.dbPath]
 * @param {string} [options.transcriptPath]
 * @param {string} [options.workspaceDir]
 * @param {string} [options.homeDir]
 * @param {string[]} [options.dataDirs]
 * @param {object} [options.env]
 * @param {string} [options.currency]
 * @param {boolean} [options.includeSubagents]
 * @param {boolean} [options.includeStartupTax]
 * @param {boolean} [options.includeQuota]
 * @param {number} [options.nowMs]
 * @returns {Promise<object>}
 */
export async function loadSessionSnapshot(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const discoveryOpts = {
    homeDir: options.homeDir,
    dataDirs: options.dataDirs,
    env: options.env,
    includeEnv: options.includeEnv,
  };

  let target = null;
  if (options.dbPath || options.transcriptPath) {
    target = {
      conversationId: options.conversationId ?? 'explicit-session',
      sourceKind: 'custom',
      dbPath: options.dbPath ?? null,
      transcriptPath: options.transcriptPath ?? null,
      transcriptFullPath: options.transcriptFullPath ?? null,
      mtimeMs: nowMs,
    };
  } else if (options.conversationId) {
    target = findConversationArtifacts(options.conversationId, discoveryOpts);
  } else {
    const discovered = discoverConversations(discoveryOpts);
    target =
      discovered.find((c) => c.dbPath || c.transcriptPath) ?? discovered[0] ?? null;
  }

  if (!target) {
    return {
      found: false,
      generatedAtMs: nowMs,
      conversationId: options.conversationId ?? null,
      sourceKind: null,
      dbReadMode: null,
      workspaceDir: options.workspaceDir ?? null,
      context: analyzeContext({ dbData: null, transcriptData: null, env: options.env }),
      compaction: analyzeCompactionEconomics({ dbData: null, transcriptData: null }),
      cache: analyzeCacheForensics({ dbData: null, transcriptData: null, nowMs }),
      speed: analyzeSpeedMetrics([]),
      tokens: summarizeSessionTokensAndCost(null, null, options),
      subagents: null,
      startupTax:
        options.includeStartupTax && options.workspaceDir
          ? auditStartupTax(options.workspaceDir, discoveryOpts)
          : null,
      quota: options.includeQuota ? await readAccountQuota(options.quotaOptions) : null,
    };
  }

  let dbData = null;
  let dbError = null;
  if (target.dbPath) {
    try {
      dbData = readConversationDb(target.dbPath, options.sqliteOptions);
    } catch (err) {
      dbError = err instanceof Error ? err.message : String(err);
    }
  }

  let transcriptData = null;
  let transcriptError = null;
  if (target.transcriptPath) {
    try {
      const cache = options.transcriptCache ?? sharedTranscriptCache;
      transcriptData = await cache.read(target.transcriptPath, {
        hydrateTruncated: Boolean(options.hydrateTruncated),
        fullTranscriptPath: target.transcriptFullPath ?? undefined,
      });
    } catch (err) {
      transcriptError = err instanceof Error ? err.message : String(err);
    }
  }

  const primaryWorkspace =
    options.workspaceDir ??
    dbData?.metadata?.workspaces?.[0]?.normalizedPath ??
    null;

  const context = analyzeContext({
    dbData,
    transcriptData,
    workspaceDir: options.includeStartupTax ? primaryWorkspace : null,
    env: options.env,
    options: options.contextOptions,
  });

  const compaction = analyzeCompactionEconomics({
    dbData,
    transcriptData,
    contextAnalysis: context,
    options: options.compactionOptions,
  });

  const cache = analyzeCacheForensics({
    dbData,
    transcriptData,
    historicalObservations: options.historicalObservations,
    nowMs,
    options: options.cacheOptions,
  });

  const speed = analyzeSpeedMetrics(dbData?.generations ?? [], options.speedOptions);
  const tokens = summarizeSessionTokensAndCost(dbData, transcriptData, options);

  let subagents = null;
  if (options.includeSubagents !== false) {
    const childLoader = async (childId) => {
      const childArt = findConversationArtifacts(childId, discoveryOpts);
      if (!childArt) return null;
      let childDb = null;
      let childTr = null;
      if (childArt.dbPath) {
        try {
          childDb = readConversationDb(childArt.dbPath, options.sqliteOptions);
        } catch {
          childDb = null;
        }
      }
      if (childArt.transcriptPath) {
        try {
          const cacheInst = options.transcriptCache ?? sharedTranscriptCache;
          childTr = await cacheInst.read(childArt.transcriptPath);
        } catch {
          childTr = null;
        }
      }
      return { dbData: childDb, transcriptData: childTr };
    };
    subagents = await analyzeSubagents({
      rootConversationId: target.conversationId,
      rootDbData: dbData,
      rootTranscriptData: transcriptData,
      childLoader,
      options: options.subagentOptions,
    });
  }

  const quota = options.includeQuota
    ? await readAccountQuota({ ...options.quotaOptions, nowMs })
    : null;

  return {
    found: true,
    generatedAtMs: nowMs,
    conversationId: target.conversationId,
    sourceKind: target.sourceKind ?? 'custom',
    dbReadMode: dbData?.readMode ?? null,
    hasDb: Boolean(dbData),
    hasTranscript: Boolean(transcriptData),
    dbError,
    transcriptError,
    workspaceDir: primaryWorkspace,
    workspaces: dbData?.metadata?.workspaces ?? [],
    mtimeMs: target.mtimeMs ?? dbData?.dbMtimeMs ?? nowMs,
    context,
    compaction,
    cache,
    speed,
    tokens,
    subagents,
    startupTax: context.startupTax ?? null,
    quota,
  };
}
