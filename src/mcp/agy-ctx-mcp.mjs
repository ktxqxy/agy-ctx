#!/usr/bin/env node
/**
 * @fileoverview Opt-in, zero-dependency, strictly read-only MCP (Model Context Protocol)
 * stdio server bundled with `agy-ctx`.
 *
 * Enable via `./install.sh --with-mcp` (or `agy-ctx install --with-mcp`).
 * Exposes 2 lean read-only tools:
 *   - `get_conversation_context`
 *   - `list_recent_conversations`
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  discoverConversations,
  findConversationArtifacts,
  loadSessionSnapshot,
} from '../core/index.mjs';
import {
  DIM_LABELS_ZH,
  fmtDurationShort,
  fmtTok,
  formatHogTarget,
  renderBar,
} from '../hooks/governor-core.mjs';

export const MCP_SERVER_INFO = Object.freeze({
  name: 'agy-ctx-mcp',
  version: '1.1.0',
});

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function computeCompactionAdvice(context, compaction) {
  const usedPct = context?.usedPct ?? 0;
  const turnsLeft = compaction?.turnsUntilAutoCompact ?? null;
  const savings = compaction?.estimatedSavingsNext10TurnsTokens ?? 0;

  if (usedPct >= 85) {
    return {
      level: 'critical',
      shouldCompactNow: true,
      turnsUntilAutoCompact: turnsLeft,
      summary: 'High context usage (>=85%); strongly recommend /compact or clean handoff.',
    };
  }
  if (usedPct >= 70) {
    return {
      level: 'warning',
      shouldCompactNow: false,
      turnsUntilAutoCompact: turnsLeft,
      summary: 'Approaching auto-compact ceiling (>=70%); compact at the next milestone.',
    };
  }
  if (
    (compaction?.recommendation === 'overdue' || compaction?.recommendation === 'now') &&
    savings > 10_000
  ) {
    return {
      level: 'healthy_economic',
      shouldCompactNow: false,
      turnsUntilAutoCompact: turnsLeft,
      estimatedSavingsNext10TurnsTokens: savings,
      summary: `Capacity healthy (${usedPct.toFixed(1)}%), though compacting could save ~${fmtTok(savings)} over the next 10 turns.`,
    };
  }
  return {
    level: 'healthy',
    shouldCompactNow: false,
    turnsUntilAutoCompact: turnsLeft,
    summary: 'Capacity healthy; no compaction needed.',
  };
}

export function buildCompactMcpPayload(snapshot, detail) {
  if (!snapshot?.found) {
    return {
      found: false,
      conversationId: snapshot?.conversationId ?? null,
      message: 'Conversation not found or has no recorded telemetry yet.',
    };
  }

  const ctx = snapshot.context || {};
  const cacheSummary = snapshot.cache?.summary || {};
  const warmth = snapshot.cache?.warmth || null;
  const tok = snapshot.tokens || {};
  const subAgg = snapshot.subagents?.childrenAggregate || null;
  const subCombined = snapshot.subagents?.combinedTotal || null;

  const result = {
    found: true,
    conversationId: snapshot.conversationId,
    shortId: (snapshot.conversationId || '').slice(0, 8),
    sourceKind: snapshot.sourceKind,
    dataSource: ctx.dataSource ?? null,
    model: ctx.modelInfo?.displayName || ctx.modelInfo?.id || null,
    turns: tok.turns ?? 0,
    context: {
      usedTokens: ctx.usedTokens ?? 0,
      effectiveBudgetTokens: ctx.effectiveBudgetTokens ?? ctx.autoCompactTokens ?? 0,
      physicalWindowTokens: ctx.physicalWindowTokens ?? 0,
      freeSpaceTokens: ctx.freeSpaceTokens ?? 0,
      usedPct: ctx.usedPct ?? 0,
      remainingPct: ctx.remainingPct ?? 100,
    },
    cache: {
      overallHitPct: cacheSummary.overallHitPct ?? null,
      breakCount: cacheSummary.breakCount ?? 0,
      warmthStatus: warmth?.status ?? 'unknown',
      warmthRemainingSec:
        warmth && Number.isFinite(warmth.remainingMs)
          ? Math.max(0, Math.round(warmth.remainingMs / 1000))
          : null,
    },
    compaction: computeCompactionAdvice(ctx, snapshot.compaction),
    topHogs: (ctx.topHogs || []).slice(0, detail ? 8 : 3).map((h) => ({
      rank: h.rank,
      category: h.category,
      tool: h.toolName,
      target: formatHogTarget(h),
      estimatedTokens: h.estimatedTokens,
      shareOfUsedPct: h.shareOfUsedPct,
    })),
    subagents: {
      childCount: subAgg?.count ?? 0,
      subagentSharePct: subCombined?.subagentSharePct ?? 0,
      combinedTotalTokens: subCombined?.totalTokens ?? tok.totalTokens ?? 0,
    },
  };

  if (detail) {
    const usedTok = ctx.usedTokens || 0;
    result.dimensions = (ctx.dimensions || [])
      .filter((d) => (d?.tokens ?? 0) > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .map((d) => ({
        key: d.key,
        label: d.label,
        tokens: d.tokens,
        pct: usedTok > 0 ? Math.round((d.tokens / usedTok) * 1000) / 10 : 0,
      }));
    result.duplicateReads = {
      count: ctx.duplicateReads?.duplicateReadCount ?? 0,
      wastedTokens: ctx.duplicateReads?.wastedTokens ?? 0,
      files: (ctx.duplicateReads?.files || []).slice(0, 5),
    };
    result.cumulativeTokens = {
      freshInputTokens: tok.freshInputTokens ?? 0,
      cacheReadTokens: tok.cacheReadTokens ?? 0,
      outputTokens: tok.outputTokens ?? 0,
      thinkingTokens: tok.thinkingTokens ?? 0,
      totalTokens: tok.totalTokens ?? 0,
      costUsd: tok.costUsd ?? 0,
      cacheSavedUsd: tok.cacheSavedUsd ?? 0,
    };
  }

  return result;
}

export function buildMcpMarkdownCard(snapshot, detail) {
  const payload = buildCompactMcpPayload(snapshot, detail);
  if (!payload.found) {
    return `### ⚠️ 未找到会话\n${payload.message}`;
  }
  const c = payload.context;
  const icon =
    c.usedPct >= 80 ? '🔴' : c.usedPct >= 65 ? '🟠' : c.usedPct >= 50 ? '🟡' : '🟢';

  const statusMap = { warm: '温热', cooling: '降温中', cold: '已冷却' };
  const warmthLabel = statusMap[payload.cache.warmthStatus] || '';
  const warmthRem =
    warmthLabel && payload.cache.warmthStatus !== 'cold' && payload.cache.warmthRemainingSec
      ? ` (余约 ${fmtDurationShort(payload.cache.warmthRemainingSec * 1000)})`
      : '';
  const cacheStr =
    `${payload.cache.overallHitPct !== null ? `命中 ${payload.cache.overallHitPct.toFixed(1)}%` : '暂无统计'}` +
    `${warmthLabel ? ` · ${warmthLabel}${warmthRem}` : ''}` +
    `${payload.cache.breakCount > 0 ? ` · 断链 ${payload.cache.breakCount} 次` : ''}`;

  const lines = [
    `### ${icon} 上下文占用（会话 \`${payload.shortId}\`）`,
    `- **水位**：\`[${renderBar(c.usedPct)}]\` **${c.usedPct.toFixed(1)}%**（\`${fmtTok(c.usedTokens)}\` / \`${fmtTok(c.effectiveBudgetTokens)}\` 自动压缩线 · 物理窗口 \`${fmtTok(c.physicalWindowTokens)}\`）`,
    `- **模型**：\`${payload.model || 'unknown'}\` · 已交互 **${payload.turns}** 轮`,
    `- **缓存**：${cacheStr}`,
    `- **压缩**：${payload.compaction.turnsUntilAutoCompact !== null ? `距自动压缩约 ${payload.compaction.turnsUntilAutoCompact} 轮 · ` : ''}${payload.compaction.summary}`,
  ];

  if (payload.topHogs.length > 0) {
    lines.push(
      `- **Top 占用**：${payload.topHogs
        .slice(0, 3)
        .map((h) => `\`${h.target}\` (${fmtTok(h.estimatedTokens)})`)
        .join(' · ')}`,
    );
  }

  if (payload.subagents.childCount > 0) {
    lines.push(
      `- **子智能体**：${payload.subagents.childCount} 个子会话 · 占比 **${payload.subagents.subagentSharePct.toFixed(1)}%**（合计 \`${fmtTok(payload.subagents.combinedTotalTokens)}\`）`,
    );
  }

  if (detail && Array.isArray(payload.dimensions)) {
    lines.push('', '#### 10 维占用拆分');
    for (const d of payload.dimensions) {
      const label = DIM_LABELS_ZH[d.key] || d.label || d.key;
      lines.push(`- ${label}：\`${fmtTok(d.tokens)}\` (${d.pct.toFixed(1)}%)`);
    }
    if (payload.duplicateReads?.count > 0) {
      lines.push(
        '',
        `#### 重复读取诊断（共 ${payload.duplicateReads.count} 次 · 约浪费 \`${fmtTok(payload.duplicateReads.wastedTokens)}\`）`,
      );
    }
    if (payload.cumulativeTokens) {
      const t = payload.cumulativeTokens;
      lines.push(
        '',
        '#### 本会话累计用量',
        `- 新鲜输入 \`${fmtTok(t.freshInputTokens)}\` · 缓存读取 \`${fmtTok(t.cacheReadTokens)}\` · 输出 \`${fmtTok(t.outputTokens)}\`（含思考 \`${fmtTok(t.thinkingTokens)}\`）`,
        `- 累计总计 \`${fmtTok(t.totalTokens)}\` · 估算费用 \`$${t.costUsd.toFixed(3)}\`（缓存节省 \`$${t.cacheSavedUsd.toFixed(3)}\`）`,
      );
    }
  }

  return lines.join('\n');
}

export const MCP_TOOLS = Object.freeze([
  {
    name: 'get_conversation_context',
    description:
      'Read-only context window usage, cache hit/warmth, compaction advice, and top context hogs for a local Antigravity conversation. Pass conversation_id (full UUID or 6+ char prefix; for the current conversation, pass the Conversation ID from <user_information> or artifact path; omit for the latest active conversation).',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description:
            'Target conversation UUID or unique 6+ char hex prefix. Omit to inspect the most recently modified conversation.',
        },
        detail: {
          type: 'boolean',
          default: false,
          description:
            'When true, include 10-dimension token breakdown, duplicate reads, and cumulative session token/cost totals.',
        },
        format: {
          type: 'string',
          enum: ['json', 'markdown'],
          default: 'json',
          description: 'Output format: compact structured JSON (default) or Markdown summary card.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'list_recent_conversations',
    description:
      'List recently modified local Antigravity conversations (ID, short ID, source kind, updated time) to discover conversation IDs for get_conversation_context.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Maximum number of recent conversations to return (1-50, default 10).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

function resolveConversationId(query, discoveryOpts = {}) {
  if (!query || typeof query !== 'string' || !query.trim()) {
    return { conversationId: undefined, error: null };
  }
  const trimmed = query.trim();
  const exact = findConversationArtifacts(trimmed, discoveryOpts);
  if (exact) {
    return { conversationId: exact.conversationId, error: null };
  }
  const all = discoverConversations(discoveryOpts);
  const lower = trimmed.toLowerCase();
  const matches = all.filter((c) => c.conversationId.toLowerCase().startsWith(lower));
  if (matches.length === 1) {
    return { conversationId: matches[0].conversationId, error: null };
  }
  if (matches.length > 1) {
    return {
      conversationId: null,
      error: `Ambiguous conversation prefix "${trimmed}" matched ${matches.length} sessions: ${matches
        .slice(0, 5)
        .map((m) => m.conversationId.slice(0, 12))
        .join(', ')}`,
    };
  }
  return {
    conversationId: null,
    error: `Conversation "${trimmed}" not found in local Antigravity data directories.`,
  };
}

export async function callMcpTool(name, args = {}, discoveryOpts = {}) {
  if (name === 'get_conversation_context') {
    const query = typeof args.conversation_id === 'string' ? args.conversation_id : undefined;
    const detail = Boolean(args.detail);
    const format = args.format === 'markdown' ? 'markdown' : 'json';

    const resolved = resolveConversationId(query, discoveryOpts);
    if (resolved.error) {
      return {
        isError: true,
        content: [{ type: 'text', text: resolved.error }],
      };
    }

    const snapshot = await loadSessionSnapshot({
      ...discoveryOpts,
      conversationId: resolved.conversationId,
      includeSubagents: true,
      includeStartupTax: false,
      includeQuota: false,
    });

    const text =
      format === 'markdown'
        ? buildMcpMarkdownCard(snapshot, detail)
        : JSON.stringify(buildCompactMcpPayload(snapshot, detail), null, 2);

    return {
      content: [{ type: 'text', text }],
    };
  }

  if (name === 'list_recent_conversations') {
    const rawLimit = Number(args.limit ?? 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
      : 10;

    const all = discoverConversations(discoveryOpts);
    const items = all.slice(0, limit).map((c) => ({
      conversationId: c.conversationId,
      shortId: c.conversationId.slice(0, 8),
      sourceKind: c.sourceKind ?? 'unknown',
      hasDb: Boolean(c.dbPath),
      hasTranscript: Boolean(c.transcriptPath),
      updatedAt: Number.isFinite(c.mtimeMs) ? new Date(c.mtimeMs).toISOString() : null,
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { totalDiscovered: all.length, count: items.length, conversations: items },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  };
}

export async function handleMcpMessage(msg, discoveryOpts = {}) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = msg.method;

  if (!hasId) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const requested = msg.params?.protocolVersion;
      const protocolVersion =
        typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { tools: MCP_TOOLS } };
    }

    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments ?? {};
      if (typeof toolName !== 'string' || !toolName) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Missing tool name' },
        };
      }
      const result = await callMcpTool(toolName, toolArgs, discoveryOpts);
      return { jsonrpc: '2.0', id: msg.id, result };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
    }

    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

function startServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      return;
    }
    const response = await handleMcpMessage(parsed);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectRun()) {
  startServer();
}
