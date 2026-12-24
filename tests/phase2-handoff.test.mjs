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
  archiveSourceConversation,
  createHandoffConversation,
  loadHandoffConfig,
  normalizeHandoffConfig,
  parseLoopbackLsAddress,
  resolveHandoffModel,
  sanitizeWorkspaceFilename,
  seedSuccessorAutoState,
  writeHandoffAnchor,
} from '../src/core/index.mjs';
import {
  assessContextHealth,
  buildAutoHandoffDirective,
  buildCoachDirective,
  buildHandoffDirective,
  loadGovernorConfig,
  readGovernorState,
  renderHelpMarkdown,
  resolveEffectiveAutoHandoff,
  shouldAutoExecuteHandoff,
  updateWorkspaceAutoOverride,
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

  it('parses minimal zero-bloat `!ctx` grammar (`new`, `go`, `auto`, `-h`, `m`) and rejects removed aliases', () => {
    assert.deepEqual(parseCtxCommand('!ctx -h'), {
      mode: 'help',
      topic: null,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx m -h'), {
      mode: 'help',
      topic: null,
      mobile: true,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto -h'), {
      mode: 'help',
      topic: 'auto',
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx m auto --help'), {
      mode: 'help',
      topic: 'auto',
      mobile: true,
    });
    assert.deepEqual(parseCtxCommand('!ctx new'), {
      mode: 'new',
      mobile: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('！ctx go'), {
      mode: 'go',
      mobile: false,
      sessionQuery: null,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto'), {
      mode: 'auto',
      action: 'status',
      scope: 'session',
      chain: false,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto on chain'), {
      mode: 'auto',
      action: 'on',
      scope: 'session',
      chain: true,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto run'), {
      mode: 'auto',
      action: 'run',
      scope: 'session',
      chain: false,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto off'), {
      mode: 'auto',
      action: 'off',
      scope: 'session',
      chain: false,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto reset'), {
      mode: 'auto',
      action: 'reset',
      scope: 'session',
      chain: false,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx auto project on chain'), {
      mode: 'auto',
      action: 'on',
      scope: 'workspace',
      chain: true,
      mobile: false,
    });
    assert.deepEqual(parseCtxCommand('!ctx m auto project reset'), {
      mode: 'auto',
      action: 'reset',
      scope: 'workspace',
      chain: false,
      mobile: true,
    });

    // Removed legacy aliases & invalid combinations must return null
    assert.equal(parseCtxCommand('!ctx handoff'), null);
    assert.equal(parseCtxCommand('!ctx handoff go'), null);
    assert.equal(parseCtxCommand('!ctx 立即交接'), null);
    assert.equal(parseCtxCommand('!ctx 体检'), null);
    assert.equal(parseCtxCommand('!ctx auto stage'), null);
    assert.equal(parseCtxCommand('!ctx auto off chain'), null);

    assert.ok(renderHelpMarkdown().includes('!ctx new'));
    assert.ok(renderHelpMarkdown().includes('!ctx go'));
    assert.ok(renderHelpMarkdown().includes('!ctx auto'));
    assert.ok(renderHelpMarkdown('auto').includes('!ctx auto project'));
  });

  it('injects handoff directive (`!ctx new` vs `!ctx go`) and respects opt-in memoryArchival & archive-source config', async () => {
    const cfgPath = path.join(tmpRoot, 'gov-mem.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        handoff: {
          writeWorkspaceHandoffFile: true,
          postHandoffOldSession: 'archive',
          memoryArchival: { enabled: true, toolHint: 'memory:record_memory', maxSuggestions: 2 },
        },
      }),
      'utf8',
    );

    const cfgDefault = loadGovernorConfig({ HOME: path.join(tmpRoot, 'empty-home') });
    assert.equal(cfgDefault.handoff.memoryArchival.enabled, false);
    assert.equal(cfgDefault.handoff.autoMode, 'off');
    assert.equal(cfgDefault.handoff.postHandoffOldSession, 'keep');
    const loadedHandoffOnly = loadHandoffConfig({ AGY_CTX_GOVERNOR_CONFIG: cfgPath });
    assert.equal(loadedHandoffOnly.memoryArchival.enabled, true);
    assert.equal(loadedHandoffOnly.postHandoffOldSession, 'archive');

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
    assert.ok(coachOff.includes('!ctx go'));

    const coachOn = buildCoachDirective(assessment, { manual: true, config: cfgOptIn });
    assert.ok(coachOn.includes('memory:record_memory'));
    assert.ok(coachOn.includes('未经用户点头绝不擅自写入'));

    const draftDir = buildHandoffDirective(assessment, { immediate: false, config: cfgDefault });
    assert.ok(draftDir.includes('Clean Handoff 草案确认（!ctx new）'));
    assert.equal(draftDir.includes('memory:record_memory'), false);

    const goDir = buildHandoffDirective(assessment, {
      immediate: true,
      config: cfgOptIn,
      payload: { artifactDirectoryPath: path.join(tmpRoot, 'art-go') },
    });
    assert.ok(goDir.includes('立即执行 Clean Handoff（!ctx go）'));
    assert.ok(goDir.includes('--workspace-file'));
    assert.ok(goDir.includes('--archive-source'));
    assert.ok(goDir.includes('memory:record_memory'));

    // PreInvocation hook integration for `!ctx go`
    const hookResp = await handleShortcutPayload(
      {
        invocationNum: 0,
        lastUserInput: '!ctx go',
        conversationId: 'eeee1111-2222-3333-4444-555555555555',
        artifactDirectoryPath: path.join(tmpRoot, 'art-hook'),
      },
      { env: { AGY_CTX_GOVERNOR_CONFIG: cfgPath }, discoveryOpts: { homeDir: path.join(tmpRoot, 'empty-home') } },
    );
    assert.equal(hookResp.terminationBehavior, undefined);
    assert.ok(hookResp.injectSteps[0].systemMessage.systemMessage.includes('立即执行 Clean Handoff（!ctx go）'));

    // Mobile `!ctx m -h` returns plain-text errorMessage instead of user_markdown
    const mobileHelp = await handleShortcutPayload(
      { invocationNum: 0, lastUserInput: '!ctx m -h', conversationId: 'eeee1111-2222' },
      { env: { HOME: path.join(tmpRoot, 'empty-home') } },
    );
    assert.equal(mobileHelp.terminationBehavior, 'terminate');
    assert.ok(mobileHelp.injectSteps[0].errorMessage.userMessage.includes('!ctx auto'));

    // Stop hook skips turns initiated by `!ctx new` or `!ctx go`
    for (const input of ['!ctx new', '!ctx go', '!ctx coach']) {
      const stopResp = await handleStopPayload({
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        lastUserInput: input,
        conversationId: 'eeee1111-2222-3333-4444-555555555555',
      });
      assert.deepEqual(stopResp, { decision: 'allow' });
    }
  });
});

describe('v1.3.0: 3-tier Auto-Handoff, Chain Hops & Non-Destructive Source Archiving', () => {
  it('resolves session > workspace (longest prefix) > global priority including explicit session off & reset', () => {
    const cfg = {
      handoff: { autoMode: 'run', autoChain: true, maxChainHops: 3, postHandoffOldSession: 'archive' },
      workspaceOverrides: {
        '/workspace/projects': { mode: 'off', chain: false },
        '/workspace/projects/agy-ctx': { mode: 'on', chain: true },
      },
    };

    // Tier 3: Global default when no workspace match & no session override
    const globalRes = resolveEffectiveAutoHandoff({
      config: cfg,
      state: {},
      workspacePaths: ['/other/dir'],
    });
    assert.equal(globalRes.scope, 'global');
    assert.equal(globalRes.mode, 'run');
    assert.equal(globalRes.chain, true);
    assert.equal(globalRes.hopsRemaining, 3);

    // Tier 2: Longest prefix workspace override beats shorter prefix & global
    const wsRes = resolveEffectiveAutoHandoff({
      config: cfg,
      state: {},
      workspacePaths: ['/workspace/projects/agy-ctx/sub'],
    });
    assert.equal(wsRes.scope, 'workspace');
    assert.equal(wsRes.mode, 'on');
    assert.equal(wsRes.matchedWorkspace, '/workspace/projects/agy-ctx');

    // Tier 1: Explicit session 'off' beats workspace 'on' and global 'run'
    const sessionOff = resolveEffectiveAutoHandoff({
      config: cfg,
      state: { autoHandoff: { mode: 'off', chain: false } },
      workspacePaths: ['/workspace/projects/agy-ctx'],
    });
    assert.equal(sessionOff.scope, 'session');
    assert.equal(sessionOff.mode, 'off');

    // Windows path normalization & case-insensitivity
    const winRes = resolveEffectiveAutoHandoff({
      config: {
        handoff: { autoMode: 'off' },
        workspaceOverrides: { 'C:\\Users\\Dev\\Repo': { mode: 'on', chain: false } },
      },
      state: {},
      workspacePaths: ['file:///c:/users/dev/repo/pkg'],
      platform: 'win32',
    });
    assert.equal(winRes.scope, 'workspace');
    assert.equal(winRes.mode, 'on');
  });

  it('supports 0-token `!ctx auto` session & workspace switches without touching git repos', async () => {
    const fakeHome = path.join(tmpRoot, 'auto-home');
    const artDir = path.join(tmpRoot, 'auto-art', '1111aaaa-2222');
    const wsDir = path.join(tmpRoot, 'auto-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const env = { HOME: fakeHome };
    const basePayload = {
      invocationNum: 0,
      conversationId: '1111aaaa-2222',
      artifactDirectoryPath: artDir,
      workspacePaths: [wsDir],
      cwd: wsDir,
    };

    // 1. Enable workspace override via `!ctx auto project on chain`
    const wsOn = await handleShortcutPayload(
      { ...basePayload, lastUserInput: '!ctx auto project on chain' },
      { env },
    );
    assert.equal(wsOn.terminationBehavior, 'terminate');
    assert.ok(wsOn.injectSteps[0].systemMessage.metadata.user_markdown.includes('本机工作区级'));
    // Zero files written inside workspace git dir
    assert.deepEqual(fs.readdirSync(wsDir), []);

    // 2. Session explicit off overrides workspace on
    const sessOff = await handleShortcutPayload(
      { ...basePayload, lastUserInput: '!ctx auto off' },
      { env },
    );
    assert.equal(sessOff.terminationBehavior, 'terminate');
    assert.ok(sessOff.injectSteps[0].systemMessage.metadata.user_markdown.includes('已关闭'));
    assert.equal(readGovernorState(artDir, '1111aaaa-2222').autoHandoff.mode, 'off');

    // 3. Session reset falls back to workspace override
    const sessReset = await handleShortcutPayload(
      { ...basePayload, lastUserInput: '!ctx auto reset' },
      { env },
    );
    assert.ok(sessReset.injectSteps[0].systemMessage.metadata.user_markdown.includes('本机工作区级'));
    assert.equal(readGovernorState(artDir, '1111aaaa-2222').autoHandoff, undefined);

    // 4. Workspace reset falls back to global off
    const wsReset = await handleShortcutPayload(
      { ...basePayload, lastUserInput: '!ctx auto project reset' },
      { env },
    );
    assert.ok(wsReset.injectSteps[0].systemMessage.metadata.user_markdown.includes('全局默认级'));
    assert.ok(wsReset.injectSteps[0].systemMessage.metadata.user_markdown.includes('已关闭'));

    // Direct helper coverage
    const badWs = updateWorkspaceAutoOverride('', { mode: 'on' }, env);
    assert.equal(badWs.ok, false);
  });

  it('triggers Stop-hook Auto-Handoff ONLY on critical, enforces anti-duplicate lock, and supports chain hops', async () => {
    const fakeHome = path.join(tmpRoot, 'stop-auto-home');
    const brainRoot = path.join(tmpRoot, 'stop-auto-brain');
    const convId = '77778888-9999-4aaa-8bbb-cccccccccccc';
    const artDir = path.join(brainRoot, convId);
    const transcriptDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');

    const writeTranscriptTokens = (inputTokens, turns = 12) => {
      const lines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(Date.UTC(2026, 11, 23, 12, 0, 0)).toISOString(),
          content: 'Long task prompt',
        }),
      ];
      for (let i = 0; i < turns; i++) {
        const tok = i === turns - 1 ? inputTokens : Math.floor(inputTokens / 2);
        const cacheRead = Math.round(tok * 0.8);
        const freshIn = Math.max(100, tok - cacheRead);
        lines.push(
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: i * 2 + 1,
            created_at: new Date(Date.UTC(2026, 11, 23, 12, i + 1, 0)).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: freshIn,
            cache_read_tokens: cacheRead,
            output_tokens: 400,
            content: 'Synthetic response',
          }),
        );
      }
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    };

    const cfgPath = path.join(tmpRoot, 'stop-auto-cfg.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ handoff: { postHandoffOldSession: 'archive', maxChainHops: 3 } }),
      'utf8',
    );
    const env = { AGY_CTX_GOVERNOR_CONFIG: cfgPath };

    // Enable `!ctx auto on chain` on this conversation
    await handleShortcutPayload(
      {
        invocationNum: 0,
        lastUserInput: '!ctx auto on chain',
        conversationId: convId,
        artifactDirectoryPath: artDir,
      },
      { env },
    );

    // 1. At 70% (warn, NOT critical): Stop hook must NOT auto-handoff — only advisory coach
    writeTranscriptTokens(358_000, 10); // ~69.9% of 512k
    const warnStop = await handleStopPayload(
      {
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        conversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { env, discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal(warnStop.decision, 'continue');
    assert.ok(warnStop.reason.includes('上下文护航专家'));
    assert.equal(warnStop.reason.includes('全自动交接已触发'), false);
    assert.equal(readGovernorState(artDir, convId).autoHandoffDone, false);

    // 2. At 84% (critical): Stop hook auto-triggers silent-stage handoff with archive & chain flags
    writeTranscriptTokens(430_000, 14); // ~84% of 512k
    const critStop = await handleStopPayload(
      {
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        conversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { env, discoveryOpts: { homeDir: fakeHome } },
    );
    assert.equal(critStop.decision, 'continue');
    assert.ok(critStop.reason.includes('全自动交接已触发'));
    assert.ok(critStop.reason.includes('--archive-source'));
    assert.ok(critStop.reason.includes('--inherit-auto on'));
    assert.ok(critStop.reason.includes('--chain-hops-left 2'));
    assert.ok(critStop.reason.includes('严禁在用户回复前擅自修改文件'));
    assert.equal(readGovernorState(artDir, convId).autoHandoffDone, true);

    // 3. Follow-up turn at 85%: blocked by single-session anti-duplicate lock
    writeTranscriptTokens(436_000, 15);
    const dupStop = await handleStopPayload(
      {
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        conversationId: convId,
        transcriptPath,
        artifactDirectoryPath: artDir,
      },
      { env, discoveryOpts: { homeDir: fakeHome } },
    );
    assert.deepEqual(dupStop, { decision: 'allow' });

    // Unit check for shouldAutoExecuteHandoff & buildAutoHandoffDirective('run')
    const fakeAssess = {
      measurable: true,
      severity: 'critical',
      lean: 'prefer_new_chat',
      reasons: [{ text: 'high fill' }],
      metrics: {
        conversationId: convId,
        shortId: convId.slice(0, 8),
        model: 'Gemini Neon',
        usedTokens: 430000,
        budgetTokens: 512000,
        usedPct: 84,
        compactionCount: 1,
      },
    };
    assert.equal(
      shouldAutoExecuteHandoff(fakeAssess, { autoHandoffDone: true }, { mode: 'on' }),
      false,
    );
    const runDir = buildAutoHandoffDirective(fakeAssess, {
      effectiveAuto: { mode: 'run', chain: true, hopsRemaining: 1, scope: 'session' },
      payload: { artifactDirectoryPath: artDir },
    });
    assert.ok(runDir.includes('auto run'));
    assert.ok(runDir.includes('--chain-hops-left 0'));
  });

  it('archives source conversation via UpdateConversation ONLY after CreateConversation succeeds & seeds successor chain state', async () => {
    const calls = [];
    const server = await startMockConversationServer(({ url, body }) => {
      calls.push({ url, body });
      if (url.endsWith('/ListConversations')) {
        return { status: 200, body: { conversations: [] } };
      }
      if (url.endsWith('/CreateConversation')) {
        return {
          status: 200,
          body: {
            conversation: {
              id: 'new-succ-1234-5678',
              annotations: { title: body.title, tags: body.tags },
            },
          },
        };
      }
      if (url.endsWith('/UpdateConversation')) {
        return {
          status: 200,
          body: {
            id: body.conversationId,
            annotations: body.annotations,
          },
        };
      }
      return { status: 404, body: {} };
    });

    try {
      const brainRoot = path.join(tmpRoot, 'chain-brain');
      const srcId = 'old-src-1111-2222';
      const srcArtDir = path.join(brainRoot, srcId);
      fs.mkdirSync(srcArtDir, { recursive: true });

      const res = await createHandoffConversation({
        title: 'Chained Handoff',
        prompt: 'Carry on Phase 3 safely.',
        sourceConversationId: srcId,
        artifactDir: srcArtDir,
        archiveSource: true,
        inheritAutoMode: 'on',
        inheritChainHops: 2,
        env: {
          ANTIGRAVITY_LS_ADDRESS: server.address,
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-chain',
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.created, true);
      assert.equal(res.sourceArchived, true);
      assert.equal(res.successorAutoSeeded.seeded, true);
      assert.equal(res.successorAutoSeeded.mode, 'on');
      assert.equal(res.successorAutoSeeded.hopsRemaining, 2);

      // Verify CreateConversation tagged auto-on and UpdateConversation archived source
      const createCall = calls.find((c) => c.url.endsWith('/CreateConversation'));
      assert.ok(createCall.body.tags.includes('auto-on'));
      const updateCall = calls.find((c) => c.url.endsWith('/UpdateConversation'));
      assert.equal(updateCall.body.conversationId, srcId);
      assert.equal(updateCall.body.annotations.archived, true);
      assert.deepEqual(updateCall.body.annotations.tags, ['handed-off']);

      // Verify pre-seeded successor state file on disk
      const seededState = JSON.parse(
        fs.readFileSync(path.join(brainRoot, 'new-succ-1234-5678', 'scratch', '.ctx-governor-state.json'), 'utf8'),
      );
      assert.equal(seededState.autoHandoff.mode, 'on');
      assert.equal(seededState.autoHandoff.chain, true);
      assert.equal(seededState.autoHandoff.hopsRemaining, 2);
      assert.equal(seededState.autoHandoff.inheritedFrom, srcId);

      // Circuit breaker: hopsRemaining === 0 disables autoHandoff and marks chainExhausted
      const exhausted = seedSuccessorAutoState({
        newConversationId: 'final-hop-9999',
        sourceConversationId: 'new-succ-1234-5678',
        artifactDir: path.join(brainRoot, 'new-succ-1234-5678'),
        mode: 'run',
        hopsRemaining: 0,
      });
      assert.equal(exhausted.seeded, true);
      assert.equal(exhausted.mode, 'off');
      assert.equal(exhausted.chainExhausted, true);

      // Direct archive helper missing conversationId check
      const missingArch = await archiveSourceConversation({ conversationId: '' });
      assert.equal(missingArch.attempted, false);
    } finally {
      await server.close();
    }
  });
});
