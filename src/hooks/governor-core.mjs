/**
 * @fileoverview Shared telemetry, 4-dimensional Context Health evaluation,
 * debounce/hysteresis state store, card renderers, and Expert Coach prompt
 * builder for the `agy-ctx` Context Copilot (`PreInvocation` + `Stop` hooks).
 *
 * Strictly zero third-party dependencies and read-only on Antigravity telemetry.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HANDOFF_CONFIG,
  discoverConversations,
  findConversationArtifacts,
  loadSessionSnapshot,
  normalizeHandoffConfig,
} from '../core/index.mjs';

/**
 * Balanced profile defaults (overridable via `ctx-governor.config.json`).
 */
export const DEFAULT_GOVERNOR_CONFIG = Object.freeze({
  profile: 'balanced',
  // Auto Stop-hook triggers
  warnPct: 65,
  criticalPct: 80,
  resetBelowPct: 55,
  minTurnsUntilAutoCompactCritical: 5,
  compactionFatigueCount: 2,
  compactionFatigueMinPct: 50,
  noiseMinPct: 45,
  noiseDuplicateReads: 4,
  noiseDuplicateWastedTokens: 20_000,
  cacheBreakMinPct: 50,
  cacheAvoidableBreaks: 2,
  cacheTotalBreaks: 3,
  noiseCooldownTurns: 8,
  // Mid-turn soft-brake (PreInvocation, non-terminating)
  softBrakePct: 85,
  softBrakeCheckEveryInvocations: 4,
  // Phase 2 — Clean Handoff & opt-in memory archival
  handoff: DEFAULT_HANDOFF_CONFIG,
});

export const DIM_LABELS_ZH = Object.freeze({
  systemPrompt: '系统提示词',
  skills: 'Skills',
  rules: 'Rules',
  mcpTools: 'MCP 工具',
  files: '文件读取',
  terminal: '终端/命令',
  web: '网页/搜索',
  thinking: '思考推理',
  assistant: '模型回复',
  userMessages: '用户消息',
});

const BUCKET_RANK = Object.freeze({
  healthy: 0,
  warn: 1,
  critical: 2,
});

// ---------------------------------------------------------------------------
// Configuration loading (cross-platform, zero hardcoded personal paths)
// ---------------------------------------------------------------------------

export function resolveGovernorConfigCandidates(env = process.env) {
  const candidates = [];
  if (typeof env?.AGY_CTX_GOVERNOR_CONFIG === 'string' && env.AGY_CTX_GOVERNOR_CONFIG.trim()) {
    candidates.push(env.AGY_CTX_GOVERNOR_CONFIG.trim());
  }
  if (typeof env?.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim()) {
    candidates.push(path.join(env.PLUGIN_DATA.trim(), 'ctx-governor.config.json'));
  }
  const home =
    (typeof env?.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : null) ??
    (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim() ? env.USERPROFILE.trim() : null) ??
    os.homedir();
  candidates.push(path.join(home, '.gemini', 'config', 'agy-ctx-governor.json'));
  return candidates;
}

export function loadGovernorConfig(env = process.env) {
  for (const cfgPath of resolveGovernorConfigCandidates(env)) {
    try {
      if (fs.existsSync(cfgPath)) {
        const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return {
            ...DEFAULT_GOVERNOR_CONFIG,
            ...raw,
            handoff: normalizeHandoffConfig(raw.handoff),
          };
        }
      }
    } catch {
      // ignore invalid user override and continue fallback chain
    }
  }
  return {
    ...DEFAULT_GOVERNOR_CONFIG,
    handoff: normalizeHandoffConfig(DEFAULT_GOVERNOR_CONFIG.handoff),
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function renderBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const filled = Math.round((clamped / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

export function fmtTok(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

export function fmtDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m${rem}s` : `${min}m`;
}

export function sanitizeInline(text, maxLen = 40) {
  if (typeof text !== 'string') return '(unknown)';
  const cleaned = text.replace(/[\r\n\t]+/g, ' ').replace(/`/g, "'").trim();
  if (!cleaned) return '(empty)';
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

export function formatHogTarget(hog) {
  const raw = hog?.target || hog?.toolName || '(unknown)';
  if (hog?.category === 'file_read' || (typeof raw === 'string' && raw.startsWith('/'))) {
    const parts = raw.split('/').filter(Boolean);
    const shortPath =
      parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : raw;
    return sanitizeInline(shortPath, 42);
  }
  const prefix = hog?.toolName ? `${hog.toolName}: ` : '';
  return sanitizeInline(`${prefix}${raw}`, 42);
}

export function levelIcon(usedPct) {
  if (usedPct >= 80) return '🔴';
  if (usedPct >= 65) return '🟠';
  if (usedPct >= 50) return '🟡';
  return '🟢';
}

export function formatCacheLine(cache) {
  const hitPct = cache?.summary?.overallHitPct;
  const warmth = cache?.warmth;
  const hitStr = Number.isFinite(hitPct) ? `命中 ${hitPct.toFixed(1)}%` : '暂无命中统计';

  let warmthStr = '';
  if (warmth && warmth.status && warmth.status !== 'unknown') {
    const statusMap = { warm: '温热', cooling: '降温中', cold: '已冷却' };
    const label = statusMap[warmth.status] || warmth.status;
    const rem =
      warmth.status !== 'cold' && Number.isFinite(warmth.remainingMs) && warmth.remainingMs > 0
        ? ` (余约 ${fmtDurationShort(warmth.remainingMs)})`
        : '';
    warmthStr = ` · ${label}${rem}`;
  }

  const breaks = cache?.summary?.breakCount ?? 0;
  const breakStr = breaks > 0 ? ` · 断链 ${breaks} 次` : '';
  return `${hitStr}${warmthStr}${breakStr}`;
}

export function formatCompactionLine(context, compaction) {
  const usedPct = context?.usedPct ?? 0;
  const turnsLeft = compaction?.turnsUntilAutoCompact;
  const turnsStr =
    Number.isFinite(turnsLeft) && turnsLeft >= 0 ? `距自动压缩约 ${turnsLeft} 轮` : null;

  if (usedPct >= 80) {
    return `${turnsStr ? `${turnsStr} · ` : ''}🔴 高水位，建议发送 \`!ctx coach\` 获取专家交接/压缩方案`;
  }
  if (usedPct >= 65) {
    return `${turnsStr ? `${turnsStr} · ` : ''}🟠 已到护航线，建议阶段完成后处理上下文`;
  }
  const savings = compaction?.estimatedSavingsNext10TurnsTokens ?? 0;
  if (
    (compaction?.recommendation === 'overdue' || compaction?.recommendation === 'now') &&
    savings > 10_000
  ) {
    return `${turnsStr ? `${turnsStr} · ` : ''}🟢 容量充裕（按省流曲线，适时 \`/compact\` 未来10轮约省 ${fmtTok(savings)}）`;
  }
  return `${turnsStr ? `${turnsStr} · ` : ''}🟢 容量健康，暂无需 \`/compact\``;
}

// ---------------------------------------------------------------------------
// Session lookup & snapshot loading
// ---------------------------------------------------------------------------

export function resolveSessionId(query, currentConversationId, discoveryOpts = {}) {
  if (!query) {
    return { conversationId: currentConversationId || null, isCrossSession: false, error: null };
  }
  const exact = findConversationArtifacts(query, discoveryOpts);
  if (exact) {
    return {
      conversationId: exact.conversationId,
      isCrossSession: exact.conversationId !== currentConversationId,
      error: null,
    };
  }
  const all = discoverConversations(discoveryOpts);
  const lower = query.toLowerCase();
  const matches = all.filter((c) => c.conversationId.toLowerCase().startsWith(lower));
  if (matches.length === 1) {
    return {
      conversationId: matches[0].conversationId,
      isCrossSession: matches[0].conversationId !== currentConversationId,
      error: null,
    };
  }
  if (matches.length > 1) {
    const list = matches
      .slice(0, 5)
      .map((m) => `\`${m.conversationId.slice(0, 12)}\``)
      .join('、');
    return {
      conversationId: null,
      isCrossSession: true,
      error: `前缀 \`${query}\` 匹配到多个会话（${list}），请多输入几位 ID。`,
    };
  }
  return {
    conversationId: null,
    isCrossSession: true,
    error: `未找到会话 \`${query}\`，请检查 ID 是否正确。`,
  };
}

export async function loadSnapshotForHook(payload, sessionQuery = null, discoveryOpts = {}) {
  const resolved = resolveSessionId(sessionQuery, payload?.conversationId, discoveryOpts);
  if (resolved.error) {
    return { resolved, snapshot: null };
  }

  const snapshotOpts = {
    ...discoveryOpts,
    conversationId: resolved.conversationId || undefined,
    includeSubagents: true,
    includeStartupTax: false,
    includeQuota: false,
  };

  if (!resolved.isCrossSession && payload?.transcriptPath && !resolved.conversationId) {
    snapshotOpts.transcriptPath = payload.transcriptPath;
  }

  let snapshot = await loadSessionSnapshot(snapshotOpts);
  if (!snapshot?.found && !resolved.isCrossSession && payload?.transcriptPath) {
    snapshot = await loadSessionSnapshot({
      ...snapshotOpts,
      transcriptPath: payload.transcriptPath,
    });
  }

  return { resolved, snapshot };
}

// ---------------------------------------------------------------------------
// Debounce state store (per artifactDirectoryPath/scratch/.ctx-governor-state.json)
// ---------------------------------------------------------------------------

export function resolveStateFilePath(artifactDirectoryPath, conversationId) {
  if (typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()) {
    return path.join(artifactDirectoryPath, 'scratch', '.ctx-governor-state.json');
  }
  const safeId = (conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(os.tmpdir(), `.agy-ctx-governor-${safeId}.json`);
}

export function readGovernorState(artifactDirectoryPath, conversationId) {
  const filePath = resolveStateFilePath(artifactDirectoryPath, conversationId);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // fail-open
  }
  return {};
}

export function writeGovernorState(artifactDirectoryPath, conversationId, state) {
  const filePath = resolveStateFilePath(artifactDirectoryPath, conversationId);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // fail-open
  }
}

// ---------------------------------------------------------------------------
// 4-Dimensional Context Health Assessment (Balanced profile)
// ---------------------------------------------------------------------------

export function assessContextHealth(snapshot, config = DEFAULT_GOVERNOR_CONFIG) {
  if (!snapshot?.found || !snapshot?.context) {
    return {
      measurable: false,
      severity: 'healthy',
      reasons: [],
      lean: 'stay',
      metrics: null,
    };
  }

  const ctx = snapshot.context;
  const comp = snapshot.compaction || {};
  const cacheSummary = snapshot.cache?.summary || {};
  const warmth = snapshot.cache?.warmth || {};
  const tok = snapshot.tokens || {};
  const parent = snapshot.subagents?.parent || {};
  const childCount = snapshot.subagents?.childrenAggregate?.count ?? 0;

  const usedTokens = ctx.usedTokens ?? 0;
  const budgetTokens = ctx.effectiveBudgetTokens ?? ctx.autoCompactTokens ?? 0;
  const physicalTokens = ctx.physicalWindowTokens ?? 0;
  const usedPct = Number.isFinite(ctx.usedPct) ? ctx.usedPct : 0;
  const turns = tok.turns ?? 0;
  const turnsUntilAutoCompact = Number.isFinite(comp.turnsUntilAutoCompact)
    ? comp.turnsUntilAutoCompact
    : null;
  const compactionCount = parent.compactionCount ?? 0;
  const dupCount = ctx.duplicateReads?.duplicateReadCount ?? 0;
  const dupWastedTokens = ctx.duplicateReads?.wastedTokens ?? 0;
  const breakCount = cacheSummary.breakCount ?? 0;
  const avoidableBreakCount = cacheSummary.avoidableBreakCount ?? 0;
  const cacheHitPct = Number.isFinite(cacheSummary.overallHitPct)
    ? cacheSummary.overallHitPct
    : null;

  const terminalTokens = ctx.dimensionMap?.terminal ?? 0;
  const terminalSharePct = usedTokens > 0 ? (terminalTokens / usedTokens) * 100 : 0;

  const metrics = {
    conversationId: snapshot.conversationId,
    shortId: (snapshot.conversationId || '').slice(0, 8),
    model: ctx.modelInfo?.displayName || ctx.modelInfo?.id || 'unknown',
    usedTokens,
    budgetTokens,
    physicalTokens,
    usedPct,
    turns,
    turnsUntilAutoCompact,
    compactionCount,
    dupCount,
    dupWastedTokens,
    breakCount,
    avoidableBreakCount,
    cacheHitPct,
    cacheWarmth: warmth.status || 'unknown',
    terminalSharePct: Math.round(terminalSharePct * 10) / 10,
    childCount,
    subagentSharePct: snapshot.subagents?.combinedTotal?.subagentSharePct ?? 0,
    topHogs: (ctx.topHogs || []).slice(0, 4).map((h) => ({
      target: formatHogTarget(h),
      tokens: h.estimatedTokens,
      category: h.category,
    })),
  };

  if (usedTokens <= 0 || turns <= 0) {
    return {
      measurable: false,
      severity: 'healthy',
      reasons: [],
      lean: 'stay',
      metrics,
    };
  }

  let severity = 'healthy';
  const reasons = [];
  const raise = (targetSeverity, code, text) => {
    if (BUCKET_RANK[targetSeverity] > BUCKET_RANK[severity]) {
      severity = targetSeverity;
    }
    reasons.push({ code, severity: targetSeverity, text });
  };

  // 1. Fill pressure
  if (usedPct >= config.criticalPct) {
    raise(
      'critical',
      'high_fill',
      `上下文水位已达 ${usedPct.toFixed(1)}%（${fmtTok(usedTokens)} / ${fmtTok(budgetTokens)}），逼近自动压缩红线`,
    );
  } else if (usedPct >= config.warnPct) {
    raise(
      'warn',
      'warn_fill',
      `上下文水位已达 ${usedPct.toFixed(1)}%（${fmtTok(usedTokens)} / ${fmtTok(budgetTokens)}），进入质量护航区间`,
    );
  }

  if (
    turnsUntilAutoCompact !== null &&
    turnsUntilAutoCompact <= config.minTurnsUntilAutoCompactCritical &&
    usedPct >= 50
  ) {
    raise(
      'critical',
      'imminent_autocompact',
      `按当前增速预计仅剩约 ${turnsUntilAutoCompact} 轮就会触发系统强制自动压缩`,
    );
  }

  // 2. Compaction fatigue
  if (
    compactionCount >= config.compactionFatigueCount &&
    usedPct >= config.compactionFatigueMinPct
  ) {
    raise(
      usedPct >= config.warnPct ? 'critical' : 'warn',
      'compaction_fatigue',
      `本会话已压缩 ${compactionCount} 次且水位再次回到 ${usedPct.toFixed(1)}%，反复叠压易导致细节失真`,
    );
  }

  // 3. Context rot / duplicate read noise
  if (
    usedPct >= config.noiseMinPct &&
    (dupCount >= config.noiseDuplicateReads || dupWastedTokens >= config.noiseDuplicateWastedTokens)
  ) {
    raise(
      'warn',
      'duplicate_noise',
      `出现 ${dupCount} 次重复读取（约浪费 ${fmtTok(dupWastedTokens)}），历史噪音偏高`,
    );
  }

  // 4. Cache break churn
  if (
    usedPct >= config.cacheBreakMinPct &&
    (avoidableBreakCount >= config.cacheAvoidableBreaks || breakCount >= config.cacheTotalBreaks)
  ) {
    raise(
      'warn',
      'cache_churn',
      `提示词缓存已断链 ${breakCount} 次（可避免 ${avoidableBreakCount} 次），继续拉长会话性价比偏低`,
    );
  }

  let lean = 'stay';
  if (severity !== 'healthy') {
    if (
      compactionCount >= config.compactionFatigueCount ||
      usedPct >= 82 ||
      (breakCount >= config.cacheTotalBreaks && usedPct >= config.warnPct)
    ) {
      lean = 'prefer_new_chat';
    } else {
      lean = 'prefer_compact';
    }
  }

  return {
    measurable: true,
    severity,
    reasons,
    lean,
    metrics,
  };
}

export function shouldAutoTriggerGovernor(assessment, prevState, config = DEFAULT_GOVERNOR_CONFIG) {
  const state = prevState && typeof prevState === 'object' ? { ...prevState } : {};

  if (!assessment.measurable) {
    return { trigger: false, nextState: state };
  }

  const { severity, metrics, reasons } = assessment;

  if (metrics.usedPct < config.resetBelowPct) {
    state.lastBucket = 'healthy';
    state.lastSoftBrakeTriggered = false;
  }

  if (severity === 'healthy') {
    return { trigger: false, nextState: state };
  }

  if (state.lastCoachTurns === metrics.turns) {
    return { trigger: false, nextState: state };
  }

  const prevBucket = state.lastBucket || 'healthy';
  const prevRank = BUCKET_RANK[prevBucket] ?? 0;
  const currRank = BUCKET_RANK[severity] ?? 0;

  if (currRank > prevRank) {
    state.lastBucket = severity;
    state.lastTriggeredTurns = metrics.turns;
    state.lastTriggeredPct = metrics.usedPct;
    state.lastTriggeredAtMs = Date.now();
    return { trigger: true, nextState: state };
  }

  const turnsSinceLast = metrics.turns - (state.lastTriggeredTurns ?? -999);
  const hasNonFillReason = reasons.some(
    (r) =>
      r.code === 'compaction_fatigue' ||
      r.code === 'duplicate_noise' ||
      r.code === 'cache_churn',
  );

  if (
    severity === 'critical' &&
    turnsSinceLast >= config.noiseCooldownTurns &&
    metrics.usedPct >= (state.lastTriggeredPct ?? 0) + 6
  ) {
    state.lastTriggeredTurns = metrics.turns;
    state.lastTriggeredPct = metrics.usedPct;
    state.lastTriggeredAtMs = Date.now();
    return { trigger: true, nextState: state };
  }

  if (
    hasNonFillReason &&
    turnsSinceLast >= config.noiseCooldownTurns &&
    metrics.usedPct >= (state.lastTriggeredPct ?? 0) + 8
  ) {
    state.lastTriggeredTurns = metrics.turns;
    state.lastTriggeredPct = metrics.usedPct;
    state.lastTriggeredAtMs = Date.now();
    return { trigger: true, nextState: state };
  }

  return { trigger: false, nextState: state };
}

// ---------------------------------------------------------------------------
// Expert Coach Directive Builder
// ---------------------------------------------------------------------------

export function buildCoachDirective(assessment, options = {}) {
  const mode = options.manual ? 'manual' : 'auto';
  const m = assessment.metrics;
  const handoffCfg = normalizeHandoffConfig(options.config?.handoff);
  const memCfg = handoffCfg.memoryArchival;

  const telemetryLines = m
    ? [
        `- 会话 ID：${m.conversationId}（短 ID：${m.shortId}）`,
        `- 当前模型：${m.model} · 已交互 ${m.turns} 轮`,
        `- 水位占用：${fmtTok(m.usedTokens)} / ${fmtTok(m.budgetTokens)} 自动压缩线（${m.usedPct.toFixed(1)}% · 物理窗口 ${fmtTok(m.physicalTokens)}）`,
        `- 预计距自动压缩：${m.turnsUntilAutoCompact !== null ? `约 ${m.turnsUntilAutoCompact} 轮` : '未知'}`,
        `- 历史压缩次数：${m.compactionCount} 次`,
        `- 重复读取噪音：${m.dupCount} 次（约浪费 ${fmtTok(m.dupWastedTokens)}）· 终端/命令占比 ${m.terminalSharePct}%`,
        `- 缓存状态：命中 ${m.cacheHitPct !== null ? `${m.cacheHitPct.toFixed(1)}%` : '未知'} · 断链 ${m.breakCount} 次（可避免 ${m.avoidableBreakCount} 次）· 冷热 ${m.cacheWarmth}`,
        `- 子智能体：${m.childCount} 个（合计占比 ${m.subagentSharePct.toFixed(1)}%）`,
        m.topHogs.length > 0
          ? `- Top 占用大户：${m.topHogs.map((h) => `${h.target} (${fmtTok(h.tokens)})`).join('；')}`
          : null,
      ].filter(Boolean)
    : ['- 暂无可用遥测数据（当前对话可能刚起步，0 tokens）'];

  const triggerDesc =
    mode === 'manual'
      ? '用户主动发起了 `!ctx coach` 上下文深度体检请求。'
      : `自动哨兵触发（等级：${assessment.severity}），触发原因：${assessment.reasons.map((r) => r.text).join('；')}。`;

  const leanHint =
    assessment.lean === 'prefer_new_chat'
      ? '数值倾向：优先考虑「切新对话」（如压缩次数多/高水位/断链多），但请你结合真实任务连贯性做最终裁决。'
      : assessment.lean === 'prefer_compact'
        ? '数值倾向：优先考虑「原地精准 /compact」（任务若做到一半且未多次压缩），但若任务刚好收尾或即将切新模块，请果断推荐「切新对话」。'
        : '数值倾向：当前水位与健康度整体良好；仅在用户明确想换阶段/瘦身时提供可选交接或压缩词。';

  const lines = [
    '[上下文护航专家 · 系统指令]',
    triggerDesc,
    '',
    '【实时 4 维上下文遥测（已由本地 agy-ctx 精确算出，无需再调用任何工具）】',
    ...telemetryLines,
    `- ${leanHint}`,
    '',
    '【你的职责与输出规范】',
    '请以“模型与 Agent 研发团队的上下文管理专家”口吻，结合你对本对话当前任务进度、已改文件、踩坑记录和后续计划的完整理解，直接向用户输出一张简洁、笃定、一看就懂的「🧭 上下文护航建议卡」：',
    '1. **严格零工具、不改文件、不复述上一轮正文**（若为自动触发，仅在上一轮完成后补充这份简洁的护航建议卡）。',
    '2. **并发安全硬门禁**：如果当前仍有未跑完的后台任务或运行中的子智能体，**绝对禁止建议立刻切新对话**（会切断回调），改为建议等后台回收结果后再切，或在紧急高水位下优先用 `/compact`（官方文档确认 `/compact` 会保留活跃后台任务与子智能体）。',
    '3. **给出明确单一主建议**（三选一）：',
    '   - **策略 A · 建议切换新对话（Clean Handoff）**：适合任务刚告一段落/准备切新模块、历史已压缩 ≥2 次、前面排错死胡同噪音重、或高水位且后面还要大干一场。',
    '   - **策略 B · 建议原地精准压缩（`/compact`）**：适合同一紧耦合任务做到一半、尚未多次压缩、且膨胀主要来自探索读文件/命令输出。',
    '   - **策略 C · 当前状态健康，继续放心推进**（仅在手动 `!ctx coach` 且指标健康时使用）：简单汇报当前健康度，并一句话说明什么时候再处理。',
    '4. **大白话讲清理由**（2～3 条短要点，结合真实任务进度，不堆砌底层术语）。',
    '5. **一键复制执行区**（当推荐策略 A 或 B 时，必须提供**唯一一个完整代码块**，方便用户在 iOS / 网页 / CLI 一键复制）：',
    '   - 若推荐 **策略 A（新对话）**：代码块内是可直接粘贴到新对话的**无缝衔接提示词**，必须精炼且完整包含：① 总目标与当前阶段；② 已完成改动与精确文件路径/分支/最新状态；③ 关键技术决策、已踩坑与红线约束；④ 新对话第一步立刻要执行的动作与验收标准。',
    '   - 若推荐 **策略 B（精准压缩）**：代码块内是**以 `/compact ` 开头的一键复制压缩指令**（明确告知 `/compact` 必须保留的 3～6 项核心文件/结论/待办/红线、可丢弃的探索噪音，以及压缩后紧接着要继续执行的任务）。',
  ];

  if (handoffCfg.autoCreateConversation) {
    lines.push(
      '6. **一键自动建新对话提示（仅推荐策略 A 时附带一句话）**：告知用户除了手动复制外，也可以直接回复「确认建新对话」或发送 `!ctx handoff go`，由 Agent 自动落盘交接锚点并调用本地 `ConversationService` 拉起新对话。',
    );
  }

  if (memCfg.enabled) {
    lines.push(
      `7. **可选长期记忆提炼（已启用，仅推荐策略 A 时附带）**：如本对话沉淀了真正跨周/跨月有价值的架构决策、规范或踩坑（严禁塞入临时进度），请顺手列出最多 ${memCfg.maxSuggestions} 条精炼候选要点，并明确询问用户是否确认调用 \`${memCfg.toolHint}\` 归档；**未经用户点头绝不擅自写入**。`,
    );
  }

  return lines.join('\n');
}

/**
 * Builds the Phase 2 Clean Handoff directive for `!ctx handoff` / `!ctx handoff go`.
 *
 * @param {object} assessment
 * @param {{ immediate?: boolean, config?: object, payload?: object, env?: object }} [options]
 * @returns {string}
 */
export function buildHandoffDirective(assessment, options = {}) {
  const immediate = Boolean(options.immediate);
  const m = assessment?.metrics;
  const handoffCfg = normalizeHandoffConfig(options.config?.handoff);
  const memCfg = handoffCfg.memoryArchival;
  const artifactDir =
    (typeof options.payload?.artifactDirectoryPath === 'string' &&
      options.payload.artifactDirectoryPath.trim()) ||
    '';

  const cliFlags = ['create', '--title "<简洁标题>"', '--prompt-file "<临时或草稿文件路径>"'];
  if (artifactDir) {
    cliFlags.push(`--artifact-dir "${artifactDir}"`);
  }
  if (handoffCfg.writeWorkspaceHandoffFile) {
    cliFlags.push('--workspace-file');
    if (handoffCfg.workspaceHandoffFilename !== '.agy-handoff.md') {
      cliFlags.push(`--workspace-filename "${handoffCfg.workspaceHandoffFilename}"`);
    }
  }
  cliFlags.push('--json');

  const telemetryLine = m
    ? `- 当前会话：\`${m.shortId}\` · 模型 \`${m.model}\` · 水位 **${m.usedPct.toFixed(1)}%**（${fmtTok(m.usedTokens)} / ${fmtTok(m.budgetTokens)}）· 已压缩 ${m.compactionCount} 次 · 子智能体 ${m.childCount} 个`
    : '- 当前会话遥测暂不可用（按当前上下文直接整理交接包）。';

  const lines = [
    immediate
      ? '[AGY Context Copilot · 立即执行 Clean Handoff 指令]'
      : '[AGY Context Copilot · Clean Handoff 草案确认指令]',
    immediate
      ? '用户发送了 `!ctx handoff go`，已显式授权立刻落盘交接锚点并创建新对话。'
      : '用户发送了 `!ctx handoff`，请先起草高质量交接包并等待用户点头确认后再建新对话（本轮不写文件、不调建对话 API）。',
    '',
    '【当前遥测基线】',
    telemetryLine,
    '',
    '【并发安全硬门禁】',
    '- 若当前存在未完成的后台命令或运行中的子智能体，**必须停止建新对话**，提醒用户先等待回调完成或先用 `/compact`。',
    '',
    '【交接提示词必备 4 要素】',
    '1. 总目标与当前所处阶段；',
    '2. 已完成改动、精确文件路径、Git 分支与最新 Commit Hash / 工作区状态；',
    '3. 关键技术决策、已踩坑记录与不可违背的红线约束；',
    '4. 新对话第一步立即执行的动作与验收标准。',
  ];

  if (immediate) {
    lines.push(
      '',
      '【执行步骤（零副作用以外的动作已获显式授权）】',
      '1. 先确认无活跃后台任务与子智能体。',
      '2. 将精炼完整的交接提示词写入草稿文件（如当前会话 scratch 目录下的 `handoff-draft.md`），避免 shell 引号转义问题。',
      '3. 执行内置零依赖命令（自动继承 `$ANTIGRAVITY_PROJECT_ID`、保留模型档位、落盘持久化锚点并调用本地 `ConversationService/CreateConversation`）：',
      `   \`node "${options.cliBinPath || '$PLUGIN_ROOT/bin/agy-ctx.mjs'}" handoff ${cliFlags.join(' ')}\``,
      '   （若当前环境 `$PLUGIN_ROOT` 未设置，可直接用 `agy-ctx handoff ...`）。',
      '4. 若返回 `ok: true`：向用户清晰汇报新对话可点击链接 `[继续任务](conversation://<conversationId>)`、使用的模型、以及已落盘的锚点文件绝对路径。',
      '5. 若返回 `SANDBOX_BLOCKED` 或 `MISSING_ENV`：告知用户锚点文件已安全落盘（附路径），并贴出唯一一个可一键复制的交接代码块兜底。',
    );
  } else {
    lines.push(
      '',
      '【本轮输出要求（确认前严格零副作用）】',
      '1. 输出「🧭 Clean Handoff 交接草案卡」，包含拟定新对话标题、建议保留的模型档位、以及唯一一个完整可复制的交接提示词代码块。',
      '2. 明确询问用户：直接回复「确认建新对话」（或发送 `!ctx handoff go`）即可自动落盘锚点并拉起新对话，或直接复制代码块手动切窗。',
    );
  }

  if (memCfg.enabled) {
    lines.push(
      '',
      `【可选长期记忆检查（已启用，最多 ${memCfg.maxSuggestions} 条）】`,
      `- 仅筛选真正跨周/跨月复用的架构决策或踩坑（严禁写入临时进度），列出简洁草稿，**经用户明确确认后**再调用 \`${memCfg.toolHint}\`。`,
    );
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Card Renderers (for 0-Token `!ctx` commands)
// ---------------------------------------------------------------------------

export function renderHelpMarkdown() {
  return [
    '### 📊 `!ctx` 上下文快查 & 专家护航指令',
    '- `!ctx` — 当前对话精简卡片（0 Token · 网页/CLI 精致渲染）',
    '- `!ctx detail`（或 `!ctx d`）— 10 维拆分、重复读与累计用量（0 Token）',
    '- `!ctx m`（或 `!ctx m detail`）— iOS App 兼容极简纯文本卡片（0 Token）',
    '- `!ctx coach`（或 `!ctx 体检`）— 随时召唤上下文专家诊断并生成**一键交接词 / `/compact` 定制词**（全端含 iOS 完美渲染）',
    '- `!ctx handoff`（或 `!ctx 交接`）— 起草 Clean Handoff 交接包等待确认；`!ctx handoff go` 显式授权直接落盘锚点并自动创建新对话',
    '- `!ctx <对话ID或前6位>` — 跨会话查询指定对话（可加 `detail` 或 `m`）',
    '- 支持中英文叹号（`!ctx` / `！ctx`）',
  ].join('\n');
}

export function renderCardMarkdown(snapshot, mode, isCrossSession) {
  const ctx = snapshot?.context;
  const shortId = (snapshot?.conversationId || 'unknown').slice(0, 8);
  const titleSuffix = isCrossSession ? `（会话 \`${shortId}\`）` : `（当前会话 \`${shortId}\`）`;

  if (!snapshot?.found || !ctx || (!ctx.usedTokens && (snapshot?.tokens?.turns ?? 0) === 0)) {
    return [
      `### 📊 上下文占用${titleSuffix}`,
      '当前对话尚未产生模型调用记录（`0 tokens`），发送任意正常消息后再执行 `!ctx` 即可查看。',
    ].join('\n');
  }

  const usedPct = Number.isFinite(ctx.usedPct) ? ctx.usedPct : 0;
  const usedTok = ctx.usedTokens ?? 0;
  const budgetTok = ctx.effectiveBudgetTokens ?? ctx.autoCompactTokens ?? 0;
  const physTok = ctx.physicalWindowTokens ?? 0;
  const modelName = ctx.modelInfo?.displayName || ctx.modelInfo?.id || 'unknown';
  const turns = snapshot?.tokens?.turns ?? 0;
  const compactionCount = snapshot?.subagents?.parent?.compactionCount ?? 0;

  const lines = [
    `### ${levelIcon(usedPct)} 上下文占用${titleSuffix}`,
    `- **水位**：\`[${renderBar(usedPct)}]\` **${usedPct.toFixed(1)}%**（\`${fmtTok(usedTok)}\` / \`${fmtTok(budgetTok)}\` 自动压缩线${physTok > budgetTok ? ` · 物理窗口 \`${fmtTok(physTok)}\`` : ''}）`,
    `- **模型**：\`${modelName}\` · 已交互 **${turns}** 轮${compactionCount > 0 ? ` · 已压缩 **${compactionCount}** 次` : ''}`,
    `- **缓存**：${formatCacheLine(snapshot.cache)}`,
    `- **护航**：${formatCompactionLine(ctx, snapshot.compaction)}`,
  ];

  const hogs = Array.isArray(ctx.topHogs) ? ctx.topHogs.slice(0, 3) : [];
  if (hogs.length > 0) {
    const hogParts = hogs.map((h) => `\`${formatHogTarget(h)}\` (${fmtTok(h.estimatedTokens)})`);
    lines.push(`- **Top 占用**：${hogParts.join(' · ')}`);
  }

  const childCount = snapshot?.subagents?.childrenAggregate?.count ?? 0;
  if (childCount > 0) {
    const share = snapshot?.subagents?.combinedTotal?.subagentSharePct ?? 0;
    const combinedTok = snapshot?.subagents?.combinedTotal?.totalTokens ?? 0;
    lines.push(
      `- **子智能体**：${childCount} 个子会话 · 占比 **${share.toFixed(1)}%**（合计消耗 \`${fmtTok(combinedTok)}\`）`,
    );
  }

  if (mode !== 'detail') {
    lines.push(`> 提示：\`!ctx detail\` 看明细 · \`!ctx coach\` 召唤专家写交接/压缩词（本查询 0 Token）`);
    return lines.join('\n');
  }

  lines.push('', '#### 10 维占用拆分');
  const dims = Array.isArray(ctx.dimensions)
    ? [...ctx.dimensions].filter((d) => (d?.tokens ?? 0) > 0).sort((a, b) => b.tokens - a.tokens)
    : [];
  if (dims.length > 0) {
    for (const d of dims) {
      const pct = usedTok > 0 ? (d.tokens / usedTok) * 100 : 0;
      const label = DIM_LABELS_ZH[d.key] || d.label || d.key;
      lines.push(`- ${label}：\`${fmtTok(d.tokens)}\` (${pct.toFixed(1)}%)`);
    }
  } else {
    lines.push('- （暂无分类明细）');
  }

  const dup = ctx.duplicateReads;
  if (dup && dup.duplicateReadCount > 0) {
    lines.push(
      '',
      `#### 重复读取诊断（共 ${dup.duplicateReadCount} 次 · 约浪费 \`${fmtTok(dup.wastedTokens)}\`）`,
    );
    for (const f of (dup.files || []).slice(0, 5)) {
      const fPath = sanitizeInline(f.path || f.filePath || '(unknown)', 48);
      lines.push(`- \`${fPath}\` × ${f.count ?? f.reads ?? '?'} 次`);
    }
  }

  const tok = snapshot?.tokens;
  if (tok) {
    lines.push(
      '',
      '#### 本会话累计用量',
      `- 新鲜输入 \`${fmtTok(tok.freshInputTokens)}\` · 缓存读取 \`${fmtTok(tok.cacheReadTokens)}\` · 输出 \`${fmtTok(tok.outputTokens)}\`（含思考 \`${fmtTok(tok.thinkingTokens)}\`）`,
      `- 累计总计 \`${fmtTok(tok.totalTokens)}\` · 估算费用 \`$${(tok.costUsd ?? 0).toFixed(3)}\`（缓存节省 \`$${(tok.cacheSavedUsd ?? 0).toFixed(3)}\`）`,
    );
  }

  lines.push(
    `> 数据源：\`${ctx.dataSource || 'unknown'}\` / \`${snapshot.dbReadMode || 'transcript'}\`（本查询 0 Token）`,
  );
  return lines.join('\n');
}

export function renderCardPlainText(snapshot, mode, isCrossSession) {
  return renderCardMarkdown(snapshot, mode, isCrossSession)
    .replace(/^###\s+/gm, '')
    .replace(/^####\s+/gm, '【')
    .replace(/^(【[^\n]+)$/gm, '$1】')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '');
}
