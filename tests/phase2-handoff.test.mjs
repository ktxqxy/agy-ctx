/**
 * @fileoverview Comprehensive verification suite for AGY Context Copilot Phase 2 (v1.2.0):
 *  - Loopback security & workspace filename traversal guards (`src/core/handoff.mjs`)
 *  - Model preservation (preventing silent flash downgrade) & anchor file persistence
 *  - Real loopback HTTP ConversationService mock (`ListConversations` concurrency guard + `CreateConversation`)
 *  - Graceful degradation on SANDBOX_BLOCKED / MISSING_ENV (anchor preserved)
 *  - `agy-ctx handoff` CLI (`--dry-run`, `--anchor-only`, `--prompt-file`, `--stdin`, `--workspace-file`)
 *  - PreInvocation `!ctx handoff` / `!ctx handoff go` & Stop hook skip & opt-in `memoryArchival` config
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { runCli } from '../src/cli/commands.mjs';
import {
  DEFAULT_HANDOFF_CONFIG,
  createHandoffConversation,
  loadHandoffConfig,
  normalizeHandoffConfig,
  parseLoopbackLsAddress,
  resolveHandoffModel,
  sanitizeWorkspaceFilename,
  writeHandoffAnchor,
} from '../src/core/index.mjs';
import {
  assessContextHealth,
  buildCoachDirective,
  buildHandoffDirective,
  loadGovernorConfig,
  renderHelpMarkdown,
} from '../src/hooks/governor-core.mjs';
import { handleStopPayload } from '../src/hooks/governor-stop-hook.mjs';
import { handleShortcutPayload, parseCtxCommand } from '../src/hooks/shortcut-hook.mjs';

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-phase2-test-'));
});

after(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function createIoRecorder(stdinText = null) {
  let out = '';
  let err = '';
  const stdout = {
    write(chunk) {
      out += String(chunk);
      return true;
    },
  };
  const stderr = {
    write(chunk) {
      err += String(chunk);
      return true;
    },
  };
  const stdin =
    stdinText !== null
      ? Object.assign(Readable.from([stdinText]), { isTTY: false })
      : { isTTY: true };
  return {
    io: { stdout, stderr, stdin },
    getOut: () => out,
    getErr: () => err,
  };
}

async function startMockConversationServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = {};
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        parsedBody = {};
      }
      const result = await handler({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: parsedBody,
      });
      res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {}));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    address: `127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('Phase 2: Security guards & config normalization', () => {
  it('accepts strict loopback LS addresses and rejects external hosts or schemes', () => {
    assert.equal(parseLoopbackLsAddress('127.0.0.1:41234').ok, true);
    assert.equal(parseLoopbackLsAddress('localhost:8080').ok, true);
    assert.equal(parseLoopbackLsAddress('[::1]:9999').ok, true);

    assert.equal(parseLoopbackLsAddress('example.com:443').ok, false);
    assert.equal(parseLoopbackLsAddress('192.168.1.50:8080').ok, false);
    assert.equal(parseLoopbackLsAddress('http://127.0.0.1:8080').ok, false);
    assert.equal(parseLoopbackLsAddress('127.0.0.1:8080/evil').ok, false);
    assert.equal(parseLoopbackLsAddress('127.0.0.1:99999').ok, false);
    assert.equal(parseLoopbackLsAddress('').ok, false);
  });

  it('rejects workspace handoff filename path traversal and absolute paths', () => {
    assert.equal(sanitizeWorkspaceFilename('.agy-handoff.md'), '.agy-handoff.md');
    assert.equal(sanitizeWorkspaceFilename('docs/handoff.md'), path.join('docs', 'handoff.md'));

    assert.throws(() => sanitizeWorkspaceFilename('../escape.md'));
    assert.throws(() => sanitizeWorkspaceFilename('/etc/passwd'));
    assert.throws(() => sanitizeWorkspaceFilename('foo/../../bar.md'));
    assert.throws(() => sanitizeWorkspaceFilename('bad\0name.md'));
  });

  it('deep-merges handoff & memoryArchival defaults cleanly (memoryArchival off by default)', () => {
    const def = normalizeHandoffConfig(undefined);
    assert.equal(def.writeScratchAnchor, true);
    assert.equal(def.writeWorkspaceHandoffFile, false);
    assert.equal(def.memoryArchival.enabled, false);
    assert.equal(def.memoryArchival.toolHint, 'memory:record_memory');

    const partial = normalizeHandoffConfig({
      writeWorkspaceHandoffFile: true,
      memoryArchival: { enabled: true },
    });
    assert.equal(partial.writeScratchAnchor, true);
    assert.equal(partial.writeWorkspaceHandoffFile, true);
    assert.equal(partial.memoryArchival.enabled, true);
    assert.equal(partial.memoryArchival.maxSuggestions, DEFAULT_HANDOFF_CONFIG.memoryArchival.maxSuggestions);
  });

  it('resolves handoff model without silently downgrading Pro/Neon sessions to flash', () => {
    assert.equal(resolveHandoffModel({ requestedModel: 'custom-model' }).model, 'custom-model');
    assert.equal(
      resolveHandoffModel({
        snapshot: { context: { modelInfo: { id: 'gemini-4-neon-high', family: 'gemini-4-neon', displayName: 'Gemini Neon (High)' } } },
      }).model,
      'pro',
    );
    assert.equal(
      resolveHandoffModel({
        snapshot: { context: { modelInfo: { id: 'gemini-helium-medium', family: 'gemini-helium' } } },
      }).model,
      'flash',
    );
    assert.equal(
      resolveHandoffModel({
        snapshot: { context: { modelInfo: { id: 'gemini-hydrogen-low', family: 'gemini-hydrogen' } } },
      }).model,
      'flash_lite',
    );
    assert.equal(resolveHandoffModel({ snapshot: null }).model, 'pro');
  });
});

describe('Phase 2: Anchor persistence & ConversationService integration', () => {
  it('writes scratch anchor without polluting workspace by default, and writes .agy-handoff.md only when opted in', () => {
    const artDir = path.join(tmpRoot, 'brain-anchor');
    const wsDir = path.join(tmpRoot, 'ws-clean');
    fs.mkdirSync(wsDir, { recursive: true });

    const defaultRes = writeHandoffAnchor({
      title: 'Default Handoff',
      prompt: 'Continue implementing Phase 2.',
      sourceConversationId: 'aaaa1111-2222-3333-4444-555555555555',
      artifactDir: artDir,
      workspaceDir: wsDir,
      writeScratchAnchor: true,
      writeWorkspaceFile: false,
    });

    assert.ok(defaultRes.scratchPath && fs.existsSync(defaultRes.scratchPath));
    assert.equal(defaultRes.workspacePath, null);
    assert.equal(fs.existsSync(path.join(wsDir, '.agy-handoff.md')), false);

    const optInRes = writeHandoffAnchor({
      title: 'Workspace Handoff',
      prompt: 'Also write workspace anchor.',
      sourceConversationId: 'aaaa1111-2222-3333-4444-555555555555',
      artifactDir: artDir,
      workspaceDir: wsDir,
      writeScratchAnchor: true,
      writeWorkspaceFile: true,
    });

    assert.ok(optInRes.workspacePath && fs.existsSync(optInRes.workspacePath));
    assert.ok(fs.readFileSync(optInRes.workspacePath, 'utf8').includes('Also write workspace anchor.'));
  });

  it('blocks CreateConversation when active child subagents are running unless --force is set', async () => {
    let createCalls = 0;
    const server = await startMockConversationServer(({ url }) => {
      if (url.endsWith('/ListConversations')) {
        return {
          status: 200,
          body: {
            conversations: [
              { id: 'child-1', annotations: { title: 'Running Worker' }, state: { runState: 'RUN_STATE_RUNNING' } },
            ],
          },
        };
      }
      if (url.endsWith('/CreateConversation')) {
        createCalls += 1;
        return { status: 200, body: { conversation: { id: 'new-conv-forced' } } };
      }
      return { status: 404, body: {} };
    });

    try {
      const artDir = path.join(tmpRoot, 'brain-busy');
      const blocked = await createHandoffConversation({
        prompt: 'Handoff body',
        title: 'Blocked Test',
        sourceConversationId: 'parent-conv-1234',
        artifactDir: artDir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: server.address,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
          ANTIGRAVITY_PROJECT_ID: 'proj-42',
        },
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'ACTIVE_SUBAGENTS');
      assert.equal(blocked.activeChildren.length, 1);
      assert.equal(createCalls, 0);

      const forced = await createHandoffConversation({
        prompt: 'Handoff body',
        title: 'Forced Test',
        sourceConversationId: 'parent-conv-1234',
        artifactDir: artDir,
        force: true,
        env: {
          ANTIGRAVITY_LS_ADDRESS: server.address,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
          ANTIGRAVITY_PROJECT_ID: 'proj-42',
        },
      });
      assert.equal(forced.ok, true);
      assert.equal(forced.conversationId, 'new-conv-forced');
      assert.equal(createCalls, 1);
    } finally {
      await server.close();
    }
  });

  it('creates a new conversation over Connect HTTP+JSON with headers, projectId, model, and updates anchor metadata', async () => {
    const received = [];
    const server = await startMockConversationServer((req) => {
      received.push(req);
      if (req.url.endsWith('/ListConversations')) {
        return {
          status: 200,
          body: {
            conversations: [
              { id: 'child-done', state: { runState: 'RUN_STATE_IDLE' } },
            ],
          },
        };
      }
      if (req.url.endsWith('/CreateConversation')) {
        return {
          status: 200,
          body: {
            conversation: {
              id: '99999999-aaaa-bbbb-cccc-dddddddddddd',
              metadata: { projectId: req.body.projectId, tags: req.body.tags },
            },
          },
        };
      }
      return { status: 404, body: {} };
    });

    try {
      const artDir = path.join(tmpRoot, 'brain-success');
      const res = await createHandoffConversation({
        prompt: 'Step 1: Verify Wave 2 tests.',
        title: 'Phase 2 Continuation',
        sourceConversationId: '11111111-2222-3333-4444-555555555555',
        artifactDir: artDir,
        snapshot: {
          context: { modelInfo: { id: 'gemini-4-neon-high', family: 'gemini-4-neon', displayName: 'Gemini Neon (High)' } },
        },
        env: {
          ANTIGRAVITY_LS_ADDRESS: server.address,
          ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-xyz',
          ANTIGRAVITY_PROJECT_ID: 'proj-agy-ctx',
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.created, true);
      assert.equal(res.conversationId, '99999999-aaaa-bbbb-cccc-dddddddddddd');
      assert.equal(res.conversationLink, 'conversation://99999999-aaaa-bbbb-cccc-dddddddddddd');
      assert.equal(res.model, 'pro');
      assert.equal(res.projectId, 'proj-agy-ctx');

      const createReq = received.find((r) => r.url.endsWith('/CreateConversation'));
      assert.ok(createReq);
      assert.equal(createReq.headers['connect-protocol-version'], '1');
      assert.equal(createReq.headers['x-antigravity-csrf-token'], 'secret-csrf-xyz');
      assert.equal(createReq.body.projectId, 'proj-agy-ctx');
      assert.equal(createReq.body.model, 'pro');
      assert.equal(createReq.body.title, 'Phase 2 Continuation');
      assert.ok(createReq.body.prompt[0].text.includes('Step 1: Verify Wave 2 tests.'));
      assert.ok(createReq.body.prompt[0].text.includes(res.scratchPath));

      const anchorText = fs.readFileSync(res.scratchPath, 'utf8');
      assert.ok(anchorText.includes('99999999-aaaa-bbbb-cccc-dddddddddddd'));
      assert.ok(anchorText.includes('conversation://99999999-aaaa-bbbb-cccc-dddddddddddd'));
    } finally {
      await server.close();
    }
  });

  it('preserves anchor file and returns SANDBOX_BLOCKED fallback on HTTP 403', async () => {
    const server = await startMockConversationServer(({ url }) => {
      if (url.endsWith('/ListConversations')) {
        return { status: 200, body: { conversations: [] } };
      }
      return { status: 403, body: { message: 'Port 41234 not allowed for HTTP' } };
    });

    try {
      const artDir = path.join(tmpRoot, 'brain-sandbox');
      const res = await createHandoffConversation({
        prompt: 'Important handoff context that must never be lost.',
        title: 'Sandbox Fallback',
        sourceConversationId: '22222222-3333-4444-5555-666666666666',
        artifactDir: artDir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: server.address,
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-123',
        },
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'SANDBOX_BLOCKED');
      assert.equal(res.manualPromptReady, true);
      assert.ok(res.scratchPath && fs.existsSync(res.scratchPath));
      assert.ok(fs.readFileSync(res.scratchPath, 'utf8').includes('Important handoff context'));
    } finally {
      await server.close();
    }
  });
});

describe('Phase 2: `agy-ctx handoff` CLI & hooks', () => {
  it('supports CLI --dry-run, anchor-only, --prompt-file, --stdin, and --workspace-file', async () => {
    const artDir = path.join(tmpRoot, 'cli-art');
    const wsDir = path.join(tmpRoot, 'cli-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const promptFile = path.join(tmpRoot, 'draft.md');
    fs.writeFileSync(promptFile, 'Line 1\nLine 2 with `backticks` and "quotes"\n', 'utf8');

    // 1. Dry-run via --prompt-file
    const rec1 = createIoRecorder();
    const code1 = await runCli(
      [
        'handoff',
        'create',
        '--title',
        'Dry Run Handoff',
        '--prompt-file',
        promptFile,
        '--artifact-dir',
        artDir,
        '--workspace',
        wsDir,
        '--dry-run',
        '--json',
      ],
      {
        ...rec1.io,
        cwd: wsDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'cccc1111-2222', ANTIGRAVITY_PROJECT_ID: 'proj-cli' },
      },
    );
    assert.equal(code1, 0);
    const parsed1 = JSON.parse(rec1.getOut());
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.dryRun, true);
    assert.equal(parsed1.projectId, 'proj-cli');
    assert.equal(fs.existsSync(parsed1.scratchPath), false);

    // 2. Anchor-only via --stdin + --workspace-file
    const rec2 = createIoRecorder('Prompt piped via stdin for anchor test.');
    const code2 = await runCli(
      [
        'handoff',
        'anchor',
        '--title',
        'Stdin Anchor',
        '--stdin',
        '--artifact-dir',
        artDir,
        '--workspace',
        wsDir,
        '--workspace-file',
        '--json',
      ],
      {
        ...rec2.io,
        cwd: wsDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'dddd1111-2222' },
      },
    );
    assert.equal(code2, 0);
    const parsed2 = JSON.parse(rec2.getOut());
    assert.equal(parsed2.ok, true);
    assert.equal(parsed2.anchorOnly, true);
    assert.ok(fs.existsSync(parsed2.scratchPath));
    assert.ok(fs.existsSync(parsed2.workspacePath));
    assert.ok(fs.readFileSync(parsed2.workspacePath, 'utf8').includes('Prompt piped via stdin'));

    // 3. Empty prompt exits 2
    const rec3 = createIoRecorder();
    const code3 = await runCli(['handoff', 'create'], { ...rec3.io, cwd: wsDir, env: {} });
    assert.equal(code3, 2);
  });

  it('parses `!ctx handoff` / `!ctx handoff go` / `!ctx 立即交接` and preserves `!ctx h` as help', () => {
    assert.deepEqual(parseCtxCommand('!ctx h'), {
      mode: 'help',
      mobile: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('!ctx handoff'), {
      mode: 'handoff',
      mobile: false,
      immediate: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('!ctx handoff go'), {
      mode: 'handoff',
      mobile: false,
      immediate: true,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('！ctx 立即交接'), {
      mode: 'handoff',
      mobile: false,
      immediate: true,
      sessionQuery: null,
    });
    assert.ok(renderHelpMarkdown().includes('!ctx handoff'));
  });

  it('injects handoff directive (draft vs immediate) and respects opt-in memoryArchival config', async () => {
    const cfgPath = path.join(tmpRoot, 'gov-mem.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        handoff: {
          writeWorkspaceHandoffFile: true,
          memoryArchival: { enabled: true, toolHint: 'memory:record_memory', maxSuggestions: 2 },
        },
      }),
      'utf8',
    );

    const cfgDefault = loadGovernorConfig({ HOME: path.join(tmpRoot, 'empty-home') });
    assert.equal(cfgDefault.handoff.memoryArchival.enabled, false);
    const loadedHandoffOnly = loadHandoffConfig({ AGY_CTX_GOVERNOR_CONFIG: cfgPath });
    assert.equal(loadedHandoffOnly.memoryArchival.enabled, true);

    const cfgOptIn = loadGovernorConfig({ AGY_CTX_GOVERNOR_CONFIG: cfgPath });
    const assessment = assessContextHealth({
      found: true,
      conversationId: 'eeee1111-2222-3333-4444-555555555555',
      context: {
        usedTokens: 380000,
        effectiveBudgetTokens: 512000,
        physicalWindowTokens: 1048576,
        usedPct: 74.2,
        modelInfo: { displayName: 'Gemini Neon (High)' },
        dimensionMap: { terminal: 90000 },
        duplicateReads: { duplicateReadCount: 1, wastedTokens: 4000, files: [] },
        topHogs: [],
      },
      compaction: { turnsUntilAutoCompact: 12 },
      cache: { summary: { overallHitPct: 88.0, breakCount: 0, avoidableBreakCount: 0 }, warmth: { status: 'warm' } },
      tokens: { turns: 22 },
      subagents: { parent: { compactionCount: 2 }, childrenAggregate: { count: 0 }, combinedTotal: { subagentSharePct: 0 } },
    });

    const coachOff = buildCoachDirective(assessment, { manual: true, config: cfgDefault });
    assert.equal(coachOff.includes('memory:record_memory'), false);

    const coachOn = buildCoachDirective(assessment, { manual: true, config: cfgOptIn });
    assert.ok(coachOn.includes('memory:record_memory'));
    assert.ok(coachOn.includes('未经用户点头绝不擅自写入'));

    const draftDir = buildHandoffDirective(assessment, { immediate: false, config: cfgDefault });
    assert.ok(draftDir.includes('Clean Handoff 草案确认指令'));
    assert.equal(draftDir.includes('memory:record_memory'), false);

    const goDir = buildHandoffDirective(assessment, {
      immediate: true,
      config: cfgOptIn,
      payload: { artifactDirectoryPath: path.join(tmpRoot, 'art-go') },
    });
    assert.ok(goDir.includes('立即执行 Clean Handoff 指令'));
    assert.ok(goDir.includes('--workspace-file'));
    assert.ok(goDir.includes('memory:record_memory'));

    // PreInvocation hook integration for `!ctx handoff go`
    const hookResp = await handleShortcutPayload(
      {
        invocationNum: 0,
        lastUserInput: '!ctx handoff go',
        conversationId: 'eeee1111-2222-3333-4444-555555555555',
        artifactDirectoryPath: path.join(tmpRoot, 'art-hook'),
      },
      { env: { AGY_CTX_GOVERNOR_CONFIG: cfgPath }, discoveryOpts: { homeDir: path.join(tmpRoot, 'empty-home') } },
    );
    assert.equal(hookResp.terminationBehavior, undefined);
    assert.ok(hookResp.injectSteps[0].systemMessage.systemMessage.includes('立即执行 Clean Handoff 指令'));

    // Stop hook skips turns initiated by `!ctx handoff`
    const stopResp = await handleStopPayload({
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '!ctx handoff go',
      conversationId: 'eeee1111-2222-3333-4444-555555555555',
    });
    assert.deepEqual(stopResp, { decision: 'allow' });
  });
});
