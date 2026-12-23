/**
 * @fileoverview Integration & security test suite for Wave 3A:
 * `sidecars/monitor/sidecar.json` and `sidecars/monitor/server.mjs`.
 *
 * Uses ONLY Node.js built-ins (`node:test`, `node:assert/strict`, `node:http`, `node:fs`,
 * `node:path`, `node:os`) and synthetic generated fixtures (`tests/fixtures/factory.mjs`).
 * Zero real host data access, zero outbound network requests, zero hanging handles.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createMonitorHandler,
  isLoopbackHost,
  resolveSidecarMode,
  startMonitorServer,
  startServer,
} from '../sidecars/monitor/server.mjs';
import {
  createSyntheticAppDataDir,
  createTempDir,
  removeTempDir,
} from './fixtures/factory.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..');
const SIDECAR_DIR = path.join(PROJECT_ROOT, 'sidecars', 'monitor');
const SIDECAR_JSON_PATH = path.join(SIDECAR_DIR, 'sidecar.json');
const SERVER_MJS_PATH = path.join(SIDECAR_DIR, 'server.mjs');

/**
 * Raw `node:http` request helper that preserves literal request paths (unlike `fetch`,
 * which normalizes `/../` client-side) and never leaves keep-alive sockets lingering.
 *
 * @param {{ host?: string, port: number, path: string, method?: string, headers?: Record<string, string> }} opts
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function rawHttpRequest({ host = '127.0.0.1', port, path: reqPath, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method,
        headers: {
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function assertSecurityHeaders(headers, { expectNoStore = false } = {}) {
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  const csp = String(headers['content-security-policy'] ?? '');
  assert.ok(csp.includes("default-src 'self'"), `expected CSP default-src 'self', got: ${csp}`);
  assert.ok(csp.includes("script-src 'self'"), `expected CSP script-src 'self', got: ${csp}`);
  assert.ok(csp.includes("frame-ancestors 'self'"), `expected CSP frame-ancestors, got: ${csp}`);
  if (expectNoStore) {
    assert.ok(
      String(headers['cache-control'] ?? '').includes('no-store'),
      `expected Cache-Control to include no-store, got: ${headers['cache-control']}`,
    );
  }
}

function createSyntheticWorkspace(dir) {
  fs.mkdirSync(path.join(dir, 'skills', 'synthetic-audit'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'AGENTS.md'),
    '# Synthetic Workspace Rules\nAlways write clean zero-dependency Node.js ESM.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'rules', 'style.md'),
    '---\nname: synthetic-style\ntrigger: always_on\n---\nKeep functions small and pure.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'skills', 'synthetic-audit', 'SKILL.md'),
    '---\nname: synthetic-audit\ndescription: Synthetic skill for Turn-0 startup tax test\n---\n# Detailed Skill Instructions\n' +
      'Detailed content line.\n'.repeat(40),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          synthetic_docs: {
            command: 'node',
            args: ['mock-mcp.mjs'],
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function createMockQuotaRunner(baseTimeMs) {
  return async () => ({
    exitCode: 0,
    stderr: '',
    error: null,
    stdout: JSON.stringify({
      conversation_id: 'quota-synthetic',
      status: 'SUCCESS',
      response: 'ok',
      command: {
        name: 'usage',
        data: {
          description: 'Synthetic quota',
          groups: [
            {
              name: 'Gemini',
              description: 'Gemini Pool',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Gemini 5h',
                  window: '5h',
                  remaining_fraction: 0.82,
                  reset_time: new Date(baseTimeMs + 3 * 3_600_000).toISOString(),
                },
              ],
            },
          ],
        },
      },
    }),
  });
}

describe('sidecar.json manifest & pure helpers', () => {
  it('validates sidecars/monitor/sidecar.json schema and entrypoint', () => {
    assert.ok(fs.existsSync(SIDECAR_JSON_PATH), 'sidecar.json must exist');
    assert.ok(fs.existsSync(SERVER_MJS_PATH), 'server.mjs must exist');

    const manifest = JSON.parse(fs.readFileSync(SIDECAR_JSON_PATH, 'utf8'));
    assert.equal(manifest.command, 'node');
    assert.deepEqual(manifest.args, ['server.mjs']);
    assert.deepEqual(manifest.env, { NODE_USE_ENV_PROXY: '0' });
    assert.equal(manifest.restart_policy, 'always');
    assert.equal(manifest.display_name, 'AGY Context Monitor');
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.length >= 10);
    assert.equal(manifest.has_web_ui, true);
    assert.deepEqual(manifest.agent_permissions, { allows_user_interactions: false });
    assert.equal(manifest.ui_config?.display_name, 'AGY Context Monitor');
    assert.ok(Array.isArray(manifest.ui_config?.views) && manifest.ui_config.views.length === 1);
    assert.deepEqual(manifest.ui_config.views[0], {
      path: '/',
      entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
      title: 'Context',
    });
  });

  it('validates isLoopbackHost, resolveSidecarMode, and startServer alias', () => {
    assert.equal(startServer, startMonitorServer);

    for (const okHost of ['127.0.0.1', 'localhost', '::1', '[::1]', ' LOCALHOST ']) {
      assert.equal(isLoopbackHost(okHost), true, `expected ${okHost} to be loopback`);
    }
    for (const badHost of ['0.0.0.0', '::', '192.168.1.5', '10.0.0.1', 'example.com', '', null]) {
      assert.equal(isLoopbackHost(/** @type {any} */ (badHost)), false, `expected ${badHost} rejected`);
    }

    const standalone = resolveSidecarMode({});
    assert.equal(standalone.mode, 'standalone');
    assert.equal(standalone.isHostSidecar, false);
    assert.equal(standalone.webPort, null);
    assert.equal(standalone.hasUiToken, false);

    const sidecar = resolveSidecarMode({
      ANTIGRAVITY_SIDECAR_WEB_PORT: '41234',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'tok-synthetic-abc',
      ANTIGRAVITY_APP_DATA_DIR: '/tmp/synthetic-agy',
      ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000101',
    });
    assert.equal(sidecar.mode, 'sidecar');
    assert.equal(sidecar.isHostSidecar, true);
    assert.equal(sidecar.webPort, 41234);
    assert.equal(sidecar.uiToken, 'tok-synthetic-abc');
    assert.equal(sidecar.hasUiToken, true);
    assert.equal(sidecar.conversationId, '00000000-0000-4000-8000-000000000101');
  });

  it('rejects non-loopback hosts explicitly in startMonitorServer', async () => {
    for (const badHost of ['0.0.0.0', '192.168.1.5', '::', 'example.com']) {
      await assert.rejects(
        () => startMonitorServer({ host: badHost, port: 0 }),
        /non-loopback|loopback/i,
        `expected startMonitorServer to reject ${badHost}`,
      );
    }
  });
});

describe('sidecar HTTP REST, static security & SSE integration', () => {
  const baseTimeMs = Date.UTC(2026, 0, 15, 10, 0, 0);
  const nowMs = baseTimeMs + 300_000;

  let tempRoot;
  let syntheticHome;
  let syntheticWorkspace;
  let syntheticPublicDir;
  let outsideSecretFile;
  let appData;
  let serverHandle;

  before(async () => {
    tempRoot = createTempDir('agy-ctx-sidecar-test-');
    syntheticHome = path.join(tempRoot, 'home');
    syntheticWorkspace = path.join(syntheticHome, 'projects', 'demo-ws');
    syntheticPublicDir = path.join(tempRoot, 'public');
    outsideSecretFile = path.join(tempRoot, 'outside-secret.txt');

    fs.mkdirSync(syntheticWorkspace, { recursive: true });
    fs.mkdirSync(syntheticPublicDir, { recursive: true });

    createSyntheticWorkspace(syntheticWorkspace);

    // Populate synthetic public dir so static serving tests remain completely orthogonal
    // to Wave 3B parallel creation of sidecars/monitor/public/*
    fs.writeFileSync(
      path.join(syntheticPublicDir, 'index.html'),
      '<!doctype html><html><body><h1>AGY Context Monitor Test</h1></body></html>\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(syntheticPublicDir, 'styles.css'),
      'body { color: #e2e8f0; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(syntheticPublicDir, 'app.js'),
      'export const ready = true;\n',
      'utf8',
    );
    fs.writeFileSync(outsideSecretFile, 'TOP-SECRET-DO-NOT-SERVE\n', 'utf8');
    try {
      fs.symlinkSync(outsideSecretFile, path.join(syntheticPublicDir, 'escape-link.txt'));
    } catch (err) {
      // Non-elevated Windows environments without Developer Mode reject file symlinks with EPERM.
      if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) {
        throw err;
      }
    }

    appData = createSyntheticAppDataDir(path.join(syntheticHome, '.gemini'), {
      baseTimeMs,
      includeDesktop: true,
    });

    serverHandle = await startMonitorServer({
      host: '127.0.0.1',
      port: 0,
      homeDir: syntheticHome,
      publicDir: syntheticPublicDir,
      preferSidecarSdk: false,
      nowMs,
      quotaOptions: { runner: createMockQuotaRunner(nowMs) },
    });
  });

  after(async () => {
    if (serverHandle) {
      await serverHandle.close();
    }
    removeTempDir(tempRoot);
  });

  it('serves GET /health with security headers and Cache-Control: no-store', async () => {
    const res = await rawHttpRequest({ port: serverHandle.port, path: '/health' });
    assert.equal(res.statusCode, 200);
    assertSecurityHeaders(res.headers, { expectNoStore: true });
    assert.ok(String(res.headers['content-type']).startsWith('application/json'));

    const body = JSON.parse(res.body);
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version;
    assert.equal(body.ok, true);
    assert.equal(body.service, 'agy-ctx-monitor');
    assert.equal(body.version, pkgVersion);
    assert.equal(body.mode, 'standalone');
    assert.equal(body.host, '127.0.0.1');
    assert.equal(body.port, serverHandle.port);
    assert.equal(typeof body.uptimeMs, 'number');
    assert.ok(body.uptimeMs >= 0);

    // Non-GET read-only enforcement
    const postRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/sessions',
      method: 'POST',
    });
    assert.equal(postRes.statusCode, 405);
    assert.equal(postRes.headers.allow, 'GET, HEAD');
    assertSecurityHeaders(postRes.headers, { expectNoStore: true });
  });

  it('serves static assets cleanly and strictly blocks path traversal & symlink escapes', async () => {
    const htmlRes = await rawHttpRequest({ port: serverHandle.port, path: '/' });
    assert.equal(htmlRes.statusCode, 200);
    assertSecurityHeaders(htmlRes.headers);
    assert.equal(htmlRes.headers['content-type'], 'text/html; charset=utf-8');
    assert.ok(htmlRes.body.includes('AGY Context Monitor Test'));

    const cssRes = await rawHttpRequest({ port: serverHandle.port, path: '/styles.css' });
    assert.equal(cssRes.statusCode, 200);
    assertSecurityHeaders(cssRes.headers);
    assert.equal(cssRes.headers['content-type'], 'text/css; charset=utf-8');

    const jsRes = await rawHttpRequest({ port: serverHandle.port, path: '/app.js' });
    assert.equal(jsRes.statusCode, 200);
    assertSecurityHeaders(jsRes.headers);
    assert.equal(jsRes.headers['content-type'], 'application/javascript; charset=utf-8');

    const logoRes = await rawHttpRequest({ port: serverHandle.port, path: '/logo.svg' });
    assert.equal(logoRes.statusCode, 200);
    assertSecurityHeaders(logoRes.headers);
    assert.equal(logoRes.headers['content-type'], 'image/svg+xml');
    assert.ok(logoRes.body.includes('<svg'));

    // Path traversal attack vectors (raw un-normalized paths)
    const attacks = [
      '/../server.mjs',
      '/%2e%2e/sidecar.json',
      '/../../package.json',
      '/%252e%252e/sidecar.json',
      '/index.html%00.txt',
      '/..\\server.mjs',
      '/escape-link.txt',
    ];
    for (const attackPath of attacks) {
      const res = await rawHttpRequest({ port: serverHandle.port, path: attackPath });
      assert.ok(
        res.statusCode === 403 || res.statusCode === 404,
        `expected 403/404 for ${attackPath}, got ${res.statusCode}`,
      );
      assertSecurityHeaders(res.headers);
      assert.ok(!res.body.includes('TOP-SECRET-DO-NOT-SERVE'));
      assert.ok(!res.body.includes('startMonitorServer'));
      assert.ok(!res.body.includes('"dependencies"'));
    }
  });

  it('serves GET /api/sessions without leaking raw home directory paths', async () => {
    const res = await rawHttpRequest({ port: serverHandle.port, path: '/api/sessions' });
    assert.equal(res.statusCode, 200);
    assertSecurityHeaders(res.headers, { expectNoStore: true });

    const data = JSON.parse(res.body);
    assert.equal(typeof data.generatedAtMs, 'number');
    assert.equal(data.count, 4);
    assert.equal(data.sessions.length, 4);
    assert.ok(typeof data.activeConversationId === 'string' && data.activeConversationId.length > 0);

    for (const s of data.sessions) {
      assert.equal(typeof s.conversationId, 'string');
      assert.ok(['cli', 'desktop', 'ide', 'custom'].includes(s.sourceKind));
      assert.equal(typeof s.mtimeMs, 'number');
      assert.equal(typeof s.sizeBytes, 'number');
      assert.equal(typeof s.hasDb, 'boolean');
      assert.equal(typeof s.hasTranscript, 'boolean');
      assert.equal(typeof s.hasActiveWal, 'boolean');
      assert.equal(s.workspaceName, 'synthetic-project');
      // Must NOT expose raw filesystem paths
      assert.equal('dbPath' in s, false);
      assert.equal('dataRoot' in s, false);
      assert.equal('transcriptPath' in s, false);
    }

    // Strict privacy check against raw home paths
    assert.ok(!res.body.includes(syntheticHome), 'must never leak synthetic home dir');
    assert.ok(!res.body.includes(os.homedir()), 'must never leak host home dir');
  });

  it('serves GET /api/snapshot with currency, workspace audit, quota, and path sanitization', async () => {
    const parentId = appData.parentConversation.conversationId;
    const qs = new URLSearchParams({
      session: parentId,
      currency: 'CNY',
      workspace: syntheticWorkspace,
      audit: '1',
      quota: '1',
    });
    const res = await rawHttpRequest({
      port: serverHandle.port,
      path: `/api/snapshot?${qs.toString()}`,
    });
    assert.equal(res.statusCode, 200);
    assertSecurityHeaders(res.headers, { expectNoStore: true });

    const snap = JSON.parse(res.body);
    assert.equal(snap.found, true);
    assert.equal(snap.conversationId, parentId);
    assert.equal(snap.workspaceLabel, 'demo-ws');
    assert.equal(snap.workspaceDir, '~/projects/demo-ws');
    assert.equal(snap.sessionsCount, 4);
    assert.equal(snap.tokens.currency, 'CNY');
    assert.ok(snap.context.usedTokens > 0);
    assert.equal(snap.context.dimensions.length, 10);
    assert.ok(snap.compaction && typeof snap.compaction.recommendation === 'string');
    assert.ok(snap.cache && Array.isArray(snap.cache.survivalCurve));
    assert.ok(snap.speed && snap.speed.sampleCount >= 1);
    assert.ok(snap.subagents && Array.isArray(snap.subagents.children));
    assert.ok(snap.startupTax && snap.startupTax.totalBaselineTokens > 0);
    assert.equal(snap.quota?.available, true);

    assert.ok(!res.body.includes(syntheticHome), 'snapshot must sanitize synthetic home path');
    assert.ok(!res.body.includes(os.homedir()), 'snapshot must never leak host home path');

    // Invalid session parameter
    const badRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/snapshot?session=bad/../../id',
    });
    assert.equal(badRes.statusCode, 400);
    assertSecurityHeaders(badRes.headers, { expectNoStore: true });
  });

  it('serves GET /api/usage across ranges, filters, currencies, and quota', async () => {
    const res7d = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/usage?range=7d&currency=CNY&quota=1',
    });
    assert.equal(res7d.statusCode, 200);
    assertSecurityHeaders(res7d.headers, { expectNoStore: true });

    const usage = JSON.parse(res7d.body);
    assert.equal(usage.range, '7d');
    assert.equal(usage.totals.currency, 'CNY');
    assert.ok(usage.totals.sessions >= 1);
    assert.ok(usage.totals.totalTokens > 0);
    assert.ok(Array.isArray(usage.byModel) && usage.byModel.length >= 1);
    assert.ok(Array.isArray(usage.bySession) && usage.bySession.length >= 1);
    assert.ok(usage.heatmap52w && Array.isArray(usage.heatmap52w.weeks));
    assert.equal(usage.quota?.available, true);

    // Filter by source=cli
    const resCli = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/usage?range=all&source=cli',
    });
    assert.equal(resCli.statusCode, 200);
    const cliUsage = JSON.parse(resCli.body);
    assert.ok(cliUsage.bySource.every((row) => row.sourceKind === 'cli'));

    // Invalid range
    const badRange = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/usage?range=not-a-range',
    });
    assert.equal(badRange.statusCode, 400);
  });

  it('serves GET /api/audit for explicit workspace and returns clean empty audit when none', async () => {
    const qs = new URLSearchParams({ workspace: syntheticWorkspace });
    const res = await rawHttpRequest({
      port: serverHandle.port,
      path: `/api/audit?${qs.toString()}`,
    });
    assert.equal(res.statusCode, 200);
    assertSecurityHeaders(res.headers, { expectNoStore: true });

    const audit = JSON.parse(res.body);
    assert.equal(audit.workspaceDir, '~/projects/demo-ws');
    assert.equal(audit.workspaceLabel, 'demo-ws');
    assert.ok(audit.totalBaselineTokens > 0);
    assert.ok(audit.totalOnDemandTokens > 0);
    assert.ok(Array.isArray(audit.items) && audit.items.length >= 4);
    assert.ok(!res.body.includes(syntheticHome));

    // Empty home dir -> no sessions / no workspace -> clean empty audit
    const emptyHome = createTempDir('agy-ctx-empty-home-');
    const emptyServer = await startMonitorServer({
      host: '127.0.0.1',
      port: 0,
      homeDir: emptyHome,
      preferSidecarSdk: false,
    });
    try {
      const emptyRes = await rawHttpRequest({ port: emptyServer.port, path: '/api/audit' });
      assert.equal(emptyRes.statusCode, 200);
      const emptyAudit = JSON.parse(emptyRes.body);
      assert.equal(emptyAudit.workspaceDir, null);
      assert.equal(emptyAudit.totalBaselineTokens, 0);
      assert.deepEqual(emptyAudit.items, []);
    } finally {
      await emptyServer.close();
      removeTempDir(emptyHome);
    }
  });

  it('serves GET /api/export in json, csv, and bilingual md formats with Content-Disposition', async () => {
    const jsonRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/export?format=json&scope=all&range=7d',
    });
    assert.equal(jsonRes.statusCode, 200);
    assertSecurityHeaders(jsonRes.headers, { expectNoStore: true });
    assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(
      jsonRes.headers['content-disposition'],
      'attachment; filename="agy-ctx-export.json"',
    );
    const jsonPayload = JSON.parse(jsonRes.body);
    assert.equal(jsonPayload.scope, 'all');
    assert.equal(jsonPayload.session.found, true);
    assert.ok(jsonPayload.usage.totals.sessions >= 1);

    const csvRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/export?format=csv&scope=usage&range=7d&by=model',
    });
    assert.equal(csvRes.statusCode, 200);
    assertSecurityHeaders(csvRes.headers, { expectNoStore: true });
    assert.equal(csvRes.headers['content-type'], 'text/csv; charset=utf-8');
    assert.equal(
      csvRes.headers['content-disposition'],
      'attachment; filename="agy-ctx-export.csv"',
    );
    assert.ok(csvRes.body.startsWith('model_id,display_name,turns,'));

    const csvSessionRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/export?format=csv&scope=session',
    });
    assert.equal(csvSessionRes.statusCode, 200);
    assert.ok(csvSessionRes.body.startsWith('dimension,label,tokens,pct_of_used,pct_of_budget'));

    const mdRes = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/export?format=md&scope=all&range=7d&lang=zh&currency=CNY',
    });
    assert.equal(mdRes.statusCode, 200);
    assertSecurityHeaders(mdRes.headers, { expectNoStore: true });
    assert.equal(mdRes.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.equal(
      mdRes.headers['content-disposition'],
      'attachment; filename="agy-ctx-export.md"',
    );
    assert.ok(mdRes.body.includes('# Antigravity 用量与 Token 洞察报告'));
    assert.ok(mdRes.body.includes('## 单会话上下文窗口拆解'));

    const badFmt = await rawHttpRequest({
      port: serverHandle.port,
      path: '/api/export?format=xml',
    });
    assert.equal(badFmt.statusCode, 400);
  });

  it('streams SSE GET /api/events initial snapshot, heartbeat, client cap, and clean close', async () => {
    const parentId = appData.parentConversation.conversationId;
    const sseServer = await startMonitorServer({
      host: '127.0.0.1',
      port: 0,
      homeDir: syntheticHome,
      publicDir: syntheticPublicDir,
      preferSidecarSdk: false,
      maxSseClients: 2,
      minSseIntervalMs: 40,
      nowMs,
    });

    try {
      const receivedEvents = [];

      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: sseServer.port,
            path: `/api/events?session=${encodeURIComponent(parentId)}&intervalMs=60&currency=USD`,
            method: 'GET',
          },
          (res) => {
            try {
              assert.equal(res.statusCode, 200);
              assertSecurityHeaders(res.headers, { expectNoStore: true });
              assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
            } catch (err) {
              req.destroy();
              reject(err);
              return;
            }

            let buffer = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              buffer += chunk;
              let sepIdx;
              while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
                const frame = buffer.slice(0, sepIdx);
                buffer = buffer.slice(sepIdx + 2);
                let eventName = 'message';
                let dataLine = '';
                for (const line of frame.split('\n')) {
                  if (line.startsWith('event:')) eventName = line.slice(6).trim();
                  if (line.startsWith('data:')) dataLine += line.slice(5).trim();
                }
                if (dataLine) {
                  receivedEvents.push({ event: eventName, data: JSON.parse(dataLine) });
                }
                if (receivedEvents.length >= 2) {
                  req.destroy();
                  resolve();
                  return;
                }
              }
            });
            res.on('error', (err) => {
              if (receivedEvents.length >= 2) resolve();
              else reject(err);
            });
          },
        );
        req.on('error', (err) => {
          if (receivedEvents.length >= 2) resolve();
          else reject(err);
        });
        req.end();
      });

      assert.equal(receivedEvents[0].event, 'snapshot');
      assert.equal(receivedEvents[0].data.found, true);
      assert.equal(receivedEvents[0].data.conversationId, parentId);
      assert.equal(receivedEvents[0].data.context.dimensions.length, 10);

      assert.equal(receivedEvents[1].event, 'heartbeat');
      assert.equal(typeof receivedEvents[1].data.ts, 'number');

      // Verify max concurrent SSE clients enforcement (limit = 2)
      const openReqs = [];
      const openClient = () =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port: sseServer.port, path: '/api/events?intervalMs=10000' },
            (res) => {
              res.once('data', () => resolve({ req, res, statusCode: res.statusCode }));
            },
          );
          req.on('error', reject);
          req.end();
        });

      openReqs.push(await openClient());
      openReqs.push(await openClient());

      const third = await rawHttpRequest({
        port: sseServer.port,
        path: '/api/events?intervalMs=10000',
      });
      assert.equal(third.statusCode, 429);

      // Closing server while SSE clients are still connected must clean up immediately
      await sseServer.close();
      for (const c of openReqs) {
        c.req.destroy();
      }
    } finally {
      await sseServer.close();
    }
  });
});

describe('Antigravity Host Sidecar dual-mode (SDK + UI token HTTP fallback)', () => {
  let tempRoot;
  let syntheticHome;
  let syntheticPublicDir;

  before(() => {
    tempRoot = createTempDir('agy-ctx-sidecar-mode-');
    syntheticHome = path.join(tempRoot, 'home');
    syntheticPublicDir = path.join(tempRoot, 'public');
    fs.mkdirSync(syntheticPublicDir, { recursive: true });
    fs.writeFileSync(
      path.join(syntheticPublicDir, 'index.html'),
      '<!doctype html><html><body>Sidecar UI</body></html>',
      'utf8',
    );
    createSyntheticAppDataDir(path.join(syntheticHome, '.gemini'), {
      baseTimeMs: Date.UTC(2026, 0, 15, 10, 0, 0),
    });
  });

  after(() => {
    removeTempDir(tempRoot);
  });

  it('registers page and API routes via SidecarApp when sidecar_sdk is available', async () => {
    const pages = new Map();
    const apis = new Map();
    let runCalled = false;
    let closedCalled = false;

    class MockSidecarApp {
      constructor() {
        this.config = { conversationId: '00000000-0000-4000-8000-000000000101' };
      }
      page(routePath, fn) {
        pages.set(routePath, fn);
      }
      api(routePath, fn, method) {
        apis.set(`${method}:${routePath}`, fn);
      }
      async run() {
        runCalled = true;
      }
      async close() {
        closedCalled = true;
      }
    }

    const handle = await startMonitorServer({
      homeDir: syntheticHome,
      publicDir: syntheticPublicDir,
      env: {
        ANTIGRAVITY_SIDECAR_WEB_PORT: '43210',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: 'tok-sdk-test',
      },
      sidecarSdkLoader: async () => ({ SidecarApp: MockSidecarApp }),
    });

    assert.equal(handle.mode, 'sidecar-sdk');
    assert.equal(handle.port, 43210);
    assert.equal(runCalled, true);
    assert.ok(pages.has('/'));
    assert.ok(String(pages.get('/')()).includes('Sidecar UI'));

    for (const route of [
      'GET:/health',
      'GET:/api/sessions',
      'GET:/api/snapshot',
      'GET:/api/usage',
      'GET:/api/audit',
      'GET:/api/export',
    ]) {
      assert.ok(apis.has(route), `expected SidecarApp to register ${route}`);
    }

    const health = await apis.get('GET:/health')({});
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'sidecar-sdk');

    const sessions = await apis.get('GET:/api/sessions')({});
    assert.equal(sessions.activeConversationId, '00000000-0000-4000-8000-000000000101');

    const snap = await apis.get('GET:/api/snapshot')({});
    assert.equal(snap.found, true);
    assert.equal(snap.conversationId, '00000000-0000-4000-8000-000000000101');

    await handle.close();
    assert.equal(closedCalled, true);
  });

  it('falls back to loopback node:http and enforces ANTIGRAVITY_SIDECAR_UI_TOKEN on sensitive/mutating routes', async () => {
    const token = 'synthetic-ui-token-xyz-987';
    const handle = await startMonitorServer({
      homeDir: syntheticHome,
      publicDir: syntheticPublicDir,
      port: 0,
      preferSidecarSdk: false,
      env: {
        ANTIGRAVITY_SIDECAR_WEB_PORT: '43211',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
      },
    });

    try {
      assert.equal(handle.mode, 'sidecar-http');

      // Local read-only UI assets & /health must keep working without breaking Aux Pane webview
      const rootRes = await rawHttpRequest({ port: handle.port, path: '/' });
      assert.equal(rootRes.statusCode, 200);
      assert.ok(rootRes.body.includes('Sidecar UI'));

      const healthRes = await rawHttpRequest({ port: handle.port, path: '/health' });
      assert.equal(healthRes.statusCode, 200);
      assert.equal(JSON.parse(healthRes.body).mode, 'sidecar-http');

      // Sensitive route /api/export requires valid token
      const exportNoTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/export?format=json&scope=session',
      });
      assert.equal(exportNoTok.statusCode, 401);

      const exportBadTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/export?format=json&scope=session',
        headers: { 'X-Antigravity-UI-Token': 'wrong-token' },
      });
      assert.equal(exportBadTok.statusCode, 401);

      const exportHeaderTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/export?format=json&scope=session',
        headers: { 'X-Antigravity-UI-Token': token },
      });
      assert.equal(exportHeaderTok.statusCode, 200);

      const exportQueryTok = await rawHttpRequest({
        port: handle.port,
        path: `/api/export?format=json&scope=session&token=${encodeURIComponent(token)}`,
      });
      assert.equal(exportQueryTok.statusCode, 200);

      // State-changing route rejected as 401 without token and 405 with valid token
      const postNoTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/sessions',
        method: 'POST',
      });
      assert.equal(postNoTok.statusCode, 401);

      const postValidTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/sessions',
        method: 'POST',
        headers: { 'X-Antigravity-UI-Token': token },
      });
      assert.equal(postValidTok.statusCode, 405);

      // Explicit invalid token on any read API route fails closed (401)
      const badApiTok = await rawHttpRequest({
        port: handle.port,
        path: '/api/sessions?token=wrong',
      });
      assert.equal(badApiTok.statusCode, 401);
    } finally {
      await handle.close();
    }
  });

  it('exposes createMonitorHandler directly with clean lifecycle helpers', () => {
    const handler = createMonitorHandler({
      homeDir: syntheticHome,
      publicDir: syntheticPublicDir,
    });
    assert.equal(typeof handler, 'function');
    assert.equal(typeof handler.close, 'function');
    assert.equal(typeof handler.getActiveSseCount, 'function');
    assert.equal(handler.getActiveSseCount(), 0);
    handler.close();
  });

  it('emits fresh SSE snapshot when underlying conversation data changes and supports clean SIGTERM on direct spawn', async () => {
    // 1. Live SSE change detection
    const liveHome = createTempDir('agy-ctx-sse-live-');
    const liveApp = createSyntheticAppDataDir(path.join(liveHome, '.gemini'), {
      baseTimeMs: Date.UTC(2026, 0, 15, 10, 0, 0),
    });
    const convId = liveApp.parentConversation.conversationId;
    const liveServer = await startMonitorServer({
      host: '127.0.0.1',
      port: 0,
      homeDir: liveHome,
      publicDir: syntheticPublicDir,
      preferSidecarSdk: false,
      minSseIntervalMs: 40,
    });

    try {
      const snapshots = [];
      let mutated = false;

      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: liveServer.port,
            path: `/api/events?session=${encodeURIComponent(convId)}&intervalMs=50`,
            method: 'GET',
          },
          (res) => {
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              buf += chunk;
              let sep;
              while ((sep = buf.indexOf('\n\n')) !== -1) {
                const frame = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                let ev = '';
                let data = '';
                for (const line of frame.split('\n')) {
                  if (line.startsWith('event:')) ev = line.slice(6).trim();
                  if (line.startsWith('data:')) data += line.slice(5).trim();
                }
                if (ev === 'snapshot' && data) {
                  snapshots.push(JSON.parse(data));
                  if (snapshots.length === 1 && !mutated) {
                    mutated = true;
                    // Add a new synthetic transcript-only conversation so sessionsCount increments
                    const newConvId = '00000000-0000-4000-8000-000000000999';
                    const newLogDir = path.join(
                      liveHome,
                      '.gemini',
                      'antigravity-cli',
                      'brain',
                      newConvId,
                      '.system_generated',
                      'logs',
                    );
                    fs.mkdirSync(newLogDir, { recursive: true });
                    fs.writeFileSync(
                      path.join(newLogDir, 'transcript.jsonl'),
                      JSON.stringify({
                        step_index: 0,
                        type: 'PLANNER_RESPONSE',
                        status: 'DONE',
                        model: 'gemini-4-neon-high',
                        input_tokens: 1000,
                        cache_read_tokens: 2000,
                        output_tokens: 100,
                      }) + '\n',
                      'utf8',
                    );
                  } else if (snapshots.length >= 2) {
                    req.destroy();
                    resolve();
                    return;
                  }
                }
              }
            });
            res.on('error', () => {
              if (snapshots.length >= 2) resolve();
            });
          },
        );
        req.on('error', (err) => {
          if (snapshots.length >= 2) resolve();
          else reject(err);
        });
        req.end();
      });

      assert.equal(snapshots.length, 2);
      assert.equal(snapshots[0].sessionsCount, 4);
      assert.equal(snapshots[1].sessionsCount, 5);
    } finally {
      await liveServer.close();
      removeTempDir(liveHome);
    }

    // 2. Direct invocation + SIGTERM graceful shutdown
    const child = spawn(
      process.execPath,
      [SERVER_MJS_PATH, '--host', '127.0.0.1', '--port', '0', '--home', syntheticHome],
      {
        env: { ...process.env, ANTIGRAVITY_SIDECAR_WEB_PORT: '', ANTIGRAVITY_SIDECAR_UI_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const boundUrl = await new Promise((resolve, reject) => {
      let stderrText = '';
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for server banner; stderr=${stderrText}`));
      }, 5_000);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrText += chunk;
        const m = stderrText.match(/listening on (http:\/\/127\.0\.0\.1:(\d+))/);
        if (m) {
          clearTimeout(timeout);
          resolve({ url: m[1], port: Number(m[2]) });
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited prematurely (${code}); stderr=${stderrText}`));
      });
    });

    const health = await rawHttpRequest({ port: boundUrl.port, path: '/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    const exitResult = await new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.kill('SIGTERM');
    });
    if (process.platform === 'win32') {
      // On Windows, child.kill('SIGTERM') invokes TerminateProcess (code=null, signal='SIGTERM')
      // because POSIX SIGTERM handlers cannot be delivered across processes.
      assert.ok(
        exitResult.code === 0 || exitResult.signal === 'SIGTERM',
        `Expected clean exit or SIGTERM termination on Windows, got code=${exitResult.code} signal=${exitResult.signal}`,
      );
    } else {
      assert.equal(exitResult.code, 0);
    }
  });
});
