import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';

const SOURCE_PRIORITY = Object.freeze({
  cli: 4,
  desktop: 3,
  ide: 2,
  custom: 1,
});

const FRESHNESS_TIE_WINDOW_MS = 5_000;
const SKIPPED_DB_NAMES = new Set(['conversation_summaries.db']);

/**
 * Safely stat a filesystem path, returning null when missing or inaccessible.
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
 * Safely list directory entries, returning an empty array on errors.
 * @param {string} dirPath
 * @returns {import('node:fs').Dirent[]}
 */
function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Expand a leading `~` or `~/` using the provided home directory.
 * @param {string} rawPath
 * @param {string} homeDir
 * @returns {string}
 */
function expandTilde(rawPath, homeDir) {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Resolve home directory cleanly without hardcoding user-specific paths.
 * @param {{ homeDir?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
function resolveHomeDir(options = {}) {
  if (options.homeDir) return resolve(options.homeDir);
  const env = options.env ?? process.env;
  return resolve(env.HOME || env.USERPROFILE || homedir());
}

/**
 * Infer Antigravity product source kind from a data root directory path.
 * @param {string} dirPath
 * @returns {'cli' | 'desktop' | 'ide' | 'custom'}
 */
function inferSourceKind(dirPath) {
  const base = basename(dirPath).toLowerCase();
  if (base === 'antigravity-cli') return 'cli';
  if (base === 'antigravity-ide') return 'ide';
  if (base === 'antigravity') return 'desktop';
  return 'custom';
}

/**
 * Build a normalized root descriptor object for a candidate data directory.
 * @param {string} rawPath
 * @param {'cli' | 'desktop' | 'ide' | 'custom' | undefined} explicitKind
 * @param {string} origin
 * @param {string} homeDir
 */
function buildRootDescriptor(rawPath, explicitKind, origin, homeDir) {
  const resolvedPath = resolve(expandTilde(rawPath, homeDir));
  const rootStat = safeStat(resolvedPath);
  const exists = Boolean(rootStat?.isDirectory());
  const conversationsDir = join(resolvedPath, 'conversations');
  const brainDir = join(resolvedPath, 'brain');
  const summariesDbPath = join(resolvedPath, 'conversation_summaries.db');
  const settingsPath = join(resolvedPath, 'settings.json');

  return {
    path: resolvedPath,
    sourceKind: explicitKind ?? inferSourceKind(resolvedPath),
    exists,
    conversationsDir,
    brainDir,
    summariesDbPath,
    settingsPath,
    hasConversationsDir: Boolean(safeStat(conversationsDir)?.isDirectory()),
    hasBrainDir: Boolean(safeStat(brainDir)?.isDirectory()),
    hasSummariesDb: Boolean(safeStat(summariesDbPath)?.isFile()),
    origin,
  };
}

/**
 * Auto-discover Antigravity data roots across explicit options, environment variables,
 * and standard product directories (`antigravity-cli`, `antigravity`, `antigravity-ide`).
 *
 * @param {{
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   includeDefaults?: boolean,
 *   includeEnv?: boolean,
 *   onlyExisting?: boolean,
 * }} [options]
 */
export function discoverDataRoots(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = resolveHomeDir(options);
  const onlyExisting = options.onlyExisting !== false;

  const useEnv =
    options.env !== undefined
      ? true
      : (options.includeEnv ?? (options.dataDirs === undefined && options.homeDir === undefined));
  const useDefaults = options.includeDefaults ?? options.dataDirs === undefined;

  /** @type {Array<{ path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom', origin: string }>} */
  const candidates = [];

  if (Array.isArray(options.dataDirs)) {
    for (const entry of options.dataDirs) {
      if (typeof entry === 'string' && entry.trim()) {
        candidates.push({ path: entry.trim(), origin: 'option' });
      } else if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim()) {
        candidates.push({
          path: entry.path.trim(),
          sourceKind: entry.sourceKind,
          origin: 'option',
        });
      }
    }
  }

  if (useEnv) {
    const rawMulti = env.AGY_CTX_DATA_DIRS;
    if (typeof rawMulti === 'string' && rawMulti.trim()) {
      for (const part of rawMulti.split(delimiter)) {
        const trimmed = part.trim();
        if (trimmed) {
          candidates.push({ path: trimmed, origin: 'env:AGY_CTX_DATA_DIRS' });
        }
      }
    }

    const rawAppData = env.ANTIGRAVITY_APP_DATA_DIR;
    if (typeof rawAppData === 'string' && rawAppData.trim()) {
      candidates.push({ path: rawAppData.trim(), origin: 'env:ANTIGRAVITY_APP_DATA_DIR' });
    }
  }

  if (useDefaults) {
    const geminiDir = join(homeDir, '.gemini');
    candidates.push(
      { path: join(geminiDir, 'antigravity-cli'), sourceKind: 'cli', origin: 'default' },
      { path: join(geminiDir, 'antigravity'), sourceKind: 'desktop', origin: 'default' },
      { path: join(geminiDir, 'antigravity-ide'), sourceKind: 'ide', origin: 'default' },
    );
  }

  const seen = new Set();
  const roots = [];

  for (const item of candidates) {
    const descriptor = buildRootDescriptor(item.path, item.sourceKind, item.origin, homeDir);
    if (seen.has(descriptor.path)) continue;
    seen.add(descriptor.path);
    if (onlyExisting && !descriptor.exists) continue;
    roots.push(descriptor);
  }

  return roots;
}

/**
 * Compute completeness score for deduplication (2 = db + transcript, 1 = db only, 0 = transcript only).
 * @param {{ dbPath: string | null, transcriptPath: string | null, transcriptFullPath: string | null }} entry
 * @returns {number}
 */
function completenessScore(entry) {
  const hasDb = Boolean(entry.dbPath);
  const hasTranscript = Boolean(entry.transcriptPath || entry.transcriptFullPath);
  if (hasDb && hasTranscript) return 2;
  if (hasDb) return 1;
  return 0;
}

/**
 * Determine whether `candidate` should replace `existing` for the same conversation ID.
 * Prefers strictly fresher `mtimeMs` when freshness clearly diverges, and prefers complete
 * `.db` + `transcript.jsonl` entries when freshness is comparable or tied.
 *
 * @param {object} candidate
 * @param {object} existing
 * @returns {boolean}
 */
function shouldPreferCandidate(candidate, existing) {
  const candScore = completenessScore(candidate);
  const existScore = completenessScore(existing);
  const mtimeDelta = candidate.mtimeMs - existing.mtimeMs;

  if (candScore === existScore) {
    if (mtimeDelta !== 0) return mtimeDelta > 0;
    if (candidate.sizeBytes !== existing.sizeBytes) {
      return candidate.sizeBytes > existing.sizeBytes;
    }
    return (SOURCE_PRIORITY[candidate.sourceKind] ?? 0) > (SOURCE_PRIORITY[existing.sourceKind] ?? 0);
  }

  if (Math.abs(mtimeDelta) > FRESHNESS_TIE_WINDOW_MS) {
    return mtimeDelta > 0;
  }

  return candScore > existScore;
}

/**
 * Inspect a single conversation ID inside a single discovered root.
 * @param {ReturnType<typeof discoverDataRoots>[number]} root
 * @param {string} conversationId
 */
function inspectConversationInRoot(root, conversationId) {
  const candidateDb = join(root.conversationsDir, `${conversationId}.db`);
  const dbStat = safeStat(candidateDb);
  const dbPath = dbStat?.isFile() ? candidateDb : null;

  const walStat = dbPath ? safeStat(`${dbPath}-wal`) : null;
  const shmStat = dbPath ? safeStat(`${dbPath}-shm`) : null;
  const hasActiveWal = Boolean(walStat?.isFile() && walStat.size > 0);

  const candidateBrainDir = join(root.brainDir, conversationId);
  const brainStat = safeStat(candidateBrainDir);
  const brainDir = brainStat?.isDirectory() ? candidateBrainDir : null;

  const logsDirPath = brainDir ? join(brainDir, '.system_generated', 'logs') : null;
  const candidateTranscript = logsDirPath ? join(logsDirPath, 'transcript.jsonl') : null;
  const candidateTranscriptFull = logsDirPath ? join(logsDirPath, 'transcript_full.jsonl') : null;

  const transcriptStat = candidateTranscript ? safeStat(candidateTranscript) : null;
  const transcriptFullStat = candidateTranscriptFull ? safeStat(candidateTranscriptFull) : null;

  const transcriptPath = transcriptStat?.isFile() ? candidateTranscript : null;
  const transcriptFullPath = transcriptFullStat?.isFile() ? candidateTranscriptFull : null;

  if (!dbPath && !transcriptPath && !transcriptFullPath) {
    return null;
  }

  const mtimeCandidates = [];
  if (dbStat?.isFile()) mtimeCandidates.push(dbStat.mtimeMs);
  if (walStat?.isFile() && walStat.size > 0) mtimeCandidates.push(walStat.mtimeMs);
  if (transcriptStat?.isFile()) mtimeCandidates.push(transcriptStat.mtimeMs);
  if (transcriptFullStat?.isFile()) mtimeCandidates.push(transcriptFullStat.mtimeMs);

  const mtimeMs = mtimeCandidates.length > 0 ? Math.max(...mtimeCandidates) : 0;
  const sizeBytes = dbStat?.isFile()
    ? dbStat.size + (walStat?.isFile() ? walStat.size : 0)
    : (transcriptFullStat?.isFile() ? transcriptFullStat.size : 0) ||
      (transcriptStat?.isFile() ? transcriptStat.size : 0);

  return {
    conversationId,
    sourceKind: root.sourceKind,
    dataRoot: root.path,
    dbPath,
    walPath: walStat?.isFile() ? `${dbPath}-wal` : null,
    shmPath: shmStat?.isFile() ? `${dbPath}-shm` : null,
    transcriptPath,
    transcriptFullPath,
    brainDir,
    mtimeMs,
    sizeBytes,
    hasActiveWal,
  };
}

/**
 * Discover and deduplicate conversations across all discovered Antigravity data roots.
 *
 * @param {{
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   includeDefaults?: boolean,
 *   includeEnv?: boolean,
 *   sourceKind?: string | string[],
 *   sinceMs?: number,
 *   limit?: number,
 * }} [options]
 */
export function discoverConversations(options = {}) {
  const roots = discoverDataRoots({ ...options, onlyExisting: true });
  const allowedKinds =
    options.sourceKind == null
      ? null
      : new Set(Array.isArray(options.sourceKind) ? options.sourceKind : [options.sourceKind]);

  /** @type {Map<string, object>} */
  const bestById = new Map();

  for (const root of roots) {
    if (allowedKinds && !allowedKinds.has(root.sourceKind)) continue;

    /** @type {Set<string>} */
    const idsInRoot = new Set();

    if (root.hasConversationsDir) {
      for (const dirent of safeReaddir(root.conversationsDir)) {
        if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
        const name = dirent.name;
        if (!name.endsWith('.db') || SKIPPED_DB_NAMES.has(name)) continue;
        const id = name.slice(0, -3);
        if (id) idsInRoot.add(id);
      }
    }

    if (root.hasBrainDir) {
      for (const dirent of safeReaddir(root.brainDir)) {
        if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
        const name = dirent.name;
        if (!name || name.startsWith('.')) continue;
        idsInRoot.add(name);
      }
    }

    for (const id of idsInRoot) {
      const inspected = inspectConversationInRoot(root, id);
      if (!inspected) continue;

      const entry = {
        conversationId: inspected.conversationId,
        sourceKind: inspected.sourceKind,
        dataRoot: inspected.dataRoot,
        dbPath: inspected.dbPath,
        transcriptPath: inspected.transcriptPath,
        transcriptFullPath: inspected.transcriptFullPath,
        brainDir: inspected.brainDir,
        mtimeMs: inspected.mtimeMs,
        sizeBytes: inspected.sizeBytes,
        hasActiveWal: inspected.hasActiveWal,
      };

      const prev = bestById.get(id);
      if (!prev || shouldPreferCandidate(entry, prev)) {
        bestById.set(id, entry);
      }
    }
  }

  let results = Array.from(bestById.values());

  if (typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs)) {
    results = results.filter((c) => c.mtimeMs >= options.sinceMs);
  }

  results.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.conversationId.localeCompare(b.conversationId);
  });

  if (typeof options.limit === 'number' && options.limit >= 0) {
    results = results.slice(0, options.limit);
  }

  return results;
}

/**
 * Locate all artifacts (SQLite DB, WAL/SHM, transcripts, brain markdown artifacts, scratch dir)
 * for a single conversation ID across discovered roots.
 *
 * @param {string} conversationId
 * @param {Parameters<typeof discoverDataRoots>[0]} [options]
 */
export function findConversationArtifacts(conversationId, options = {}) {
  if (
    typeof conversationId !== 'string' ||
    conversationId.length === 0 ||
    conversationId.includes('/') ||
    conversationId.includes('\\') ||
    conversationId.includes('..') ||
    conversationId.includes('\0')
  ) {
    return null;
  }

  const roots = discoverDataRoots({ ...options, onlyExisting: true });
  const matches = [];
  let best = null;

  for (const root of roots) {
    const inspected = inspectConversationInRoot(root, conversationId);
    if (!inspected) continue;
    matches.push(inspected);
    if (!best || shouldPreferCandidate(inspected, best)) {
      best = inspected;
    }
  }

  if (!best) return null;

  const logsDirCandidate = best.brainDir ? join(best.brainDir, '.system_generated', 'logs') : null;
  const scratchDirCandidate = best.brainDir ? join(best.brainDir, 'scratch') : null;
  const logsDir = logsDirCandidate && safeStat(logsDirCandidate)?.isDirectory() ? logsDirCandidate : null;
  const scratchDir =
    scratchDirCandidate && safeStat(scratchDirCandidate)?.isDirectory() ? scratchDirCandidate : null;

  const markdownArtifacts = [];
  if (best.brainDir) {
    for (const dirent of safeReaddir(best.brainDir)) {
      if ((dirent.isFile() || dirent.isSymbolicLink()) && dirent.name.endsWith('.md')) {
        markdownArtifacts.push(join(best.brainDir, dirent.name));
      }
    }
    markdownArtifacts.sort();
  }

  return {
    conversationId: best.conversationId,
    sourceKind: best.sourceKind,
    dataRoot: best.dataRoot,
    dbPath: best.dbPath,
    walPath: best.walPath,
    shmPath: best.shmPath,
    hasActiveWal: best.hasActiveWal,
    transcriptPath: best.transcriptPath,
    transcriptFullPath: best.transcriptFullPath,
    brainDir: best.brainDir,
    artifactsDir: best.brainDir,
    logsDir,
    scratchDir,
    mtimeMs: best.mtimeMs,
    sizeBytes: best.sizeBytes,
    markdownArtifacts,
    allLocations: matches.map((m) => ({
      sourceKind: m.sourceKind,
      dataRoot: m.dataRoot,
      dbPath: m.dbPath,
      transcriptPath: m.transcriptPath,
      transcriptFullPath: m.transcriptFullPath,
      mtimeMs: m.mtimeMs,
    })),
  };
}

/**
 * Build a path entry with live existence/kind check (no file content is read).
 * @param {'workspace' | 'global'} scope
 * @param {string} targetPath
 * @param {'file' | 'dir'} expectedKind
 * @param {string} [sourceKind]
 */
function makeCustomizationEntry(scope, targetPath, expectedKind, sourceKind) {
  const st = safeStat(targetPath);
  const exists =
    expectedKind === 'dir' ? Boolean(st?.isDirectory()) : Boolean(st?.isFile());
  return {
    scope,
    ...(sourceKind ? { sourceKind } : {}),
    path: targetPath,
    kind: expectedKind,
    exists,
  };
}

/**
 * Resolve workspace-level and global Antigravity customization paths
 * (rules, skills, workflows, MCP configs, hooks, plugins, settings).
 *
 * @param {string | null | undefined} workspaceDir
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   onlyExisting?: boolean,
 * }} [options]
 */
export function resolveWorkspaceCustomizationPaths(workspaceDir, options = {}) {
  const homeDir = resolveHomeDir(options);
  const resolvedWorkspace =
    typeof workspaceDir === 'string' && workspaceDir.trim()
      ? resolve(expandTilde(workspaceDir.trim(), homeDir))
      : null;

  const roots = discoverDataRoots({ ...options, onlyExisting: false });
  const onlyExisting = options.onlyExisting === true;

  const rules = [];
  const skills = [];
  const workflows = [];
  const mcpConfigs = [];
  const hooks = [];
  const plugins = [];
  const settings = [];

  if (resolvedWorkspace) {
    rules.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'AGENTS.md'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'CLAUDE.md'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'GEMINI.md'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agents', 'rules'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agent', 'rules'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.gemini', 'rules'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'rules'), 'dir'),
    );
    skills.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agents', 'skills'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agent', 'skills'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.gemini', 'skills'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'skills'), 'dir'),
    );
    workflows.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agents', 'workflows'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.agent', 'workflows'), 'dir'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.gemini', 'workflows'), 'dir'),
    );
    mcpConfigs.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.mcp.json'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.gemini', 'mcp_config.json'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'mcp_config.json'), 'file'),
    );
    hooks.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, '.gemini', 'hooks.json'), 'file'),
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'hooks.json'), 'file'),
    );
    plugins.push(
      makeCustomizationEntry('workspace', join(resolvedWorkspace, 'plugin.json'), 'file'),
    );
  }

  const geminiHome = join(homeDir, '.gemini');
  rules.push(
    makeCustomizationEntry('global', join(geminiHome, 'GEMINI.md'), 'file'),
    makeCustomizationEntry('global', join(geminiHome, 'AGENTS.md'), 'file'),
  );

  for (const root of roots) {
    rules.push(makeCustomizationEntry('global', join(root.path, 'rules'), 'dir', root.sourceKind));
    skills.push(makeCustomizationEntry('global', join(root.path, 'skills'), 'dir', root.sourceKind));
    workflows.push(
      makeCustomizationEntry('global', join(root.path, 'global_workflows'), 'dir', root.sourceKind),
      makeCustomizationEntry('global', join(root.path, 'workflows'), 'dir', root.sourceKind),
    );
    mcpConfigs.push(
      makeCustomizationEntry('global', join(root.path, 'mcp_config.json'), 'file', root.sourceKind),
    );
    hooks.push(
      makeCustomizationEntry('global', join(root.path, 'hooks.json'), 'file', root.sourceKind),
    );
    plugins.push(
      makeCustomizationEntry('global', join(root.path, 'plugins'), 'dir', root.sourceKind),
    );
    settings.push(
      makeCustomizationEntry('global', root.settingsPath, 'file', root.sourceKind),
    );
  }

  const filterList = (list) => (onlyExisting ? list.filter((item) => item.exists) : list);

  return {
    workspaceDir: resolvedWorkspace,
    homeDir,
    rules: filterList(rules),
    skills: filterList(skills),
    workflows: filterList(workflows),
    mcpConfigs: filterList(mcpConfigs),
    hooks: filterList(hooks),
    plugins: filterList(plugins),
    settings: filterList(settings),
  };
}
