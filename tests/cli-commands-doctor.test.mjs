/**
 * @fileoverview Comprehensive unit & integration tests for Wave 2A:
 * `src/cli/render-table.mjs`, `src/cli/doctor.mjs`, `src/cli/commands.mjs`, and `bin/agy-ctx.mjs`.
 * Uses 100% synthetic generated fixtures (`tests/fixtures/factory.mjs`) with zero host data access.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLI_VERSION,
  SUBCOMMANDS,
  parseCliArgs,
  renderHelp,
  runCli,
} from '../src/cli/commands.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';
import {
  ansi,
  charVisualWidth,
  padVisual,
  renderHeatmap,
  renderProgressBar,
  renderSectionHeader,
  renderStackedBar,
  renderTable,
  stripAnsi,
  styleText,
  truncateVisual,
  visualWidth,
} from '../src/cli/render-table.mjs';
import { buildHeatmap52Weeks } from '../src/core/index.mjs';
import {
  createSyntheticAppDataDir,
  createSyntheticWorkspace,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'agy-ctx.mjs');

const FIXED_BASE_MS = Date.UTC(2026, 2, 10, 12, 0, 0);
const FIXED_NOW_MS = Date.UTC(2026, 2, 10, 12, 10, 0);

function createMockIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
        return true;
      },
    },
    nowMs: FIXED_NOW_MS,
    ...extra,
    getStdout() {
      return out;
    },
    getStderr() {
      return err;
    },
  };
}

function createSyntheticQuotaPayload(nowMs = FIXED_NOW_MS) {
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Pool',
            description: 'Synthetic Gemini Quota',
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini 5h',
                window: '5h',
                remaining_fraction: 0.72,
                reset_time: new Date(nowMs + 2 * 3_600_000).toISOString(),
              },
            ],
          },
          {
            name: '3P Pool',
            description: 'Synthetic 3P Quota',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Claude Weekly',
                window: 'weekly',
                remaining_fraction: 0.55,
                reset_time: new Date(nowMs + 3 * 86_400_000).toISOString(),
              },
            ],
          },
        ],
      },
    },
  });
}

// ===========================================================================
// 1. render-table.mjs
// ===========================================================================

describe('render-table.mjs', () => {
  it('computes accurate CJK double-width, combining marks, and ANSI stripping', () => {
    assert.equal(charVisualWidth('A'.codePointAt(0)), 1);
    assert.equal(charVisualWidth('中'.codePointAt(0)), 2);
    assert.equal(charVisualWidth('，'.codePointAt(0)), 2);
    assert.equal(charVisualWidth('한'.codePointAt(0)), 2);
    assert.equal(charVisualWidth('█'.codePointAt(0)), 1);
    assert.equal(charVisualWidth(0x0301), 0); // combining acute accent
    assert.equal(charVisualWidth(0x200b), 0); // ZWSP
    assert.equal(charVisualWidth(0x000a), 0); // control char

    const colored = styleText('上下文Context', 'accent', { color: true });
    assert.equal(stripAnsi(colored), '上下文Context');
    // 3 CJK chars (6 cols) + 7 ASCII chars (7 cols) = 13 cols
    assert.equal(visualWidth(colored), 13);
  });

  it('truncates and pads mixed CJK & ANSI strings cleanly without overflow', () => {
    const cjk = '系统提示词Prompt'; // 5*2 + 6 = 16 cols
    const trunc = truncateVisual(cjk, 9, '…');
    assert.ok(visualWidth(trunc) <= 9);
    assert.ok(trunc.endsWith('…'));

    const coloredCjk = styleText('中文标题测试数据', 'cyan', { color: true });
    const truncColored = truncateVisual(coloredCjk, 8, '…');
    assert.ok(visualWidth(truncColored) <= 8);
    assert.ok(truncColored.endsWith('\x1b[0m'));

    const paddedLeft = padVisual('中文', 8, 'left');
    assert.equal(visualWidth(paddedLeft), 8);
    assert.equal(paddedLeft, '中文    ');

    const paddedRight = padVisual('中文', 8, 'right');
    assert.equal(visualWidth(paddedRight), 8);
    assert.equal(paddedRight, '    中文');

    const paddedCenter = padVisual('中', 6, 'center');
    assert.equal(visualWidth(paddedCenter), 6);
    assert.equal(paddedCenter, '  中  ');
  });

  it('respects NO_COLOR environment variable and color: false', () => {
    const prevNoColor = process.env.NO_COLOR;
    try {
      delete process.env.NO_COLOR;
      const withColor = styleText('Hello', 'ok', { color: true });
      assert.ok(withColor.includes('\x1b['), 'expected ANSI escape sequence when color enabled');
      assert.equal(styleText('Hello', 'ok', { color: false }), 'Hello');
      assert.equal(ansi.bold('Bold', false), 'Bold');

      process.env.NO_COLOR = '1';
      assert.equal(styleText('Hello', 'ok', { color: true }), 'Hello');
      assert.equal(ansi.accent('Sky'), 'Sky');
      const barNoColor = renderProgressBar(65, { width: 10, color: true });
      assert.equal(barNoColor.includes('\x1b['), false);
    } finally {
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
    }
  });

  it('renders Unicode and ASCII progress bars and stacked bars with exact visual width', () => {
    const prevNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const uniBar = renderProgressBar(50, { width: 20, ascii: false, color: true });
      assert.equal(visualWidth(uniBar), 20);
      assert.ok(stripAnsi(uniBar).includes('█'));
      assert.ok(stripAnsi(uniBar).includes('░'));

      const asciiBar = renderProgressBar(85, { width: 20, ascii: true, color: false });
      assert.equal(visualWidth(asciiBar), 20);
      assert.match(asciiBar, /^#+[-]*$/);

      const segments = [
        { key: 'systemPrompt', tokens: 4000, tone: 'blue' },
        { key: 'files', tokens: 8000, tone: 'green' },
        { key: 'terminal', tokens: 2000, tone: 'red' },
        { key: 'assistant', tokens: 6000, tone: 'ok' },
      ];
      const stackedUni = renderStackedBar(segments, { width: 36, ascii: false, color: true });
      assert.equal(visualWidth(stackedUni), 36);

      const stackedAscii = renderStackedBar(segments, {
        width: 36,
        ascii: true,
        color: false,
        total: 40000,
      });
      assert.equal(visualWidth(stackedAscii), 36);
      assert.ok(/^[\x20-\x7e]+$/.test(stackedAscii), 'ASCII stacked bar must be pure 7-bit ASCII');
    } finally {
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    }
  });

  it('aligns mixed Chinese & English table rows to identical visual column widths', () => {
    const tableUni = renderTable(
      [
        { key: 'dim', label: '维度 Dimension', align: 'left' },
        { key: 'tokens', label: 'Tokens', align: 'right' },
        { key: 'pct', label: '占比%', align: 'right' },
      ],
      [
        { dim: '系统提示词', tokens: '4.2万', pct: '21.0%' },
        { dim: 'MCP Tools 工具', tokens: '1.5K', pct: '7.5%' },
        { dim: 'Files', tokens: '12.8K', pct: '64.0%' },
      ],
      { ascii: false, color: false, maxWidth: 80, title: '10 维拆解' },
    );

    const lines = tableUni.split('\n');
    assert.equal(lines[0], '10 维拆解');
    const borderLines = lines.slice(1);
    const expectedWidth = visualWidth(borderLines[0]);
    for (const ln of borderLines) {
      assert.equal(visualWidth(ln), expectedWidth, `misaligned table row: ${ln}`);
    }

    const tableAscii = renderTable(
      ['name', 'val'],
      [{ name: 'alpha', val: '123' }],
      { ascii: true, color: false },
    );
    assert.ok(/^[\x0a\x20-\x7e]+$/.test(tableAscii), 'ASCII table must contain only ASCII chars');
  });

  it('renders 52-week heatmap in Unicode/ASCII and EN/ZH plus section headers', () => {
    const dailyMap = new Map([
      ['2026-03-08', 15_000],
      ['2026-03-09', 80_000],
      ['2026-03-10', 240_000],
    ]);
    const heatmap = buildHeatmap52Weeks(dailyMap, FIXED_NOW_MS, { tz: 'UTC' });

    const renderedEn = renderHeatmap(heatmap, { ascii: false, color: false, maxWeeks: 12, lang: 'en' });
    assert.ok(renderedEn.includes('Active days: 3'));
    assert.ok(renderedEn.includes('Less'));
    assert.ok(renderedEn.includes('More'));

    const renderedZhAscii = renderHeatmap(heatmap, { ascii: true, color: false, maxWeeks: 12, lang: 'zh' });
    assert.ok(renderedZhAscii.includes('活跃天数: 3'));
    assert.ok(renderedZhAscii.includes('. : + # @'));

    const hdrEn = renderSectionHeader('Context Summary', { ascii: false, color: false, width: 60 });
    assert.equal(visualWidth(hdrEn), 60);
    const hdrZh = renderSectionHeader('上下文汇总', { ascii: true, color: false, width: 60 });
    assert.equal(visualWidth(hdrZh), 60);
  });
});

// ===========================================================================
// 2. doctor.mjs
// ===========================================================================

describe('doctor.mjs', () => {
  let tempRoot;
  let populatedHome;
  let emptyHome;
  let appData;

  before(() => {
    tempRoot = createTempDir('agy-ctx-doctor-test-');
    populatedHome = path.join(tempRoot, 'home-populated');
    emptyHome = path.join(tempRoot, 'home-empty');
    fs.mkdirSync(emptyHome, { recursive: true });
    appData = createSyntheticAppDataDir(path.join(populatedHome, '.gemini'), {
      baseTimeMs: FIXED_BASE_MS,
      walMode: true,
    });
  });

  after(() => {
    removeTempDir(tempRoot);
  });

  it('passes all checks on isolated populated synthetic homeDir with zero DB mutation', async () => {
    const sampleDbPath = appData.parentConversation.dbPath;
    const preStat = fs.statSync(sampleDbPath);

    const mockRunner = async (_cmd, args) => {
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: 'agy 1.9.0-synthetic\n', stderr: '', error: null };
      }
      if (args[0] === 'usage') {
        return { exitCode: 0, stdout: createSyntheticQuotaPayload(), stderr: '', error: null };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected', error: 'unexpected' };
    };

    const report = await runDoctor({
      homeDir: populatedHome,
      projectRoot: PROJECT_ROOT,
      runner: mockRunner,
      checkQuota: false,
      nowMs: FIXED_NOW_MS,
    });

    const postStat = fs.statSync(sampleDbPath);
    assert.equal(postStat.size, preStat.size, 'DB file size must remain untouched');
    assert.equal(postStat.mtimeMs, preStat.mtimeMs, 'DB file mtime must remain untouched');

    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.warn, 0);
    assert.equal(report.summary.pass, 9);
    assert.equal(report.checks.length, 9);

    const ids = report.checks.map((c) => c.id);
    assert.deepEqual(ids, [
      'node-version',
      'node-sqlite',
      'zero-deps',
      'data-roots',
      'wal-read-safety',
      'plugin-manifest',
      'statusline-config',
      'agy-cli',
      'quota-probe',
    ]);

    // Check with checkQuota: true
    const reportWithQuota = await runDoctor({
      homeDir: populatedHome,
      projectRoot: PROJECT_ROOT,
      runner: mockRunner,
      checkQuota: true,
      nowMs: FIXED_NOW_MS,
    });
    const quotaCheck = reportWithQuota.checks.find((c) => c.id === 'quota-probe');
    assert.equal(quotaCheck.status, 'pass');
    assert.ok(quotaCheck.detail.includes('2 bucket(s)'));
  });

  it('produces warn states on empty isolated synthetic homeDir and bilingual reports', async () => {
    const missingAgyRunner = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
      error: 'ENOENT',
    });

    const report = await runDoctor({
      homeDir: emptyHome,
      projectRoot: PROJECT_ROOT,
      runner: missingAgyRunner,
      nowMs: FIXED_NOW_MS,
    });

    assert.equal(report.ok, true, 'warnings alone should keep report.ok true');
    assert.equal(report.summary.fail, 0);
    assert.ok(report.summary.warn >= 4, 'expected warnings for missing data-roots/wal/statusline/agy-cli');

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId['data-roots'].status, 'warn');
    assert.equal(byId['wal-read-safety'].status, 'warn');
    assert.equal(byId['statusline-config'].status, 'warn');
    assert.equal(byId['agy-cli'].status, 'warn');

    const textEn = formatDoctorReport(report, { lang: 'en', color: false, ascii: false });
    assert.ok(textEn.includes('agy-ctx System Doctor'));
    assert.ok(textEn.includes('Suggested Fixes:'));
    assert.ok(textEn.includes('HEALTHY'));

    const textZh = formatDoctorReport(report, { lang: 'zh', color: false, ascii: true });
    assert.ok(textZh.includes('agy-ctx 系统健康自检'));
    assert.ok(textZh.includes('修复建议:'));
    assert.ok(textZh.includes('[WARN]'));
  });

  it('reports fail when Node version does not meet >=22.13.0', async () => {
    const report = await runDoctor({
      homeDir: populatedHome,
      projectRoot: PROJECT_ROOT,
      nodeVersion: '20.18.0',
      runner: async () => ({ exitCode: 0, stdout: 'agy 1.0.0\n', stderr: '', error: null }),
      nowMs: FIXED_NOW_MS,
    });

    assert.equal(report.ok, false);
    assert.equal(report.summary.fail, 1);
    assert.equal(report.checks[0].id, 'node-version');
    assert.equal(report.checks[0].status, 'fail');
  });
});

// ===========================================================================
// 3. commands.mjs & bin/agy-ctx.mjs
// ===========================================================================

describe('commands.mjs', () => {
  let tempRoot;
  let syntheticHome;
  let syntheticWorkspace;
  let appData;

  before(() => {
    tempRoot = createTempDir('agy-ctx-cli-test-');
    syntheticHome = path.join(tempRoot, 'home');
    syntheticWorkspace = path.join(tempRoot, 'workspace');
    appData = createSyntheticAppDataDir(path.join(syntheticHome, '.gemini'), {
      baseTimeMs: FIXED_BASE_MS,
      walMode: true,
    });
    createSyntheticWorkspace(syntheticWorkspace);
  });

  after(() => {
    removeTempDir(tempRoot);
  });

  it('exports CLI_VERSION, SUBCOMMANDS, parseCliArgs, renderHelp cleanly', () => {
    assert.match(CLI_VERSION, /^\d+\.\d+\.\d+/);
    assert.ok(SUBCOMMANDS.includes('context'));
    assert.ok(SUBCOMMANDS.includes('usage'));
    assert.ok(SUBCOMMANDS.includes('cache'));
    assert.ok(SUBCOMMANDS.includes('audit'));
    assert.ok(SUBCOMMANDS.includes('export'));
    assert.ok(SUBCOMMANDS.includes('doctor'));
    assert.ok(SUBCOMMANDS.includes('serve'));

    const parsed = parseCliArgs([
      '--lang',
      'zh',
      '--data-dir',
      '/tmp/a',
      '--data-dir',
      '/tmp/b',
      'usage',
      '--range',
      '7d',
      '--heatmap',
    ]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.subcommand, 'usage');
    assert.equal(parsed.lang, 'zh');
    assert.deepEqual(parsed.flags['data-dir'], ['/tmp/a', '/tmp/b']);
    assert.equal(parsed.flags.range, '7d');
    assert.equal(parsed.flags.heatmap, true);

    assert.ok(renderHelp(null, { lang: 'en' }).includes('Subcommands:'));
    assert.ok(renderHelp(null, { lang: 'zh' }).includes('子命令:'));
    assert.ok(renderHelp('context', { lang: 'en' }).includes('--compact-econ'));
  });

  it('handles --help, --version, no args, invalid subcommand, and unknown flags', async () => {
    const ioHelp = createMockIo();
    assert.equal(await runCli(['--help'], ioHelp), 0);
    assert.ok(ioHelp.getStdout().includes('agy-ctx v'));

    const ioVer = createMockIo();
    assert.equal(await runCli(['--version'], ioVer), 0);
    assert.equal(ioVer.getStdout().trim(), `agy-ctx v${CLI_VERSION}`);

    const ioEmpty = createMockIo();
    assert.equal(await runCli([], ioEmpty), 0);
    assert.ok(ioEmpty.getStdout().includes('Usage:'));

    const ioBadSub = createMockIo();
    assert.equal(await runCli(['nonexistent-cmd'], ioBadSub), 2);
    assert.ok(ioBadSub.getStderr().includes('Unknown subcommand'));

    const ioBadFlag = createMockIo();
    assert.equal(await runCli(['context', '--unknown-option'], ioBadFlag), 2);
    assert.ok(ioBadFlag.getStderr().length > 0);
  });

  it('runs `context` in EN, ZH, ASCII, and --json modes with full intelligence sections', async () => {
    const parentId = appData.parentConversation.conversationId;

    const ioEn = createMockIo();
    const codeEn = await runCli(
      [
        'context',
        '--home',
        syntheticHome,
        '--session',
        parentId,
        '--workspace',
        syntheticWorkspace,
        '--hogs',
        '--compact-econ',
        '--subagents',
        '--no-color',
      ],
      ioEn,
    );
    assert.equal(codeEn, 0);
    const outEn = ioEn.getStdout();
    assert.ok(outEn.includes('Context Window Analysis'));
    assert.ok(outEn.includes('10-Dimension Context Breakdown'));
    assert.ok(outEn.includes('Compaction Economics & ROI'));
    assert.ok(outEn.includes('Subagent Rollup'));
    assert.ok(outEn.includes('dataSource='));
    assert.ok(outEn.includes('budgetSource='));

    const ioZh = createMockIo();
    const codeZh = await runCli(
      ['context', '--home', syntheticHome, '--session', parentId, '--lang', 'zh', '--ascii', '--no-color'],
      ioZh,
    );
    assert.equal(codeZh, 0);
    const outZh = ioZh.getStdout();
    assert.ok(outZh.includes('上下文窗口分析'));
    assert.ok(outZh.includes('10 维上下文占比拆解'));
    assert.ok(outZh.includes('压缩经济学'));

    const ioJson = createMockIo();
    const codeJson = await runCli(
      ['context', '--home', syntheticHome, '--session', parentId, '--json'],
      ioJson,
    );
    assert.equal(codeJson, 0);
    const parsed = JSON.parse(ioJson.getStdout());
    assert.equal(parsed.found, true);
    assert.equal(parsed.conversationId, parentId);
    assert.equal(parsed.context.dimensions.length, 10);
    assert.ok(parsed.compaction.optimalTargetTokens > 0);
    assert.ok(parsed.subagents.children.length >= 1);
  });

  it('runs `usage` with --range 7d, --by model/workspace/session/source/day, --heatmap, --quota, --lang zh, and --json', async () => {
    const quotaRunner = async () => ({
      exitCode: 0,
      stdout: createSyntheticQuotaPayload(),
      stderr: '',
      error: null,
    });

    const ioMain = createMockIo({ runner: quotaRunner });
    const code = await runCli(
      [
        'usage',
        '--home',
        syntheticHome,
        '--range',
        '7d',
        '--by',
        'model',
        '--heatmap',
        '--quota',
        '--currency',
        'CNY',
        '--no-color',
      ],
      ioMain,
    );
    assert.equal(code, 0);
    const out = ioMain.getStdout();
    assert.ok(out.includes('5-Period Summary'));
    assert.ok(out.includes('Breakdown by Model'));
    assert.ok(out.includes('Streaming Speed & Latency'));
    assert.ok(out.includes('52-Week Activity Heatmap'));
    assert.ok(out.includes('Account Quota Pace'));
    assert.ok(out.includes('¥'));

    for (const dim of ['workspace', 'session', 'source', 'day']) {
      const ioDim = createMockIo();
      assert.equal(
        await runCli(['usage', '--home', syntheticHome, '--by', dim, '--no-color'], ioDim),
        0,
      );
      assert.ok(ioDim.getStdout().length > 50);
    }

    const ioZh = createMockIo();
    assert.equal(
      await runCli(['usage', '--home', syntheticHome, '--lang', 'zh', '--heatmap', '--no-color'], ioZh),
      0,
    );
    assert.ok(ioZh.getStdout().includes('用量账本与 Token 洞察'));
    assert.ok(ioZh.getStdout().includes('52 周 Token 活动热力图'));

    const ioJson = createMockIo({ runner: quotaRunner });
    assert.equal(
      await runCli(['usage', '--home', syntheticHome, '--range', '7d', '--quota', '--json'], ioJson),
      0,
    );
    const payload = JSON.parse(ioJson.getStdout());
    assert.equal(payload.range, '7d');
    assert.ok(payload.totals.sessions >= 1);
    assert.ok(Array.isArray(payload.byModel) && payload.byModel.length >= 1);
    assert.ok(payload.heatmap52w && Array.isArray(payload.heatmap52w.weeks));
    assert.equal(payload.quota.available, true);
  });

  it('runs `cache` with --ttl-override, --events, --survival, --lang zh, and --json', async () => {
    const parentId = appData.parentConversation.conversationId;

    const ioEn = createMockIo();
    const code = await runCli(
      [
        'cache',
        '--home',
        syntheticHome,
        '--session',
        parentId,
        '--ttl-override',
        '180',
        '--events',
        '--survival',
        '--no-color',
      ],
      ioEn,
    );
    assert.equal(code, 0);
    const out = ioEn.getStdout();
    assert.ok(out.includes('Prompt-Cache Forensics'));
    assert.ok(out.includes('Adaptive Learned TTL per Model'));
    assert.ok(out.includes('Cache Miss Cause Breakdown'));
    assert.ok(out.includes('8-Bucket Empirical Cache Survival Curve'));

    const ioZh = createMockIo();
    assert.equal(
      await runCli(['cache', '--home', syntheticHome, '--session', parentId, '--lang', 'zh', '--no-color'], ioZh),
      0,
    );
    assert.ok(ioZh.getStdout().includes('Prompt Cache 取证'));
    assert.ok(ioZh.getStdout().includes('8 区间经验缓存生存曲线'));

    const ioJson = createMockIo();
    assert.equal(
      await runCli(
        ['cache', '--home', syntheticHome, '--session', parentId, '--ttl-override', '180', '--json'],
        ioJson,
      ),
      0,
    );
    const data = JSON.parse(ioJson.getStdout());
    assert.equal(data.found, true);
    assert.equal(data.cache.survivalCurve.length, 8);
    assert.equal(data.cache.warmth.ttlMs, 180_000);

    const ioBadTtl = createMockIo();
    assert.equal(await runCli(['cache', '--home', syntheticHome, '--ttl-override', '-10'], ioBadTtl), 2);
  });

  it('runs `audit skills` and `audit startup` in EN, ZH, and --json modes', async () => {
    const ioEn = createMockIo();
    assert.equal(
      await runCli(
        ['audit', 'skills', '--home', syntheticHome, '--workspace', syntheticWorkspace, '--no-color'],
        ioEn,
      ),
      0,
    );
    const out = ioEn.getStdout();
    assert.ok(out.includes('Turn-0 Startup Tax'));
    assert.ok(out.includes('synthetic-audit'));
    assert.ok(out.includes('synthetic_docs'));

    const ioZh = createMockIo();
    assert.equal(
      await runCli(
        ['audit', 'startup', '--home', syntheticHome, '--workspace', syntheticWorkspace, '--lang', 'zh', '--no-color'],
        ioZh,
      ),
      0,
    );
    assert.ok(ioZh.getStdout().includes('Turn-0 启动税与工作区定制审计'));

    const ioJson = createMockIo();
    assert.equal(
      await runCli(
        ['audit', 'skills', '--home', syntheticHome, '--workspace', syntheticWorkspace, '--json'],
        ioJson,
      ),
      0,
    );
    const parsed = JSON.parse(ioJson.getStdout());
    assert.equal(parsed.target, 'skills');
    assert.ok(parsed.totalBaselineTokens > 0);
    assert.ok(parsed.totalOnDemandTokens > 0);
    assert.ok(Array.isArray(parsed.items) && parsed.items.length >= 4);

    const ioBad = createMockIo();
    assert.equal(await runCli(['audit', 'invalid-target'], ioBad), 2);
  });

  it('runs `export` in json, csv, md formats and writes --out files cleanly', async () => {
    // 1. JSON stdout
    const ioJson = createMockIo();
    assert.equal(
      await runCli(['export', '--home', syntheticHome, '--format', 'json', '--scope', 'all'], ioJson),
      0,
    );
    const jsonObj = JSON.parse(ioJson.getStdout());
    assert.equal(jsonObj.scope, 'all');
    assert.ok(jsonObj.session.found);
    assert.ok(jsonObj.usage.totals.sessions >= 1);

    // 2. CSV stdout (usage + session)
    const ioCsvUsage = createMockIo();
    assert.equal(
      await runCli(['export', '--home', syntheticHome, '--format', 'csv', '--scope', 'usage', '--by', 'model'], ioCsvUsage),
      0,
    );
    const csvLines = ioCsvUsage.getStdout().trim().split('\n');
    assert.ok(csvLines[0].startsWith('model_id,display_name,turns,'));
    assert.ok(csvLines.length >= 2);

    const ioCsvSess = createMockIo();
    assert.equal(
      await runCli(['export', '--home', syntheticHome, '--format', 'csv', '--scope', 'session'], ioCsvSess),
      0,
    );
    assert.ok(ioCsvSess.getStdout().startsWith('dimension,label,tokens,pct_of_used,pct_of_budget'));

    // 3. Markdown stdout (EN & ZH)
    const ioMdEn = createMockIo();
    assert.equal(
      await runCli(['export', '--home', syntheticHome, '--format', 'md', '--scope', 'all', '--lang', 'en'], ioMdEn),
      0,
    );
    assert.ok(ioMdEn.getStdout().includes('# Antigravity Usage & Token Intelligence Report'));
    assert.ok(ioMdEn.getStdout().includes('## Session Context Window Breakdown'));

    const ioMdZh = createMockIo();
    assert.equal(
      await runCli(['export', '--home', syntheticHome, '--format', 'md', '--scope', 'session', '--lang', 'zh'], ioMdZh),
      0,
    );
    assert.ok(ioMdZh.getStdout().includes('# Antigravity 单会话上下文报告'));

    // 4. Write to --out file
    const outFile = path.join(tempRoot, 'exports', 'report.md');
    const ioOut = createMockIo();
    assert.equal(
      await runCli(
        ['export', '--home', syntheticHome, '--format', 'md', '--scope', 'usage', '--out', outFile],
        ioOut,
      ),
      0,
    );
    assert.ok(fs.existsSync(outFile));
    const fileContent = fs.readFileSync(outFile, 'utf8');
    assert.ok(fileContent.includes('# Antigravity Usage & Token Intelligence Report'));
  });

  it('runs `doctor` via CLI in text and --json modes', async () => {
    const okRunner = async () => ({ exitCode: 0, stdout: 'agy 1.9.0\n', stderr: '', error: null });

    const ioText = createMockIo({ runner: okRunner });
    assert.equal(await runCli(['doctor', '--home', syntheticHome, '--no-color'], ioText), 0);
    assert.ok(ioText.getStdout().includes('agy-ctx System Doctor'));

    const ioJson = createMockIo({ runner: okRunner });
    assert.equal(await runCli(['doctor', '--home', syntheticHome, '--json'], ioJson), 0);
    const report = JSON.parse(ioJson.getStdout());
    assert.equal(report.ok, true);
    assert.equal(report.checks.length, 9);
  });

  it('strictly rejects non-loopback `serve --host` bindings with exit code 2', async () => {
    for (const badHost of ['0.0.0.0', '192.168.1.5', '::', 'example.com']) {
      const io = createMockIo();
      const code = await runCli(['serve', '--host', badHost], io);
      assert.equal(code, 2, `expected exit 2 for host ${badHost}`);
      assert.ok(io.getStderr().toLowerCase().includes('loopback'));
    }

    const ioZh = createMockIo();
    assert.equal(await runCli(['serve', '--host', '0.0.0.0', '--lang', 'zh'], ioZh), 2);
    assert.ok(ioZh.getStderr().includes('回环'));

    const ioBadPort = createMockIo();
    assert.equal(await runCli(['serve', '--host', '127.0.0.1', '--port', '99999'], ioBadPort), 2);
  });
});

describe('bin/agy-ctx.mjs executable', () => {
  it('spawns `node bin/agy-ctx.mjs --version` and `--help` with exit code 0', () => {
    const ver = spawnSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), `agy-ctx v${CLI_VERSION}`);

    const help = spawnSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('Usage: agy-ctx <subcommand> [options]'));

    const bad = spawnSync(process.execPath, [BIN_PATH, 'unknown-sub'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.ok(bad.stderr.includes('Unknown subcommand'));
  });
});
