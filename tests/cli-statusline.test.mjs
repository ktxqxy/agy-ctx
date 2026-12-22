import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  STATUSLINE_STYLES,
  buildStatuslineModel,
  measureVisualWidth,
  parseStatuslineInput,
  renderStatusline,
  runStatuslineCli,
  stripAnsi,
} from '../src/cli/statusline.mjs';
import {
  createSyntheticAppDataDir,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const FIXED_NOW_MS = Date.UTC(2026, 5, 1, 12, 0, 0);

function makeFullPayload(overrides = {}) {
  return {
    version: '1.5.32',
    product: 'antigravity',
    model: {
      id: 'gemini-4-neon-high',
      display_name: 'Gemini Neon (High)',
      effort: 'high',
    },
    agent_state: 'working',
    plan_tier: 'pro',
    cwd: '/workspace/synthetic-project',
    workspace: {
      current_dir: '/workspace/synthetic-project',
      project_dir: '/workspace/synthetic-project',
    },
    context_window: {
      context_window_size: 1_048_576,
      used_percentage: 42,
      remaining_percentage: 58,
      total_input_tokens: 420_000,
      total_output_tokens: 18_500,
      current_usage: {
        input_tokens: 34_400,
        output_tokens: 1_200,
        cache_read_input_tokens: 180_640,
        cache_creation_input_tokens: 0,
      },
    },
    exceeds_200k_tokens: true,
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.72,
        reset_time: new Date(FIXED_NOW_MS + 8_100_000).toISOString(), // 2h 15m
        reset_in_seconds: 8_100,
      },
      'gemini-weekly': {
        remaining_fraction: 0.88,
        reset_time: new Date(FIXED_NOW_MS + 273_600_000).toISOString(), // 3d 4h
        reset_in_seconds: 273_600,
      },
      '3p-5h': {
        remaining_fraction: 0.35,
        reset_time: new Date(FIXED_NOW_MS + 3_600_000).toISOString(),
        reset_in_seconds: 3_600,
      },
      '3p-weekly': {
        remaining_fraction: 0.61,
        reset_time: new Date(FIXED_NOW_MS + 432_000_000).toISOString(),
        reset_in_seconds: 432_000,
      },
    },
    cost: {
      total_usd: 0.42,
      subagent_usd: 0.08,
      estimated: false,
    },
    vcs: {
      type: 'git',
      branch: 'feat/statusline-engine',
      dirty: true,
    },
    sandbox: {
      enabled: true,
      allow_network: false,
    },
    terminal_width: 120,
    artifact_count: 2,
    subagents: [
      { name: 'worker-a', role: 'verifier', status: 'running' },
      { name: 'worker-b', role: 'tester', status: 'running' },
      { name: 'worker-c', role: 'planner', status: 'completed' },
    ],
    task_count: 1,
    pending_input_count: 0,
    tool_confirmation_pending: false,
    cycle_mode: 'plan',
    ...overrides,
  };
}

function makeStdoutCollector(columns = undefined) {
  let buffer = '';
  return {
    columns,
    write(chunk) {
      buffer += String(chunk);
      return true;
    },
    get output() {
      return buffer;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. ANSI Stripping & Visual-Width Measurement
// ---------------------------------------------------------------------------

test('stripAnsi removes SGR, 256-color, and OSC sequences cleanly', () => {
  const sgr = '\x1b[48;5;237m\x1b[1;38;5;117m Gemini Neon \x1b[0m';
  assert.equal(stripAnsi(sgr), ' Gemini Neon ');

  const osc = '\x1b]8;;https://example.invalid\x07link\x1b]8;;\x07';
  assert.equal(stripAnsi(osc), 'link');

  assert.equal(stripAnsi(null), '');
  assert.equal(stripAnsi(undefined), '');
  assert.equal(stripAnsi('plain text'), 'plain text');
});

test('measureVisualWidth handles ASCII, ANSI, CJK double-width, combining marks, and emoji', () => {
  assert.equal(measureVisualWidth(''), 0);
  assert.equal(measureVisualWidth(null), 0);
  assert.equal(measureVisualWidth('Hello 123'), 9);
  assert.equal(measureVisualWidth('\x1b[32mHello\x1b[0m'), 5);
  assert.equal(measureVisualWidth('中文缓存'), 8);
  assert.equal(measureVisualWidth('\x1b[1;33m缓存 84%\x1b[0m'), 8); // 2*2 + 1 + 3
  assert.equal(measureVisualWidth('████░░░░ │'), 10); // narrow block/box chars = 1 col each
  assert.equal(measureVisualWidth('e\u0301'), 1); // combining acute accent = 0 width
  assert.equal(measureVisualWidth('（高）'), 6); // fullwidth parens + CJK
  assert.equal(measureVisualWidth('🚀'), 2);
});

// ---------------------------------------------------------------------------
// 2. Full Realistic Payload Across All 3 Styles
// ---------------------------------------------------------------------------

test('renders realistic Antigravity payload across pills, lines, and classic styles', () => {
  assert.deepEqual([...STATUSLINE_STYLES], ['pills', 'lines', 'classic']);

  const payload = makeFullPayload({ tool_confirmation_pending: true });
  const baseOpts = { nowMs: FIXED_NOW_MS, width: 120, noColor: false, ascii: false };

  const pills = renderStatusline(payload, { ...baseOpts, style: 'pills' });
  const lines = renderStatusline(payload, { ...baseOpts, style: 'lines' });
  const classic = renderStatusline(payload, { ...baseOpts, style: 'classic' });

  // Styles produce distinct visual chrome
  assert.notEqual(pills, lines);
  assert.notEqual(pills, classic);
  assert.notEqual(lines, classic);

  // `pills` uses ANSI 256-color background tint
  assert.match(pills, /\x1b\[48;5;\d+m/);
  // `lines` uses vertical rule separator
  assert.ok(stripAnsi(lines).includes(' │ '));
  // `classic` uses bracketed segments including [Ctx ...]
  const classicPlain = stripAnsi(classic);
  assert.match(classicPlain, /\[Gemini Neon \(High\)\/plan\]/);
  assert.match(classicPlain, /\[Ctx /);

  for (const [name, out] of [
    ['pills', pills],
    ['lines', lines],
    ['classic', classic],
  ]) {
    const plain = stripAnsi(out);
    const rows = plain.split('\n');
    assert.equal(rows.length, 2, `${name} should render 2 lines at width 120`);

    // Line 1: Model + cycle mode, Context pct + 512K auto-compact ratio, Cache hit%, Cost
    assert.ok(rows[0].includes('Gemini Neon (High)'), `${name} line1 model`);
    assert.ok(rows[0].includes('plan'), `${name} line1 cycle mode`);
    assert.ok(rows[0].includes('42%'), `${name} line1 used_percentage`);
    assert.ok(rows[0].includes('215K/512K'), `${name} line1 used/auto-compact budget`);
    assert.ok(rows[0].includes('84%'), `${name} line1 cache hit%`);
    assert.ok(rows[0].includes('$0.42'), `${name} line1 cost`);

    // Line 2: Gemini quota pool (not 3p!), VCS branch + dirty *, confirm, subagents, tasks, sandbox, state
    assert.ok(rows[1].includes('5h 72%'), `${name} line2 gemini-5h`);
    assert.ok(rows[1].includes('2h15m'), `${name} line2 5h reset countdown`);
    assert.ok(rows[1].includes('wk 88%'), `${name} line2 gemini-weekly`);
    assert.ok(!rows[1].includes('35%'), `${name} line2 must not show 3p-5h for Gemini model`);
    assert.ok(rows[1].includes('feat/statusline-engine*') || rows[1].includes('*'), `${name} line2 dirty VCS`);
    assert.ok(rows[1].includes('CONFIRM!') || rows[1].includes('CONF!'), `${name} line2 confirmation badge`);
    assert.ok(rows[1].includes('2 sub') || rows[1].includes('sub:2'), `${name} line2 running subagents`);
    assert.ok(rows[1].includes('1 task') || rows[1].includes('bg:1'), `${name} line2 background tasks`);
    assert.ok(rows[1].includes('sandbox') || rows[1].includes('sbx'), `${name} line2 sandbox`);
    assert.ok(rows[1].includes('working') || rows[1].includes('work'), `${name} line2 agent state`);

    for (const row of out.split('\n')) {
      assert.ok(
        measureVisualWidth(row) <= 120,
        `${name} exceeded 120 cols: ${measureVisualWidth(row)}`,
      );
    }
  }
});

test('context window severity color-codes green (<65%), amber (65..84%), red (>=85%)', () => {
  const mk = (pct) =>
    buildStatuslineModel(
      makeFullPayload({
        context_window: {
          context_window_size: 1_048_576,
          used_percentage: pct,
          current_usage: {
            input_tokens: Math.round((pct / 100) * 512_000 * 0.2),
            cache_read_input_tokens: Math.round((pct / 100) * 512_000 * 0.8),
            cache_creation_input_tokens: 0,
            output_tokens: 500,
          },
        },
      }),
      { nowMs: FIXED_NOW_MS, noColor: false },
    );

  assert.equal(mk(0).context.level, 'green');
  assert.equal(mk(42).context.level, 'green');
  assert.equal(mk(64.9).context.level, 'green');
  assert.equal(mk(65).context.level, 'amber');
  assert.equal(mk(75).context.level, 'amber');
  assert.equal(mk(84).context.level, 'amber');
  assert.equal(mk(84.9).context.level, 'amber');
  assert.equal(mk(85).context.level, 'red');
  assert.equal(mk(98).context.level, 'red');

  // Verify rendered ANSI tones differ between green, amber, and red
  const rGreen = renderStatusline(
    makeFullPayload({ context_window: { context_window_size: 1_048_576, used_percentage: 40 } }),
    { noColor: false, style: 'pills', nowMs: FIXED_NOW_MS },
  );
  const rAmber = renderStatusline(
    makeFullPayload({ context_window: { context_window_size: 1_048_576, used_percentage: 72 } }),
    { noColor: false, style: 'pills', nowMs: FIXED_NOW_MS },
  );
  const rRed = renderStatusline(
    makeFullPayload({ context_window: { context_window_size: 1_048_576, used_percentage: 91 } }),
    { noColor: false, style: 'pills', nowMs: FIXED_NOW_MS },
  );

  assert.ok(rGreen.includes('\x1b[38;5;114m'));
  assert.ok(rAmber.includes('\x1b[48;5;58m'));
  assert.ok(rRed.includes('\x1b[48;5;52m'));
});

test('omits cache hit% when current_usage is null and respects AGY_CLI_AUTO_COMPACT_OVERRIDE', () => {
  const payload = makeFullPayload({
    context_window: {
      context_window_size: 1_048_576,
      used_percentage: 50,
      current_usage: null,
    },
  });

  const model = buildStatuslineModel(payload, {
    nowMs: FIXED_NOW_MS,
    env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K' },
  });

  assert.equal(model.cache.available, false);
  assert.equal(model.cache.hitPct, null);
  assert.equal(model.context.budgetTokens, 800_000);
  assert.equal(model.context.usedTokens, 400_000);

  const rendered = stripAnsi(
    renderStatusline(payload, {
      nowMs: FIXED_NOW_MS,
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K' },
      noColor: true,
    }),
  );
  assert.ok(!rendered.includes('Cache'));
  assert.ok(rendered.includes('400K/800K'));
});

// ---------------------------------------------------------------------------
// 3. Adaptive 1-Line vs 2-Line Switching & Strict Width Bounds
// ---------------------------------------------------------------------------

test('adaptive 1-line vs 2-line switching and strict visual-width cap across widths 40..120', () => {
  const widths = [40, 60, 79, 80, 100, 120];
  const payload = makeFullPayload({
    tool_confirmation_pending: true,
    vcs: { type: 'git', branch: 'feat/extremely-long-feature-branch-name-for-width-test', dirty: true },
  });

  for (const style of STATUSLINE_STYLES) {
    for (const lang of ['en', 'zh']) {
      for (const ascii of [false, true]) {
        for (const noColor of [false, true]) {
          for (const width of widths) {
            const out = renderStatusline(payload, {
              style,
              lang,
              ascii,
              noColor,
              width,
              lines: 'auto',
              nowMs: FIXED_NOW_MS,
            });
            const rows = out.split('\n');
            const expectedLines = width < 80 ? 1 : 2;
            assert.equal(
              rows.length,
              expectedLines,
              `auto lines mismatch (style=${style} lang=${lang} ascii=${ascii} width=${width})`,
            );
            for (const row of rows) {
              const vw = measureVisualWidth(row);
              assert.ok(
                vw > 0 && vw <= width,
                `visual width ${vw} > ${width} (style=${style} lang=${lang} ascii=${ascii} noColor=${noColor}): ${JSON.stringify(stripAnsi(row))}`,
              );
            }
          }
        }
      }
    }
  }

  // Explicit --lines overrides auto threshold
  const forcedOne = renderStatusline(payload, { width: 120, lines: 1, nowMs: FIXED_NOW_MS });
  assert.equal(forcedOne.split('\n').length, 1);
  assert.ok(measureVisualWidth(forcedOne) <= 120);

  const forcedTwo = renderStatusline(payload, { width: 60, lines: 2, nowMs: FIXED_NOW_MS });
  assert.equal(forcedTwo.split('\n').length, 2);
  for (const row of forcedTwo.split('\n')) {
    assert.ok(measureVisualWidth(row) <= 60);
  }

  // Ultra-narrow edge width (20 columns) never overflows
  const ultraNarrow = renderStatusline(payload, { width: 20, lines: 'auto', nowMs: FIXED_NOW_MS });
  assert.equal(ultraNarrow.split('\n').length, 1);
  assert.ok(measureVisualWidth(ultraNarrow) <= 20);
});

// ---------------------------------------------------------------------------
// 4. Strict ASCII Mode (`--ascii` & `AGY_CTX_ASCII=1`)
// ---------------------------------------------------------------------------

test('ASCII mode emits strictly printable ASCII (0x20..0x7E) after stripping ANSI', () => {
  const payload = makeFullPayload({
    tool_confirmation_pending: true,
    vcs: { type: 'git', branch: 'feat/中文-branch-🚀', dirty: true },
  });

  const STRICT_ASCII_RE = /^[\x20-\x7E\n]*$/;

  for (const style of STATUSLINE_STYLES) {
    for (const currency of ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'KRW']) {
      for (const lang of ['en', 'zh']) {
        for (const noColor of [false, true]) {
          const out = renderStatusline(payload, {
            style,
            currency,
            lang,
            noColor,
            ascii: true,
            width: 110,
            nowMs: FIXED_NOW_MS,
          });
          const stripped = stripAnsi(out);
          assert.match(
            stripped,
            STRICT_ASCII_RE,
            `Non-ASCII detected (style=${style} currency=${currency} lang=${lang} noColor=${noColor}): ${JSON.stringify(stripped)}`,
          );
          if (style === 'lines') {
            assert.ok(stripped.includes(' | '));
            assert.ok(!stripped.includes('│'));
          }
          if (style === 'pills' && noColor) {
            assert.ok(stripped.includes('<') && stripped.includes('>'));
          }
        }
      }
    }
  }

  // Environment variable AGY_CTX_ASCII=1 activates ASCII fallback automatically
  const envAsciiOut = renderStatusline(payload, {
    style: 'lines',
    currency: 'CNY',
    env: { AGY_CTX_ASCII: '1' },
    width: 100,
    nowMs: FIXED_NOW_MS,
  });
  const envStripped = stripAnsi(envAsciiOut);
  assert.match(envStripped, STRICT_ASCII_RE);
  assert.ok(envStripped.includes('CNY 3.04'));
});

// ---------------------------------------------------------------------------
// 5. Privacy Red Line (Text + JSON + Nested Fields)
// ---------------------------------------------------------------------------

test('privacy red line strips email, session_id, conversation_id, and transcript_path everywhere', async () => {
  const secrets = {
    email: 'synthetic.user@example.invalid',
    session_id: 'sess-secret-token-847291',
    conversation_id: '11111111-2222-4333-8444-555555556666',
    transcript_path: '/tmp/private-brain/11111111-2222-4333-8444-555555556666/transcript.jsonl',
  };

  const payload = makeFullPayload({
    ...secrets,
    account: {
      email: 'nested.user@example.invalid',
      sessionId: 'nested-sess-99999',
    },
    subagents: [
      {
        name: 'worker-1',
        role: 'runner',
        status: 'running',
        conversationId: '99999999-8888-4777-8666-555555554444',
        transcriptPath: '/tmp/private-brain/child-transcript.jsonl',
      },
    ],
  });

  // 1. parseStatuslineInput immediately removes sensitive fields (top-level & nested)
  const sanitized = parseStatuslineInput(JSON.stringify(payload));
  assert.equal('email' in sanitized, false);
  assert.equal('session_id' in sanitized, false);
  assert.equal('conversation_id' in sanitized, false);
  assert.equal('transcript_path' in sanitized, false);
  assert.equal('email' in (sanitized.account ?? {}), false);
  assert.equal('sessionId' in (sanitized.account ?? {}), false);
  assert.equal('conversationId' in sanitized.subagents[0], false);
  assert.equal('transcriptPath' in sanitized.subagents[0], false);

  const forbiddenValues = [
    ...Object.values(secrets),
    'nested.user@example.invalid',
    'nested-sess-99999',
    '99999999-8888-4777-8666-555555554444',
    'child-transcript.jsonl',
  ];

  // 2. Rendered text across all styles never contains any secret
  for (const style of STATUSLINE_STYLES) {
    const rendered = renderStatusline(payload, { style, width: 120, nowMs: FIXED_NOW_MS });
    for (const secret of forbiddenValues) {
      assert.ok(!rendered.includes(secret), `Secret leaked in ${style} text: ${secret}`);
    }
  }

  // 3. Structured model and `--json` CLI output never contain any secret or sensitive keys
  const stdoutJson = makeStdoutCollector();
  const exitCode = await runStatuslineCli(
    { json: true, width: 120, nowMs: FIXED_NOW_MS },
    { stdin: JSON.stringify(payload), stdout: stdoutJson, env: {} },
  );
  assert.equal(exitCode, 0);

  const jsonOutput = stdoutJson.output;
  for (const secret of forbiddenValues) {
    assert.ok(!jsonOutput.includes(secret), `Secret leaked in --json output: ${secret}`);
  }
  assert.ok(!jsonOutput.includes('session_id'));
  assert.ok(!jsonOutput.includes('conversation_id'));
  assert.ok(!jsonOutput.includes('transcript_path'));
  assert.ok(!jsonOutput.includes('"email"'));

  const parsedModel = JSON.parse(jsonOutput);
  assert.deepEqual(Object.keys(parsedModel).sort(), [
    'activity',
    'cache',
    'context',
    'cost',
    'meta',
    'model',
    'quota',
    'vcs',
  ]);
});

// ---------------------------------------------------------------------------
// 6. Empty, Partial, Null, and Malformed Stdin Resilience
// ---------------------------------------------------------------------------

test('never throws and always exits 0 on empty, null, partial, weird, or malformed stdin', async () => {
  const inputs = [
    '',
    '   \n\t  ',
    'null',
    '[]',
    '42',
    '"just a string"',
    '{not valid json!!!',
    '{"model": null, "context_window": null, "cost": null, "quota": null, "vcs": null, "subagents": null}',
    JSON.stringify({
      model: 'bad-type',
      context_window: { used_percentage: 'NaN', context_window_size: -100, current_usage: [] },
      cost: { total_usd: -5 },
      quota: { 'gemini-5h': 'broken' },
      vcs: 123,
      subagents: 'none',
      terminal_width: -20,
    }),
    JSON.stringify({ model: { id: 'gemini-4-carbon-medium' } }), // minimal partial snapshot
  ];

  for (const raw of inputs) {
    const parsed = parseStatuslineInput(raw);
    assert.equal(typeof parsed, 'object');
    assert.ok(parsed !== null && !Array.isArray(parsed));

    const rendered = renderStatusline(raw, { width: 80, noColor: true, nowMs: FIXED_NOW_MS });
    assert.equal(typeof rendered, 'string');
    assert.ok(rendered.length > 0);
    for (const row of rendered.split('\n')) {
      assert.ok(measureVisualWidth(row) <= 80);
    }

    const stdout = makeStdoutCollector();
    const code = await runStatuslineCli(
      { width: 80, noColor: true, nowMs: FIXED_NOW_MS },
      { stdin: raw, stdout, env: {} },
    );
    assert.equal(code, 0);
    assert.ok(stdout.output.endsWith('\n'));
  }

  // Test real Readable stream chunked input & errored stream
  const stream = new PassThrough();
  const stdoutStream = makeStdoutCollector();
  const pending = runStatuslineCli(
    { width: 90, noColor: true, nowMs: FIXED_NOW_MS },
    { stdin: stream, stdout: stdoutStream, env: {} },
  );
  const encoded = JSON.stringify(makeFullPayload());
  stream.write(encoded.slice(0, 40));
  stream.end(encoded.slice(40));
  assert.equal(await pending, 0);
  assert.ok(stdoutStream.output.includes('Gemini Neon (High)'));

  const brokenStream = new EventEmitter();
  const stdoutBroken = makeStdoutCollector();
  const brokenPromise = runStatuslineCli(
    { width: 60, noColor: true, nowMs: FIXED_NOW_MS },
    { stdin: brokenStream, stdout: stdoutBroken, env: {} },
  );
  queueMicrotask(() => brokenStream.emit('error', new Error('EPIPE synthetic')));
  assert.equal(await brokenPromise, 0);
  assert.ok(stdoutBroken.output.length > 0);
});

// ---------------------------------------------------------------------------
// 7. Bilingual EN/ZH, NO_COLOR, and Currency Conversion
// ---------------------------------------------------------------------------

test('supports bilingual zh labels, NO_COLOR, and multi-currency conversion', () => {
  const payload = makeFullPayload({
    cost: { total_usd: 1.0, estimated: true },
    tool_confirmation_pending: true,
  });

  // Chinese + CNY + NO_COLOR via env
  const zhOut = renderStatusline(payload, {
    style: 'classic',
    lang: 'zh',
    currency: 'CNY',
    width: 120,
    env: { NO_COLOR: '1' },
    nowMs: FIXED_NOW_MS,
  });

  // NO_COLOR guarantees zero ANSI codes
  assert.equal(zhOut, stripAnsi(zhOut));
  assert.ok(zhOut.includes('上下文'));
  assert.ok(zhOut.includes('缓存 84%'));
  assert.ok(zhOut.includes('~¥7.25'));
  assert.ok(zhOut.includes('规划'));
  assert.ok(zhOut.includes('配额'));
  assert.ok(zhOut.includes('2小时15分'));
  assert.ok(zhOut.includes('待确认!'));
  assert.ok(zhOut.includes('2子代理'));
  assert.ok(zhOut.includes('1任务') || zhOut.includes('任:1'));
  assert.ok(zhOut.includes('沙箱'));
  assert.ok(zhOut.includes('运行中'));

  for (const row of zhOut.split('\n')) {
    assert.ok(measureVisualWidth(row) <= 120);
  }

  // Wider ZH layout renders unabbreviated labels
  const zhWide = renderStatusline(payload, {
    style: 'classic',
    lang: 'zh',
    currency: 'CNY',
    width: 140,
    noColor: true,
    nowMs: FIXED_NOW_MS,
  });
  assert.ok(zhWide.includes('1任务'));
  assert.ok(zhWide.includes('沙箱:离线'));
  for (const row of zhWide.split('\n')) {
    assert.ok(measureVisualWidth(row) <= 140);
  }

  // Pills + NO_COLOR renders bordered badges without ANSI
  const pillsNoColor = renderStatusline(payload, {
    style: 'pills',
    noColor: true,
    width: 110,
    nowMs: FIXED_NOW_MS,
  });
  assert.equal(pillsNoColor, stripAnsi(pillsNoColor));
  assert.ok(pillsNoColor.includes('‹') && pillsNoColor.includes('›'));

  // Currency conversion check: EUR & JPY (0 decimals) & custom FX rate
  const eurModel = buildStatuslineModel(payload, { currency: 'EUR', nowMs: FIXED_NOW_MS });
  assert.equal(eurModel.cost.formatted, '~€0.92');

  const jpyModel = buildStatuslineModel(payload, { currency: 'JPY', nowMs: FIXED_NOW_MS });
  assert.equal(jpyModel.cost.formatted, '~¥155');

  const customModel = buildStatuslineModel(payload, {
    currency: 'CNY',
    customRates: { CNY: 8.0 },
    nowMs: FIXED_NOW_MS,
  });
  assert.equal(customModel.cost.formatted, '~¥8.00');
});

// ---------------------------------------------------------------------------
// 8. Quota Pool Matching & Expired / Disabled Bucket Filtering
// ---------------------------------------------------------------------------

test('matches active model quota pool and skips disabled or expired buckets', () => {
  // 1. Claude model selects 3p pool only
  const claudePayload = makeFullPayload({
    model: {
      id: 'claude-opus-5-5-high',
      display_name: 'Claude Opus 5.5 (High)',
      effort: 'high',
    },
  });
  const claudeModel = buildStatuslineModel(claudePayload, { nowMs: FIXED_NOW_MS });
  assert.equal(claudeModel.model.quotaPool, '3p');
  assert.equal(claudeModel.quota.pool, '3p');
  assert.deepEqual(
    claudeModel.quota.buckets.map((b) => b.id),
    ['3p-5h', '3p-weekly'],
  );

  // 2. Disabled 5h bucket + expired weekly bucket + expired by reset_in_seconds <= 0
  const filteredPayload = makeFullPayload({
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.1,
        reset_time: new Date(FIXED_NOW_MS + 3_600_000).toISOString(),
        disabled: true, // MUST be skipped
      },
      'gemini-weekly': {
        remaining_fraction: 0.64,
        reset_time: new Date(FIXED_NOW_MS + 86_400_000).toISOString(), // 1d active
      },
      '3p-5h': {
        remaining_fraction: 0.9,
        reset_time: new Date(FIXED_NOW_MS - 60_000).toISOString(), // expired
      },
    },
  });

  const filteredModel = buildStatuslineModel(filteredPayload, { nowMs: FIXED_NOW_MS });
  assert.equal(filteredModel.quota.buckets.length, 1);
  assert.equal(filteredModel.quota.primary.id, 'gemini-weekly');
  assert.equal(filteredModel.quota.primary.remainingPct, 64);
  assert.equal(filteredModel.quota.skippedCount, 2);

  const renderedFiltered = stripAnsi(
    renderStatusline(filteredPayload, { width: 120, noColor: true, nowMs: FIXED_NOW_MS }),
  );
  assert.ok(renderedFiltered.includes('wk 64%'));
  assert.ok(!renderedFiltered.includes('5h 10%'));

  // 3. When ALL active-pool buckets are expired or disabled, do NOT fall back to the other pool
  const allExpiredPayload = makeFullPayload({
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.2,
        reset_time: new Date(FIXED_NOW_MS - 1_000).toISOString(), // expired via reset_time
      },
      'gemini-weekly': {
        remaining_fraction: 0.5,
        reset_in_seconds: 0, // expired via reset_in_seconds <= 0
      },
      '3p-5h': {
        remaining_fraction: 0.95,
        reset_time: new Date(FIXED_NOW_MS + 7_200_000).toISOString(), // active but wrong pool
      },
    },
  });

  const allExpiredModel = buildStatuslineModel(allExpiredPayload, { nowMs: FIXED_NOW_MS });
  assert.equal(allExpiredModel.quota.pool, 'gemini');
  assert.equal(allExpiredModel.quota.buckets.length, 0);
  assert.equal(allExpiredModel.quota.primary, null);
  assert.equal(allExpiredModel.quota.skippedCount, 2);

  const renderedExpired = stripAnsi(
    renderStatusline(allExpiredPayload, { width: 120, noColor: true, nowMs: FIXED_NOW_MS }),
  );
  assert.ok(!renderedExpired.includes('95%'));
  assert.ok(!renderedExpired.includes('Quota'));
});

// ---------------------------------------------------------------------------
// 9. `--live` Fallback Mode with Synthetic Factory Fixture
// ---------------------------------------------------------------------------

test('--live mode falls back to loadSessionSnapshot when stdin is TTY/empty without leaking PII', async () => {
  const tempRoot = createTempDir('agy-ctx-statusline-live-');
  try {
    const fixture = createSyntheticAppDataDir(tempRoot, { includeDesktop: false });

    // Run `--live --json` with a simulated TTY stdin (empty)
    const stdoutJson = makeStdoutCollector(110);
    const codeJson = await runStatuslineCli(
      {
        live: true,
        json: true,
        dataDirs: [fixture.cliDir],
        conversationId: fixture.parentConversation.conversationId,
        nowMs: FIXED_NOW_MS,
      },
      {
        stdin: { isTTY: true },
        stdout: stdoutJson,
        env: {},
      },
    );

    assert.equal(codeJson, 0);
    const jsonText = stdoutJson.output;
    // Privacy red line in --live mode: never expose conversationId or filesystem paths
    assert.ok(!jsonText.includes(fixture.parentConversation.conversationId));
    assert.ok(!jsonText.includes(fixture.parentConversation.dbPath));
    assert.ok(!jsonText.includes(fixture.parentConversation.transcriptPath));
    assert.ok(!jsonText.includes(tempRoot));

    const liveModel = JSON.parse(jsonText);
    assert.equal(liveModel.meta.source, 'live');
    assert.equal(liveModel.meta.hasPayload, true);
    assert.equal(liveModel.model.id, 'gemini-4-neon-high');
    assert.equal(liveModel.context.budgetTokens, 512_000);
    assert.ok(liveModel.context.usedPct >= 0);
    assert.equal(liveModel.cost.available, true);
    assert.equal(liveModel.vcs.branch, 'main');

    // Run `--live` text mode across styles
    const stdoutText = makeStdoutCollector(100);
    const codeText = await runStatuslineCli(
      {
        live: true,
        style: 'lines',
        dataDirs: [fixture.cliDir],
        conversationId: fixture.parentConversation.conversationId,
        noColor: true,
        nowMs: FIXED_NOW_MS,
      },
      {
        stdin: '',
        stdout: stdoutText,
        env: {},
      },
    );
    assert.equal(codeText, 0);
    const plain = stdoutText.output.trimEnd();
    assert.ok(plain.includes('Gemini Neon (High)'));
    assert.ok(!plain.includes(fixture.parentConversation.conversationId));
    for (const row of plain.split('\n')) {
      assert.ok(measureVisualWidth(row) <= 100);
    }

    // When valid stdin IS provided, stdin takes priority over `--live`
    const stdoutPiped = makeStdoutCollector();
    const codePiped = await runStatuslineCli(
      {
        live: true,
        json: true,
        dataDirs: [fixture.cliDir],
        nowMs: FIXED_NOW_MS,
      },
      {
        stdin: JSON.stringify(
          makeFullPayload({
            model: { id: 'claude-sonnet-5-5-medium', display_name: 'Claude Sonnet 5.5 (Medium)' },
          }),
        ),
        stdout: stdoutPiped,
        env: {},
      },
    );
    assert.equal(codePiped, 0);
    const pipedModel = JSON.parse(stdoutPiped.output);
    assert.equal(pipedModel.meta.source, 'stdin');
    assert.equal(pipedModel.model.id, 'claude-sonnet-5-5-medium');
  } finally {
    removeTempDir(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// 10. Fast Pure-Stdin Render Performance Budget
// ---------------------------------------------------------------------------

test('pure stdin render executes well within 30ms performance budget', () => {
  const raw = JSON.stringify(makeFullPayload({ tool_confirmation_pending: true }));
  const t0 = performance.now();
  const out = renderStatusline(raw, { style: 'pills', width: 120, nowMs: FIXED_NOW_MS });
  const elapsedMs = performance.now() - t0;

  assert.ok(out.length > 0);
  assert.ok(elapsedMs < 30, `Pure stdin render took ${elapsedMs.toFixed(2)}ms (expected < 30ms)`);
});
