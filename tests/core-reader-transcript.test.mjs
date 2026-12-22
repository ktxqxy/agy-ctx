import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';

import {
  TranscriptCache,
  classifyTool,
  extractFilePath,
  readTranscript,
  unquoteToolArg,
} from '../src/core/transcript-reader.mjs';
import {
  createSyntheticAppDataDir,
  createSyntheticConversationDb,
  createSyntheticTranscript,
  createSyntheticWorkspace,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const tempDirs = [];

function makeDir(prefix = 'agy-ctx-transcript-') {
  const dir = createTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTempDir(tempDirs.pop());
  }
});

describe('core/transcript-reader: helpers (unquoteToolArg, classifyTool, extractFilePath)', () => {
  it('decodes JSON-encoded tool arguments safely without throwing on plain strings', () => {
    assert.equal(unquoteToolArg('"/workspace/app/index.mjs"'), '/workspace/app/index.mjs');
    assert.equal(unquoteToolArg('100'), 100);
    assert.equal(unquoteToolArg('true'), true);
    assert.equal(unquoteToolArg('false'), false);
    assert.equal(unquoteToolArg('null'), null);
    assert.deepEqual(unquoteToolArg('[1,2,3]'), [1, 2, 3]);
    assert.deepEqual(unquoteToolArg('{"nested":"ok"}'), { nested: 'ok' });
    assert.equal(unquoteToolArg('/already/plain/path.mjs'), '/already/plain/path.mjs');
    assert.equal(unquoteToolArg('not valid json {'), 'not valid json {');
    assert.equal(unquoteToolArg(''), '');
    assert.equal(unquoteToolArg(42), 42);
    assert.equal(unquoteToolArg(undefined), undefined);
  });

  it('classifies all tool categories including mcp__ prefixes', () => {
    assert.equal(classifyTool('read_file'), 'file_read');
    assert.equal(classifyTool('view_file'), 'file_read');
    assert.equal(classifyTool('read_resource'), 'file_read');
    assert.equal(classifyTool('edit_file'), 'file_edit');
    assert.equal(classifyTool('write_to_file'), 'file_edit');
    assert.equal(classifyTool('grep_search'), 'search');
    assert.equal(classifyTool('find'), 'search');
    assert.equal(classifyTool('run_command'), 'shell');
    assert.equal(classifyTool('command_status'), 'shell');
    assert.equal(classifyTool('search_web'), 'web');
    assert.equal(classifyTool('browser_subagent'), 'web');
    assert.equal(classifyTool('enter_plan_mode'), 'plan');
    assert.equal(classifyTool('exit_plan_mode'), 'plan');
    assert.equal(classifyTool('invoke_subagent'), 'subagent');
    assert.equal(classifyTool('swarm'), 'subagent');
    assert.equal(classifyTool('call_mcp_tool'), 'mcp');
    assert.equal(classifyTool('list_resources'), 'mcp');
    assert.equal(classifyTool('mcp__synthetic__fetch'), 'mcp');
    assert.equal(classifyTool('custom_unknown_tool'), 'other');
    assert.equal(classifyTool(null), 'other');
  });

  it('extracts normalized file paths from decoded or raw tool args', () => {
    assert.equal(extractFilePath({ Path: '"/workspace/app/./src/a.mjs"' }), '/workspace/app/src/a.mjs');
    assert.equal(extractFilePath({ AbsolutePath: '/workspace/a.mjs' }), '/workspace/a.mjs');
    assert.equal(extractFilePath({ TargetFile: '/workspace/b.mjs' }), '/workspace/b.mjs');
    assert.equal(extractFilePath({ Uri: 'file:///workspace/c.mjs' }), '/workspace/c.mjs');
    assert.equal(extractFilePath({ Uri: 'https://example.invalid/doc' }), null);
    assert.equal(extractFilePath({}), null);
  });
});

describe('core/transcript-reader: streaming, rewind, pairing, detection & hydration', () => {
  it('tolerates partial trailing mid-write lines without throwing', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    createSyntheticTranscript(transcriptPath, { trailingPartialLine: true });

    const parsed = await readTranscript(transcriptPath);
    assert.equal(parsed.meta.hasPartialTrailingLine, true);
    assert.ok(parsed.meta.nextByteOffset < parsed.meta.byteSize);
    assert.equal(parsed.turns.length, 3);
  });

  it('applies exact rewind suffix replacement and records rewindEvents', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    createSyntheticTranscript(transcriptPath, { includeRewind: true });

    const parsed = await readTranscript(transcriptPath);
    assert.equal(parsed.rewindEvents.length, 1);
    const ev = parsed.rewindEvents[0];
    assert.equal(ev.targetStepIndex, 3);
    assert.equal(ev.discardedCount, 2);
    assert.equal(ev.previousMaxStepIndex, 4);
    assert.equal(ev.atLine, 6);

    // Discarded branch text must not survive in active steps
    assert.equal(
      parsed.steps.some((s) => s.content?.includes('Discarded branch')),
      false,
    );
    // Turn 1 immediately after rewind carries hadRewindSincePrevTurn = true
    assert.equal(parsed.turns[0].hadRewindSincePrevTurn, false);
    assert.equal(parsed.turns[1].hadRewindSincePrevTurn, true);
    assert.equal(parsed.turns[2].hadRewindSincePrevTurn, false);
  });

  it('pairs tool calls positionally across interleaved SYSTEM_MESSAGE and detects skills, plan mode, errors, checkpoints, and subagents', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const subId = '00000000-0000-4000-8000-000000000999';

    createSyntheticTranscript(transcriptPath, {
      includeSkillLoad: true,
      includePlanMode: true,
      includeSystemMessage: true,
      includeError: true,
      includeCheckpoint: true,
      includeSubagent: true,
      subagentConversationId: subId,
    });

    const parsed = await readTranscript(transcriptPath);
    assert.equal(parsed.turns.length, 3);

    // Turn 0 had 3 tool calls: read_file, read_file (SKILL.md), enter_plan_mode
    // with a SYSTEM_MESSAGE interleaved between result 0 and result 1!
    const t0 = parsed.turns[0];
    assert.equal(t0.toolCalls.length, 3);
    assert.equal(t0.toolCalls[0].name, 'read_file');
    assert.equal(t0.toolCalls[0].resultStepIndex, 2);
    assert.equal(t0.toolCalls[0].durationMs, 1_500);
    // Step 3 was SYSTEM_MESSAGE, so toolCalls[1] must pair with step 4!
    assert.equal(t0.toolCalls[1].name, 'read_file');
    assert.equal(t0.toolCalls[1].resultStepIndex, 4);
    assert.equal(t0.toolCalls[2].name, 'enter_plan_mode');
    assert.equal(t0.toolCalls[2].resultStepIndex, 5);
    assert.equal(t0.hasSkillLoad, true);
    assert.deepEqual(t0.loadedSkills, ['synthetic-audit']);
    assert.equal(t0.planModeTransition, 'enter');
    assert.equal(t0.measuredContextTokens, 20_000);
    assert.equal(t0.isMeasured, true);
    assert.equal(t0.toolSetSignature, 'enter_plan_mode,read_file');

    // System message parsed with subagent sender
    assert.equal(parsed.systemMessages.length, 1);
    assert.equal(parsed.systemMessages[0].senderId, subId);
    assert.equal(parsed.systemMessages[0].isSubagentMessage, true);

    // Turn 1 follows the interleaved SYSTEM_MESSAGE
    const t1 = parsed.turns[1];
    assert.equal(t1.hadSystemMessageSincePrevTurn, true);
    assert.equal(t1.planModeTransition, 'exit');
    assert.equal(t1.toolCalls[0].name, 'edit_file');
    assert.equal(t1.toolCalls[1].name, 'run_command');
    assert.equal(t1.toolCalls[1].exitCode, 1);
    assert.equal(t1.toolCalls[1].isError, true);
    assert.equal(t1.toolCalls[2].name, 'invoke_subagent');
    assert.equal(t1.toolCalls[3].name, 'exit_plan_mode');

    // Turn 2 follows the failing run_command
    const t2 = parsed.turns[2];
    assert.equal(t2.hadErrorSincePrevTurn, true);
    assert.equal(parsed.errorEvents.length, 1);
    assert.equal(parsed.errorEvents[0].toolName, 'run_command');
    assert.equal(parsed.errorEvents[0].exitCode, 1);

    // Subagent invocation extracted from paired GENERIC JSON
    assert.equal(parsed.subagentInvocations.length, 1);
    assert.equal(parsed.subagentInvocations[0].conversationId, subId);
    assert.equal(
      parsed.subagentInvocations[0].logAbsoluteUri,
      `file:///workspace/synthetic-logs/${subId}/transcript.jsonl`,
    );
    assert.equal(parsed.subagentInvocations[0].role, 'Test Runner');
    assert.equal(parsed.subagentInvocations[0].typeName, 'worker');
    assert.equal(parsed.subagentInvocations[0].model, 'gemini-4-carbon-high');

    // Skill loads, plan mode events, checkpoints, fileReads & fileEdits
    assert.equal(parsed.skillLoads.length, 1);
    assert.equal(parsed.skillLoads[0].skillName, 'synthetic-audit');
    assert.equal(parsed.planModeEvents.length, 2);
    assert.deepEqual(
      parsed.planModeEvents.map((e) => e.action),
      ['enter', 'exit'],
    );
    assert.equal(parsed.checkpoints.length, 1);
    assert.equal(parsed.checkpoints[0].inputTokens, 8_000);
    assert.equal(parsed.checkpoints[0].cacheReadTokens, 492_000);
    assert.ok(parsed.checkpoints[0].summaryChars > 0);
    assert.equal(parsed.fileReads.length, 2);
    assert.equal(parsed.fileReads[0].startLine, 1);
    assert.equal(parsed.fileReads[0].endLine, 120);
    assert.equal(parsed.fileEdits.length, 1);
    assert.equal(parsed.fileEdits[0].normalizedPath, '/workspace/synthetic-project/src/index.mjs');
    assert.ok(parsed.fileEdits[0].charLength > 0);
  });

  it('selectively hydrates truncated fields from transcript_full.jsonl when hydrateTruncated is true', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const longContent = 'X'.repeat(5_000);

    createSyntheticTranscript(transcriptPath, {
      records: [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-01-15T10:00:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1_000,
          cache_read_tokens: 9_000,
          output_tokens: 100,
          content: 'X'.repeat(20) + '...[truncated]',
          truncated_fields: ['content'],
          tool_calls: [],
        },
      ],
      fullRecords: [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-01-15T10:00:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1_000,
          cache_read_tokens: 9_000,
          output_tokens: 100,
          content: longContent,
          tool_calls: [],
        },
      ],
    });

    const truncated = await readTranscript(transcriptPath, { hydrateTruncated: false });
    assert.equal(truncated.turns[0].responseChars, 34);
    assert.equal(truncated.meta.hydratedStepsCount, 0);

    const hydrated = await readTranscript(transcriptPath, { hydrateTruncated: true });
    assert.equal(hydrated.turns[0].responseChars, 5_000);
    assert.equal(hydrated.meta.hydratedStepsCount, 1);
    assert.equal(hydrated.steps[0].wasHydrated, true);
  });

  it('handles empty files, corrupt mid-file JSON lines, unmeasured turns, and multi-byte UTF-8 incremental offsets', async () => {
    const dir = makeDir();
    const emptyPath = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyPath, '', 'utf8');
    const emptyRes = await readTranscript(emptyPath);
    assert.equal(emptyRes.steps.length, 0);
    assert.equal(emptyRes.turns.length, 0);
    assert.equal(emptyRes.meta.byteSize, 0);
    assert.equal(emptyRes.meta.hasPartialTrailingLine, false);

    const utf8Path = path.join(dir, 'utf8.jsonl');
    const cache = new TranscriptCache();
    const row0 = JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'ERROR',
      created_at: '2026-01-15T10:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      content: 'Unmeasured turn with UTF-8: 上下文监测 🚀',
      tool_calls: [],
    });
    fs.writeFileSync(utf8Path, `${row0}\n{corrupt-json-line\n`, 'utf8');

    const first = await cache.read(utf8Path);
    assert.equal(first.turns.length, 1);
    assert.equal(first.turns[0].isMeasured, false);
    assert.equal(first.turns[0].measuredContextTokens, 0);
    assert.equal(first.meta.parseErrors, 1);

    const row1 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-01-15T10:00:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 9_500,
      output_tokens: 150,
      content: 'Follow-up after UTF-8 line',
      tool_calls: [],
    });
    fs.appendFileSync(utf8Path, `${row1}\n`, 'utf8');

    const second = await cache.read(utf8Path);
    assert.equal(second.turns.length, 2);
    assert.equal(second.turns[1].isMeasured, true);
    assert.equal(second.turns[1].measuredContextTokens, 10_000);
    assert.equal(second.turns[1].hadErrorSincePrevTurn, true);
    assert.equal(cache.stats().incrementalReads, 1);
  });
});

describe('core/transcript-reader: TranscriptCache incremental reads & resets', () => {
  it('supports cache hit, byte-offset incremental append, rewind fallback, truncation reset, and rotation reset', async () => {
    const dir = makeDir();
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const cache = new TranscriptCache({ maxEntries: 8 });

    const line0 = JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-01-15T10:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1_000,
      cache_read_tokens: 10_000,
      output_tokens: 100,
      content: 'Turn 0',
      tool_calls: [],
    });
    // Include an incomplete partial trailing line initially
    const partialLine1 = '{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE"';
    fs.writeFileSync(transcriptPath, `${line0}\n${partialLine1}`, 'utf8');

    // 1. Initial full read
    const r1 = await cache.read(transcriptPath);
    assert.equal(r1.turns.length, 1);
    assert.equal(r1.meta.hasPartialTrailingLine, true);
    assert.equal(cache.stats().fullReads, 1);

    // 2. Unchanged file -> cache hit
    const r2 = await cache.get(transcriptPath);
    assert.equal(r2, r1);
    assert.equal(cache.stats().hits, 1);

    // 3. Finish writing the previously partial line -> incremental read from committed offset
    const restOfLine1 =
      ',"created_at":"2026-01-15T10:00:05Z","model":"gemini-4-neon-high","input_tokens":1200,"cache_read_tokens":11000,"output_tokens":120,"content":"Turn 1","tool_calls":[]}\n';
    fs.appendFileSync(transcriptPath, restOfLine1, 'utf8');
    const r3 = await cache.read(transcriptPath);
    assert.equal(r3.turns.length, 2);
    assert.equal(r3.meta.hasPartialTrailingLine, false);
    assert.equal(cache.stats().incrementalReads, 1);
    assert.equal(cache.stats().fullReads, 1);

    // 4. Append a rewind line -> falls back to full re-read automatically
    const rewindLine = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-01-15T10:00:10Z',
      model: 'gemini-4-neon-high',
      input_tokens: 900,
      cache_read_tokens: 11_000,
      output_tokens: 80,
      content: 'Turn 1 Rewound',
      tool_calls: [],
    });
    fs.appendFileSync(transcriptPath, `${rewindLine}\n`, 'utf8');
    const r4 = await cache.read(transcriptPath);
    assert.equal(r4.turns.length, 2);
    assert.equal(r4.rewindEvents.length, 1);
    assert.equal(r4.turns[1].hadRewindSincePrevTurn, true);
    assert.equal(cache.stats().rewindFullReads, 1);
    assert.equal(cache.stats().fullReads, 2);

    // 5. Truncate file shorter -> full re-read
    fs.writeFileSync(transcriptPath, `${line0}\n`, 'utf8');
    const r5 = await cache.read(transcriptPath);
    assert.equal(r5.turns.length, 1);
    assert.equal(r5.rewindEvents.length, 0);
    assert.equal(cache.stats().truncationFullReads, 1);
    assert.equal(cache.stats().fullReads, 3);

    // 6. Rotate file (atomic rename with new inode) -> full re-read
    const rotatedTmp = path.join(dir, 'transcript.jsonl.new');
    fs.writeFileSync(rotatedTmp, `${line0}\n${line0.replace('"step_index":0', '"step_index":1')}\n`, 'utf8');
    fs.renameSync(rotatedTmp, transcriptPath);
    const r6 = await cache.read(transcriptPath);
    assert.equal(r6.turns.length, 2);
    assert.equal(cache.stats().rotationFullReads, 1);
    assert.equal(cache.stats().fullReads, 4);
  });
});

describe('tests/fixtures/factory.mjs: smoke tests', () => {
  it('creates valid 7-table SQLite conversation DB with active uncheckpointed WAL, checkpoint, and forkClonedSteps', () => {
    const dir = makeDir('agy-ctx-factory-db-');
    const dbPath = path.join(dir, 'conv-001.db');

    const created = createSyntheticConversationDb(dbPath, {
      walMode: true,
      leaveActiveWal: true,
      includeCheckpoint: true,
      forkClonedSteps: { count: 2, originCascadeId: 'origin-fork-001' },
    });

    assert.ok(fs.existsSync(created.dbPath));
    assert.ok(fs.existsSync(created.walPath));
    assert.ok(created.walBytes > 0, 'expected non-empty uncheckpointed WAL file');

    // Stage copy `.db` + `.db-wal` to verify read-only read sees all WAL rows without mutating originals
    const originalDbMtime = fs.statSync(created.dbPath).mtimeMs;
    const originalWalMtime = fs.statSync(created.walPath).mtimeMs;

    const stageDir = makeDir('agy-ctx-factory-stage-');
    const stagedDb = path.join(stageDir, 'conv-001.db');
    fs.copyFileSync(created.dbPath, stagedDb);
    fs.copyFileSync(created.walPath, `${stagedDb}-wal`);

    const ro = new DatabaseSync(stagedDb);
    ro.exec('PRAGMA query_only = ON;');
    const tables = ro
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    assert.deepEqual(tables, [
      'battle_mode_infos',
      'executor_metadata',
      'gen_metadata',
      'parent_references',
      'steps',
      'trajectory_meta',
      'trajectory_metadata_blob',
    ]);

    const genCount = ro.prepare('SELECT COUNT(*) AS c FROM gen_metadata').get().c;
    const stepCount = ro.prepare('SELECT COUNT(*) AS c FROM steps').get().c;
    const cpCount = ro.prepare('SELECT COUNT(*) AS c FROM steps WHERE step_type = 23').get().c;
    const parentRefCount = ro.prepare('SELECT COUNT(*) AS c FROM parent_references').get().c;
    ro.close();

    assert.equal(genCount, 2);
    assert.equal(stepCount, 7); // 4 default + 1 checkpoint + 2 forkClonedSteps
    assert.equal(cpCount, 1);
    assert.equal(parentRefCount, 1);

    // Originals untouched
    assert.equal(fs.statSync(created.dbPath).mtimeMs, originalDbMtime);
    assert.equal(fs.statSync(created.walPath).mtimeMs, originalWalMtime);
  });

  it('creates synthetic workspace and appData directory trees cleanly', async () => {
    const dir = makeDir('agy-ctx-factory-tree-');
    const ws = createSyntheticWorkspace(path.join(dir, 'workspace'));
    assert.equal(ws.skillPaths.length, 2);
    assert.ok(fs.existsSync(ws.skillPaths[0]));
    assert.ok(fs.existsSync(ws.rulePaths[0]));
    assert.ok(fs.existsSync(ws.geminiMdPath));
    assert.ok(fs.existsSync(ws.agentsMdPath));
    assert.ok(fs.existsSync(ws.mcpConfigPath));

    const appData = createSyntheticAppDataDir(path.join(dir, 'gemini-home'));
    assert.ok(fs.existsSync(appData.settingsPath));
    assert.ok(fs.existsSync(appData.summariesDbPath));
    assert.equal(appData.conversations.length, 4);

    // Parent transcript links to child conversation ID
    const parentParsed = await readTranscript(appData.parentConversation.transcriptPath);
    assert.equal(
      parentParsed.subagentInvocations[0].conversationId,
      appData.childConversation.conversationId,
    );

    // Verify conversation_summaries.db rows
    const sumDb = new DatabaseSync(appData.summariesDbPath, { readOnly: true });
    const count = sumDb.prepare('SELECT COUNT(*) AS c FROM conversation_summaries').get().c;
    const parentRow = sumDb
      .prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?')
      .get(appData.childConversation.conversationId);
    sumDb.close();

    assert.equal(count, 3);
    assert.equal(parentRow.parent_id, appData.parentConversation.conversationId);
  });
});
