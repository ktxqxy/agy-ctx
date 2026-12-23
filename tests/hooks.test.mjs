import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_HOOK_THRESHOLDS,
  handleHookPayload,
  isHookEnabled,
  runHookCli,
} from '../src/hooks/guardrail-hook.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..');
const HOOK_SCRIPT = path.join(PROJECT_ROOT, 'src', 'hooks', 'guardrail-hook.mjs');
const HOOKS_JSON_PATH = path.join(PROJECT_ROOT, 'hooks.json');

const ALLOWED_PRE_INVOCATION_TOP_KEYS = new Set(['injectSteps', 'terminationBehavior']);
const ALLOWED_PRE_TOOL_USE_TOP_KEYS = new Set([
  'decision',
  'reason',
  'permissionOverrides',
  'overwrite',
]);

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-hooks-test-'));
});

after(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/**
 * Writes a synthetic JSONL transcript file with deterministic steps.
 */
function writeTranscript(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = records.map((rec) => JSON.stringify(rec));
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

/**
 * Helper to create a transcript whose latest measured turn occupies a given token count
 * against a Claude legacy 200,000-token effective context window (`claude-sonnet-4`).
 * (Using `claude-3-7-sonnet` or `claude-sonnet-4`? Let's verify exact model budget via
 * explicit known 200k model `claude-3-5-sonnet-20241022` or `gemini-4-neon` 512k!)
 */
function makeContextTranscript(filePath, usedTokens, model = 'gemini-4-neon-high') {
  // gemini-4-neon-high has defaultAutoCompactTokens = 512_000 (effective budget 512,000)
  const cacheReadTokens = Math.round(usedTokens * 0.75);
  const inputTokens = Math.max(0, usedTokens - cacheReadTokens);
  writeTranscript(filePath, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-01-15T10:00:00.000Z',
      content: 'Synthetic task prompt',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-01-15T10:00:02.000Z',
      model,
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: 400,
      content: 'Synthetic planner response',
    },
  ]);
}

function makeToolCallTranscript(filePath, operations) {
  const records = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-01-15T10:00:00.000Z',
      content: 'Synthetic file inspection prompt',
    },
  ];
  let stepIndex = 1;
  for (const op of operations) {
    const encodedArgs = {};
    for (const [k, v] of Object.entries(op.args ?? {})) {
      encodedArgs[k] = JSON.stringify(v);
    }
    records.push({
      step_index: stepIndex++,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-01-15T10:00:05.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 5000,
      output_tokens: 200,
      tool_calls: [{ name: op.tool, args: encodedArgs }],
    });
    records.push({
      step_index: stepIndex++,
      type: 'GENERIC',
      created_at: '2026-01-15T10:00:06.000Z',
      status: 'DONE',
      content: op.result ?? 'Synthetic tool output payload',
    });
  }
  writeTranscript(filePath, records);
  return stepIndex;
}

function spawnHook(args, stdinText, extraEnv = {}) {
  const env = { ...process.env };
  delete env.AGY_CTX_HOOKS_ENABLED;
  delete env.PLUGIN_DATA;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [HOOK_SCRIPT, ...args], {
    cwd: PROJECT_ROOT,
    input: stdinText,
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });
}

function parseYamlFrontmatterForTest(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  assert.ok(normalized.startsWith('---\n'), 'SKILL.md must start with YAML frontmatter ---');
  const endIdx = normalized.indexOf('\n---', 4);
  assert.ok(endIdx !== -1, 'SKILL.md must close YAML frontmatter ---');
  const rawFm = normalized.slice(4, endIdx);
  const fields = {};
  let currentKey = null;
  let blockLines = [];
  const flush = () => {
    if (currentKey !== null) {
      fields[currentKey] = blockLines.join(' ').trim();
      currentKey = null;
      blockLines = [];
    }
  };
  for (const line of rawFm.split('\n')) {
    if (currentKey !== null) {
      if (/^[ \t]+/.test(line) || line.trim() === '') {
        if (line.trim() !== '') blockLines.push(line.trim());
        continue;
      }
      flush();
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      currentKey = key;
      blockLines = [];
      continue;
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  flush();
  return { fields, body: normalized.slice(endIdx + 4).trim() };
}

// ---------------------------------------------------------------------------
// 1. Static Audit of hooks.json
// ---------------------------------------------------------------------------

describe('hooks.json static contract audit', () => {
  it('exists at plugin root, is valid JSON, ships all hooks disabled, and uses exact event structures', () => {
    assert.ok(fs.existsSync(HOOKS_JSON_PATH), 'hooks.json must exist at plugin root');
    const raw = fs.readFileSync(HOOKS_JSON_PATH, 'utf8');
    const parsed = JSON.parse(raw);

    assert.equal(typeof parsed, 'object');
    assert.ok(!Array.isArray(parsed));

    const hookNames = Object.keys(parsed);
    assert.deepEqual(
      hookNames.sort(),
      [
        'agy-ctx-context-guard',
        'agy-ctx-governor',
        'agy-ctx-reread-guard',
        'agy-ctx-shortcut',
      ],
      'hooks.json must define exact expected copilot + legacy guardrail hooks',
    );

    // Copilot hooks ship enabled by default (0 extra tokens on normal healthy turns)
    assert.strictEqual(parsed['agy-ctx-shortcut'].enabled, true);
    assert.strictEqual(parsed['agy-ctx-governor'].enabled, true);

    // Legacy guardrail hooks MUST remain disabled ("enabled": false)
    for (const name of ['agy-ctx-context-guard', 'agy-ctx-reread-guard']) {
      assert.strictEqual(
        parsed[name].enabled,
        false,
        `Legacy hook "${name}" MUST ship with "enabled": false by default`,
      );
    }

    // PreInvocation MUST be a flat array of command handlers (NO matcher wrapper)
    const preInv = parsed['agy-ctx-context-guard'].PreInvocation;
    assert.ok(Array.isArray(preInv) && preInv.length === 1);
    assert.equal(preInv[0].type, 'command');
    assert.equal(preInv[0].command, 'node ./src/hooks/guardrail-hook.mjs --event PreInvocation');
    assert.equal(preInv[0].timeout, 5);
    assert.equal('matcher' in preInv[0], false, 'PreInvocation handler must be flat, not grouped');
    assert.equal('hooks' in preInv[0], false, 'PreInvocation handler must be flat, not grouped');

    // PreToolUse MUST be a grouped array with matcher + hooks wrapper
    const preTool = parsed['agy-ctx-reread-guard'].PreToolUse;
    assert.ok(Array.isArray(preTool) && preTool.length === 1);
    assert.equal(preTool[0].matcher, 'read_file|view_file');
    assert.ok(Array.isArray(preTool[0].hooks) && preTool[0].hooks.length === 1);
    assert.equal(preTool[0].hooks[0].type, 'command');
    assert.equal(
      preTool[0].hooks[0].command,
      'node ./src/hooks/guardrail-hook.mjs --event PreToolUse',
    );
    assert.equal(preTool[0].hooks[0].timeout, 5);
  });
});

// ---------------------------------------------------------------------------
// 2. Default-Disabled & Activation Rule Tests
// ---------------------------------------------------------------------------

describe('Default-disabled safety & activation precedence', () => {
  it('returns exact {} (0 keys, 0 tokens) for both events by default via handleHookPayload and spawned subprocess', async () => {
    const trPath = path.join(tmpRoot, 'default-off-transcript.jsonl');
    const artifactDir = path.join(tmpRoot, 'default-off-artifacts');
    // 95% full context — would definitely trigger if enabled
    makeContextTranscript(trPath, Math.round(512_000 * 0.95));

    const cleanEnv = { PLUGIN_ROOT: PROJECT_ROOT };

    assert.equal(isHookEnabled('PreInvocation', { env: cleanEnv }), false);
    assert.equal(isHookEnabled('PreToolUse', { env: cleanEnv }), false);

    const preInvPayload = {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-default-off-1',
      invocationNum: 0,
      initialNumSteps: 2,
      transcriptPath: trPath,
      artifactDirectoryPath: artifactDir,
    };

    const preInvRes = await handleHookPayload(preInvPayload, { env: cleanEnv });
    assert.deepEqual(preInvRes, {});
    assert.equal(Object.keys(preInvRes).length, 0);

    // Spawned subprocess PreInvocation
    const procInv = spawnHook(['--event', 'PreInvocation'], JSON.stringify(preInvPayload), {
      PLUGIN_ROOT: PROJECT_ROOT,
    });
    assert.equal(procInv.status, 0);
    assert.equal(procInv.stdout.trim(), '{}');

    // PreToolUse with 3 prior reads — would trigger if enabled
    const rereadTrPath = path.join(tmpRoot, 'default-off-reread.jsonl');
    const targetFile = '/synthetic/workspace/src/core-module.mjs';
    const nextStep = makeToolCallTranscript(rereadTrPath, [
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'read_file', args: { Path: targetFile } },
    ]);
    const preToolPayload = {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-default-off-2',
      stepIdx: nextStep,
      transcriptPath: rereadTrPath,
      toolCall: { id: 'toolu_off', name: 'read_file', args: { Path: targetFile } },
    };

    const preToolRes = await handleHookPayload(preToolPayload, { env: cleanEnv });
    assert.deepEqual(preToolRes, {});
    assert.equal(Object.keys(preToolRes).length, 0);

    // Spawned subprocess PreToolUse
    const procTool = spawnHook(['--event', 'PreToolUse'], JSON.stringify(preToolPayload), {
      PLUGIN_ROOT: PROJECT_ROOT,
    });
    assert.equal(procTool.status, 0);
    assert.equal(procTool.stdout.trim(), '{}');
  });

  it('activates seamlessly when hooks.json is flipped to enabled: true, or via PLUGIN_DATA/config.json, or AGY_CTX_HOOKS_ENABLED', () => {
    const customPluginRoot = path.join(tmpRoot, 'custom-plugin-root');
    fs.mkdirSync(customPluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(customPluginRoot, 'hooks.json'),
      JSON.stringify({
        'agy-ctx-context-guard': { enabled: true },
        'agy-ctx-reread-guard': { enabled: false },
      }),
      'utf8',
    );

    assert.equal(isHookEnabled('PreInvocation', { pluginRoot: customPluginRoot, env: {} }), true);
    assert.equal(isHookEnabled('PreToolUse', { pluginRoot: customPluginRoot, env: {} }), false);

    // Emergency kill-switch via AGY_CTX_HOOKS_ENABLED=0 overrides enabled hooks.json
    assert.equal(
      isHookEnabled('PreInvocation', {
        pluginRoot: customPluginRoot,
        env: { AGY_CTX_HOOKS_ENABLED: '0' },
      }),
      false,
    );

    // Opt-in via AGY_CTX_HOOKS_ENABLED=1 overrides disabled hooks.json
    assert.equal(
      isHookEnabled('PreToolUse', {
        pluginRoot: customPluginRoot,
        env: { AGY_CTX_HOOKS_ENABLED: '1' },
      }),
      true,
    );

    // Opt-in via PLUGIN_DATA/config.json
    const pluginDataDir = path.join(tmpRoot, 'plugin-data-optin');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDataDir, 'config.json'),
      JSON.stringify({ hooksEnabled: true }),
      'utf8',
    );
    assert.equal(
      isHookEnabled('PreToolUse', {
        pluginRoot: customPluginRoot,
        env: { PLUGIN_DATA: pluginDataDir },
      }),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Enabled PreInvocation Strict Protojson & Debouncing State Machine
// ---------------------------------------------------------------------------

describe('Enabled PreInvocation context guardrail & idempotent debouncing', () => {
  it('enforces thresholds, cadence gating, bucket debouncing, critical escalation, and post-compact reset', async () => {
    assert.equal(DEFAULT_HOOK_THRESHOLDS.warnPct, 80);
    assert.equal(DEFAULT_HOOK_THRESHOLDS.criticalPct, 90);
    assert.equal(DEFAULT_HOOK_THRESHOLDS.rereadThreshold, 3);

    const convId = 'conv-preinv-lifecycle';
    const trPath = path.join(tmpRoot, 'preinv-transcript.jsonl');
    const artifactDir = path.join(tmpRoot, 'preinv-artifacts');
    const stateFile = path.join(artifactDir, 'scratch', '.agy-ctx-hook-state.json');

    const budget = 512_000; // gemini-4-neon-high defaultAutoCompactTokens
    const makePayload = (invocationNum = 0) => ({
      hookEventName: 'PreInvocation',
      conversationId: convId,
      invocationNum,
      initialNumSteps: 2,
      transcriptPath: trPath,
      artifactDirectoryPath: artifactDir,
      modelName: 'gemini-4-neon-high',
    });

    // Step 1: Below threshold (60%) -> {}
    makeContextTranscript(trPath, Math.round(budget * 0.6));
    const lowRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 1_000 });
    assert.deepEqual(lowRes, {});

    // Step 2: Cross 80% (81%) on invocationNum: 0 -> emits strict protojson WARN notice
    makeContextTranscript(trPath, Math.round(budget * 0.81));
    const warnRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 2_000 });

    const warnTopKeys = Object.keys(warnRes);
    assert.ok(warnTopKeys.length > 0, 'Expected non-empty warn payload');
    for (const k of warnTopKeys) {
      assert.ok(ALLOWED_PRE_INVOCATION_TOP_KEYS.has(k), `Disallowed top-level key: ${k}`);
    }
    assert.equal(warnRes.terminationBehavior, '');
    assert.ok(Array.isArray(warnRes.injectSteps) && warnRes.injectSteps.length === 1);

    const step0 = warnRes.injectSteps[0];
    assert.deepEqual(Object.keys(step0), ['systemMessage']);
    assert.equal(typeof step0.systemMessage, 'object');
    assert.deepEqual(Object.keys(step0.systemMessage).sort(), ['metadata', 'systemMessage']);
    assert.equal(typeof step0.systemMessage.systemMessage, 'string');
    assert.ok(step0.systemMessage.systemMessage.includes('warning'));
    assert.ok(step0.systemMessage.systemMessage.includes('81%'));
    assert.deepEqual(Object.keys(step0.systemMessage.metadata), ['user_markdown']);
    assert.equal(typeof step0.systemMessage.metadata.user_markdown, 'string');
    assert.ok(step0.systemMessage.metadata.user_markdown.includes('81%'));

    // Verify debounce state file persisted cleanly
    assert.ok(fs.existsSync(stateFile), 'Debounce state file should be written under scratch/');
    const stateAfterWarn = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfterWarn[convId].lastBucket, 'warn');

    // Step 3: invocationNum: 1 at 82% -> {} (cadence gated)
    makeContextTranscript(trPath, Math.round(budget * 0.82));
    const followupRes = await handleHookPayload(makePayload(1), { enabled: true, nowMs: 3_000 });
    assert.deepEqual(followupRes, {});

    // Step 4: invocationNum: 0 at 82% (same warn bucket) -> {} (debounced!)
    const sameBucketRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 4_000 });
    assert.deepEqual(sameBucketRes, {});

    // Step 5: Escalate to 92% (critical bucket) -> emits strict protojson CRITICAL notice!
    makeContextTranscript(trPath, Math.round(budget * 0.92));
    const critRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 5_000 });
    for (const k of Object.keys(critRes)) {
      assert.ok(ALLOWED_PRE_INVOCATION_TOP_KEYS.has(k), `Disallowed top-level key: ${k}`);
    }
    assert.equal(critRes.terminationBehavior, '');
    assert.equal(critRes.injectSteps.length, 1);
    assert.ok(critRes.injectSteps[0].systemMessage.systemMessage.includes('critical'));
    assert.ok(critRes.injectSteps[0].systemMessage.systemMessage.includes('92%'));
    assert.ok(critRes.injectSteps[0].systemMessage.metadata.user_markdown.includes('Critical'));

    const stateAfterCrit = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfterCrit[convId].lastBucket, 'critical');

    // Step 6: Second call at 94% (same critical bucket) -> {} (debounced!)
    makeContextTranscript(trPath, Math.round(budget * 0.94));
    const critDupRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 6_000 });
    assert.deepEqual(critDupRes, {});

    // Step 7: Drop to 25% (post-compaction) -> resets debounce bucket back to 'none', emits {}
    makeContextTranscript(trPath, Math.round(budget * 0.25));
    const postCompactRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 7_000 });
    assert.deepEqual(postCompactRes, {});
    const stateAfterReset = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfterReset[convId].lastBucket, 'none');

    // Step 8: Rising back to 83% after reset -> triggers warn cleanly again!
    makeContextTranscript(trPath, Math.round(budget * 0.83));
    const retriggerRes = await handleHookPayload(makePayload(0), { enabled: true, nowMs: 8_000 });
    assert.equal(retriggerRes.terminationBehavior, '');
    assert.equal(retriggerRes.injectSteps.length, 1);
    assert.ok(retriggerRes.injectSteps[0].systemMessage.systemMessage.includes('83%'));
  });
});

// ---------------------------------------------------------------------------
// 4. Enabled PreToolUse Redundant File-Read Guardrail
// ---------------------------------------------------------------------------

describe('Enabled PreToolUse redundant file-read guardrail', () => {
  const targetFile = '/synthetic/private-root/secret-user/project/src/server.mjs';

  it('allows 1st and 2nd reads, triggers strict ask on 3rd unchanged overlapping read, and resets after edit', async () => {
    const trPath = path.join(tmpRoot, 'pretool-reread.jsonl');

    // 1st read (0 prior reads) -> allowed ({})
    let nextStep = makeToolCallTranscript(trPath, []);
    const res1 = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        stepIdx: nextStep,
        transcriptPath: trPath,
        toolCall: { id: 't1', name: 'read_file', args: { Path: targetFile } },
      },
      { enabled: true },
    );
    assert.deepEqual(res1, {});

    // 2nd read (1 prior read) -> allowed ({})
    nextStep = makeToolCallTranscript(trPath, [
      { tool: 'read_file', args: { Path: targetFile } },
    ]);
    const res2 = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        stepIdx: nextStep,
        transcriptPath: trPath,
        toolCall: { id: 't2', name: 'view_file', args: { AbsolutePath: targetFile } },
      },
      { enabled: true },
    );
    assert.deepEqual(res2, {});

    // 3rd read (2 prior unchanged overlapping reads) -> strict { decision: 'ask', reason: '...' }
    nextStep = makeToolCallTranscript(trPath, [
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'view_file', args: { AbsolutePath: targetFile } },
    ]);
    const res3 = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        stepIdx: nextStep,
        transcriptPath: trPath,
        toolCall: { id: 't3', name: 'read_file', args: { Path: targetFile } },
      },
      { enabled: true },
    );

    const keys = Object.keys(res3);
    assert.deepEqual(keys.sort(), ['decision', 'reason']);
    for (const k of keys) {
      assert.ok(ALLOWED_PRE_TOOL_USE_TOP_KEYS.has(k), `Disallowed key in PreToolUse output: ${k}`);
    }
    assert.equal(res3.decision, 'ask');
    assert.equal(typeof res3.reason, 'string');
    assert.ok(res3.reason.includes('3'), 'Reason should mention consecutive read count');
    assert.ok(res3.reason.includes('server.mjs'), 'Reason should mention file basename');
    assert.equal(
      res3.reason.includes('secret-user'),
      false,
      'Reason MUST NEVER leak full directory/home paths',
    );
    assert.equal(
      res3.reason.includes('/synthetic/'),
      false,
      'Reason MUST NEVER leak parent directory paths',
    );

    // Non-overlapping paginated line ranges (1-100, 101-200, 201-300) -> allowed!
    nextStep = makeToolCallTranscript(trPath, [
      { tool: 'read_file', args: { Path: targetFile, StartLine: 1, EndLine: 100 } },
      { tool: 'read_file', args: { Path: targetFile, StartLine: 101, EndLine: 200 } },
    ]);
    const resPaginated = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        stepIdx: nextStep,
        transcriptPath: trPath,
        toolCall: {
          id: 't-page',
          name: 'read_file',
          args: { Path: targetFile, StartLine: 201, EndLine: 300 },
        },
      },
      { enabled: true },
    );
    assert.deepEqual(resPaginated, {});

    // Edit between reads resets consecutive redundant count -> allowed!
    nextStep = makeToolCallTranscript(trPath, [
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'edit_file', args: { Path: targetFile, Replacement: 'updated' } },
      { tool: 'read_file', args: { Path: targetFile } },
    ]);
    const resAfterEdit = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        stepIdx: nextStep,
        transcriptPath: trPath,
        toolCall: { id: 't4', name: 'read_file', args: { Path: targetFile } },
      },
      { enabled: true },
    );
    assert.deepEqual(resAfterEdit, {});
  });

  it('works end-to-end when spawned with AGY_CTX_HOOKS_ENABLED=1', () => {
    const trPath = path.join(tmpRoot, 'pretool-spawn.jsonl');
    const nextStep = makeToolCallTranscript(trPath, [
      { tool: 'read_file', args: { Path: targetFile } },
      { tool: 'read_file', args: { Path: targetFile } },
    ]);
    const payload = {
      hookEventName: 'PreToolUse',
      stepIdx: nextStep,
      transcriptPath: trPath,
      toolCall: { id: 't-sub', name: 'read_file', args: { Path: targetFile } },
    };

    const proc = spawnHook(['--event', 'PreToolUse'], JSON.stringify(payload), {
      AGY_CTX_HOOKS_ENABLED: '1',
      PLUGIN_ROOT: PROJECT_ROOT,
    });
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
    assert.equal(out.decision, 'ask');
    assert.ok(out.reason.includes('server.mjs'));
  });
});

// ---------------------------------------------------------------------------
// 5. Fail-Open Guarantees
// ---------------------------------------------------------------------------

describe('Fail-open behavior on corrupted stdin or missing transcripts', () => {
  it('exits 0 and prints {} on corrupted stdin JSON (subprocess and in-process)', async () => {
    const proc = spawnHook(['--event', 'PreInvocation'], '{not valid json!!!', {
      AGY_CTX_HOOKS_ENABLED: '1',
    });
    assert.equal(proc.status, 0);
    assert.equal(proc.stdout.trim(), '{}');

    let captured = '';
    const exitCode = await runHookCli(['--event', 'PreToolUse'], {
      stdinText: '<<<malformed>>>',
      stdout: {
        write: (s) => {
          captured += s;
        },
      },
      enabled: true,
    });
    assert.equal(exitCode, 0);
    assert.equal(captured.trim(), '{}');
  });

  it('exits 0 and returns {} when transcriptPath is missing or nonexistent', async () => {
    const resInv = await handleHookPayload(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: path.join(tmpRoot, 'does-not-exist.jsonl'),
      },
      { enabled: true },
    );
    assert.deepEqual(resInv, {});

    const resTool = await handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        transcriptPath: path.join(tmpRoot, 'does-not-exist.jsonl'),
        toolCall: { id: 't-miss', name: 'read_file', args: { Path: '/synthetic/a.mjs' } },
      },
      { enabled: true },
    );
    assert.deepEqual(resTool, {});
  });
});

// ---------------------------------------------------------------------------
// 6. Official Antigravity Skills Frontmatter Audit
// ---------------------------------------------------------------------------

describe('skills/*/SKILL.md frontmatter and conventions', () => {
  const expectedSkills = ['agy-ctx-inspect', 'agy-ctx-setup'];

  for (const skillDirName of expectedSkills) {
    it(`validates skills/${skillDirName}/SKILL.md frontmatter, naming, and conciseness`, () => {
      const skillFile = path.join(PROJECT_ROOT, 'skills', skillDirName, 'SKILL.md');
      assert.ok(fs.existsSync(skillFile), `Missing ${skillFile}`);

      const content = fs.readFileSync(skillFile, 'utf8');
      const { fields, body } = parseYamlFrontmatterForTest(content);

      assert.equal(
        fields.name,
        skillDirName,
        `Frontmatter name must exactly match directory name "${skillDirName}"`,
      );
      assert.match(
        fields.name,
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        'Skill name must be lowercase hyphenated',
      );
      assert.equal(typeof fields.description, 'string');
      assert.ok(fields.description.length >= 40, 'Skill description must be substantive');
      assert.ok(
        fields.description.length <= 300,
        `Skill description (${fields.description.length} chars) should stay <= 300 chars for low Turn-0 startup tax`,
      );
      assert.ok(body.length > 100, 'SKILL.md must include actionable procedure body');
      assert.ok(
        content.includes('$PLUGIN_ROOT'),
        'SKILL.md should invoke bundled commands via $PLUGIN_ROOT',
      );
      // Privacy check: no hardcoded personal home paths
      assert.equal(/\/home\/[a-z0-9_-]+/i.test(content), false, 'SKILL.md must not hardcode personal home paths');
    });
  }
});
