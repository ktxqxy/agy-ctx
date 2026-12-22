/**
 * Zero-dependency incremental streaming parser for Antigravity `transcript.jsonl`
 * (and optional selective hydration from `transcript_full.jsonl`).
 * Node.js >= 22.13 ESM.
 */

import fs from 'node:fs';
import path from 'node:path';

export const FILE_READ_TOOLS = Object.freeze(
  new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'read_resource']),
);

export const FILE_EDIT_TOOLS = Object.freeze(
  new Set([
    'edit_file',
    'write_file',
    'replace_file_content',
    'multi_replace_file_content',
    'write_to_file',
  ]),
);

export const SEARCH_TOOLS = Object.freeze(
  new Set(['grep_search', 'find_by_name', 'list_dir', 'find']),
);

export const SHELL_TOOLS = Object.freeze(
  new Set(['run_command', 'command_status', 'send_command_input']),
);

export const WEB_TOOLS = Object.freeze(
  new Set(['search_web', 'read_url_content', 'browser_subagent']),
);

export const PLAN_TOOLS = Object.freeze(new Set(['enter_plan_mode', 'exit_plan_mode']));

export const SUBAGENT_TOOLS = Object.freeze(
  new Set(['invoke_subagent', 'spawn_subagent', 'swarm']),
);

export const MCP_TOOLS = Object.freeze(new Set(['call_mcp_tool', 'list_resources']));

const CHECKPOINT_TYPES = new Set(['CHECKPOINT', 'COMPACTION', 'CONTEXT_COMPACTION']);
const NON_TOOL_RESULT_TYPES = new Set([
  'USER_INPUT',
  'SYSTEM_MESSAGE',
  'CHECKPOINT',
  'COMPACTION',
  'CONTEXT_COMPACTION',
]);

const FILE_PATH_KEYS = [
  'Path',
  'path',
  'AbsolutePath',
  'absolutePath',
  'absolute_path',
  'TargetFile',
  'targetFile',
  'target_file',
  'FilePath',
  'filePath',
  'file_path',
  'DirectoryPath',
  'directoryPath',
  'directory_path',
  'SearchPath',
  'searchPath',
  'search_path',
  'SearchDirectory',
  'searchDirectory',
  'Uri',
  'uri',
];

const COMMAND_KEYS = ['CommandLine', 'commandLine', 'command_line', 'Command', 'command', 'cmd'];
const URL_KEYS = ['Url', 'url', 'URL', 'TargetUrl', 'targetUrl', 'href'];

/**
 * Decodes an Antigravity `tool_calls[].args` value, which the host serializes as a
 * JSON-encoded string (e.g. `"\"/path/file\""`, `"100"`, `"true"`).
 * Never throws on plain unquoted strings or already-decoded values.
 * @param {unknown} rawValue
 * @returns {unknown}
 */
export function unquoteToolArg(rawValue) {
  if (typeof rawValue !== 'string') return rawValue;
  if (rawValue.length === 0) return rawValue;
  try {
    return JSON.parse(rawValue);
  } catch {
    return rawValue;
  }
}

/**
 * Classifies an Antigravity tool name into a canonical category.
 * @param {string | null | undefined} toolName
 * @returns {'file_read'|'file_edit'|'search'|'shell'|'web'|'plan'|'subagent'|'mcp'|'other'}
 */
export function classifyTool(toolName) {
  if (typeof toolName !== 'string') return 'other';
  const name = toolName.trim();
  if (!name) return 'other';
  const lower = name.toLowerCase();

  if (FILE_READ_TOOLS.has(lower)) return 'file_read';
  if (FILE_EDIT_TOOLS.has(lower)) return 'file_edit';
  if (SEARCH_TOOLS.has(lower)) return 'search';
  if (SHELL_TOOLS.has(lower)) return 'shell';
  if (WEB_TOOLS.has(lower)) return 'web';
  if (PLAN_TOOLS.has(lower)) return 'plan';
  if (SUBAGENT_TOOLS.has(lower)) return 'subagent';
  if (MCP_TOOLS.has(lower) || lower.startsWith('mcp__')) return 'mcp';
  return 'other';
}

function normalizePosixPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(cleaned.slice('file://'.length));
    } catch {
      cleaned = cleaned.slice('file://'.length);
    }
  }
  cleaned = cleaned.replace(/\\/g, '/');
  const normalized = path.posix.normalize(cleaned);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Extracts a file or directory path from a decoded (or raw JSON-quoted) tool args object.
 * @param {Record<string, unknown> | null | undefined} args
 * @returns {string | null}
 */
export function extractFilePath(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of FILE_PATH_KEYS) {
    if (!(key in args)) continue;
    const decoded = unquoteToolArg(args[key]);
    if (typeof decoded === 'string' && decoded.trim()) {
      const val = decoded.trim();
      if (key === 'Uri' || key === 'uri') {
        if (!val.startsWith('file://') && /^[a-z][a-z0-9+.-]*:\/\//i.test(val)) {
          continue;
        }
      }
      return normalizePosixPath(val);
    }
  }
  return null;
}

function extractCommand(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of COMMAND_KEYS) {
    if (!(key in args)) continue;
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

function extractUrl(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of URL_KEYS) {
    if (!(key in args)) continue;
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (typeof args.Uri === 'string' && /^https?:\/\//i.test(args.Uri.trim())) {
    return args.Uri.trim();
  }
  if (typeof args.uri === 'string' && /^https?:\/\//i.test(args.uri.trim())) {
    return args.uri.trim();
  }
  return null;
}

function extractOptionalInt(args, keys) {
  if (!args || typeof args !== 'object') return null;
  for (const key of keys) {
    if (!(key in args)) continue;
    const v = args[key];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  }
  return null;
}

function computeEditCharLength(args, fallbackChars) {
  if (!args || typeof args !== 'object') return fallbackChars;
  let total = 0;
  for (const key of ['Content', 'content', 'CodeContent', 'Replacement', 'ReplacementContent', 'replacement']) {
    if (typeof args[key] === 'string') {
      total += args[key].length;
    }
  }
  for (const listKey of ['Edits', 'edits', 'ReplacementChunks']) {
    if (Array.isArray(args[listKey])) {
      for (const item of args[listKey]) {
        if (item && typeof item === 'object') {
          if (typeof item.Replacement === 'string') total += item.Replacement.length;
          else if (typeof item.ReplacementContent === 'string') total += item.ReplacementContent.length;
          else if (typeof item.replacement === 'string') total += item.replacement.length;
        }
      }
    }
  }
  return total > 0 ? total : fallbackChars;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseGenericHeaderDurationMs(content) {
  if (typeof content !== 'string' || !content) return null;
  const createdMatch = /^Created At:\s*([^\r\n]+)/m.exec(content);
  const completedMatch = /^Completed At:\s*([^\r\n]+)/m.exec(content);
  if (!createdMatch || !completedMatch) return null;
  const start = Date.parse(createdMatch[1].trim());
  const end = Date.parse(completedMatch[1].trim());
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function extractSkillName(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const isSkillPath =
    /(?:^|\/)skills\//i.test(filePath) || /(?:^|\/)SKILL\.md$/i.test(filePath);
  if (!isSkillPath) return null;

  const skillsDirMatch = /(?:^|\/)skills\/([^/]+)/i.exec(filePath);
  if (skillsDirMatch) {
    return skillsDirMatch[1].replace(/\.md$/i, '');
  }
  const parentDirMatch = /(?:^|\/)([^/]+)\/SKILL\.md$/i.exec(filePath);
  if (parentDirMatch) {
    return parentDirMatch[1];
  }
  return 'skill';
}

function extractSubagentResult(content) {
  if (typeof content !== 'string' || !content.trim()) {
    return { conversationId: null, logAbsoluteUri: null };
  }

  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return {
          conversationId:
            typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
          logAbsoluteUri:
            typeof parsed.logAbsoluteUri === 'string' ? parsed.logAbsoluteUri : null,
        };
      }
    } catch {
      // Fall through to embedded JSON scan
    }
  }

  // Scan for embedded JSON object containing "conversationId"
  let searchFrom = 0;
  while (searchFrom < content.length) {
    const start = content.indexOf('{', searchFrom);
    if (start === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < content.length; i++) {
      const ch = content[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end !== -1) {
      const slice = content.slice(start, end + 1);
      if (slice.includes('conversationId')) {
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object') {
            return {
              conversationId:
                typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
              logAbsoluteUri:
                typeof parsed.logAbsoluteUri === 'string' ? parsed.logAbsoluteUri : null,
            };
          }
        } catch {
          // Continue scanning
        }
      }
      searchFrom = end + 1;
    } else {
      break;
    }
  }

  // Fallback regex for truncated JSON outputs
  const idMatch = /"conversationId"\s*:\s*"([^"]+)"/.exec(content);
  const uriMatch = /"logAbsoluteUri"\s*:\s*"([^"]+)"/.exec(content);
  return {
    conversationId: idMatch ? idMatch[1] : null,
    logAbsoluteUri: uriMatch ? uriMatch[1] : null,
  };
}

function toNonNegNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

function decodeToolArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const decoded = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    decoded[k] = unquoteToolArg(v);
  }
  return decoded;
}

/**
 * Streams JSONL records starting at `startByteOffset`, tracking exact byte boundaries
 * and applying Antigravity rewind semantics against `state`.
 */
async function streamJsonlChunk(filePath, startByteOffset, state) {
  let committedByteOffset = startByteOffset;
  let lineNumber = state.lastLineNumber;
  let parseErrors = state.parseErrors;
  let hasPartialTrailingLine = false;
  let sawRewindInChunk = false;

  let pendingBuf = Buffer.alloc(0);

  function processParsedRecord(rec, currentLine) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      parseErrors++;
      return;
    }

    const stepIndex =
      typeof rec.step_index === 'number' && Number.isInteger(rec.step_index) && rec.step_index >= 0
        ? rec.step_index
        : null;
    const timestampMs = parseTimestampMs(rec.created_at);

    if (stepIndex !== null && state.maxStepIndex >= 0 && stepIndex <= state.maxStepIndex) {
      let discardedCount = 0;
      const kept = [];
      for (const existing of state.rawActiveSteps) {
        if (existing._stepIndex !== null && existing._stepIndex >= stepIndex) {
          discardedCount++;
        } else {
          kept.push(existing);
        }
      }
      state.rewindEvents.push({
        atLine: currentLine,
        targetStepIndex: stepIndex,
        discardedCount,
        previousMaxStepIndex: state.maxStepIndex,
        timestampMs,
      });
      state.rawActiveSteps = kept;
      sawRewindInChunk = true;
    }

    const wrapped = {
      ...rec,
      _lineNumber: currentLine,
      _stepIndex: stepIndex,
      _timestampMs: timestampMs,
    };
    state.rawActiveSteps.push(wrapped);

    // Recompute maxStepIndex from active steps
    if (stepIndex !== null) {
      let maxIdx = -1;
      for (const item of state.rawActiveSteps) {
        if (item._stepIndex !== null && item._stepIndex > maxIdx) {
          maxIdx = item._stepIndex;
        }
      }
      state.maxStepIndex = maxIdx;
    }
  }

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, {
      start: startByteOffset,
      highWaterMark: 64 * 1024,
    });

    stream.on('data', (chunk) => {
      const buf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, chunk]) : chunk;
      let cursor = 0;
      while (cursor < buf.length) {
        const nl = buf.indexOf(0x0a, cursor);
        if (nl === -1) break;

        const lineSlice = buf.subarray(cursor, nl);
        const bytesThisLine = nl - cursor + 1;
        committedByteOffset += bytesThisLine;
        cursor = nl + 1;

        const trimmed = lineSlice.toString('utf8').trim();
        if (!trimmed) continue;

        lineNumber++;
        try {
          const parsed = JSON.parse(trimmed);
          processParsedRecord(parsed, lineNumber);
        } catch {
          parseErrors++;
        }
      }
      pendingBuf = cursor < buf.length ? Buffer.from(buf.subarray(cursor)) : Buffer.alloc(0);
    });

    stream.on('end', () => {
      if (pendingBuf.length > 0) {
        const trimmed = pendingBuf.toString('utf8').trim();
        if (!trimmed) {
          committedByteOffset += pendingBuf.length;
        } else {
          try {
            const parsed = JSON.parse(trimmed);
            lineNumber++;
            committedByteOffset += pendingBuf.length;
            processParsedRecord(parsed, lineNumber);
          } catch {
            // Incomplete mid-write trailing line: do not throw and do not advance committedByteOffset
            hasPartialTrailingLine = true;
          }
        }
      }
      resolve();
    });

    stream.on('error', reject);
  });

  state.lastLineNumber = lineNumber;
  state.parseErrors = parseErrors;
  state.nextByteOffset = committedByteOffset;
  state.hasPartialTrailingLine = hasPartialTrailingLine;
  return { sawRewindInChunk };
}

/**
 * Selectively hydrates truncated fields on active post-rewind steps from `transcript_full.jsonl`.
 */
async function hydrateTruncatedSteps(rawActiveSteps, fullTranscriptPath) {
  const truncatedByStepIndex = new Map();
  for (const step of rawActiveSteps) {
    if (
      step._stepIndex !== null &&
      Array.isArray(step.truncated_fields) &&
      step.truncated_fields.length > 0 &&
      !step._hydrated
    ) {
      truncatedByStepIndex.set(step._stepIndex, step);
    }
  }
  if (truncatedByStepIndex.size === 0) return 0;

  try {
    await fs.promises.access(fullTranscriptPath, fs.constants.R_OK);
  } catch {
    return 0;
  }

  const fullState = {
    lastLineNumber: 0,
    parseErrors: 0,
    nextByteOffset: 0,
    hasPartialTrailingLine: false,
    maxStepIndex: -1,
    rawActiveSteps: [],
    rewindEvents: [],
  };

  try {
    await streamJsonlChunk(fullTranscriptPath, 0, fullState);
  } catch {
    return 0;
  }

  const fullByStepIndex = new Map();
  for (const fullStep of fullState.rawActiveSteps) {
    if (fullStep._stepIndex !== null) {
      fullByStepIndex.set(fullStep._stepIndex, fullStep);
    }
  }

  let hydratedCount = 0;
  for (const [stepIndex, targetStep] of truncatedByStepIndex.entries()) {
    const fullStep = fullByStepIndex.get(stepIndex);
    if (!fullStep) continue;
    let applied = false;
    for (const field of targetStep.truncated_fields) {
      if (typeof field === 'string' && field in fullStep) {
        targetStep[field] = fullStep[field];
        applied = true;
      }
    }
    if (applied) {
      targetStep._hydrated = true;
      targetStep._hydratedFields = [...targetStep.truncated_fields];
      hydratedCount++;
    }
  }
  return hydratedCount;
}

/**
 * Builds derived telemetry structures from post-rewind active raw steps.
 */
function buildTranscriptResult(transcriptPath, stat, state, hydratedStepsCount) {
  const steps = [];
  const turns = [];
  const checkpoints = [];
  const subagentInvocations = [];
  const rewindEvents = state.rewindEvents.map((ev) => ({ ...ev }));
  const skillLoads = [];
  const planModeEvents = [];
  const systemMessages = [];
  const errorEvents = [];
  const fileReads = [];
  const fileEdits = [];

  let activeTurn = null;
  let pendingToolCursor = 0;
  let seenErrorSincePrevTurn = false;
  let seenSystemSincePrevTurn = false;
  let prevTurnLineNumber = 0;

  for (const raw of state.rawActiveSteps) {
    const stepIndex = raw._stepIndex;
    const timestampMs = raw._timestampMs;
    const lineNumber = raw._lineNumber;
    const type = typeof raw.type === 'string' ? raw.type : 'UNKNOWN';
    const status = typeof raw.status === 'string' ? raw.status : null;
    const source = typeof raw.source === 'string' ? raw.source : null;

    const normalizedStep = {
      stepIndex,
      type,
      status,
      source,
      createdAt: typeof raw.created_at === 'string' ? raw.created_at : null,
      timestampMs,
      lineNumber,
      content: typeof raw.content === 'string' ? raw.content : null,
      model: typeof raw.model === 'string' ? raw.model : null,
      inputTokens: toNonNegNumber(raw.input_tokens),
      cacheReadTokens: toNonNegNumber(raw.cache_read_tokens),
      outputTokens: toNonNegNumber(raw.output_tokens),
      thinking: typeof raw.thinking === 'string' ? raw.thinking : null,
      toolCalls: Array.isArray(raw.tool_calls) ? raw.tool_calls : null,
      exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : null,
      error: typeof raw.error === 'string' ? raw.error : null,
      media: Array.isArray(raw.media) ? raw.media : null,
      truncatedFields: Array.isArray(raw.truncated_fields) ? [...raw.truncated_fields] : [],
      wasHydrated: Boolean(raw._hydrated),
    };
    steps.push(normalizedStep);

    if (type === 'PLANNER_RESPONSE') {
      const turnIndex = turns.length;
      const inputTokens = normalizedStep.inputTokens;
      const cacheReadTokens = normalizedStep.cacheReadTokens;
      const outputTokens = normalizedStep.outputTokens;
      const measuredContextTokens = inputTokens + cacheReadTokens;
      const isMeasured = measuredContextTokens > 0;

      const rawToolCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];
      const turnToolCalls = [];
      const loadedSkillsSet = new Set();
      let planModeTransition = null;

      for (let k = 0; k < rawToolCalls.length; k++) {
        const rtc = rawToolCalls[k];
        if (!rtc || typeof rtc !== 'object') continue;
        const name = typeof rtc.name === 'string' ? rtc.name : 'unknown';
        const category = classifyTool(name);
        const args = decodeToolArgs(rtc.args);
        const filePath = extractFilePath(args);
        const command = extractCommand(args);
        const url = extractUrl(args);

        const toolCallObj = {
          name,
          category,
          args,
          filePath,
          command,
          url,
          resultChars: 0,
          exitCode: null,
          error: null,
          isError: false,
          resultStepIndex: null,
          durationMs: null,
        };
        turnToolCalls.push(toolCallObj);

        if (category === 'file_read' && filePath) {
          const skillName = extractSkillName(filePath);
          if (skillName) {
            loadedSkillsSet.add(skillName);
            skillLoads.push({
              skillName,
              filePath,
              stepIndex,
              turnIndex,
              timestampMs,
              resultChars: 0,
              _toolCallRef: toolCallObj,
            });
          }
          fileReads.push({
            filePath,
            normalizedPath: filePath,
            toolName: name,
            startLine: extractOptionalInt(args, ['StartLine', 'startLine', 'start_line']),
            endLine: extractOptionalInt(args, ['EndLine', 'endLine', 'end_line']),
            stepIndex,
            resultStepIndex: null,
            turnIndex,
            charLength: 0,
            timestampMs,
            _toolCallRef: toolCallObj,
          });
        } else if (category === 'file_edit' && filePath) {
          const editCharLen = computeEditCharLength(args, 0);
          fileEdits.push({
            filePath,
            normalizedPath: filePath,
            toolName: name,
            startLine: extractOptionalInt(args, ['StartLine', 'startLine', 'start_line']),
            endLine: extractOptionalInt(args, ['EndLine', 'endLine', 'end_line']),
            stepIndex,
            resultStepIndex: null,
            turnIndex,
            charLength: editCharLen,
            timestampMs,
            _toolCallRef: toolCallObj,
            _hasExplicitPayloadLen: editCharLen > 0,
          });
        } else if (category === 'plan') {
          const action = name.toLowerCase() === 'enter_plan_mode' ? 'enter' : 'exit';
          planModeTransition = action;
          planModeEvents.push({
            action,
            source: 'tool',
            toolName: name,
            stepIndex,
            turnIndex,
            timestampMs,
          });
        } else if (category === 'subagent') {
          subagentInvocations.push({
            turnIndex,
            stepIndex,
            resultStepIndex: null,
            timestampMs,
            toolName: name,
            role:
              typeof args.Role === 'string'
                ? args.Role
                : typeof args.role === 'string'
                  ? args.role
                  : null,
            typeName:
              typeof args.TypeName === 'string'
                ? args.TypeName
                : typeof args.typeName === 'string'
                  ? args.typeName
                  : typeof args.type_name === 'string'
                    ? args.type_name
                    : null,
            model:
              typeof args.Model === 'string'
                ? args.Model
                : typeof args.model === 'string'
                  ? args.model
                  : null,
            conversationId: null,
            logAbsoluteUri: null,
            isError: false,
            _toolCallRef: toolCallObj,
          });
        }
      }

      const uniqueSortedToolNames = [...new Set(turnToolCalls.map((t) => t.name))].sort();
      const toolSetSignature = uniqueSortedToolNames.join(',');

      const hadRewindSincePrevTurn = rewindEvents.some(
        (ev) => ev.atLine > prevTurnLineNumber && ev.atLine <= lineNumber,
      );

      const loadedSkills = [...loadedSkillsSet];
      const turnObj = {
        turnIndex,
        stepIndex,
        timestampMs,
        model: normalizedStep.model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        measuredContextTokens,
        isMeasured,
        thinkingChars: normalizedStep.thinking ? normalizedStep.thinking.length : 0,
        responseChars: normalizedStep.content ? normalizedStep.content.length : 0,
        toolCalls: turnToolCalls,
        hasSkillLoad: loadedSkills.length > 0,
        loadedSkills,
        planModeTransition,
        hadErrorSincePrevTurn: seenErrorSincePrevTurn,
        hadSystemMessageSincePrevTurn: seenSystemSincePrevTurn,
        hadRewindSincePrevTurn,
        toolSetSignature,
      };
      turns.push(turnObj);

      activeTurn = turnObj;
      pendingToolCursor = 0;
      seenErrorSincePrevTurn = status === 'ERROR' || Boolean(normalizedStep.error);
      seenSystemSincePrevTurn = false;
      prevTurnLineNumber = lineNumber;

      if (status === 'ERROR' || normalizedStep.error) {
        errorEvents.push({
          stepIndex,
          turnIndex,
          type,
          status,
          toolName: null,
          exitCode: null,
          error: normalizedStep.error,
          timestampMs,
        });
      }
      continue;
    }

    if (CHECKPOINT_TYPES.has(type)) {
      checkpoints.push({
        stepIndex,
        type,
        status,
        timestampMs,
        inputTokens: normalizedStep.inputTokens,
        cacheReadTokens: normalizedStep.cacheReadTokens,
        outputTokens: normalizedStep.outputTokens,
        summaryChars: normalizedStep.content ? normalizedStep.content.length : 0,
      });
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      seenSystemSincePrevTurn = true;
      const body = normalizedStep.content ?? '';
      const senderMatch = /\[Message\][^\n]*\bsender=([^\s\]]+)/.exec(body);
      const senderId = senderMatch ? senderMatch[1] : null;
      const isPlanNotice = /\bplan[- ]mode\b|\bplan review\b|\bexit_plan_mode\b/i.test(body);
      systemMessages.push({
        stepIndex,
        timestampMs,
        chars: body.length,
        senderId,
        isSubagentMessage: Boolean(senderId),
        isPlanNotice,
      });
      if (isPlanNotice) {
        planModeEvents.push({
          action: 'review',
          source: 'system',
          toolName: null,
          stepIndex,
          turnIndex: activeTurn ? activeTurn.turnIndex : null,
          timestampMs,
        });
      }
      continue;
    }

    if (NON_TOOL_RESULT_TYPES.has(type)) {
      continue;
    }

    if (type === 'GENERIC' || type === 'ERROR_MESSAGE') {
      let pairedTool = null;
      if (activeTurn && pendingToolCursor < activeTurn.toolCalls.length) {
        pairedTool = activeTurn.toolCalls[pendingToolCursor++];
      }

      const content = normalizedStep.content ?? '';
      const exitCode = normalizedStep.exitCode;
      const errorText =
        normalizedStep.error && normalizedStep.error.length > 0 ? normalizedStep.error : null;
      const isError =
        type === 'ERROR_MESSAGE' ||
        status === 'ERROR' ||
        Boolean(errorText) ||
        (exitCode !== null && exitCode !== 0);

      if (isError) {
        seenErrorSincePrevTurn = true;
        errorEvents.push({
          stepIndex,
          turnIndex: activeTurn ? activeTurn.turnIndex : null,
          type,
          status,
          toolName: pairedTool ? pairedTool.name : null,
          exitCode,
          error: errorText ?? (type === 'ERROR_MESSAGE' && content ? content.slice(0, 200) : null),
          timestampMs,
        });
      }

      if (pairedTool) {
        pairedTool.resultStepIndex = stepIndex;
        pairedTool.resultChars = content.length;
        pairedTool.exitCode = exitCode;
        pairedTool.error = errorText;
        pairedTool.isError = isError;

        let durationMs = parseGenericHeaderDurationMs(content);
        if (
          durationMs === null &&
          timestampMs !== null &&
          activeTurn &&
          activeTurn.timestampMs !== null &&
          timestampMs >= activeTurn.timestampMs
        ) {
          durationMs = timestampMs - activeTurn.timestampMs;
        }
        pairedTool.durationMs = durationMs;

        // Hydrate linked records that reference this paired tool call
        if (pairedTool.category === 'subagent') {
          const parsedSub = extractSubagentResult(content);
          for (let i = subagentInvocations.length - 1; i >= 0; i--) {
            if (subagentInvocations[i]._toolCallRef === pairedTool) {
              subagentInvocations[i].resultStepIndex = stepIndex;
              subagentInvocations[i].conversationId = parsedSub.conversationId;
              subagentInvocations[i].logAbsoluteUri = parsedSub.logAbsoluteUri;
              subagentInvocations[i].isError = isError;
              break;
            }
          }
        }
      }
    }
  }

  // Finalize linked references and strip private helper pointers
  for (const item of skillLoads) {
    if (item._toolCallRef) {
      item.resultChars = item._toolCallRef.resultChars;
      delete item._toolCallRef;
    }
  }
  for (const item of fileReads) {
    if (item._toolCallRef) {
      item.resultStepIndex = item._toolCallRef.resultStepIndex;
      item.charLength = item._toolCallRef.resultChars;
      delete item._toolCallRef;
    }
  }
  for (const item of fileEdits) {
    if (item._toolCallRef) {
      item.resultStepIndex = item._toolCallRef.resultStepIndex;
      if (!item._hasExplicitPayloadLen) {
        item.charLength = item._toolCallRef.resultChars;
      }
      delete item._toolCallRef;
      delete item._hasExplicitPayloadLen;
    }
  }
  for (const item of subagentInvocations) {
    delete item._toolCallRef;
  }

  return {
    path: transcriptPath,
    steps,
    turns,
    checkpoints,
    subagentInvocations,
    rewindEvents,
    skillLoads,
    planModeEvents,
    systemMessages,
    errorEvents,
    fileReads,
    fileEdits,
    meta: {
      byteSize: stat.size,
      nextByteOffset: state.nextByteOffset,
      totalLinesParsed: state.lastLineNumber,
      parseErrors: state.parseErrors,
      hasPartialTrailingLine: state.hasPartialTrailingLine,
      hydratedStepsCount,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
    },
  };
}

/**
 * Reads and parses a `transcript.jsonl` file using incremental chunked streaming.
 * @param {string} transcriptPath
 * @param {{ hydrateTruncated?: boolean, fullTranscriptPath?: string }} [options]
 */
export async function readTranscript(transcriptPath, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const stat = await fs.promises.stat(transcriptPath);

  const state = {
    lastLineNumber: 0,
    parseErrors: 0,
    nextByteOffset: 0,
    hasPartialTrailingLine: false,
    maxStepIndex: -1,
    rawActiveSteps: [],
    rewindEvents: [],
  };

  await streamJsonlChunk(transcriptPath, 0, state);

  let hydratedStepsCount = 0;
  if (safeOpts.hydrateTruncated) {
    const fullPath =
      safeOpts.fullTranscriptPath ??
      path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    hydratedStepsCount = await hydrateTruncatedSteps(state.rawActiveSteps, fullPath);
  }

  return buildTranscriptResult(transcriptPath, stat, state, hydratedStepsCount);
}

/**
 * Incremental byte-offset cache for `transcript.jsonl` files, keyed by resolved path
 * and validated by inode + size + mtimeMs. Automatically falls back to full re-read
 * on truncation, file rotation/replacement, or rewind.
 */
export class TranscriptCache {
  /**
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    this.maxEntries =
      typeof options.maxEntries === 'number' && options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : 128;
    this._entries = new Map();
    this._stats = {
      hits: 0,
      incrementalReads: 0,
      fullReads: 0,
      rewindFullReads: 0,
      truncationFullReads: 0,
      rotationFullReads: 0,
    };
  }

  get size() {
    return this._entries.size;
  }

  stats() {
    return { ...this._stats, entries: this._entries.size };
  }

  invalidate(transcriptPath) {
    if (!transcriptPath) return false;
    return this._entries.delete(path.resolve(transcriptPath));
  }

  delete(transcriptPath) {
    return this.invalidate(transcriptPath);
  }

  clear() {
    this._entries.clear();
  }

  _touch(key, entry) {
    this._entries.delete(key);
    this._entries.set(key, entry);
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      this._entries.delete(oldestKey);
    }
  }

  /**
   * Reads a transcript using cached byte-offset incremental updates whenever safe.
   * @param {string} transcriptPath
   * @param {{ hydrateTruncated?: boolean, fullTranscriptPath?: string }} [options]
   */
  async read(transcriptPath, options = {}) {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const hydrateTruncated = Boolean(safeOpts.hydrateTruncated);
    const fullTranscriptPath =
      safeOpts.fullTranscriptPath ??
      path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    const key = path.resolve(transcriptPath);
    const stat = await fs.promises.stat(transcriptPath);
    const existing = this._entries.get(key);

    // Exact unchanged hit
    if (
      existing &&
      existing.ino === stat.ino &&
      existing.size === stat.size &&
      existing.mtimeMs === stat.mtimeMs &&
      existing.hydrateTruncated === hydrateTruncated &&
      existing.fullTranscriptPath === fullTranscriptPath
    ) {
      this._stats.hits++;
      this._touch(key, existing);
      return existing.result;
    }

    // Attempt incremental read if same inode, non-truncated, and same hydration mode
    if (existing) {
      const sameInode = existing.ino === stat.ino;
      const truncated = stat.size < existing.size || stat.size < existing.nextByteOffset;
      const inPlaceSameSizeRewrite =
        stat.size === existing.size && !existing.state.hasPartialTrailingLine;
      const sameHydrate =
        existing.hydrateTruncated === hydrateTruncated &&
        existing.fullTranscriptPath === fullTranscriptPath;

      if (!sameInode) {
        this._stats.rotationFullReads++;
      } else if (truncated) {
        this._stats.truncationFullReads++;
      } else if (sameHydrate && !inPlaceSameSizeRewrite) {
        // Clone state shallowly enough so a rewind fallback doesn't corrupt anything
        const nextState = {
          lastLineNumber: existing.state.lastLineNumber,
          parseErrors: existing.state.parseErrors,
          nextByteOffset: existing.state.nextByteOffset,
          hasPartialTrailingLine: false,
          maxStepIndex: existing.state.maxStepIndex,
          rawActiveSteps: [...existing.state.rawActiveSteps],
          rewindEvents: existing.state.rewindEvents.map((e) => ({ ...e })),
        };

        const { sawRewindInChunk } = await streamJsonlChunk(
          transcriptPath,
          existing.nextByteOffset,
          nextState,
        );

        if (!sawRewindInChunk) {
          let newlyHydrated = 0;
          if (hydrateTruncated) {
            newlyHydrated = await hydrateTruncatedSteps(
              nextState.rawActiveSteps,
              fullTranscriptPath,
            );
          }
          const totalHydrated = existing.hydratedStepsCount + newlyHydrated;
          const result = buildTranscriptResult(transcriptPath, stat, nextState, totalHydrated);
          this._stats.incrementalReads++;
          this._touch(key, {
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            nextByteOffset: nextState.nextByteOffset,
            hydrateTruncated,
            fullTranscriptPath,
            hydratedStepsCount: totalHydrated,
            state: nextState,
            result,
          });
          return result;
        }

        // Rewind seen during incremental append: fall back to full re-read
        this._stats.rewindFullReads++;
      }
    }

    // Full read from byte 0
    const state = {
      lastLineNumber: 0,
      parseErrors: 0,
      nextByteOffset: 0,
      hasPartialTrailingLine: false,
      maxStepIndex: -1,
      rawActiveSteps: [],
      rewindEvents: [],
    };
    await streamJsonlChunk(transcriptPath, 0, state);

    let hydratedStepsCount = 0;
    if (hydrateTruncated) {
      hydratedStepsCount = await hydrateTruncatedSteps(state.rawActiveSteps, fullTranscriptPath);
    }

    const result = buildTranscriptResult(transcriptPath, stat, state, hydratedStepsCount);
    this._stats.fullReads++;
    this._touch(key, {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      nextByteOffset: state.nextByteOffset,
      hydrateTruncated,
      fullTranscriptPath,
      hydratedStepsCount,
      state,
      result,
    });
    return result;
  }

  /**
   * Alias for `read(transcriptPath, options)`.
   */
  async get(transcriptPath, options = {}) {
    return this.read(transcriptPath, options);
  }
}
