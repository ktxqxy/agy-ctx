import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  WIRE_TYPES,
  concatBytes,
  decodeDurationMs,
  decodeFields,
  decodeStringMap,
  decodeTimestampMs,
  encodeBytesField,
  encodeStringField,
  encodeTag,
  encodeVarint,
  encodeVarintField,
  getBigVarint,
  getBytes,
  getField,
  getFields,
  getPackedVarints,
  getString,
  getVarint,
} from '../src/core/protobuf.mjs';
import {
  discoverConversations,
  discoverDataRoots,
  findConversationArtifacts,
  resolveWorkspaceCustomizationPaths,
} from '../src/core/source-discovery.mjs';
import {
  inspectWalState,
  readConversationDb,
  readConversationSummariesDb,
  withReadOnlySqlite,
} from '../src/core/sqlite-reader.mjs';

/**
 * Helper to encode a google.protobuf.Timestamp or Duration message.
 */
function encodeSecondsNanos(seconds, nanos = 0) {
  const parts = [];
  if (seconds !== 0) parts.push(encodeVarintField(1, seconds));
  if (nanos !== 0) parts.push(encodeVarintField(2, nanos));
  return concatBytes(parts);
}

/**
 * Helper to encode a protobuf map<string, string> entry at `fieldNum`.
 */
function encodeMapEntryField(fieldNum, key, value) {
  return encodeBytesField(fieldNum, concatBytes(encodeStringField(1, key), encodeStringField(2, value)));
}

/**
 * Helper to build a synthetic ModelUsage protobuf blob.
 */
function buildModelUsageBlob({
  modelEnum = 1532,
  inputTokens = 12_000,
  cacheReadTokens = 88_000,
  outputTokens = 4_500,
  thinkingTokens = 3_200,
  responseTokens = 1_300,
  apiProvider = 24,
  requestId = 'req-synthetic-001',
  messageId = 'msg-synthetic-001',
  serviceTier = 'standard',
  omitResponseField = false,
} = {}) {
  const parts = [
    encodeVarintField(1, modelEnum),
    encodeVarintField(2, inputTokens),
    encodeVarintField(3, outputTokens),
    encodeVarintField(5, cacheReadTokens),
    encodeVarintField(6, apiProvider),
    encodeStringField(7, requestId),
    encodeVarintField(9, thinkingTokens),
  ];
  if (!omitResponseField) {
    parts.push(encodeVarintField(10, responseTokens));
  }
  if (messageId) parts.push(encodeStringField(11, messageId));
  if (serviceTier) parts.push(encodeStringField(13, serviceTier));
  return concatBytes(parts);
}

/**
 * Create standard Antigravity per-conversation SQLite tables on an open DatabaseSync.
 */
function createConversationSchema(db) {
  db.exec(`
    CREATE TABLE trajectory_meta (
      trajectory_id TEXT PRIMARY KEY,
      cascade_id TEXT,
      trajectory_type INTEGER,
      source INTEGER
    );
    CREATE TABLE trajectory_metadata_blob (
      id TEXT PRIMARY KEY DEFAULT 'main',
      data BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      has_subtrajectory NUMERIC NOT NULL DEFAULT 0,
      metadata BLOB,
      error_details BLOB,
      permissions BLOB,
      task_details BLOB,
      render_info BLOB,
      step_payload BLOB,
      step_format INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE parent_references (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
  `);
}

/**
 * Populate a rich synthetic conversation database matching protocol-spec.md wire tags.
 */
function populateSyntheticConversation(db, {
  conversationId = '11111111-2222-4333-8444-555555555555',
  trajectoryId = 'traj-synthetic-01',
  parentConvId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
} = {}) {
  db.prepare(
    'INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)',
  ).run(trajectoryId, conversationId, 4, 17);

  // trajectory_metadata_blob
  const ws1 = concatBytes(
    encodeStringField(1, 'file:///workspace/projects/demo-app'),
    encodeStringField(2, 'file:///workspace/projects/demo-app'),
    encodeBytesField(3, encodeStringField(1, 'demo-app')),
    encodeStringField(4, 'main'),
  );
  const ws2 = concatBytes(
    encodeStringField(1, 'vscode-remote://ssh-remote+devbox/srv/repos/tool%20kit'),
    encodeStringField(4, 'feat/ctx'),
  );
  const metaBlob = concatBytes(
    encodeBytesField(1, ws1),
    encodeBytesField(1, ws2),
    encodeBytesField(2, encodeSecondsNanos(1_760_000_000, 500_000_000)),
    encodeStringField(5, parentConvId),
    encodeStringField(6, '00000000-0000-4000-8000-000000000001'),
    encodeStringField(7, 'file:///workspace/projects/demo-app'), // duplicate -> deduped
    encodeStringField(7, 'file:///workspace/projects/extra-lib'),
    encodeBytesField(8, concatBytes(encodeStringField(1, 'general_purpose'), encodeStringField(2, 'worker'))),
    encodeVarintField(17, 1),
    encodeStringField(18, 'proj-synthetic-42'),
    encodeStringField(19, 'wt-alpha'),
  );
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(metaBlob);

  // ContextWindowMetadata with 3-level hierarchical TokenBreakdown
  // Mix compact child shape (f1, f2 children, f3 numTokens) and top-level child shape (f1, f2, f3, f4, f5)
  const leafSkillA = concatBytes(encodeStringField(1, 'code-audit'), encodeVarintField(3, 1_800));
  const leafSkillB = concatBytes(encodeStringField(1, 'perf-check'), encodeVarintField(3, 1_200));
  const branchSkills = concatBytes(
    encodeStringField(1, 'skills'),
    encodeBytesField(2, leafSkillA),
    encodeBytesField(2, leafSkillB),
    encodeVarintField(3, 3_000),
  );
  const topLevelShapedChild = concatBytes(
    encodeStringField(1, 'identity'),
    encodeVarintField(2, 1),
    encodeVarintField(3, 1),
    encodeVarintField(4, 2_000),
  );
  const sysGroup = concatBytes(
    encodeStringField(1, 'System Prompt'),
    encodeVarintField(2, 1),
    encodeVarintField(3, 1),
    encodeVarintField(4, 5_000),
    encodeBytesField(5, topLevelShapedChild),
    encodeBytesField(5, branchSkills),
  );
  const chatGroup = concatBytes(
    encodeStringField(1, 'Chat Messages'),
    encodeVarintField(2, 7),
    encodeVarintField(3, 2),
    encodeVarintField(4, 95_000),
  );
  const breakdown = concatBytes(
    encodeBytesField(1, sysGroup),
    encodeBytesField(1, chatGroup),
    encodeVarintField(2, 100_000),
  );
  const ctxWindow = concatBytes(
    encodeVarintField(1, 100_000),
    encodeVarintField(2, 2),
    encodeBytesField(3, breakdown),
    encodeVarintField(4, 512_000),
  );
  const chatStart = concatBytes(
    encodeVarintField(1, 0),
    encodeBytesField(10, ctxWindow),
  );

  // Generation 0: Orchestrator execution model (planner = 1537, execution = 1427, chat_model.f3 = 1427)
  const retryUsage = buildModelUsageBlob({
    modelEnum: 1427,
    inputTokens: 1_000,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
  });
  const retryInfo = concatBytes(
    encodeBytesField(2, retryUsage),
    encodeStringField(3, 'RESOURCE_EXHAUSTED'),
    encodeVarintField(5, 429),
    encodeBytesField(7, encodeSecondsNanos(2, 500_000_000)),
  );
  const gen0ChatModel = concatBytes(
    encodeVarintField(3, 1427),
    encodeBytesField(
      4,
      buildModelUsageBlob({
        modelEnum: 1427,
        inputTokens: 12_000,
        cacheReadTokens: 88_000,
        outputTokens: 4_500,
        thinkingTokens: 3_200,
        responseTokens: 1_300,
        apiProvider: 24,
        requestId: 'req-gen-0',
        messageId: 'msg-gen-0',
        serviceTier: 'priority',
      }),
    ),
    encodeBytesField(9, chatStart),
    encodeBytesField(11, encodeSecondsNanos(1, 250_000_000)),
    encodeBytesField(12, encodeSecondsNanos(4, 750_000_000)),
    encodeVarintField(14, 1),
    encodeBytesField(17, retryInfo),
    encodeStringField(19, 'gemini-4-carbon'),
    encodeMapEntryField(20, 'request_id', 'req-gen-0'),
    encodeMapEntryField(20, 'last_execution_id', 'exec-0'),
    encodeStringField(21, 'Gemini Carbon (High)'),
    encodeStringField(22, 'gemini-4-carbon-high-2026'),
  );
  const plannerConfig = concatBytes(
    encodeVarintField(1, 1537),
    encodeBytesField(60, encodeVarintField(1, 1427)),
  );
  // Packed step_indices [1, 2]
  const packedSteps = concatBytes(encodeVarint(1), encodeVarint(2));
  const gen0Blob = concatBytes(
    encodeBytesField(1, gen0ChatModel),
    encodeBytesField(2, packedSteps),
    encodeBytesField(3, plannerConfig),
    encodeStringField(4, 'exec-0'),
  );
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(
    0,
    gen0Blob,
    gen0Blob.length,
  );

  // Step 0: Forked step cloned from parent conversation
  const step0Meta = concatBytes(
    encodeBytesField(1, encodeSecondsNanos(1_760_000_010, 0)),
    encodeBytesField(8, encodeSecondsNanos(1_760_000_012, 0)),
    encodeBytesField(20, concatBytes(encodeVarintField(2, 0), encodeStringField(4, parentConvId))),
  );
  const step0Payload = concatBytes(
    encodeVarintField(1, 14),
    encodeBytesField(19, encodeStringField(1, 'SENSITIVE_USER_PROMPT_MUST_NOT_LEAK')),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(0, 14, 3, 0, step0Meta, step0Payload);

  // Step 1: Planner response with thinking + response + tool call (must record lengths only, not raw text!)
  const secretThinking = 'PRIVATE_THINKING_CHAIN_XYZ_12345';
  const secretResponse = 'PRIVATE_VISIBLE_RESPONSE_ABC_67890';
  const step1Meta = concatBytes(
    encodeBytesField(1, encodeSecondsNanos(1_760_000_020, 0)),
    encodeBytesField(7, encodeSecondsNanos(1_760_000_025, 0)),
    encodeBytesField(8, encodeSecondsNanos(1_760_000_026, 0)),
    encodeBytesField(32, encodeSecondsNanos(1_760_000_021, 0)),
    encodeVarintField(11, 1427),
    encodeStringField(12, 'exec-0'),
    encodeBytesField(20, concatBytes(encodeVarintField(2, 1), encodeStringField(4, conversationId))), // same cascade -> NOT forked
  );
  const plannerToolCall = concatBytes(
    encodeStringField(1, 'tc-1'),
    encodeStringField(2, 'read_file'),
    encodeStringField(3, '{"Path":"/workspace/projects/demo-app/README.md"}'),
  );
  const step1Payload = concatBytes(
    encodeVarintField(1, 15),
    encodeBytesField(
      20,
      concatBytes(
        encodeStringField(1, secretResponse),
        encodeStringField(3, secretThinking),
        encodeBytesField(7, plannerToolCall),
      ),
    ),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(1, 15, 3, 0, step1Meta, step1Payload);

  // Step 2: Generic tool invoking subagent
  const step2Meta = concatBytes(
    encodeBytesField(1, encodeSecondsNanos(1_760_000_030, 0)),
    encodeBytesField(8, encodeSecondsNanos(1_760_000_035, 0)),
    encodeBytesField(
      4,
      concatBytes(
        encodeStringField(1, 'tc-2'),
        encodeStringField(2, 'invoke_subagent'),
        encodeStringField(3, '{"TypeName":"research","Role":"explorer"}'),
      ),
    ),
    encodeStringField(30, 'Spawned explorer subagent'),
  );
  const genericSubagentAny = concatBytes(
    encodeStringField(1, 'type.googleapis.com/exa.cortex.core.tools.InvokeSubagent'),
    encodeBytesField(2, new Uint8Array(0)),
  );
  const genericResult = encodeStringField(
    1,
    '{"conversationId":"sub-conv-9999","logAbsoluteUri":"file:///tmp/log"}',
  );
  const step2Payload = concatBytes(
    encodeVarintField(1, 132),
    encodeBytesField(
      140,
      concatBytes(encodeBytesField(2, genericResult), encodeBytesField(6, genericSubagentAny)),
    ),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(2, 132, 3, 1, step2Meta, step2Payload);

  // Step 3: Active compaction CHECKPOINT (step_type = 23, f30.f5 summary + metadata.f9 usage)
  const compactionSummaryText = 'SYNTHETIC_COMPACTION_SUMMARY_BODY_DO_NOT_LEAK_VERBATIM';
  const cpUsage = buildModelUsageBlob({
    modelEnum: 1427,
    inputTokens: 5_000,
    cacheReadTokens: 495_000,
    outputTokens: 6_000,
    thinkingTokens: 2_000,
    responseTokens: 4_000,
  });
  const step3Meta = concatBytes(
    encodeBytesField(1, encodeSecondsNanos(1_760_000_040, 0)),
    encodeBytesField(8, encodeSecondsNanos(1_760_000_045, 0)),
    encodeBytesField(9, cpUsage),
  );
  const step3Payload = concatBytes(
    encodeVarintField(1, 23),
    encodeBytesField(
      30,
      concatBytes(
        encodeVarintField(1, 2),
        encodeStringField(5, compactionSummaryText),
        encodeVarintField(11, 0),
        encodeVarintField(12, 2),
      ),
    ),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(3, 23, 3, 0, step3Meta, step3Payload);

  // Step 4: Superseded CLEARED compaction CHECKPOINT (status = 5, f30 stripped, metadata.f9 present)
  const step4Meta = concatBytes(
    encodeBytesField(1, encodeSecondsNanos(1_760_000_038, 0)),
    encodeBytesField(9, buildModelUsageBlob({ inputTokens: 1_000, cacheReadTokens: 200_000, outputTokens: 2_500, thinkingTokens: 500, responseTokens: 2_000 })),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(4, 23, 5, 0, step4Meta, encodeVarintField(1, 23));

  // Step 5: Non-compaction metadata CHECKPOINT (step_type = 23, status = 3, empty f30.f5)
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(5, 23, 3, 0, encodeBytesField(1, encodeSecondsNanos(1_760_000_046, 0)), encodeBytesField(30, encodeVarintField(1, 0)));

  // Step 6: Direct invoke_subagent (step_type = 127, f143) + error_message on step 7
  const step6Payload = concatBytes(
    encodeVarintField(1, 127),
    encodeBytesField(
      143,
      concatBytes(
        encodeBytesField(1, concatBytes(encodeStringField(1, 'coder'), encodeStringField(2, 'wave-0a'))),
        encodeBytesField(2, encodeStringField(1, 'sub-direct-001')),
      ),
    ),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(6, 127, 3, 1, encodeBytesField(1, encodeSecondsNanos(1_760_000_050, 0)), step6Payload);

  const step7Payload = concatBytes(
    encodeVarintField(1, 17),
    encodeBytesField(
      24,
      encodeBytesField(
        3,
        concatBytes(
          encodeStringField(1, 'Detailed user-visible error message text'),
          encodeStringField(2, 'RATE_LIMIT'),
          encodeVarintField(7, 429),
        ),
      ),
    ),
  );
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(7, 17, 7, 0, encodeBytesField(1, encodeSecondsNanos(1_760_000_060, 0)), step7Payload);

  // parent_references
  const parentRef = concatBytes(
    encodeStringField(1, 'fork-ref-0'),
    encodeVarintField(2, 12),
    encodeVarintField(4, 15),
    encodeStringField(6, parentConvId),
  );
  db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(0, parentRef);

  return {
    secretThinking,
    secretResponse,
    compactionSummaryText,
  };
}

describe('protobuf wire codec', () => {
  it('roundtrips varints including 0, large 64-bit BigInts, and signed negative values', () => {
    const bigVal = (1n << 62n) + 987_654_321n;
    const maxU64 = 0xffff_ffff_ffff_ffffn;
    const payload = concatBytes(
      encodeVarintField(1, 0),
      encodeVarintField(2, 512_000),
      encodeVarintField(3, bigVal),
      encodeVarintField(4, maxU64),
      encodeVarintField(5, -42n),
    );

    const fields = decodeFields(payload);
    assert.equal(fields.length, 5);
    assert.equal(getVarint(fields, 1, 99), 0);
    assert.equal(getVarint(fields, 2, 0), 512_000);
    assert.equal(getBigVarint(fields, 3), bigVal);
    assert.equal(getBigVarint(fields, 4), maxU64);
    assert.equal(BigInt.asIntN(64, getBigVarint(fields, 5)), -42n);
    assert.equal(getVarint(fields, 999, -1), -1);
    assert.equal(getBigVarint(fields, 999), 0n);
  });

  it('decodes fixed32, fixed64, groups, strings, bytes, and last-one-wins semantics', () => {
    const fixed64Bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const fixed32Bytes = new Uint8Array([9, 10, 11, 12]);
    const groupBytes = concatBytes(
      encodeTag(4, WIRE_TYPES.START_GROUP),
      encodeVarintField(1, 77),
      encodeTag(4, WIRE_TYPES.END_GROUP),
    );

    const buf = concatBytes(
      encodeStringField(1, 'first'),
      encodeStringField(1, 'second-🚀'),
      encodeStringField(2, ''),
      encodeTag(3, WIRE_TYPES.FIXED64),
      fixed64Bytes,
      groupBytes,
      encodeTag(5, WIRE_TYPES.FIXED32),
      fixed32Bytes,
      encodeBytesField(6, new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    );

    const fields = decodeFields(buf);
    assert.equal(getString(fields, 1, 'fallback'), 'second-🚀');
    assert.equal(getFields(fields, 1).length, 2);
    assert.equal(getString(fields, 2, 'fallback'), '');
    assert.equal(getString(fields, 99, 'fallback'), 'fallback');
    assert.deepEqual(Array.from(getField(fields, 3).value), Array.from(fixed64Bytes));
    assert.deepEqual(Array.from(getField(fields, 5).value), Array.from(fixed32Bytes));
    assert.deepEqual(Array.from(getBytes(fields, 6)), [0xde, 0xad, 0xbe, 0xef]);
    assert.equal(getBytes(fields, 99), null);
  });

  it('decodes both packed and unpacked repeated varints', () => {
    const packed = concatBytes(encodeVarint(10), encodeVarint(20), encodeVarint(30));
    const mixed = concatBytes(
      encodeVarintField(2, 1),
      encodeBytesField(2, packed),
      encodeVarintField(2, 40),
    );
    const fields = decodeFields(mixed);
    assert.deepEqual(getPackedVarints(fields, 2), [1, 10, 20, 30, 40]);
    assert.deepEqual(getPackedVarints(fields, 99), []);
  });

  it('decodes Timestamp, Duration, and string maps cleanly', () => {
    const tsBuf = encodeSecondsNanos(1_700_000_000, 250_000_000);
    assert.equal(decodeTimestampMs(tsBuf), 1_700_000_000_250);
    assert.equal(decodeTimestampMs(new Uint8Array(0)), null);
    assert.equal(decodeTimestampMs(null), null);

    const durBuf = encodeSecondsNanos(3, 125_000_000);
    assert.equal(decodeDurationMs(durBuf), 3_125);

    const negDur = encodeSecondsNanos(-2, -500_000_000);
    assert.equal(decodeDurationMs(negDur), -2_500);

    const mapBuf = concatBytes(
      encodeMapEntryField(20, 'model_enum', '1532'),
      encodeMapEntryField(20, 'empty_val', ''),
      encodeMapEntryField(20, '__proto__', 'blocked'),
      encodeMapEntryField(20, 'constructor', 'blocked'),
    );
    const decodedMap = decodeStringMap(decodeFields(mapBuf), 20);
    assert.deepEqual(decodedMap, { model_enum: '1532', empty_val: '' });
  });

  it('handles malformed and truncated buffers safely without throwing', () => {
    const validPrefix = encodeVarintField(1, 123);

    // Truncated varint continuation byte
    const truncVarint = concatBytes(validPrefix, new Uint8Array([0x10, 0x80, 0x80]));
    assert.equal(getVarint(decodeFields(truncVarint), 1, 0), 123);

    // Length-delimited declaring 9999 bytes when only 2 remain
    const truncLen = concatBytes(validPrefix, encodeTag(2, WIRE_TYPES.LENGTH_DELIMITED), encodeVarint(9999), new Uint8Array([1, 2]));
    assert.equal(getVarint(decodeFields(truncLen), 1, 0), 123);

    // Truncated fixed64 / fixed32
    const truncFixed = concatBytes(validPrefix, encodeTag(3, WIRE_TYPES.FIXED64), new Uint8Array([1, 2, 3]));
    assert.equal(getVarint(decodeFields(truncFixed), 1, 0), 123);

    // Invalid wire type 6 & field number 0
    assert.deepEqual(decodeFields(new Uint8Array([0x00, 0x01])), []);
    assert.deepEqual(decodeFields(new Uint8Array([(1 << 3) | 6, 0x01])), []);

    // Garbage non-protobuf binary
    assert.doesNotThrow(() => decodeFields(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])));
    assert.equal(decodeTimestampMs(encodeStringField(5, 'not-a-timestamp')), null);
  });
});

describe('sqlite-reader WAL-safe read-only decoding', () => {
  it('reads journal-free DB in immutable mode without mutating source file and decodes full schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-test-imm-'));
    // Windows NTFS forbids '?' in filenames; still test URI-sensitive '#', '%', and spaces on win32.
    const dbFileName = process.platform === 'win32' ? 'conv #1 test%20space.db' : 'conv #1 test?.db';
    const dbPath = join(dir, dbFileName);
    try {
      const writer = new DatabaseSync(dbPath);
      createConversationSchema(writer);
      const secrets = populateSyntheticConversation(writer);
      writer.close();

      const beforeStat = statSync(dbPath);
      const walState = inspectWalState(dbPath);
      assert.equal(walState.exists, true);
      assert.equal(walState.hasActiveWal, false);
      assert.equal(walState.needsStaging, false);

      const data = readConversationDb(dbPath);
      const afterStat = statSync(dbPath);

      // Source DB must never be touched
      assert.equal(afterStat.size, beforeStat.size);
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

      assert.equal(data.readMode, 'immutable');
      assert.equal(data.conversationId, '11111111-2222-4333-8444-555555555555');
      assert.equal(data.trajectoryId, 'traj-synthetic-01');
      assert.equal(data.trajectoryType, 4);
      assert.equal(data.sourceEnum, 17);

      // Metadata & workspaces
      assert.equal(data.metadata.createdAtMs, 1_760_000_000_500);
      assert.equal(data.metadata.workspaces.length, 3);
      assert.equal(data.metadata.workspaces[0].normalizedPath, '/workspace/projects/demo-app');
      assert.equal(data.metadata.workspaces[0].repoName, 'demo-app');
      assert.equal(data.metadata.workspaces[0].branch, 'main');
      assert.equal(data.metadata.workspaces[1].normalizedPath, '/srv/repos/tool kit');
      assert.equal(data.metadata.workspaces[2].normalizedPath, '/workspace/projects/extra-lib');
      assert.equal(data.metadata.parentConversationId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
      assert.equal(data.metadata.rootConversationId, '00000000-0000-4000-8000-000000000001');
      assert.deepEqual(data.metadata.subagentSpec, { typeName: 'general_purpose', role: 'worker' });
      assert.equal(data.metadata.nestingDepth, 1);
      assert.equal(data.metadata.projectId, 'proj-synthetic-42');
      assert.equal(data.metadata.worktreeId, 'wt-alpha');

      // Generation & ModelUsage & ContextWindowMetadata
      assert.equal(data.generations.length, 1);
      const gen0 = data.generations[0];
      assert.equal(gen0.executionId, 'exec-0');
      assert.deepEqual(gen0.stepIndices, [1, 2]);
      assert.equal(gen0.modelEnum, 1427);
      assert.equal(gen0.modelDisplayName, 'Gemini Carbon (High)');
      assert.equal(gen0.responseModel, 'gemini-4-carbon');
      assert.equal(gen0.responseModelFull, 'gemini-4-carbon-high-2026');
      assert.equal(gen0.apiProvider, 24);
      assert.equal(gen0.plannerModelEnum, 1537);
      assert.equal(gen0.executionModelEnum, 1427);
      assert.equal(gen0.isOrchestratorExecution, true);
      assert.equal(gen0.ttftMs, 1_250);
      assert.equal(gen0.streamingMs, 4_750);
      assert.equal(gen0.retryCount, 1);
      assert.equal(gen0.retries.length, 1);
      assert.equal(gen0.retries[0].error, 'RESOURCE_EXHAUSTED');
      assert.equal(gen0.retries[0].reasonCode, 429);
      assert.equal(gen0.retries[0].delayMs, 2_500);
      assert.equal(gen0.retries[0].usage.inputTokens, 1_000);
      assert.equal(gen0.extraMeta.request_id, 'req-gen-0');

      // ModelUsage arithmetic invariants
      assert.equal(gen0.usage.inputTokens, 12_000);
      assert.equal(gen0.usage.cacheReadTokens, 88_000);
      assert.equal(gen0.usage.totalPromptTokens, gen0.usage.inputTokens + gen0.usage.cacheReadTokens);
      assert.equal(gen0.usage.outputTokens, 4_500);
      assert.equal(gen0.usage.thinkingTokens, 3_200);
      assert.equal(gen0.usage.responseTokens, 1_300);
      assert.equal(gen0.usage.thinkingTokens + gen0.usage.responseTokens, gen0.usage.outputTokens);
      assert.equal(gen0.usage.serviceTier, 'priority');

      // Hierarchical ContextWindowMetadata breakdown
      assert.ok(gen0.contextWindow);
      assert.equal(gen0.contextWindow.estimatedTokensUsed, 100_000);
      assert.equal(gen0.contextWindow.maxContextTokens, 512_000);
      assert.equal(gen0.contextWindow.breakdownTotalTokens, 100_000);
      assert.equal(gen0.contextWindow.groups.length, 2);
      assert.equal(gen0.contextWindow.groups[0].name, 'System Prompt');
      assert.equal(gen0.contextWindow.groups[0].children.length, 2);
      assert.equal(gen0.contextWindow.groups[0].children[0].name, 'identity');
      assert.equal(gen0.contextWindow.groups[0].children[0].numTokens, 2_000);
      assert.equal(gen0.contextWindow.groups[0].children[1].name, 'skills');
      assert.equal(gen0.contextWindow.groups[0].children[1].numTokens, 3_000);
      assert.equal(gen0.contextWindow.groups[0].children[1].children.length, 2);
      assert.equal(gen0.contextWindow.groups[0].children[1].children[0].name, 'code-audit');
      assert.equal(gen0.contextWindow.groups[0].children[1].children[0].numTokens, 1_800);

      // Steps: fork detection, checkpoints, planner lengths, subagents, errorInfo
      assert.equal(data.steps.length, 8);
      assert.equal(data.steps[0].isClonedFromFork, true);
      assert.equal(data.steps[0].originCascadeId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
      assert.equal(data.steps[1].isClonedFromFork, false);
      assert.equal(data.steps[1].plannerThinkingLen, secrets.secretThinking.length);
      assert.equal(data.steps[1].plannerResponseLen, secrets.secretResponse.length);
      assert.equal(data.steps[1].plannerToolCalls.length, 1);
      assert.equal(data.steps[1].plannerToolCalls[0].name, 'read_file');

      // Generic invoke_subagent
      assert.deepEqual(data.steps[2].subagentCalls, [
        { typeName: 'research', role: 'explorer', conversationId: 'sub-conv-9999' },
      ]);
      assert.equal(data.steps[2].toolSummary, 'Spawned explorer subagent');

      // Active compaction checkpoint
      assert.ok(data.steps[3].checkpoint);
      assert.equal(data.steps[3].checkpoint.isCompaction, true);
      assert.equal(data.steps[3].checkpoint.sequenceIndex, 2);
      assert.equal(data.steps[3].checkpoint.summaryLength, secrets.compactionSummaryText.length);
      assert.equal(data.steps[3].checkpoint.isCleared, false);
      assert.deepEqual(data.steps[3].checkpoint.stepRange, { start: 0, end: 2 });
      assert.equal(data.steps[3].checkpoint.usage.totalPromptTokens, 500_000);

      // Superseded cleared compaction checkpoint
      assert.ok(data.steps[4].checkpoint);
      assert.equal(data.steps[4].checkpoint.isCompaction, true);
      assert.equal(data.steps[4].checkpoint.isCleared, true);
      assert.equal(data.steps[4].checkpoint.usage.totalPromptTokens, 201_000);

      // Non-compaction metadata checkpoint
      assert.ok(data.steps[5].checkpoint);
      assert.equal(data.steps[5].checkpoint.isCompaction, false);

      // Direct invoke_subagent (step_type 127)
      assert.deepEqual(data.steps[6].subagentCalls, [
        { typeName: 'coder', role: 'wave-0a', conversationId: 'sub-direct-001' },
      ]);

      // Error info
      assert.deepEqual(data.steps[7].errorInfo, {
        errorCode: 429,
        shortError: 'RATE_LIMIT',
        messageLength: 'Detailed user-visible error message text'.length,
      });

      // Parent references & summary
      assert.equal(data.parentReferences.length, 1);
      assert.equal(data.parentReferences[0].parentCascadeId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
      assert.equal(data.summary.generationCount, 1);
      assert.equal(data.summary.stepCount, 8);
      assert.equal(data.summary.compactionCount, 2);
      assert.equal(data.summary.forkedStepCount, 1);
      assert.equal(data.summary.earliestMs, 1_760_000_000_500);
      assert.equal(data.summary.latestMs, 1_760_000_060_000);

      // Privacy invariant: raw prompt/thinking/response/summary bodies MUST NOT leak
      const serialized = JSON.stringify(data);
      assert.equal(serialized.includes('SENSITIVE_USER_PROMPT_MUST_NOT_LEAK'), false);
      assert.equal(serialized.includes(secrets.secretThinking), false);
      assert.equal(serialized.includes(secrets.secretResponse), false);
      assert.equal(serialized.includes(secrets.compactionSummaryText), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads active WAL database with uncommitted frames via wal-staged mode, leaves source untouched, and cleans up temp dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-test-wal-'));
    const dbPath = join(dir, 'live-session.db');
    const customPrefix = `agy-ctx-waltest-${process.pid}-${Date.now()}-`;
    let writer = null;

    try {
      writer = new DatabaseSync(dbPath);
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      createConversationSchema(writer);
      populateSyntheticConversation(writer, { conversationId: 'wal-live-conv-01' });

      // Insert an extra generation and step strictly into uncommitted WAL frames while writer stays open
      const walGenBlob = concatBytes(
        encodeBytesField(
          1,
          concatBytes(
            encodeVarintField(3, 1532),
            encodeBytesField(
              4,
              buildModelUsageBlob({
                modelEnum: 1532,
                inputTokens: 4_000,
                cacheReadTokens: 16_000,
                outputTokens: 900,
                thinkingTokens: 300,
                omitResponseField: true, // verifies derived responseTokens == outputTokens - thinkingTokens
              }),
            ),
            encodeStringField(19, 'gemini-4-neon'),
          ),
        ),
        encodeVarintField(2, 8), // unpacked step index
        encodeStringField(4, 'exec-wal'),
      );
      writer
        .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
        .run(1, walGenBlob, walGenBlob.length);
      writer
        .prepare(
          'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(8, 15, 3, 0, encodeBytesField(1, encodeSecondsNanos(1_760_000_100, 0)), new Uint8Array(0));

      const walState = inspectWalState(dbPath);
      assert.equal(walState.hasActiveWal, true);
      assert.equal(walState.needsStaging, true);
      assert.ok(walState.walSizeBytes > 0);

      const beforeDb = statSync(dbPath);
      const beforeWal = statSync(`${dbPath}-wal`);

      const data = readConversationDb(dbPath, { tempPrefix: customPrefix });

      const afterDb = statSync(dbPath);
      const afterWal = statSync(`${dbPath}-wal`);

      // Source .db and -wal timestamps/sizes must remain completely unchanged
      assert.equal(afterDb.size, beforeDb.size);
      assert.equal(afterDb.mtimeMs, beforeDb.mtimeMs);
      assert.equal(afterWal.size, beforeWal.size);
      assert.equal(afterWal.mtimeMs, beforeWal.mtimeMs);

      // Must read in wal-staged mode AND see uncommitted WAL frames
      assert.equal(data.readMode, 'wal-staged');
      assert.equal(data.generations.length, 2);
      assert.equal(data.generations[1].responseModel, 'gemini-4-neon');
      assert.deepEqual(data.generations[1].stepIndices, [8]);
      assert.equal(data.generations[1].usage.totalPromptTokens, 20_000);
      assert.equal(data.generations[1].usage.thinkingTokens, 300);
      assert.equal(data.generations[1].usage.responseTokens, 600);
      assert.equal(data.generations[1].usage.thinkingTokens + data.generations[1].usage.responseTokens, 900);
      assert.equal(data.steps.length, 9);

      // Zero leftover staging temp directories
      const leftovers = readdirSync(tmpdir()).filter((name) => name.startsWith(customPrefix));
      assert.deepEqual(leftovers, []);

      // Even if callback throws inside staged mode, temp dir must still be cleaned up
      assert.throws(() => {
        withReadOnlySqlite(
          dbPath,
          () => {
            throw new Error('intentional-failure');
          },
          { tempPrefix: customPrefix },
        );
      }, /intentional-failure/);
      const leftoversAfterErr = readdirSync(tmpdir()).filter((name) => name.startsWith(customPrefix));
      assert.deepEqual(leftoversAfterErr, []);

      // Budget guard must reject copies over maxCopyBytes
      assert.throws(
        () => readConversationDb(dbPath, { maxCopyBytes: 100 }),
        (err) => err?.code === 'ERR_SQLITE_COPY_BUDGET_EXCEEDED',
      );
    } finally {
      if (writer) writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to wal-staged copy if DB signature changes mid-read during immutable mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-test-race-'));
    const dbPath = join(dir, 'race.db');
    try {
      const w = new DatabaseSync(dbPath);
      w.exec('CREATE TABLE items (v INTEGER); INSERT INTO items VALUES (1);');
      w.close();

      let calls = 0;
      const modes = [];
      const count = withReadOnlySqlite(dbPath, (db, { readMode }) => {
        calls++;
        modes.push(readMode);
        if (calls === 1) {
          // Simulate concurrent modification right before immutable read finishes
          const w2 = new DatabaseSync(dbPath);
          w2.exec('INSERT INTO items VALUES (2);');
          w2.close();
          const future = new Date(Date.now() + 10_000);
          utimesSync(dbPath, future, future);
        }
        return db.prepare('SELECT COUNT(*) AS c FROM items').get().c;
      });

      assert.equal(calls, 2);
      assert.deepEqual(modes, ['immutable', 'wal-staged']);
      assert.equal(count, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads conversation_summaries.db (including WAL & raw_summary) and returns [] when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-test-sum-'));
    const sumPath = join(dir, 'conversation_summaries.db');
    const emptyDbPath = join(dir, 'no-table.db');
    let writer = null;

    try {
      assert.deepEqual(readConversationSummariesDb(join(dir, 'missing.db')), []);

      const emptyDb = new DatabaseSync(emptyDbPath);
      emptyDb.exec('CREATE TABLE other (id INTEGER);');
      emptyDb.close();
      assert.deepEqual(readConversationSummariesDb(emptyDbPath), []);

      writer = new DatabaseSync(sumPath);
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      writer.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          last_modified_time DATETIME,
          workspace_uris TEXT,
          status TEXT,
          source TEXT,
          project_id TEXT,
          agent_name TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          not_fully_idle NUMERIC,
          killed NUMERIC,
          last_user_input_time DATETIME,
          last_user_input_step_index INTEGER,
          raw_summary BLOB,
          group_id TEXT
        );
      `);

      const rawSummary = concatBytes(
        encodeVarintField(2, 18),
        encodeBytesField(3, encodeSecondsNanos(1_760_001_000, 0)),
        encodeVarintField(5, 3),
        encodeBytesField(7, encodeSecondsNanos(1_760_000_000, 0)),
        encodeBytesField(
          15,
          concatBytes(
            encodeStringField(1, 'Annotated Title'),
            encodeVarintField(4, 1),
            encodeStringField(17, 'side-q-1'),
          ),
        ),
        encodeVarintField(20, 17),
        encodeVarintField(22, 4),
        encodeStringField(24, 'fork-parent-uuid'),
      );

      writer
        .prepare(
          `INSERT INTO conversation_summaries (
            conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, status, source, project_id, nesting_depth,
            not_fully_idle, killed, raw_summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'conv-sum-01',
          'Refactor Context Engine',
          'PRIVATE_PREVIEW_SNIPPET',
          18,
          '2026-10-09 12:00:00',
          JSON.stringify(['file:///workspace/projects/demo-app']),
          'IDLE',
          'CLI',
          'proj-1',
          0,
          0,
          0,
          rawSummary,
        );

      const summaries = readConversationSummariesDb(sumPath);
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0].conversationId, 'conv-sum-01');
      assert.equal(summaries[0].title, 'Refactor Context Engine');
      assert.equal('preview' in summaries[0], false);
      assert.equal(summaries[0].previewLength, 'PRIVATE_PREVIEW_SNIPPET'.length);
      assert.equal(summaries[0].stepCount, 18);
      assert.equal(summaries[0].createdAtMs, 1_760_000_000_000);
      assert.equal(summaries[0].archived, true);
      assert.deepEqual(summaries[0].sideQuestionIds, ['side-q-1']);
      assert.equal(summaries[0].forkParentConversationId, 'fork-parent-uuid');
      assert.deepEqual(summaries[0].normalizedWorkspaces, ['/workspace/projects/demo-app']);

      const withPreview = readConversationSummariesDb(sumPath, { includePreview: true });
      assert.equal(withPreview[0].preview, 'PRIVATE_PREVIEW_SNIPPET');
    } finally {
      if (writer) writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('source-discovery multi-root discovery & deduplication', () => {
  it('discovers roots across homeDir defaults, env vars, and explicit dataDirs without host leakage', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-ctx-disc-'));
    try {
      const fakeHome = join(tmp, 'home');
      const cliRoot = join(fakeHome, '.gemini', 'antigravity-cli');
      const desktopRoot = join(fakeHome, '.gemini', 'antigravity');
      const ideRoot = join(fakeHome, '.gemini', 'antigravity-ide');
      const customRoot = join(tmp, 'custom-store');

      mkdirSync(cliRoot, { recursive: true });
      mkdirSync(desktopRoot, { recursive: true });
      mkdirSync(customRoot, { recursive: true });

      // Default homeDir discovery (should NOT include missing ideRoot or host env vars)
      const homeRoots = discoverDataRoots({ homeDir: fakeHome });
      assert.equal(homeRoots.length, 2);
      assert.deepEqual(
        homeRoots.map((r) => r.sourceKind),
        ['cli', 'desktop'],
      );

      // Include missing roots
      const allHomeRoots = discoverDataRoots({ homeDir: fakeHome, onlyExisting: false });
      assert.equal(allHomeRoots.length, 3);
      assert.equal(allHomeRoots.find((r) => r.sourceKind === 'ide').exists, false);

      // Env discovery (AGY_CTX_DATA_DIRS + ANTIGRAVITY_APP_DATA_DIR with dedup)
      mkdirSync(ideRoot, { recursive: true });
      const envRoots = discoverDataRoots({
        homeDir: fakeHome,
        env: {
          AGY_CTX_DATA_DIRS: `${customRoot}${delimiter}${cliRoot}`,
          ANTIGRAVITY_APP_DATA_DIR: cliRoot, // duplicate of AGY_CTX_DATA_DIRS + default
        },
      });
      assert.equal(envRoots.length, 4);
      assert.equal(envRoots[0].sourceKind, 'custom');
      assert.equal(new Set(envRoots.map((r) => r.path)).size, 4);

      // Explicit dataDirs isolates from defaults
      const explicitRoots = discoverDataRoots({ dataDirs: [customRoot] });
      assert.equal(explicitRoots.length, 1);
      assert.equal(explicitRoots[0].path, customRoot);
      assert.equal(explicitRoots[0].sourceKind, 'custom');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deduplicates conversations preferring complete (.db + transcript) and freshest mtimeMs, and locates artifacts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-ctx-convdisc-'));
    try {
      const fakeHome = join(tmp, 'home');
      const cliRoot = join(fakeHome, '.gemini', 'antigravity-cli');
      const desktopRoot = join(fakeHome, '.gemini', 'antigravity');

      mkdirSync(join(cliRoot, 'conversations'), { recursive: true });
      mkdirSync(join(desktopRoot, 'conversations'), { recursive: true });

      const tBase = new Date('2026-10-01T10:00:00Z');
      const tNewer = new Date('2026-10-01T12:00:00Z');

      // Case 1: conv-dup-complete exists in both at same mtime, but cliRoot has .db + transcript.jsonl
      const cliDb1 = join(cliRoot, 'conversations', 'conv-dup-complete.db');
      const deskDb1 = join(desktopRoot, 'conversations', 'conv-dup-complete.db');
      const cliLogs1 = join(cliRoot, 'brain', 'conv-dup-complete', '.system_generated', 'logs');
      mkdirSync(cliLogs1, { recursive: true });
      mkdirSync(join(cliRoot, 'brain', 'conv-dup-complete', 'scratch'), { recursive: true });
      writeFileSync(cliDb1, 'sqlite-bytes-cli');
      writeFileSync(join(cliLogs1, 'transcript.jsonl'), '{"step_index":0}\n');
      writeFileSync(join(cliLogs1, 'transcript_full.jsonl'), '{"step_index":0}\n');
      writeFileSync(join(cliRoot, 'brain', 'conv-dup-complete', 'plan.md'), '# Plan\n');
      writeFileSync(deskDb1, 'sqlite-bytes-desktop');
      utimesSync(cliDb1, tBase, tBase);
      utimesSync(join(cliLogs1, 'transcript.jsonl'), tBase, tBase);
      utimesSync(join(cliLogs1, 'transcript_full.jsonl'), tBase, tBase);
      utimesSync(deskDb1, tBase, tBase);

      // Case 2: conv-dup-fresher exists in both with .db + transcript, desktopRoot is strictly fresher (via active -wal!)
      const cliDb2 = join(cliRoot, 'conversations', 'conv-dup-fresher.db');
      const deskDb2 = join(desktopRoot, 'conversations', 'conv-dup-fresher.db');
      const cliLogs2 = join(cliRoot, 'brain', 'conv-dup-fresher', '.system_generated', 'logs');
      const deskLogs2 = join(desktopRoot, 'brain', 'conv-dup-fresher', '.system_generated', 'logs');
      mkdirSync(cliLogs2, { recursive: true });
      mkdirSync(deskLogs2, { recursive: true });
      writeFileSync(cliDb2, 'db');
      writeFileSync(join(cliLogs2, 'transcript.jsonl'), '{}\n');
      writeFileSync(deskDb2, 'db');
      writeFileSync(`${deskDb2}-wal`, 'active-wal-payload');
      writeFileSync(join(deskLogs2, 'transcript.jsonl'), '{}\n');
      utimesSync(cliDb2, tBase, tBase);
      utimesSync(join(cliLogs2, 'transcript.jsonl'), tBase, tBase);
      utimesSync(deskDb2, tBase, tBase);
      utimesSync(join(deskLogs2, 'transcript.jsonl'), tBase, tBase);
      utimesSync(`${deskDb2}-wal`, tNewer, tNewer);

      // Case 3: transcript-only conversation in desktopRoot
      const deskLogs3 = join(desktopRoot, 'brain', 'conv-transcript-only', '.system_generated', 'logs');
      mkdirSync(deskLogs3, { recursive: true });
      writeFileSync(join(deskLogs3, 'transcript.jsonl'), '{"step_index":0}\n');
      utimesSync(join(deskLogs3, 'transcript.jsonl'), tBase, tBase);

      const convs = discoverConversations({ homeDir: fakeHome });
      assert.equal(convs.length, 3);

      // Sorted by mtimeMs desc -> conv-dup-fresher first
      assert.equal(convs[0].conversationId, 'conv-dup-fresher');
      assert.equal(convs[0].sourceKind, 'desktop');
      assert.equal(convs[0].hasActiveWal, true);
      assert.equal(convs[0].mtimeMs, tNewer.getTime());

      const complete = convs.find((c) => c.conversationId === 'conv-dup-complete');
      assert.equal(complete.sourceKind, 'cli');
      assert.ok(complete.dbPath);
      assert.ok(complete.transcriptPath);
      assert.ok(complete.transcriptFullPath);

      const tOnly = convs.find((c) => c.conversationId === 'conv-transcript-only');
      assert.equal(tOnly.dbPath, null);
      assert.ok(tOnly.transcriptPath);

      // Artifact lookup & path traversal guard
      const artifacts = findConversationArtifacts('conv-dup-complete', { homeDir: fakeHome });
      assert.ok(artifacts);
      assert.equal(artifacts.sourceKind, 'cli');
      assert.equal(artifacts.markdownArtifacts.length, 1);
      assert.ok(artifacts.scratchDir);
      assert.equal(artifacts.allLocations.length, 2);

      assert.equal(findConversationArtifacts('../escape', { homeDir: fakeHome }), null);
      assert.equal(findConversationArtifacts('nonexistent-id', { homeDir: fakeHome }), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves workspace and global customization paths accurately', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-ctx-cust-'));
    try {
      const fakeHome = join(tmp, 'home');
      const wsDir = join(tmp, 'workspace');
      mkdirSync(join(wsDir, '.agents', 'skills'), { recursive: true });
      mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli', 'rules'), { recursive: true });
      writeFileSync(join(wsDir, 'AGENTS.md'), '# Rules\n');
      writeFileSync(join(wsDir, 'plugin.json'), '{}');
      writeFileSync(join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), '{}');

      const allPaths = resolveWorkspaceCustomizationPaths(wsDir, { homeDir: fakeHome });
      assert.equal(allPaths.workspaceDir, wsDir);
      assert.equal(
        allPaths.rules.find((r) => r.path === join(wsDir, 'AGENTS.md'))?.exists,
        true,
      );
      assert.equal(
        allPaths.skills.find((s) => s.path === join(wsDir, '.agents', 'skills'))?.exists,
        true,
      );
      assert.equal(
        allPaths.plugins.find((p) => p.path === join(wsDir, 'plugin.json'))?.exists,
        true,
      );
      assert.equal(
        allPaths.settings.find((s) => s.sourceKind === 'cli')?.exists,
        true,
      );

      const existingOnly = resolveWorkspaceCustomizationPaths(wsDir, {
        homeDir: fakeHome,
        onlyExisting: true,
      });
      assert.ok(existingOnly.rules.every((r) => r.exists));
      assert.ok(existingOnly.rules.length >= 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
