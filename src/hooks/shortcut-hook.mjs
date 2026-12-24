#!/usr/bin/env node
/**
 * @fileoverview Antigravity PreInvocation hook bundled with `agy-ctx`:
 *   1. Fast-path `{}` exit for normal prompts BEFORE loading telemetry modules.
 *   2. 0-Token `!ctx` / `!ctx d` / `!ctx <id>` / `!ctx m` / `!ctx -h` shortcuts.
 *   3. 0-Token 3-tier Auto-Handoff controls: `!ctx auto [on|run|off|reset|project] [chain]`.
 *   4. On-demand `!ctx coach` (read-only diagnosis), `!ctx new` (draft handoff), `!ctx go` (immediate handoff).
 *   5. Mid-turn non-terminating soft-brake if a runaway tool loop crosses >= 85%.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HELP_FLAGS = new Set(['-h', '--help', 'help', '?']);
const DETAIL_FLAGS = new Set(['d', 'detail']);
const AUTO_ACTIONS = new Set(['on', 'run', 'off', 'reset']);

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
 * Parses the minimal, zero-bloat `!ctx` / `！ctx` command grammar.
 * Returns `null` if the input is not an exact `!ctx` command.
 *
 * Supported forms:
 *   - `!ctx` / `!ctx d` / `!ctx detail` / `!ctx <id> [d]`
 *   - `!ctx m ...` (mobile plain-text modifier for any 0-token command)
 *   - `!ctx coach` / `!ctx new` / `!ctx go`
 *   - `!ctx auto [on|run|off|reset] [chain]`
 *   - `!ctx auto project <on|run|off|reset> [chain]`
 *   - `!ctx -h` / `!ctx --help` / `!ctx help` / `!ctx ?` / `!ctx auto -h`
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

  const rawParts = rest.split(/\s+/).filter(Boolean);
  let mobile = false;
  const parts = [];
  for (const part of rawParts) {
    if (part.toLowerCase() === 'm') {
      mobile = true;
      continue;
    }
    parts.push(part);
  }

  if (parts.length === 0) {
    return { mode: 'compact', mobile, sessionQuery: null };
  }

  const first = parts[0].toLowerCase();

  // Top-level help: `!ctx -h`, `!ctx --help`, `!ctx help`, `!ctx ?`
  if (HELP_FLAGS.has(first)) {
    if (parts.length === 1) {
      return { mode: 'help', topic: null, mobile };
    }
    if (parts.length === 2 && parts[1].toLowerCase() === 'auto') {
      return { mode: 'help', topic: 'auto', mobile };
    }
    return null;
  }

  // `!ctx auto ...`
  if (first === 'auto') {
    const sub = parts.slice(1).map((p) => p.toLowerCase());
    if (sub.length === 0) {
      return { mode: 'auto', action: 'status', scope: 'session', chain: false, mobile };
    }
    if (sub.some((tok) => HELP_FLAGS.has(tok))) {
      return { mode: 'help', topic: 'auto', mobile };
    }

    let scope = 'session';
    let idx = 0;
    if (sub[0] === 'project') {
      scope = 'workspace';
      idx = 1;
    }

    const action = sub[idx];
    if (!action || !AUTO_ACTIONS.has(action)) {
      return null;
    }
    const trailing = sub.slice(idx + 1);
    let chain = false;
    if (trailing.length === 1 && trailing[0] === 'chain') {
      if (action !== 'on' && action !== 'run') return null;
      chain = true;
    } else if (trailing.length > 0) {
      return null;
    }
    return { mode: 'auto', action, scope, chain, mobile };
  }

  // Single-token LLM actions: `!ctx coach`, `!ctx new`, `!ctx go`
  if (first === 'coach' || first === 'new' || first === 'go') {
    if (parts.length > 1) return null;
    return { mode: first, mobile, sessionQuery: null };
  }

  // View commands: `!ctx d`, `!ctx detail`, `!ctx <id>`, `!ctx <id> d`
  let mode = 'compact';
  let sessionQuery = null;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (DETAIL_FLAGS.has(lower)) {
      mode = 'detail';
      continue;
    }
    if (!sessionQuery && /^[0-9a-f-]{6,64}$/i.test(part)) {
      sessionQuery = part;
      continue;
    }
    return null;
  }

  return { mode, mobile, sessionQuery };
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

function formatZeroTokenResponse(markdown, mobile, gov) {
  return mobile
    ? buildTerminateErrorMessageResponse(gov.markdownToPlainText(markdown))
    : buildTerminateMarkdownResponse(markdown);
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
      const md = gov.renderHelpMarkdown(cmd.topic || null);
      return formatZeroTokenResponse(md, cmd.mobile, gov);
    }

    if (cmd.mode === 'auto') {
      let config = gov.loadGovernorConfig(env);
      const state = gov.readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
      let actionNotice = null;

      if (cmd.action !== 'status') {
        if (cmd.scope === 'workspace') {
          const targetWs =
            (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
            payload.cwd ||
            null;
          const patch =
            cmd.action === 'reset'
              ? null
              : { mode: cmd.action, chain: cmd.chain };
          const res = gov.updateWorkspaceAutoOverride(targetWs, patch, env);
          if (!res.ok) {
            return formatZeroTokenResponse(`### ⚠️ 工作区自动交接设置失败\n${res.error}`, cmd.mobile, gov);
          }
          config = gov.loadGovernorConfig(env);
          actionNotice =
            cmd.action === 'reset'
              ? `已清除本工作区（\`${res.workspaceKey}\`）覆盖，恢复继承全局配置。`
              : `已更新本工作区（\`${res.workspaceKey}\`）覆盖为 \`${cmd.action}\`${cmd.chain ? ' + chain' : ''}（写入本机配置，零污染仓库）。`;
        } else {
          if (cmd.action === 'reset') {
            delete state.autoHandoff;
            actionNotice = '已清除本会话覆盖，恢复继承工作区 / 全局默认配置。';
          } else if (cmd.action === 'off') {
            state.autoHandoff = {
              mode: 'off',
              chain: false,
              hopsRemaining: 0,
              updatedAtMs: Date.now(),
            };
            actionNotice = '本会话已强制关闭全自动交接（压过工作区与全局配置）。';
          } else {
            const maxHops = config.handoff.maxChainHops;
            state.autoHandoff = {
              mode: cmd.action,
              chain: cmd.chain,
              hopsRemaining: cmd.chain ? maxHops : 0,
              chainExhausted: false,
              updatedAtMs: Date.now(),
            };
            // Re-arming explicitly clears any prior single-session lock
            state.autoHandoffDone = false;
            actionNotice =
              cmd.action === 'run'
                ? `本会话已开启「建好即自动续跑」（${cmd.chain ? `链式最多 ${maxHops} 棒` : '单棒'}）。`
                : `本会话已开启「静默建好待命」（${cmd.chain ? `链式最多 ${maxHops} 棒` : '单棒'}）。`;
          }
          gov.writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, state);
        }
      }

      const effectiveAuto = gov.resolveEffectiveAutoHandoff({
        config,
        state,
        workspacePaths: payload.workspacePaths,
        cwd: payload.cwd,
      });
      const md = gov.renderAutoStatusMarkdown(effectiveAuto, state, config, actionNotice);
      return formatZeroTokenResponse(md, cmd.mobile, gov);
    }

    const { resolved, snapshot } = await gov.loadSnapshotForHook(
      payload,
      cmd.sessionQuery,
      discoveryOpts,
    );

    if (resolved.error) {
      return formatZeroTokenResponse(`### ⚠️ 未找到目标会话\n${resolved.error}`, cmd.mobile, gov);
    }

    if (cmd.mode === 'coach' || cmd.mode === 'new' || cmd.mode === 'go') {
      const config = gov.loadGovernorConfig(env);
      const assessment = gov.assessContextHealth(snapshot, config);
      const state = gov.readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
      state.lastCoachTurns = assessment.metrics?.turns ?? 0;
      state.lastCoachAtMs = Date.now();
      gov.writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, state);

      if (cmd.mode === 'new' || cmd.mode === 'go') {
        return buildSystemInjectResponse(
          gov.buildHandoffDirective(assessment, {
            immediate: cmd.mode === 'go',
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

    const config = gov.loadGovernorConfig(env);
    const state = gov.readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
    const effectiveAuto = gov.resolveEffectiveAutoHandoff({
      config,
      state,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
    });

    if (cmd.mobile) {
      const plain = gov.renderCardPlainText(snapshot, cmd.mode, resolved.isCrossSession, {
        effectiveAuto,
      });
      return buildTerminateErrorMessageResponse(plain);
    }

    const markdown = gov.renderCardMarkdown(snapshot, cmd.mode, resolved.isCrossSession, {
      effectiveAuto,
    });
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
