/**
 * Comprehensive unit tests for Wave 1A core analytics modules:
 * - `src/core/context-analyzer.mjs`
 * - `src/core/compaction-econ.mjs`
 * - `src/core/subagent-rollup.mjs`
 *
 * Uses 100% synthetic zero-PII fixtures via `tests/fixtures/factory.mjs`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  analyzeCompactionEconomics,
  DEFAULT_COMPACTION_ECON_OPTIONS,
} from '../src/core/compaction-econ.mjs';
import {
  analyzeContext,
  auditStartupTax,
  CONTEXT_DIMENSIONS,
  estimateTokensFromBytes,
  estimateTokensFromText,
  largestRemainderAllocate,
} from '../src/core/context-analyzer.mjs';
import { readConversationDb } from '../src/core/sqlite-reader.mjs';
import {
  analyzeSubagents,
  DEFAULT_SUBAGENT_THRESHOLDS,
} from '../src/core/subagent-rollup.mjs';
import { readTranscript } from '../src/core/transcript-reader.mjs';
import {
  createSyntheticAppDataDir,
  createSyntheticConversationDb,
  createSyntheticTranscript,
  createSyntheticWorkspace,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

function withTempDir(fn) {
  const dir = createTempDir('agy-ctx-w1a-');
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => removeTempDir(dir));
}

function quoteArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = JSON.stringify(v);
  }
  return out;
}

// ===========================================================================
// 1. Largest Remainder Allocation & Token Estimators
// ===========================================================================

describe('largestRemainderAllocate & token estimators', () => {
  it('conserves exact integer totals across fractional and skewed weights', () => {
    const equal3 = largestRemainderAllocate([1, 1, 1], 100);
    assert.deepEqual(equal3, [34, 33, 33]);
    assert.equal(
      equal3.reduce((a, b) => a + b, 0),
      100,
    );

    const fractional = largestRemainderAllocate([0.123, 0.456, 0.789, 1.333, 0.001], 512_000);
    assert.equal(
      fractional.reduce((a, b) => a + b, 0),
      512_000,
    );
    assert.ok(fractional.every((n) => Number.isInteger(n) && n >= 0));

    // Zero-weight entries stay strictly 0 when positive weights exist
    const withZeros = largestRemainderAllocate([0, 3, 0, 7, 0], 11);
    assert.equal(withZeros[0], 0);
    assert.equal(withZeros[2], 0);
    assert.equal(withZeros[4], 0);
    assert.equal(withZeros[1] + withZeros[3], 11);
  });

  it('handles zero total, all-zero weights, negatives/NaN, empty arrays, and object maps safely', () => {
    assert.deepEqual(largestRemainderAllocate([], 100), []);
    assert.deepEqual(largestRemainderAllocate([10, 20, 30], 0), [0, 0, 0]);
    assert.deepEqual(largestRemainderAllocate([10, 20], -50), [0, 0]);

    // All-zero weights with positive total -> uniform deterministic apportionment conserving total
    const allZero = largestRemainderAllocate([0, 0, 0], 10);
    assert.deepEqual(allZero, [4, 3, 3]);
    assert.equal(
      allZero.reduce((a, b) => a + b, 0),
      10,
    );

    // Negative / NaN / Infinity weights are treated as 0
    const messy = largestRemainderAllocate([-5, Number.NaN, 2, Number.POSITIVE_INFINITY, 3], 10);
    assert.deepEqual(messy, [0, 0, 4, 0, 6]);

    // Plain object map support
    const mapAlloc = largestRemainderAllocate({ a: 1, b: 1, c: 1 }, 10);
    assert.equal(mapAlloc.a + mapAlloc.b + mapAlloc.c, 10);
    assert.deepEqual(mapAlloc, { a: 4, b: 3, c: 3 });
  });

  it('estimates tokens via ceil(bytes / 4) with UTF-8 awareness', () => {
    assert.equal(estimateTokensFromBytes(0), 0);
    assert.equal(estimateTokensFromBytes(-12), 0);
    assert.equal(estimateTokensFromBytes(1), 1);
    assert.equal(estimateTokensFromBytes(4), 1);
    assert.equal(estimateTokensFromBytes(5), 2);
    assert.equal(estimateTokensFromBytes(400), 100);

    assert.equal(estimateTokensFromText(''), 0);
    assert.equal(estimateTokensFromText(null), 0);
    assert.equal(estimateTokensFromText('abcd'), 1);
    assert.equal(estimateTokensFromText('abcde'), 2);
    // 4-byte emoji -> 4 UTF-8 bytes -> 1 token (even though JS string.length is 2)
    assert.equal(estimateTokensFromText('🚀'), 1);
    assert.equal(estimateTokensFromText('你好世界'), 3); // 12 UTF-8 bytes -> 3 tokens
  });
});

// ===========================================================================
// 2. Context Analyzer (`src/core/context-analyzer.mjs`)
// ===========================================================================

describe('analyzeContext & auditStartupTax', () => {
  it('merges SQLite + transcript with exact 10-dimension conservation and budget invariants', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'conv.db');
      const trPath = path.join(dir, 'transcript.jsonl');

      createSyntheticConversationDb(dbPath, {
        modelEnum: 1532,
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini Neon (High)',
        maxContextTokens: 512_000,
      });
      createSyntheticTranscript(trPath, {
        model: 'gemini-4-neon-high',
        includeSkillLoad: true,
      });

      const dbData = readConversationDb(dbPath);
      const transcriptData = await readTranscript(trPath);

      const res = analyzeContext({ dbData, transcriptData, env: {} });

      assert.equal(res.dataSource, 'provider-usage');
      assert.equal(res.budgetSource, 'host-reported');
      assert.equal(res.postCompactPending, false);
      assert.equal(res.usedTokens, 25_000); // gen 1: 3500 input + 21500 cacheRead
      assert.equal(res.effectiveBudgetTokens, 512_000);
      assert.equal(res.physicalWindowTokens, 1_048_576);
      assert.equal(res.usedTokens + res.freeSpaceTokens, res.effectiveBudgetTokens);
      assert.equal(res.overflowTokens, 0);

      // Exact 10 dimensions in exact order summing to usedTokens
      assert.equal(res.dimensions.length, 10);
      assert.deepEqual(
        res.dimensions.map((d) => d.key),
        [...CONTEXT_DIMENSIONS],
      );
      const dimSum = res.dimensions.reduce((s, d) => s + d.tokens, 0);
      assert.equal(dimSum, res.usedTokens);

      const mapSum = Object.values(res.dimensionMap).reduce((s, v) => s + v, 0);
      assert.equal(mapSum, res.usedTokens);
      assert.ok(res.hostBreakdownGroups.length >= 5);
      assert.ok(res.dimensionMap.systemPrompt > 0);
      assert.ok(res.dimensionMap.mcpTools > 0);
      assert.ok(res.dimensionMap.files > 0);
      assert.equal(res.turnTrajectory.length, 2);
    });
  });

  it('handles budget overflow cleanly without negative free space', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'overflow.db');
      createSyntheticConversationDb(dbPath, {
        maxContextTokens: 100_000,
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            inputTokens: 20_000,
            cacheReadTokens: 105_000,
            thinkingOutputTokens: 200,
            responseOutputTokens: 200,
            maxContextTokens: 100_000,
          },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const res = analyzeContext({ dbData, transcriptData: null, env: {} });

      assert.equal(res.usedTokens, 125_000);
      assert.equal(res.freeSpaceTokens, 0);
      assert.equal(res.overflowTokens, 25_000);
      assert.equal(res.usedTokens - res.overflowTokens + res.freeSpaceTokens, res.effectiveBudgetTokens);
      assert.equal(
        res.dimensions.reduce((s, d) => s + d.tokens, 0),
        res.usedTokens,
      );
    });
  });

  it('detects Post-Compact Pending when checkpoint step follows last measured generation', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'post-compact.db');
      // Default factory with includeCheckpoint: true creates gens on steps [1], [3] and checkpoint at step 4
      createSyntheticConversationDb(dbPath, {
        includeCheckpoint: true,
        maxContextTokens: 512_000,
      });

      const dbData = readConversationDb(dbPath);
      const res = analyzeContext({ dbData, transcriptData: null, env: {} });

      assert.equal(res.postCompactPending, true);
      assert.equal(res.dataSource, 'post-compact-estimate');
      // Host static baseline (4200 + 6500 + 1500 + 800 + 600 = 13600) + summary response tokens (2500) = 16100
      assert.equal(res.usedTokens, 16_100);
      assert.equal(res.usedTokens + res.freeSpaceTokens, res.effectiveBudgetTokens);
      assert.equal(
        res.dimensions.reduce((s, d) => s + d.tokens, 0),
        res.usedTokens,
      );
      assert.equal(res.turnTrajectory[res.turnTrajectory.length - 1].isCompactionAfter, true);
      assert.equal(res.dimensionMap.assistant, 2_500);
    });
  });

  it('attributes post-checkpoint user messages alongside compaction summary and honors env budget override', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'post-compact-with-user.db');
      const trPath = path.join(dir, 'post-compact-with-user.jsonl');

      createSyntheticConversationDb(dbPath, {
        includeCheckpoint: true,
        maxContextTokens: 512_000,
      });

      // Transcript has last measured turn at step 3, checkpoint at step 4, and new user message at step 5
      createSyntheticTranscript(trPath, {
        records: [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-01-15T10:00:00.000Z', content: 'Initial' },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-01-15T10:00:02.000Z',
            model: 'gemini-4-neon-high',
            input_tokens: 3_500,
            cache_read_tokens: 21_500,
            output_tokens: 400,
            content: 'Done.',
            tool_calls: [],
          },
          {
            step_index: 4,
            type: 'CHECKPOINT',
            status: 'DONE',
            created_at: '2026-01-15T10:00:05.000Z',
            input_tokens: 12_000,
            cache_read_tokens: 480_000,
            output_tokens: 2_500,
            content: 'Summary of session.',
          },
          {
            step_index: 5,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-01-15T10:00:08.000Z',
            content: 'u'.repeat(400), // 100 tokens
          },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const transcriptData = await readTranscript(trPath);

      const res = analyzeContext({
        dbData,
        transcriptData,
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K' },
      });

      assert.equal(res.postCompactPending, true);
      assert.equal(res.dataSource, 'post-compact-estimate');
      assert.equal(res.budgetSource, 'env-override');
      assert.equal(res.effectiveBudgetTokens, 800_000);
      // 13600 static baseline + 2500 summary + 100 post-checkpoint user message = 16200
      assert.equal(res.usedTokens, 16_200);
      assert.equal(res.dimensionMap.assistant, 2_500);
      assert.equal(res.dimensionMap.userMessages, 100);
      assert.equal(
        res.dimensions.reduce((s, d) => s + d.tokens, 0),
        res.usedTokens,
      );
      assert.equal(res.usedTokens + res.freeSpaceTokens, res.effectiveBudgetTokens);
    });
  });

  it('supports client-estimate, transcript-only fallback, and empty inputs', async () => {
    await withTempDir(async (dir) => {
      // 1. Client-estimate only DB (usage === null)
      const clientDbPath = path.join(dir, 'client-only.db');
      createSyntheticConversationDb(clientDbPath, {
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            usage: null,
            contextWindow: {
              estimatedTokensUsed: 42_000,
              maxContextTokens: 512_000,
            },
          },
        ],
      });
      const clientRes = analyzeContext({
        dbData: readConversationDb(clientDbPath),
        transcriptData: null,
        env: {},
      });
      assert.equal(clientRes.dataSource, 'client-estimate');
      assert.equal(clientRes.usedTokens, 42_000);
      assert.equal(
        clientRes.dimensions.reduce((s, d) => s + d.tokens, 0),
        42_000,
      );

      // 2. Transcript-only fallback (dbData === null)
      const trPath = path.join(dir, 'tr-only.jsonl');
      createSyntheticTranscript(trPath, { model: 'claude-opus-5-5-high' });
      const trData = await readTranscript(trPath);
      const trRes = analyzeContext({ dbData: null, transcriptData: trData, env: {} });

      assert.equal(trRes.dataSource, 'transcript');
      assert.equal(trRes.budgetSource, 'catalog-default');
      assert.equal(trRes.effectiveBudgetTokens, 1_000_000);
      assert.equal(trRes.usedTokens, 30_000); // final turn: 1800 + 28200
      assert.equal(trRes.usedTokens + trRes.freeSpaceTokens, trRes.effectiveBudgetTokens);
      assert.equal(
        trRes.dimensions.reduce((s, d) => s + d.tokens, 0),
        trRes.usedTokens,
      );
      assert.equal(trRes.turnTrajectory.length, 3);

      // 3. Empty inputs
      const emptyRes = analyzeContext({ dbData: null, transcriptData: null, env: {} });
      assert.equal(emptyRes.dataSource, 'empty');
      assert.equal(emptyRes.usedTokens, 0);
      assert.equal(emptyRes.freeSpaceTokens, emptyRes.effectiveBudgetTokens);
      assert.equal(
        emptyRes.dimensions.reduce((s, d) => s + d.tokens, 0),
        0,
      );
    });
  });

  it('ranks Top Context Hogs descending and detects Duplicate File Reads with edit reset', async () => {
    await withTempDir(async (dir) => {
      const trPath = path.join(dir, 'hogs-dups.jsonl');
      const base = Date.UTC(2026, 2, 1, 10, 0, 0);
      const iso = (i) => new Date(base + i * 1_000).toISOString();

      const bigFileContent = 'x'.repeat(16_000); // 4000 tokens
      const hugeShellContent = 'L'.repeat(24_000); // 6000 tokens
      const webContent = 'W'.repeat(8_000); // 2000 tokens
      const mcpContent = 'M'.repeat(6_000); // 1500 tokens
      const dupReadContent = 'D'.repeat(4_000); // 1000 tokens

      const records = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'Audit files' },
        // Turn 0: read A (big), read B, read C lines 1..50, run shell, web fetch, mcp call
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(1),
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 36_000,
          output_tokens: 300,
          content: 'Inspecting.',
          tool_calls: [
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/alpha.mjs' }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/beta.mjs' }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/chunked.mjs', StartLine: 1, EndLine: 50 }) },
            { name: 'run_command', args: quoteArgs({ CommandLine: 'npm run build --verbose' }) },
            { name: 'read_url_content', args: quoteArgs({ Url: 'https://example.invalid/docs' }) },
            { name: 'mcp__synthetic__fetch', args: quoteArgs({ ServerName: 'synthetic', Query: 'stats' }) },
          ],
        },
        { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(2), content: bigFileContent },
        { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: iso(3), content: dupReadContent },
        { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: iso(4), content: 'c'.repeat(2_000) },
        { step_index: 5, type: 'GENERIC', status: 'DONE', created_at: iso(5), content: hugeShellContent },
        { step_index: 6, type: 'GENERIC', status: 'DONE', created_at: iso(6), content: webContent },
        { step_index: 7, type: 'GENERIC', status: 'DONE', created_at: iso(7), content: mcpContent },

        // Turn 1: redundant read of alpha.mjs, edit beta.mjs, read chunked.mjs lines 51..100 (disjoint!)
        {
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(8),
          model: 'gemini-4-neon-high',
          input_tokens: 15_000,
          cache_read_tokens: 40_000,
          output_tokens: 200,
          content: 'Editing beta and rereading alpha.',
          tool_calls: [
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/alpha.mjs' }) },
            { name: 'edit_file', args: quoteArgs({ Path: '/repo/src/beta.mjs', Target: 'a', Replacement: 'b'.repeat(2_000) }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/chunked.mjs', StartLine: 51, EndLine: 100 }) },
          ],
        },
        { step_index: 9, type: 'GENERIC', status: 'DONE', created_at: iso(9), content: bigFileContent },
        { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: iso(10), content: 'Edited beta.mjs' },
        { step_index: 11, type: 'GENERIC', status: 'DONE', created_at: iso(11), content: 'c'.repeat(2_000) },

        // Turn 2: read beta.mjs AFTER edit (NOT redundant!), then read alpha.mjs AGAIN (2nd redundant read!)
        {
          step_index: 12,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(12),
          model: 'gemini-4-neon-high',
          input_tokens: 8_000,
          cache_read_tokens: 52_000,
          output_tokens: 200,
          content: 'Verifying beta and rereading alpha again.',
          tool_calls: [
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/beta.mjs' }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/src/alpha.mjs' }) },
          ],
        },
        { step_index: 13, type: 'GENERIC', status: 'DONE', created_at: iso(13), content: dupReadContent },
        { step_index: 14, type: 'GENERIC', status: 'DONE', created_at: iso(14), content: bigFileContent },
      ];

      createSyntheticTranscript(trPath, { records });
      const transcriptData = await readTranscript(trPath);
      const res = analyzeContext({ dbData: null, transcriptData, env: {} });

      // Top Hogs check
      assert.ok(res.topHogs.length > 0 && res.topHogs.length <= 10);
      assert.equal(res.topHogs[0].rank, 1);
      assert.equal(res.topHogs[0].category, 'shell');
      assert.equal(res.topHogs[0].estimatedTokens, 6_000);
      assert.equal(res.topHogs[1].category, 'file_read');
      assert.equal(res.topHogs[1].estimatedTokens, 4_000);
      for (let i = 1; i < res.topHogs.length; i++) {
        assert.ok(res.topHogs[i - 1].estimatedTokens >= res.topHogs[i].estimatedTokens);
        assert.equal(res.topHogs[i].rank, i + 1);
      }

      // Duplicate Reads check:
      // - alpha.mjs: read 3 times with no edit -> 2 redundant reads, 8000 wasted tokens
      // - beta.mjs: read -> edit -> read -> 0 redundant reads!
      // - chunked.mjs: lines 1..50 then 51..100 -> 0 redundant reads!
      assert.equal(res.duplicateReads.duplicateReadCount, 2);
      assert.equal(res.duplicateReads.wastedTokens, 8_000);
      assert.equal(res.duplicateReads.files.length, 1);
      assert.equal(res.duplicateReads.files[0].path, '/repo/src/alpha.mjs');
      assert.equal(res.duplicateReads.files[0].readCount, 3);
      assert.equal(res.duplicateReads.files[0].redundantReads, 2);
      assert.deepEqual(res.duplicateReads.files[0].turnIndices, [0, 1, 2]);
    });
  });

  it('audits Startup Tax separating always-on baseline vs on-demand bodies with zero home-path leakage', async () => {
    await withTempDir(async (dir) => {
      const fakeHome = path.join(dir, 'synthetic-user-home-secret');
      const wsDir = path.join(dir, 'synthetic-ws');

      // Global customizations inside synthetic home
      fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, '.gemini', 'GEMINI.md'),
        '# Global Instructions\nAlways verify changes.\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(fakeHome, '.gemini', 'antigravity-cli', 'mcp_config.json'),
        JSON.stringify({
          mcpServers: {
            global_search: { command: 'node', args: ['search.mjs'], disabled: false },
          },
        }),
        'utf8',
      );

      // Workspace customizations with both always_on and model_decision rules + skills + mcp_config
      createSyntheticWorkspace(wsDir, {
        rules: [
          {
            name: 'always-rule.md',
            content: '---\ntrigger: always_on\n---\n# Always Rule\nEnforce strict ESM.\n',
          },
          {
            name: 'conditional-rule.md',
            content:
              '---\ntrigger: model_decision\n---\n# On-Demand Rule\n' + 'guidance '.repeat(80),
          },
        ],
        skills: [
          {
            name: 'deep-audit',
            content:
              '---\nname: deep-audit\ndescription: Short Turn-0 skill description\n---\n# Full Skill Body\n' +
              'detailed checklist step '.repeat(120),
          },
        ],
      });

      const audit = auditStartupTax(wsDir, {
        homeDir: fakeHome,
        includeEnv: false,
      });

      assert.ok(audit.totalFilesScanned >= 7);
      assert.ok(audit.totalBaselineTokens > 0);
      assert.ok(audit.totalOnDemandTokens > 0);
      assert.ok(audit.categories.skillsFullBody > audit.categories.skillsIndex);
      assert.ok(audit.categories.rules > 0);
      assert.ok(audit.categories.workspaceInstructions > 0);
      // 2 enabled MCP servers (1 workspace synthetic_docs + 1 global_search); disabled synthetic_metrics = 0
      assert.equal(audit.categories.mcpSchemas, 2 * 6 * 200);

      // Exact item-level accounting
      const itemBaseline = audit.items
        .filter((i) => i.alwaysOn)
        .reduce((s, i) => s + i.estimatedTokens, 0);
      const itemOnDemand = audit.items
        .filter((i) => !i.alwaysOn)
        .reduce((s, i) => s + i.estimatedTokens, 0);
      assert.equal(itemBaseline, audit.totalBaselineTokens);
      assert.equal(itemOnDemand, audit.totalOnDemandTokens);

      const conditionalRule = audit.items.find((i) => i.relativePath.includes('conditional-rule.md'));
      assert.ok(conditionalRule);
      assert.equal(conditionalRule.alwaysOn, false);

      const disabledMcp = audit.items.find((i) => i.name === 'synthetic_metrics');
      assert.ok(disabledMcp);
      assert.equal(disabledMcp.alwaysOn, false);
      assert.equal(disabledMcp.estimatedTokens, 0);

      // Strict privacy invariant: fakeHome absolute path NEVER leaks in relativePath or warnings
      for (const item of audit.items) {
        assert.ok(
          !item.relativePath.includes(fakeHome),
          `Leaked homeDir in relativePath: ${item.relativePath}`,
        );
        if (item.scope === 'global') {
          assert.ok(item.relativePath.startsWith('~/'), `Expected ~/ prefix, got ${item.relativePath}`);
        }
      }
      for (const w of audit.warnings) {
        assert.ok(!w.includes(fakeHome), `Leaked homeDir in warning: ${w}`);
      }

      // Also verify integration through analyzeContext({ workspaceDir })
      const ctx = analyzeContext({
        dbData: null,
        transcriptData: null,
        workspaceDir: wsDir,
        env: {},
        options: { homeDir: fakeHome, includeEnv: false },
      });
      assert.ok(ctx.startupTax);
      assert.equal(ctx.startupTax.totalBaselineTokens, audit.totalBaselineTokens);
    });
  });

  it('splits Orchestrator Planner vs Executor generations and compactions accurately', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'orchestrator.db');
      createSyntheticConversationDb(dbPath, {
        modelEnum: 1537, // gemini-pro-orchestrator-neon
        responseModel: 'gemini-pro-orchestrator-neon',
        modelDisplayName: 'Orchestrator (Neon)',
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            modelEnum: 1537,
            responseModel: 'gemini-pro-orchestrator-neon',
            plannerConfig: { planModelEnum: 1537, executionModelEnum: 1427 },
            inputTokens: 5_000,
            cacheReadTokens: 25_000,
          },
          {
            idx: 1,
            stepIndices: [3],
            modelEnum: 1427, // gemini-4-carbon-high (executor)
            responseModel: 'gemini-4-carbon',
            modelDisplayName: 'Gemini Carbon (High)',
            plannerConfig: { planModelEnum: 1537, executionModelEnum: 1427 },
            inputTokens: 4_000,
            cacheReadTokens: 46_000,
          },
          {
            idx: 2,
            stepIndices: [5],
            modelEnum: 1427,
            responseModel: 'gemini-4-carbon',
            modelDisplayName: 'Gemini Carbon (High)',
            plannerConfig: { planModelEnum: 1537, executionModelEnum: 1427 },
            inputTokens: 6_000,
            cacheReadTokens: 64_000,
          },
          {
            idx: 3,
            stepIndices: [7],
            modelEnum: 1537,
            responseModel: 'gemini-pro-orchestrator-neon',
            plannerConfig: { planModelEnum: 1537, executionModelEnum: 1427 },
            inputTokens: 3_000,
            cacheReadTokens: 37_000,
          },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, query: 'Orchestrate task' },
          { idx: 1, stepType: 15, status: 3, generatorModelEnum: 1537, response: 'Plan step' },
          { idx: 3, stepType: 15, status: 3, generatorModelEnum: 1427, response: 'Exec step 1' },
          { idx: 5, stepType: 15, status: 3, generatorModelEnum: 1427, response: 'Exec step 2' },
          {
            idx: 6,
            stepType: 23,
            status: 3,
            compactionSeq: 1,
            summary: 'Executor compaction summary',
            modelUsage: { modelEnum: 1427, inputTokens: 2_000, cacheReadTokens: 68_000, outputTokens: 1_500 },
          },
          { idx: 7, stepType: 15, status: 3, generatorModelEnum: 1537, response: 'Final synthesis' },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const res = analyzeContext({ dbData, transcriptData: null, env: {} });

      assert.equal(res.orchestrator.isOrchestrator, true);
      assert.equal(res.orchestrator.planner.model, 'gemini-pro-orchestrator-neon');
      assert.equal(res.orchestrator.planner.generations, 2);
      assert.equal(res.orchestrator.planner.maxUsedTokens, 40_000);
      assert.equal(res.orchestrator.planner.latestUsedTokens, 40_000);
      assert.equal(res.orchestrator.planner.compactions, 0);

      assert.equal(res.orchestrator.executor.model, 'gemini-4-carbon-high');
      assert.equal(res.orchestrator.executor.generations, 2);
      assert.equal(res.orchestrator.executor.maxUsedTokens, 70_000);
      assert.equal(res.orchestrator.executor.latestUsedTokens, 70_000);
      assert.equal(res.orchestrator.executor.compactions, 1);
    });
  });
});

// ===========================================================================
// 3. Compaction Economics (`src/core/compaction-econ.mjs`)
// ===========================================================================

describe('analyzeCompactionEconomics', () => {
  it('returns 1.0 read amplification and insufficient-data for single-turn sessions', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'single.db');
      createSyntheticConversationDb(dbPath, {
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 15_000, cacheReadTokens: 5_000 },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const econ = analyzeCompactionEconomics({ dbData, transcriptData: null });

      assert.equal(econ.readAmplification, 1.0);
      assert.equal(econ.recommendation, 'insufficient-data');
      assert.equal(econ.optimalTargetTokens, null);
      assert.deepEqual(econ.amortizedCurve, []);
      assert.equal(econ.compactions.length, 0);
    });
  });

  it('computes read amplification, LangWatch optimal threshold, and transitions stay -> prepare -> compact-now -> overdue', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'growth.db');
      // 5 turns growing linearly by +15,000 tokens/turn: 20k -> 35k -> 50k -> 65k -> 80k
      createSyntheticConversationDb(dbPath, {
        maxContextTokens: 512_000,
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 20_000, cacheReadTokens: 0 },
          { idx: 1, stepIndices: [3], inputTokens: 15_000, cacheReadTokens: 20_000 },
          { idx: 2, stepIndices: [5], inputTokens: 15_000, cacheReadTokens: 35_000 },
          { idx: 3, stepIndices: [7], inputTokens: 15_000, cacheReadTokens: 50_000 },
          { idx: 4, stepIndices: [9], inputTokens: 15_000, cacheReadTokens: 65_000 },
        ],
      });

      const dbData = readConversationDb(dbPath);
      const ctx = analyzeContext({ dbData, transcriptData: null, env: {} });

      // Fix cost params so T* is completely analytical and verifiable
      const baseOpts = {
        baselineTokens: 25_000,
        cachedReadCostWeight: DEFAULT_COMPACTION_ECON_OPTIONS.cachedReadCostWeight,
      };

      const stayEcon = analyzeCompactionEconomics({
        dbData,
        contextAnalysis: ctx,
        options: { ...baseOpts, currentUsedTokens: 40_000 },
      });

      // Cumulative = 20+35+50+65+80 = 250k; Unique = 80k -> 250/80 = 3.125 -> 3.13
      assert.equal(stayEcon.readAmplification, 3.13);
      assert.equal(stayEcon.avgGrowthPerTurnTokens, 15_000);
      assert.equal(stayEcon.baselineTokens, 25_000);
      assert.ok(stayEcon.optimalTargetTokens > 25_000 + 2 * 15_000);
      assert.ok(stayEcon.optimalTargetTokens <= Math.round(512_000 * 0.92));
      assert.ok(stayEcon.amortizedCurve.length >= 10);

      // Verify optimalTargetTokens achieves the minimum amortized cost on the curve
      const minCurveCost = Math.min(...stayEcon.amortizedCurve.map((p) => p.amortizedCostPerTurn));
      const optPoint = stayEcon.amortizedCurve.find(
        (p) => p.thresholdTokens === stayEcon.optimalTargetTokens,
      );
      assert.ok(optPoint);
      assert.equal(optPoint.amortizedCostPerTurn, minCurveCost);

      const [bandLow, bandHigh] = stayEcon.optimalBandTokens;
      assert.ok(bandLow <= stayEcon.optimalTargetTokens);
      assert.ok(bandHigh >= stayEcon.optimalTargetTokens);
      assert.equal(stayEcon.optimalBandPct.length, 2);

      // Verify exact recommendation transitions as currentUsedTokens sweeps upward
      assert.equal(stayEcon.recommendation, 'stay');
      assert.equal(stayEcon.estimatedSavingsNext10TurnsTokens, 0);

      const prepareEcon = analyzeCompactionEconomics({
        dbData,
        contextAnalysis: ctx,
        options: {
          ...baseOpts,
          currentUsedTokens: Math.max(bandLow, stayEcon.optimalTargetTokens - 2 * 15_000),
        },
      });
      assert.equal(prepareEcon.recommendation, 'prepare');

      const compactNowEcon = analyzeCompactionEconomics({
        dbData,
        contextAnalysis: ctx,
        options: { ...baseOpts, currentUsedTokens: stayEcon.optimalTargetTokens },
      });
      assert.equal(compactNowEcon.recommendation, 'compact-now');
      assert.equal(compactNowEcon.turnsUntilOptimal, 0);
      assert.ok(compactNowEcon.estimatedSavingsNext10TurnsTokens > 0);

      const overdueEcon = analyzeCompactionEconomics({
        dbData,
        contextAnalysis: ctx,
        options: { ...baseOpts, currentUsedTokens: bandHigh + 25_000 },
      });
      assert.equal(overdueEcon.recommendation, 'overdue');
      assert.ok(
        overdueEcon.estimatedSavingsNext10TurnsTokens >
          compactNowEcon.estimatedSavingsNext10TurnsTokens,
      );
    });
  });

  it('computes Compaction ROI and scans only the next 10 post-compaction turns for file re-read rework', async () => {
    await withTempDir(async (dir) => {
      const trPath = path.join(dir, 'compaction-roi.jsonl');
      const base = Date.UTC(2026, 2, 10, 9, 0, 0);
      let sIdx = 0;
      const iso = () => new Date(base + sIdx * 1_000).toISOString();

      const records = [
        { step_index: sIdx++, type: 'USER_INPUT', status: 'DONE', created_at: iso(), content: 'Large refactor' },
        // Turn 0 (pre-compact): reads fileA, fileB, fileC
        {
          step_index: sIdx++,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(),
          model: 'gemini-4-neon-high',
          input_tokens: 20_000,
          cache_read_tokens: 280_000,
          output_tokens: 600,
          content: 'Reading files before compaction.',
          tool_calls: [
            { name: 'read_file', args: quoteArgs({ Path: '/repo/a.mjs' }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/b.mjs' }) },
            { name: 'read_file', args: quoteArgs({ Path: '/repo/c.mjs' }) },
          ],
        },
        { step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'A'.repeat(16_000) },
        { step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'B'.repeat(12_000) },
        { step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'C'.repeat(8_000) },
      ];

      // Explicit checkpoint compaction at sIdx
      const cpStepIdx = sIdx;
      records.push({
        step_index: sIdx++,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: iso(),
        input_tokens: 10_000,
        cache_read_tokens: 290_000,
        output_tokens: 2_500,
        content: 'Compacted summary of repo files.',
      });

      // Post-compact Turn 1 (offset +0): re-reads a.mjs (4000 tokens rework) + reads brand new file d.mjs (NOT rework)
      records.push({
        step_index: sIdx++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(),
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 45_000, // post-compact = 50,000 -> freed = 300,000 - 50,000 = 250,000
        output_tokens: 300,
        content: 'Continuing after compaction.',
        tool_calls: [
          { name: 'read_file', args: quoteArgs({ Path: '/repo/a.mjs' }) },
          { name: 'read_file', args: quoteArgs({ Path: '/repo/d-new.mjs' }) },
        ],
      });
      records.push({ step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'A'.repeat(16_000) });
      records.push({ step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'D'.repeat(20_000) });

      // Post-compact Turns 2..10 (offsets +1 .. +9)
      for (let offset = 1; offset <= 9; offset++) {
        const calls =
          offset === 3
            ? [{ name: 'read_file', args: quoteArgs({ Path: '/repo/b.mjs' }) }] // offset +3 -> INSIDE 10-turn window (3000 tokens rework)
            : [];
        records.push({
          step_index: sIdx++,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(),
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 50_000 + offset * 4_000,
          output_tokens: 150,
          content: `Post-compact turn offset ${offset}`,
          tool_calls: calls,
        });
        if (calls.length > 0) {
          records.push({ step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'B'.repeat(12_000) });
        }
      }

      // Post-compact Turn 11 (offset +10, OUTSIDE 10-turn window [1..10]): re-reads c.mjs -> MUST NOT count as rework!
      records.push({
        step_index: sIdx++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(),
        model: 'gemini-4-neon-high',
        input_tokens: 4_000,
        cache_read_tokens: 92_000,
        output_tokens: 150,
        content: 'Outside 10-turn window.',
        tool_calls: [{ name: 'read_file', args: quoteArgs({ Path: '/repo/c.mjs' }) }],
      });
      records.push({ step_index: sIdx++, type: 'GENERIC', status: 'DONE', created_at: iso(), content: 'C'.repeat(8_000) });

      createSyntheticTranscript(trPath, { records });
      const transcriptData = await readTranscript(trPath);

      const econ = analyzeCompactionEconomics({ dbData: null, transcriptData });

      assert.equal(econ.compactions.length, 1);
      const cp = econ.compactions[0];
      assert.equal(cp.checkpointStepIndex, cpStepIdx);
      assert.equal(cp.preCompactTokens, 300_000);
      assert.equal(cp.postCompactTokens, 50_000);
      assert.equal(cp.freedTokens, 250_000);
      assert.equal(cp.freedPct, 83.33);
      assert.equal(cp.summarizationTokens, 2_500);
      assert.equal(cp.rereadCount, 2);
      assert.deepEqual(cp.rereadFiles, ['/repo/a.mjs', '/repo/b.mjs']);
      assert.equal(cp.reworkTokens, 7_000); // 4000 (a.mjs) + 3000 (b.mjs); d-new and out-of-window c.mjs excluded
      assert.equal(cp.netFreedTokens, 243_000);
      assert.equal(cp.roiRatio, 0.972);

      assert.equal(econ.roiSummary.totalCompactions, 1);
      assert.equal(econ.roiSummary.totalFreedTokens, 250_000);
      assert.equal(econ.roiSummary.totalReworkTokens, 7_000);
      assert.equal(econ.roiSummary.totalNetFreedTokens, 243_000);
    });
  });

  it('detects empirical >30% same-model context drops when no explicit checkpoint exists', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'empirical.db');
      createSyntheticConversationDb(dbPath, {
        generations: [
          { idx: 0, stepIndices: [1], inputTokens: 10_000, cacheReadTokens: 190_000 }, // 200k
          { idx: 1, stepIndices: [3], inputTokens: 5_000, cacheReadTokens: 55_000 }, // 60k (70% drop!)
          { idx: 2, stepIndices: [5], inputTokens: 10_000, cacheReadTokens: 60_000 }, // 70k
        ],
      });

      const dbData = readConversationDb(dbPath);
      const econ = analyzeCompactionEconomics({ dbData, transcriptData: null });

      assert.equal(econ.compactions.length, 1);
      assert.equal(econ.compactions[0].detectionSource, 'empirical-drop');
      assert.equal(econ.compactions[0].preCompactTokens, 200_000);
      assert.equal(econ.compactions[0].postCompactTokens, 60_000);
      assert.equal(econ.compactions[0].freedTokens, 140_000);
      assert.equal(econ.compactions[0].freedPct, 70);
    });
  });
});

// ===========================================================================
// 4. Subagent Rollup (`src/core/subagent-rollup.mjs`)
// ===========================================================================

describe('analyzeSubagents', () => {
  it('rolls up parent + multi-child + nested grandchild metrics accurately', async () => {
    await withTempDir(async (dir) => {
      const appData = createSyntheticAppDataDir(path.join(dir, 'appdata'), {
        includeDesktop: false,
      });

      // Add a second direct child (discovered via SQLite steps.subagentCalls) + a nested grandchild
      const parentId = appData.parentConversation.conversationId;
      const child1Id = appData.childConversation.conversationId;
      const child2Id = '00000000-0000-4000-8000-000000000203';
      const grandchildId = '00000000-0000-4000-8000-000000000204';

      const child2DbPath = path.join(dir, `${child2Id}.db`);
      createSyntheticConversationDb(child2DbPath, {
        cascadeId: child2Id,
        modelEnum: 1427,
        responseModel: 'gemini-4-carbon',
        parentConversationId: parentId,
        rootConversationId: parentId,
        nestingDepth: 1,
        subagentSpec: { typeName: 'worker', role: 'Code Reviewer' },
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            inputTokens: 3_000,
            cacheReadTokens: 17_000,
            thinkingOutputTokens: 200,
            responseOutputTokens: 300,
          },
        ],
        steps: [
          { idx: 0, stepType: 14, status: 3, query: 'Review module' },
          {
            idx: 1,
            stepType: 127, // INVOKE_SUBAGENT
            status: 3,
            subagentTypeName: 'specialist',
            subagentRole: 'Security Scanner',
            subagentConversationId: grandchildId,
          },
        ],
      });

      const grandchildDbPath = path.join(dir, `${grandchildId}.db`);
      createSyntheticConversationDb(grandchildDbPath, {
        cascadeId: grandchildId,
        modelEnum: 1318,
        responseModel: 'gemini-3-8-flash',
        parentConversationId: child2Id,
        rootConversationId: parentId,
        nestingDepth: 2,
        subagentSpec: { typeName: 'specialist', role: 'Security Scanner' },
        generations: [
          {
            idx: 0,
            stepIndices: [1],
            inputTokens: 1_500,
            cacheReadTokens: 8_500,
            thinkingOutputTokens: 100,
            responseOutputTokens: 200,
          },
        ],
      });

      const rootDbData = readConversationDb(appData.parentConversation.dbPath);
      // Attach child2 via dbData.childConversationIds to exercise all discovery pathways
      rootDbData.childConversationIds = [child2Id];
      const rootTranscriptData = await readTranscript(appData.parentConversation.transcriptPath);

      const loaderMap = new Map([
        [
          child1Id,
          {
            dbData: readConversationDb(appData.childConversation.dbPath),
            transcriptData: await readTranscript(appData.childConversation.transcriptPath),
          },
        ],
        [child2Id, { dbData: readConversationDb(child2DbPath), transcriptData: null }],
        [grandchildId, { dbData: readConversationDb(grandchildDbPath), transcriptData: null }],
      ]);

      const rollup = await analyzeSubagents({
        rootConversationId: parentId,
        rootDbData,
        rootTranscriptData,
        childLoader: async (id) => loaderMap.get(id) ?? null,
      });

      assert.equal(rollup.parent.conversationId, parentId);
      assert.equal(rollup.parent.depth, 0);
      assert.equal(rollup.children.length, 3);
      assert.equal(rollup.cyclesDetected, 0);

      const c1 = rollup.children.find((c) => c.conversationId === child1Id);
      const c2 = rollup.children.find((c) => c.conversationId === child2Id);
      const gc = rollup.children.find((c) => c.conversationId === grandchildId);

      assert.equal(c1.depth, 1);
      assert.equal(c1.role, 'Test Runner');
      assert.equal(c2.depth, 1);
      assert.equal(c2.role, 'Code Reviewer');
      assert.equal(gc.depth, 2);
      assert.equal(gc.role, 'Security Scanner');

      // Exact rollup arithmetic
      assert.equal(rollup.childrenAggregate.count, 3);
      assert.equal(rollup.childrenAggregate.maxDepth, 2);
      assert.equal(
        rollup.childrenAggregate.totalTokens,
        c1.totalTokens + c2.totalTokens + gc.totalTokens,
      );
      assert.equal(rollup.combinedTotal.agentCount, 4);
      assert.equal(
        rollup.combinedTotal.totalTokens,
        rollup.parent.totalTokens + rollup.childrenAggregate.totalTokens,
      );
      assert.equal(rollup.alerts.length, 0);
    });
  });

  it('guards against subagent reference cycles and enforces maxDepth recursion cap', async () => {
    const rootDb = {
      conversationId: 'node-root',
      generations: [{ idx: 0, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 200, thinkingTokens: 50, totalPromptTokens: 10_000 } }],
      steps: [{ idx: 1, subagentCalls: [{ conversationId: 'node-a', role: 'A', typeName: 'worker' }] }],
    };

    const graph = new Map([
      [
        'node-a',
        {
          dbData: {
            conversationId: 'node-a',
            generations: [{ idx: 0, usage: { inputTokens: 1_000, cacheReadTokens: 4_000, outputTokens: 100, thinkingTokens: 0, totalPromptTokens: 5_000 } }],
            steps: [{ idx: 1, subagentCalls: [{ conversationId: 'node-b', role: 'B', typeName: 'worker' }] }],
          },
        },
      ],
      [
        'node-b',
        {
          dbData: {
            conversationId: 'node-b',
            generations: [{ idx: 0, usage: { inputTokens: 1_000, cacheReadTokens: 4_000, outputTokens: 100, thinkingTokens: 0, totalPromptTokens: 5_000 } }],
            steps: [
              // Cycle back to node-a AND cycle back to node-root + deeper node-c
              {
                idx: 1,
                subagentCalls: [
                  { conversationId: 'node-a', role: 'A-cycle', typeName: 'worker' },
                  { conversationId: 'node-root', role: 'Root-cycle', typeName: 'worker' },
                  { conversationId: 'node-c', role: 'C-deep', typeName: 'worker' },
                ],
              },
            ],
          },
        },
      ],
      [
        'node-c',
        {
          dbData: {
            conversationId: 'node-c',
            generations: [{ idx: 0, usage: { inputTokens: 500, cacheReadTokens: 500, outputTokens: 50, thinkingTokens: 0, totalPromptTokens: 1_000 } }],
            steps: [],
          },
        },
      ],
    ]);

    const res = await analyzeSubagents({
      rootConversationId: 'node-root',
      rootDbData: rootDb,
      childLoader: (id) => graph.get(id) ?? null,
      options: { maxDepth: 2 },
    });

    // node-a (depth 1) and node-b (depth 2) loaded; node-a & node-root blocked by cycle guard; node-c blocked by maxDepth=2
    assert.equal(res.children.length, 2);
    assert.equal(res.cyclesDetected, 2);
    assert.deepEqual(res.cycleSkippedIds.sort(), ['node-a', 'node-root']);
    assert.equal(res.depthCapHits, 1);
  });

  it('triggers all 5 runaway subagent alert codes accurately', async () => {
    assert.deepEqual(DEFAULT_SUBAGENT_THRESHOLDS, {
      maxContextFillPct: 80,
      maxTurns: 25,
      minCacheHitPct: 40,
      maxNestingDepth: 3,
      maxErrorRatePct: 25,
    });

    // Build a 3-level chain where depth-1 triggers HIGH_CONTEXT_FILL + LOW_CACHE_HIT,
    // depth-2 triggers EXCESSIVE_TURNS + HIGH_ERROR_RATE, and depth-3 triggers DEEP_NESTING.
    const rootDb = {
      conversationId: 'root-alert-test',
      generations: [{ idx: 0, modelEnum: 1532, usage: { inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 200, thinkingTokens: 50, totalPromptTokens: 20_000 } }],
      steps: [{ idx: 1, subagentCalls: [{ conversationId: 'runaway-d1', role: 'Heavy Worker', typeName: 'worker' }] }],
    };

    const runawayD1 = {
      conversationId: 'runaway-d1',
      generations: [
        // 2 turns, low cache hit (~10%), and peak context = 450,000 / 512,000 = 87.89% (>= 80%)
        {
          idx: 0,
          modelEnum: 1532,
          contextWindow: { maxContextTokens: 512_000 },
          usage: { inputTokens: 360_000, cacheReadTokens: 40_000, outputTokens: 500, thinkingTokens: 100, totalPromptTokens: 400_000 },
        },
        {
          idx: 1,
          modelEnum: 1532,
          contextWindow: { maxContextTokens: 512_000 },
          usage: { inputTokens: 405_000, cacheReadTokens: 45_000, outputTokens: 500, thinkingTokens: 100, totalPromptTokens: 450_000 },
        },
      ],
      steps: [{ idx: 2, subagentCalls: [{ conversationId: 'runaway-d2', role: 'Looping Worker', typeName: 'worker' }] }],
    };

    // 26 turns (>= 25) and 10 errors -> 38.46% error rate (>= 25%)
    const d2Gens = [];
    const d2Steps = [
      { idx: 100, subagentCalls: [{ conversationId: 'runaway-d3', role: 'Deep Leaf', typeName: 'worker' }] },
    ];
    for (let i = 0; i < 26; i++) {
      d2Gens.push({
        idx: i,
        modelEnum: 1427,
        contextWindow: { maxContextTokens: 512_000 },
        usage: { inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 100, thinkingTokens: 20, totalPromptTokens: 20_000 },
      });
      if (i < 10) {
        d2Steps.push({ idx: i, stepType: 17, errorInfo: { errorCode: '500', shortError: 'ERR_SYNTH' } });
      }
    }
    const runawayD2 = { conversationId: 'runaway-d2', generations: d2Gens, steps: d2Steps };

    const runawayD3 = {
      conversationId: 'runaway-d3',
      generations: [
        {
          idx: 0,
          modelEnum: 1318,
          contextWindow: { maxContextTokens: 512_000 },
          usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100, thinkingTokens: 0, totalPromptTokens: 10_000 },
        },
      ],
      steps: [],
    };

    const nodes = new Map([
      ['runaway-d1', { dbData: runawayD1 }],
      ['runaway-d2', { dbData: runawayD2 }],
      ['runaway-d3', { dbData: runawayD3 }],
    ]);

    const res = await analyzeSubagents({
      rootConversationId: 'root-alert-test',
      rootDbData: rootDb,
      childLoader: async (id) => nodes.get(id) ?? null,
    });

    const codes = new Set(res.alerts.map((a) => a.code));
    assert.ok(codes.has('HIGH_CONTEXT_FILL'));
    assert.ok(codes.has('LOW_CACHE_HIT'));
    assert.ok(codes.has('EXCESSIVE_TURNS'));
    assert.ok(codes.has('HIGH_ERROR_RATE'));
    assert.ok(codes.has('DEEP_NESTING'));
    assert.equal(res.childrenAggregate.alertCount, res.alerts.length);

    const d1Node = res.children.find((c) => c.conversationId === 'runaway-d1');
    const d2Node = res.children.find((c) => c.conversationId === 'runaway-d2');
    const d3Node = res.children.find((c) => c.conversationId === 'runaway-d3');

    assert.deepEqual(
      d1Node.alerts.map((a) => a.code).sort(),
      ['HIGH_CONTEXT_FILL', 'LOW_CACHE_HIT'],
    );
    assert.deepEqual(
      d2Node.alerts.map((a) => a.code).sort(),
      ['EXCESSIVE_TURNS', 'HIGH_ERROR_RATE'],
    );
    assert.deepEqual(
      d3Node.alerts.map((a) => a.code),
      ['DEEP_NESTING'],
    );
  });

  it('handles transcript-only children, missing children, and childLoader errors gracefully', async () => {
    await withTempDir(async (dir) => {
      const trPath = path.join(dir, 'child-tr-only.jsonl');
      createSyntheticTranscript(trPath, { model: 'gemini-4-carbon-high' });
      const childTr = await readTranscript(trPath);

      const rootDb = {
        conversationId: 'root-resilience',
        generations: [
          {
            idx: 0,
            modelEnum: 1532,
            usage: {
              inputTokens: 1_000,
              cacheReadTokens: 9_000,
              outputTokens: 300,
              thinkingTokens: 100,
              totalPromptTokens: 10_000,
            },
          },
        ],
        steps: [
          {
            idx: 1,
            subagentCalls: [
              { conversationId: 'child-tr-only', role: 'Transcript Worker', typeName: 'worker' },
              { conversationId: 'child-missing', role: 'Missing Worker', typeName: 'worker' },
              { conversationId: 'child-throws', role: 'Broken Worker', typeName: 'worker' },
            ],
          },
        ],
      };

      const res = await analyzeSubagents({
        rootConversationId: 'root-resilience',
        rootDbData: rootDb,
        childLoader: async (id) => {
          if (id === 'child-tr-only') return { dbData: null, transcriptData: childTr };
          if (id === 'child-throws') throw new Error('Simulated I/O failure');
          return null;
        },
      });

      assert.equal(res.children.length, 3);
      const trChild = res.children.find((c) => c.conversationId === 'child-tr-only');
      const missingChild = res.children.find((c) => c.conversationId === 'child-missing');
      const brokenChild = res.children.find((c) => c.conversationId === 'child-throws');

      assert.equal(trChild.model, 'gemini-4-carbon-high');
      assert.equal(trChild.turns, 3);
      assert.ok(trChild.totalTokens > 0);
      assert.equal(missingChild.turns, 0);
      assert.equal(missingChild.totalTokens, 0);
      assert.equal(brokenChild.turns, 0);
      assert.equal(brokenChild.totalTokens, 0);
    });
  });
});
