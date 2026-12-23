/**
 * @fileoverview Comprehensive verification suite for AGY Context Copilot v1.1.0:
 *  - 4-dimensional Context Health evaluation & debounce/hysteresis (`src/hooks/governor-core.mjs`)
 *  - PreInvocation `!ctx` / `!ctx m` / `!ctx coach` / 85% soft-brake (`src/hooks/shortcut-hook.mjs`)
 *  - Stop hook 5-guard concurrency-safe auto-governor (`src/hooks/governor-stop-hook.mjs`)
 *  - Opt-in read-only MCP stdio server (`src/mcp/agy-ctx-mcp.mjs`)
 *  - Installer `--with-mcp` opt-in & clean restoration (`scripts/install.mjs`)
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { install, uninstall } from '../scripts/install.mjs';
import {
  DEFAULT_GOVERNOR_CONFIG,
  assessContextHealth,
  buildCoachDirective,
  shouldAutoTriggerGovernor,
} from '../src/hooks/governor-core.mjs';
import { handleStopPayload } from '../src/hooks/governor-stop-hook.mjs';
import { handleShortcutPayload, parseCtxCommand } from '../src/hooks/shortcut-hook.mjs';
import { handleMcpMessage } from '../src/mcp/agy-ctx-mcp.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const SHORTCUT_SCRIPT = path.join(REPO_ROOT, 'src', 'hooks', 'shortcut-hook.mjs');
const STOP_SCRIPT = path.join(REPO_ROOT, 'src', 'hooks', 'governor-stop-hook.mjs');
const MCP_SCRIPT = path.join(REPO_ROOT, 'src', 'mcp', 'agy-ctx-mcp.mjs');

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-copilot-test-'));
});

after(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function makeSyntheticSnapshot({
  usedPct = 30,
  usedTokens = 153600,
  budget = 512000,
  turns = 12,
  compactionCount = 0,
  dupCount = 0,
  dupWasted = 0,
  breaks = 0,
  avoidable = 0,
  turnsLeft = 60,
} = {}) {
  return {
    found: true,
    conversationId: '11111111-2222-3333-4444-555555555555',
    context: {
      usedTokens,
      effectiveBudgetTokens: budget,
      physicalWindowTokens: 1048576,
      usedPct,
      modelInfo: { displayName: 'Gemini Neon (High)' },
      dimensionMap: { terminal: Math.round(usedTokens * 0.4) },
      duplicateReads: { duplicateReadCount: dupCount, wastedTokens: dupWasted, files: [] },
      topHogs: [{ target: 'build.log', estimatedTokens: 24000, category: 'shell' }],
    },
    compaction: { turnsUntilAutoCompact: turnsLeft },
    cache: {
      summary: { overallHitPct: 89.2, breakCount: breaks, avoidableBreakCount: avoidable },
      warmth: { status: 'warm', remainingMs: 240_000 },
    },
    tokens: { turns },
    subagents: {
      parent: { compactionCount },
      childrenAggregate: { count: 0 },
      combinedTotal: { subagentSharePct: 0 },
    },
  };
}

function makeTranscriptFixture(baseDir, convId, usedTokens, model = 'gemini-4-neon-high') {
  const transcriptPath = path.join(
    baseDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const cacheRead = Math.round(usedTokens * 0.8);
  const freshIn = Math.max(100, usedTokens - cacheRead);
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-01-20T10:00:00.000Z',
      content: 'Synthetic task prompt',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-01-20T10:00:02.000Z',
      model,
      input_tokens: freshIn,
      cache_read_tokens: cacheRead,
      output_tokens: 450,
      content: 'Synthetic planner response',
    }),
  ];
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
  return transcriptPath;
}

describe('governor-core: 4-dim health assessment & hysteresis', () => {
  it('classifies balanced thresholds accurately across all 4 dimensions', () => {
    assert.equal(assessContextHealth(makeSyntheticSnapshot({ usedPct: 30 })).severity, 'healthy');

    const warnFill = assessContextHealth(makeSyntheticSnapshot({ usedPct: 66 }));
    assert.equal(warnFill.severity, 'warn');
    assert.equal(warnFill.lean, 'prefer_compact');

    const fatigue = assessContextHealth(makeSyntheticSnapshot({ usedPct: 52, compactionCount: 2 }));
    assert.equal(fatigue.severity, 'warn');
    assert.equal(fatigue.lean, 'prefer_new_chat');

    const noise = assessContextHealth(
      makeSyntheticSnapshot({ usedPct: 48, dupCount: 5, dupWasted: 15_000 }),
    );
    assert.equal(noise.severity, 'warn');

    const cacheChurn = assessContextHealth(
      makeSyntheticSnapshot({ usedPct: 54, breaks: 2, avoidable: 2 }),
    );
    assert.equal(cacheChurn.severity, 'warn');

    const critFill = assessContextHealth(makeSyntheticSnapshot({ usedPct: 82 }));
    assert.equal(critFill.severity, 'critical');
    assert.equal(critFill.lean, 'prefer_new_chat');

    const imminent = assessContextHealth(makeSyntheticSnapshot({ usedPct: 60, turnsLeft: 4 }));
    assert.equal(imminent.severity, 'critical');
  });

  it('enforces single-shot bucket hysteresis and resets after compaction drop', () => {
    let state = {};
    let r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 66, turns: 15 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, true);
    state = r.nextState;

    r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 72, turns: 16 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, false);
    state = r.nextState;

    r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 81, turns: 18 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, true);
    state = r.nextState;

    r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 84, turns: 19 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, false);
    state = r.nextState;

    // Drops below resetBelowPct (55%) after /compact
    r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 26, turns: 20 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, false);
    assert.equal(r.nextState.lastBucket, 'healthy');
    state = r.nextState;

    r = shouldAutoTriggerGovernor(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 67, turns: 30 })),
      state,
      DEFAULT_GOVERNOR_CONFIG,
    );
    assert.equal(r.trigger, true);

    const directive = buildCoachDirective(
      assessContextHealth(makeSyntheticSnapshot({ usedPct: 82, turns: 25 })),
      { manual: false },
    );
    assert.ok(directive.includes('上下文护航专家'));
    assert.ok(directive.includes('策略 A'));
    assert.ok(directive.includes('/compact '));
  });
});

describe('shortcut-hook (PreInvocation): !ctx, !ctx m, !ctx coach, soft-brake', () => {
  it('parses commands accurately and rejects prose containing !ctx', () => {
    assert.deepEqual(parseCtxCommand('!ctx'), { mode: 'compact', mobile: false, sessionQuery: null });
    assert.deepEqual(parseCtxCommand('！ctx detail'), {
      mode: 'detail',
      mobile: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('!ctx m'), { mode: 'compact', mobile: true, sessionQuery: null });
    assert.deepEqual(parseCtxCommand('！ctx coach'), {
      mode: 'coach',
      mobile: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('!ctx a1b2c3d4 detail'), {
      mode: 'detail',
      mobile: false,
      sessionQuery: 'a1b2c3d4',
    });
    assert.equal(parseCtxCommand('帮我修改一下 !ctx hook 脚本'), null);
  });

  it('executes 0-token shortcuts, mobile plain fallback, coach directive, and mid-turn 85% soft-brake', async () => {
    const fakeHome = path.join(tmpRoot, 'shortcut-home');
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const transcriptPath = makeTranscriptFixture(fakeHome, convId, 445_000); // ~86.9% of 512k
    const artDir = path.join(tmpRoot, 'shortcut-art');

    // Normal prompt fast-path
    const normal = await handleShortcutPayload(
      { invocationNum: 0, conversationId: convId, lastUserInput: 'Normal prompt' },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.deepEqual(normal, {});

    // !ctx markdown terminate
    const compact = await handleShortcutPayload(
      {
        invocationNum: 0,
        conversationId: convId,
        transcriptPath,
        lastUserInput: '!ctx',
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal(compact.terminationBehavior, 'terminate');
    assert.equal(compact.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(compact.injectSteps[0].systemMessage.metadata.user_markdown.includes('上下文占用'));

    // !ctx m errorMessage terminate (iOS 0-token fallback)
    const mobile = await handleShortcutPayload(
      {
        invocationNum: 0,
        conversationId: convId,
        transcriptPath,
        lastUserInput: '!ctx m',
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal(mobile.terminationBehavior, 'terminate');
    assert.ok(mobile.injectSteps[0].errorMessage.userMessage.includes('上下文占用'));

    // !ctx coach non-terminating directive
    const coach = await handleShortcutPayload(
      {
        invocationNum: 0,
        conversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
        lastUserInput: '!ctx coach',
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal('terminationBehavior' in coach, false);
    assert.ok(coach.injectSteps[0].systemMessage.systemMessage.includes('上下文护航专家'));

    // Mid-turn soft-brake on invocationNum=4 at >=85%
    const brake1 = await handleShortcutPayload(
      {
        invocationNum: 4,
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal('terminationBehavior' in brake1, false);
    assert.ok(brake1.injectSteps[0].systemMessage.systemMessage.includes('红线柔和刹车'));

    // Debounced on invocationNum=8
    const brake2 = await handleShortcutPayload(
      {
        invocationNum: 8,
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.deepEqual(brake2, {});

    // Direct CLI fail-open on malformed stdin
    const proc = spawnSync(process.execPath, [SHORTCUT_SCRIPT], {
      input: '{invalid json',
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0);
    assert.equal(proc.stdout, '{}');
  });
});

describe('governor-stop-hook (Stop): concurrency safety & auto-trigger', () => {
  it('enforces all 5 safety guards and triggers cleanly when root conversation crosses threshold', async () => {
    const fakeHome = path.join(tmpRoot, 'stop-home');
    const convId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const transcriptPath = makeTranscriptFixture(fakeHome, convId, 360_000); // ~70.3% of 512k
    const artDir = path.join(tmpRoot, 'stop-art');

    // Guard 1: non-NO_TOOL_CALL
    assert.deepEqual(
      await handleStopPayload(
        {
          terminationReason: 'TERMINAL_CUSTOM_HOOK',
          fullyIdle: true,
          continuationActive: false,
          executionNum: 0,
          conversationId: convId,
          transcriptPath,
          artifactDirectoryPath: artDir,
        },
        { discoveryOpts: { homeDir: fakeHome } },
      ),
      { decision: 'allow' },
    );

    // Guard 2: fullyIdle=false (background tasks / subagents running)
    assert.deepEqual(
      await handleStopPayload(
        {
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: false,
          continuationActive: false,
          executionNum: 0,
          conversationId: convId,
          transcriptPath,
          artifactDirectoryPath: artDir,
        },
        { discoveryOpts: { homeDir: fakeHome } },
      ),
      { decision: 'allow' },
    );

    // Guard 3: continuationActive=true
    assert.deepEqual(
      await handleStopPayload(
        {
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          continuationActive: true,
          executionNum: 1,
          conversationId: convId,
          transcriptPath,
          artifactDirectoryPath: artDir,
        },
        { discoveryOpts: { homeDir: fakeHome } },
      ),
      { decision: 'allow' },
    );

    // Guard 4: child subagent
    assert.deepEqual(
      await handleStopPayload(
        {
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          continuationActive: false,
          executionNum: 0,
          conversationId: convId,
          rootConversationId: '00000000-0000-0000-0000-000000000000',
          transcriptPath,
          artifactDirectoryPath: artDir,
        },
        { discoveryOpts: { homeDir: fakeHome } },
      ),
      { decision: 'allow' },
    );

    // Guard 5: !ctx coach just ran
    assert.deepEqual(
      await handleStopPayload(
        {
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          continuationActive: false,
          executionNum: 0,
          conversationId: convId,
          lastUserInput: '!ctx coach',
          transcriptPath,
          artifactDirectoryPath: artDir,
        },
        { discoveryOpts: { homeDir: fakeHome } },
      ),
      { decision: 'allow' },
    );

    // All guards clear & 70.3% >= 65% -> triggers continue!
    const triggered = await handleStopPayload(
      {
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal(triggered.decision, 'continue');
    assert.ok(triggered.reason.includes('上下文护航专家'));

    // Next stop at same 70.3% warn bucket -> debounced (allow)
    const debounced = await handleStopPayload(
      {
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { discoveryOpts: { homeDir: fakeHome } },
    );
    assert.deepEqual(debounced, { decision: 'allow' });

    // CLI fail-open check
    const proc = spawnSync(process.execPath, [STOP_SCRIPT], {
      input: 'not-json',
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
  });
});

describe('opt-in MCP server & installer --with-mcp lifecycle', () => {
  it('handles JSON-RPC 2.0 MCP protocol cleanly on isolated home data', async () => {
    const fakeHome = path.join(tmpRoot, 'mcp-home');
    const convId = 'cccccccc-dddd-eeee-ffff-111111111111';
    makeTranscriptFixture(fakeHome, convId, 120_000);
    const discoveryOpts = { homeDir: fakeHome };

    const initRes = await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      discoveryOpts,
    );
    assert.equal(initRes.result.serverInfo.name, 'agy-ctx-mcp');

    const notifRes = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifRes, null);

    const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      ['get_conversation_context', 'list_recent_conversations'],
    );

    const ctxRes = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_conversation_context', arguments: { conversation_id: 'cccccccc' } },
      },
      discoveryOpts,
    );
    const parsed = JSON.parse(ctxRes.result.content[0].text);
    assert.equal(parsed.found, true);
    assert.equal(parsed.conversationId, convId);

    const recentRes = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'list_recent_conversations', arguments: { limit: 5 } },
      },
      discoveryOpts,
    );
    const recent = JSON.parse(recentRes.result.content[0].text);
    assert.equal(recent.count, 1);

    // Direct stdio process smoke test
    const proc = spawnSync(process.execPath, [MCP_SCRIPT], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`,
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout.trim()), { jsonrpc: '2.0', id: 9, result: {} });
  });

  it('keeps MCP opt-in by default and cleanly registers/removes it with --with-mcp', () => {
    const fakeHome = path.join(tmpRoot, 'install-mcp-home');
    const mcpConfigPath = path.join(fakeHome, '.gemini', 'config', 'mcp_config.json');

    // Default install does NOT create mcp_config.json
    const defRes = install({ homeDir: fakeHome, repoRoot: REPO_ROOT });
    assert.equal(defRes.mcp.requested, false);
    assert.equal(fs.existsSync(mcpConfigPath), false);

    // Pre-existing mcp_config.json with another server
    fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { existing_srv: { command: 'echo', args: ['ok'] } } }, null, 2),
      'utf8',
    );

    // Opt-in install --with-mcp preserves existing servers & adds agy_ctx
    const mcpRes = install({ homeDir: fakeHome, repoRoot: REPO_ROOT, withMcp: true });
    assert.equal(mcpRes.mcp.requested, true);
    assert.equal(mcpRes.mcp.changed, true);
    const afterInstall = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
    assert.ok(afterInstall.mcpServers.existing_srv);
    assert.ok(afterInstall.mcpServers.agy_ctx);
    assert.ok(afterInstall.mcpServers.agy_ctx.args[0].endsWith('agy-ctx-mcp.mjs'));

    // Uninstall removes agy_ctx and keeps existing_srv intact
    const unRes = uninstall({ homeDir: fakeHome });
    assert.equal(unRes.mcp.changed, true);
    const afterUninstall = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
    assert.ok(afterUninstall.mcpServers.existing_srv);
    assert.equal('agy_ctx' in afterUninstall.mcpServers, false);
  });
});
