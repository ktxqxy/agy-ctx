/**
 * 100% self-contained, zero-PII programmatic synthetic fixture factory for `agy-ctx`.
 * Uses ONLY Node.js built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:sqlite`).
 * Intentionally does NOT import `src/core/protobuf.mjs` so fixtures stay orthogonal.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// ---------------------------------------------------------------------------
// Compact self-contained Protobuf wire encoder (wire types 0 & 2)
// ---------------------------------------------------------------------------

function encodeVarint(value) {
  let n = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)));
  if (n < 0n) {
    // 64-bit two's complement
    n = BigInt.asUintN(64, n);
  }
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

function pbVarint(fieldNumber, value) {
  if (value == null) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

function pbBytes(fieldNumber, buf) {
  if (!buf || buf.length === 0) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(buf.length), buf]);
}

function pbBytesEvenIfEmpty(fieldNumber, buf) {
  const b = buf ?? Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(b.length), b]);
}

function pbString(fieldNumber, str) {
  if (typeof str !== 'string' || str.length === 0) return Buffer.alloc(0);
  return pbBytes(fieldNumber, Buffer.from(str, 'utf8'));
}

function pbMessage(parts) {
  const valid = parts.filter((p) => p && p.length > 0);
  return valid.length > 0 ? Buffer.concat(valid) : Buffer.alloc(0);
}

function pbPackedVarints(fieldNumber, values) {
  if (!Array.isArray(values) || values.length === 0) return Buffer.alloc(0);
  const body = Buffer.concat(values.map((v) => encodeVarint(v)));
  return pbBytes(fieldNumber, body);
}

function pbTimestamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return Buffer.alloc(0);
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1e6);
  return pbMessage([pbVarint(1, seconds), nanos > 0 ? pbVarint(2, nanos) : null]);
}

function pbDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return Buffer.alloc(0);
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1e6);
  return pbMessage([
    seconds > 0 ? pbVarint(1, seconds) : null,
    nanos > 0 ? pbVarint(2, nanos) : null,
  ]);
}

function pbMapEntry(fieldNumber, key, value) {
  const entry = pbMessage([pbString(1, String(key)), pbString(2, String(value))]);
  return pbBytesEvenIfEmpty(fieldNumber, entry);
}

// ---------------------------------------------------------------------------
// Antigravity domain Protobuf message encoders
// ---------------------------------------------------------------------------

function encodeModelUsage(usage = {}) {
  if (!usage) return Buffer.alloc(0);
  const thinking = usage.thinkingOutputTokens ?? usage.thinkingTokens ?? 0;
  const response = usage.responseOutputTokens ?? usage.responseTokens ?? 0;
  const outputTokens =
    usage.outputTokens != null ? usage.outputTokens : thinking + response;

  const parts = [
    usage.modelEnum != null ? pbVarint(1, usage.modelEnum) : null,
    usage.inputTokens != null ? pbVarint(2, usage.inputTokens) : null,
    outputTokens != null ? pbVarint(3, outputTokens) : null,
    usage.cacheReadTokens != null ? pbVarint(5, usage.cacheReadTokens) : null,
    pbVarint(6, usage.apiProvider ?? 24),
    pbString(7, usage.responseId ?? usage.requestId ?? 'req-synthetic-001'),
    pbBytes(8, pbMessage([pbVarint(1, 1), pbVarint(2, 1)])),
    thinking > 0 ? pbVarint(9, thinking) : null,
    response > 0 ? pbVarint(10, response) : null,
    pbString(11, usage.messageId ?? 'msg-synthetic-001'),
    usage.auxiliaryId ? pbString(12, usage.auxiliaryId) : null,
    usage.serviceTier ? pbString(13, usage.serviceTier) : null,
  ];
  return pbMessage(parts);
}

function encodeChildTokenGroup(child) {
  const parts = [pbString(1, child.label ?? child.name ?? 'item')];
  if (Array.isArray(child.children) && child.children.length > 0) {
    for (const nested of child.children) {
      parts.push(pbBytes(2, encodeChildTokenGroup(nested)));
    }
  }
  if (child.numTokens != null) {
    parts.push(pbVarint(3, child.numTokens));
  }
  return pbMessage(parts);
}

function encodeTokenBreakdown(breakdown) {
  if (!breakdown) return Buffer.alloc(0);
  const groups = Array.isArray(breakdown.groups) ? breakdown.groups : [];
  let computedTotal = 0;
  const parts = [];

  for (const g of groups) {
    const tokens = g.numTokens ?? 0;
    computedTotal += tokens;
    const gParts = [
      pbString(1, g.name ?? 'Group'),
      g.tokenType != null ? pbVarint(2, g.tokenType) : null,
      g.tokenSource != null ? pbVarint(3, g.tokenSource) : null,
      pbVarint(4, tokens),
    ];
    if (Array.isArray(g.children)) {
      for (const child of g.children) {
        gParts.push(pbBytes(5, encodeChildTokenGroup(child)));
      }
    }
    parts.push(pbBytes(1, pbMessage(gParts)));
  }

  parts.push(pbVarint(2, breakdown.totalTokens ?? computedTotal));
  return pbMessage(parts);
}

function encodeContextWindowMetadata(cw) {
  if (!cw) return Buffer.alloc(0);
  const parts = [
    cw.estimatedTokensUsed != null ? pbVarint(1, cw.estimatedTokensUsed) : null,
    cw.state != null ? pbVarint(2, cw.state) : pbVarint(2, 2),
    cw.tokenBreakdown ? pbBytes(3, encodeTokenBreakdown(cw.tokenBreakdown)) : null,
    cw.maxContextTokens != null ? pbVarint(4, cw.maxContextTokens) : null,
  ];
  return pbMessage(parts);
}

function encodeRetryInfo(retry) {
  return pbMessage([
    retry.usage ? pbBytes(2, encodeModelUsage(retry.usage)) : null,
    pbString(3, retry.error ?? 'TRANSIENT_RATE_LIMIT'),
    pbString(4, retry.attemptId ?? 'attempt-001'),
    retry.reasonCode != null ? pbVarint(5, retry.reasonCode) : pbVarint(5, 429),
    retry.retryDelayMs != null ? pbBytes(7, pbDuration(retry.retryDelayMs)) : null,
  ]);
}

function encodePlannerConfig(cfg) {
  if (!cfg) return Buffer.alloc(0);
  const parts = [
    cfg.planModelEnum != null ? pbVarint(1, cfg.planModelEnum) : null,
    cfg.bufferTokens != null ? pbVarint(6, cfg.bufferTokens) : pbVarint(6, 262144),
  ];
  if (cfg.requestedModelEnum != null || cfg.requestedModelAlias) {
    parts.push(
      pbBytes(
        15,
        pbMessage([
          cfg.requestedModelEnum != null ? pbVarint(1, cfg.requestedModelEnum) : null,
          cfg.requestedModelAlias ? pbString(2, cfg.requestedModelAlias) : null,
        ]),
      ),
    );
  }
  if (cfg.modelName) {
    parts.push(pbString(28, cfg.modelName));
  }
  if (cfg.executionModelEnum != null) {
    parts.push(pbBytes(60, pbMessage([pbVarint(1, cfg.executionModelEnum)])));
  }
  return pbMessage(parts);
}

function encodeGenMetadata(gen, defaults) {
  const modelEnum = gen.modelEnum ?? defaults.modelEnum;
  const responseModel = gen.responseModel ?? defaults.responseModel;
  const modelDisplayName = gen.modelDisplayName ?? defaults.modelDisplayName;
  const executionId = gen.executionId ?? `exec-synthetic-${gen.idx ?? 0}`;

  const chatModelParts = [];

  if (Array.isArray(gen.messagePrompts)) {
    for (const mp of gen.messagePrompts) {
      chatModelParts.push(
        pbBytes(
          2,
          pbMessage([
            pbVarint(2, mp.source ?? 1),
            pbString(3, mp.prompt ?? ''),
            mp.numTokens != null ? pbVarint(4, mp.numTokens) : null,
          ]),
        ),
      );
    }
  }

  chatModelParts.push(pbVarint(3, modelEnum));

  if (gen.usage !== null) {
    chatModelParts.push(
      pbBytes(
        4,
        encodeModelUsage({
          modelEnum,
          inputTokens: gen.inputTokens ?? 2_000,
          cacheReadTokens: gen.cacheReadTokens ?? 18_000,
          thinkingOutputTokens: gen.thinkingOutputTokens ?? 300,
          responseOutputTokens: gen.responseOutputTokens ?? 200,
          outputTokens: gen.outputTokens,
          apiProvider: gen.apiProvider ?? 24,
          requestId: gen.requestId ?? `req-gen-${gen.idx ?? 0}`,
          ...(gen.usage ?? {}),
        }),
      ),
    );
  }

  if (Array.isArray(gen.tools)) {
    for (const tool of gen.tools) {
      chatModelParts.push(
        pbBytes(
          8,
          pbMessage([
            pbString(1, tool.name ?? 'synthetic_tool'),
            pbString(2, tool.description ?? 'Synthetic tool description'),
            pbString(3, tool.jsonSchemaString ?? '{"type":"object"}'),
            tool.serverName ? pbString(6, tool.serverName) : null,
          ]),
        ),
      );
    }
  }

  const cwSpec = gen.contextWindow ?? {
    estimatedTokensUsed: (gen.inputTokens ?? 2_000) + (gen.cacheReadTokens ?? 18_000),
    maxContextTokens: gen.maxContextTokens ?? defaults.maxContextTokens,
    tokenBreakdown: gen.tokenBreakdown ?? null,
  };
  const chatStartParts = [
    gen.checkpointStepIdx != null ? pbVarint(1, gen.checkpointStepIdx) : null,
    gen.checkpointSeq != null ? pbVarint(2, gen.checkpointSeq) : null,
    pbBytes(10, encodeContextWindowMetadata(cwSpec)),
  ];
  chatModelParts.push(pbBytes(9, pbMessage(chatStartParts)));

  if (gen.ttftMs != null) {
    chatModelParts.push(pbBytes(11, pbDuration(gen.ttftMs)));
  }
  if (gen.streamingDurationMs != null) {
    chatModelParts.push(pbBytes(12, pbDuration(gen.streamingDurationMs)));
  }
  if (gen.retryCount != null && gen.retryCount > 0) {
    chatModelParts.push(pbVarint(14, gen.retryCount));
  }

  if (Array.isArray(gen.promptSections)) {
    for (const sec of gen.promptSections) {
      chatModelParts.push(
        pbBytes(
          16,
          pbMessage([
            pbString(1, sec.title ?? 'Section'),
            pbString(2, sec.content ?? ''),
            sec.tokenType != null ? pbVarint(6, sec.tokenType) : null,
            sec.tokenSource != null ? pbVarint(7, sec.tokenSource) : null,
          ]),
        ),
      );
    }
  }

  if (Array.isArray(gen.retryInfos)) {
    for (const ri of gen.retryInfos) {
      chatModelParts.push(pbBytes(17, encodeRetryInfo(ri)));
    }
  }

  if (responseModel) chatModelParts.push(pbString(19, responseModel));

  const extraMeta = {
    request_id: gen.requestId ?? `req-gen-${gen.idx ?? 0}`,
    model_enum: modelEnum >= 1000 ? `MODEL_PLACEHOLDER_M${modelEnum - 1000}` : String(modelEnum),
    cascade_id: defaults.cascadeId,
    trajectory_id: defaults.trajectoryId,
    ...(gen.extraMeta ?? {}),
  };
  for (const [k, v] of Object.entries(extraMeta)) {
    if (v != null) {
      chatModelParts.push(pbMapEntry(20, k, v));
    }
  }

  if (modelDisplayName) chatModelParts.push(pbString(21, modelDisplayName));
  if (gen.responseModelFull) chatModelParts.push(pbString(22, gen.responseModelFull));

  const genParts = [pbBytes(1, pbMessage(chatModelParts))];

  const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [gen.idx ?? 0];
  if (gen.packedStepIndices) {
    genParts.push(pbPackedVarints(2, stepIndices));
  } else {
    for (const sIdx of stepIndices) {
      genParts.push(pbVarint(2, sIdx));
    }
  }

  const plannerCfg = gen.plannerConfig ?? {
    planModelEnum: modelEnum,
    modelName: responseModel,
    executionModelEnum: gen.executionModelEnum,
  };
  genParts.push(pbBytes(3, encodePlannerConfig(plannerCfg)));
  genParts.push(pbString(4, executionId));
  if (gen.error) genParts.push(pbString(5, gen.error));
  genParts.push(pbString(8, gen.internalId ?? `int-gen-${gen.idx ?? 0}`));

  return pbMessage(genParts);
}

function encodeToolCallProto(tc) {
  const argsJson =
    typeof tc.argumentsJson === 'string'
      ? tc.argumentsJson
      : JSON.stringify(tc.args ?? {});
  return pbMessage([
    pbString(1, tc.id ?? 'call-synthetic-001'),
    pbString(2, tc.name ?? 'read_file'),
    pbString(3, argsJson),
  ]);
}

function encodeStepMetadata(step, defaults) {
  const parts = [
    pbBytes(1, pbTimestamp(step.createdAtMs ?? defaults.baseTimeMs)),
    pbVarint(3, step.source ?? 4),
    step.toolCall ? pbBytes(4, encodeToolCallProto(step.toolCall)) : null,
    step.viewableAtMs ? pbBytes(6, pbTimestamp(step.viewableAtMs)) : null,
    step.finishedGeneratingAtMs ? pbBytes(7, pbTimestamp(step.finishedGeneratingAtMs)) : null,
    step.completedAtMs ? pbBytes(8, pbTimestamp(step.completedAtMs)) : null,
    step.modelUsage ? pbBytes(9, encodeModelUsage(step.modelUsage)) : null,
    step.generatorModelEnum != null ? pbVarint(11, step.generatorModelEnum) : null,
    step.executionId ? pbString(12, step.executionId) : null,
  ];

  if (step.sourceTrajectoryStepInfo) {
    parts.push(
      pbBytes(
        20,
        pbMessage([
          pbVarint(2, step.sourceTrajectoryStepInfo.stepIndex ?? 0),
          pbString(4, step.sourceTrajectoryStepInfo.originCascadeId ?? 'origin-cascade'),
        ]),
      ),
    );
  }

  if (Array.isArray(step.retryInfos)) {
    for (const ri of step.retryInfos) {
      parts.push(pbBytes(28, encodeRetryInfo(ri)));
    }
  }

  if (step.toolSummary) parts.push(pbString(30, step.toolSummary));
  if (step.startedAtMs) parts.push(pbBytes(32, pbTimestamp(step.startedAtMs)));
  if (step.requestId) parts.push(pbString(35, step.requestId));

  return pbMessage(parts);
}

function encodeStepPayload(step, metadataBlob) {
  const stepType = step.stepType;
  const status = step.status ?? 3; // 3 = DONE
  const parts = [
    pbVarint(1, stepType),
    pbVarint(4, status),
    pbBytes(5, metadataBlob),
  ];

  if (stepType === 14) {
    // USER_INPUT
    const userPayload = pbMessage([
      pbString(1, step.query ?? step.content ?? 'Synthetic user prompt'),
      pbString(2, step.userResponse ?? step.content ?? 'Synthetic user prompt'),
    ]);
    parts.push(pbBytes(19, userPayload));
  } else if (stepType === 15) {
    // PLANNER_RESPONSE
    const prParts = [
      pbString(1, step.response ?? step.content ?? 'Synthetic planner response'),
      step.thinking ? pbString(3, step.thinking) : null,
    ];
    if (Array.isArray(step.toolCalls)) {
      for (const tc of step.toolCalls) {
        prParts.push(pbBytes(7, encodeToolCallProto(tc)));
      }
    }
    if (step.thinkingDurationMs != null) {
      prParts.push(pbBytes(11, pbDuration(step.thinkingDurationMs)));
    }
    parts.push(pbBytes(20, pbMessage(prParts)));
  } else if (stepType === 17) {
    // ERROR_MESSAGE
    const errInner = pbMessage([
      pbString(1, step.userErrorMessage ?? step.error ?? 'Synthetic error'),
      pbString(2, step.shortError ?? 'ERR_SYNTHETIC'),
      pbString(7, step.errorCode ?? '500'),
    ]);
    parts.push(pbBytes(24, pbMessage([pbBytes(3, errInner), pbVarint(4, 1), pbVarint(5, 1)])));
  } else if (stepType === 23) {
    // CHECKPOINT (if status === 5 CLEARED or stripped, omit f30)
    if (status !== 5 && !step.stripped) {
      const cpParts = [
        step.compactionSeq != null ? pbVarint(1, step.compactionSeq) : pbVarint(1, 1),
        step.summary ? pbString(5, step.summary) : null,
        step.startStepIdx != null ? pbVarint(11, step.startStepIdx) : null,
        step.endStepIdx != null ? pbVarint(12, step.endStepIdx) : null,
      ];
      parts.push(pbBytes(30, pbMessage(cpParts)));
    }
  } else if (stepType === 101) {
    // SYSTEM_MESSAGE
    parts.push(pbBytes(114, pbMessage([pbString(1, step.message ?? step.content ?? 'System notice')])));
  } else if (stepType === 127) {
    // INVOKE_SUBAGENT
    const subParts = [
      pbBytes(
        1,
        pbMessage([
          pbString(1, step.subagentTypeName ?? 'worker'),
          pbString(2, step.subagentRole ?? 'Synthetic worker'),
        ]),
      ),
      step.subagentConversationId
        ? pbBytes(2, pbMessage([pbString(1, step.subagentConversationId)]))
        : null,
    ];
    parts.push(pbBytes(143, pbMessage(subParts)));
  } else if (stepType === 132) {
    // GENERIC
    const resultParts = [];
    if (step.anyTypeUrl) {
      resultParts.push(
        pbBytes(
          6,
          pbMessage([
            pbString(1, step.anyTypeUrl),
            pbBytes(2, Buffer.from(step.anyValue ?? '{}', 'utf8')),
          ]),
        ),
      );
    }
    if (resultParts.length > 0) {
      parts.push(pbBytes(140, pbMessage([pbBytes(2, pbMessage(resultParts))])));
    }
  }

  return pbMessage(parts);
}

function encodeTrajectoryMetadataBlob(spec, baseTimeMs) {
  const workspaces = spec.workspaces ?? [
    {
      workspaceFolderUri: spec.workspaceUri ?? 'file:///workspace/synthetic-project',
      gitRootUri: spec.gitRootUri ?? spec.workspaceUri ?? 'file:///workspace/synthetic-project',
      repoName: spec.repoName ?? 'synthetic-project',
      recordedBranch: spec.recordedBranch ?? 'main',
    },
  ];

  const parts = [];
  for (const ws of workspaces) {
    parts.push(
      pbBytes(
        1,
        pbMessage([
          pbString(1, ws.workspaceFolderUri ?? 'file:///workspace/synthetic-project'),
          ws.gitRootUri ? pbString(2, ws.gitRootUri) : null,
          ws.repoName ? pbBytes(3, pbMessage([pbString(1, ws.repoName)])) : null,
          ws.recordedBranch ? pbString(4, ws.recordedBranch) : null,
        ]),
      ),
    );
  }

  parts.push(pbBytes(2, pbTimestamp(spec.createdAtMs ?? baseTimeMs)));

  if (spec.agentName) {
    parts.push(pbBytes(4, pbMessage([pbString(1, spec.agentName)])));
  }
  if (spec.parentConversationId) {
    parts.push(pbString(5, spec.parentConversationId));
  }
  if (spec.rootConversationId) {
    parts.push(pbString(6, spec.rootConversationId));
  }
  if (Array.isArray(spec.fallbackWorkspaceUris)) {
    for (const uri of spec.fallbackWorkspaceUris) {
      parts.push(pbString(7, uri));
    }
  }
  if (spec.subagentSpec) {
    parts.push(
      pbBytes(
        8,
        pbMessage([
          pbString(1, spec.subagentSpec.typeName ?? 'worker'),
          pbString(2, spec.subagentSpec.role ?? 'Synthetic subagent'),
        ]),
      ),
    );
  }
  if (spec.nestingDepth != null) {
    parts.push(pbVarint(17, spec.nestingDepth));
  }
  if (spec.projectId) {
    parts.push(pbString(18, spec.projectId));
  }
  if (spec.worktreeId) {
    parts.push(pbString(19, spec.worktreeId));
  }

  return pbMessage(parts);
}

function encodeCascadeSummaryBlob(row) {
  const parts = [
    pbString(1, row.title ?? 'Synthetic Conversation'),
    pbVarint(2, row.stepCount ?? 0),
    pbBytes(3, pbTimestamp(row.lastModifiedMs ?? Date.UTC(2026, 0, 1, 12, 0, 0))),
    pbVarint(5, row.runStatus ?? 2),
    pbBytes(7, pbTimestamp(row.createdAtMs ?? Date.UTC(2026, 0, 1, 11, 0, 0))),
    pbBytes(
      15,
      pbMessage([
        pbString(1, row.title ?? 'Synthetic Conversation'),
        row.archived ? pbVarint(4, 1) : null,
      ]),
    ),
    pbVarint(20, row.sourceEnum ?? 17),
    row.notFullyIdle ? pbVarint(21, 1) : null,
    pbVarint(22, row.trajectoryType ?? 4),
    row.killed ? pbVarint(23, 1) : null,
    row.forkParentConversationId ? pbString(24, row.forkParentConversationId) : null,
  ];
  return pbMessage(parts);
}

// ---------------------------------------------------------------------------
// Temp Directory Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a unique temporary directory under `os.tmpdir()`.
 * @param {string} [prefix]
 * @returns {string}
 */
export function createTempDir(prefix = 'agy-ctx-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Recursively removes a temporary directory.
 * @param {string} dir
 */
export function removeTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Synthetic Conversation SQLite DB Factory
// ---------------------------------------------------------------------------

function defaultTokenBreakdown() {
  return {
    groups: [
      {
        name: 'System Prompt',
        tokenType: 1,
        tokenSource: 1,
        numTokens: 4_200,
        children: [
          { label: 'identity', numTokens: 1_200 },
          { label: 'harness_rules', numTokens: 3_000 },
        ],
      },
      {
        name: 'Tools',
        tokenType: 2,
        tokenSource: 1,
        numTokens: 6_500,
        children: [
          { label: 'read_file', numTokens: 900 },
          { label: 'edit_file', numTokens: 1_400 },
          { label: 'run_command', numTokens: 1_200 },
        ],
      },
      {
        name: 'Mcp Tools',
        tokenType: 4,
        tokenSource: 2,
        numTokens: 1_500,
        children: [{ label: 'mcp__synthetic__query', numTokens: 1_500 }],
      },
      {
        name: 'Rules',
        tokenType: 3,
        tokenSource: 2,
        numTokens: 800,
        children: [{ label: 'workspace_rule.md', numTokens: 800 }],
      },
      {
        name: 'Skills',
        tokenType: 5,
        tokenSource: 2,
        numTokens: 600,
        children: [{ label: 'synthetic-skill', numTokens: 600 }],
      },
      {
        name: 'Chat Messages',
        tokenType: 7,
        tokenSource: 2,
        numTokens: 6_400,
        children: [
          { label: '0: USER_INPUT', numTokens: 400 },
          { label: '1: PLANNER_RESPONSE', numTokens: 2_500 },
          { label: '2: GENERIC', numTokens: 3_500 },
        ],
      },
    ],
    totalTokens: 20_000,
  };
}

/**
 * Creates a valid 7-table Antigravity conversation SQLite DB with authentic Protobuf blobs.
 * Supports `walMode: true` and `leaveActiveWal: true` (leaves genuine uncheckpointed frames
 * in `<dbPath>-wal` with zero leaked file descriptors).
 *
 * @param {string} dbPath
 * @param {Record<string, any>} [spec]
 */
export function createSyntheticConversationDb(dbPath, spec = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const cascadeId = spec.cascadeId ?? crypto.randomUUID();
  const trajectoryId = spec.trajectoryId ?? cascadeId;
  const trajectoryType = spec.trajectoryType ?? 4;
  const source = spec.source ?? 17;
  const baseTimeMs = spec.baseTimeMs ?? Date.UTC(2026, 0, 15, 10, 0, 0);
  const defaults = {
    cascadeId,
    trajectoryId,
    baseTimeMs,
    modelEnum: spec.modelEnum ?? 1532,
    responseModel: spec.responseModel ?? 'gemini-4-neon',
    modelDisplayName: spec.modelDisplayName ?? 'Gemini Neon (High)',
    maxContextTokens: spec.maxContextTokens ?? 512_000,
  };

  const generations = spec.generations ?? [
    {
      idx: 0,
      stepIndices: [1],
      inputTokens: 2_000,
      cacheReadTokens: 18_000,
      thinkingOutputTokens: 400,
      responseOutputTokens: 250,
      ttftMs: 420,
      streamingDurationMs: 1_850,
      tokenBreakdown: defaultTokenBreakdown(),
    },
    {
      idx: 1,
      stepIndices: [3],
      inputTokens: 3_500,
      cacheReadTokens: 21_500,
      thinkingOutputTokens: 500,
      responseOutputTokens: 300,
      ttftMs: 390,
      streamingDurationMs: 1_600,
      retryCount: 1,
      retryInfos: [
        {
          usage: {
            modelEnum: defaults.modelEnum,
            inputTokens: 3_500,
            cacheReadTokens: 21_500,
            outputTokens: 0,
            apiProvider: 24,
          },
          error: 'RESOURCE_EXHAUSTED',
          attemptId: 'retry-001',
          reasonCode: 429,
          retryDelayMs: 1_200,
        },
      ],
    },
  ];

  const steps = spec.steps ?? [
    {
      idx: 0,
      stepType: 14, // USER_INPUT
      status: 3,
      createdAtMs: baseTimeMs,
      query: 'Inspect synthetic workspace module and summarize tests.',
    },
    {
      idx: 1,
      stepType: 15, // PLANNER_RESPONSE
      status: 3,
      createdAtMs: baseTimeMs + 1_000,
      completedAtMs: baseTimeMs + 3_000,
      generatorModelEnum: defaults.modelEnum,
      executionId: 'exec-synthetic-0',
      response: 'Reading synthetic module file.',
      thinking: 'Need to inspect src/app.mjs first.',
      thinkingDurationMs: 450,
      toolCalls: [
        {
          id: 'call-1',
          name: 'read_file',
          args: { Path: '/workspace/synthetic-project/src/app.mjs' },
        },
      ],
    },
    {
      idx: 2,
      stepType: 132, // GENERIC
      status: 3,
      createdAtMs: baseTimeMs + 3_100,
      completedAtMs: baseTimeMs + 3_250,
      toolCall: {
        id: 'call-1',
        name: 'read_file',
        args: { Path: '/workspace/synthetic-project/src/app.mjs' },
      },
      toolSummary: 'Read src/app.mjs',
    },
    {
      idx: 3,
      stepType: 15, // PLANNER_RESPONSE
      status: 3,
      createdAtMs: baseTimeMs + 4_000,
      completedAtMs: baseTimeMs + 6_000,
      generatorModelEnum: defaults.modelEnum,
      executionId: 'exec-synthetic-1',
      response: 'Completed inspection of synthetic module.',
      thinking: 'All checks look healthy.',
      thinkingDurationMs: 320,
    },
  ];

  // Optional checkpoint step
  if (spec.includeCheckpoint && !steps.some((s) => s.stepType === 23)) {
    const nextIdx = steps.length > 0 ? Math.max(...steps.map((s) => s.idx)) + 1 : 0;
    steps.push({
      idx: nextIdx,
      stepType: 23, // CHECKPOINT
      status: 3,
      createdAtMs: baseTimeMs + 10_000,
      completedAtMs: baseTimeMs + 12_500,
      compactionSeq: 1,
      summary: 'Synthetic compacted conversation summary covering prior tool reads and edits.',
      startStepIdx: 0,
      endStepIdx: nextIdx - 1,
      modelUsage: {
        modelEnum: defaults.modelEnum,
        inputTokens: 12_000,
        cacheReadTokens: 480_000,
        outputTokens: 3_200,
        thinkingOutputTokens: 700,
        responseOutputTokens: 2_500,
        apiProvider: 24,
      },
    });
  }

  // Optional forkClonedSteps
  const forkCloned = [];
  if (spec.forkClonedSteps) {
    if (Array.isArray(spec.forkClonedSteps)) {
      forkCloned.push(...spec.forkClonedSteps);
    } else if (typeof spec.forkClonedSteps === 'object') {
      const count = spec.forkClonedSteps.count ?? 2;
      const originCascadeId = spec.forkClonedSteps.originCascadeId ?? 'fork-origin-cascade-0001';
      for (let i = 0; i < count; i++) {
        forkCloned.push({
          idx: 100 + i,
          stepType: i % 2 === 0 ? 14 : 15,
          status: 3,
          createdAtMs: baseTimeMs - (count - i) * 5_000,
          content: `Cloned synthetic step ${i}`,
          sourceTrajectoryStepInfo: { stepIndex: i, originCascadeId },
        });
      }
    }
  }

  const allSteps = [...steps, ...forkCloned];

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA synchronous = OFF;');
  if (spec.walMode || spec.leaveActiveWal) {
    db.exec('PRAGMA journal_mode = WAL;');
  }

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
      has_subtrajectory NUMERIC NOT NULL DEFAULT false,
      metadata BLOB,
      error_details BLOB,
      permissions BLOB,
      task_details BLOB,
      render_info BLOB,
      step_payload BLOB,
      step_format INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_steps_status ON steps(status);
    CREATE INDEX idx_steps_step_type ON steps(step_type);
    CREATE TABLE executor_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
    CREATE TABLE parent_references (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
    CREATE TABLE battle_mode_infos (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
  `);

  db.prepare(
    'INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)',
  ).run(trajectoryId, cascadeId, trajectoryType, source);

  const metaBlob = encodeTrajectoryMetadataBlob(spec, baseTimeMs);
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', metaBlob);

  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  const insertStep = db.prepare(`
    INSERT INTO steps (
      idx, step_type, status, has_subtrajectory, metadata, error_details,
      permissions, task_details, render_info, step_payload, step_format
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertExec = db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)');
  const insertParentRef = db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)');

  const walSplitGenIdx =
    spec.leaveActiveWal && generations.length > 1 ? generations.length - 1 : generations.length;
  const walSplitStepIdx =
    spec.leaveActiveWal && allSteps.length > 1 ? allSteps.length - 1 : allSteps.length;

  function writeGenerationRow(g, index) {
    const idx = g.idx ?? index;
    const blob = encodeGenMetadata({ ...g, idx }, defaults);
    insertGen.run(idx, blob, blob.length);

    const execBlob = pbMessage([
      pbString(9, g.executionId ?? `exec-synthetic-${idx}`),
      pbBytes(
        10,
        pbMessage([
          pbBytes(
            1,
            encodePlannerConfig(
              g.plannerConfig ?? {
                planModelEnum: g.modelEnum ?? defaults.modelEnum,
                modelName: g.responseModel ?? defaults.responseModel,
                executionModelEnum: g.executionModelEnum,
              },
            ),
          ),
        ]),
      ),
    ]);
    insertExec.run(idx, execBlob);
  }

  function writeStepRow(s, index) {
    const idx = s.idx ?? index;
    const stepMeta = encodeStepMetadata(s, defaults);
    const payload = encodeStepPayload(s, stepMeta);
    const taskDetails = s.taskDetails
      ? pbMessage([
          pbString(1, s.taskDetails.id ?? `task-${idx}`),
          pbString(4, s.taskDetails.description ?? 'Synthetic task'),
          pbString(7, s.taskDetails.title ?? 'Synthetic task title'),
          s.taskDetails.movedToBackgroundAtMs
            ? pbBytes(8, pbTimestamp(s.taskDetails.movedToBackgroundAtMs))
            : null,
        ])
      : null;

    insertStep.run(
      idx,
      s.stepType,
      s.status ?? 3,
      s.hasSubtrajectory ? 1 : 0,
      stepMeta,
      null,
      null,
      taskDetails,
      null,
      payload,
      0,
    );
  }

  // Write base rows
  for (let i = 0; i < walSplitGenIdx; i++) {
    writeGenerationRow(generations[i], i);
  }
  for (let i = 0; i < walSplitStepIdx; i++) {
    writeStepRow(allSteps[i], i);
  }

  if (Array.isArray(spec.parentReferences)) {
    spec.parentReferences.forEach((pr, idx) => {
      const prBlob = pbMessage([
        pbString(1, pr.kind ?? 'fork'),
        pbVarint(2, pr.stepIndex ?? 0),
        pbVarint(4, pr.stepType ?? 15),
        pbString(6, pr.parentCascadeId ?? 'parent-cascade-0001'),
      ]);
      insertParentRef.run(idx, prBlob);
    });
  } else if (forkCloned.length > 0) {
    const originId =
      forkCloned[0].sourceTrajectoryStepInfo?.originCascadeId ?? 'fork-origin-cascade-0001';
    const prBlob = pbMessage([
      pbString(1, 'fork'),
      pbVarint(2, forkCloned.length),
      pbVarint(4, 15),
      pbString(6, originId),
    ]);
    insertParentRef.run(0, prBlob);
  }

  let walPath = null;
  let walBytes = 0;

  if (spec.leaveActiveWal) {
    // Flush base rows to main DB, disable autocheckpoint, then insert WAL-only rows
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('PRAGMA wal_autocheckpoint = 0;');

    for (let i = walSplitGenIdx; i < generations.length; i++) {
      writeGenerationRow(generations[i], i);
    }
    for (let i = walSplitStepIdx; i < allSteps.length; i++) {
      writeStepRow(allSteps[i], i);
    }

    // Ensure at least one WAL-only write even when 0/1 rows were supplied
    if (walSplitGenIdx === generations.length && walSplitStepIdx === allSteps.length) {
      db.prepare('UPDATE trajectory_meta SET source = ? WHERE trajectory_id = ?').run(
        source,
        trajectoryId,
      );
    }

    walPath = `${dbPath}-wal`;
    const dbSnap = fs.readFileSync(dbPath);
    const walSnap = fs.existsSync(walPath) ? fs.readFileSync(walPath) : Buffer.alloc(0);
    db.close();

    // Restore pre-close DB + WAL snapshot so uncheckpointed WAL frames remain on disk
    // without leaving open SQLite file handles.
    fs.writeFileSync(dbPath, dbSnap);
    if (walSnap.length > 0) {
      fs.writeFileSync(walPath, walSnap);
      walBytes = walSnap.length;
    }
  } else {
    db.close();
  }

  return {
    dbPath,
    walPath,
    walBytes,
    cascadeId,
    trajectoryId,
    generationCount: generations.length,
    stepCount: allSteps.length,
  };
}

// ---------------------------------------------------------------------------
// Synthetic `transcript.jsonl` Factory
// ---------------------------------------------------------------------------

function quoteArgsForTranscript(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = JSON.stringify(v);
  }
  return out;
}

/**
 * Writes a realistic synthetic `transcript.jsonl` (and optional `transcript_full.jsonl`).
 * All tool call args are JSON-encoded strings matching live Antigravity logs.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [spec]
 */
export function createSyntheticTranscript(filePath, spec = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const model = spec.model ?? 'gemini-4-neon-high';
  const baseTimeMs = spec.baseTimeMs ?? Date.UTC(2026, 0, 15, 10, 0, 0);
  const subagentConversationId =
    spec.subagentConversationId ?? '00000000-0000-4000-8000-000000000202';

  let records;
  let fullRecords = null;

  if (Array.isArray(spec.records)) {
    records = spec.records;
    if (Array.isArray(spec.fullRecords)) {
      fullRecords = spec.fullRecords;
    }
  } else {
    records = [];
    let stepIdx = 0;
    let tick = 0;
    const nextIso = () => new Date(baseTimeMs + tick++ * 1_500).toISOString();

    records.push({
      step_index: stepIdx++,
      type: 'USER_INPUT',
      status: 'DONE',
      source: 'USER_EXPLICIT',
      created_at: nextIso(),
      content: '<USER_REQUEST>Run synthetic audit on workspace module.</USER_REQUEST>',
    });

    // Turn 0: file read (+ optional skill load, optional plan mode enter)
    const turn0Calls = [
      {
        name: 'read_file',
        args: quoteArgsForTranscript({
          Path: '/workspace/synthetic-project/src/index.mjs',
          StartLine: 1,
          EndLine: 120,
        }),
      },
    ];
    if (spec.includeSkillLoad) {
      turn0Calls.push({
        name: 'read_file',
        args: quoteArgsForTranscript({
          Path: '/workspace/synthetic-project/.agents/skills/synthetic-audit/SKILL.md',
        }),
      });
    }
    if (spec.includePlanMode) {
      turn0Calls.push({
        name: 'enter_plan_mode',
        args: quoteArgsForTranscript({ Reason: 'Draft synthetic plan' }),
      });
    }

    records.push({
      step_index: stepIdx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      source: 'MODEL',
      created_at: nextIso(),
      model,
      input_tokens: 1_500,
      cache_read_tokens: 18_500,
      output_tokens: 420,
      thinking: 'Inspecting source file and relevant project rules.',
      content: 'Let me inspect the synthetic source module.',
      tool_calls: turn0Calls,
    });

    const t0Start = nextIso();
    const t0End = nextIso();
    records.push({
      step_index: stepIdx++,
      type: 'GENERIC',
      status: 'DONE',
      source: 'SYSTEM',
      created_at: t0End,
      content: `Created At: ${t0Start}\nCompleted At: ${t0End}\nexport function hello() { return "synthetic"; }`,
    });

    if (spec.includeSystemMessage) {
      records.push({
        step_index: stepIdx++,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: nextIso(),
        content: `[Message] timestamp=${nextIso()} sender=${subagentConversationId} content=Synthetic update`,
      });
    }

    if (spec.includeSkillLoad) {
      const sStart = nextIso();
      const sEnd = nextIso();
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: sEnd,
        content: `Created At: ${sStart}\nCompleted At: ${sEnd}\n# Synthetic Audit Skill\nFollow checklist.`,
      });
    }

    if (spec.includePlanMode) {
      const pStart = nextIso();
      const pEnd = nextIso();
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: pEnd,
        content: `Created At: ${pStart}\nCompleted At: ${pEnd}\nEntered plan mode.`,
      });
    }

    // Optional rewind: emit a tentative branch then rewind over it
    if (spec.includeRewind) {
      const rewindTarget = stepIdx;
      records.push({
        step_index: stepIdx++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        source: 'MODEL',
        created_at: nextIso(),
        model,
        input_tokens: 2_000,
        cache_read_tokens: 20_000,
        output_tokens: 150,
        content: 'Discarded branch planner response.',
        tool_calls: [],
      });
      records.push({
        step_index: stepIdx++,
        type: 'USER_INPUT',
        status: 'DONE',
        source: 'USER_EXPLICIT',
        created_at: nextIso(),
        content: 'Discarded user follow-up.',
      });
      // Rewind back to rewindTarget
      stepIdx = rewindTarget;
    }

    // Turn 1: edit + shell command (+ optional subagent)
    const turn1Calls = [
      {
        name: 'edit_file',
        args: quoteArgsForTranscript({
          Path: '/workspace/synthetic-project/src/index.mjs',
          Target: 'synthetic',
          Replacement: 'synthetic-updated',
        }),
      },
      {
        name: 'run_command',
        args: quoteArgsForTranscript({
          CommandLine: 'node --test',
          WaitMsBeforeAsync: 5000,
        }),
      },
    ];
    if (spec.includeSubagent) {
      turn1Calls.push({
        name: 'invoke_subagent',
        args: quoteArgsForTranscript({
          Role: 'Test Runner',
          TypeName: 'worker',
          Model: 'gemini-4-carbon-high',
          Prompt: 'Run synthetic validation checks.',
        }),
      });
    }
    if (spec.includePlanMode) {
      turn1Calls.push({
        name: 'exit_plan_mode',
        args: quoteArgsForTranscript({ Summary: 'Plan approved' }),
      });
    }

    records.push({
      step_index: stepIdx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      source: 'MODEL',
      created_at: nextIso(),
      model,
      input_tokens: 2_200,
      cache_read_tokens: 23_800,
      output_tokens: 510,
      thinking: 'Applying edit and executing synthetic test command.',
      content: 'Updating synthetic module and running tests.',
      tool_calls: turn1Calls,
    });

    // Result 0: edit_file
    records.push({
      step_index: stepIdx++,
      type: 'GENERIC',
      status: 'DONE',
      source: 'SYSTEM',
      created_at: nextIso(),
      content: 'Made 1 replacement.',
    });

    // Result 1: run_command (optionally error)
    if (spec.includeError) {
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'ERROR',
        source: 'SYSTEM',
        created_at: nextIso(),
        exit_code: 1,
        error: 'Synthetic command failed with exit code 1',
        content: 'AssertionError: synthetic failure',
      });
    } else {
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: nextIso(),
        exit_code: 0,
        content: 'All synthetic tests passed.',
      });
    }

    // Result 2: invoke_subagent
    if (spec.includeSubagent) {
      const subStart = nextIso();
      const subEnd = nextIso();
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: subEnd,
        content: `Created At: ${subStart}\nCompleted At: ${subEnd}\n${JSON.stringify({
          conversationId: subagentConversationId,
          logAbsoluteUri: `file:///workspace/synthetic-logs/${subagentConversationId}/transcript.jsonl`,
        })}`,
      });
    }

    // Result 3: exit_plan_mode
    if (spec.includePlanMode) {
      records.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: nextIso(),
        content: 'Exited plan mode.',
      });
    }

    if (spec.includeCheckpoint) {
      records.push({
        step_index: stepIdx++,
        type: 'CHECKPOINT',
        status: 'DONE',
        source: 'SYSTEM',
        created_at: nextIso(),
        input_tokens: 8_000,
        cache_read_tokens: 492_000,
        output_tokens: 2_400,
        content: 'Synthetic checkpoint compaction summary of preceding session work.',
      });
    }

    // Final turn
    records.push({
      step_index: stepIdx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      source: 'MODEL',
      created_at: nextIso(),
      model,
      input_tokens: spec.includeCheckpoint ? 4_000 : 1_800,
      cache_read_tokens: spec.includeCheckpoint ? 42_000 : 28_200,
      output_tokens: 280,
      thinking: 'Summarizing completed work.',
      content: 'Synthetic audit complete.',
      tool_calls: [],
    });
  }

  let body = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  if (typeof spec.trailingPartialLine === 'string') {
    body += spec.trailingPartialLine;
  } else if (spec.trailingPartialLine === true) {
    body += '{"step_index":999,"type":"PLANNER_RESPO';
  }

  fs.writeFileSync(filePath, body, 'utf8');

  let fullPath = null;
  if (fullRecords || spec.withFullTranscript) {
    fullPath = path.join(path.dirname(filePath), 'transcript_full.jsonl');
    const sourceRecords = fullRecords ?? records.map(({ truncated_fields, ...rest }) => rest);
    fs.writeFileSync(
      fullPath,
      sourceRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
  }

  return { filePath, fullPath, recordCount: records.length };
}

// ---------------------------------------------------------------------------
// Synthetic Workspace Factory
// ---------------------------------------------------------------------------

/**
 * Creates a synthetic workspace containing `.agents/skills`, `.agents/rules`,
 * `GEMINI.md`, `AGENTS.md`, and `mcp_config.json`.
 *
 * @param {string} workspaceDir
 * @param {Record<string, any>} [spec]
 */
export function createSyntheticWorkspace(workspaceDir, spec = {}) {
  fs.mkdirSync(workspaceDir, { recursive: true });

  const skills = spec.skills ?? [
    {
      name: 'synthetic-audit',
      content:
        '---\nname: synthetic-audit\ndescription: Synthetic audit checklist skill\n---\n# Synthetic Audit\nRun tests and report concise metrics.\n',
    },
    {
      name: 'synthetic-refactor',
      content:
        '---\nname: synthetic-refactor\ndescription: Synthetic safe refactor skill\n---\n# Synthetic Refactor\nPreserve public API exports.\n',
    },
  ];

  const rules = spec.rules ?? [
    {
      name: 'code-style.md',
      content: '# Synthetic Code Style\nUse ESM modules with zero external runtime dependencies.\n',
    },
  ];

  const skillPaths = [];
  for (const sk of skills) {
    const skDir = path.join(workspaceDir, '.agents', 'skills', sk.name);
    fs.mkdirSync(skDir, { recursive: true });
    const skFile = path.join(skDir, 'SKILL.md');
    fs.writeFileSync(skFile, sk.content, 'utf8');
    skillPaths.push(skFile);
  }

  const rulePaths = [];
  const rulesDir = path.join(workspaceDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  for (const rl of rules) {
    const rlFile = path.join(rulesDir, rl.name);
    fs.writeFileSync(rlFile, rl.content, 'utf8');
    rulePaths.push(rlFile);
  }

  const geminiMdPath = path.join(workspaceDir, 'GEMINI.md');
  fs.writeFileSync(
    geminiMdPath,
    spec.geminiMd ?? '# Synthetic Project Instructions\nAlways keep modules zero-dependency.\n',
    'utf8',
  );

  const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
  fs.writeFileSync(
    agentsMdPath,
    spec.agentsMd ?? '# Synthetic Agent Guide\nFollow test-driven verification.\n',
    'utf8',
  );

  const mcpConfigPath = path.join(workspaceDir, 'mcp_config.json');
  const mcpConfig = spec.mcpConfig ?? {
    mcpServers: {
      synthetic_docs: {
        command: 'node',
        args: ['synthetic-mcp-server.mjs'],
        disabled: false,
      },
      synthetic_metrics: {
        command: 'node',
        args: ['synthetic-metrics-mcp.mjs'],
        disabled: true,
      },
    },
  };
  fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  return {
    workspaceDir,
    skillPaths,
    rulePaths,
    geminiMdPath,
    agentsMdPath,
    mcpConfigPath,
  };
}

// ---------------------------------------------------------------------------
// Synthetic AppData Directory Tree Factory
// ---------------------------------------------------------------------------

function createConversationSummariesDb(summariesDbPath, rows) {
  fs.mkdirSync(path.dirname(summariesDbPath), { recursive: true });
  const db = new DatabaseSync(summariesDbPath);
  db.exec('PRAGMA synchronous = OFF;');

  db.exec(`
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
      battle_id TEXT,
      winning_conversation_id TEXT,
      not_fully_idle NUMERIC,
      killed NUMERIC,
      last_user_input_time DATETIME,
      last_user_input_step_index INTEGER,
      app_data_dir TEXT,
      raw_summary BLOB,
      group_id TEXT
    );
    CREATE INDEX idx_cs_last_modified_time ON conversation_summaries(last_modified_time);
    CREATE INDEX idx_cs_last_user_input_time ON conversation_summaries(last_user_input_time);

    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE search_schema_version (
      version INTEGER PRIMARY KEY
    );
  `);

  try {
    db.exec(`
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id, chunk_index, last_modified_time, step_count,
        archived, title, workspace, project, user_body, agent_body
      );
    `);
  } catch {
    db.exec(`
      CREATE TABLE conversations_fts (
        conversation_id TEXT,
        chunk_index INTEGER,
        last_modified_time TEXT,
        step_count INTEGER,
        archived INTEGER,
        title TEXT,
        workspace TEXT,
        project TEXT,
        user_body TEXT,
        agent_body TEXT
      );
    `);
  }

  db.prepare('INSERT INTO search_schema_version (version) VALUES (?)').run(3);

  const insertSummary = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, agent_name,
      parent_conversation_id, nesting_depth, battle_id, winning_conversation_id,
      not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
      app_data_dir, raw_summary, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertParent = db.prepare(
    'INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)',
  );
  const insertFts = db.prepare(`
    INSERT INTO conversations_fts (
      conversation_id, chunk_index, last_modified_time, step_count,
      archived, title, workspace, project, user_body, agent_body
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const r of rows) {
    const lastModIso = new Date(r.lastModifiedMs).toISOString();
    const rawSummary = encodeCascadeSummaryBlob(r);
    insertSummary.run(
      r.conversationId,
      r.title,
      r.preview ?? 'Synthetic conversation preview',
      r.stepCount,
      lastModIso,
      JSON.stringify(r.workspaceUris ?? ['file:///workspace/synthetic-project']),
      r.status ?? 'IDLE',
      r.source ?? 'CLI',
      r.projectId ?? 'proj-synthetic',
      r.agentName ?? null,
      r.parentConversationId ?? null,
      r.nestingDepth ?? 0,
      null,
      null,
      0,
      0,
      lastModIso,
      0,
      r.appDataDir ?? '',
      rawSummary,
      null,
    );

    if (r.parentConversationId) {
      insertParent.run(r.conversationId, r.parentConversationId);
    }

    insertFts.run(
      r.conversationId,
      -1,
      lastModIso,
      r.stepCount,
      0,
      r.title,
      'file:///workspace/synthetic-project',
      r.projectId ?? 'proj-synthetic',
      'Synthetic user query',
      'Synthetic agent response',
    );
  }

  db.close();
}

/**
 * Creates a synthetic `~/.gemini/antigravity-cli` (and optional `~/.gemini/antigravity`) tree
 * with multiple conversations, `conversation_summaries.db`, a parent+child subagent pair,
 * and synthetic `settings.json`.
 *
 * @param {string} baseDir
 * @param {Record<string, any>} [spec]
 */
export function createSyntheticAppDataDir(baseDir, spec = {}) {
  fs.mkdirSync(baseDir, { recursive: true });

  const cliDir = path.join(baseDir, 'antigravity-cli');
  const cliConvDir = path.join(cliDir, 'conversations');
  const cliBrainDir = path.join(cliDir, 'brain');
  fs.mkdirSync(cliConvDir, { recursive: true });
  fs.mkdirSync(cliBrainDir, { recursive: true });

  const baseTimeMs = spec.baseTimeMs ?? Date.UTC(2026, 0, 15, 10, 0, 0);
  const parentId = spec.parentConversationId ?? '00000000-0000-4000-8000-000000000101';
  const childId = spec.childConversationId ?? '00000000-0000-4000-8000-000000000202';
  const standaloneId = spec.standaloneConversationId ?? '00000000-0000-4000-8000-000000000303';

  // 1. Parent conversation (invokes child subagent)
  const parentDbPath = path.join(cliConvDir, `${parentId}.db`);
  createSyntheticConversationDb(parentDbPath, {
    cascadeId: parentId,
    trajectoryId: parentId,
    baseTimeMs,
    modelEnum: 1532,
    responseModel: 'gemini-4-neon',
    modelDisplayName: 'Gemini Neon (High)',
    includeCheckpoint: true,
    walMode: Boolean(spec.walMode),
  });
  const parentTranscriptPath = path.join(
    cliBrainDir,
    parentId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  createSyntheticTranscript(parentTranscriptPath, {
    model: 'gemini-4-neon-high',
    baseTimeMs,
    includeSubagent: true,
    subagentConversationId: childId,
    includeSkillLoad: true,
    includeCheckpoint: true,
  });

  // 2. Child subagent conversation (linked to parent)
  const childDbPath = path.join(cliConvDir, `${childId}.db`);
  createSyntheticConversationDb(childDbPath, {
    cascadeId: childId,
    trajectoryId: childId,
    source: 16, // SUBAGENT
    baseTimeMs: baseTimeMs + 5_000,
    modelEnum: 1427,
    responseModel: 'gemini-4-carbon',
    modelDisplayName: 'Gemini Carbon (High)',
    parentConversationId: parentId,
    rootConversationId: parentId,
    nestingDepth: 1,
    subagentSpec: { typeName: 'worker', role: 'Test Runner' },
  });
  const childTranscriptPath = path.join(
    cliBrainDir,
    childId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  createSyntheticTranscript(childTranscriptPath, {
    model: 'gemini-4-carbon-high',
    baseTimeMs: baseTimeMs + 5_000,
  });

  // 3. Standalone CLI conversation (Claude 5.5)
  const standaloneDbPath = path.join(cliConvDir, `${standaloneId}.db`);
  createSyntheticConversationDb(standaloneDbPath, {
    cascadeId: standaloneId,
    trajectoryId: standaloneId,
    baseTimeMs: baseTimeMs + 60_000,
    modelEnum: 1402,
    responseModel: 'claude-opus-5-5',
    modelDisplayName: 'Claude Opus 5.5 (High)',
    maxContextTokens: 1_000_000,
  });
  const standaloneTranscriptPath = path.join(
    cliBrainDir,
    standaloneId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  createSyntheticTranscript(standaloneTranscriptPath, {
    model: 'claude-opus-5-5-high',
    baseTimeMs: baseTimeMs + 60_000,
    includePlanMode: true,
  });

  const summariesDbPath = path.join(cliDir, 'conversation_summaries.db');
  createConversationSummariesDb(summariesDbPath, [
    {
      conversationId: parentId,
      title: 'Synthetic Parent Session',
      stepCount: 5,
      createdAtMs: baseTimeMs,
      lastModifiedMs: baseTimeMs + 20_000,
      source: 'CLI',
      sourceEnum: 17,
      appDataDir: cliDir,
    },
    {
      conversationId: childId,
      title: 'Synthetic Child Subagent',
      stepCount: 4,
      createdAtMs: baseTimeMs + 5_000,
      lastModifiedMs: baseTimeMs + 15_000,
      source: 'SUBAGENT',
      sourceEnum: 16,
      parentConversationId: parentId,
      nestingDepth: 1,
      appDataDir: cliDir,
    },
    {
      conversationId: standaloneId,
      title: 'Synthetic Standalone Claude Session',
      stepCount: 4,
      createdAtMs: baseTimeMs + 60_000,
      lastModifiedMs: baseTimeMs + 90_000,
      source: 'CLI',
      sourceEnum: 17,
      appDataDir: cliDir,
    },
  ]);

  const settingsPath = path.join(cliDir, 'settings.json');
  const settings = spec.settings ?? {
    theme: 'default',
    statusLine: {
      type: 'command',
      command: "'/workspace/synthetic-project/bin/statusline.sh'",
      enabled: true,
      padding: 0,
      stack_with_default: false,
    },
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');

  // Optional desktop `~/.gemini/antigravity` tree
  let desktopDir = null;
  let desktopConversation = null;
  if (spec.includeDesktop !== false) {
    desktopDir = path.join(baseDir, 'antigravity');
    const desktopConvDir = path.join(desktopDir, 'conversations');
    const desktopBrainDir = path.join(desktopDir, 'brain');
    fs.mkdirSync(desktopConvDir, { recursive: true });
    fs.mkdirSync(desktopBrainDir, { recursive: true });

    const desktopId = spec.desktopConversationId ?? '00000000-0000-4000-8000-000000000404';
    const desktopDbPath = path.join(desktopConvDir, `${desktopId}.db`);
    createSyntheticConversationDb(desktopDbPath, {
      cascadeId: desktopId,
      trajectoryId: desktopId,
      source: 12, // INTERACTIVE_CASCADE
      baseTimeMs: baseTimeMs + 120_000,
      modelEnum: 1530,
      responseModel: 'gemini-4-hydrogen-tiered-high',
      modelDisplayName: 'Gemini Hydrogen (High)',
    });
    const desktopTranscriptPath = path.join(
      desktopBrainDir,
      desktopId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    createSyntheticTranscript(desktopTranscriptPath, {
      model: 'gemini-4-hydrogen-high',
      baseTimeMs: baseTimeMs + 120_000,
    });
    createConversationSummariesDb(path.join(desktopDir, 'conversation_summaries.db'), [
      {
        conversationId: desktopId,
        title: 'Synthetic Desktop Session',
        stepCount: 4,
        createdAtMs: baseTimeMs + 120_000,
        lastModifiedMs: baseTimeMs + 150_000,
        source: 'INTERACTIVE_CASCADE',
        sourceEnum: 12,
        appDataDir: desktopDir,
      },
    ]);
    desktopConversation = {
      conversationId: desktopId,
      dbPath: desktopDbPath,
      transcriptPath: desktopTranscriptPath,
    };
  }

  const parentConversation = {
    conversationId: parentId,
    dbPath: parentDbPath,
    transcriptPath: parentTranscriptPath,
  };
  const childConversation = {
    conversationId: childId,
    parentConversationId: parentId,
    dbPath: childDbPath,
    transcriptPath: childTranscriptPath,
  };
  const standaloneConversation = {
    conversationId: standaloneId,
    dbPath: standaloneDbPath,
    transcriptPath: standaloneTranscriptPath,
  };

  return {
    baseDir,
    cliDir,
    desktopDir,
    settingsPath,
    summariesDbPath,
    parentConversation,
    childConversation,
    standaloneConversation,
    desktopConversation,
    conversations: [
      parentConversation,
      childConversation,
      standaloneConversation,
      ...(desktopConversation ? [desktopConversation] : []),
    ],
  };
}
