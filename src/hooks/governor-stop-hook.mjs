#!/usr/bin/env node
/**
 * @fileoverview Antigravity Stop hook bundled with `agy-ctx`:
 * 0-Token 4-dimensional Context Governor sentinel (Balanced profile) +
 * 3-tier opt-in Auto-Handoff (`session > workspace > global`, default `off`).
 *
 * Concurrency & anti-loop invariants:
 *   1. Only runs on `terminationReason === "NO_TOOL_CALL"`.
 *   2. Only runs when `fullyIdle === true` (never interrupts running background tasks or subagents).
 *   3. Never fires when `continuationActive === true` or `executionNum > 0`.
 *   4. Only runs on root conversations (never inside child subagents).
 *   5. Skips if the user just ran `!ctx coach`, `!ctx new`, or `!ctx go` on the same turn.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assessContextHealth,
  buildAutoHandoffDirective,
  buildCoachDirective,
  loadGovernorConfig,
  loadSnapshotForHook,
  readGovernorState,
  resolveEffectiveAutoHandoff,
  shouldAutoExecuteHandoff,
  shouldAutoTriggerGovernor,
  writeGovernorState,
} from './governor-core.mjs';

const ALLOW = Object.freeze({ decision: 'allow' });
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = path.resolve(THIS_DIR, '..', '..', 'bin', 'agy-ctx.mjs');

export async function handleStopPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return ALLOW;

  if (payload.terminationReason !== 'NO_TOOL_CALL') {
    return ALLOW;
  }

  if (payload.fullyIdle !== true) {
    return ALLOW;
  }

  if (payload.continuationActive === true || Number(payload.executionNum ?? 0) > 0) {
    return ALLOW;
  }

  if (
    payload.rootConversationId &&
    payload.conversationId &&
    payload.rootConversationId !== payload.conversationId
  ) {
    return ALLOW;
  }

  if (
    typeof payload.lastUserInput === 'string' &&
    /^[!！]ctx\s+(coach|new|go)\b/i.test(payload.lastUserInput.trim())
  ) {
    return ALLOW;
  }

  const config = loadGovernorConfig(options.env ?? process.env);
  const { snapshot } = await loadSnapshotForHook(payload, null, options.discoveryOpts ?? {});

  const assessment = assessContextHealth(snapshot, config);
  const prevState = readGovernorState(payload.artifactDirectoryPath, payload.conversationId);
  const effectiveAuto = resolveEffectiveAutoHandoff({
    config,
    state: prevState,
    workspacePaths: payload.workspacePaths,
    cwd: payload.cwd,
  });

  // Auto-Handoff path (only on critical + prefer_new_chat/high-fill + anti-duplicate lock)
  if (shouldAutoExecuteHandoff(assessment, prevState, effectiveAuto, config)) {
    const nextState = {
      ...prevState,
      lastBucket: assessment.severity,
      lastTriggeredTurns: assessment.metrics?.turns ?? 0,
      lastTriggeredPct: assessment.metrics?.usedPct ?? 0,
      lastTriggeredAtMs: Date.now(),
      autoHandoffDone: true,
      autoHandoffTriggeredAtMs: Date.now(),
    };
    writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, nextState);
    return {
      decision: 'continue',
      reason: buildAutoHandoffDirective(assessment, {
        effectiveAuto,
        config,
        payload,
        cliBinPath: CLI_BIN_PATH,
      }),
    };
  }

  const { trigger, nextState } = shouldAutoTriggerGovernor(assessment, prevState, config);

  writeGovernorState(payload.artifactDirectoryPath, payload.conversationId, nextState);

  if (!trigger) {
    return ALLOW;
  }

  return {
    decision: 'continue',
    reason: buildCoachDirective(assessment, { manual: false, config, payload }),
  };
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
      process.stdout.write(JSON.stringify(ALLOW));
      return;
    }
    const payload = JSON.parse(raw);
    const result = await handleStopPayload(payload);
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write(JSON.stringify(ALLOW));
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
