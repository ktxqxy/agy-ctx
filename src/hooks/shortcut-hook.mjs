#!/usr/bin/env node
/**
 * @fileoverview Antigravity PreInvocation hook bundled with `agy-ctx`:
 *   1. Fast-path `{}` exit for normal prompts BEFORE loading telemetry modules.
 *   2. 0-Token `!ctx` / `!ctx detail` / `!ctx <id>` / `!ctx m` / `!ctx help` shortcuts.
 *   3. `!ctx coach` on-demand Context Expert diagnosis + handoff/compact prompt.
 *   4. Mid-turn non-terminating soft-brake if a runaway tool loop crosses >= 85%.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DETAIL_FLAGS = new Set(['detail', 'details', 'full', 'd', '-d', '--detail']);
const HELP_FLAGS = new Set(['help', 'h', '?', '-h', '--help']);
const MOBILE_FLAGS = new Set(['m', 'mobile', 'ios', 'plain']);
const COACH_FLAGS = new Set(['coach', 'expert', 'check', 'review', '体检', '专家', '护航']);
const HANDOFF_FLAGS = new Set(['handoff', 'new', 'switch', '交接', '换窗', '切窗']);
const IMMEDIATE_FLAGS = new Set(['go', 'now', 'run', 'auto', '立即', '执行']);
const IMMEDIATE_HANDOFF_SINGLE = new Set(['立即交接', '立刻交接']);

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = path.resolve(THIS_DIR, '..', '..', 'bin', 'agy-ctx.mjs');

function unwrapUserInput(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  const wrapped = text.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/i);
  if (wrapped) {
    text = wrapped[1].trim();
  }
  return text;
}

/**
 * Parse `!ctx` / `！ctx` command. Returns null if not an exact trigger command.
 */
export function parseCtxCommand(rawInput) {
  const text = unwrapUserInput(rawInput);
  if (!text) return null;

  const match = text.match(/^[!！]ctx(?:\s+([\s\S]+))?$/i);
  if (!match) return null;

  const rest = (match[1] || '').trim();
  if (!rest) {
    return { mode: 'compact', mobile: false, sessionQuery: null };
  }

  const parts = rest.split(/\s+/).filter(Boolean);
  let mode = 'compact';
  let mobile = false;
  let immediate = false;
  let sessionQuery = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (HELP_FLAGS.has(lower)) {
      return { mode: 'help', mobile: false, sessionQuery: null };
    }
    if (IMMEDIATE_HANDOFF_SINGLE.has(lower)) {
      mode = 'handoff';
      immediate = true;
      continue;
    }
    if (HANDOFF_FLAGS.has(lower)) {
      mode = 'handoff';
      continue;
    }
    if (IMMEDIATE_FLAGS.has(lower) && mode === 'handoff') {
      immediate = true;
      continue;
    }
    if (COACH_FLAGS.has(lower)) {
      if (mode !== 'handoff') mode = 'coach';
      continue;
    }
    if (DETAIL_FLAGS.has(lower)) {
      if (mode !== 'coach' && mode !== 'handoff') mode = 'detail';
      continue;
    }
    if (MOBILE_FLAGS.has(lower)) {
      mobile = true;
      continue;
    }
    if (!sessionQuery && /^[0-9a-f-]{6,64}$/i.test(part)) {
      sessionQuery = part;
      continue;
    }
    return null;
  }

  return mode === 'handoff'
    ? { mode, mobile, immediate, sessionQuery }
    : { mode, mobile, sessionQuery };
}

function buildTerminateMarkdownResponse(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function buildTerminateErrorMessageResponse(plainText) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: plainText,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function buildSystemInjectResponse(systemText) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemText,
        },
      },
    ],
  };
}

export async function handleShortcutPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return {};

  const invocationNum = Number(payload.invocationNum ?? 0);
  const env = options.env ?? process.env;
  const discoveryOpts = options.discoveryOpts ?? {};

  // ---- Branch 1: Start of user turn (invocationNum === 0) ----
  if (invocationNum === 0) {
    const cmd = parseCtxCommand(payload.lastUserInput);
    if (!cmd) return {};

    const gov = await import('./governor-core.mjs');

    if (cmd.mode === 'help') {
      const md = gov.renderHelpMarkdown();
      return cmd.mobile
        ? buildTerminateErrorMessageResponse(md.replace(/[#`*>]/g, '').trim())
        : buildTerminateMarkdownResponse(md);
    }

    const { resolved, snapshot } = await gov.loadSnapshotForHook(
      payload,
      cmd.sessionQuery,
      discoveryOpts,
    );

    if (resolved.error) {
      return cmd.mobile
        ? buildTerminateErrorMessageResponse(`未找到目标会话：${resolved.error.replace(/`/g, '')}`)
        : buildTerminateMarkdownResponse(`### ⚠️ 未找到目标会话\n${resolved.error}`);
    }

    if (cmd.mode === 'coach' || cmd.mode === 'handoff') {
      const config = gov.loadGovernorConfig(env);
      const assessment = gov.assessContextHealth(snapshot, config);
      const state = gov.readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
      state.lastCoachTurns = assessment.metrics?.turns ?? 0;
      state.lastCoachAtMs = Date.now();
      gov.writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, state);

      if (cmd.mode === 'handoff') {
        return buildSystemInjectResponse(
          gov.buildHandoffDirective(assessment, {
            immediate: cmd.immediate,
            config,
            payload,
            env,
            cliBinPath: CLI_BIN_PATH,
          }),
        );
      }

      return buildSystemInjectResponse(
        gov.buildCoachDirective(assessment, { manual: true, config, payload }),
      );
    }

    if (cmd.mobile) {
      const plain = gov.renderCardPlainText(snapshot, cmd.mode, resolved.isCrossSession);
      return buildTerminateErrorMessageResponse(plain);
    }

    const markdown = gov.renderCardMarkdown(snapshot, cmd.mode, resolved.isCrossSession);
    return buildTerminateMarkdownResponse(markdown);
  }

  // ---- Branch 2: Mid-turn soft-brake for runaway tool loops (invocationNum >= 1) ----
  if (
    payload.rootConversationId &&
    payload.conversationId &&
    payload.rootConversationId !== payload.conversationId
  ) {
    return {};
  }

  // Fast stride check before importing governor-core
  const strideEnv = Number(env?.AGY_CTX_SOFT_BRAKE_STRIDE ?? 4);
  const quickStride = Number.isFinite(strideEnv) && strideEnv >= 1 ? Math.floor(strideEnv) : 4;
  if (invocationNum < quickStride || invocationNum % quickStride !== 0) {
    return {};
  }

  const gov = await import('./governor-core.mjs');
  const config = gov.loadGovernorConfig(env);
  const state = gov.readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
  if (state.lastSoftBrakeTriggered) {
    return {};
  }

  const { snapshot } = await gov.loadSnapshotForHook(payload, null, discoveryOpts);
  const ctx = snapshot?.context;
  if (!ctx || !Number.isFinite(ctx.usedPct) || ctx.usedPct < config.softBrakePct) {
    return {};
  }

  state.lastSoftBrakeTriggered = true;
  state.lastSoftBrakeAtMs = Date.now();
  gov.writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, state);

  return buildSystemInjectResponse(
    `[上下文护航 · 红线柔和刹车] 当前上下文水位已达 ${ctx.usedPct.toFixed(1)}%（${gov.fmtTok(ctx.usedTokens)} / ${gov.fmtTok(ctx.effectiveBudgetTokens)}），逼近自动压缩上限。请完成当前最小原子步骤后立刻收敛收口、避免继续读取大文件或输出冗长日志，待本轮结束后再向用户给出交接或压缩建议。`,
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }
    const payload = JSON.parse(raw);
    const result = await handleShortcutPayload(payload);
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write('{}');
  }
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
  main();
}
