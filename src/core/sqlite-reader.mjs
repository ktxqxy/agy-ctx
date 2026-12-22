import { copyFileSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  WIRE_TYPES,
  decodeDurationMs,
  decodeFields,
  decodeStringMap,
  decodeTimestampMs,
  getBytes,
  getField,
  getFields,
  getPackedVarints,
  getString,
  getVarint,
} from './protobuf.mjs';

const DEFAULT_MAX_COPY_BYTES = 256 * 1024 * 1024;
const DEFAULT_TEMP_PREFIX = 'agy-ctx-sqlite-';
const MAX_TOKEN_GROUP_DEPTH = 16;

const STEP_TYPE_CHECKPOINT = 23;
const STEP_STATUS_CLEARED = 5;

/**
 * Safe stat wrapper returning null when missing or unreadable.
 * @param {string} targetPath
 * @returns {import('node:fs').Stats | null}
 */
function safeStat(targetPath) {
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Determine whether a thrown error originates from SQLite I/O, locking, or format state.
 * @param {unknown} err
 * @returns {boolean}
 */
function isSqliteError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ code?: unknown, errcode?: unknown, message?: unknown }} */ (err);
  if (e.code === 'ERR_SQLITE_ERROR' || typeof e.errcode === 'number') return true;
  if (typeof e.message === 'string') {
    return /SQLITE_|database is locked|database disk image is malformed|unable to open database|disk I\/O error|file is not a database/i.test(
      e.message,
    );
  }
  return false;
}

/**
 * Encode an absolute filesystem path into a RFC/SQLite-safe `file:` URI with immutable read-only flags.
 * @param {string} dbPath
 * @returns {string}
 */
function toImmutableSqliteUri(dbPath) {
  const absPath = resolve(dbPath).replace(/\\/g, '/');
  const segments = absPath.split('/');
  const encodedSegments = segments.map((seg, idx) => {
    // Preserve Windows drive designator such as "C:" at segment 0
    if (idx === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
    return encodeURIComponent(seg);
  });
  let uriPath = encodedSegments.join('/');
  if (!uriPath.startsWith('/')) {
    uriPath = '/' + uriPath;
  }
  return `file:${uriPath}?mode=ro&immutable=1`;
}

/**
 * Inspect a SQLite database file and its sibling `-wal`, `-shm`, and `-journal` files.
 *
 * @param {string} dbPath
 */
export function inspectWalState(dbPath) {
  const resolvedPath = resolve(dbPath);
  const dbStat = safeStat(resolvedPath);
  const walStat = safeStat(`${resolvedPath}-wal`);
  const shmStat = safeStat(`${resolvedPath}-shm`);
  const journalStat = safeStat(`${resolvedPath}-journal`);

  const exists = Boolean(dbStat?.isFile());
  const dbSizeBytes = exists ? dbStat.size : 0;
  const dbMtimeMs = exists ? dbStat.mtimeMs : 0;

  const hasWal = Boolean(walStat?.isFile());
  const walSizeBytes = hasWal ? walStat.size : 0;
  const walMtimeMs = hasWal ? walStat.mtimeMs : 0;
  const hasActiveWal = hasWal && walSizeBytes > 0;

  const hasShm = Boolean(shmStat?.isFile());
  const shmSizeBytes = hasShm ? shmStat.size : 0;

  const hasJournal = Boolean(journalStat?.isFile());
  const journalSizeBytes = hasJournal ? journalStat.size : 0;
  const hasActiveJournal = hasJournal && journalSizeBytes > 0;

  const needsStaging = hasActiveWal || hasActiveJournal;
  const totalCopyBytes = dbSizeBytes + walSizeBytes + shmSizeBytes + journalSizeBytes;

  return {
    dbPath: resolvedPath,
    exists,
    dbSizeBytes,
    dbMtimeMs,
    hasWal,
    walSizeBytes,
    walMtimeMs,
    hasActiveWal,
    hasShm,
    shmSizeBytes,
    hasJournal,
    journalSizeBytes,
    hasActiveJournal,
    needsStaging,
    totalCopyBytes,
  };
}

/**
 * Copy an optional SQLite sidecar file if it currently exists (ignoring ENOENT races).
 * @param {string} src
 * @param {string} dest
 * @returns {boolean}
 */
function copyOptionalFile(src, dest) {
  try {
    copyFileSync(src, dest);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Open a SQLite database strictly read-only with full WAL safety:
 * 1. If no active `-wal` or `-journal` exists, opens `file:<encoded>?mode=ro&immutable=1`,
 *    reads inside `fn`, and verifies `(size, mtimeMs)` did not mutate mid-read.
 * 2. If active `-wal`/`-journal` exists, signature changed mid-read, or immutable open
 *    encounters a SQLite error, stages `.db` + optional `-wal`/`-shm`/`-journal` into a
 *    unique temp directory under `os.tmpdir()`, opens with `{ readOnly: true }` +
 *    `PRAGMA query_only = ON`, runs `fn`, and always deletes the temp dir in `finally`.
 *
 * Host `.db` files are NEVER opened in writable mode.
 *
 * @template T
 * @param {string} dbPath
 * @param {(db: DatabaseSync, ctx: { readMode: 'immutable' | 'wal-staged', state: ReturnType<typeof inspectWalState>, stagedDbPath?: string }) => T} fn
 * @param {{ maxCopyBytes?: number, forceStaging?: boolean, tempPrefix?: string }} [options]
 * @returns {T}
 */
export function withReadOnlySqlite(dbPath, fn, options = {}) {
  const maxCopyBytes = options.maxCopyBytes ?? DEFAULT_MAX_COPY_BYTES;
  const forceStaging = options.forceStaging === true;
  const tempPrefix = options.tempPrefix ?? DEFAULT_TEMP_PREFIX;

  const initialState = inspectWalState(dbPath);
  if (!initialState.exists) {
    const err = new Error(`SQLite database not found: ${initialState.dbPath}`);
    /** @type {Error & { code?: string }} */ (err).code = 'ENOENT';
    throw err;
  }

  // Strategy A: immutable zero-copy direct read when no active WAL/journal exists
  if (!forceStaging && !initialState.needsStaging) {
    const preSize = initialState.dbSizeBytes;
    const preMtime = initialState.dbMtimeMs;
    const uri = toImmutableSqliteUri(initialState.dbPath);

    let db = null;
    try {
      db = new DatabaseSync(uri, { readOnly: true });
      const result = fn(db, { readMode: 'immutable', state: initialState });
      db.close();
      db = null;

      const afterState = inspectWalState(initialState.dbPath);
      const unchanged =
        afterState.exists &&
        afterState.dbSizeBytes === preSize &&
        afterState.dbMtimeMs === preMtime &&
        !afterState.hasActiveWal &&
        !afterState.hasActiveJournal;

      if (unchanged) {
        return result;
      }
      // Underlying file changed while reading -> fall through to staged copy
    } catch (err) {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close errors
        }
        db = null;
      }
      if (!isSqliteError(err)) {
        throw err;
      }
      // SQLite error on immutable open -> fall through to staged copy
    }
  }

  // Strategy B: WAL/journal-safe temporary staged copy
  const stagedState = inspectWalState(dbPath);
  if (!stagedState.exists) {
    const err = new Error(`SQLite database not found: ${stagedState.dbPath}`);
    /** @type {Error & { code?: string }} */ (err).code = 'ENOENT';
    throw err;
  }

  if (stagedState.totalCopyBytes > maxCopyBytes) {
    const err = new Error(
      `SQLite copy budget exceeded (${stagedState.totalCopyBytes} > ${maxCopyBytes} bytes): ${stagedState.dbPath}`,
    );
    /** @type {Error & { code?: string }} */ (err).code = 'ERR_SQLITE_COPY_BUDGET_EXCEEDED';
    throw err;
  }

  const tempDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const baseName = basename(stagedState.dbPath) || 'snapshot.db';
  const stagedDbPath = join(tempDir, baseName);
  const stagedShmPath = `${stagedDbPath}-shm`;

  try {
    copyFileSync(stagedState.dbPath, stagedDbPath);
    copyOptionalFile(`${stagedState.dbPath}-wal`, `${stagedDbPath}-wal`);
    const copiedShm = copyOptionalFile(`${stagedState.dbPath}-shm`, stagedShmPath);
    copyOptionalFile(`${stagedState.dbPath}-journal`, `${stagedDbPath}-journal`);

    const openAndRead = () => {
      const db = new DatabaseSync(stagedDbPath, { readOnly: true });
      try {
        db.exec('PRAGMA query_only = ON');
        return fn(db, { readMode: 'wal-staged', state: stagedState, stagedDbPath });
      } finally {
        try {
          db.close();
        } catch {
          // ignore close errors
        }
      }
    };

    try {
      return openAndRead();
    } catch (err) {
      if (copiedShm && isSqliteError(err)) {
        // Retry once without copied -shm in case the shm snapshot lagged the -wal copy
        try {
          unlinkSync(stagedShmPath);
        } catch {
          // ignore
        }
        return openAndRead();
      }
      throw err;
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * List table names present in an open SQLite database.
 * @param {DatabaseSync} db
 * @returns {Set<string>}
 */
function listTables(db) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
    .all();
  return new Set(rows.map((r) => String(r.name)));
}

/**
 * Normalize a workspace URI (`file://...`, `vscode-remote://...`, or raw path) into a clean path string.
 * @param {string} uri
 * @returns {string}
 */
function normalizeWorkspaceUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (uri.startsWith('file://') || uri.startsWith('vscode-remote://')) {
    try {
      const parsed = new URL(uri);
      let decoded = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return decoded;
    } catch {
      return uri;
    }
  }
  return uri;
}

/**
 * Decode a Protobuf `ModelUsage` message (`chat_model.f4`, `retry_info.f2`, `steps.metadata.f9`).
 * @param {Uint8Array | Buffer | null | undefined} buf
 */
function decodeModelUsage(buf) {
  if (!buf || buf.length === 0) return null;
  const fields = decodeFields(buf);
  if (fields.length === 0) return null;

  const modelField = getField(fields, 1);
  const modelEnum =
    modelField && modelField.wireType === WIRE_TYPES.VARINT
      ? /** @type {number} */ (modelField.value)
      : null;

  const inputTokens = getVarint(fields, 2, 0);
  const rawOutputTokens = getVarint(fields, 3, 0);
  const cacheReadTokens = getVarint(fields, 5, 0);
  const apiProviderField = getVarint(fields, 6, null);
  const requestId = getString(fields, 7, '') || null;
  const thinkingTokens = getVarint(fields, 9, 0);

  const hasResponseField = fields.some((f) => f.field === 10 && f.wireType === WIRE_TYPES.VARINT);
  let responseTokens = hasResponseField ? getVarint(fields, 10, 0) : 0;
  let outputTokens = rawOutputTokens;

  if (!hasResponseField && outputTokens > 0) {
    responseTokens = Math.max(0, outputTokens - thinkingTokens);
  } else if (outputTokens === 0 && (thinkingTokens > 0 || responseTokens > 0)) {
    outputTokens = thinkingTokens + responseTokens;
  }

  const messageId = getString(fields, 11, '') || null;
  const serviceTier = getString(fields, 13, '') || null;
  const totalPromptTokens = inputTokens + cacheReadTokens;

  return {
    modelEnum,
    inputTokens,
    cacheReadTokens,
    totalPromptTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    apiProvider: apiProviderField,
    requestId,
    messageId,
    serviceTier,
  };
}

/**
 * Recursively decode a child `TokenGroup` node supporting both compact child encoding
 * (`f1: name, f2: children[], f3: numTokens`) and top-level encoding (`f1: name, f4: numTokens, f5: children[]`).
 * @param {Uint8Array} buf
 * @param {number} depth
 */
function decodeChildTokenGroup(buf, depth = 0) {
  if (!buf || buf.length === 0 || depth > MAX_TOKEN_GROUP_DEPTH) {
    return { name: '', numTokens: 0, children: [] };
  }

  const fields = decodeFields(buf);
  const name = getString(fields, 1, '');

  const hasF4Varint = fields.some((f) => f.field === 4 && f.wireType === WIRE_TYPES.VARINT);
  const f5Bytes = getFields(fields, 5).filter((f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED);

  let numTokens;
  let childEntries;

  if (hasF4Varint || f5Bytes.length > 0) {
    numTokens = getVarint(fields, 4, 0);
    childEntries = f5Bytes;
  } else {
    numTokens = getVarint(fields, 3, 0);
    childEntries = getFields(fields, 2).filter((f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED);
  }

  const children = childEntries.map((entry) =>
    decodeChildTokenGroup(/** @type {Uint8Array} */ (entry.value), depth + 1),
  );

  return { name, numTokens, children };
}

/**
 * Decode `ContextWindowMetadata` (`chat_model.f9.f10`) including hierarchical `TokenBreakdown` (`f3`).
 * @param {Uint8Array | null | undefined} buf
 */
function decodeContextWindowMetadata(buf) {
  if (!buf || buf.length === 0) return null;
  const fields = decodeFields(buf);
  if (fields.length === 0) return null;

  const estimatedTokensUsed = getVarint(fields, 1, 0);
  const maxContextTokens = getVarint(fields, 4, 0);

  const groups = [];
  let breakdownTotalTokens = 0;

  const breakdownBytes = getBytes(fields, 3);
  if (breakdownBytes && breakdownBytes.length > 0) {
    const bdFields = decodeFields(breakdownBytes);
    const groupEntries = getFields(bdFields, 1).filter(
      (f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED,
    );

    for (const entry of groupEntries) {
      const gFields = decodeFields(/** @type {Uint8Array} */ (entry.value));
      const name = getString(gFields, 1, '');
      const tokenType = getVarint(gFields, 2, 0);
      const tokenSource = getVarint(gFields, 3, 0);
      const numTokens = getVarint(gFields, 4, 0);
      const childEntries = getFields(gFields, 5).filter(
        (f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED,
      );
      const children = childEntries.map((c) =>
        decodeChildTokenGroup(/** @type {Uint8Array} */ (c.value), 1),
      );
      groups.push({ name, tokenType, tokenSource, numTokens, children });
    }

    const explicitTotal = getVarint(bdFields, 2, 0);
    breakdownTotalTokens =
      explicitTotal > 0 ? explicitTotal : groups.reduce((acc, g) => acc + g.numTokens, 0);
  }

  return {
    estimatedTokensUsed,
    maxContextTokens,
    breakdownTotalTokens,
    groups,
  };
}

/**
 * Decode `trajectory_metadata_blob.data` (`CortexTrajectoryMetadata`).
 * @param {Uint8Array | Buffer | null | undefined} buf
 */
function decodeTrajectoryMetadata(buf) {
  const empty = {
    createdAtMs: null,
    workspaces: [],
    parentConversationId: null,
    rootConversationId: null,
    subagentSpec: null,
    nestingDepth: 0,
    projectId: null,
    worktreeId: null,
  };

  if (!buf || buf.length === 0) return empty;
  const fields = decodeFields(buf);
  if (fields.length === 0) return empty;

  const workspaces = [];
  const seenNormalized = new Set();

  for (const entry of getFields(fields, 1)) {
    if (entry.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
    const wsFields = decodeFields(/** @type {Uint8Array} */ (entry.value));
    const folderUri = getString(wsFields, 1, '');
    if (!folderUri) continue;
    const gitRootUri = getString(wsFields, 2, '') || null;
    const repoMetaBytes = getBytes(wsFields, 3);
    const repoName = repoMetaBytes ? getString(decodeFields(repoMetaBytes), 1, '') || null : null;
    const branch = getString(wsFields, 4, '') || null;
    const normalizedPath = normalizeWorkspaceUri(folderUri);
    seenNormalized.add(normalizedPath);
    workspaces.push({ folderUri, gitRootUri, repoName, branch, normalizedPath });
  }

  // Fallback plain URI strings in f7
  for (const entry of getFields(fields, 7)) {
    if (entry.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
    const folderUri = getString([entry], 7, '');
    if (!folderUri) continue;
    const normalizedPath = normalizeWorkspaceUri(folderUri);
    if (seenNormalized.has(normalizedPath)) continue;
    seenNormalized.add(normalizedPath);
    workspaces.push({
      folderUri,
      gitRootUri: null,
      repoName: null,
      branch: null,
      normalizedPath,
    });
  }

  const createdAtMs = decodeTimestampMs(getBytes(fields, 2));
  const parentConversationId = getString(fields, 5, '') || null;
  const rootConversationId = getString(fields, 6, '') || null;

  let subagentSpec = null;
  const subagentBytes = getBytes(fields, 8);
  if (subagentBytes && subagentBytes.length > 0) {
    const specFields = decodeFields(subagentBytes);
    const typeName = getString(specFields, 1, '');
    const role = getString(specFields, 2, '');
    if (typeName || role) {
      subagentSpec = { typeName, role };
    }
  }

  const nestingDepth = getVarint(fields, 17, 0);
  const projectId = getString(fields, 18, '') || null;
  const worktreeId = getString(fields, 19, '') || null;

  return {
    createdAtMs,
    workspaces,
    parentConversationId,
    rootConversationId,
    subagentSpec,
    nestingDepth,
    projectId,
    worktreeId,
  };
}

/**
 * Decode a `gen_metadata` row (`CortexStepGeneratorMetadata`).
 * @param {number} idx
 * @param {Uint8Array | Buffer | null | undefined} data
 */
function decodeGenerationRow(idx, data) {
  const rootFields = decodeFields(data);
  const stepIndices = getPackedVarints(rootFields, 2);
  let executionId = getString(rootFields, 4, '') || null;
  const error = getString(rootFields, 5, '') || null;

  // CascadePlannerConfig (f3)
  let plannerModelEnum = null;
  let executionModelEnum = null;
  const plannerBytes = getBytes(rootFields, 3);
  if (plannerBytes && plannerBytes.length > 0) {
    const plannerFields = decodeFields(plannerBytes);
    const planModel = getVarint(plannerFields, 1, 0);
    if (planModel > 0) {
      plannerModelEnum = planModel;
    } else {
      const requestedBytes = getBytes(plannerFields, 15);
      if (requestedBytes) {
        const reqModel = getVarint(decodeFields(requestedBytes), 1, 0);
        if (reqModel > 0) plannerModelEnum = reqModel;
      }
    }

    const planExecBytes = getBytes(plannerFields, 60);
    if (planExecBytes && planExecBytes.length > 0) {
      const execModel = getVarint(decodeFields(planExecBytes), 1, 0);
      if (execModel > 0) executionModelEnum = execModel;
    }
  }

  // ChatModelMetadata (f1)
  let modelEnum = null;
  let modelDisplayName = null;
  let responseModel = null;
  let responseModelFull = null;
  let usage = null;
  let contextWindow = null;
  let ttftMs = null;
  let streamingMs = null;
  let retryCount = 0;
  const retries = [];
  let extraMeta = {};

  const chatModelBytes = getBytes(rootFields, 1);
  if (chatModelBytes && chatModelBytes.length > 0) {
    const cmFields = decodeFields(chatModelBytes);
    const cmModel = getVarint(cmFields, 3, 0);
    if (cmModel > 0) modelEnum = cmModel;

    usage = decodeModelUsage(getBytes(cmFields, 4));
    if (modelEnum === null && usage?.modelEnum != null && usage.modelEnum > 0) {
      modelEnum = usage.modelEnum;
    }

    const chatStartBytes = getBytes(cmFields, 9);
    if (chatStartBytes && chatStartBytes.length > 0) {
      const csFields = decodeFields(chatStartBytes);
      contextWindow = decodeContextWindowMetadata(getBytes(csFields, 10));
    }

    ttftMs = decodeDurationMs(getBytes(cmFields, 11));
    streamingMs = decodeDurationMs(getBytes(cmFields, 12));
    retryCount = getVarint(cmFields, 14, 0);

    for (const retryEntry of getFields(cmFields, 17)) {
      if (retryEntry.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
      const rFields = decodeFields(/** @type {Uint8Array} */ (retryEntry.value));
      retries.push({
        error: getString(rFields, 3, '') || null,
        reasonCode: getVarint(rFields, 5, null),
        delayMs: decodeDurationMs(getBytes(rFields, 7)),
        usage: decodeModelUsage(getBytes(rFields, 2)),
      });
    }

    if (retryCount === 0 && retries.length > 0) {
      retryCount = retries.length;
    }

    responseModel = getString(cmFields, 19, '') || null;
    extraMeta = decodeStringMap(cmFields, 20);
    modelDisplayName = getString(cmFields, 21, '') || null;
    responseModelFull = getString(cmFields, 22, '') || null;

    if (!executionId && extraMeta.last_execution_id) {
      executionId = extraMeta.last_execution_id;
    }
  }

  const isOrchestratorExecution = Boolean(
    executionModelEnum !== null &&
      executionModelEnum > 0 &&
      modelEnum !== null &&
      modelEnum === executionModelEnum &&
      plannerModelEnum !== executionModelEnum,
  );

  return {
    idx,
    executionId,
    error,
    stepIndices,
    modelEnum,
    modelDisplayName,
    responseModel,
    responseModelFull,
    apiProvider: usage?.apiProvider ?? null,
    plannerModelEnum,
    executionModelEnum,
    isOrchestratorExecution,
    usage,
    contextWindow,
    ttftMs,
    streamingMs,
    retryCount,
    retries,
    extraMeta,
  };
}

/**
 * Decode error metadata from `step_payload.f24` or `steps.error_details` without dumping raw conversation text.
 * @param {Uint8Array | null} f24Bytes
 * @param {Uint8Array | Buffer | null | undefined} errorDetailsBlob
 */
function decodeStepErrorInfo(f24Bytes, errorDetailsBlob) {
  const tryDecode = (blob) => {
    if (!blob || blob.length === 0) return null;
    const fields = decodeFields(blob);
    if (fields.length === 0) return null;

    const innerBytes = getBytes(fields, 3);
    const targetFields = innerBytes && innerBytes.length > 0 ? decodeFields(innerBytes) : fields;

    const userMsg = getString(targetFields, 1, '');
    const shortError = getString(targetFields, 2, '') || null;
    const errorCodeField = getField(targetFields, 7);
    let errorCode = null;
    if (errorCodeField) {
      if (errorCodeField.wireType === WIRE_TYPES.VARINT) {
        errorCode = /** @type {number} */ (errorCodeField.value);
      } else if (errorCodeField.wireType === WIRE_TYPES.LENGTH_DELIMITED) {
        errorCode = getString([errorCodeField], 7, '') || null;
      }
    }

    if (!shortError && errorCode === null && userMsg.length === 0) {
      return null;
    }

    return {
      errorCode,
      shortError,
      messageLength: userMsg.length,
    };
  };

  return tryDecode(f24Bytes) ?? tryDecode(errorDetailsBlob);
}

/**
 * Extract subagent calls from `step_payload.f143` (step_type 127) or `step_payload.f140` / `toolCall` (step_type 132).
 * @param {Array} payloadFields
 * @param {{ id: string, name: string, argumentsJson: string } | null} toolCall
 */
function decodeSubagentCalls(payloadFields, toolCall) {
  /** @type {Array<{ typeName: string, role: string, conversationId: string | null }>} */
  const calls = [];

  // Direct invoke_subagent step payload (f143)
  const invokeBytes = getBytes(payloadFields, 143);
  if (invokeBytes && invokeBytes.length > 0) {
    const invFields = decodeFields(invokeBytes);
    const specEntries = getFields(invFields, 1).filter(
      (f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED,
    );
    const resultEntries = getFields(invFields, 2).filter(
      (f) => f.wireType === WIRE_TYPES.LENGTH_DELIMITED,
    );
    const count = Math.max(specEntries.length, resultEntries.length);

    for (let i = 0; i < count; i++) {
      const sFields = specEntries[i]
        ? decodeFields(/** @type {Uint8Array} */ (specEntries[i].value))
        : [];
      const rFields = resultEntries[i]
        ? decodeFields(/** @type {Uint8Array} */ (resultEntries[i].value))
        : [];
      const typeName = getString(sFields, 1, '');
      const role = getString(sFields, 2, '');
      const conversationId = getString(rFields, 1, '') || null;
      if (typeName || role || conversationId) {
        calls.push({ typeName, role, conversationId });
      }
    }
    return calls;
  }

  // Generic tool wrapper (f140) or toolCall named invoke_subagent
  const genericBytes = getBytes(payloadFields, 140);
  let isGenericSubagent = toolCall?.name === 'invoke_subagent';
  let extractedConvId = null;
  let extractedTypeName = '';
  let extractedRole = '';

  if (genericBytes && genericBytes.length > 0) {
    const gFields = decodeFields(genericBytes);
    const anyBytes = getBytes(gFields, 6);
    if (anyBytes && anyBytes.length > 0) {
      const anyFields = decodeFields(anyBytes);
      const typeUrl = getString(anyFields, 1, '');
      if (typeUrl.includes('InvokeSubagent')) {
        isGenericSubagent = true;
        const valBytes = getBytes(anyFields, 2);
        if (valBytes && valBytes.length > 0) {
          const valFields = decodeFields(valBytes);
          const maybeSpec = getBytes(valFields, 1);
          if (maybeSpec && maybeSpec.length > 0) {
            const specFields = decodeFields(maybeSpec);
            extractedTypeName = getString(specFields, 1, '');
            extractedRole = getString(specFields, 2, '');
          }
          const maybeRes = getBytes(valFields, 2);
          if (maybeRes && maybeRes.length > 0) {
            extractedConvId = getString(decodeFields(maybeRes), 1, '') || null;
          }
        }
      }
    }

    if (isGenericSubagent && !extractedConvId) {
      const resultBytes = getBytes(gFields, 2);
      if (resultBytes && resultBytes.length > 0) {
        const resFields = decodeFields(resultBytes);
        for (const f of resFields) {
          if (f.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
          const text = getString([f], f.field, '');
          const match = /"conversationId"\s*:\s*"([^"]+)"/.exec(text);
          if (match) {
            extractedConvId = match[1];
            break;
          }
        }
      }
    }
  }

  if (isGenericSubagent) {
    if (toolCall?.argumentsJson && (!extractedTypeName || !extractedRole)) {
      try {
        const parsed = JSON.parse(toolCall.argumentsJson);
        if (parsed && typeof parsed === 'object') {
          if (!extractedTypeName && typeof (parsed.TypeName ?? parsed.typeName) === 'string') {
            extractedTypeName = parsed.TypeName ?? parsed.typeName;
          }
          if (!extractedRole && typeof (parsed.Role ?? parsed.role) === 'string') {
            extractedRole = parsed.Role ?? parsed.role;
          }
        }
      } catch {
        // ignore non-JSON args
      }
    }
    calls.push({
      typeName: extractedTypeName,
      role: extractedRole,
      conversationId: extractedConvId,
    });
  }

  return calls;
}

/**
 * Decode a single `steps` table row into a privacy-safe analytics record.
 * Raw prompt/response/thinking/summary bodies are measured as lengths, never copied verbatim.
 *
 * @param {Record<string, unknown>} row
 * @param {string} currentConversationId
 */
function decodeStepRow(row, currentConversationId) {
  const idx = Number(row.idx ?? 0);
  const stepType = Number(row.step_type ?? 0);
  const status = Number(row.status ?? 0);
  const hasSubtrajectory = Boolean(row.has_subtrajectory);

  const payloadFields = decodeFields(/** @type {Uint8Array | null} */ (row.step_payload));
  const rawMetaBytes =
    row.metadata && /** @type {Uint8Array} */ (row.metadata).length > 0
      ? /** @type {Uint8Array} */ (row.metadata)
      : getBytes(payloadFields, 5);
  const metaFields = decodeFields(rawMetaBytes);

  const createdAtMs = decodeTimestampMs(getBytes(metaFields, 1));
  const finishedGeneratingAtMs = decodeTimestampMs(getBytes(metaFields, 7));
  const completedAtMs = decodeTimestampMs(getBytes(metaFields, 8));
  const startedAtMs = decodeTimestampMs(getBytes(metaFields, 32));

  const modelUsage = decodeModelUsage(getBytes(metaFields, 9));
  const generatorModelRaw = getVarint(metaFields, 11, 0);
  const generatorModelEnum = generatorModelRaw > 0 ? generatorModelRaw : null;
  const executionId = getString(metaFields, 12, '') || null;
  const toolSummary = getString(metaFields, 30, '') || null;

  // ToolCall (metadata.f4)
  let toolCall = null;
  const toolCallBytes = getBytes(metaFields, 4);
  if (toolCallBytes && toolCallBytes.length > 0) {
    const tcFields = decodeFields(toolCallBytes);
    const id = getString(tcFields, 1, '');
    const name = getString(tcFields, 2, '');
    const argumentsJson = getString(tcFields, 3, '');
    if (id || name || argumentsJson) {
      toolCall = { id, name, argumentsJson };
    }
  }

  // Fork origin detection (metadata.f20)
  let originCascadeId = null;
  const sourceStepInfoBytes = getBytes(metaFields, 20);
  if (sourceStepInfoBytes && sourceStepInfoBytes.length > 0) {
    const ssiFields = decodeFields(sourceStepInfoBytes);
    originCascadeId = getString(ssiFields, 4, '') || null;
  }
  const isClonedFromFork = Boolean(
    originCascadeId && currentConversationId && originCascadeId !== currentConversationId,
  );

  // Error info (step_payload.f24 or steps.error_details)
  const errorInfo = decodeStepErrorInfo(
    getBytes(payloadFields, 24),
    /** @type {Uint8Array | null} */ (row.error_details),
  );

  // Checkpoint / compaction metadata (step_type === 23 or step_payload.f30)
  let checkpoint = null;
  const checkpointBytes = getBytes(payloadFields, 30);
  const hasF30 = Boolean(checkpointBytes && checkpointBytes.length > 0);
  if (stepType === STEP_TYPE_CHECKPOINT || hasF30) {
    const cpFields = hasF30 ? decodeFields(checkpointBytes) : [];
    const hasSeq = cpFields.some((f) => f.field === 1 && f.wireType === WIRE_TYPES.VARINT);
    const sequenceIndex = hasSeq ? getVarint(cpFields, 1, 0) : null;
    const summaryText = getString(cpFields, 5, '');
    const summaryLength = summaryText.length;
    const isCleared = status === STEP_STATUS_CLEARED;

    const hasStart = cpFields.some((f) => f.field === 11 && f.wireType === WIRE_TYPES.VARINT);
    const hasEnd = cpFields.some((f) => f.field === 12 && f.wireType === WIRE_TYPES.VARINT);
    const stepRange =
      hasStart || hasEnd
        ? {
            start: hasStart ? getVarint(cpFields, 11, 0) : null,
            end: hasEnd ? getVarint(cpFields, 12, 0) : null,
          }
        : null;

    const isCompaction = summaryLength > 0 || (isCleared && (modelUsage !== null || hasF30));

    checkpoint = {
      isCompaction,
      sequenceIndex,
      summaryLength,
      isCleared,
      stepRange,
      usage: modelUsage,
    };
  }

  // Planner response lengths & tool calls (step_payload.f20) — NO raw text retained
  let plannerThinkingLen = 0;
  let plannerResponseLen = 0;
  const plannerToolCalls = [];
  const plannerRespBytes = getBytes(payloadFields, 20);
  if (plannerRespBytes && plannerRespBytes.length > 0) {
    const prFields = decodeFields(plannerRespBytes);
    const resp = getString(prFields, 1, '');
    const modifiedResp = getString(prFields, 8, '');
    plannerResponseLen = resp.length > 0 ? resp.length : modifiedResp.length;

    const thinking = getString(prFields, 3, '');
    const rawThinking = getString(prFields, 16, '');
    plannerThinkingLen = thinking.length > 0 ? thinking.length : rawThinking.length;

    for (const tcEntry of getFields(prFields, 7)) {
      if (tcEntry.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
      const tcFields = decodeFields(/** @type {Uint8Array} */ (tcEntry.value));
      const id = getString(tcFields, 1, '');
      const name = getString(tcFields, 2, '');
      const argumentsJson = getString(tcFields, 3, '');
      if (id || name) {
        plannerToolCalls.push({ id, name, argumentsJson });
      }
    }
  }

  const subagentCalls = decodeSubagentCalls(payloadFields, toolCall);

  return {
    idx,
    stepType,
    status,
    hasSubtrajectory,
    createdAtMs,
    startedAtMs,
    completedAtMs,
    finishedGeneratingAtMs,
    executionId,
    generatorModelEnum,
    originCascadeId,
    isClonedFromFork,
    toolCall,
    toolSummary,
    modelUsage,
    errorInfo,
    checkpoint,
    subagentCalls,
    plannerThinkingLen,
    plannerResponseLen,
    plannerToolCalls,
  };
}

/**
 * Decode a `parent_references` row (`f1` refId, `f2` stepIndex, `f4` stepType, `f6` parentCascadeId).
 * @param {number} idx
 * @param {Uint8Array | Buffer | null | undefined} data
 */
function decodeParentReferenceRow(idx, data) {
  const fields = decodeFields(data);
  const hasStepIndex = fields.some((f) => f.field === 2 && f.wireType === WIRE_TYPES.VARINT);
  const hasStepType = fields.some((f) => f.field === 4 && f.wireType === WIRE_TYPES.VARINT);
  return {
    idx,
    refId: getString(fields, 1, '') || null,
    stepIndex: hasStepIndex ? getVarint(fields, 2, 0) : null,
    stepType: hasStepType ? getVarint(fields, 4, 0) : null,
    parentCascadeId: getString(fields, 6, '') || null,
  };
}

/**
 * Read and decode an Antigravity per-conversation SQLite database (`conversations/<uuid>.db`).
 * Strictly read-only and WAL-safe. Does not leak raw prompt or response text.
 *
 * @param {string} dbPath
 * @param {{ maxCopyBytes?: number, forceStaging?: boolean, tempPrefix?: string }} [options]
 */
export function readConversationDb(dbPath, options = {}) {
  const fallbackConvId = basename(dbPath).replace(/\.db$/i, '');

  return withReadOnlySqlite(
    dbPath,
    (db, { readMode, state }) => {
      const tables = listTables(db);

      let trajectoryId = null;
      let conversationId = fallbackConvId;
      let trajectoryType = null;
      let sourceEnum = null;

      if (tables.has('trajectory_meta')) {
        const metaRow = db
          .prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1')
          .get();
        if (metaRow) {
          trajectoryId = metaRow.trajectory_id != null ? String(metaRow.trajectory_id) : null;
          if (metaRow.cascade_id != null && String(metaRow.cascade_id).length > 0) {
            conversationId = String(metaRow.cascade_id);
          }
          trajectoryType = metaRow.trajectory_type != null ? Number(metaRow.trajectory_type) : null;
          sourceEnum = metaRow.source != null ? Number(metaRow.source) : null;
        }
      }

      let metadata = decodeTrajectoryMetadata(null);
      if (tables.has('trajectory_metadata_blob')) {
        const blobRow =
          db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get() ??
          db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (blobRow?.data) {
          metadata = decodeTrajectoryMetadata(/** @type {Uint8Array} */ (blobRow.data));
        }
      }

      const generations = [];
      if (tables.has('gen_metadata')) {
        const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
        for (const row of genRows) {
          generations.push(decodeGenerationRow(Number(row.idx), /** @type {Uint8Array} */ (row.data)));
        }
      }

      const steps = [];
      if (tables.has('steps')) {
        const stepRows = db
          .prepare(
            'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, step_payload FROM steps ORDER BY idx ASC',
          )
          .all();
        for (const row of stepRows) {
          steps.push(decodeStepRow(row, conversationId));
        }
      }

      const parentReferences = [];
      if (tables.has('parent_references')) {
        const refRows = db.prepare('SELECT idx, data FROM parent_references ORDER BY idx ASC').all();
        for (const row of refRows) {
          parentReferences.push(
            decodeParentReferenceRow(Number(row.idx), /** @type {Uint8Array} */ (row.data)),
          );
        }
      }

      let compactionCount = 0;
      let forkedStepCount = 0;
      let earliestMs = metadata.createdAtMs;
      let latestMs = metadata.createdAtMs;

      const considerTimestamp = (ts) => {
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return;
        if (earliestMs === null || ts < earliestMs) earliestMs = ts;
        if (latestMs === null || ts > latestMs) latestMs = ts;
      };

      for (const step of steps) {
        if (step.checkpoint?.isCompaction) compactionCount++;
        if (step.isClonedFromFork) forkedStepCount++;
        considerTimestamp(step.createdAtMs);
        considerTimestamp(step.startedAtMs);
        considerTimestamp(step.completedAtMs);
        considerTimestamp(step.finishedGeneratingAtMs);
      }

      return {
        conversationId,
        trajectoryId,
        trajectoryType,
        sourceEnum,
        readMode,
        dbSizeBytes: state.dbSizeBytes,
        dbMtimeMs: state.dbMtimeMs,
        metadata,
        generations,
        steps,
        parentReferences,
        summary: {
          generationCount: generations.length,
          stepCount: steps.length,
          compactionCount,
          forkedStepCount,
          earliestMs,
          latestMs,
        },
      };
    },
    options,
  );
}

/**
 * Parse a SQLite DATETIME column (ISO string, space-separated UTC datetime, or epoch number) to ms.
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseSqliteDatetimeMs(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    return n > 1e12 ? n : n * 1000;
  }
  const normalized = str.includes('T')
    ? str
    : str.replace(' ', 'T') + (/[Zz]|[+-]\d{2}:?\d{2}$/.test(str) ? '' : 'Z');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Parse a `workspace_uris` column string into an array of workspace URI strings.
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseWorkspaceUrisColumn(raw) {
  if (raw == null || raw === '') return [];
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => typeof x === 'string' && x.length > 0);
      }
    } catch {
      // fall through
    }
  }
  return str
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Read summary index records from `conversation_summaries.db`.
 * Gracefully returns `[]` if the file or `conversation_summaries` table is missing.
 *
 * @param {string} dbPath
 * @param {{ maxCopyBytes?: number, forceStaging?: boolean, tempPrefix?: string, includePreview?: boolean }} [options]
 */
export function readConversationSummariesDb(dbPath, options = {}) {
  if (!dbPath || !inspectWalState(dbPath).exists) {
    return [];
  }

  const includePreview = options.includePreview === true;

  return withReadOnlySqlite(
    dbPath,
    (db) => {
      const tables = listTables(db);
      if (!tables.has('conversation_summaries')) {
        return [];
      }

      const colRows = db.prepare('PRAGMA table_info(conversation_summaries)').all();
      const colNames = new Set(colRows.map((c) => String(c.name)));
      if (!colNames.has('conversation_id')) {
        return [];
      }

      const candidateColumns = [
        'conversation_id',
        'title',
        'preview',
        'step_count',
        'last_modified_time',
        'workspace_uris',
        'status',
        'source',
        'project_id',
        'agent_name',
        'parent_conversation_id',
        'nesting_depth',
        'battle_id',
        'winning_conversation_id',
        'not_fully_idle',
        'killed',
        'last_user_input_time',
        'last_user_input_step_index',
        'raw_summary',
        'group_id',
      ];

      const selectedCols = candidateColumns.filter((c) => colNames.has(c));
      const orderClause = colNames.has('last_modified_time')
        ? ' ORDER BY last_modified_time DESC'
        : '';
      const rows = db
        .prepare(`SELECT ${selectedCols.join(', ')} FROM conversation_summaries${orderClause}`)
        .all();

      return rows.map((row) => {
        const rawFields = row.raw_summary
          ? decodeFields(/** @type {Uint8Array} */ (row.raw_summary))
          : [];

        const rawStepCount = rawFields.length > 0 ? getVarint(rawFields, 2, null) : null;
        const rawLastModMs = rawFields.length > 0 ? decodeTimestampMs(getBytes(rawFields, 3)) : null;
        const runStatusEnum = rawFields.length > 0 ? getVarint(rawFields, 5, null) : null;
        const createdAtMs = rawFields.length > 0 ? decodeTimestampMs(getBytes(rawFields, 7)) : null;
        const sourceEnum = rawFields.length > 0 ? getVarint(rawFields, 20, null) : null;
        const rawNotFullyIdle = rawFields.length > 0 ? getVarint(rawFields, 21, 0) : 0;
        const trajectoryType = rawFields.length > 0 ? getVarint(rawFields, 22, null) : null;
        const rawKilled = rawFields.length > 0 ? getVarint(rawFields, 23, 0) : 0;
        const forkParentConversationId =
          rawFields.length > 0 ? getString(rawFields, 24, '') || null : null;

        let archived = false;
        let annotationTitle = null;
        const sideQuestionIds = [];
        const annotationsBytes = rawFields.length > 0 ? getBytes(rawFields, 15) : null;
        if (annotationsBytes && annotationsBytes.length > 0) {
          const annFields = decodeFields(annotationsBytes);
          annotationTitle = getString(annFields, 1, '') || null;
          archived = getVarint(annFields, 4, 0) !== 0;
          for (const sq of getFields(annFields, 17)) {
            if (sq.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
            const id = getString([sq], 17, '');
            if (id) sideQuestionIds.push(id);
          }
        }

        const previewStr = row.preview != null ? String(row.preview) : '';
        const workspaceUris = parseWorkspaceUrisColumn(row.workspace_uris);

        return {
          conversationId: String(row.conversation_id),
          title: (row.title != null && String(row.title)) || annotationTitle || null,
          ...(includePreview ? { preview: previewStr || null } : {}),
          previewLength: previewStr.length,
          stepCount:
            row.step_count != null ? Number(row.step_count) : (rawStepCount ?? 0),
          lastModifiedMs: parseSqliteDatetimeMs(row.last_modified_time) ?? rawLastModMs,
          createdAtMs,
          lastUserInputMs: parseSqliteDatetimeMs(row.last_user_input_time),
          lastUserInputStepIndex:
            row.last_user_input_step_index != null ? Number(row.last_user_input_step_index) : null,
          workspaceUris,
          normalizedWorkspaces: workspaceUris.map(normalizeWorkspaceUri),
          status: row.status != null ? String(row.status) : null,
          runStatusEnum,
          source: row.source != null ? String(row.source) : null,
          sourceEnum,
          projectId: row.project_id != null && String(row.project_id) ? String(row.project_id) : null,
          agentName: row.agent_name != null && String(row.agent_name) ? String(row.agent_name) : null,
          parentConversationId:
            row.parent_conversation_id != null && String(row.parent_conversation_id)
              ? String(row.parent_conversation_id)
              : null,
          forkParentConversationId,
          nestingDepth: row.nesting_depth != null ? Number(row.nesting_depth) : 0,
          battleId: row.battle_id != null && String(row.battle_id) ? String(row.battle_id) : null,
          winningConversationId:
            row.winning_conversation_id != null && String(row.winning_conversation_id)
              ? String(row.winning_conversation_id)
              : null,
          notFullyIdle: Boolean(row.not_fully_idle || rawNotFullyIdle),
          killed: Boolean(row.killed || rawKilled),
          archived,
          trajectoryType,
          groupId: row.group_id != null && String(row.group_id) ? String(row.group_id) : null,
          sideQuestionIds,
        };
      });
    },
    options,
  );
}
