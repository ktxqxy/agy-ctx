#!/usr/bin/env node
/**
 * @fileoverview Opt-in, zero-dependency, strictly protojson-compliant Antigravity
 * lifecycle guardrail hook (`PreInvocation` context budget guard & `PreToolUse`
 * redundant unchanged file-read guard).
 *
 * Safety invariants:
 * - Default OFF (`hooks.json` ships with `"enabled": false` -> 0 extra LLM tokens).
 * - Strictly read-only on `transcriptPath` (never opens host SQLite `.db` files).
 * - Strict protojson stdout contracts with ZERO unrecognized keys.
 * - Fail-open on any invalid stdin, missing file, or unexpected error (`{}` + exit 0).
 * - Never leaks personal paths, usernames, or raw transcript excerpts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeContext,
  extractFilePath,
  formatTokens,
  readTranscript,
  resolveEffectiveContextBudget,
  unquoteToolArg,
} from '../core/index.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');

const HOOK_NAME_BY_EVENT = Object.freeze({
  PreInvocation: 'agy-ctx-context-guard',
  PreToolUse: 'agy-ctx-reread-guard',
});

const GUARDED_READ_TOOLS = Object.freeze(new Set(['read_file', 'view_file']));

const BUCKET_RANK = Object.freeze({
  none: 0,
  warn: 1,
  critical: 2,
});

const MAX_STATE_ENTRIES = 128;
const HOOK_STATE_FILENAME = '.agy-ctx-hook-state.json';

export const DEFAULT_HOOK_THRESHOLDS = Object.freeze({
  warnPct: 80,
  criticalPct: 90,
  resetHysteresisPct: 10,
  rereadThreshold: 3,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseBooleanEnv(value) {
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  if (norm === '1' || norm === 'true') return true;
  if (norm === '0' || norm === 'false') return false;
  return null;
}

function normalizeEventName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === 'PreInvocation' || trimmed === 'PreToolUse') return trimmed;
  return null;
}

function readJsonFileSafe(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toFinitePositive(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function toFiniteNonNegative(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

function resolveThresholds(options = {}) {
  const nested = options?.thresholds && typeof options.thresholds === 'object' ? options.thresholds : {};
  const warnPct = toFinitePositive(
    options?.warnPct ?? nested.warnPct,
    DEFAULT_HOOK_THRESHOLDS.warnPct,
  );
  const rawCritical = toFinitePositive(
    options?.criticalPct ?? nested.criticalPct,
    DEFAULT_HOOK_THRESHOLDS.criticalPct,
  );
  const criticalPct = Math.max(warnPct, rawCritical);
  const resetHysteresisPct = toFiniteNonNegative(
    options?.resetHysteresisPct ?? nested.resetHysteresisPct,
    DEFAULT_HOOK_THRESHOLDS.resetHysteresisPct,
  );
  const rereadThreshold = Math.max(
    1,
    Math.floor(
      toFinitePositive(
        options?.rereadThreshold ?? nested.rereadThreshold,
        DEFAULT_HOOK_THRESHOLDS.rereadThreshold,
      ),
    ),
  );
  return { warnPct, criticalPct, resetHysteresisPct, rereadThreshold };
}

function extractOptionalLine(args, keys) {
  if (!args || typeof args !== 'object') return null;
  for (const key of keys) {
    if (!(key in args)) continue;
    const val = unquoteToolArg(args[key]);
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      return Number.parseInt(val.trim(), 10);
    }
  }
  return null;
}

function rangesOverlap(a, b) {
  return a.start <= b.end && b.start <= a.end;
}

function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

function isAbsolutePosixPath(p) {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

function resolveComparablePaths(targetPath, cwd) {
  const candidates = new Set([targetPath]);
  if (
    typeof cwd === 'string' &&
    cwd.trim() &&
    !isAbsolutePosixPath(targetPath)
  ) {
    const joined = path.posix.normalize(path.posix.join(toPosixPath(cwd.trim()), targetPath));
    candidates.add(joined);
  }
  return candidates;
}

function formatPctLabel(pct) {
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Activation Control (Default Off / Zero-Token Safety)
// ---------------------------------------------------------------------------

/**
 * Determines whether the guardrail hook for `eventName` is explicitly enabled.
 *
 * Precedence:
 * 1. Explicit boolean `options.enabled`
 * 2. Environment variable `AGY_CTX_HOOKS_ENABLED` (`'1'`/`'true'` vs `'0'`/`'false'`)
 * 3. Optional opt-in config file `<PLUGIN_DATA>/config.json` (`hooks[name].enabled` or `hooksEnabled`)
 * 4. `<PLUGIN_ROOT>/hooks.json` entry (`[hookName].enabled === true`); defaults fail-closed (`false`).
 *
 * @param {string} eventName
 * @param {{
 *   enabled?: boolean,
 *   env?: Record<string, string | undefined>,
 *   pluginRoot?: string,
 *   pluginDataDir?: string,
 *   hooksConfigPath?: string,
 * }} [options]
 * @returns {boolean}
 */
export function isHookEnabled(eventName, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const normalizedEvent = normalizeEventName(eventName);
  if (!normalizedEvent) return false;

  // 1. Explicit programmatic override
  if (typeof safeOpts.enabled === 'boolean') {
    return safeOpts.enabled;
  }

  const env = safeOpts.env ?? process.env;
  const hookName = HOOK_NAME_BY_EVENT[normalizedEvent];

  // 2. Explicit environment toggle (supports both opt-in and emergency kill-switch)
  const envFlag = parseBooleanEnv(env?.AGY_CTX_HOOKS_ENABLED);
  if (envFlag !== null) {
    return envFlag;
  }

  // 3. Optional PLUGIN_DATA/config.json opt-in configuration
  const pluginDataDir = safeOpts.pluginDataDir ?? env?.PLUGIN_DATA;
  if (typeof pluginDataDir === 'string' && pluginDataDir.trim()) {
    const dataCfg = readJsonFileSafe(path.join(pluginDataDir.trim(), 'config.json'));
    if (dataCfg) {
      const perHook = dataCfg.hooks?.[hookName]?.enabled;
      if (typeof perHook === 'boolean') {
        return perHook;
      }
      if (typeof dataCfg.hooksEnabled === 'boolean') {
        return dataCfg.hooksEnabled;
      }
    }
  }

  // 4. Read plugin root hooks.json (fail-closed to disabled if unreadable or omitted)
  const pluginRoot =
    typeof safeOpts.pluginRoot === 'string' && safeOpts.pluginRoot.trim()
      ? safeOpts.pluginRoot.trim()
      : typeof env?.PLUGIN_ROOT === 'string' && env.PLUGIN_ROOT.trim()
        ? env.PLUGIN_ROOT.trim()
        : DEFAULT_PLUGIN_ROOT;

  const hooksJsonPath =
    typeof safeOpts.hooksConfigPath === 'string' && safeOpts.hooksConfigPath.trim()
      ? safeOpts.hooksConfigPath.trim()
      : path.join(pluginRoot, 'hooks.json');

  const hooksCfg = readJsonFileSafe(hooksJsonPath);
  if (!hooksCfg) return false;

  const hookSpec = hooksCfg[hookName];
  return Boolean(hookSpec && typeof hookSpec === 'object' && hookSpec.enabled === true);
}

// ---------------------------------------------------------------------------
// Idempotent Debounce State (<artifactDirectoryPath>/scratch/.agy-ctx-hook-state.json)
// ---------------------------------------------------------------------------

function resolveStateFilePath(artifactDirectoryPath) {
  if (typeof artifactDirectoryPath !== 'string' || !artifactDirectoryPath.trim()) {
    return null;
  }
  return path.join(artifactDirectoryPath.trim(), 'scratch', HOOK_STATE_FILENAME);
}

function sanitizeBucket(value) {
  if (value === 'warn' || value === 'critical' || value === 'none') return value;
  return 'none';
}

function readDebounceState(stateFilePath) {
  const store = Object.create(null);
  if (!stateFilePath) return store;
  const parsed = readJsonFileSafe(stateFilePath);
  if (!parsed) return store;

  for (const [convId, entry] of Object.entries(parsed)) {
    if (!convId || convId === '__proto__' || convId === 'constructor' || convId === 'prototype') {
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    store[convId] = {
      lastBucket: sanitizeBucket(entry.lastBucket),
      lastUsedPct:
        typeof entry.lastUsedPct === 'number' && Number.isFinite(entry.lastUsedPct)
          ? entry.lastUsedPct
          : 0,
      updatedAtMs:
        typeof entry.updatedAtMs === 'number' && Number.isFinite(entry.updatedAtMs)
          ? entry.updatedAtMs
          : 0,
    };
  }
  return store;
}

function writeDebounceState(stateFilePath, store) {
  if (!stateFilePath) return false;
  try {
    const entries = Object.entries(store);
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => (b[1].updatedAtMs ?? 0) - (a[1].updatedAtMs ?? 0));
      const trimmed = Object.create(null);
      for (const [k, v] of entries.slice(0, MAX_STATE_ENTRIES)) {
        trimmed[k] = v;
      }
      store = trimmed;
    }

    const dir = path.dirname(stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = `${JSON.stringify(store, null, 2)}\n`;
    const tmpPath = `${stateFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, stateFilePath);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// PreInvocation Handler (Context Budget Guardrail)
// ---------------------------------------------------------------------------

async function handlePreInvocation(payload, options) {
  // Cadence gate: strictly evaluate only at the start of a turn (invocationNum === 0)
  if (payload.invocationNum !== 0) {
    return {};
  }

  const transcriptPath =
    typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()
      ? payload.transcriptPath.trim()
      : null;
  if (!transcriptPath) {
    return {};
  }

  let transcriptData = null;
  try {
    transcriptData = await readTranscript(transcriptPath);
  } catch {
    return {};
  }

  if (!transcriptData || !Array.isArray(transcriptData.steps) || transcriptData.steps.length === 0) {
    return {};
  }

  const env = options?.env ?? process.env;
  const context = analyzeContext({
    dbData: null,
    transcriptData,
    env,
  });

  if (!context || context.dataSource === 'empty' || context.usedTokens <= 0) {
    return {};
  }

  let usedTokens = context.usedTokens;
  let effectiveBudgetTokens = context.effectiveBudgetTokens;
  let usedPct = context.usedPct;

  // If transcript turns omitted model ID, honor payload.modelName when concrete
  if (
    context.modelInfo?.id === 'unknown' &&
    typeof payload.modelName === 'string' &&
    payload.modelName.trim() &&
    payload.modelName.trim().toLowerCase() !== 'auto'
  ) {
    const fallbackBudget = resolveEffectiveContextBudget({
      modelId: payload.modelName.trim(),
      env,
    });
    if (fallbackBudget.effectiveBudgetTokens > 0) {
      effectiveBudgetTokens = fallbackBudget.effectiveBudgetTokens;
      usedPct = Number(((usedTokens / effectiveBudgetTokens) * 100).toFixed(2));
    }
  }

  if (!Number.isFinite(usedPct) || effectiveBudgetTokens <= 0) {
    return {};
  }

  const { warnPct, criticalPct, resetHysteresisPct } = resolveThresholds(options);
  const resetPct = Math.max(0, warnPct - resetHysteresisPct);
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const conversationId =
    typeof payload.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  const stateFilePath = resolveStateFilePath(payload.artifactDirectoryPath);
  const stateStore = readDebounceState(stateFilePath);
  const prevEntry = stateStore[conversationId];
  const prevBucket = sanitizeBucket(prevEntry?.lastBucket);

  // Drop below reset threshold (e.g., post-/compact) -> clear bucket back to 'none'
  if (usedPct < resetPct) {
    if (stateFilePath && prevBucket !== 'none') {
      stateStore[conversationId] = {
        lastBucket: 'none',
        lastUsedPct: usedPct,
        updatedAtMs: nowMs,
      };
      writeDebounceState(stateFilePath, stateStore);
    }
    return {};
  }

  // Determine target bucket above warn threshold (hysteresis band preserves prevBucket)
  let targetBucket = null;
  if (usedPct >= criticalPct) {
    targetBucket = 'critical';
  } else if (usedPct >= warnPct) {
    targetBucket = 'warn';
  } else {
    return {};
  }

  // Idempotent debounce: emit ONLY when crossing upward into a strictly higher bucket
  if (BUCKET_RANK[targetBucket] <= BUCKET_RANK[prevBucket]) {
    return {};
  }

  if (stateFilePath) {
    stateStore[conversationId] = {
      lastBucket: targetBucket,
      lastUsedPct: usedPct,
      updatedAtMs: nowMs,
    };
    writeDebounceState(stateFilePath, stateStore);
  }

  const usedPctText = formatPctLabel(usedPct);
  const usedLabel = formatTokens(usedTokens);
  const budgetLabel = formatTokens(effectiveBudgetTokens);

  const isCritical = targetBucket === 'critical';
  const systemMessageText = isCritical
    ? `[agy-ctx] Context budget critical at ${usedPctText} (${usedLabel} / ${budgetLabel} effective budget). Finish the current step and run /compact or delegate work to a subagent before auto-compaction triggers.`
    : `[agy-ctx] Context budget warning at ${usedPctText} (${usedLabel} / ${budgetLabel} effective budget). Plan a clean checkpoint for /compact soon to preserve prompt cache efficiency.`;

  const userMarkdown = isCritical
    ? `> **agy-ctx Critical**: Context window at **${usedPctText}** (${usedLabel} / ${budgetLabel}). Run \`/compact\` soon.`
    : `> **agy-ctx Warning**: Context window at **${usedPctText}** (${usedLabel} / ${budgetLabel}). Consider \`/compact\` at the next checkpoint.`;

  // Strictly protojson-compliant PreInvocationHookResult (ONLY injectSteps + terminationBehavior)
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemMessageText,
          metadata: {
            user_markdown: userMarkdown,
          },
        },
      },
    ],
    terminationBehavior: '',
  };
}

// ---------------------------------------------------------------------------
// PreToolUse Handler (Redundant Unchanged File-Read Guardrail)
// ---------------------------------------------------------------------------

async function handlePreToolUse(payload, options) {
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return {};
  }

  const toolName = typeof toolCall.name === 'string' ? toolCall.name.trim().toLowerCase() : '';
  if (!GUARDED_READ_TOOLS.has(toolName)) {
    return {};
  }

  const targetPath = extractFilePath(toolCall.args);
  if (!targetPath) {
    return {};
  }

  const transcriptPath =
    typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()
      ? payload.transcriptPath.trim()
      : null;
  if (!transcriptPath) {
    return {};
  }

  let transcriptData = null;
  try {
    transcriptData = await readTranscript(transcriptPath);
  } catch {
    return {};
  }

  if (!transcriptData || !Array.isArray(transcriptData.turns) || transcriptData.turns.length === 0) {
    return {};
  }

  const incomingStart = extractOptionalLine(toolCall.args, ['StartLine', 'startLine', 'start_line']) ?? 1;
  const incomingEnd =
    extractOptionalLine(toolCall.args, ['EndLine', 'endLine', 'end_line']) ?? Number.POSITIVE_INFINITY;
  const incomingRange = { start: incomingStart, end: incomingEnd };

  const targetCandidates = resolveComparablePaths(targetPath, payload.cwd);
  const currentStepIdx =
    typeof payload.stepIdx === 'number' && Number.isFinite(payload.stepIdx) ? payload.stepIdx : null;

  /** @type {Array<{ start: number, end: number }>} */
  let priorReadsSinceEdit = [];

  for (const turn of transcriptData.turns) {
    if (
      currentStepIdx !== null &&
      typeof turn.stepIndex === 'number' &&
      turn.stepIndex > currentStepIdx
    ) {
      continue;
    }

    const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
    for (const tc of toolCalls) {
      if (!tc || !tc.filePath) continue;
      if (!targetCandidates.has(tc.filePath)) continue;

      if (tc.category === 'file_edit') {
        // Intervening edit invalidates prior reads of this file
        priorReadsSinceEdit = [];
        continue;
      }

      const tcName = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : '';
      if (!GUARDED_READ_TOOLS.has(tcName)) continue;

      // Defensive guard against double-counting if host flushed the pending call at currentStepIdx
      if (
        currentStepIdx !== null &&
        (tc.resultStepIndex === currentStepIdx ||
          (turn.stepIndex === currentStepIdx && tc.resultStepIndex === null))
      ) {
        continue;
      }

      const rStart = extractOptionalLine(tc.args, ['StartLine', 'startLine', 'start_line']) ?? 1;
      const rEnd =
        extractOptionalLine(tc.args, ['EndLine', 'endLine', 'end_line']) ?? Number.POSITIVE_INFINITY;
      priorReadsSinceEdit.push({ start: rStart, end: rEnd });
    }
  }

  let priorOverlappingCount = 0;
  for (const priorRange of priorReadsSinceEdit) {
    if (rangesOverlap(priorRange, incomingRange)) {
      priorOverlappingCount += 1;
    }
  }

  const consecutiveReadCount = priorOverlappingCount + 1;
  const { rereadThreshold } = resolveThresholds(options);

  if (consecutiveReadCount >= rereadThreshold) {
    const safeFileName = path.posix.basename(targetPath) || 'file';
    // Strictly protojson-compliant PreToolUse output (ONLY decision + reason)
    return {
      decision: 'ask',
      reason: `Detected ${consecutiveReadCount} consecutive overlapping reads of "${safeFileName}" without intervening edits. Reuse the prior read in context or confirm to re-read.`,
    };
  }

  return {};
}

// ---------------------------------------------------------------------------
// Public Payload Entrypoint & CLI Runner
// ---------------------------------------------------------------------------

/**
 * Evaluates a decoded Antigravity hook stdin payload and returns a strictly
 * protojson-compliant response object (or `{}` when disabled, below threshold,
 * or on any fail-open error).
 *
 * @param {unknown} payload
 * @param {{
 *   event?: 'PreInvocation' | 'PreToolUse',
 *   enabled?: boolean,
 *   env?: Record<string, string | undefined>,
 *   pluginRoot?: string,
 *   pluginDataDir?: string,
 *   hooksConfigPath?: string,
 *   warnPct?: number,
 *   criticalPct?: number,
 *   resetHysteresisPct?: number,
 *   rereadThreshold?: number,
 *   thresholds?: Partial<typeof DEFAULT_HOOK_THRESHOLDS>,
 *   nowMs?: number,
 * }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function handleHookPayload(payload, options = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {};
    }
    const safeOpts = options && typeof options === 'object' ? options : {};
    const eventName = normalizeEventName(safeOpts.event ?? payload.hookEventName);
    if (!eventName) {
      return {};
    }

    if (!isHookEnabled(eventName, safeOpts)) {
      return {};
    }

    if (eventName === 'PreInvocation') {
      return await handlePreInvocation(payload, safeOpts);
    }

    if (eventName === 'PreToolUse') {
      return await handlePreToolUse(payload, safeOpts);
    }

    return {};
  } catch {
    return {};
  }
}

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const parsed = {
    event: undefined,
    warnPct: undefined,
    criticalPct: undefined,
    rereadThreshold: undefined,
    hooksConfigPath: undefined,
  };

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] ?? '');
    if (token === '--event' && i + 1 < args.length) {
      parsed.event = String(args[++i]);
    } else if (token.startsWith('--event=')) {
      parsed.event = token.slice('--event='.length);
    } else if (token === '--warn-pct' && i + 1 < args.length) {
      parsed.warnPct = Number(args[++i]);
    } else if (token.startsWith('--warn-pct=')) {
      parsed.warnPct = Number(token.slice('--warn-pct='.length));
    } else if (token === '--critical-pct' && i + 1 < args.length) {
      parsed.criticalPct = Number(args[++i]);
    } else if (token.startsWith('--critical-pct=')) {
      parsed.criticalPct = Number(token.slice('--critical-pct='.length));
    } else if (token === '--reread-threshold' && i + 1 < args.length) {
      parsed.rereadThreshold = Number(args[++i]);
    } else if (token.startsWith('--reread-threshold=')) {
      parsed.rereadThreshold = Number(token.slice('--reread-threshold='.length));
    } else if (token === '--hooks-config' && i + 1 < args.length) {
      parsed.hooksConfigPath = String(args[++i]);
    } else if (token.startsWith('--hooks-config=')) {
      parsed.hooksConfigPath = token.slice('--hooks-config='.length);
    }
  }
  return parsed;
}

async function readStreamUtf8(stream) {
  if (!stream) return '';
  if (typeof stream === 'string') return stream;
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Runs the guardrail hook CLI: reads JSON payload from stdin, evaluates hook
 * logic fail-open, and writes strict protojson output to stdout. Always exits 0.
 *
 * @param {string[]} [argv]
 * @param {{
 *   stdin?: NodeJS.ReadableStream | string,
 *   stdinText?: string,
 *   stdout?: { write: (s: string) => unknown },
 *   env?: Record<string, string | undefined>,
 *   enabled?: boolean,
 *   pluginRoot?: string,
 *   pluginDataDir?: string,
 *   hooksConfigPath?: string,
 *   nowMs?: number,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runHookCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io?.stdout ?? process.stdout;
  const writeJson = (obj) => {
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Ignore broken pipe errors
    }
  };

  try {
    const cliOpts = parseCliArgs(argv);
    const rawStdin =
      typeof io?.stdinText === 'string'
        ? io.stdinText
        : await readStreamUtf8(io?.stdin ?? process.stdin);

    const trimmed = rawStdin.trim();
    if (!trimmed) {
      writeJson({});
      return 0;
    }

    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      writeJson({});
      return 0;
    }

    const result = await handleHookPayload(payload, {
      event: cliOpts.event,
      warnPct: cliOpts.warnPct,
      criticalPct: cliOpts.criticalPct,
      rereadThreshold: cliOpts.rereadThreshold,
      hooksConfigPath: io?.hooksConfigPath ?? cliOpts.hooksConfigPath,
      enabled: io?.enabled,
      env: io?.env ?? process.env,
      pluginRoot: io?.pluginRoot,
      pluginDataDir: io?.pluginDataDir,
      nowMs: io?.nowMs,
    });

    writeJson(result && typeof result === 'object' && !Array.isArray(result) ? result : {});
    return 0;
  } catch {
    writeJson({});
    return 0;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(THIS_FILE);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(THIS_FILE);
  }
}

if (isMainModule()) {
  runHookCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = typeof code === 'number' ? code : 0;
    })
    .catch(() => {
      try {
        process.stdout.write('{}\n');
      } catch {
        // Ignore stdout write errors
      }
      process.exitCode = 0;
    });
}
