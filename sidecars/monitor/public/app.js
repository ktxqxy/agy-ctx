// agy-ctx Aux Pane & Standalone Telemetry UI
// Pure Vanilla Browser ES Module — zero frameworks, zero external requests, zero unsafe HTML parsing.

const SVG_NS = 'http://www.w3.org/2000/svg';
const STORAGE_KEY = 'agy-ctx.ui.v1';

const CURRENCY_SYMBOLS = Object.freeze({
  USD: '$',
  CNY: '¥',
  EUR: '€',
  JPY: '¥',
  GBP: '£',
  HKD: 'HK$',
  TWD: 'NT$',
  KRW: '₩',
  SGD: 'S$',
  AUD: 'A$',
  CAD: 'C$',
});

const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW']);

const DIMENSION_ORDER = Object.freeze([
  'systemPrompt',
  'skills',
  'rules',
  'mcpTools',
  'files',
  'terminal',
  'web',
  'thinking',
  'assistant',
  'userMessages',
]);

const DIMENSION_COLORS = Object.freeze({
  systemPrompt: '#6366f1',
  skills: '#0ea5e9',
  rules: '#8b5cf6',
  mcpTools: '#06b6d4',
  files: '#10b981',
  terminal: '#f59e0b',
  web: '#ec4899',
  thinking: '#a855f7',
  assistant: '#3b82f6',
  userMessages: '#64748b',
});

const CAUSE_ORDER = Object.freeze([
  'ttl_expired',
  'likely_ttl_expired',
  'cache_evicted',
  'rewind',
  'skill',
  'tools',
  'plan_mode',
  'system_message',
  'error',
  'compaction',
  'model_switch',
]);

const STRUCTURAL_CAUSES = new Set(['compaction', 'model_switch']);

const CAUSE_COLORS = Object.freeze({
  ttl_expired: '#f59e0b',
  likely_ttl_expired: '#fbbf24',
  cache_evicted: '#ec4899',
  rewind: '#ef4444',
  skill: '#0ea5e9',
  tools: '#06b6d4',
  plan_mode: '#8b5cf6',
  system_message: '#a855f7',
  error: '#f87171',
  compaction: '#6366f1',
  model_switch: '#3b82f6',
});

const I18N = Object.freeze({
  en: {
    // Header & Global
    currencyLabel: 'Currency',
    sessionLabel: 'Session',
    tabContext: 'Context',
    tabUsage: 'Usage',
    tabCache: 'Cache',
    tabAudit: 'Audit',
    statusLive: 'Live',
    statusPaused: 'Paused',
    statusConnecting: 'Connecting',
    statusReconnecting: 'Reconnecting',
    toggleLiveHint: 'Click to pause or resume live SSE stream',
    themeAuto: 'Auto',
    themeDark: 'Dark',
    themeLight: 'Light',
    refreshHint: 'Refresh telemetry now',
    noSessions: 'No conversations discovered',
    activeTag: 'Active',
    updatedJustNow: 'just now',
    updatedAgo: '{time} ago',
    loading: 'Loading telemetry...',
    loadErrorPrefix: 'Telemetry notice:',
    noSessionData: 'No conversation telemetry found yet. Start or select an Antigravity session.',

    // Context Tab
    ctxHeroTitle: 'Context Window',
    ctxUsedOfBudget: '{used} / {budget}',
    ctxFreeSpace: 'Free Space',
    ctxOverflow: 'Over Budget',
    ctxSessionCost: 'Session Cost',
    ctxCacheHit: 'Cache Hit',
    ctxTurns: 'Turns',
    ctxCeilingBadge: '{auto} auto-compact / {physical} physical',
    ctxPostCompactPending: 'Post-Compact Pending',
    ctxPlanner: 'Planner',
    ctxExecutor: 'Executor',
    ctxGens: '{n} gens',
    ctxCompactionsShort: '{n} compact',
    ctxDimTitle: '10-Dimension Breakdown',
    ctxDimSub: 'Exact apportionment (sum = used)',
    ctxDimHoverHint: 'Hover a segment or row to inspect',
    ctxDimEmpty: 'No context tokens measured yet.',
    ctxEconTitle: 'Compaction Economics',
    ctxReadAmp: 'Read Amplification',
    ctxReadAmpSub: '{cum} prompt / {net} net',
    ctxSavings10: 'Est. 10-Turn Savings',
    ctxGrowthTurn: 'Avg Growth / Turn',
    ctxTurnsLeft: 'Turns to Opt / Auto',
    ctxOptimalBand: 'Optimal Band',
    ctxAutoLine: 'Auto',
    ctxCurrentFill: 'Now',
    ctxBaseline: 'Base',
    ctxRoiTitle: 'Compaction ROI History',
    ctxRoiEmpty: 'No compactions recorded in this session yet.',
    ctxRoiSummary: '{count} compactions · Freed {freed} · Rework {rework} · Net {net}',
    ctxFreed: 'Freed',
    ctxRework: '10-turn rework',
    ctxRereads: '{n} re-reads',
    ctxNetRoi: 'ROI {ratio}',
    ctxHogsTitle: 'Top Context Hogs',
    ctxHogsEmpty: 'No large tool or file payloads captured in this session.',
    ctxDupTitle: 'Duplicate File Reads',
    ctxDupClean: 'No redundant file reads detected.',
    ctxDupSummary: '{count} redundant reads (~{tokens} wasted)',
    ctxDupRowMeta: '{reads} reads ({dup} dup)',
    ctxTurnTag: 'Turn #{n}',
    ctxStepTag: 'Step #{n}',

    // Dimensions
    dim_systemPrompt: 'System Prompt',
    dim_skills: 'Skills',
    dim_rules: 'Rules',
    dim_mcpTools: 'MCP Tools',
    dim_files: 'Files',
    dim_terminal: 'Terminal',
    dim_web: 'Web',
    dim_thinking: 'Thinking',
    dim_assistant: 'Assistant',
    dim_userMessages: 'User Messages',

    // Recommendations
    rec_stay: 'Stay',
    rec_prepare: 'Prepare',
    rec_compact_now: 'Compact Now',
    rec_overdue: 'Overdue',
    rec_insufficient_data: 'Need More Turns',

    // Data & Budget Sources
    src_provider_usage: 'Provider Usage',
    src_post_compact_estimate: 'Post-Compact Est.',
    src_client_estimate: 'Client Estimate',
    src_transcript: 'Transcript',
    src_empty: 'Empty',
    bs_host_auto_compact: 'Host Auto-Compact',
    bs_env_override: 'Env Override',
    bs_model_catalog_auto: 'Model Auto-Compact',
    bs_model_catalog_physical: 'Physical Window',

    // Usage Tab
    usageFiltersTitle: 'Usage Ledger Filters',
    rangeLabel: 'Range',
    sourceLabel: 'Source',
    anomalyLabel: 'Filter',
    range_today: 'Today',
    range_24h: '24h',
    range_7d: '7d',
    range_30d: '30d',
    range_all: 'All',
    source_all: 'All',
    source_cli: 'CLI',
    source_desktop: 'Desktop',
    anomaly_all: 'All',
    anomaly_slow_ttft: 'Slow TTFT',
    anomaly_low_cache: 'Low Cache',
    anomaly_compacted: 'Compacted',
    periodsTitle: '5-Period Summary',
    period_today: 'Today',
    period_week: '7 Days',
    period_month: '30 Days',
    period_year: 'Year',
    period_allTime: 'All-Time',
    tokenSplitTitle: 'Token Split & Economics',
    estCost: 'Estimated Cost',
    cacheSavings: 'Cache Savings',
    totalTokens: 'Total Tokens',
    sessionsTurns: '{s} sess · {t} turns',
    tokFresh: 'Fresh Input',
    tokCache: 'Cache Read',
    tokOutput: 'Output',
    tokThinking: 'Thinking',
    tokCompaction: 'Compaction',
    parentShare: 'Parent {p} · Subagents {sub}',
    heatmapTitle: '52-Week Activity Heatmap',
    heatmapSummary: '{days} active days · Peak {peak}/day',
    heatmapCellInfo: '{date} · {tokens} tokens · Quartile L{level}',
    heatmapLess: 'Less',
    heatmapMore: 'More',
    speedTitle: 'Speed & Latency Health',
    avgTps: 'Avg Speed',
    peakTps: 'Peak Speed',
    ttftLabel: 'TTFT P50 / P90',
    errorRateLabel: 'Errors & Retries',
    tpsSub: 'Med {med} · {n} samples',
    bufferedSub: '{n} buffered filtered',
    retriesSub: '{err} err · {ret} retries',
    routeVariantsTitle: 'Model Route Variants',
    slowTtftBanner: '{n} slow TTFT generations (>=3s or >P90) in range',
    rankedTitle: 'Breakdown by Dimension',
    dimTab_model: 'Model',
    dimTab_workspace: 'Workspace',
    dimTab_session: 'Session',
    dimTab_source: 'Source',
    rankedEmpty: 'No usage entries match the active filters.',
    clickToInspect: 'Click to inspect session',
    savedLabel: 'Saved {val}',
    cachePctShort: 'Cache {pct}',

    // Cache Tab
    cacheHeroTitle: 'Prompt Cache Forensics',
    cacheEfficiency: 'Efficiency Score',
    cacheSavedVsWasted: 'Saved / Wasted',
    cacheAvoidableBreaks: 'Avoidable Breaks',
    cacheOfTotalBreaks: 'of {total} total breaks',
    cacheWarmthTitle: 'Live Cache Warmth & Adaptive TTL',
    warmth_warm: 'Warm',
    warmth_cooling: 'Cooling',
    warmth_expired: 'Expired',
    warmth_unknown: 'Unknown',
    warmthElapsedTtl: 'Elapsed {elapsed} / TTL {ttl}',
    warmthRemainingLabel: 'Remaining warm window',
    warmthNoTurn: 'No measured turn timestamp yet.',
    ttlTableTitle: 'Adaptive Per-Model TTL',
    ttlEmpty: 'No per-model TTL estimates yet.',
    ttl_learned: 'Learned',
    ttl_prior: 'Prior',
    ttl_override: 'Override',
    ttlSamples: '{n} samples (eff {eff})',
    survivalTitle: '8-Bucket Empirical Survival Curve',
    survivalHint: 'Clean inter-turn survival probability by idle gap',
    survivalHover: '{label}: {rate} ({hits}/{total} hits)',
    survivalNoSamples: 'No clean inter-turn gap observations yet.',
    causesTitle: 'Cause Attribution Breakdown',
    causesClean: 'Zero prompt-cache breaks detected in this session.',
    eventsTitle: 'Cache Break Events',
    eventsEmpty: 'No cache break events recorded.',
    avoidableTag: 'Avoidable',
    structuralTag: 'Structural',
    routeShiftTag: 'Route Shift',
    gapVsTtl: 'Gap {gap} / TTL {ttl}',
    wastedTag: 'Wasted {tokens}',

    // Cache Causes
    cause_ttl_expired: 'TTL Expired',
    cause_likely_ttl_expired: 'Likely TTL Expired',
    cause_cache_evicted: 'Provider Evicted',
    cause_rewind: 'History Rewind',
    cause_skill: 'Skill Loaded',
    cause_tools: 'Tools Changed',
    cause_plan_mode: 'Plan Mode Toggle',
    cause_system_message: 'System Message',
    cause_error: 'Error / Retry',
    cause_compaction: 'Compaction',
    cause_model_switch: 'Model Switch',

    // Audit & Agents Tab
    auditTitle: 'Startup Tax Audit',
    rescanBtn: 'Re-scan',
    alwaysOnBaseline: 'Turn-0 Always-On',
    onDemandFootprint: 'On-Demand Pool',
    filesScanned: 'Files Scanned',
    auditAlwaysOn: 'Always-On',
    auditOnDemand: 'On-Demand',
    auditWarningsTitle: 'Optimization Warnings',
    auditNoItems: 'No workspace customization files (rules, skills, MCP configs) found.',
    cat_workspaceInstructions: 'Instructions',
    cat_rules: 'Rules',
    cat_skillsIndex: 'Skills Index',
    cat_mcpSchemas: 'MCP Schemas',
    cat_onDemand: 'On-Demand',

    subagentTitle: 'Subagent Rollup & Runaway Guard',
    parentAgent: 'Parent Session',
    childAgents: 'Child Subagents',
    combinedTotal: 'Combined Total',
    subagentShare: '{pct} subagent share',
    noSubagents: 'No child subagent invocations recorded for this session.',
    subagentDepth: 'Depth {d}',
    subagentFill: 'Fill {pct}',
    subagentCyclesNote: 'Guard: {cycles} cycle(s) skipped · {caps} depth-cap hit(s)',
    alert_HIGH_CONTEXT_FILL: 'High Context Fill',
    alert_EXCESSIVE_TURNS: 'Excessive Turns',
    alert_LOW_CACHE_HIT: 'Low Cache Hit',
    alert_DEEP_NESTING: 'Deep Nesting',
    alert_HIGH_ERROR_RATE: 'High Error Rate',

    quotaTitle: 'Account Quota Pools',
    loadQuotaBtn: 'Load Quota',
    refreshQuotaBtn: 'Refresh Quota',
    loadingQuotaBtn: 'Loading...',
    quotaOnDemandHint:
      'Account quota loads on demand so initial page render stays instant. Click Load Quota to query local quota pools.',
    quotaUnavailable: 'Quota telemetry unavailable: {err}',
    quotaRemaining: '{pct} left',
    quotaUsed: '{pct} used',
    quotaResetIn: 'Resets in {time}',
    quotaExhaustIn: 'Exhausts in ~{time}',
    quotaSafePace: 'Safe at current pace',
    quotaExpired: 'Window reset / expired',
    quotaPaceMarkerHint: 'Marker = steady elapsed pace ({pct})',
    pace_under_pace: 'Under Pace',
    pace_on_pace: 'On Pace',
    pace_fast: 'Fast Burn',
    pace_critical: 'Critical',
    pace_expired: 'Expired',
    pace_unknown: 'Unknown',
    quotaCachedTag: 'Cached',
    quotaStaleTag: 'Stale',

    exportTitle: 'Export Reports',
    exportScopeLabel: 'Scope',
    scope_session: 'Current Session',
    scope_usage: 'Usage Ledger',
    scope_all: 'Full Report',
    exportJson: 'Export JSON',
    exportCsv: 'Export CSV',
    exportMd: 'Export Markdown',
  },

  zh: {
    // Header & Global
    currencyLabel: '币种',
    sessionLabel: '会话',
    tabContext: '上下文',
    tabUsage: '用量账本',
    tabCache: '缓存取证',
    tabAudit: '审计代理',
    statusLive: '实时',
    statusPaused: '已暂停',
    statusConnecting: '连接中',
    statusReconnecting: '重连中',
    toggleLiveHint: '点击暂停或恢复 SSE 实时推送',
    themeAuto: '自动',
    themeDark: '深色',
    themeLight: '浅色',
    refreshHint: '立即刷新数据',
    noSessions: '未发现会话记录',
    activeTag: '当前',
    updatedJustNow: '刚刚',
    updatedAgo: '{time}前',
    loading: '正在加载遥测数据...',
    loadErrorPrefix: '遥测提示：',
    noSessionData: '暂无会话上下文数据，请先启动或选择一个 Antigravity 会话。',

    // Context Tab
    ctxHeroTitle: '上下文窗口',
    ctxUsedOfBudget: '{used} / {budget}',
    ctxFreeSpace: '剩余空间',
    ctxOverflow: '超出预算',
    ctxSessionCost: '会话估算成本',
    ctxCacheHit: '缓存命中率',
    ctxTurns: '交互轮次',
    ctxCeilingBadge: '{auto} 自动压缩 / {physical} 物理上限',
    ctxPostCompactPending: '压缩后待测量',
    ctxPlanner: '规划模型',
    ctxExecutor: '执行模型',
    ctxGens: '{n} 次生成',
    ctxCompactionsShort: '{n} 次压缩',
    ctxDimTitle: '10 维上下文分解',
    ctxDimSub: '精确配额分摊（总和 = 已用）',
    ctxDimHoverHint: '悬停色块或条目查看详情',
    ctxDimEmpty: '尚未测量到上下文 Token。',
    ctxEconTitle: '压缩经济学',
    ctxReadAmp: '读放大倍数',
    ctxReadAmpSub: '{cum} 累计提示 / {net} 净增',
    ctxSavings10: '未来 10 轮预计节省',
    ctxGrowthTurn: '单轮均增',
    ctxTurnsLeft: '距最优 / 自动压缩轮数',
    ctxOptimalBand: '最优压缩带',
    ctxAutoLine: '自动线',
    ctxCurrentFill: '当前',
    ctxBaseline: '基线',
    ctxRoiTitle: '历史压缩 ROI 记录',
    ctxRoiEmpty: '本会话尚未发生上下文压缩。',
    ctxRoiSummary: '共 {count} 次压缩 · 释放 {freed} · 返工重读 {rework} · 净收益 {net}',
    ctxFreed: '释放',
    ctxRework: '10 轮内重读返工',
    ctxRereads: '重读 {n} 次',
    ctxNetRoi: '净 ROI {ratio}',
    ctxHogsTitle: '上下文占用 Top 10',
    ctxHogsEmpty: '本会话暂未记录到大体积工具或文件读取负载。',
    ctxDupTitle: '重复文件读取告警',
    ctxDupClean: '未检测到冗余重复读文件。',
    ctxDupSummary: '检测到 {count} 次冗余读取（约浪费 {tokens}）',
    ctxDupRowMeta: '共读 {reads} 次（冗余 {dup} 次）',
    ctxTurnTag: '第 {n} 轮',
    ctxStepTag: '步骤 #{n}',

    // Dimensions
    dim_systemPrompt: '系统提示词',
    dim_skills: '技能 Skills',
    dim_rules: '规则 Rules',
    dim_mcpTools: 'MCP 工具',
    dim_files: '文件读写',
    dim_terminal: '终端输出',
    dim_web: '网页检索',
    dim_thinking: '深度思考',
    dim_assistant: '助手回复',
    dim_userMessages: '用户消息',

    // Recommendations
    rec_stay: '保持当前',
    rec_prepare: '准备压缩',
    rec_compact_now: '建议立即压缩',
    rec_overdue: '已过最优区',
    rec_insufficient_data: '轮次不足',

    // Data & Budget Sources
    src_provider_usage: '模型账单实测',
    src_post_compact_estimate: '压缩后估算',
    src_client_estimate: '宿主客户端估算',
    src_transcript: '日志流测量',
    src_empty: '空会话',
    bs_host_auto_compact: '宿主自动压缩线',
    bs_env_override: '环境变量覆盖',
    bs_model_catalog_auto: '模型默认压缩线',
    bs_model_catalog_physical: '物理窗口上限',

    // Usage Tab
    usageFiltersTitle: '账本筛选条件',
    rangeLabel: '范围',
    sourceLabel: '来源',
    anomalyLabel: '异常筛查',
    range_today: '今日',
    range_24h: '24小时',
    range_7d: '7天',
    range_30d: '30天',
    range_all: '全部',
    source_all: '全部',
    source_cli: 'CLI',
    source_desktop: 'Desktop',
    anomaly_all: '全部',
    anomaly_slow_ttft: '慢首字 TTFT',
    anomaly_low_cache: '低缓存命中',
    anomaly_compacted: '发生过压缩',
    periodsTitle: '5 周期汇总',
    period_today: '今日',
    period_week: '近 7 天',
    period_month: '近 30 天',
    period_year: '近一年',
    period_allTime: '历史累计',
    tokenSplitTitle: 'Token 构成与成本节省',
    estCost: '估算成本',
    cacheSavings: '缓存节省',
    totalTokens: '总 Token 量',
    sessionsTurns: '{s} 会话 · {t} 轮',
    tokFresh: '新输入',
    tokCache: '缓存命中',
    tokOutput: '输出回复',
    tokThinking: '思考推理',
    tokCompaction: '压缩开销',
    parentShare: '主会话 {p} · 子代理 {sub}',
    heatmapTitle: '52 周自适应分位热力图',
    heatmapSummary: '活跃 {days} 天 · 单日峰值 {peak}',
    heatmapCellInfo: '{date} · {tokens} Token · 分位 L{level}',
    heatmapLess: '低',
    heatmapMore: '高',
    speedTitle: '吞吐速度与健康度',
    avgTps: '平均速度',
    peakTps: '峰值速度',
    ttftLabel: '首字延迟 P50 / P90',
    errorRateLabel: '错误率与重试',
    tpsSub: '中位 {med} · {n} 样本',
    bufferedSub: '已过滤 {n} 次缓冲刷写',
    retriesSub: '{err} 错误 · {ret} 重试',
    routeVariantsTitle: '模型路由变体',
    slowTtftBanner: '当前范围检出 {n} 次慢首字生成（>=3秒 或 >P90）',
    rankedTitle: '多维排行明细',
    dimTab_model: '按模型',
    dimTab_workspace: '按工作区',
    dimTab_session: '按会话',
    dimTab_source: '按来源',
    rankedEmpty: '当前筛选条件下无匹配的用量记录。',
    clickToInspect: '点击切换查看该会话',
    savedLabel: '省 {val}',
    cachePctShort: '缓存 {pct}',

    // Cache Tab
    cacheHeroTitle: '提示缓存取证分析',
    cacheEfficiency: '缓存效率分',
    cacheSavedVsWasted: '节省 / 浪费 Token',
    cacheAvoidableBreaks: '可避免断档',
    cacheOfTotalBreaks: '共 {total} 次缓存失效',
    cacheWarmthTitle: '实时缓存余温与自适应 TTL',
    warmth_warm: '温热命中',
    warmth_cooling: '临近冷却',
    warmth_expired: '已过期',
    warmth_unknown: '未知',
    warmthElapsedTtl: '已闲置 {elapsed} / 预测 TTL {ttl}',
    warmthRemainingLabel: '预计剩余温热时间',
    warmthNoTurn: '尚未采集到带时间戳的轮次。',
    ttlTableTitle: '各模型家族自适应 TTL',
    ttlEmpty: '暂无模型 TTL 估计记录。',
    ttl_learned: '实测学习',
    ttl_prior: '先验默认',
    ttl_override: '手动覆盖',
    ttlSamples: '{n} 样本（有效 {eff}）',
    survivalTitle: '8 档间隔缓存存活率曲线',
    survivalHint: '按轮次间隔统计的纯净缓存存活概率',
    survivalHover: '{label}：存活 {rate}（{hits}/{total} 命中）',
    survivalNoSamples: '暂无纯净轮次间隔样本。',
    causesTitle: '失效根因归因分布',
    causesClean: '本会话零缓存断档，命中表现极佳。',
    eventsTitle: '缓存失效事件时间线',
    eventsEmpty: '暂无缓存失效事件记录。',
    avoidableTag: '可避免',
    structuralTag: '结构性重置',
    routeShiftTag: '路由漂移',
    gapVsTtl: '间隔 {gap} / TTL {ttl}',
    wastedTag: '浪费 {tokens}',

    // Cache Causes
    cause_ttl_expired: '闲置超时过期',
    cause_likely_ttl_expired: '疑似临期过期',
    cause_cache_evicted: '服务端驱逐',
    cause_rewind: '对话回退',
    cause_skill: '动态加载技能',
    cause_tools: '工具定义变更',
    cause_plan_mode: '计划模式切换',
    cause_system_message: '系统消息注入',
    cause_error: '报错或重试',
    cause_compaction: '上下文压缩',
    cause_model_switch: '切换模型',

    // Audit & Agents Tab
    auditTitle: '启动税与配置审计',
    rescanBtn: '重新扫描',
    alwaysOnBaseline: 'Turn-0 常驻基线',
    onDemandFootprint: '按需加载池',
    filesScanned: '已扫描文件',
    auditAlwaysOn: '常驻加载',
    auditOnDemand: '按需加载',
    auditWarningsTitle: '优化告警',
    auditNoItems: '未扫描到工作区或全局定制文件（规则、技能、MCP 配置）。',
    cat_workspaceInstructions: '项目指令',
    cat_rules: '常驻规则',
    cat_skillsIndex: '技能索引',
    cat_mcpSchemas: 'MCP 协议',
    cat_onDemand: '按需主体',

    subagentTitle: '子代理汇总与失控哨兵',
    parentAgent: '主会话',
    childAgents: '子代理合计',
    combinedTotal: '树状总计',
    subagentShare: '子代理占比 {pct}',
    noSubagents: '本会话未调用任何子代理。',
    subagentDepth: '深度 {d}',
    subagentFill: '填充 {pct}',
    subagentCyclesNote: '安全防护：已跳过 {cycles} 处环路 · 触发 {caps} 次深度上限',
    alert_HIGH_CONTEXT_FILL: '上下文高水位',
    alert_EXCESSIVE_TURNS: '轮次过多',
    alert_LOW_CACHE_HIT: '缓存命中过低',
    alert_DEEP_NESTING: '嵌套过深',
    alert_HIGH_ERROR_RATE: '错误率偏高',

    quotaTitle: '账号配额池',
    loadQuotaBtn: '加载配额',
    refreshQuotaBtn: '刷新配额',
    loadingQuotaBtn: '查询中...',
    quotaOnDemandHint: '为保证首屏毫秒级打开，账号配额采用按需查询。点击“加载配额”获取本地配额池进度。',
    quotaUnavailable: '配额暂不可用：{err}',
    quotaRemaining: '剩余 {pct}',
    quotaUsed: '已用 {pct}',
    quotaResetIn: '{time} 后重置',
    quotaExhaustIn: '按当前速率约 {time} 耗尽',
    quotaSafePace: '按当前速率可撑至重置',
    quotaExpired: '窗口已重置/过期',
    quotaPaceMarkerHint: '竖线 = 匀速消耗参考线（已过 {pct}）',
    pace_under_pace: '节奏充裕',
    pace_on_pace: '匀速正常',
    pace_fast: '消耗偏快',
    pace_critical: '即将耗尽',
    pace_expired: '已过期',
    pace_unknown: '未知',
    quotaCachedTag: '缓存',
    quotaStaleTag: '旧缓存',

    exportTitle: '报告导出',
    exportScopeLabel: '导出范围',
    scope_session: '当前会话',
    scope_usage: '用量账本',
    scope_all: '完整综合报告',
    exportJson: '导出 JSON',
    exportCsv: '导出 CSV',
    exportMd: '导出 Markdown',
  },
});

// ---------------------------------------------------------------------------
// Safe DOM & SVG Builders (XSS-proof by construction)
// ---------------------------------------------------------------------------

function appendChildSafe(parent, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const item of child) appendChildSafe(parent, item);
    return;
  }
  if (child instanceof Node) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

function el(tag, attrs = null, children = null) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'class' || key === 'className') {
        node.className = String(val);
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== undefined && sv !== null) node.style[sk] = String(sv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === 'disabled' || key === 'hidden' || key === 'selected' || key === 'checked') {
        node[key] = Boolean(val);
      } else if (key === 'value') {
        node.value = String(val);
      } else {
        node.setAttribute(key, val === true ? '' : String(val));
      }
    }
  }
  if (children !== null && children !== undefined) {
    appendChildSafe(node, children);
  }
  return node;
}

function svgEl(tag, attrs = null, children = null) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== undefined && sv !== null) node.style[sk] = String(sv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  if (children !== null && children !== undefined) {
    appendChildSafe(node, children);
  }
  return node;
}

function mount(container, ...nodes) {
  if (!container) return;
  const flat = [];
  const push = (item) => {
    if (item === null || item === undefined || item === false) return;
    if (Array.isArray(item)) {
      for (const sub of item) push(sub);
    } else if (item instanceof Node) {
      flat.push(item);
    } else {
      flat.push(document.createTextNode(String(item)));
    }
  };
  for (const n of nodes) push(n);
  container.replaceChildren(...flat);
}

// ---------------------------------------------------------------------------
// State & Persistence
// ---------------------------------------------------------------------------

function loadPrefs() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePrefs(partial) {
  try {
    const next = { ...loadPrefs(), ...partial };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors in restricted webviews
  }
}

const urlParams = new URLSearchParams(window.location.search);
const savedPrefs = loadPrefs();

const VALID_TABS = new Set(['context', 'usage', 'cache', 'audit']);
const VALID_CURRENCIES = new Set(['USD', 'CNY', 'EUR', 'JPY']);
const VALID_THEMES = new Set(['auto', 'dark', 'light']);
const VALID_RANGES = new Set(['today', '24h', '7d', '30d', 'all']);
const VALID_SOURCES = new Set(['all', 'cli', 'desktop']);
const VALID_DIMS = new Set(['model', 'workspace', 'session', 'source']);
const VALID_ANOMALIES = new Set(['all', 'slow-ttft', 'low-cache', 'compacted']);

const initialLang =
  urlParams.get('lang') === 'zh' || urlParams.get('lang') === 'en'
    ? urlParams.get('lang')
    : savedPrefs.lang === 'zh' || savedPrefs.lang === 'en'
      ? savedPrefs.lang
      : navigator.language && navigator.language.toLowerCase().startsWith('zh')
        ? 'zh'
        : 'en';

const initialCurrency = VALID_CURRENCIES.has((urlParams.get('currency') || '').toUpperCase())
  ? urlParams.get('currency').toUpperCase()
  : VALID_CURRENCIES.has(savedPrefs.currency)
    ? savedPrefs.currency
    : 'USD';

const initialTheme = VALID_THEMES.has(savedPrefs.theme) ? savedPrefs.theme : 'auto';
const initialTab = VALID_TABS.has(urlParams.get('tab'))
  ? urlParams.get('tab')
  : VALID_TABS.has(savedPrefs.tab)
    ? savedPrefs.tab
    : 'context';

const state = {
  lang: initialLang,
  currency: initialCurrency,
  theme: initialTheme,
  tab: initialTab,
  uiToken: urlParams.get('token') || '',
  sessionId: urlParams.get('session') || '',
  sessions: [],
  activeConversationId: null,

  snapshot: null,
  snapshotReceivedAtMs: null,
  usage: null,
  usageLoading: false,
  usageDirty: true,
  audit: null,
  auditLoading: false,
  auditWorkspaceKey: null,
  quota: null,
  quotaLoading: false,
  autoLoadQuota: urlParams.get('quota') === '1',

  usageRange: VALID_RANGES.has(savedPrefs.usageRange) ? savedPrefs.usageRange : '7d',
  usageSource: VALID_SOURCES.has(savedPrefs.usageSource) ? savedPrefs.usageSource : 'all',
  usageDim: VALID_DIMS.has(savedPrefs.usageDim) ? savedPrefs.usageDim : 'model',
  usageAnomaly: VALID_ANOMALIES.has(savedPrefs.usageAnomaly) ? savedPrefs.usageAnomaly : 'all',
  exportScope: savedPrefs.exportScope || 'all',

  sseStatus: 'connecting', // 'live' | 'paused' | 'connecting' | 'reconnecting'
  paused: false,
  sseSource: null,
  sseRetryCount: 0,
  sseReconnectTimer: null,
  lastHeartbeatMs: null,
  lastError: null,
};

// ---------------------------------------------------------------------------
// I18N & Formatting Helpers
// ---------------------------------------------------------------------------

function t(key, vars = null) {
  const dict = I18N[state.lang] || I18N.en;
  let str = dict[key] ?? I18N.en[key] ?? key;
  if (vars && typeof vars === 'object') {
    for (const [vk, vv] of Object.entries(vars)) {
      str = str.replaceAll(`{${vk}}`, String(vv));
    }
  }
  return str;
}

function formatTokens(n, precision = 1) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (state.lang === 'zh') {
    if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(precision)}亿`;
    if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(precision)}万`;
    return `${abs === 0 ? '' : sign}${Math.round(abs)}`;
  }
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(precision)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(precision)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(precision)}K`;
  return `${abs === 0 ? '' : sign}${Math.round(abs)}`;
}

function formatCurrency(amount, currency = state.currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const code = String(currency || 'USD').toUpperCase();
  const sym = CURRENCY_SYMBOLS[code] || `${code} `;
  const zeroDec = ZERO_DECIMAL_CURRENCIES.has(code);
  const abs = Math.abs(amount);
  const decimals = zeroDec ? 0 : abs > 0 && abs < 0.01 ? 3 : 2;
  const roundedZero = abs < Math.pow(10, -(decimals + 1));
  const sign = !roundedZero && amount < 0 ? '-' : '';
  return `${sign}${sym}${(roundedZero ? 0 : abs).toFixed(decimals)}`;
}

function formatPercent(pct, decimals = 1) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—';
  return `${pct.toFixed(decimals)}%`;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);
  const zh = state.lang === 'zh';
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  if (clamped < 60_000) {
    const s = (clamped / 1000).toFixed(1);
    if (Number(s) < 60) return zh ? `${s}秒` : `${s}s`;
  }
  if (clamped < 3_600_000) {
    const totalSec = Math.round(clamped / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    if (m < 60) {
      return zh ? (s > 0 ? `${m}分${s}秒` : `${m}分`) : s > 0 ? `${m}m ${s}s` : `${m}m`;
    }
  }
  if (clamped < 86_400_000) {
    const totalMin = Math.round(clamped / 60_000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h < 24) {
      return zh ? (m > 0 ? `${h}小时${m}分` : `${h}小时`) : m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
  }
  const totalH = Math.round(clamped / 3_600_000);
  const d = Math.floor(totalH / 24);
  const h = totalH % 24;
  return zh ? (h > 0 ? `${d}天${h}小时` : `${d}天`) : h > 0 ? `${d}d ${h}h` : `${d}d`;
}

function formatClockCountdown(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function shortId(id, len = 8) {
  if (typeof id !== 'string' || !id) return '—';
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

function compactPath(p, maxLen = 46) {
  if (typeof p !== 'string' || !p) return '—';
  if (p.length <= maxLen) return p;
  const parts = p.split('/');
  if (parts.length >= 3) {
    const tail = parts.slice(-2).join('/');
    if (tail.length + 2 <= maxLen) return `…/${tail}`;
  }
  return `…${p.slice(-(maxLen - 1))}`;
}

function formatTps(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${val.toFixed(1)} tok/s`;
}

function formatBudgetSource(src) {
  if (!src) return '—';
  const key = `bs_${String(src).replace(/-/g, '_')}`;
  const translated = t(key);
  return translated === key ? src : translated;
}

function formatDataSource(src) {
  if (!src) return '—';
  const key = `src_${String(src).replace(/-/g, '_')}`;
  const translated = t(key);
  return translated === key ? src : translated;
}

function formatRecommendation(rec) {
  if (!rec) return t('rec_insufficient_data');
  const key = `rec_${String(rec).replace(/-/g, '_')}`;
  return t(key);
}

function recTone(rec) {
  if (rec === 'overdue') return 'pill-coral';
  if (rec === 'compact-now') return 'pill-amber';
  if (rec === 'prepare') return 'pill-sky';
  if (rec === 'stay') return 'pill-emerald';
  return 'pill-slate';
}

function paceTone(status) {
  if (status === 'critical') return 'pill-coral';
  if (status === 'fast') return 'pill-amber';
  if (status === 'on-pace') return 'pill-sky';
  if (status === 'under-pace') return 'pill-emerald';
  return 'pill-slate';
}

function warmthTone(status) {
  if (status === 'warm') return 'pill-emerald';
  if (status === 'cooling') return 'pill-amber';
  if (status === 'expired') return 'pill-coral';
  return 'pill-slate';
}

function warmthBarColor(status) {
  if (status === 'warm') return 'var(--accent-emerald)';
  if (status === 'cooling') return 'var(--accent-amber)';
  if (status === 'expired') return 'var(--accent-coral)';
  return 'var(--accent-slate)';
}

function categoryPillClass(cat) {
  if (cat === 'file_read' || cat === 'file_edit') return 'pill-emerald';
  if (cat === 'shell') return 'pill-amber';
  if (cat === 'web') return 'pill-violet';
  if (cat === 'mcp') return 'pill-sky';
  return 'pill-indigo';
}

// ---------------------------------------------------------------------------
// DOM Element References & Header Controls
// ---------------------------------------------------------------------------

const dom = {
  sseStatusBtn: document.getElementById('sse-status-btn'),
  sseStatusLabel: document.getElementById('sse-status-label'),
  currencySelect: document.getElementById('currency-select'),
  langToggleBtn: document.getElementById('lang-toggle-btn'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  sessionSelect: document.getElementById('session-select'),
  lastUpdatedLabel: document.getElementById('last-updated-label'),
  globalAlert: document.getElementById('global-alert'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn[role="tab"]')),
  panels: {
    context: document.getElementById('panel-context'),
    usage: document.getElementById('panel-usage'),
    cache: document.getElementById('panel-cache'),
    audit: document.getElementById('panel-audit'),
  },
};

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const labelMap = {
    auto: t('themeAuto'),
    dark: t('themeDark'),
    light: t('themeLight'),
  };
  dom.themeToggleBtn.textContent = labelMap[state.theme] || t('themeAuto');
}

function applyLanguageChrome() {
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  dom.langToggleBtn.textContent = state.lang === 'zh' ? '中文' : 'EN';
  dom.currencySelect.value = state.currency;
  dom.refreshBtn.title = t('refreshHint');
  dom.sseStatusBtn.title = t('toggleLiveHint');

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    if (key) node.textContent = t(key);
  }
  applyTheme();
  updateSseStatusUi();
  renderSessionSelector();
  updateLastUpdatedLabel();
}

function updateSseStatusUi() {
  const btn = dom.sseStatusBtn;
  btn.classList.remove('status-live', 'status-paused', 'status-connecting', 'status-reconnecting');
  btn.classList.add(`status-${state.sseStatus}`);
  const labelKey =
    state.sseStatus === 'live'
      ? 'statusLive'
      : state.sseStatus === 'paused'
        ? 'statusPaused'
        : state.sseStatus === 'reconnecting'
          ? 'statusReconnecting'
          : 'statusConnecting';
  dom.sseStatusLabel.textContent = t(labelKey);
}

function showGlobalAlert(message) {
  if (!message) {
    dom.globalAlert.hidden = true;
    dom.globalAlert.textContent = '';
    return;
  }
  dom.globalAlert.textContent = `${t('loadErrorPrefix')} ${message}`;
  dom.globalAlert.hidden = false;
}

function updateLastUpdatedLabel() {
  if (!state.snapshotReceivedAtMs) {
    dom.lastUpdatedLabel.textContent = '';
    return;
  }
  const ageMs = Math.max(0, Date.now() - state.snapshotReceivedAtMs);
  if (ageMs < 3000) {
    dom.lastUpdatedLabel.textContent = t('updatedJustNow');
  } else {
    dom.lastUpdatedLabel.textContent = t('updatedAgo', { time: formatDuration(ageMs) });
  }
}

function renderSessionSelector() {
  const sel = dom.sessionSelect;
  const list = state.sessions;
  const options = [];

  if (!list.length) {
    options.push(el('option', { value: '', text: t('noSessions') }));
  } else {
    for (const s of list) {
      const ws = s.workspaceName || 'workspace';
      const src = s.sourceKind ? String(s.sourceKind).toUpperCase() : '';
      const activeMark =
        state.activeConversationId && s.conversationId === state.activeConversationId
          ? ` [${t('activeTag')}]`
          : '';
      const walMark = s.hasActiveWal ? ' ●' : '';
      const label = `${ws} · ${shortId(s.conversationId, 10)}${src ? ` · ${src}` : ''}${activeMark}${walMark}`;
      options.push(
        el('option', {
          value: s.conversationId,
          text: label,
          selected: s.conversationId === state.sessionId,
        }),
      );
    }
  }

  mount(sel, options);
  if (state.sessionId && list.some((s) => s.conversationId === state.sessionId)) {
    sel.value = state.sessionId;
  }
}

function switchTab(nextTab) {
  if (!VALID_TABS.has(nextTab)) return;
  state.tab = nextTab;
  savePrefs({ tab: nextTab });

  for (const btn of dom.tabButtons) {
    const active = btn.dataset.tab === nextTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
  }

  for (const [name, panel] of Object.entries(dom.panels)) {
    panel.hidden = name !== nextTab;
  }

  if (nextTab === 'usage' && (!state.usage || state.usageDirty)) {
    fetchUsage();
  }
  if (nextTab === 'audit') {
    ensureAuditLoaded();
    if (state.autoLoadQuota && !state.quota && !state.quotaLoading) {
      loadQuotaOnDemand();
    }
  }
  renderActiveTab();
}

// ---------------------------------------------------------------------------
// API Fetching & Live SSE Client
// ---------------------------------------------------------------------------

async function fetchJson(url) {
  const headers = { Accept: 'application/json' };
  if (state.uiToken) {
    headers['X-Antigravity-UI-Token'] = state.uiToken;
  }
  const res = await fetch(url, {
    headers,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function fetchSessions({ silent = false } = {}) {
  try {
    const data = await fetchJson('./api/sessions');
    state.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    state.activeConversationId = data?.activeConversationId || null;

    if (!state.sessionId) {
      state.sessionId =
        state.activeConversationId ||
        (state.sessions[0] ? state.sessions[0].conversationId : '');
    } else if (
      state.sessions.length > 0 &&
      !state.sessions.some((s) => s.conversationId === state.sessionId)
    ) {
      // Keep explicit ?session if server can still resolve it; otherwise keep dropdown synced
      state.sessions.unshift({
        conversationId: state.sessionId,
        workspaceName: shortId(state.sessionId, 12),
        sourceKind: 'custom',
      });
    }
    renderSessionSelector();
  } catch (err) {
    if (!silent) {
      showGlobalAlert(err instanceof Error ? err.message : String(err));
    }
  }
}

function buildSnapshotQuery({ includeQuota = false, includeAudit = false } = {}) {
  const q = new URLSearchParams();
  if (state.sessionId) q.set('session', state.sessionId);
  q.set('currency', state.currency);
  q.set('quota', includeQuota ? '1' : '0');
  q.set('audit', includeAudit ? '1' : '0');
  return `./api/snapshot?${q.toString()}`;
}

function applyIncomingSnapshot(data) {
  if (!data || typeof data !== 'object') return;
  const prevSession = state.snapshot?.conversationId || null;
  state.snapshot = data;
  state.snapshotReceivedAtMs = Date.now();

  if (data.conversationId && !state.sessionId) {
    state.sessionId = data.conversationId;
    renderSessionSelector();
  }

  if (data.startupTax) {
    state.audit = data.startupTax;
    state.auditWorkspaceKey = data.conversationId || state.sessionId || '__default__';
  } else if (prevSession && data.conversationId && prevSession !== data.conversationId) {
    state.auditWorkspaceKey = null;
  }

  if (data.quota) {
    state.quota = data.quota;
  }

  showGlobalAlert(null);
  updateLastUpdatedLabel();
  renderActiveTab();
}

async function fetchSnapshot({ includeQuota = false, includeAudit = false } = {}) {
  try {
    const data = await fetchJson(buildSnapshotQuery({ includeQuota, includeAudit }));
    applyIncomingSnapshot(data);
  } catch (err) {
    showGlobalAlert(err instanceof Error ? err.message : String(err));
    renderActiveTab();
  }
}

async function fetchUsage() {
  state.usageLoading = true;
  if (state.tab === 'usage' && !state.usage) {
    renderUsageTab();
  }
  try {
    const q = new URLSearchParams();
    q.set('range', state.usageRange);
    q.set('currency', state.currency);
    if (state.usageSource && state.usageSource !== 'all') {
      q.set('source', state.usageSource);
    }
    q.set('quota', '0');
    const data = await fetchJson(`./api/usage?${q.toString()}`);
    state.usage = data;
    state.usageDirty = false;
    showGlobalAlert(null);
  } catch (err) {
    showGlobalAlert(err instanceof Error ? err.message : String(err));
  } finally {
    state.usageLoading = false;
    if (state.tab === 'usage') renderUsageTab();
  }
}

async function ensureAuditLoaded(force = false) {
  const sessionKey = state.sessionId || state.snapshot?.conversationId || '__default__';
  if (!force && state.audit && state.auditWorkspaceKey === sessionKey) return;
  if (state.auditLoading) return;

  state.auditLoading = true;
  if (state.tab === 'audit') renderAuditTab();
  try {
    const q = new URLSearchParams();
    if (state.sessionId) q.set('session', state.sessionId);
    const url = q.toString() ? `./api/audit?${q.toString()}` : './api/audit';
    const data = await fetchJson(url);
    state.audit = data;
    state.auditWorkspaceKey = sessionKey;
  } catch (err) {
    showGlobalAlert(err instanceof Error ? err.message : String(err));
  } finally {
    state.auditLoading = false;
    if (state.tab === 'audit') renderAuditTab();
  }
}

async function loadQuotaOnDemand() {
  if (state.quotaLoading) return;
  state.quotaLoading = true;
  if (state.tab === 'audit') renderAuditTab();
  try {
    const data = await fetchJson(buildSnapshotQuery({ includeQuota: true, includeAudit: false }));
    if (data?.quota) {
      state.quota = data.quota;
    } else {
      state.quota = { available: false, error: 'Empty quota payload', groups: [], buckets: [] };
    }
  } catch (err) {
    state.quota = {
      available: false,
      error: err instanceof Error ? err.message : String(err),
      groups: [],
      buckets: [],
    };
  } finally {
    state.quotaLoading = false;
    if (state.tab === 'audit') renderAuditTab();
  }
}

function disconnectSse() {
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
  if (state.sseSource) {
    state.sseSource.close();
    state.sseSource = null;
  }
}

function connectSse() {
  disconnectSse();
  if (state.paused) {
    state.sseStatus = 'paused';
    updateSseStatusUi();
    return;
  }
  if (typeof window.EventSource !== 'function') {
    state.sseStatus = 'paused';
    updateSseStatusUi();
    return;
  }

  state.sseStatus = state.sseRetryCount > 0 ? 'reconnecting' : 'connecting';
  updateSseStatusUi();

  const q = new URLSearchParams();
  if (state.sessionId) q.set('session', state.sessionId);
  q.set('intervalMs', '3000');
  q.set('currency', state.currency);
  if (state.uiToken) q.set('token', state.uiToken);

  const es = new EventSource(`./api/events?${q.toString()}`);
  state.sseSource = es;

  es.addEventListener('open', () => {
    state.sseRetryCount = 0;
    state.sseStatus = 'live';
    updateSseStatusUi();
  });

  es.addEventListener('snapshot', (evt) => {
    state.sseRetryCount = 0;
    state.sseStatus = 'live';
    updateSseStatusUi();
    try {
      const parsed = JSON.parse(evt.data);
      applyIncomingSnapshot(parsed);
    } catch {
      // ignore malformed SSE chunk
    }
  });

  es.addEventListener('heartbeat', () => {
    state.lastHeartbeatMs = Date.now();
    state.sseRetryCount = 0;
    if (state.sseStatus !== 'live') {
      state.sseStatus = 'live';
      updateSseStatusUi();
    }
  });

  es.addEventListener('error', () => {
    if (state.paused) return;
    disconnectSse();
    state.sseStatus = 'reconnecting';
    updateSseStatusUi();
    const delayMs = Math.min(20_000, 1500 * Math.pow(2, state.sseRetryCount));
    state.sseRetryCount = Math.min(state.sseRetryCount + 1, 6);
    state.sseReconnectTimer = setTimeout(() => {
      if (!state.paused) connectSse();
    }, delayMs);
  });
}

// ---------------------------------------------------------------------------
// Live 1-Second Tick (Cache Warmth Countdown + Relative Timestamp)
// ---------------------------------------------------------------------------

function computeLiveWarmth() {
  const w = state.snapshot?.cache?.warmth;
  if (!w || typeof w.ttlMs !== 'number' || w.ttlMs <= 0 || typeof w.elapsedMs !== 'number') {
    return {
      status: 'unknown',
      elapsedMs: null,
      remainingMs: null,
      ttlMs: w?.ttlMs ?? null,
      warmthPct: null,
    };
  }
  const sinceSnap = state.snapshotReceivedAtMs
    ? Math.max(0, Date.now() - state.snapshotReceivedAtMs)
    : 0;
  const elapsedMs = w.elapsedMs + sinceSnap;
  const remainingMs = Math.max(0, w.ttlMs - elapsedMs);
  const ratio = elapsedMs / w.ttlMs;
  const warmthPct = Math.max(0, Math.min(100, (1 - ratio) * 100));
  const status = ratio < 0.7 ? 'warm' : ratio < 1.0 ? 'cooling' : 'expired';
  return { status, elapsedMs, remainingMs, ttlMs: w.ttlMs, warmthPct };
}

function tickLiveElements() {
  updateLastUpdatedLabel();
  if (state.tab !== 'cache') return;
  const live = computeLiveWarmth();
  const clockEl = document.querySelector('[data-warmth-clock]');
  const barEl = document.querySelector('[data-warmth-bar]');
  const pillEl = document.querySelector('[data-warmth-pill]');
  const metaEl = document.querySelector('[data-warmth-meta]');

  if (clockEl) {
    clockEl.textContent =
      live.status === 'expired'
        ? t('warmth_expired')
        : live.remainingMs !== null
          ? formatClockCountdown(live.remainingMs)
          : '—';
  }
  if (barEl) {
    barEl.style.width = `${live.warmthPct !== null ? live.warmthPct.toFixed(1) : 0}%`;
    barEl.style.backgroundColor = warmthBarColor(live.status);
  }
  if (pillEl) {
    pillEl.className = `pill ${warmthTone(live.status)}`;
    pillEl.textContent = t(`warmth_${live.status}`);
  }
  if (metaEl && live.elapsedMs !== null && live.ttlMs !== null) {
    metaEl.textContent = t('warmthElapsedTtl', {
      elapsed: formatDuration(live.elapsedMs),
      ttl: formatDuration(live.ttlMs),
    });
  }
}

// ---------------------------------------------------------------------------
// Shared Visual Primitives
// ---------------------------------------------------------------------------

function makeKpiTile(label, value, sub = null, valueToneClass = '') {
  return el('div', { class: 'kpi-tile' }, [
    el('span', { class: 'kpi-label', text: label, title: label }),
    el('span', {
      class: `kpi-value mono ${valueToneClass}`.trim(),
      text: value,
      title: String(value),
    }),
    sub ? el('span', { class: 'kpi-sub tabular-nums', text: sub, title: String(sub) }) : null,
  ]);
}

function makeCardHeader(title, rightNodes = null, subtitle = null) {
  return el('div', { class: 'card-header' }, [
    el('div', { class: 'card-title-group' }, [
      el('h2', { class: 'card-title', text: title }),
      subtitle ? el('span', { class: 'card-subtitle', text: subtitle }) : null,
    ]),
    rightNodes ? el('div', { class: 'badge-row' }, rightNodes) : null,
  ]);
}

// ---------------------------------------------------------------------------
// TAB 1: CONTEXT
// ---------------------------------------------------------------------------

function buildContextGaugeSvg(ctx, compaction) {
  const usedPctRaw = typeof ctx.usedPct === 'number' ? ctx.usedPct : 0;
  const clampedPct = Math.max(0, Math.min(100, usedPctRaw));
  const cx = 110;
  const cy = 104;
  const r = 82;
  const semiLen = Math.PI * r;
  const fillLen = (clampedPct / 100) * semiLen;

  const arcColor =
    ctx.overflowTokens > 0 || usedPctRaw >= 80
      ? 'var(--accent-coral)'
      : usedPctRaw >= 65
        ? 'var(--accent-amber)'
        : 'url(#ctx-gauge-grad)';

  // Arc path from left (28, 104) to right (192, 104)
  const arcD = `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`;

  // Optional marker for LangWatch optimal target
  let optMarker = null;
  if (
    compaction &&
    typeof compaction.optimalTargetTokens === 'number' &&
    ctx.effectiveBudgetTokens > 0
  ) {
    const optFrac = Math.max(0, Math.min(1, compaction.optimalTargetTokens / ctx.effectiveBudgetTokens));
    const angle = Math.PI * (1 - optFrac);
    const x1 = cx + (r - 10) * Math.cos(angle);
    const y1 = cy - (r - 10) * Math.sin(angle);
    const x2 = cx + (r + 10) * Math.cos(angle);
    const y2 = cy - (r + 10) * Math.sin(angle);
    optMarker = svgEl('line', {
      x1: x1.toFixed(1),
      y1: y1.toFixed(1),
      x2: x2.toFixed(1),
      y2: y2.toFixed(1),
      stroke: 'var(--accent-emerald)',
      'stroke-width': '2.5',
      'stroke-linecap': 'round',
    }, [
      svgEl('title', {
        text: `${t('ctxOptimalBand')}: ${formatTokens(compaction.optimalTargetTokens)}`,
      }),
    ]);
  }

  return svgEl(
    'svg',
    {
      viewBox: '0 0 220 124',
      role: 'img',
      'aria-label': `${t('ctxHeroTitle')}: ${formatPercent(usedPctRaw)}`,
    },
    [
      svgEl('defs', null, [
        svgEl('linearGradient', { id: 'ctx-gauge-grad', x1: '0%', y1: '0%', x2: '100%', y2: '0%' }, [
          svgEl('stop', { offset: '0%', 'stop-color': '#38bdf8' }),
          svgEl('stop', { offset: '100%', 'stop-color': '#818cf8' }),
        ]),
      ]),
      svgEl('path', {
        d: arcD,
        fill: 'none',
        stroke: 'var(--track-bg)',
        'stroke-width': '13',
        'stroke-linecap': 'round',
      }),
      svgEl('path', {
        d: arcD,
        fill: 'none',
        stroke: arcColor,
        'stroke-width': '13',
        'stroke-linecap': 'round',
        'stroke-dasharray': `${fillLen.toFixed(2)} ${(semiLen + 10).toFixed(2)}`,
      }),
      optMarker,
      svgEl('text', {
        x: String(cx),
        y: '78',
        'text-anchor': 'middle',
        class: 'gauge-pct',
        text: formatPercent(usedPctRaw, 1),
      }),
      svgEl('text', {
        x: String(cx),
        y: '96',
        'text-anchor': 'middle',
        class: 'gauge-tokens',
        text: t('ctxUsedOfBudget', {
          used: formatTokens(ctx.usedTokens),
          budget: formatTokens(ctx.effectiveBudgetTokens),
        }),
      }),
      svgEl('text', {
        x: String(cx),
        y: '112',
        'text-anchor': 'middle',
        class: 'gauge-caption',
        text:
          ctx.overflowTokens > 0
            ? `+${formatTokens(ctx.overflowTokens)} ${t('ctxOverflow')}`
            : `${formatTokens(ctx.freeSpaceTokens)} ${t('ctxFreeSpace')}`,
      }),
    ],
  );
}

function buildContextHeroCard(snap) {
  const ctx = snap.context || {};
  const tokens = snap.tokens || {};
  const compaction = snap.compaction || null;
  const modelName = ctx.modelInfo?.displayName || ctx.modelInfo?.id || 'Unknown';

  const headerBadges = [
    el('span', { class: 'pill pill-indigo truncate', text: modelName, title: modelName }),
  ];
  if (ctx.postCompactPending) {
    headerBadges.push(el('span', { class: 'pill pill-amber', text: t('ctxPostCompactPending') }));
  }

  const metaBadges = [];
  if (
    typeof ctx.physicalWindowTokens === 'number' &&
    typeof ctx.effectiveBudgetTokens === 'number' &&
    ctx.physicalWindowTokens > 0 &&
    ctx.physicalWindowTokens !== ctx.effectiveBudgetTokens
  ) {
    metaBadges.push(
      el('span', {
        class: 'pill pill-sky mono',
        text: t('ctxCeilingBadge', {
          auto: formatTokens(ctx.autoCompactTokens || ctx.effectiveBudgetTokens),
          physical: formatTokens(ctx.physicalWindowTokens),
        }),
      }),
    );
  }

  metaBadges.push(
    el('span', { class: 'pill pill-slate', text: formatDataSource(ctx.dataSource) }),
    el('span', { class: 'pill pill-slate', text: formatBudgetSource(ctx.budgetSource) }),
  );

  if (snap.dbReadMode) {
    metaBadges.push(el('span', { class: 'pill pill-slate mono', text: snap.dbReadMode }));
  }

  let orchBlock = null;
  if (ctx.orchestrator?.isOrchestrator) {
    const p = ctx.orchestrator.planner || {};
    const e = ctx.orchestrator.executor || {};
    const makeSide = (label, tone, side) =>
      el('div', { class: 'orch-box' }, [
        el('div', { class: 'hog-left' }, [
          el('span', { class: `pill ${tone}`, text: label }),
          el('span', {
            class: 'truncate mono',
            text: side.model || '—',
            title: side.model || '',
          }),
        ]),
        el('span', {
          class: 'mono hog-meta',
          text: `${formatTokens(side.latestUsedTokens || side.maxUsedTokens)} · ${t('ctxGens', { n: side.generations || 0 })}`,
          title: t('ctxCompactionsShort', { n: side.compactions || 0 }),
        }),
      ]);
    orchBlock = el('div', { class: 'orchestrator-grid' }, [
      makeSide(t('ctxPlanner'), 'pill-indigo', p),
      makeSide(t('ctxExecutor'), 'pill-emerald', e),
    ]);
  }

  const freeLabel = ctx.overflowTokens > 0 ? t('ctxOverflow') : t('ctxFreeSpace');
  const freeVal =
    ctx.overflowTokens > 0
      ? `+${formatTokens(ctx.overflowTokens)}`
      : formatTokens(ctx.freeSpaceTokens);
  const freeTone = ctx.overflowTokens > 0 ? 'tone-coral' : 'tone-emerald';

  const kpiStrip = el('div', { class: 'kpi-strip cols-4' }, [
    makeKpiTile(freeLabel, freeVal, formatPercent(ctx.remainingPct), freeTone),
    makeKpiTile(
      t('ctxSessionCost'),
      formatCurrency(tokens.totalCost, tokens.currency || state.currency),
      tokens.cacheSaved > 0
        ? t('savedLabel', { val: formatCurrency(tokens.cacheSaved, tokens.currency || state.currency) })
        : null,
    ),
    makeKpiTile(
      t('ctxCacheHit'),
      formatPercent(tokens.cacheHitPct),
      tokens.cacheReadTokens > 0 ? formatTokens(tokens.cacheReadTokens) : null,
      typeof tokens.cacheHitPct === 'number' && tokens.cacheHitPct >= 70 ? 'tone-emerald' : '',
    ),
    makeKpiTile(t('ctxTurns'), String(tokens.turns ?? 0), formatTokens(tokens.totalTokens)),
  ]);

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('ctxHeroTitle'), headerBadges),
    el('div', { class: 'hero-gauge-layout' }, [
      el('div', { class: 'gauge-box svg-wrap' }, [buildContextGaugeSvg(ctx, compaction)]),
      el('div', { class: 'hero-gauge-details' }, [
        el('div', { class: 'badge-row' }, metaBadges),
        kpiStrip,
        orchBlock,
      ]),
    ]),
  ]);
}

function buildTenDimensionCard(ctx) {
  const dims = Array.isArray(ctx.dimensions) ? ctx.dimensions : [];
  const byKey = new Map(dims.map((d) => [d.key, d]));
  const ordered = DIMENSION_ORDER.map(
    (key) =>
      byKey.get(key) || {
        key,
        label: t(`dim_${key}`),
        tokens: 0,
        pctOfUsed: 0,
        pctOfBudget: 0,
      },
  );

  const totalUsed = ctx.usedTokens || ordered.reduce((acc, d) => acc + (d.tokens || 0), 0);
  const hoverLabel = el('span', { class: 'card-subtitle mono', text: t('ctxDimHoverHint') });
  const listEl = el('div', { class: 'dim-list' });
  const segEls = new Map();
  const rowEls = new Map();

  const setHighlight = (activeKey) => {
    if (!activeKey) {
      listEl.classList.remove('has-hover');
      for (const row of rowEls.values()) row.classList.remove('is-highlighted');
      for (const seg of segEls.values()) seg.style.opacity = '1';
      hoverLabel.textContent = t('ctxDimHoverHint');
      return;
    }
    listEl.classList.add('has-hover');
    for (const [k, row] of rowEls.entries()) {
      row.classList.toggle('is-highlighted', k === activeKey);
    }
    for (const [k, seg] of segEls.entries()) {
      seg.style.opacity = k === activeKey ? '1' : '0.32';
    }
    const d = byKey.get(activeKey);
    if (d) {
      hoverLabel.textContent = `${t(`dim_${activeKey}`)}: ${formatTokens(d.tokens)} (${formatPercent(d.pctOfUsed)})`;
    }
  };

  // Stacked SVG bar
  const barWidth = 400;
  const barHeight = 16;
  const barChildren = [
    svgEl('rect', {
      x: '0',
      y: '0',
      width: String(barWidth),
      height: String(barHeight),
      rx: '5',
      fill: 'var(--track-bg)',
    }),
  ];

  let cursorX = 0;
  if (totalUsed > 0) {
    const clipId = 'dim-bar-clip';
    const segGroup = svgEl('g', { 'clip-path': `url(#${clipId})` });
    barChildren.push(
      svgEl('defs', null, [
        svgEl('clipPath', { id: clipId }, [
          svgEl('rect', {
            x: '0',
            y: '0',
            width: String(barWidth),
            height: String(barHeight),
            rx: '5',
          }),
        ]),
      ]),
    );
    for (const d of ordered) {
      if (!d.tokens || d.tokens <= 0) continue;
      const w = (d.tokens / totalUsed) * barWidth;
      const rect = svgEl(
        'rect',
        {
          x: cursorX.toFixed(2),
          y: '0',
          width: Math.max(1.5, w).toFixed(2),
          height: String(barHeight),
          fill: DIMENSION_COLORS[d.key] || '#64748b',
          class: 'stacked-seg',
          onMouseenter: () => setHighlight(d.key),
          onMouseleave: () => setHighlight(null),
        },
        [
          svgEl('title', {
            text: `${t(`dim_${d.key}`)}: ${formatTokens(d.tokens)} (${formatPercent(d.pctOfUsed)})`,
          }),
        ],
      );
      segEls.set(d.key, rect);
      segGroup.appendChild(rect);
      cursorX += w;
    }
    barChildren.push(segGroup);
  }

  const barSvg = svgEl(
    'svg',
    {
      viewBox: `0 0 ${barWidth} ${barHeight}`,
      class: 'stacked-bar-svg',
      role: 'img',
      'aria-label': t('ctxDimTitle'),
    },
    barChildren,
  );

  for (const d of ordered) {
    const row = el(
      'div',
      {
        class: 'dim-row',
        tabindex: '0',
        onMouseenter: () => setHighlight(d.key),
        onMouseleave: () => setHighlight(null),
        onFocus: () => setHighlight(d.key),
        onBlur: () => setHighlight(null),
      },
      [
        el('span', {
          class: 'dim-dot',
          style: { backgroundColor: DIMENSION_COLORS[d.key] || '#64748b' },
        }),
        el('span', { class: 'dim-name truncate', text: t(`dim_${d.key}`) }),
        el('span', { class: 'dim-tokens mono', text: formatTokens(d.tokens) }),
        el('span', {
          class: 'dim-pct mono',
          text: formatPercent(d.pctOfUsed, 1),
          title: `${formatPercent(d.pctOfBudget, 1)} of budget`,
        }),
      ],
    );
    rowEls.set(d.key, row);
    listEl.appendChild(row);
  }

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('ctxDimTitle'), null, t('ctxDimSub')),
    totalUsed > 0
      ? [
          el('div', { class: 'svg-wrap' }, [barSvg]),
          hoverLabel,
          listEl,
        ]
      : el('div', { class: 'empty-state', text: t('ctxDimEmpty') }),
  ]);
}

function buildOptimalBandSvg(compaction, ctx) {
  const budget = Math.max(1, ctx.effectiveBudgetTokens || ctx.autoCompactTokens || 1);
  const autoTokens = ctx.autoCompactTokens || budget;
  const maxScale = Math.max(budget, autoTokens, compaction.currentUsedTokens || 0);
  const toX = (tok) => 12 + Math.max(0, Math.min(1, tok / maxScale)) * 336;

  const baseX = toX(compaction.baselineTokens || 0);
  const curX = toX(compaction.currentUsedTokens ?? ctx.usedTokens ?? 0);
  const autoX = toX(autoTokens);

  const band = Array.isArray(compaction.optimalBandTokens) ? compaction.optimalBandTokens : null;
  const bandLowX = band ? toX(band[0]) : null;
  const bandHighX = band ? toX(band[1]) : null;
  const optX =
    typeof compaction.optimalTargetTokens === 'number' ? toX(compaction.optimalTargetTokens) : null;

  const children = [
    // Background track
    svgEl('rect', {
      x: '12',
      y: '24',
      width: '336',
      height: '14',
      rx: '7',
      fill: 'var(--track-bg)',
    }),
    // Baseline shaded zone
    compaction.baselineTokens > 0
      ? svgEl('rect', {
          x: '12',
          y: '24',
          width: Math.max(2, baseX - 12).toFixed(1),
          height: '14',
          rx: '7',
          fill: 'var(--soft-slate)',
        })
      : null,
    // Current fill progress
    svgEl('rect', {
      x: '12',
      y: '24',
      width: Math.max(3, curX - 12).toFixed(1),
      height: '14',
      rx: '7',
      fill:
        compaction.recommendation === 'overdue'
          ? 'var(--accent-coral)'
          : compaction.recommendation === 'compact-now'
            ? 'var(--accent-amber)'
            : 'var(--accent-indigo)',
      'fill-opacity': '0.85',
    }),
  ];

  // Optimal band highlight
  if (bandLowX !== null && bandHighX !== null) {
    children.push(
      svgEl(
        'rect',
        {
          x: bandLowX.toFixed(1),
          y: '20',
          width: Math.max(4, bandHighX - bandLowX).toFixed(1),
          height: '22',
          rx: '4',
          fill: 'rgba(16, 185, 129, 0.24)',
          stroke: 'var(--accent-emerald)',
          'stroke-width': '1.2',
        },
        [
          svgEl('title', {
            text: `${t('ctxOptimalBand')}: ${formatPercent(compaction.optimalBandPct?.[0])} – ${formatPercent(compaction.optimalBandPct?.[1])}`,
          }),
        ],
      ),
    );
  }

  // Optimal target line T*
  if (optX !== null) {
    children.push(
      svgEl('line', {
        x1: optX.toFixed(1),
        y1: '17',
        x2: optX.toFixed(1),
        y2: '45',
        stroke: 'var(--accent-emerald)',
        'stroke-width': '1.8',
        'stroke-dasharray': '3 2',
      }),
      svgEl('text', {
        x: Math.min(330, Math.max(32, optX)).toFixed(1),
        y: '12',
        'text-anchor': 'middle',
        class: 'band-label',
        text: `T* ${formatTokens(compaction.optimalTargetTokens)}`,
      }),
    );
  }

  // Auto-compact line
  children.push(
    svgEl('line', {
      x1: autoX.toFixed(1),
      y1: '19',
      x2: autoX.toFixed(1),
      y2: '44',
      stroke: 'var(--accent-coral)',
      'stroke-width': '1.5',
    }),
    svgEl('text', {
      x: Math.min(346, Math.max(24, autoX)).toFixed(1),
      y: '58',
      'text-anchor': 'end',
      class: 'band-label',
      text: `${t('ctxAutoLine')} ${formatTokens(autoTokens)}`,
    }),
  );

  // Current fill diamond pin
  children.push(
    svgEl('polygon', {
      points: `${curX.toFixed(1)},21 ${(curX - 4.5).toFixed(1)},14 ${(curX + 4.5).toFixed(1)},14`,
      fill: 'var(--fg-primary)',
    }),
    svgEl('text', {
      x: Math.min(325, Math.max(36, curX)).toFixed(1),
      y: '58',
      'text-anchor': 'middle',
      class: 'band-value',
      text: `${t('ctxCurrentFill')} ${formatPercent(ctx.usedPct)}`,
    }),
  );

  return svgEl(
    'svg',
    {
      viewBox: '0 0 360 66',
      role: 'img',
      'aria-label': t('ctxEconTitle'),
    },
    children,
  );
}

function buildCompactionCard(compaction, ctx) {
  const econ = compaction || {};
  const rec = econ.recommendation || 'insufficient-data';
  const bandPct = Array.isArray(econ.optimalBandPct)
    ? `${formatPercent(econ.optimalBandPct[0], 0)}–${formatPercent(econ.optimalBandPct[1], 0)}`
    : '—';

  const kpis = el('div', { class: 'kpi-strip' }, [
    makeKpiTile(
      t('ctxReadAmp'),
      typeof econ.readAmplification === 'number' ? `${econ.readAmplification.toFixed(2)}×` : '—',
      t('ctxReadAmpSub', {
        cum: formatTokens(econ.cumulativePromptTokens),
        net: formatTokens(econ.uniqueNetContextTokens),
      }),
    ),
    makeKpiTile(
      t('ctxSavings10'),
      formatTokens(econ.estimatedSavingsNext10TurnsTokens),
      `${t('ctxOptimalBand')}: ${bandPct}`,
      econ.estimatedSavingsNext10TurnsTokens > 0 ? 'tone-emerald' : '',
    ),
    makeKpiTile(
      t('ctxGrowthTurn'),
      formatTokens(econ.avgGrowthPerTurnTokens),
      `${t('ctxBaseline')}: ${formatTokens(econ.baselineTokens)}`,
    ),
    makeKpiTile(
      t('ctxTurnsLeft'),
      `${econ.turnsUntilOptimal ?? '—'} / ${econ.turnsUntilAutoCompact ?? '—'}`,
      formatRecommendation(rec),
    ),
  ]);

  const roi = econ.roiSummary || { totalCompactions: 0 };
  const compactions = Array.isArray(econ.compactions) ? econ.compactions : [];

  const roiSection =
    compactions.length > 0
      ? el('div', { class: 'roi-list' }, [
          el('div', { class: 'card-subtitle mono' }, [
            t('ctxRoiSummary', {
              count: roi.totalCompactions,
              freed: formatTokens(roi.totalFreedTokens),
              rework: formatTokens(roi.totalReworkTokens),
              net: formatTokens(roi.totalNetFreedTokens),
            }),
          ]),
          ...compactions.slice(-5).reverse().map((c) =>
            el('div', { class: 'rank-row' }, [
              el('div', { class: 'rank-row-head' }, [
                el('span', {
                  class: 'mono truncate',
                  text: `${formatTokens(c.preCompactTokens)} → ${formatTokens(c.postCompactTokens)}`,
                }),
                el('span', {
                  class: `pill ${c.roiRatio >= 0.7 ? 'pill-emerald' : c.roiRatio >= 0.4 ? 'pill-amber' : 'pill-coral'} mono`,
                  text: t('ctxNetRoi', { ratio: formatPercent((c.roiRatio || 0) * 100, 0) }),
                }),
              ]),
              el('div', { class: 'rank-row-metrics mono' }, [
                el('span', { text: `${t('ctxFreed')}: ${formatTokens(c.freedTokens)} (${formatPercent(c.freedPct, 0)})` }),
                el('span', {
                  text: `${t('ctxRework')}: ${formatTokens(c.reworkTokens)} (${t('ctxRereads', { n: c.rereadCount || 0 })})`,
                }),
              ]),
              Array.isArray(c.rereadFiles) && c.rereadFiles.length > 0
                ? el('div', {
                    class: 'kpi-sub truncate mono',
                    text: c.rereadFiles.slice(0, 3).map((f) => compactPath(f, 28)).join(', '),
                    title: c.rereadFiles.join('\n'),
                  })
                : null,
            ]),
          ),
        ])
      : el('div', { class: 'card-subtitle', text: t('ctxRoiEmpty') });

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('ctxEconTitle'), [
      el('span', { class: `pill ${recTone(rec)}`, text: formatRecommendation(rec) }),
    ]),
    el('div', { class: 'svg-wrap' }, [buildOptimalBandSvg(econ, ctx)]),
    kpis,
    el('hr', { class: 'divider' }),
    el('div', { class: 'card-title', text: t('ctxRoiTitle') }),
    roiSection,
  ]);
}

function buildHogsAndDuplicatesCard(ctx) {
  const hogs = Array.isArray(ctx.topHogs) ? ctx.topHogs.slice(0, 10) : [];
  const maxHogTokens = hogs.reduce((m, h) => Math.max(m, h.estimatedTokens || 0), 0) || 1;

  const hogsNode =
    hogs.length > 0
      ? el(
          'div',
          { class: 'hog-list' },
          hogs.map((h) => {
            const pctWidth = Math.max(4, Math.min(100, ((h.estimatedTokens || 0) / maxHogTokens) * 100));
            const turnMeta =
              h.turnIndex !== null && h.turnIndex !== undefined
                ? t('ctxTurnTag', { n: h.turnIndex })
                : t('ctxStepTag', { n: h.stepIndex ?? 0 });
            return el('div', { class: 'hog-row' }, [
              el('div', { class: 'hog-bar-fill', style: { width: `${pctWidth.toFixed(1)}%` } }),
              el('div', { class: 'hog-top' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', { class: 'rank-num mono', text: `#${h.rank}` }),
                  el('span', { class: `pill ${categoryPillClass(h.category)}`, text: h.category || h.toolName || 'tool' }),
                  el('span', {
                    class: 'hog-target truncate mono',
                    text: compactPath(h.target || h.toolName || '—', 44),
                    title: h.target || h.toolName || '',
                  }),
                ]),
                el('span', { class: 'mono dim-tokens', text: formatTokens(h.estimatedTokens) }),
              ]),
              el('div', { class: 'hog-bottom' }, [
                el('span', { class: 'hog-meta mono', text: `${turnMeta} · ${h.toolName || ''}` }),
                el('span', { class: 'hog-meta mono', text: formatPercent(h.shareOfUsedPct, 1) }),
              ]),
            ]);
          }),
        )
      : el('div', { class: 'empty-state', text: t('ctxHogsEmpty') });

  const dup = ctx.duplicateReads || { duplicateReadCount: 0, wastedTokens: 0, files: [] };
  const dupFiles = Array.isArray(dup.files) ? dup.files : [];

  const dupNode =
    dup.duplicateReadCount > 0
      ? el('div', { class: 'alert-box alert-warn' }, [
          el('div', { class: 'alert-heading' }, [
            el('span', { text: t('ctxDupTitle') }),
            el('span', {
              class: 'mono',
              text: t('ctxDupSummary', {
                count: dup.duplicateReadCount,
                tokens: formatTokens(dup.wastedTokens),
              }),
            }),
          ]),
          ...dupFiles.slice(0, 6).map((f) =>
            el('div', { class: 'dup-row' }, [
              el('span', {
                class: 'truncate mono',
                text: compactPath(f.path, 42),
                title: f.path,
              }),
              el('span', {
                class: 'mono',
                style: { flexShrink: '0' },
                text: `${t('ctxDupRowMeta', { reads: f.readCount, dup: f.redundantReads })} · ${formatTokens(f.estimatedWastedTokens)}`,
              }),
            ]),
          ),
        ])
      : el('div', { class: 'alert-box alert-ok' }, [
          el('div', { class: 'alert-heading' }, [
            el('span', { text: t('ctxDupTitle') }),
            el('span', { class: 'tone-emerald', text: t('ctxDupClean') }),
          ]),
        ]);

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('ctxHogsTitle'), [
      el('span', { class: 'pill pill-slate mono', text: `Top ${hogs.length}` }),
    ]),
    hogsNode,
    dupNode,
  ]);
}

function renderContextTab() {
  const panel = dom.panels.context;
  const snap = state.snapshot;
  if (!snap) {
    mount(
      panel,
      el('div', { class: 'bento-grid' }, [
        el('div', { class: 'empty-state span-2', text: t('loading') }),
      ]),
    );
    return;
  }
  if (!snap.found && !(snap.context?.usedTokens > 0)) {
    mount(
      panel,
      el('div', { class: 'bento-grid' }, [
        el('div', { class: 'empty-state span-2', text: t('noSessionData') }),
      ]),
    );
    return;
  }

  mount(
    panel,
    el('div', { class: 'bento-grid' }, [
      buildContextHeroCard(snap),
      buildTenDimensionCard(snap.context || {}),
      buildCompactionCard(snap.compaction, snap.context || {}),
      buildHogsAndDuplicatesCard(snap.context || {}),
    ]),
  );
}

// ---------------------------------------------------------------------------
// TAB 2: USAGE LEDGER
// ---------------------------------------------------------------------------

function computeSlowTtftGenerations(speed) {
  const gens = Array.isArray(speed?.perGeneration) ? speed.perGeneration : [];
  const p90 = typeof speed?.ttftP90Ms === 'number' ? speed.ttftP90Ms : 3000;
  const threshold = Math.max(2500, p90);
  return gens
    .filter((g) => typeof g?.ttftMs === 'number' && g.ttftMs >= threshold)
    .sort((a, b) => b.ttftMs - a.ttftMs);
}

function filterUsageRows(dim, usage) {
  const byModel = Array.isArray(usage?.byModel) ? usage.byModel : [];
  const byWorkspace = Array.isArray(usage?.byWorkspace) ? usage.byWorkspace : [];
  const bySession = Array.isArray(usage?.bySession) ? usage.bySession : [];
  const bySource = Array.isArray(usage?.bySource) ? usage.bySource : [];

  const slowGens = computeSlowTtftGenerations(usage?.speed);
  const slowModels = new Set(slowGens.map((g) => g.model).filter(Boolean));

  const applyAnomaly = (rows, kind) => {
    if (state.usageAnomaly === 'all') return rows;
    if (state.usageAnomaly === 'low-cache') {
      return rows.filter((r) => (r.totalInputTokens || 0) > 0 && (r.cacheHitPct ?? 100) < 50);
    }
    if (state.usageAnomaly === 'compacted') {
      return rows.filter((r) => (r.compactionTokens || 0) > 0);
    }
    if (state.usageAnomaly === 'slow-ttft') {
      return rows.filter((r) => {
        if (typeof r.ttftP90Ms === 'number' && r.ttftP90Ms >= 2500) return true;
        if (typeof r.ttftAvgMs === 'number' && r.ttftAvgMs >= 2500) return true;
        if (kind === 'model') return slowModels.has(r.modelId);
        if (kind === 'session' && Array.isArray(r.models)) {
          return r.models.some((m) => slowModels.has(m));
        }
        return slowGens.length > 0;
      });
    }
    return rows;
  };

  const base =
    dim === 'model'
      ? byModel
      : dim === 'workspace'
        ? byWorkspace
        : dim === 'session'
          ? bySession
          : bySource;

  return {
    rows: applyAnomaly(base, dim),
    counts: {
      all: bySession.length,
      slowTtft: slowGens.length,
      lowCache: bySession.filter((r) => (r.totalInputTokens || 0) > 0 && (r.cacheHitPct ?? 100) < 50).length,
      compacted: bySession.filter((r) => (r.compactionTokens || 0) > 0).length,
    },
    slowGens,
  };
}

function buildUsageFiltersCard(usage, anomalyCounts) {
  const ranges = ['today', '24h', '7d', '30d', 'all'];
  const sources = ['all', 'cli', 'desktop'];
  const anomalies = [
    { key: 'all', count: anomalyCounts.all },
    { key: 'slow-ttft', count: anomalyCounts.slowTtft },
    { key: 'low-cache', count: anomalyCounts.lowCache },
    { key: 'compacted', count: anomalyCounts.compacted },
  ];

  const makeChip = (active, label, count, onClick) =>
    el(
      'button',
      {
        type: 'button',
        class: `chip-btn ${active ? 'is-active' : ''}`.trim(),
        onClick,
      },
      [
        el('span', { text: label }),
        typeof count === 'number' ? el('span', { class: 'chip-count mono', text: String(count) }) : null,
      ],
    );

  return el('article', { class: 'bento-card span-2' }, [
    el('div', { class: 'filter-stack' }, [
      el('div', { class: 'chip-bar' }, [
        el('span', { class: 'chip-group-label', text: t('rangeLabel') }),
        ...ranges.map((r) =>
          makeChip(state.usageRange === r, t(`range_${r}`), null, () => {
            if (state.usageRange === r) return;
            state.usageRange = r;
            savePrefs({ usageRange: r });
            fetchUsage();
          }),
        ),
        el('span', { class: 'chip-group-label', style: { marginLeft: '6px' }, text: t('sourceLabel') }),
        ...sources.map((s) =>
          makeChip(state.usageSource === s, t(`source_${s}`), null, () => {
            if (state.usageSource === s) return;
            state.usageSource = s;
            savePrefs({ usageSource: s });
            fetchUsage();
          }),
        ),
      ]),
      el('div', { class: 'chip-bar' }, [
        el('span', { class: 'chip-group-label', text: t('anomalyLabel') }),
        ...anomalies.map((a) =>
          makeChip(
            state.usageAnomaly === a.key,
            t(`anomaly_${a.key.replace(/-/g, '_')}`),
            a.count,
            () => {
              state.usageAnomaly = a.key;
              savePrefs({ usageAnomaly: a.key });
              renderUsageTab();
            },
          ),
        ),
      ]),
    ]),
  ]);
}

function buildFivePeriodsCard(periods, currency) {
  const p = periods || {};
  const keys = ['today', 'week', 'month', 'year', 'allTime'];
  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('periodsTitle')),
    el(
      'div',
      { class: 'period-grid' },
      keys.map((k) => {
        const entry = p[k] || {};
        return el('div', { class: 'period-tile' }, [
          el('span', { class: 'kpi-label', text: t(`period_${k}`) }),
          el('span', { class: 'kpi-value mono', text: formatTokens(entry.totalTokens ?? 0) }),
          el('span', {
            class: 'kpi-sub mono',
            text: `${formatCurrency(entry.totalCost ?? 0, entry.currency || currency)} · ${t('sessionsTurns', {
              s: entry.sessions ?? 0,
              t: entry.turns ?? 0,
            })}`,
          }),
        ]);
      }),
    ),
  ]);
}

function buildTokenSplitCard(usage) {
  const totals = usage.totals || {};
  const currency = totals.currency || state.currency;
  const fresh = totals.freshInputTokens || 0;
  const cacheRead = totals.cacheReadTokens || 0;
  const thinking = totals.thinkingTokens || 0;
  const outputNet =
    typeof totals.responseTokens === 'number' && totals.responseTokens > 0
      ? totals.responseTokens
      : Math.max(0, (totals.outputTokens || 0) - thinking);
  const compaction = totals.compactionTokens || 0;

  const segments = [
    { key: 'tokFresh', value: fresh, color: 'var(--tok-fresh)' },
    { key: 'tokCache', value: cacheRead, color: 'var(--tok-cache)' },
    { key: 'tokOutput', value: outputNet, color: 'var(--tok-output)' },
    { key: 'tokThinking', value: thinking, color: 'var(--tok-thinking)' },
    { key: 'tokCompaction', value: compaction, color: 'var(--tok-compaction)' },
  ];
  const segSum = segments.reduce((acc, s) => acc + s.value, 0);

  const barW = 400;
  const barH = 14;
  let x = 0;
  const barSegs = [
    svgEl('defs', null, [
      svgEl('clipPath', { id: 'tok-split-clip' }, [
        svgEl('rect', { x: '0', y: '0', width: String(barW), height: String(barH), rx: '5' }),
      ]),
    ]),
    svgEl('rect', { x: '0', y: '0', width: String(barW), height: String(barH), rx: '5', fill: 'var(--track-bg)' }),
  ];

  if (segSum > 0) {
    const g = svgEl('g', { 'clip-path': 'url(#tok-split-clip)' });
    for (const s of segments) {
      if (s.value <= 0) continue;
      const w = (s.value / segSum) * barW;
      g.appendChild(
        svgEl(
          'rect',
          {
            x: x.toFixed(2),
            y: '0',
            width: Math.max(1.5, w).toFixed(2),
            height: String(barH),
            fill: s.color,
          },
          [
            svgEl('title', {
              text: `${t(s.key)}: ${formatTokens(s.value)} (${formatPercent((s.value / segSum) * 100)})`,
            }),
          ],
        ),
      );
      x += w;
    }
    barSegs.push(g);
  }

  const pvs = usage.parentVsSubagent;
  const pvsPill =
    pvs && (pvs.parent?.totalTokens > 0 || pvs.subagent?.totalTokens > 0)
      ? el('span', {
          class: 'pill pill-slate mono',
          text: t('parentShare', {
            p: formatTokens(pvs.parent?.totalTokens ?? 0),
            sub: formatTokens(pvs.subagent?.totalTokens ?? 0),
          }),
        })
      : null;

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('tokenSplitTitle'), pvsPill ? [pvsPill] : null),
    el('div', { class: 'kpi-strip' }, [
      makeKpiTile(t('estCost'), formatCurrency(totals.totalCost ?? 0, currency), currency),
      makeKpiTile(
        t('cacheSavings'),
        formatCurrency(totals.cacheSaved ?? 0, currency),
        formatPercent(totals.cacheHitPct),
        'tone-emerald',
      ),
      makeKpiTile(
        t('totalTokens'),
        formatTokens(totals.totalTokens ?? 0),
        t('sessionsTurns', { s: totals.sessions ?? 0, t: totals.turns ?? 0 }),
      ),
      makeKpiTile(
        t('ctxCacheHit'),
        formatPercent(totals.cacheHitPct),
        formatTokens(cacheRead),
        (totals.cacheHitPct ?? 0) >= 70 ? 'tone-emerald' : '',
      ),
    ]),
    el('div', { class: 'svg-wrap' }, [
      svgEl('svg', { viewBox: `0 0 ${barW} ${barH}`, role: 'img', 'aria-label': t('tokenSplitTitle') }, barSegs),
    ]),
    el(
      'div',
      { class: 'dim-list' },
      segments.map((s) =>
        el('div', { class: 'dim-row' }, [
          el('span', { class: 'dim-dot', style: { backgroundColor: s.color } }),
          el('span', { class: 'dim-name truncate', text: t(s.key) }),
          el('span', { class: 'dim-tokens mono', text: formatTokens(s.value) }),
          el('span', {
            class: 'dim-pct mono',
            text: segSum > 0 ? formatPercent((s.value / segSum) * 100, 1) : '0.0%',
          }),
        ]),
      ),
    ),
  ]);
}

function buildHeatmapCard(heatmap52w) {
  const hm = heatmap52w || { weeks: [], activeDays: 0, maxDayTokens: 0, thresholds: [0, 0, 0] };
  const weeks = Array.isArray(hm.weeks) ? hm.weeks : [];
  const defaultReadout = t('heatmapSummary', {
    days: hm.activeDays ?? 0,
    peak: formatTokens(hm.maxDayTokens ?? 0),
  });
  const readoutEl = el('div', { class: 'heatmap-readout mono', text: defaultReadout });

  const cellSize = 10.5;
  const gap = 2.5;
  const step = cellSize + gap;
  const leftPad = 24;
  const topPad = 15;
  const cols = Math.max(1, weeks.length);
  const svgW = leftPad + cols * step + 4;
  const svgH = topPad + 7 * step + 4;

  const svgChildren = [];

  // Weekday axis labels (Mon, Wed, Fri)
  const dayLabels =
    state.lang === 'zh'
      ? [
          [1, '一'],
          [3, '三'],
          [5, '五'],
        ]
      : [
          [1, 'Mon'],
          [3, 'Wed'],
          [5, 'Fri'],
        ];
  for (const [dow, label] of dayLabels) {
    svgChildren.push(
      svgEl('text', {
        x: '2',
        y: (topPad + dow * step + 8.5).toFixed(1),
        class: 'hm-axis',
        text: label,
      }),
    );
  }

  // Month labels + cells
  let lastMonth = '';
  for (let wIdx = 0; wIdx < weeks.length; wIdx++) {
    const col = weeks[wIdx];
    if (!Array.isArray(col)) continue;
    const firstDate = col[0]?.date;
    if (typeof firstDate === 'string' && firstDate.length >= 7) {
      const mKey = firstDate.slice(0, 7);
      if (mKey !== lastMonth) {
        lastMonth = mKey;
        const monthNum = Number(firstDate.slice(5, 7));
        const mNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const mText = state.lang === 'zh' ? `${monthNum}月` : mNames[monthNum - 1] || mKey;
        if (wIdx === 0 || wIdx > 1) {
          svgChildren.push(
            svgEl('text', {
              x: (leftPad + wIdx * step).toFixed(1),
              y: '10',
              class: 'hm-axis',
              text: mText,
            }),
          );
        }
      }
    }

    for (let dIdx = 0; dIdx < col.length; dIdx++) {
      const cell = col[dIdx];
      if (!cell) continue;
      const lvl = Math.max(0, Math.min(4, Number(cell.level) || 0));
      const info = t('heatmapCellInfo', {
        date: cell.date,
        tokens: formatTokens(cell.tokens ?? 0),
        level: lvl,
      });
      svgChildren.push(
        svgEl(
          'rect',
          {
            x: (leftPad + wIdx * step).toFixed(1),
            y: (topPad + dIdx * step).toFixed(1),
            width: String(cellSize),
            height: String(cellSize),
            class: `hm-cell hm-l${lvl}`,
            tabindex: '0',
            onMouseenter: () => {
              readoutEl.textContent = info;
            },
            onMouseleave: () => {
              readoutEl.textContent = defaultReadout;
            },
            onFocus: () => {
              readoutEl.textContent = info;
            },
            onBlur: () => {
              readoutEl.textContent = defaultReadout;
            },
          },
          [svgEl('title', { text: info })],
        ),
      );
    }
  }

  const th = Array.isArray(hm.thresholds) ? hm.thresholds : [0, 0, 0];
  const legend = el('div', { class: 'heatmap-legend' }, [
    el('span', {
      class: 'mono',
      text: `Q1 ${formatTokens(th[0])} · Q2 ${formatTokens(th[1])} · Q3 ${formatTokens(th[2])}`,
    }),
    el('span', { class: 'legend-swatches' }, [
      el('span', { text: t('heatmapLess') }),
      ...[0, 1, 2, 3, 4].map((l) =>
        el('span', { class: 'legend-swatch', style: { backgroundColor: `var(--hm-${l})` } }),
      ),
      el('span', { text: t('heatmapMore') }),
    ]),
  ]);

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('heatmapTitle'), [
      el('span', { class: 'pill pill-slate mono', text: `${hm.startDate || ''} → ${hm.endDate || ''}` }),
    ]),
    readoutEl,
    el('div', { class: 'svg-wrap' }, [
      svgEl('svg', { viewBox: `0 0 ${svgW.toFixed(0)} ${svgH.toFixed(0)}`, role: 'img', 'aria-label': t('heatmapTitle') }, svgChildren),
    ]),
    legend,
  ]);
}

function buildSpeedHealthCard(speed, slowGens) {
  const sp = speed || {};
  const variants = Array.isArray(sp.routeVariants) ? sp.routeVariants : [];

  const slowBanner =
    state.usageAnomaly === 'slow-ttft' && slowGens.length > 0
      ? el('div', { class: 'alert-box alert-warn' }, [
          el('div', { class: 'alert-heading', text: t('slowTtftBanner', { n: slowGens.length }) }),
          ...slowGens.slice(0, 5).map((g) =>
            el('div', { class: 'dup-row mono' }, [
              el('span', { class: 'truncate', text: g.displayName || g.model || 'model' }),
              el('span', {
                style: { flexShrink: '0' },
                text: `TTFT ${formatDuration(g.ttftMs)} · ${formatTokens(g.outputTokens)} out`,
              }),
            ]),
          ),
        ])
      : null;

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('speedTitle'), [
      el('span', { class: 'pill pill-slate mono', text: `${sp.sampleCount ?? 0} gens` }),
    ]),
    el('div', { class: 'kpi-strip' }, [
      makeKpiTile(
        t('avgTps'),
        formatTps(sp.avgTps),
        t('tpsSub', {
          med: typeof sp.medianTps === 'number' ? sp.medianTps.toFixed(1) : '—',
          n: sp.validTpsSamples ?? 0,
        }),
        'tone-sky',
      ),
      makeKpiTile(
        t('peakTps'),
        formatTps(sp.peakTps),
        t('bufferedSub', { n: sp.bufferedFlushCount ?? 0 }),
      ),
      makeKpiTile(
        t('ttftLabel'),
        `${formatDuration(sp.ttftP50Ms)} / ${formatDuration(sp.ttftP90Ms)}`,
        sp.ttftAvgMs != null ? `avg ${formatDuration(sp.ttftAvgMs)}` : null,
      ),
      makeKpiTile(
        t('errorRateLabel'),
        formatPercent(sp.errorRatePct ?? 0, 1),
        t('retriesSub', { err: sp.errorCount ?? 0, ret: sp.totalRetries ?? 0 }),
        (sp.errorRatePct ?? 0) >= 10 ? 'tone-coral' : 'tone-emerald',
      ),
    ]),
    slowBanner,
    variants.length > 0
      ? [
          el('div', { class: 'card-subtitle', text: t('routeVariantsTitle') }),
          el(
            'div',
            { class: 'badge-row' },
            variants.slice(0, 8).map((v) =>
              el('span', {
                class: 'pill pill-slate mono truncate',
                title: v.responseModel || v.model,
                text: `${v.responseModel || v.displayName || v.model} ×${v.count}`,
              }),
            ),
          ),
        ]
      : null,
  ]);
}

function buildRankedDimensionCard(usage, rows) {
  const dims = ['model', 'workspace', 'session', 'source'];
  const currency = usage.totals?.currency || state.currency;
  const maxTok = rows.reduce((m, r) => Math.max(m, r.totalTokens || 0), 0) || 1;

  const dimTabs = el(
    'div',
    { class: 'chip-bar' },
    dims.map((d) => {
      const len =
        d === 'model'
          ? usage.byModel?.length ?? 0
          : d === 'workspace'
            ? usage.byWorkspace?.length ?? 0
            : d === 'session'
              ? usage.bySession?.length ?? 0
              : usage.bySource?.length ?? 0;
      return el(
        'button',
        {
          type: 'button',
          class: `chip-btn ${state.usageDim === d ? 'is-active' : ''}`.trim(),
          onClick: () => {
            state.usageDim = d;
            savePrefs({ usageDim: d });
            renderUsageTab();
          },
        },
        [
          el('span', { text: t(`dimTab_${d}`) }),
          el('span', { class: 'chip-count mono', text: String(len) }),
        ],
      );
    }),
  );

  const listNode =
    rows.length > 0
      ? el(
          'div',
          { class: 'rank-list' },
          rows.slice(0, 25).map((r) => {
            const pct = Math.max(2, Math.min(100, ((r.totalTokens || 0) / maxTok) * 100));
            const title =
              state.usageDim === 'model'
                ? r.displayName || r.modelId
                : state.usageDim === 'workspace'
                  ? compactPath(r.workspace, 44)
                  : state.usageDim === 'session'
                    ? `${compactPath(r.workspace || 'session', 24)} · ${shortId(r.conversationId, 10)}`
                    : String(r.sourceKind || 'unknown').toUpperCase();
            const fullTitle =
              state.usageDim === 'workspace'
                ? r.workspace
                : state.usageDim === 'session'
                  ? `${r.conversationId} (${r.workspace || ''})`
                  : title;
            const isSessionRow = state.usageDim === 'session' && Boolean(r.conversationId);

            return el(
              'div',
              {
                class: `rank-row ${isSessionRow ? 'is-clickable' : ''}`.trim(),
                title: isSessionRow ? `${fullTitle} — ${t('clickToInspect')}` : fullTitle,
                onClick: isSessionRow
                  ? () => {
                      state.sessionId = r.conversationId;
                      renderSessionSelector();
                      fetchSnapshot();
                      connectSse();
                      switchTab('context');
                    }
                  : null,
              },
              [
                el('div', { class: 'rank-row-head' }, [
                  el('span', { class: 'hog-target truncate mono', text: title }),
                  el('span', {
                    class: 'mono dim-tokens',
                    text: formatCurrency(r.totalCost ?? 0, r.currency || currency),
                  }),
                ]),
                el('div', { class: 'mini-progress' }, [
                  el('div', {
                    class: 'mini-progress-fill',
                    style: { width: `${pct.toFixed(1)}%`, backgroundColor: 'var(--accent-indigo)' },
                  }),
                ]),
                el('div', { class: 'rank-row-metrics mono' }, [
                  el('span', {
                    text: `${formatTokens(r.totalTokens ?? 0)} · ${t('sessionsTurns', { s: r.sessions ?? 1, t: r.turns ?? 0 })}`,
                  }),
                  el('span', null, [
                    el('span', {
                      class: (r.cacheHitPct ?? 0) >= 65 ? 'tone-emerald' : (r.cacheHitPct ?? 0) < 40 ? 'tone-amber' : '',
                      text: t('cachePctShort', { pct: formatPercent(r.cacheHitPct ?? 0, 1) }),
                    }),
                    r.cacheSaved > 0
                      ? el('span', {
                          text: ` · ${t('savedLabel', { val: formatCurrency(r.cacheSaved, r.currency || currency) })}`,
                        })
                      : null,
                  ]),
                ]),
              ],
            );
          }),
        )
      : el('div', { class: 'empty-state', text: t('rankedEmpty') });

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('rankedTitle'), [dimTabs]),
    listNode,
  ]);
}

function renderUsageTab() {
  const panel = dom.panels.usage;
  if (state.usageLoading && !state.usage) {
    mount(
      panel,
      el('div', { class: 'bento-grid' }, [
        el('div', { class: 'empty-state span-2', text: t('loading') }),
      ]),
    );
    return;
  }
  const usage = state.usage;
  if (!usage) {
    mount(
      panel,
      el('div', { class: 'bento-grid' }, [
        el('div', { class: 'empty-state span-2', text: t('rankedEmpty') }),
      ]),
    );
    return;
  }

  const { rows, counts, slowGens } = filterUsageRows(state.usageDim, usage);

  mount(
    panel,
    el('div', { class: 'bento-grid' }, [
      buildUsageFiltersCard(usage, counts),
      buildFivePeriodsCard(usage.periods, usage.totals?.currency || state.currency),
      buildTokenSplitCard(usage),
      buildSpeedHealthCard(usage.speed, slowGens),
      buildHeatmapCard(usage.heatmap52w),
      buildRankedDimensionCard(usage, rows),
    ]),
  );
}

// ---------------------------------------------------------------------------
// TAB 3: CACHE FORENSICS
// ---------------------------------------------------------------------------

function buildCacheHeroCard(cache) {
  const s = cache.summary || {};
  const effTone =
    typeof s.cacheEfficiencyScore === 'number'
      ? s.cacheEfficiencyScore >= 80
        ? 'tone-emerald'
        : s.cacheEfficiencyScore >= 55
          ? 'tone-amber'
          : 'tone-coral'
      : '';

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('cacheHeroTitle'), [
      el('span', { class: 'pill pill-slate mono', text: `${s.totalMeasuredTurns ?? 0} ${t('ctxTurns')}` }),
    ]),
    el('div', { class: 'kpi-strip cols-4' }, [
      makeKpiTile(
        t('ctxCacheHit'),
        formatPercent(s.overallHitPct),
        formatTokens(s.totalCacheReadTokens),
        typeof s.overallHitPct === 'number' && s.overallHitPct >= 70 ? 'tone-emerald' : '',
      ),
      makeKpiTile(
        t('cacheEfficiency'),
        typeof s.cacheEfficiencyScore === 'number' ? `${s.cacheEfficiencyScore.toFixed(1)}/100` : '—',
        null,
        effTone,
      ),
      makeKpiTile(
        t('cacheSavedVsWasted'),
        `${formatTokens(s.totalSavedTokens)} / ${formatTokens(s.totalWastedTokens)}`,
        null,
        (s.totalWastedTokens ?? 0) > 0 ? 'tone-amber' : 'tone-emerald',
      ),
      makeKpiTile(
        t('cacheAvoidableBreaks'),
        String(s.avoidableBreakCount ?? 0),
        t('cacheOfTotalBreaks', { total: s.breakCount ?? 0 }),
        (s.avoidableBreakCount ?? 0) > 0 ? 'tone-coral' : 'tone-emerald',
      ),
    ]),
  ]);
}

function buildWarmthAndTtlCard(cache) {
  const live = computeLiveWarmth();
  const ttlMap = cache.perModelTtl && typeof cache.perModelTtl === 'object' ? cache.perModelTtl : {};
  const ttlEntries = Object.entries(ttlMap);

  const warmthClock = el('div', {
    class: 'warmth-clock mono',
    dataset: { warmthClock: '1' },
    text:
      live.status === 'expired'
        ? t('warmth_expired')
        : live.remainingMs !== null
          ? formatClockCountdown(live.remainingMs)
          : '—',
  });

  const warmthPill = el('span', {
    class: `pill ${warmthTone(live.status)}`,
    dataset: { warmthPill: '1' },
    text: t(`warmth_${live.status}`),
  });

  const warmthMeta = el('div', {
    class: 'card-subtitle mono',
    dataset: { warmthMeta: '1' },
    text:
      live.elapsedMs !== null && live.ttlMs !== null
        ? t('warmthElapsedTtl', {
            elapsed: formatDuration(live.elapsedMs),
            ttl: formatDuration(live.ttlMs),
          })
        : t('warmthNoTurn'),
  });

  const ttlRows =
    ttlEntries.length > 0
      ? el(
          'div',
          { class: 'ttl-list' },
          ttlEntries.map(([family, info]) => {
            const conf = info?.confidence || 'prior';
            const badgeClass =
              conf === 'learned' ? 'pill-emerald' : conf === 'override' ? 'pill-violet' : 'pill-slate';
            return el('div', { class: 'rank-row' }, [
              el('div', { class: 'rank-row-head' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', { class: 'hog-target mono truncate', text: family }),
                  el('span', { class: `pill ${badgeClass}`, text: t(`ttl_${conf}`) }),
                ]),
                el('span', { class: 'mono dim-tokens', text: formatDuration(info?.ttlMs) }),
              ]),
              el('div', { class: 'rank-row-metrics mono' }, [
                el('span', {
                  text: t('ttlSamples', {
                    n: info?.sampleCount ?? 0,
                    eff: typeof info?.effectiveSamples === 'number' ? info.effectiveSamples.toFixed(1) : '0',
                  }),
                }),
                el('span', { text: `${t('ttl_prior')}: ${formatDuration(info?.priorTtlMs)}` }),
              ]),
            ]);
          }),
        )
      : el('div', { class: 'card-subtitle', text: t('ttlEmpty') });

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('cacheWarmthTitle'), [warmthPill]),
    el('div', { class: 'warmth-hero' }, [
      el('div', null, [
        el('div', { class: 'kpi-label', text: t('warmthRemainingLabel') }),
        warmthClock,
      ]),
      warmthMeta,
    ]),
    el('div', { class: 'warmth-track' }, [
      el('div', {
        class: 'warmth-fill',
        dataset: { warmthBar: '1' },
        style: {
          width: `${live.warmthPct !== null ? live.warmthPct.toFixed(1) : 0}%`,
          backgroundColor: warmthBarColor(live.status),
        },
      }),
      el('div', { class: 'warmth-cooling-marker', title: '30% cooling threshold' }),
    ]),
    el('hr', { class: 'divider' }),
    el('div', { class: 'card-title', text: t('ttlTableTitle') }),
    ttlRows,
  ]);
}

function buildSurvivalCurveCard(cache) {
  const buckets = Array.isArray(cache.survivalCurve) ? cache.survivalCurve : [];
  const hasAny = buckets.some((b) => (b.total || 0) > 0);
  const hoverReadout = el('div', {
    class: 'heatmap-readout mono',
    text: hasAny ? t('survivalHint') : t('survivalNoSamples'),
  });

  const w = 420;
  const h = 186;
  const padL = 32;
  const padR = 10;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const n = Math.max(1, buckets.length);
  const slotW = plotW / n;
  const barW = Math.min(28, slotW * 0.56);

  const svgChildren = [];

  // Gridlines 0..100%
  for (const pct of [0, 25, 50, 75, 100]) {
    const y = padT + plotH * (1 - pct / 100);
    svgChildren.push(
      svgEl('line', {
        x1: String(padL),
        y1: y.toFixed(1),
        x2: String(w - padR),
        y2: y.toFixed(1),
        class: 'chart-grid',
      }),
      svgEl('text', {
        x: String(padL - 5),
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        class: 'chart-axis-text',
        text: `${pct}%`,
      }),
    );
  }

  const trendPoints = [];
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    const cx = padL + slotW * i + slotW / 2;
    const rate = typeof b.survivalRatePct === 'number' ? b.survivalRatePct : null;
    const info =
      rate !== null
        ? t('survivalHover', {
            label: b.label,
            rate: formatPercent(rate, 1),
            hits: b.hits ?? 0,
            total: b.total ?? 0,
          })
        : `${b.label}: — (0)`;

    if (rate !== null) {
      const barH = Math.max(2, (rate / 100) * plotH);
      const y = padT + plotH - barH;
      const barColor =
        rate >= 80 ? 'var(--accent-emerald)' : rate >= 50 ? 'var(--accent-amber)' : 'var(--accent-coral)';
      trendPoints.push([cx, y, info]);
      svgChildren.push(
        svgEl(
          'rect',
          {
            x: (cx - barW / 2).toFixed(1),
            y: y.toFixed(1),
            width: barW.toFixed(1),
            height: barH.toFixed(1),
            rx: '4',
            fill: barColor,
            'fill-opacity': '0.72',
            style: { cursor: 'pointer' },
            onMouseenter: () => {
              hoverReadout.textContent = info;
            },
            onMouseleave: () => {
              hoverReadout.textContent = t('survivalHint');
            },
          },
          [svgEl('title', { text: info })],
        ),
        svgEl('text', {
          x: cx.toFixed(1),
          y: Math.max(10, y - 4).toFixed(1),
          'text-anchor': 'middle',
          class: 'chart-bar-label',
          text: `${Math.round(rate)}%`,
        }),
      );
    } else {
      svgChildren.push(
        svgEl('rect', {
          x: (cx - barW / 2).toFixed(1),
          y: (padT + plotH - 4).toFixed(1),
          width: barW.toFixed(1),
          height: '4',
          rx: '2',
          fill: 'var(--track-bg)',
        }),
      );
    }

    // X-axis bucket label + sample count
    svgChildren.push(
      svgEl('text', {
        x: cx.toFixed(1),
        y: String(padT + plotH + 14),
        'text-anchor': 'middle',
        class: 'chart-axis-text',
        text: b.label,
      }),
      svgEl('text', {
        x: cx.toFixed(1),
        y: String(padT + plotH + 26),
        'text-anchor': 'middle',
        class: 'chart-axis-text',
        text: `n=${b.total ?? 0}`,
      }),
    );
  }

  if (trendPoints.length >= 2) {
    svgChildren.push(
      svgEl('polyline', {
        class: 'chart-trend-line',
        points: trendPoints.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' '),
      }),
    );
  }

  for (const [px, py, info] of trendPoints) {
    svgChildren.push(
      svgEl(
        'circle',
        {
          cx: px.toFixed(1),
          cy: py.toFixed(1),
          r: '3.2',
          fill: 'var(--bg-surface)',
          stroke: 'var(--accent-sky)',
          'stroke-width': '2',
        },
        [svgEl('title', { text: info })],
      ),
    );
  }

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('survivalTitle')),
    hoverReadout,
    el('div', { class: 'svg-wrap' }, [
      svgEl('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': t('survivalTitle') }, svgChildren),
    ]),
  ]);
}

function buildCausesAndEventsCard(cache) {
  const breakdown = cache.causesBreakdown || {};
  const events = Array.isArray(cache.events) ? cache.events : [];

  const activeCauses = CAUSE_ORDER.map((cause) => ({
    cause,
    count: breakdown[cause]?.count || 0,
    wastedTokens: breakdown[cause]?.wastedTokens || 0,
    sharePct: breakdown[cause]?.sharePct || 0,
  }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.wastedTokens - a.wastedTokens || b.count - a.count);

  const maxWasted = activeCauses.reduce((m, c) => Math.max(m, c.wastedTokens, c.count), 0) || 1;

  const causesNode =
    activeCauses.length > 0
      ? el(
          'div',
          { class: 'rank-list' },
          activeCauses.map((c) => {
            const pct = Math.max(4, Math.min(100, ((c.wastedTokens || c.count) / maxWasted) * 100));
            const isStruct = STRUCTURAL_CAUSES.has(c.cause);
            return el('div', { class: 'cause-row' }, [
              el('div', { class: 'cause-top' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', {
                    class: 'dim-dot',
                    style: { backgroundColor: CAUSE_COLORS[c.cause] || 'var(--accent-slate)' },
                  }),
                  el('span', { class: 'dim-name truncate', text: t(`cause_${c.cause}`) }),
                  isStruct ? el('span', { class: 'pill pill-indigo', text: t('structuralTag') }) : null,
                ]),
                el('span', {
                  class: 'mono hog-meta',
                  text: `${c.count}× (${formatPercent(c.sharePct, 0)}) · ${formatTokens(c.wastedTokens)}`,
                }),
              ]),
              el('div', { class: 'mini-progress' }, [
                el('div', {
                  class: 'mini-progress-fill',
                  style: {
                    width: `${pct.toFixed(1)}%`,
                    backgroundColor: CAUSE_COLORS[c.cause] || 'var(--accent-slate)',
                  },
                }),
              ]),
            ]);
          }),
        )
      : el('div', { class: 'alert-box alert-ok', text: t('causesClean') });

  const eventsNode =
    events.length > 0
      ? el(
          'div',
          { class: 'event-list' },
          events
            .slice(-15)
            .reverse()
            .map((ev) => {
              const isStruct = !ev.isAvoidable;
              const cardCls = isStruct
                ? 'event-card is-structural'
                : (ev.wastedTokens || 0) >= 30_000
                  ? 'event-card is-critical'
                  : 'event-card';
              return el('div', { class: cardCls }, [
                el('div', { class: 'rank-row-head' }, [
                  el('div', { class: 'badge-row' }, [
                    el('span', { class: 'pill pill-slate mono', text: t('ctxTurnTag', { n: ev.turnIndex ?? 0 }) }),
                    el('span', {
                      class: `pill ${isStruct ? 'pill-indigo' : 'pill-amber'}`,
                      text: t(`cause_${ev.cause}`),
                    }),
                    el('span', {
                      class: `pill ${ev.isAvoidable ? 'pill-coral' : 'pill-slate'}`,
                      text: ev.isAvoidable ? t('avoidableTag') : t('structuralTag'),
                    }),
                    ev.routeVariantShifted
                      ? el('span', { class: 'pill pill-violet', text: t('routeShiftTag') })
                      : null,
                  ]),
                  el('span', {
                    class: 'mono tone-coral',
                    style: { flexShrink: '0', fontSize: '11px', fontWeight: '700' },
                    text: t('wastedTag', { tokens: formatTokens(ev.wastedTokens ?? 0) }),
                  }),
                ]),
                el('div', { class: 'rank-row-metrics mono' }, [
                  el('span', {
                    text: t('gapVsTtl', {
                      gap: formatDuration(ev.gapMs),
                      ttl: formatDuration(ev.estimatedTtlMs),
                    }),
                  }),
                  el('span', {
                    text: `${t('cachePctShort', { pct: formatPercent(ev.cacheHitPct) })} · ${ev.modelId || ''}`,
                  }),
                ]),
                ev.causeDetail ? el('div', { class: 'event-detail', text: ev.causeDetail }) : null,
              ]);
            }),
        )
      : el('div', { class: 'card-subtitle', text: t('eventsEmpty') });

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('causesTitle')),
    causesNode,
    el('hr', { class: 'divider' }),
    makeCardHeader(t('eventsTitle'), [
      el('span', { class: 'pill pill-slate mono', text: String(events.length) }),
    ]),
    eventsNode,
  ]);
}

function renderCacheTab() {
  const panel = dom.panels.cache;
  const snap = state.snapshot;
  if (!snap) {
    mount(
      panel,
      el('div', { class: 'bento-grid' }, [
        el('div', { class: 'empty-state span-2', text: t('loading') }),
      ]),
    );
    return;
  }
  const cache = snap.cache || {};
  mount(
    panel,
    el('div', { class: 'bento-grid' }, [
      buildCacheHeroCard(cache),
      buildWarmthAndTtlCard(cache),
      buildSurvivalCurveCard(cache),
      buildCausesAndEventsCard(cache),
    ]),
  );
}

// ---------------------------------------------------------------------------
// TAB 4: AUDIT, SUBAGENTS, QUOTA & EXPORT
// ---------------------------------------------------------------------------

function buildStartupTaxCard() {
  const audit = state.audit || state.snapshot?.startupTax || null;
  const rescanBtn = el('button', {
    type: 'button',
    class: 'action-btn',
    disabled: state.auditLoading,
    text: state.auditLoading ? t('loadingQuotaBtn') : t('rescanBtn'),
    onClick: () => ensureAuditLoaded(true),
  });

  if (!audit) {
    return el('article', { class: 'bento-card span-2' }, [
      makeCardHeader(t('auditTitle'), [rescanBtn]),
      el('div', { class: 'empty-state', text: state.auditLoading ? t('loading') : t('auditNoItems') }),
    ]);
  }

  const cats = audit.categories || {};
  const totalBase = audit.totalBaselineTokens || 0;
  const totalOnDemand = audit.totalOnDemandTokens || 0;
  const combined = totalBase + totalOnDemand;

  const segments = [
    { key: 'cat_workspaceInstructions', val: cats.workspaceInstructions || 0, color: '#6366f1' },
    { key: 'cat_rules', val: cats.rules || 0, color: '#8b5cf6' },
    { key: 'cat_skillsIndex', val: cats.skillsIndex || 0, color: '#0ea5e9' },
    { key: 'cat_mcpSchemas', val: cats.mcpSchemas || 0, color: '#f59e0b' },
    { key: 'cat_onDemand', val: totalOnDemand, color: '#10b981' },
  ];

  const barW = 400;
  const barH = 14;
  let x = 0;
  const barEls = [
    svgEl('defs', null, [
      svgEl('clipPath', { id: 'audit-bar-clip' }, [
        svgEl('rect', { x: '0', y: '0', width: String(barW), height: String(barH), rx: '5' }),
      ]),
    ]),
    svgEl('rect', { x: '0', y: '0', width: String(barW), height: String(barH), rx: '5', fill: 'var(--track-bg)' }),
  ];
  if (combined > 0) {
    const g = svgEl('g', { 'clip-path': 'url(#audit-bar-clip)' });
    for (const s of segments) {
      if (s.val <= 0) continue;
      const sw = (s.val / combined) * barW;
      g.appendChild(
        svgEl(
          'rect',
          { x: x.toFixed(2), y: '0', width: Math.max(1.5, sw).toFixed(2), height: String(barH), fill: s.color },
          [svgEl('title', { text: `${t(s.key)}: ${formatTokens(s.val)}` })],
        ),
      );
      x += sw;
    }
    barEls.push(g);
  }

  const warnings = Array.isArray(audit.warnings) ? audit.warnings : [];
  const items = Array.isArray(audit.items)
    ? [...audit.items].sort((a, b) => (b.estimatedTokens || 0) - (a.estimatedTokens || 0))
    : [];

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('auditTitle'), [rescanBtn]),
    el('div', { class: 'kpi-strip cols-3' }, [
      makeKpiTile(
        t('alwaysOnBaseline'),
        formatTokens(totalBase),
        null,
        totalBase > 20_000 ? 'tone-coral' : totalBase > 10_000 ? 'tone-amber' : 'tone-emerald',
      ),
      makeKpiTile(t('onDemandFootprint'), formatTokens(totalOnDemand)),
      makeKpiTile(t('filesScanned'), String(audit.totalFilesScanned ?? 0)),
    ]),
    el('div', { class: 'svg-wrap' }, [
      svgEl('svg', { viewBox: `0 0 ${barW} ${barH}`, role: 'img', 'aria-label': t('auditTitle') }, barEls),
    ]),
    el(
      'div',
      { class: 'badge-row' },
      segments.map((s) =>
        el('span', { class: 'pill pill-slate mono' }, [
          el('span', { class: 'dim-dot', style: { backgroundColor: s.color } }),
          el('span', { text: `${t(s.key)} ${formatTokens(s.val)}` }),
        ]),
      ),
    ),
    warnings.length > 0
      ? el('div', { class: 'alert-box alert-warn' }, [
          el('div', { class: 'alert-heading', text: `${t('auditWarningsTitle')} (${warnings.length})` }),
          ...warnings.map((w) => el('div', { class: 'event-detail', text: `• ${w}` })),
        ])
      : null,
    items.length > 0
      ? el(
          'div',
          { class: 'audit-list' },
          items.slice(0, 20).map((item) =>
            el('div', { class: 'rank-row' }, [
              el('div', { class: 'rank-row-head' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', {
                    class: `pill ${item.alwaysOn ? 'pill-amber' : 'pill-emerald'}`,
                    text: item.alwaysOn ? t('auditAlwaysOn') : t('auditOnDemand'),
                  }),
                  el('span', { class: 'pill pill-slate', text: item.kind || 'file' }),
                  el('span', { class: 'hog-target truncate mono', text: item.name, title: item.relativePath || item.name }),
                ]),
                el('span', { class: 'mono dim-tokens', text: formatTokens(item.estimatedTokens ?? 0) }),
              ]),
              el('div', { class: 'rank-row-metrics mono' }, [
                el('span', {
                  class: 'truncate',
                  text: compactPath(item.relativePath || item.name, 48),
                  title: item.relativePath || '',
                }),
                el('span', { text: item.scope || 'workspace' }),
              ]),
            ]),
          ),
        )
      : el('div', { class: 'empty-state', text: t('auditNoItems') }),
  ]);
}

function buildSubagentCard(subagents) {
  const sub = subagents || null;
  if (!sub) {
    return el('article', { class: 'bento-card' }, [
      makeCardHeader(t('subagentTitle')),
      el('div', { class: 'empty-state', text: t('noSubagents') }),
    ]);
  }

  const parent = sub.parent || {};
  const agg = sub.childrenAggregate || { count: 0 };
  const combined = sub.combinedTotal || {};
  const children = Array.isArray(sub.children) ? sub.children : [];
  const alerts = Array.isArray(sub.alerts) ? sub.alerts : [];

  const alertsNode =
    alerts.length > 0
      ? el(
          'div',
          { class: 'subagent-list' },
          alerts.map((a) =>
            el('div', { class: `alert-box ${a.severity === 'critical' ? 'alert-critical' : 'alert-warn'}` }, [
              el('div', { class: 'alert-heading' }, [
                el('span', { text: t(`alert_${a.code}`) }),
                el('span', { class: 'mono', text: `${a.role || shortId(a.conversationId)} · D${a.depth}` }),
              ]),
              el('div', { class: 'event-detail', text: a.message }),
            ]),
          ),
        )
      : null;

  const treeNode =
    children.length > 0
      ? el(
          'div',
          { class: 'subagent-list' },
          children.map((c) => {
            const indentPx = Math.min(28, Math.max(0, ((c.depth || 1) - 1) * 12));
            const fillPct = Math.max(0, Math.min(100, c.contextFillPct || 0));
            const fillColor =
              fillPct >= 80
                ? 'var(--accent-coral)'
                : fillPct >= 60
                  ? 'var(--accent-amber)'
                  : 'var(--accent-sky)';
            return el('div', { class: 'subagent-node', style: { marginLeft: `${indentPx}px` } }, [
              el('div', { class: 'rank-row-head' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', { class: 'pill pill-indigo mono', text: t('subagentDepth', { d: c.depth ?? 1 }) }),
                  el('span', {
                    class: 'hog-target truncate mono',
                    text: c.role || c.typeName || shortId(c.conversationId, 10),
                    title: c.conversationId,
                  }),
                ]),
                el('span', { class: 'mono dim-tokens', text: formatTokens(c.totalTokens ?? 0) }),
              ]),
              el('div', { class: 'mini-progress' }, [
                el('div', {
                  class: 'mini-progress-fill',
                  style: { width: `${fillPct.toFixed(1)}%`, backgroundColor: fillColor },
                }),
              ]),
              el('div', { class: 'rank-row-metrics mono' }, [
                el('span', {
                  text: `${c.model || '—'} · ${c.turns ?? 0} ${t('ctxTurns')} · ${t('subagentFill', { pct: formatPercent(c.contextFillPct, 0) })}`,
                }),
                el('span', {
                  text: `${t('cachePctShort', { pct: formatPercent(c.cacheHitPct, 0) })}${c.errorCount > 0 ? ` · ${c.errorCount} err` : ''}`,
                }),
              ]),
              Array.isArray(c.alerts) && c.alerts.length > 0
                ? el(
                    'div',
                    { class: 'badge-row' },
                    c.alerts.map((al) =>
                      el('span', {
                        class: `pill ${al.severity === 'critical' ? 'pill-coral' : 'pill-amber'}`,
                        text: t(`alert_${al.code}`),
                      }),
                    ),
                  )
                : null,
            ]);
          }),
        )
      : el('div', { class: 'card-subtitle', text: t('noSubagents') });

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('subagentTitle'), [
      el('span', { class: 'pill pill-slate mono', text: `${combined.agentCount ?? 1} agents` }),
    ]),
    alertsNode,
    el('div', { class: 'kpi-strip cols-3' }, [
      makeKpiTile(
        t('parentAgent'),
        formatTokens(parent.totalTokens ?? 0),
        `${parent.turns ?? 0}t · ${t('cachePctShort', { pct: formatPercent(parent.cacheHitPct, 0) })}`,
      ),
      makeKpiTile(
        t('childAgents'),
        `${agg.count ?? 0} (${formatTokens(agg.totalTokens ?? 0)})`,
        `${agg.turns ?? 0}t · D${agg.maxDepth ?? 0}`,
      ),
      makeKpiTile(
        t('combinedTotal'),
        formatTokens(combined.totalTokens ?? 0),
        t('subagentShare', { pct: formatPercent(combined.subagentSharePct ?? 0, 1) }),
      ),
    ]),
    treeNode,
    (sub.cyclesDetected > 0 || sub.depthCapHits > 0)
      ? el('div', {
          class: 'kpi-sub mono',
          text: t('subagentCyclesNote', { cycles: sub.cyclesDetected || 0, caps: sub.depthCapHits || 0 }),
        })
      : null,
  ]);
}

function buildQuotaCard() {
  const quota = state.quota;
  const loadBtn = el('button', {
    type: 'button',
    class: `action-btn ${!quota ? 'btn-primary' : ''}`.trim(),
    disabled: state.quotaLoading,
    text: state.quotaLoading
      ? t('loadingQuotaBtn')
      : quota
        ? t('refreshQuotaBtn')
        : t('loadQuotaBtn'),
    onClick: () => loadQuotaOnDemand(),
  });

  const rightBadges = [];
  if (quota?.fromCache) {
    rightBadges.push(
      el('span', {
        class: `pill ${quota.stale ? 'pill-amber' : 'pill-slate'}`,
        text: quota.stale ? t('quotaStaleTag') : t('quotaCachedTag'),
      }),
    );
  }
  rightBadges.push(loadBtn);

  if (!quota) {
    return el('article', { class: 'bento-card' }, [
      makeCardHeader(t('quotaTitle'), rightBadges),
      el('div', { class: 'empty-state', text: t('quotaOnDemandHint') }),
    ]);
  }

  if (!quota.available) {
    return el('article', { class: 'bento-card' }, [
      makeCardHeader(t('quotaTitle'), rightBadges),
      el('div', {
        class: 'alert-box alert-warn',
        text: t('quotaUnavailable', { err: quota.error || 'unavailable' }),
      }),
    ]);
  }

  const buckets = Array.isArray(quota.buckets) ? quota.buckets : [];

  return el('article', { class: 'bento-card' }, [
    makeCardHeader(t('quotaTitle'), rightBadges),
    buckets.length > 0
      ? el(
          'div',
          { class: 'quota-list' },
          buckets.map((b) => {
            const usedPct =
              typeof b.usedFraction === 'number' ? Math.max(0, Math.min(100, b.usedFraction * 100)) : 0;
            const remPct =
              typeof b.remainingFraction === 'number'
                ? Math.max(0, Math.min(100, b.remainingFraction * 100))
                : null;
            const elapsedPct =
              typeof b.windowElapsedFraction === 'number'
                ? Math.max(0, Math.min(100, b.windowElapsedFraction * 100))
                : null;
            const fillColor =
              b.paceStatus === 'critical'
                ? 'var(--accent-coral)'
                : b.paceStatus === 'fast'
                  ? 'var(--accent-amber)'
                  : b.paceStatus === 'on-pace'
                    ? 'var(--accent-sky)'
                    : 'var(--accent-emerald)';

            const exhaustText = b.isExpired
              ? t('quotaExpired')
              : typeof b.estimatedExhaustionMs === 'number' &&
                  Number.isFinite(b.estimatedExhaustionMs) &&
                  (b.resetInMs === null || b.estimatedExhaustionMs < b.resetInMs)
                ? t('quotaExhaustIn', { time: formatDuration(b.estimatedExhaustionMs) })
                : t('quotaSafePace');

            const paceKey = `pace_${String(b.paceStatus || 'unknown').replace(/-/g, '_')}`;

            return el('div', { class: 'quota-item' }, [
              el('div', { class: 'rank-row-head' }, [
                el('div', { class: 'hog-left' }, [
                  el('span', { class: 'pill pill-indigo mono', text: b.window === 'weekly' ? '7d' : b.window || 'pool' }),
                  el('span', { class: 'hog-target truncate', text: b.name || b.id, title: b.id }),
                ]),
                el('span', {
                  class: `pill ${paceTone(b.paceStatus)}`,
                  text:
                    typeof b.paceRatio === 'number' && Number.isFinite(b.paceRatio)
                      ? `${t(paceKey)} (${b.paceRatio.toFixed(2)}×)`
                      : t(paceKey),
                }),
              ]),
              el('div', { class: 'quota-track' }, [
                el('div', {
                  class: 'quota-fill',
                  style: { width: `${usedPct.toFixed(1)}%`, backgroundColor: fillColor },
                }),
                elapsedPct !== null
                  ? el('div', {
                      class: 'quota-pace-marker',
                      style: { left: `${elapsedPct.toFixed(1)}%` },
                      title: t('quotaPaceMarkerHint', { pct: formatPercent(elapsedPct, 0) }),
                    })
                  : null,
              ]),
              el('div', { class: 'rank-row-metrics mono' }, [
                el('span', {
                  text:
                    remPct !== null
                      ? `${t('quotaRemaining', { pct: formatPercent(remPct, 0) })} · ${t('quotaUsed', { pct: formatPercent(usedPct, 0) })}`
                      : t('quotaExpired'),
                }),
                el('span', {
                  text:
                    b.resetInMs !== null && !b.isExpired
                      ? `${t('quotaResetIn', { time: formatDuration(b.resetInMs) })} · ${exhaustText}`
                      : exhaustText,
                }),
              ]),
            ]);
          }),
        )
      : el('div', { class: 'empty-state', text: t('quotaUnavailable', { err: 'No quota buckets' }) }),
  ]);
}

function buildExportHref(format) {
  const q = new URLSearchParams();
  q.set('format', format);
  q.set('scope', state.exportScope);
  q.set('range', state.usageRange);
  q.set('lang', state.lang);
  q.set('currency', state.currency);
  if (state.sessionId && state.exportScope !== 'usage') q.set('session', state.sessionId);
  if (format === 'csv' && state.exportScope !== 'session') q.set('by', state.usageDim);
  if (state.uiToken) q.set('token', state.uiToken);
  return `./api/export?${q.toString()}`;
}

function buildExportCard() {
  const scopes = ['session', 'usage', 'all'];
  const scopeSelect = el(
    'select',
    {
      class: 'ctrl-select',
      'aria-label': t('exportScopeLabel'),
      onChange: (evt) => {
        state.exportScope = evt.target.value;
        savePrefs({ exportScope: state.exportScope });
        renderAuditTab();
      },
    },
    scopes.map((sc) =>
      el('option', {
        value: sc,
        text: t(`scope_${sc}`),
        selected: state.exportScope === sc,
      }),
    ),
  );

  return el('article', { class: 'bento-card span-2' }, [
    makeCardHeader(t('exportTitle')),
    el('div', { class: 'export-bar' }, [
      el('div', { class: 'badge-row' }, [
        el('span', { class: 'chip-group-label', text: t('exportScopeLabel') }),
        scopeSelect,
      ]),
      el('div', { class: 'export-links' }, [
        el('a', {
          class: 'action-btn',
          href: buildExportHref('json'),
          download: `agy-ctx-${state.exportScope}.json`,
          text: t('exportJson'),
        }),
        el('a', {
          class: 'action-btn',
          href: buildExportHref('csv'),
          download: `agy-ctx-${state.exportScope}.csv`,
          text: t('exportCsv'),
        }),
        el('a', {
          class: 'action-btn btn-primary',
          href: buildExportHref('md'),
          download: `agy-ctx-${state.exportScope}.md`,
          text: t('exportMd'),
        }),
      ]),
    ]),
  ]);
}

function renderAuditTab() {
  const panel = dom.panels.audit;
  mount(
    panel,
    el('div', { class: 'bento-grid' }, [
      buildStartupTaxCard(),
      buildSubagentCard(state.snapshot?.subagents),
      buildQuotaCard(),
      buildExportCard(),
    ]),
  );
}

// ---------------------------------------------------------------------------
// Active Tab Router & Wiring
// ---------------------------------------------------------------------------

function renderActiveTab() {
  if (state.tab === 'context') renderContextTab();
  else if (state.tab === 'usage') renderUsageTab();
  else if (state.tab === 'cache') renderCacheTab();
  else if (state.tab === 'audit') renderAuditTab();
}

function bindEvents() {
  // Pause / Resume SSE
  dom.sseStatusBtn.addEventListener('click', () => {
    state.paused = !state.paused;
    if (state.paused) {
      disconnectSse();
      state.sseStatus = 'paused';
      updateSseStatusUi();
    } else {
      state.sseRetryCount = 0;
      fetchSnapshot();
      connectSse();
    }
  });

  // Currency selector
  dom.currencySelect.addEventListener('change', (evt) => {
    const next = evt.target.value;
    if (!VALID_CURRENCIES.has(next)) return;
    state.currency = next;
    state.usageDirty = true;
    savePrefs({ currency: next });
    fetchSnapshot();
    if (state.tab === 'usage') fetchUsage();
    connectSse();
  });

  // Language toggle
  dom.langToggleBtn.addEventListener('click', () => {
    state.lang = state.lang === 'en' ? 'zh' : 'en';
    savePrefs({ lang: state.lang });
    applyLanguageChrome();
    renderActiveTab();
  });

  // Theme cycle: auto -> dark -> light -> auto
  dom.themeToggleBtn.addEventListener('click', () => {
    const order = ['auto', 'dark', 'light'];
    const idx = order.indexOf(state.theme);
    state.theme = order[(idx + 1) % order.length];
    savePrefs({ theme: state.theme });
    applyTheme();
  });

  // Session switcher
  dom.sessionSelect.addEventListener('change', (evt) => {
    state.sessionId = evt.target.value || '';
    state.auditWorkspaceKey = null;
    fetchSnapshot();
    connectSse();
  });

  // Manual Refresh
  dom.refreshBtn.addEventListener('click', async () => {
    dom.refreshBtn.classList.add('is-spinning');
    try {
      await fetchSessions({ silent: true });
      await fetchSnapshot();
      if (state.tab === 'usage') {
        await fetchUsage();
      } else {
        state.usageDirty = true;
      }
      if (state.tab === 'audit') {
        await ensureAuditLoaded(true);
      }
    } finally {
      setTimeout(() => dom.refreshBtn.classList.remove('is-spinning'), 320);
    }
  });

  // 4-Tab navigation with ARIA keyboard support
  for (let i = 0; i < dom.tabButtons.length; i++) {
    const btn = dom.tabButtons[i];
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    btn.addEventListener('keydown', (evt) => {
      let nextIdx = null;
      if (evt.key === 'ArrowRight') nextIdx = (i + 1) % dom.tabButtons.length;
      else if (evt.key === 'ArrowLeft') nextIdx = (i - 1 + dom.tabButtons.length) % dom.tabButtons.length;
      else if (evt.key === 'Home') nextIdx = 0;
      else if (evt.key === 'End') nextIdx = dom.tabButtons.length - 1;
      if (nextIdx !== null) {
        evt.preventDefault();
        dom.tabButtons[nextIdx].focus();
        switchTab(dom.tabButtons[nextIdx].dataset.tab);
      }
    });
  }

  window.addEventListener('beforeunload', () => disconnectSse());
}

async function bootstrap() {
  applyLanguageChrome();
  bindEvents();
  switchTab(state.tab);

  await fetchSessions({ silent: true });
  await fetchSnapshot({
    includeQuota: state.autoLoadQuota,
    includeAudit: state.tab === 'audit',
  });

  if (state.tab === 'usage') {
    await fetchUsage();
  } else if (state.tab === 'audit') {
    await ensureAuditLoaded();
  }

  connectSse();
  setInterval(tickLiveElements, 1000);
  setInterval(() => {
    if (!state.paused && !document.hidden) {
      fetchSessions({ silent: true });
    }
  }, 30_000);
}

bootstrap();
