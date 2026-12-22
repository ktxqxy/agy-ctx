import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  TUI_TABS,
  createTuiState,
  reduceTuiAction,
  renderTuiFrame,
  runTui,
  stripAnsi,
  visualWidth,
} from '../src/cli/tui.mjs';
import {
  auditStartupTax,
  buildUsageLedger,
  loadSessionSnapshot,
  readAccountQuota,
} from '../src/core/index.mjs';
import {
  createSyntheticAppDataDir,
  createSyntheticConversationDb,
  createSyntheticTranscript,
  createSyntheticWorkspace,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const HAS_CJK_RE = /[\u4e00-\u9fff]/;

function assertFrameInvariants(frame, { width, height, ascii, color, lang, contextLabel }) {
  assert.equal(typeof frame, 'string', `${contextLabel}: frame must be a string`);
  const lines = frame.split('\n');
  assert.ok(
    lines.length <= height,
    `${contextLabel}: expected lines.length (${lines.length}) <= height (${height})`,
  );
  assert.equal(
    lines.length,
    height,
    `${contextLabel}: expected exact frame height ${height}, got ${lines.length}`,
  );

  const plainFull = stripAnsi(frame);
  assert.ok(!plainFull.includes('NaN'), `${contextLabel}: leaked 'NaN' in frame:\n${plainFull}`);
  assert.ok(
    !plainFull.includes('undefined'),
    `${contextLabel}: leaked 'undefined' in frame:\n${plainFull}`,
  );

  if (!color) {
    assert.ok(
      !frame.includes('\x1b'),
      `${contextLabel}: unexpected ANSI escape sequence in no-color mode`,
    );
  }

  if (lang === 'zh' && !ascii) {
    assert.match(plainFull, HAS_CJK_RE, `${contextLabel}: expected Chinese characters in zh unicode mode`);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const w = visualWidth(line);
    assert.ok(
      w <= width,
      `${contextLabel}: line ${i} visualWidth (${w}) > width (${width}): ${JSON.stringify(stripAnsi(line))}`,
    );

    if (ascii) {
      const stripped = stripAnsi(line);
      assert.match(
        stripped,
        PRINTABLE_ASCII_RE,
        `${contextLabel}: line ${i} contains non-ASCII in ASCII mode: ${JSON.stringify(stripped)}`,
      );
    }
  }
}

function buildMockQuotaPayload(nowMs) {
  const in3h = new Date(nowMs + 3 * 3_600_000).toISOString();
  const in4d = new Date(nowMs + 4 * 86_400_000).toISOString();
  const in2h = new Date(nowMs + 2 * 3_600_000).toISOString();
  const past1h = new Date(nowMs - 3_600_000).toISOString();

  return {
    status: 'SUCCESS',
    command: {
      data: {
        description: 'Synthetic account quota payload',
        groups: [
          {
            name: 'Gemini Pool',
            description: 'Synthetic Gemini quota group',
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini 5h',
                window: '5h',
                remaining_fraction: 0.78,
                reset_time: in3h,
              },
              {
                id: 'gemini-weekly',
                name: 'Gemini 7d',
                window: 'weekly',
                remaining_fraction: 0.62,
                reset_time: in4d,
              },
            ],
          },
          {
            name: '3P Pool',
            description: 'Synthetic 3P quota group',
            buckets: [
              {
                id: '3p-5h',
                name: 'Claude 5h',
                window: '5h',
                remaining_fraction: 0.14,
                reset_time: in2h,
              },
              {
                id: '3p-weekly',
                name: 'Claude 7d',
                window: 'weekly',
                remaining_fraction: 0.9,
                reset_time: past1h, // Expired bucket edge case
              },
            ],
          },
        ],
      },
    },
  };
}

describe('cli/tui: 4-Tab Interactive ANSI Dashboard', () => {
  let tmpRoot;
  let appData;
  let workspace;
  let richSnapshot;
  let richLedger;
  let richStartupTax;
  let richQuota;
  const fixedNowMs = Date.UTC(2026, 2, 15, 14, 30, 0);

  before(async () => {
    tmpRoot = createTempDir('agy-ctx-tui-test-');
    const appDataBase = path.join(tmpRoot, 'appdata');
    const wsDir = path.join(tmpRoot, 'workspace');

    appData = createSyntheticAppDataDir(appDataBase, {
      baseTimeMs: fixedNowMs - 15 * 60_000,
    });
    workspace = createSyntheticWorkspace(wsDir);

    // Create an extra rich session with duplicate reads, cache break events, compaction & subagent alerts
    const richId = '00000000-0000-4000-8000-000000000909';
    const runawayChildId = '00000000-0000-4000-8000-000000000910';
    const richDbPath = path.join(appData.cliDir, 'conversations', `${richId}.db`);
    const richTrPath = path.join(
      appData.cliDir,
      'brain',
      richId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    const childDbPath = path.join(appData.cliDir, 'conversations', `${runawayChildId}.db`);
    const childTrPath = path.join(
      appData.cliDir,
      'brain',
      runawayChildId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );

    const t0 = fixedNowMs - 10 * 60_000;
    createSyntheticConversationDb(richDbPath, {
      cascadeId: richId,
      trajectoryId: richId,
      baseTimeMs: t0,
      modelEnum: 1532,
      responseModel: 'gemini-4-neon',
      modelDisplayName: 'Gemini Neon (High)',
      maxContextTokens: 512_000,
      includeCheckpoint: true,
      generations: [
        {
          idx: 0,
          stepIndices: [1],
          inputTokens: 25_000,
          cacheReadTokens: 0,
          thinkingOutputTokens: 600,
          responseOutputTokens: 400,
          ttftMs: 420,
          streamingDurationMs: 2_100,
        },
        {
          idx: 1,
          stepIndices: [3],
          inputTokens: 4_000,
          cacheReadTokens: 24_000,
          thinkingOutputTokens: 700,
          responseOutputTokens: 500,
          ttftMs: 360,
          streamingDurationMs: 2_400,
        },
        {
          idx: 2,
          stepIndices: [5],
          inputTokens: 32_000, // Cache break after >7m idle gap
          cacheReadTokens: 1_500,
          thinkingOutputTokens: 800,
          responseOutputTokens: 450,
          ttftMs: 510,
          streamingDurationMs: 2_600,
        },
        {
          idx: 3,
          stepIndices: [7],
          inputTokens: 4_500,
          cacheReadTokens: 35_000,
          thinkingOutputTokens: 550,
          responseOutputTokens: 350,
          ttftMs: 340,
          streamingDurationMs: 1_900,
        },
      ],
      steps: [
        { idx: 0, stepType: 14, createdAtMs: t0, query: 'Analyze synthetic service architecture' },
        {
          idx: 1,
          stepType: 15,
          createdAtMs: t0 + 1_000,
          completedAtMs: t0 + 3_500,
          generatorModelEnum: 1532,
          executionId: 'exec-synthetic-0',
        },
        {
          idx: 2,
          stepType: 132,
          createdAtMs: t0 + 4_000,
          completedAtMs: t0 + 4_100,
          toolCall: {
            id: 'c1',
            name: 'read_file',
            args: { Path: '/workspace/synthetic-project/src/service.mjs' },
          },
        },
        {
          idx: 3,
          stepType: 15,
          createdAtMs: t0 + 45_000,
          completedAtMs: t0 + 48_000,
          generatorModelEnum: 1532,
          executionId: 'exec-synthetic-1',
        },
        {
          idx: 4,
          stepType: 127,
          createdAtMs: t0 + 49_000,
          completedAtMs: t0 + 50_000,
          subagentTypeName: 'worker',
          subagentRole: 'Deep Auditor',
          subagentConversationId: runawayChildId,
        },
        {
          idx: 5,
          stepType: 15,
          createdAtMs: t0 + 510_000, // 7.7m idle gap -> TTL expired
          completedAtMs: t0 + 513_000,
          generatorModelEnum: 1532,
          executionId: 'exec-synthetic-2',
        },
        {
          idx: 7,
          stepType: 15,
          createdAtMs: fixedNowMs - 60_000, // 1m ago -> warm cache
          completedAtMs: fixedNowMs - 58_000,
          generatorModelEnum: 1532,
          executionId: 'exec-synthetic-3',
        },
      ],
    });

    // Transcript with duplicate file reads of the same file (no edit in between)
    const bigBody = 'export const syntheticLine = 42;\n'.repeat(180);
    createSyntheticTranscript(richTrPath, {
      records: [
        {
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          source: 'USER_EXPLICIT',
          created_at: new Date(t0).toISOString(),
          content: 'Audit synthetic service module.',
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          source: 'MODEL',
          created_at: new Date(t0 + 1_000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 25_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: JSON.stringify('/workspace/synthetic-project/src/service.mjs') },
            },
          ],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          source: 'SYSTEM',
          created_at: new Date(t0 + 4_000).toISOString(),
          content: bigBody,
        },
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          source: 'MODEL',
          created_at: new Date(t0 + 45_000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 24_000,
          output_tokens: 1_200,
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: JSON.stringify('/workspace/synthetic-project/src/service.mjs') },
            },
            {
              name: 'invoke_subagent',
              args: {
                Role: JSON.stringify('Deep Auditor'),
                TypeName: JSON.stringify('worker'),
                Model: JSON.stringify('gemini-4-carbon-high'),
              },
            },
          ],
        },
        {
          step_index: 4,
          type: 'GENERIC',
          status: 'DONE',
          source: 'SYSTEM',
          created_at: new Date(t0 + 47_000).toISOString(),
          content: bigBody,
        },
        {
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          source: 'SYSTEM',
          created_at: new Date(t0 + 50_000).toISOString(),
          content: JSON.stringify({ conversationId: runawayChildId }),
        },
      ],
    });

    // Runaway child subagent DB triggering HIGH_CONTEXT_FILL alert (>85% fill)
    createSyntheticConversationDb(childDbPath, {
      cascadeId: runawayChildId,
      trajectoryId: runawayChildId,
      source: 16,
      baseTimeMs: t0 + 50_000,
      modelEnum: 1427,
      responseModel: 'gemini-4-carbon',
      modelDisplayName: 'Gemini Carbon (High)',
      maxContextTokens: 512_000,
      parentConversationId: richId,
      rootConversationId: richId,
      nestingDepth: 1,
      subagentSpec: { typeName: 'worker', role: 'Deep Auditor' },
      generations: [
        {
          idx: 0,
          stepIndices: [1],
          inputTokens: 460_000,
          cacheReadTokens: 10_000,
          thinkingOutputTokens: 500,
          responseOutputTokens: 400,
          ttftMs: 410,
          streamingDurationMs: 1_800,
        },
        {
          idx: 1,
          stepIndices: [3],
          inputTokens: 470_000,
          cacheReadTokens: 5_000,
          thinkingOutputTokens: 400,
          responseOutputTokens: 300,
          ttftMs: 390,
          streamingDurationMs: 1_500,
        },
      ],
    });
    createSyntheticTranscript(childTrPath, {
      model: 'gemini-4-carbon-high',
      baseTimeMs: t0 + 50_000,
    });

    richSnapshot = await loadSessionSnapshot({
      conversationId: richId,
      dataDirs: [appData.cliDir, appData.desktopDir],
      workspaceDir: workspace.workspaceDir,
      includeSubagents: true,
      includeStartupTax: false,
      includeQuota: false,
      nowMs: fixedNowMs,
    });

    richLedger = await buildUsageLedger({
      dataDirs: [appData.cliDir, appData.desktopDir],
      includeDefaults: false,
      range: '7d',
      currency: 'USD',
      nowMs: fixedNowMs,
      tz: 'utc',
    });

    richStartupTax = auditStartupTax(workspace.workspaceDir, {
      includeGlobal: false,
    });

    richQuota = await readAccountQuota({
      nowMs: fixedNowMs,
      runner: async () => buildMockQuotaPayload(fixedNowMs),
    });
  });

  after(() => {
    removeTempDir(tmpRoot);
  });

  it('exports TUI_TABS and creates clean immutable initial state respecting NO_COLOR', () => {
    assert.deepEqual([...TUI_TABS], ['context', 'usage', 'cache', 'audit']);

    const stDefault = createTuiState({
      snapshot: richSnapshot,
      ledger: richLedger,
      startupTax: richStartupTax,
      quota: richQuota,
      options: { env: {} },
    });
    assert.equal(stDefault.activeTab, 0);
    assert.equal(stDefault.scrollOffset, 0);
    assert.equal(stDefault.showHelp, false);
    assert.equal(stDefault.lang, 'en');
    assert.equal(stDefault.ascii, false);
    assert.equal(stDefault.color, true);
    assert.equal(stDefault.currency, 'USD');
    assert.equal(stDefault.range, '7d');
    assert.equal(stDefault.statusNotice, '');
    assert.equal(stDefault.data.snapshot, richSnapshot);
    assert.equal(stDefault.data.ledger, richLedger);
    assert.equal(stDefault.data.startupTax, richStartupTax);
    assert.equal(stDefault.data.quota, richQuota);

    const stNoColorEnv = createTuiState({ options: { env: { NO_COLOR: '1' } } });
    assert.equal(stNoColorEnv.color, false);

    const stByName = createTuiState({ options: { tab: 'cache', lang: 'zh', ascii: true, currency: 'cny' } });
    assert.equal(stByName.activeTab, 2);
    assert.equal(stByName.lang, 'zh');
    assert.equal(stByName.ascii, true);
    assert.equal(stByName.currency, 'CNY');
  });

  it('handles every keybinding cleanly in reduceTuiAction without mutating state', () => {
    const initial = createTuiState({
      snapshot: richSnapshot,
      ledger: richLedger,
      options: { env: {} },
    });
    const frozenSnapshot = JSON.stringify({
      activeTab: initial.activeTab,
      scrollOffset: initial.scrollOffset,
      showHelp: initial.showHelp,
      lang: initial.lang,
      ascii: initial.ascii,
    });

    // Direct tab select '1'..'4' resets scroll
    let res = reduceTuiAction({ ...initial, scrollOffset: 7 }, '3');
    assert.equal(res.state.activeTab, 2);
    assert.equal(res.state.scrollOffset, 0);
    assert.equal(res.shouldQuit, false);
    assert.equal(res.shouldRefresh, false);

    res = reduceTuiAction(res.state, '1');
    assert.equal(res.state.activeTab, 0);
    res = reduceTuiAction(res.state, '2');
    assert.equal(res.state.activeTab, 1);
    res = reduceTuiAction(res.state, '4');
    assert.equal(res.state.activeTab, 3);

    // Next tab: Tab, Right arrow, 'l' (with wrap-around 3 -> 0)
    res = reduceTuiAction(res.state, '\t');
    assert.equal(res.state.activeTab, 0);
    res = reduceTuiAction(res.state, '\x1b[C');
    assert.equal(res.state.activeTab, 1);
    res = reduceTuiAction(res.state, 'l');
    assert.equal(res.state.activeTab, 2);

    // Prev tab: Shift+Tab, Left arrow, 'h' (with wrap-around 0 -> 3)
    res = reduceTuiAction(res.state, '\x1b[Z');
    assert.equal(res.state.activeTab, 1);
    res = reduceTuiAction(res.state, '\x1b[D');
    assert.equal(res.state.activeTab, 0);
    res = reduceTuiAction(res.state, 'h');
    assert.equal(res.state.activeTab, 3);

    // Scroll down / up: Down, 'j', Up, 'k' (clamped at 0)
    res = reduceTuiAction(res.state, '\x1b[B');
    assert.equal(res.state.scrollOffset, 1);
    res = reduceTuiAction(res.state, 'j');
    assert.equal(res.state.scrollOffset, 2);
    res = reduceTuiAction(res.state, '\x1b[A');
    assert.equal(res.state.scrollOffset, 1);
    res = reduceTuiAction(res.state, 'k');
    assert.equal(res.state.scrollOffset, 0);
    res = reduceTuiAction(res.state, 'k');
    assert.equal(res.state.scrollOffset, 0);

    // Refresh 'r'
    res = reduceTuiAction(res.state, 'r');
    assert.equal(res.shouldRefresh, true);
    assert.equal(res.shouldQuit, false);
    assert.ok(res.state.statusNotice.length > 0);

    // Language toggle 'L' (distinct from 'l')
    res = reduceTuiAction(res.state, 'L');
    assert.equal(res.state.lang, 'zh');
    res = reduceTuiAction(res.state, 'L');
    assert.equal(res.state.lang, 'en');

    // ASCII toggle 'a'
    res = reduceTuiAction(res.state, 'a');
    assert.equal(res.state.ascii, true);
    res = reduceTuiAction(res.state, 'a');
    assert.equal(res.state.ascii, false);

    // Help toggle '?' + Esc closes help instead of quitting
    res = reduceTuiAction(res.state, '?');
    assert.equal(res.state.showHelp, true);
    res = reduceTuiAction(res.state, '\x1b');
    assert.equal(res.state.showHelp, false);
    assert.equal(res.shouldQuit, false);

    // Esc quits when help is closed
    res = reduceTuiAction(res.state, '\x1b');
    assert.equal(res.shouldQuit, true);

    // 'q' and Ctrl+C quit (including Buffer input)
    assert.equal(reduceTuiAction(initial, 'q').shouldQuit, true);
    assert.equal(reduceTuiAction(initial, Buffer.from('\x03')).shouldQuit, true);

    // Unknown key is no-op
    const noop = reduceTuiAction(initial, 'z');
    assert.equal(noop.state, initial);
    assert.equal(noop.shouldQuit, false);
    assert.equal(noop.shouldRefresh, false);

    // Verify original state was never mutated
    assert.equal(
      JSON.stringify({
        activeTab: initial.activeTab,
        scrollOffset: initial.scrollOffset,
        showHelp: initial.showHelp,
        lang: initial.lang,
        ascii: initial.ascii,
      }),
      frozenSnapshot,
    );
  });

  it('satisfies strict geometry, ASCII, no-color, and bilingual invariants across ALL 4 tabs + Help × 3 sizes × modes × langs', () => {
    const profiles = [
      { width: 40, height: 12 },
      { width: 80, height: 24 },
      { width: 120, height: 40 },
    ];
    const modes = [
      { name: 'unicode+color', ascii: false, color: true },
      { name: 'ascii+nocolor', ascii: true, color: false },
      { name: 'ascii+color', ascii: true, color: true },
    ];
    const langs = ['en', 'zh'];
    const views = [
      { name: 'tab0-context', activeTab: 0, showHelp: false },
      { name: 'tab1-usage', activeTab: 1, showHelp: false },
      { name: 'tab2-cache', activeTab: 2, showHelp: false },
      { name: 'tab3-audit', activeTab: 3, showHelp: false },
      { name: 'help-overlay', activeTab: 0, showHelp: true },
    ];

    let checksExecuted = 0;

    for (const view of views) {
      for (const { width, height } of profiles) {
        for (const mode of modes) {
          for (const lang of langs) {
            const baseState = createTuiState({
              snapshot: richSnapshot,
              ledger: richLedger,
              startupTax: richStartupTax,
              quota: richQuota,
              options: {
                tab: view.activeTab,
                lang,
                ascii: mode.ascii,
                color: mode.color,
                currency: lang === 'zh' ? 'CNY' : 'USD',
                nowMs: fixedNowMs,
              },
            });
            const state = { ...baseState, showHelp: view.showHelp };
            const label = `${view.name} ${width}x${height} ${mode.name} ${lang}`;
            const frame = renderTuiFrame(state, { width, height });
            assertFrameInvariants(frame, {
              width,
              height,
              ascii: mode.ascii,
              color: mode.color,
              lang,
              contextLabel: label,
            });
            checksExecuted++;

            // Also test scrolled frames at middle and past-end scroll offsets
            for (const offset of [4, 999]) {
              const scrolled = renderTuiFrame({ ...state, scrollOffset: offset }, { width, height });
              assertFrameInvariants(scrolled, {
                width,
                height,
                ascii: mode.ascii,
                color: mode.color,
                lang,
                contextLabel: `${label} scroll=${offset}`,
              });
              checksExecuted++;
            }
          }
        }
      }
    }

    assert.equal(checksExecuted, views.length * profiles.length * modes.length * langs.length * 3);
  });

  it('renders rich domain widgets accurately on all 4 tabs and Help overlay', () => {
    const makeState = (tab, showHelp = false) => ({
      ...createTuiState({
        snapshot: richSnapshot,
        ledger: richLedger,
        startupTax: richStartupTax,
        quota: richQuota,
        options: { tab, lang: 'en', ascii: false, color: false, nowMs: fixedNowMs },
      }),
      showHelp,
    });

    // Tab 1: Context
    const tab0 = renderTuiFrame(makeState(0), { width: 120, height: 48 });
    assert.match(tab0, /CONTEXT WINDOW/);
    assert.match(tab0, /10-DIMENSION BREAKDOWN/);
    assert.match(tab0, /System Prompt/);
    assert.match(tab0, /COMPACTION ECONOMICS/);
    assert.match(tab0, /TOP CONTEXT HOGS/);
    assert.match(tab0, /DUPLICATE FILE READS/);
    assert.match(tab0, /service\.mjs/);

    // Tab 2: Usage
    const tab1 = renderTuiFrame(makeState(1), { width: 120, height: 48 });
    assert.match(tab1, /5-PERIOD USAGE SUMMARY/);
    assert.match(tab1, /Today/);
    assert.match(tab1, /Week/);
    assert.match(tab1, /Month/);
    assert.match(tab1, /Year/);
    assert.match(tab1, /All/);
    assert.match(tab1, /TOKENS & COST/);
    assert.match(tab1, /SPEED & HEALTH/);
    assert.match(tab1, /TTFT/);
    assert.match(tab1, /TOP MODELS/);
    assert.match(tab1, /TOP WORKSPACES/);
    assert.match(tab1, /ACTIVITY HEATMAP/);

    // Tab 3: Cache
    const tab2 = renderTuiFrame(makeState(2), { width: 120, height: 48 });
    assert.match(tab2, /CACHE EFFICIENCY & WARMTH/);
    assert.match(tab2, /Warmth:/);
    assert.match(tab2, /ADAPTIVE PER-MODEL TTL/);
    assert.match(tab2, /7-CAUSE MISS ATTRIBUTION/);
    assert.match(tab2, /8-BUCKET SURVIVAL CURVE/);
    assert.match(tab2, /0-1m/);
    assert.match(tab2, />15m/);
    assert.match(tab2, /RECENT CACHE BREAKS/);

    // Tab 4: Audit & Agents
    const tab3 = renderTuiFrame(makeState(3), { width: 120, height: 48 });
    assert.match(tab3, /STARTUP TAX AUDIT/);
    assert.match(tab3, /Turn-0 Always-On/);
    assert.match(tab3, /SUBAGENT ROLLUP & ALERTS/);
    assert.match(tab3, /Deep Auditor/);
    assert.match(tab3, /HIGH_CONTEXT_FILL/);
    assert.match(tab3, /ACCOUNT QUOTA POOL/);
    assert.match(tab3, /Gemini 5h/);
    assert.match(tab3, /Gemini 7d/);
    assert.match(tab3, /EXPIRED/);

    // Help overlay
    const help = renderTuiFrame(makeState(0, true), { width: 80, height: 24 });
    assert.match(help, /Keyboard Shortcuts/);
    assert.match(help, /Toggle language/);
    assert.match(help, /Toggle ASCII/);
  });

  it('degrades gracefully with empty/null state and non-ASCII data paths in ASCII mode', () => {
    const emptyState = createTuiState({ options: { color: false, ascii: false } });
    for (let tab = 0; tab < TUI_TABS.length; tab++) {
      for (const { width, height } of [
        { width: 40, height: 12 },
        { width: 80, height: 24 },
        { width: 20, height: 6 },
      ]) {
        const frame = renderTuiFrame({ ...emptyState, activeTab: tab }, { width, height });
        assertFrameInvariants(frame, {
          width,
          height,
          ascii: false,
          color: false,
          lang: 'en',
          contextLabel: `empty tab=${tab} ${width}x${height}`,
        });
      }
    }

    // Inject synthetic CJK filename into topHogs and verify ASCII mode stays strictly printable ASCII
    const withCjkData = createTuiState({
      snapshot: {
        ...richSnapshot,
        context: {
          ...richSnapshot.context,
          topHogs: [
            {
              rank: 1,
              category: 'file_read',
              toolName: 'read_file',
              target: '/synthetic/中文目录/配置文件.md',
              estimatedTokens: 12_345,
              shareOfUsedPct: 31.4,
            },
          ],
        },
      },
      ledger: richLedger,
      startupTax: richStartupTax,
      quota: richQuota,
      options: { ascii: true, color: false, currency: 'CNY', lang: 'zh' },
    });
    const asciiFrame = renderTuiFrame(withCjkData, { width: 80, height: 24 });
    assertFrameInvariants(asciiFrame, {
      width: 80,
      height: 24,
      ascii: true,
      color: false,
      lang: 'zh',
      contextLabel: 'cjk-data-in-ascii-mode',
    });
  });

  it('runs end-to-end with runTui({ once: true }) using synthetic fixtures with zero host leakage', async () => {
    const chunks = [];
    const mockStdout = {
      isTTY: false,
      columns: 80,
      rows: 24,
      write(data) {
        chunks.push(String(data));
        return true;
      },
    };
    const mockStdin = { isTTY: false };

    const exitCode = await runTui(
      {
        once: true,
        width: 80,
        height: 24,
        dataDirs: [appData.cliDir, appData.desktopDir],
        workspaceDir: workspace.workspaceDir,
        includeQuota: true,
        quotaOptions: {
          runner: async () => buildMockQuotaPayload(fixedNowMs),
        },
        nowMs: fixedNowMs,
        color: false,
        ascii: true,
        tab: 'audit',
      },
      { stdin: mockStdin, stdout: mockStdout, isTTY: false },
    );

    assert.equal(exitCode, 0);
    const output = chunks.join('');
    assert.ok(!output.includes('\x1b[?1049h'), 'once mode must not enter alternate screen');
    assert.ok(output.endsWith('\n'), 'once mode should end with trailing newline');

    const frameWithoutTrailingNewline = output.slice(0, -1);
    assertFrameInvariants(frameWithoutTrailingNewline, {
      width: 80,
      height: 24,
      ascii: true,
      color: false,
      lang: 'en',
      contextLabel: 'runTui-once-e2e',
    });
    assert.match(frameWithoutTrailingNewline, /STARTUP TAX AUDIT/);
    assert.match(frameWithoutTrailingNewline, /Gemini 5h/);
  });

  it('enters and ALWAYS restores alternate screen & raw mode in interactive TTY mode', async () => {
    const stdin = new EventEmitter();
    let rawModeHistory = [];
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (flag) => {
      stdin.isRaw = Boolean(flag);
      rawModeHistory.push(Boolean(flag));
    };
    let paused = false;
    stdin.resume = () => {
      paused = false;
    };
    stdin.pause = () => {
      paused = true;
    };

    const stdout = new EventEmitter();
    stdout.isTTY = true;
    stdout.columns = 80;
    stdout.rows = 24;
    const writes = [];
    stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };

    let loaderCalls = 0;
    const runPromise = runTui(
      {
        refreshIntervalMs: 0,
        loader: async () => {
          loaderCalls++;
          return {
            snapshot: richSnapshot,
            ledger: richLedger,
            startupTax: richStartupTax,
            quota: richQuota,
            loadedAtMs: fixedNowMs + loaderCalls * 1_000,
          };
        },
      },
      { stdin, stdout, isTTY: true },
    );

    // Wait a tick for initial render & listener registration
    await new Promise((r) => setImmediate(r));

    // Exercise interactive keys: tab switch, scroll, help, Esc, lang, ascii, refresh, resize, quit
    stdin.emit('data', Buffer.from('2'));
    stdin.emit('data', Buffer.from('j'));
    stdin.emit('data', Buffer.from('?'));
    stdin.emit('data', Buffer.from('\x1b'));
    stdin.emit('data', Buffer.from('L'));
    stdin.emit('data', Buffer.from('a'));
    stdin.emit('data', Buffer.from('r'));
    await new Promise((r) => setImmediate(r));
    stdout.columns = 60;
    stdout.rows = 18;
    stdout.emit('resize');
    stdin.emit('data', Buffer.from('q'));

    const code = await runPromise;
    assert.equal(code, 0);
    assert.equal(loaderCalls, 2, 'initial load + manual refresh via r');
    assert.deepEqual(rawModeHistory, [true, false], 'raw mode must be enabled then restored');
    assert.equal(paused, true, 'stdin must be paused on exit');

    const fullOut = writes.join('');
    assert.ok(fullOut.includes('\x1b[?1049h\x1b[?25l'), 'must enter alternate screen & hide cursor');
    assert.ok(fullOut.endsWith('\x1b[?25h\x1b[?1049l'), 'must show cursor & exit alternate screen');
  });
});
