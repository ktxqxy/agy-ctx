/**
 * @fileoverview Zero-dependency Clean Handoff engine for `agy-ctx` (Phase 2 / v1.2.0):
 *   1. Writes durable handoff anchor files to conversation scratch (`<artifactDir>/scratch/handoff-<shortId>.md`)
 *      so workspaces remain git-clean by default, with opt-in workspace `.agy-handoff.md` support.
 *   2. Calls Antigravity's official local `ConversationService` Connect HTTP+JSON API
 *      (`ListConversations` concurrency guard + `CreateConversation`) strictly over loopback.
 *   3. Provides opt-in, decoupled configuration for optional pre-handoff long-term memory archival.
 *
 * Strictly zero third-party dependencies (`node:*` only) and never mutates host SQLite databases.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HANDOFF_CONFIG = Object.freeze({
  writeScratchAnchor: true,
  writeWorkspaceHandoffFile: false,
  workspaceHandoffFilename: '.agy-handoff.md',
  autoCreateConversation: true,
  defaultTags: Object.freeze(['handoff', 'agy-ctx']),
  defaultModelFallback: 'pro',
  autoMode: 'off',
  autoChain: false,
  maxChainHops: 3,
  postHandoffOldSession: 'keep',
  memoryArchival: Object.freeze({
    enabled: false,
    toolHint: 'memory:record_memory',
    maxSuggestions: 2,
  }),
});

const VALID_AUTO_MODES = new Set(['off', 'on', 'run']);
const VALID_POST_HANDOFF_MODES = new Set(['keep', 'archive']);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Deep-merges user handoff configuration overrides with `DEFAULT_HANDOFF_CONFIG`.
 *
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeHandoffConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const memSrc =
    src.memoryArchival && typeof src.memoryArchival === 'object' && !Array.isArray(src.memoryArchival)
      ? src.memoryArchival
      : {};

  const tags = Array.isArray(src.defaultTags)
    ? src.defaultTags.map((t) => String(t).trim()).filter(Boolean)
    : [...DEFAULT_HANDOFF_CONFIG.defaultTags];

  const maxSuggestionsRaw = Number(memSrc.maxSuggestions);
  const maxSuggestions =
    Number.isFinite(maxSuggestionsRaw) && maxSuggestionsRaw >= 1
      ? Math.min(5, Math.floor(maxSuggestionsRaw))
      : DEFAULT_HANDOFF_CONFIG.memoryArchival.maxSuggestions;

  const autoModeRaw = typeof src.autoMode === 'string' ? src.autoMode.trim().toLowerCase() : '';
  const autoMode = VALID_AUTO_MODES.has(autoModeRaw)
    ? autoModeRaw
    : DEFAULT_HANDOFF_CONFIG.autoMode;

  const maxChainHopsRaw = Number(src.maxChainHops);
  const maxChainHops =
    Number.isFinite(maxChainHopsRaw) && maxChainHopsRaw >= 1
      ? Math.min(10, Math.floor(maxChainHopsRaw))
      : DEFAULT_HANDOFF_CONFIG.maxChainHops;

  const postOldRaw =
    typeof src.postHandoffOldSession === 'string'
      ? src.postHandoffOldSession.trim().toLowerCase()
      : '';
  const postHandoffOldSession = VALID_POST_HANDOFF_MODES.has(postOldRaw)
    ? postOldRaw
    : DEFAULT_HANDOFF_CONFIG.postHandoffOldSession;

  return {
    writeScratchAnchor:
      typeof src.writeScratchAnchor === 'boolean'
        ? src.writeScratchAnchor
        : DEFAULT_HANDOFF_CONFIG.writeScratchAnchor,
    writeWorkspaceHandoffFile:
      typeof src.writeWorkspaceHandoffFile === 'boolean'
        ? src.writeWorkspaceHandoffFile
        : DEFAULT_HANDOFF_CONFIG.writeWorkspaceHandoffFile,
    workspaceHandoffFilename:
      typeof src.workspaceHandoffFilename === 'string' && src.workspaceHandoffFilename.trim()
        ? src.workspaceHandoffFilename.trim()
        : DEFAULT_HANDOFF_CONFIG.workspaceHandoffFilename,
    autoCreateConversation:
      typeof src.autoCreateConversation === 'boolean'
        ? src.autoCreateConversation
        : DEFAULT_HANDOFF_CONFIG.autoCreateConversation,
    defaultTags: tags.length > 0 ? tags : [...DEFAULT_HANDOFF_CONFIG.defaultTags],
    defaultModelFallback:
      typeof src.defaultModelFallback === 'string' && src.defaultModelFallback.trim()
        ? src.defaultModelFallback.trim()
        : DEFAULT_HANDOFF_CONFIG.defaultModelFallback,
    autoMode,
    autoChain:
      typeof src.autoChain === 'boolean' ? src.autoChain : DEFAULT_HANDOFF_CONFIG.autoChain,
    maxChainHops,
    postHandoffOldSession,
    memoryArchival: {
      enabled:
        typeof memSrc.enabled === 'boolean'
          ? memSrc.enabled
          : DEFAULT_HANDOFF_CONFIG.memoryArchival.enabled,
      toolHint:
        typeof memSrc.toolHint === 'string' && memSrc.toolHint.trim()
          ? memSrc.toolHint.trim()
          : DEFAULT_HANDOFF_CONFIG.memoryArchival.toolHint,
      maxSuggestions,
    },
  };
}

/**
 * Loads the `handoff` section from the standard governor config override chain.
 *
 * @param {object} [env]
 * @returns {object}
 */
export function loadHandoffConfig(env = process.env) {
  const candidates = [];
  if (typeof env?.AGY_CTX_GOVERNOR_CONFIG === 'string' && env.AGY_CTX_GOVERNOR_CONFIG.trim()) {
    candidates.push(env.AGY_CTX_GOVERNOR_CONFIG.trim());
  }
  if (typeof env?.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim()) {
    candidates.push(path.join(env.PLUGIN_DATA.trim(), 'ctx-governor.config.json'));
  }
  const home =
    (typeof env?.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : null) ??
    (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim() ? env.USERPROFILE.trim() : null) ??
    os.homedir();
  candidates.push(path.join(home, '.gemini', 'config', 'agy-ctx-governor.json'));

  for (const cfgPath of candidates) {
    try {
      if (fs.existsSync(cfgPath)) {
        const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return normalizeHandoffConfig(raw.handoff);
        }
      }
    } catch {
      // ignore invalid user override and continue fallback chain
    }
  }
  return normalizeHandoffConfig(DEFAULT_HANDOFF_CONFIG);
}

/**
 * Validates that an `ANTIGRAVITY_LS_ADDRESS` (`host:port`) strictly targets loopback
 * so CSRF tokens are never transmitted off-machine.
 *
 * @param {string} lsAddress
 * @returns {{ ok: boolean, hostname?: string, port?: number, baseUrl?: string, error?: string }}
 */
export function parseLoopbackLsAddress(lsAddress) {
  if (typeof lsAddress !== 'string' || !lsAddress.trim()) {
    return { ok: false, error: 'ANTIGRAVITY_LS_ADDRESS is empty or unset.' };
  }
  const trimmed = lsAddress.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return {
      ok: false,
      error: `ANTIGRAVITY_LS_ADDRESS must be "host:port" without a URL scheme (got "${trimmed}").`,
    };
  }
  if (/[\s/?#\\@]/.test(trimmed)) {
    return {
      ok: false,
      error: `ANTIGRAVITY_LS_ADDRESS contains unsafe characters (got "${trimmed}").`,
    };
  }

  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return { ok: false, error: `Invalid ANTIGRAVITY_LS_ADDRESS "${trimmed}".` };
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostLower)) {
    return {
      ok: false,
      error: `Security error: ANTIGRAVITY_LS_ADDRESS host "${parsed.hostname}" is not a loopback address.`,
    };
  }

  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: `Invalid port in ANTIGRAVITY_LS_ADDRESS "${trimmed}".`,
    };
  }

  const normalizedHost = hostLower === '::1' || hostLower === '[::1]' ? '[::1]' : hostLower;
  return {
    ok: true,
    hostname: hostLower.replace(/^\[|\]$/g, ''),
    port,
    baseUrl: `http://${normalizedHost}:${port}`,
  };
}

/**
 * Validates a workspace-relative handoff filename (prevents path traversal).
 *
 * @param {string} rawName
 * @returns {string}
 */
export function sanitizeWorkspaceFilename(rawName) {
  const name =
    typeof rawName === 'string' && rawName.trim()
      ? rawName.trim()
      : DEFAULT_HANDOFF_CONFIG.workspaceHandoffFilename;
  if (name.includes('\0')) {
    throw new Error('Workspace handoff filename contains null bytes.');
  }
  if (path.isAbsolute(name) || /^[a-zA-Z]:[\\/]/.test(name)) {
    throw new Error(`Workspace handoff filename must be relative (got "${name}").`);
  }
  const normalized = name.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    throw new Error(`Unsafe workspace handoff filename "${name}" (path traversal is not allowed).`);
  }
  return segments.join(path.sep);
}

/**
 * Resolves the target model for `ConversationService/CreateConversation`.
 * Prevents accidental silent downgrade to `"flash"` when handing off from Pro/Neon/Carbon/Claude sessions.
 *
 * @param {{ requestedModel?: string | null, snapshot?: object | null, fallback?: string }} [options]
 * @returns {{ model: string, detectedModel: string | null, source: string }}
 */
export function resolveHandoffModel({ requestedModel, snapshot, fallback = 'pro' } = {}) {
  const modelInfo = snapshot?.context?.modelInfo ?? null;
  const detectedModel = modelInfo?.displayName || modelInfo?.id || null;

  if (typeof requestedModel === 'string' && requestedModel.trim()) {
    return {
      model: requestedModel.trim(),
      detectedModel,
      source: 'explicit',
    };
  }

  const family = String(modelInfo?.family || modelInfo?.id || '').toLowerCase();
  if (family && family !== 'unknown') {
    if (family.includes('flash-lite') || family.includes('flash_lite') || family.includes('hydrogen')) {
      return { model: 'flash_lite', detectedModel, source: 'snapshot-tier' };
    }
    if (family.includes('flash') || family.includes('helium')) {
      return { model: 'flash', detectedModel, source: 'snapshot-tier' };
    }
    return { model: 'pro', detectedModel, source: 'snapshot-tier' };
  }

  return {
    model: typeof fallback === 'string' && fallback.trim() ? fallback.trim() : 'pro',
    detectedModel,
    source: 'fallback',
  };
}

/**
 * Computes durable anchor file paths (primary scratch path + optional workspace path).
 *
 * @param {object} [options]
 * @returns {{ scratchPath: string | null, workspacePath: string | null }}
 */
export function resolveHandoffAnchorPaths({
  artifactDir = null,
  conversationId = null,
  workspaceDir = null,
  writeScratchAnchor = true,
  writeWorkspaceFile = false,
  workspaceFilename = DEFAULT_HANDOFF_CONFIG.workspaceHandoffFilename,
  env = process.env,
} = {}) {
  const safeId = (conversationId || 'session').replace(/[^a-zA-Z0-9_-]/g, '_');
  const shortId = safeId.slice(0, 12) || 'session';

  let scratchPath = null;
  if (writeScratchAnchor !== false) {
    if (typeof artifactDir === 'string' && artifactDir.trim()) {
      scratchPath = path.join(artifactDir.trim(), 'scratch', `handoff-${shortId}.md`);
    } else if (
      typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' &&
      env.ANTIGRAVITY_APP_DATA_DIR.trim() &&
      typeof conversationId === 'string' &&
      conversationId.trim()
    ) {
      scratchPath = path.join(
        env.ANTIGRAVITY_APP_DATA_DIR.trim(),
        'brain',
        conversationId.trim(),
        'scratch',
        `handoff-${shortId}.md`,
      );
    } else {
      scratchPath = path.join(os.tmpdir(), `agy-ctx-handoff-${shortId}.md`);
    }
  }

  let workspacePath = null;
  if (writeWorkspaceFile === true) {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
      throw new Error('Cannot write workspace handoff file without a valid workspace directory.');
    }
    const safeRel = sanitizeWorkspaceFilename(workspaceFilename);
    workspacePath = path.resolve(workspaceDir.trim(), safeRel);
  }

  return { scratchPath, workspacePath };
}

/**
 * Renders the Markdown content of a persisted handoff anchor file.
 *
 * @param {object} params
 * @returns {string}
 */
export function renderHandoffAnchorMarkdown({
  title = 'Clean Handoff',
  prompt = '',
  sourceConversationId = null,
  targetConversationId = null,
  model = null,
  detectedModel = null,
  projectId = null,
  tags = [],
  createdAtIso = new Date().toISOString(),
}) {
  const metaLines = [
    `# ${title || 'Clean Handoff'}`,
    '',
    `- **Created At**: \`${createdAtIso}\``,
    sourceConversationId ? `- **Source Conversation**: \`${sourceConversationId}\`` : null,
    targetConversationId
      ? `- **Target Conversation**: \`${targetConversationId}\` ([Open](conversation://${targetConversationId}))`
      : null,
    model ? `- **Target Model**: \`${model}\`${detectedModel ? ` (from \`${detectedModel}\`)` : ''}` : null,
    projectId ? `- **Project ID**: \`${projectId}\`` : null,
    Array.isArray(tags) && tags.length > 0
      ? `- **Tags**: ${tags.map((t) => `\`${t}\``).join(', ')}`
      : null,
    '',
    '---',
    '',
    String(prompt || '').trim(),
    '',
  ].filter((line) => line !== null);

  return metaLines.join('\n');
}

function writeFileAtomically(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Writes handoff anchor file(s) atomically to scratch and optionally to the workspace.
 *
 * @param {object} options
 * @returns {{ scratchPath: string | null, workspacePath: string | null, bytes: number, markdown: string }}
 */
export function writeHandoffAnchor(options) {
  const { scratchPath, workspacePath } = resolveHandoffAnchorPaths(options);
  const createdAtIso = options.createdAtIso ?? new Date(options.nowMs ?? Date.now()).toISOString();
  const markdown = renderHandoffAnchorMarkdown({
    title: options.title,
    prompt: options.prompt,
    sourceConversationId: options.sourceConversationId,
    targetConversationId: options.targetConversationId ?? null,
    model: options.model,
    detectedModel: options.detectedModel ?? null,
    projectId: options.projectId ?? null,
    tags: options.tags ?? [],
    createdAtIso,
  });

  if (scratchPath) {
    writeFileAtomically(scratchPath, markdown);
  }
  if (workspacePath) {
    writeFileAtomically(workspacePath, markdown);
  }

  return {
    scratchPath,
    workspacePath,
    bytes: Buffer.byteLength(markdown, 'utf8'),
    markdown,
  };
}

/**
 * Sends a single Connect HTTP+JSON POST request to Antigravity's local `ConversationService`.
 *
 * @param {string} method - e.g. `CreateConversation`, `ListConversations`, `GetConversation`
 * @param {object} body
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, status?: number, data?: object, code?: string, error?: string, fallbackHint?: string }>}
 */
export async function callConversationService(method, body = {}, options = {}) {
  const env = options.env ?? process.env;
  const lsAddress = options.lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '';
  const csrfToken = options.csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15_000;

  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      code: 'MISSING_ENV',
      error:
        'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in this environment.',
      fallbackHint:
        'Run inside an active Antigravity agent session, or copy the handoff prompt manually from the saved anchor file.',
    };
  }

  const parsedAddr = parseLoopbackLsAddress(lsAddress);
  if (!parsedAddr.ok) {
    return {
      ok: false,
      code: 'INVALID_ADDRESS',
      error: parsedAddr.error,
      fallbackHint: 'Verify ANTIGRAVITY_LS_ADDRESS points to a local loopback host:port.',
    };
  }

  const reqPath = `/product.v1.ConversationService/${method}`;
  const payloadStr = JSON.stringify(body ?? {});
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrfToken,
    'Content-Length': String(Buffer.byteLength(payloadStr, 'utf8')),
  };

  if (typeof options.transport === 'function') {
    try {
      const resp = await options.transport({
        url: `${parsedAddr.baseUrl}${reqPath}`,
        hostname: parsedAddr.hostname,
        port: parsedAddr.port,
        path: reqPath,
        method: 'POST',
        headers,
        body: payloadStr,
        parsedBody: body ?? {},
      });
      return classifyServiceResponse(resp.status ?? 200, resp.body ?? '');
    } catch (err) {
      return classifyNetworkError(err);
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const req = http.request(
      {
        hostname: parsedAddr.hostname,
        port: parsedAddr.port,
        path: reqPath,
        method: 'POST',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(classifyServiceResponse(res.statusCode ?? 500, text));
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`ConversationService/${method} timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => {
      finish(classifyNetworkError(err));
    });

    req.write(payloadStr);
    req.end();
  });
}

function classifyServiceResponse(status, rawText) {
  let data = null;
  if (typeof rawText === 'string' && rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  } else if (rawText && typeof rawText === 'object') {
    data = rawText;
  }

  if (status >= 200 && status < 300) {
    return { ok: true, status, data: data ?? {} };
  }

  const msg =
    (data && typeof data.message === 'string' && data.message) ||
    (typeof rawText === 'string' && rawText.trim().slice(0, 240)) ||
    `HTTP ${status}`;

  if (status === 403 && /not allowed for http|sandbox|port/i.test(msg)) {
    return {
      ok: false,
      status,
      code: 'SANDBOX_BLOCKED',
      error: `Local ConversationService call was blocked by terminal sandbox (HTTP 403): ${msg}`,
      fallbackHint:
        'Rerun this command outside the sandbox if prompted, or copy the handoff prompt from the saved anchor file.',
    };
  }

  return {
    ok: false,
    status,
    code: 'HTTP_ERROR',
    error: `ConversationService returned HTTP ${status}: ${msg}`,
    fallbackHint: 'You can still copy the saved handoff prompt from the anchor file manually.',
  };
}

function classifyNetworkError(err) {
  const code = err?.code || '';
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'ETIMEDOUT') {
    return {
      ok: false,
      code: 'TIMEOUT',
      error: msg,
      fallbackHint: 'Retry once or copy the handoff prompt from the saved anchor file.',
    };
  }
  if (code === 'ECONNREFUSED' || code === 'EPERM' || code === 'EACCES') {
    return {
      ok: false,
      code: 'SANDBOX_BLOCKED',
      error: `Unable to reach local ConversationService (${code}): ${msg}`,
      fallbackHint:
        'If the terminal sandbox blocked loopback access, rerun outside the sandbox or paste the saved anchor prompt into a new conversation.',
    };
  }
  return {
    ok: false,
    code: 'NETWORK_ERROR',
    error: msg,
    fallbackHint: 'Copy the handoff prompt from the saved anchor file manually.',
  };
}

/**
 * Checks whether the current conversation has running child subagents via `ListConversations`.
 * Fails open on network errors only when `strict` is false; if running children are found,
 * returns `hasActiveChildren: true` with their IDs/titles.
 *
 * @param {object} options
 * @returns {Promise<{ checked: boolean, hasActiveChildren: boolean, activeChildren: Array<{ id: string, title: string, runState: string }>, error?: string }>}
 */
export async function checkActiveChildConversations({
  conversationId,
  lsAddress,
  csrfToken,
  timeoutMs = 5_000,
  env = process.env,
  transport,
} = {}) {
  if (!conversationId) {
    return { checked: false, hasActiveChildren: false, activeChildren: [] };
  }
  const resp = await callConversationService(
    'ListConversations',
    { parentConversationId: conversationId, pageSize: 50, includeArchived: false },
    { lsAddress, csrfToken, timeoutMs, env, transport },
  );
  if (!resp.ok) {
    return {
      checked: false,
      hasActiveChildren: false,
      activeChildren: [],
      error: resp.error,
      code: resp.code,
    };
  }

  const list = Array.isArray(resp.data?.conversations) ? resp.data.conversations : [];
  const activeChildren = list
    .filter((c) => {
      const rs = String(c?.state?.runState || '');
      return rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING';
    })
    .map((c) => ({
      id: String(c.id || ''),
      title: String(c?.annotations?.title || c?.state?.summary || '(subagent)'),
      runState: String(c?.state?.runState || ''),
    }));

  return {
    checked: true,
    hasActiveChildren: activeChildren.length > 0,
    activeChildren,
  };
}

/**
 * Archives (hides from active list, strictly reversible and non-destructive) the source
 * conversation via `ConversationService/UpdateConversation` AFTER the successor conversation
 * has been created successfully.
 *
 * @param {object} options
 * @returns {Promise<{ attempted: boolean, archived: boolean, error?: string, code?: string }>}
 */
export async function archiveSourceConversation({
  conversationId,
  tags = ['handed-off'],
  lsAddress,
  csrfToken,
  timeoutMs = 8_000,
  env = process.env,
  transport,
} = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    return { attempted: false, archived: false, error: 'Missing source conversationId.' };
  }
  const cleanTags = Array.isArray(tags) && tags.length > 0
    ? [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))]
    : ['handed-off'];

  const resp = await callConversationService(
    'UpdateConversation',
    {
      conversationId: conversationId.trim(),
      annotations: {
        archived: true,
        tags: cleanTags,
      },
    },
    { lsAddress, csrfToken, timeoutMs, env, transport },
  );

  if (!resp.ok) {
    return {
      attempted: true,
      archived: false,
      code: resp.code,
      error: resp.error,
    };
  }
  return { attempted: true, archived: true };
}

/**
 * Pre-seeds the successor conversation's per-session governor state file
 * (`<brainRoot>/<newConversationId>/scratch/.ctx-governor-state.json`) when chain
 * auto-handoff is enabled, strictly enforcing the `hopsRemaining` circuit breaker.
 *
 * @param {object} options
 * @returns {{ seeded: boolean, statePath: string | null, mode: string, hopsRemaining: number, chainExhausted: boolean }}
 */
export function seedSuccessorAutoState({
  newConversationId,
  sourceConversationId = null,
  artifactDir = null,
  mode = 'on',
  hopsRemaining = 0,
  nowMs = Date.now(),
  env = process.env,
} = {}) {
  const safeMode = mode === 'run' ? 'run' : 'on';
  const rem = Number.isFinite(Number(hopsRemaining)) ? Math.max(0, Math.floor(Number(hopsRemaining))) : 0;
  const chainExhausted = rem <= 0;

  if (typeof newConversationId !== 'string' || !newConversationId.trim()) {
    return { seeded: false, statePath: null, mode: 'off', hopsRemaining: 0, chainExhausted: true };
  }
  const targetId = newConversationId.trim();
  if (/[/\\]/.test(targetId) || targetId === '.' || targetId === '..') {
    return { seeded: false, statePath: null, mode: 'off', hopsRemaining: 0, chainExhausted: true };
  }

  let brainRoot = null;
  if (typeof artifactDir === 'string' && artifactDir.trim()) {
    const resolvedArt = path.resolve(artifactDir.trim());
    if (sourceConversationId && path.basename(resolvedArt) === sourceConversationId) {
      brainRoot = path.dirname(resolvedArt);
    } else if (path.basename(path.dirname(resolvedArt)) === 'brain') {
      brainRoot = path.dirname(resolvedArt);
    }
  }
  if (!brainRoot && typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    brainRoot = path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim()), 'brain');
  }
  if (!brainRoot) {
    return { seeded: false, statePath: null, mode: chainExhausted ? 'off' : safeMode, hopsRemaining: rem, chainExhausted };
  }

  const statePath = path.join(brainRoot, targetId, 'scratch', '.ctx-governor-state.json');
  const nextAuto = {
    mode: chainExhausted ? 'off' : safeMode,
    chain: !chainExhausted,
    hopsRemaining: rem,
    inheritedFrom: sourceConversationId || null,
    chainExhausted,
    updatedAtMs: nowMs,
  };

  try {
    let existing = {};
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
    writeFileAtomically(
      statePath,
      JSON.stringify({ ...existing, autoHandoff: nextAuto }, null, 2),
    );
    return {
      seeded: true,
      statePath,
      mode: nextAuto.mode,
      hopsRemaining: rem,
      chainExhausted,
    };
  } catch {
    return {
      seeded: false,
      statePath,
      mode: nextAuto.mode,
      hopsRemaining: rem,
      chainExhausted,
    };
  }
}

/**
 * End-to-end Clean Handoff orchestrator:
 *   1. Validates prompt & options.
 *   2. Checks active child subagent concurrency guard (unless `force` or `anchorOnly` or `dryRun`).
 *   3. Persists scratch anchor file (and optional workspace `.agy-handoff.md`).
 *   4. Calls `ConversationService/CreateConversation` with project/model/tags preserved.
 *   5. Updates anchor metadata, optionally seeds successor chain state, and optionally archives
 *      (non-destructively hides) the source conversation.
 *
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function createHandoffConversation(options = {}) {
  const env = options.env ?? process.env;
  const promptText = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!promptText) {
    return {
      ok: false,
      created: false,
      code: 'EMPTY_PROMPT',
      error: 'Handoff prompt is empty. Provide --prompt, --prompt-file, or stdin.',
    };
  }

  const config = normalizeHandoffConfig(options.config);
  const sourceConversationId =
    (typeof options.sourceConversationId === 'string' && options.sourceConversationId.trim()) ||
    (typeof env?.ANTIGRAVITY_CONVERSATION_ID === 'string' && env.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
    options.snapshot?.conversationId ||
    null;

  const projectId =
    (typeof options.projectId === 'string' && options.projectId.trim()) ||
    (typeof env?.ANTIGRAVITY_PROJECT_ID === 'string' && env.ANTIGRAVITY_PROJECT_ID.trim()) ||
    null;

  const environmentId =
    projectId && typeof options.environmentId === 'string' && options.environmentId.trim()
      ? options.environmentId.trim()
      : null;

  const title =
    (typeof options.title === 'string' && options.title.trim()) ||
    `Handoff from ${(sourceConversationId || 'session').slice(0, 8)}`;

  const modelResolved = resolveHandoffModel({
    requestedModel: options.model,
    snapshot: options.snapshot,
    fallback: config.defaultModelFallback,
  });

  const inheritAutoRaw =
    typeof options.inheritAutoMode === 'string' ? options.inheritAutoMode.trim().toLowerCase() : '';
  const inheritAutoMode = inheritAutoRaw === 'on' || inheritAutoRaw === 'run' ? inheritAutoRaw : null;
  const inheritChainHopsRaw = Number(options.inheritChainHops);
  const inheritChainHops = Number.isFinite(inheritChainHopsRaw)
    ? Math.max(0, Math.floor(inheritChainHopsRaw))
    : 0;
  const archiveSource =
    typeof options.archiveSource === 'boolean'
      ? options.archiveSource
      : config.postHandoffOldSession === 'archive';

  const baseTags = Array.isArray(options.tags) && options.tags.length > 0
    ? options.tags.map((t) => String(t).trim()).filter(Boolean)
    : [...config.defaultTags];
  if (inheritAutoMode && inheritChainHops > 0) {
    baseTags.push(`auto-${inheritAutoMode}`);
  }
  const tags = [...new Set(baseTags)];

  const writeScratchAnchor =
    typeof options.writeScratchAnchor === 'boolean'
      ? options.writeScratchAnchor
      : config.writeScratchAnchor;
  const writeWorkspaceFile =
    typeof options.writeWorkspaceFile === 'boolean'
      ? options.writeWorkspaceFile
      : config.writeWorkspaceHandoffFile;
  const workspaceFilename =
    typeof options.workspaceFilename === 'string' && options.workspaceFilename.trim()
      ? options.workspaceFilename.trim()
      : config.workspaceHandoffFilename;

  let anchorPaths;
  try {
    anchorPaths = resolveHandoffAnchorPaths({
      artifactDir: options.artifactDir,
      conversationId: sourceConversationId,
      workspaceDir: options.workspaceDir,
      writeScratchAnchor,
      writeWorkspaceFile,
      workspaceFilename,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      created: false,
      code: 'INVALID_ANCHOR_PATH',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const promptWithAnchor = anchorPaths.scratchPath
    ? `${promptText}\n\n---\n> Handoff anchor persisted at: \`${anchorPaths.scratchPath}\``
    : promptText;

  const requestBody = {
    title,
    model: modelResolved.model,
    tags,
    prompt: [{ text: promptWithAnchor }],
  };
  if (projectId) requestBody.projectId = projectId;
  if (environmentId) requestBody.environmentId = environmentId;

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      created: false,
      anchorOnly: Boolean(options.anchorOnly),
      sourceConversationId,
      projectId,
      environmentId,
      title,
      model: modelResolved.model,
      detectedModel: modelResolved.detectedModel,
      modelSource: modelResolved.source,
      tags,
      archiveSource,
      inheritAutoMode,
      inheritChainHops,
      scratchPath: anchorPaths.scratchPath,
      workspacePath: anchorPaths.workspacePath,
      requestBody,
    };
  }

  const anchorOnly = Boolean(options.anchorOnly);

  // Concurrency guard: refuse creating a new conversation while child subagents are active
  if (!anchorOnly && options.force !== true && sourceConversationId) {
    const lsCheck = await checkActiveChildConversations({
      conversationId: sourceConversationId,
      lsAddress: options.lsAddress,
      csrfToken: options.csrfToken,
      timeoutMs: options.timeoutMs ?? 5_000,
      env,
      transport: options.transport,
    });
    if (lsCheck.hasActiveChildren) {
      return {
        ok: false,
        created: false,
        code: 'ACTIVE_SUBAGENTS',
        error: `Refusing to create a new conversation while ${lsCheck.activeChildren.length} child subagent(s) are still running.`,
        activeChildren: lsCheck.activeChildren,
        fallbackHint:
          'Wait for running subagents to finish, use `/compact` to stay in this session, or pass `--force` only if you intentionally want to leave them behind.',
      };
    }
  }

  const createdAtIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const written = writeHandoffAnchor({
    title,
    prompt: promptText,
    sourceConversationId,
    targetConversationId: null,
    model: modelResolved.model,
    detectedModel: modelResolved.detectedModel,
    projectId,
    tags,
    artifactDir: options.artifactDir,
    conversationId: sourceConversationId,
    workspaceDir: options.workspaceDir,
    writeScratchAnchor,
    writeWorkspaceFile,
    workspaceFilename,
    createdAtIso,
    env,
  });

  if (anchorOnly) {
    return {
      ok: true,
      created: false,
      anchorOnly: true,
      sourceConversationId,
      projectId,
      title,
      model: modelResolved.model,
      detectedModel: modelResolved.detectedModel,
      tags,
      scratchPath: written.scratchPath,
      workspacePath: written.workspacePath,
      anchorBytes: written.bytes,
    };
  }

  const apiResp = await callConversationService('CreateConversation', requestBody, {
    lsAddress: options.lsAddress,
    csrfToken: options.csrfToken,
    timeoutMs: options.timeoutMs ?? 15_000,
    env,
    transport: options.transport,
  });

  if (!apiResp.ok) {
    return {
      ok: false,
      created: false,
      code: apiResp.code,
      status: apiResp.status,
      error: apiResp.error,
      fallbackHint: apiResp.fallbackHint,
      sourceConversationId,
      projectId,
      title,
      model: modelResolved.model,
      detectedModel: modelResolved.detectedModel,
      tags,
      scratchPath: written.scratchPath,
      workspacePath: written.workspacePath,
      anchorBytes: written.bytes,
      manualPromptReady: true,
    };
  }

  const conv = apiResp.data?.conversation ?? {};
  const newId = typeof conv.id === 'string' && conv.id.trim() ? conv.id.trim() : null;

  let successorAutoSeeded = null;
  let sourceArchiveResult = { attempted: false, archived: false };

  if (newId) {
    writeHandoffAnchor({
      title,
      prompt: promptText,
      sourceConversationId,
      targetConversationId: newId,
      model: modelResolved.model,
      detectedModel: modelResolved.detectedModel,
      projectId,
      tags,
      artifactDir: options.artifactDir,
      conversationId: sourceConversationId,
      workspaceDir: options.workspaceDir,
      writeScratchAnchor,
      writeWorkspaceFile,
      workspaceFilename,
      createdAtIso,
      env,
    });

    if (inheritAutoMode) {
      successorAutoSeeded = seedSuccessorAutoState({
        newConversationId: newId,
        sourceConversationId,
        artifactDir: options.artifactDir,
        mode: inheritAutoMode,
        hopsRemaining: inheritChainHops,
        nowMs: options.nowMs ?? Date.now(),
        env,
      });
    }

    if (archiveSource && sourceConversationId) {
      sourceArchiveResult = await archiveSourceConversation({
        conversationId: sourceConversationId,
        tags: ['handed-off'],
        lsAddress: options.lsAddress,
        csrfToken: options.csrfToken,
        timeoutMs: options.timeoutMs ?? 8_000,
        env,
        transport: options.transport,
      });
    }
  }

  return {
    ok: true,
    created: Boolean(newId),
    conversationId: newId,
    conversationLink: newId ? `conversation://${newId}` : null,
    conversation: conv,
    sourceConversationId,
    projectId,
    environmentId,
    title,
    model: modelResolved.model,
    detectedModel: modelResolved.detectedModel,
    modelSource: modelResolved.source,
    tags,
    sourceArchived: sourceArchiveResult.archived,
    ...(sourceArchiveResult.error ? { sourceArchiveError: sourceArchiveResult.error } : {}),
    ...(successorAutoSeeded ? { successorAutoSeeded } : {}),
    scratchPath: written.scratchPath,
    workspacePath: written.workspacePath,
    anchorBytes: written.bytes,
  };
}
