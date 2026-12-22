/**
 * Context Window Analyzer, 10-Dimension Exact Apportionment, Startup Tax Auditor,
 * Top Context Hogs, Duplicate File Read Detector, and Orchestrator Split Analyzer.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, posix, relative, resolve } from 'node:path';
import { resolveEffectiveContextBudget, resolveModelInfo } from './models.mjs';
import { resolveWorkspaceCustomizationPaths } from './source-discovery.mjs';
import { classifyTool, extractFilePath } from './transcript-reader.mjs';

export const CONTEXT_DIMENSIONS = Object.freeze([
  'systemPrompt',
  'skills',
  'rules',
  'mcpTools',
  'files',
  'terminal',
  'web',
  'thinking',
  'assistant',
  'userMessages',
]);

export const DIMENSION_LABELS = Object.freeze({
  systemPrompt: 'System Prompt',
  skills: 'Skills',
  rules: 'Rules',
  mcpTools: 'MCP Tools',
  files: 'Files',
  terminal: 'Terminal',
  web: 'Web',
  thinking: 'Thinking',
  assistant: 'Assistant',
  userMessages: 'User Messages',
});

export const BYTES_PER_TOKEN_ESTIMATE = 4;

const DEFAULT_TOOLS_PER_MCP_SERVER = 6;
const DEFAULT_TOKENS_PER_MCP_TOOL = 200;
const SKILL_INDEX_FRAMING_BYTES = 32;
const DEFAULT_POST_COMPACT_BASELINE_FALLBACK = 12_000;

const STEP_TYPE_USER_INPUT = 14;
const STEP_TYPE_PLANNER_RESPONSE = 15;
const STEP_TYPE_CHECKPOINT = 23;
const STEP_TYPE_GENERIC = 132;

/**
 * Estimates tokens from a byte count using transparent `ceil(bytes / 4)` provenance.
 * @param {number} bytes
 * @returns {number}
 */
export function estimateTokensFromBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return 0;
  }
  return Math.ceil(bytes / BYTES_PER_TOKEN_ESTIMATE);
}

/**
 * Estimates tokens from UTF-8 text using transparent `ceil(utf8Bytes / 4)` provenance.
 * @param {string | null | undefined} text
 * @returns {number}
 */
export function estimateTokensFromText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0;
  }
  return estimateTokensFromBytes(Buffer.byteLength(text, 'utf8'));
}

/**
 * Mathematically exact Hamilton / Largest Remainder integer apportionment.
 * Guarantees `sum(output) === target` whenever `weights` is non-empty and `total >= 0`.
 * Handles fractional weights, zero totals, negative/NaN weights, and all-zero weight arrays safely.
 *
 * Accepts either a `number[]` (returns `number[]`) or a plain `Record<string, number>`
 * (returns `Record<string, number>`).
 *
 * @template {number[] | Record<string, number>} T
 * @param {T} weights
 * @param {number} total
 * @returns {T}
 */
export function largestRemainderAllocate(weights, total) {
  if (weights && !Array.isArray(weights) && typeof weights === 'object') {
    const keys = Object.keys(weights);
    const values = keys.map((k) => weights[k]);
    const allocated = largestRemainderAllocate(values, total);
    /** @type {Record<string, number>} */
    const out = {};
    for (let i = 0; i < keys.length; i++) {
      out[keys[i]] = allocated[i];
    }
    return /** @type {T} */ (out);
  }

  if (!Array.isArray(weights) || weights.length === 0) {
    return /** @type {T} */ ([]);
  }

  const target =
    typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.round(total) : 0;

  if (target === 0) {
    return /** @type {T} */ (new Array(weights.length).fill(0));
  }

  const sanitized = weights.map((w) =>
    typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 0,
  );
  let weightSum = 0;
  for (let i = 0; i < sanitized.length; i++) {
    weightSum += sanitized[i];
  }

  // All-zero weights with positive total: distribute uniformly so conservation holds deterministically.
  if (weightSum <= 0) {
    const base = Math.floor(target / sanitized.length);
    const rem = target - base * sanitized.length;
    const uniform = new Array(sanitized.length).fill(base);
    for (let i = 0; i < rem; i++) {
      uniform[i] += 1;
    }
    return /** @type {T} */ (uniform);
  }

  const allocations = new Array(sanitized.length).fill(0);
  const items = [];
  let allocatedSum = 0;

  for (let i = 0; i < sanitized.length; i++) {
    const w = sanitized[i];
    if (w <= 0) continue;
    const exact = (w / weightSum) * target;
    const floored = Math.floor(exact);
    allocations[i] = floored;
    allocatedSum += floored;
    items.push({ index: i, weight: w, remainder: exact - floored });
  }

  let diff = target - allocatedSum;

  if (diff > 0) {
    items.sort((a, b) => {
      if (b.remainder !== a.remainder) return b.remainder - a.remainder;
      if (b.weight !== a.weight) return b.weight - a.weight;
      return a.index - b.index;
    });
    for (let k = 0; k < diff; k++) {
      const entry = items[k % items.length];
      allocations[entry.index] += 1;
    }
  } else if (diff < 0) {
    // IEEE-754 safety guard if floor sum ever overshoots target
    items.sort((a, b) => {
      if (a.remainder !== b.remainder) return a.remainder - b.remainder;
      if (a.weight !== b.weight) return a.weight - b.weight;
      return b.index - a.index;
    });
    let surplus = -diff;
    for (let k = 0; k < items.length && surplus > 0; k++) {
      const idx = items[k].index;
      if (allocations[idx] > 0) {
        allocations[idx] -= 1;
        surplus -= 1;
      }
    }
  }

  return /** @type {T} */ (allocations);
}

// ---------------------------------------------------------------------------
// Privacy-safe path & YAML frontmatter helpers
// ---------------------------------------------------------------------------

function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

function safeStat(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeReadText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Formats a filesystem path without ever leaking the absolute home directory.
 * Uses workspace-relative path when inside `workspaceDir`, `~/...` when inside `homeDir`,
 * and falls back to basename otherwise.
 * @param {string} targetPath
 * @param {string | null} workspaceDir
 * @param {string | null} homeDir
 * @returns {string}
 */
function toPrivacySafeRelativePath(targetPath, workspaceDir, homeDir) {
  const absTarget = resolve(targetPath);

  if (workspaceDir) {
    const absWs = resolve(workspaceDir);
    const relWs = relative(absWs, absTarget);
    if (relWs === '') return '.';
    if (!relWs.startsWith('..') && !posix.isAbsolute(toPosixPath(relWs))) {
      return toPosixPath(relWs);
    }
  }

  if (homeDir) {
    const absHome = resolve(homeDir);
    const relHome = relative(absHome, absTarget);
    if (relHome === '') return '~';
    if (!relHome.startsWith('..') && !posix.isAbsolute(toPosixPath(relHome))) {
      return `~/${toPosixPath(relHome)}`;
    }
  }

  return basename(absTarget);
}

/**
 * Lightweight zero-dependency YAML frontmatter parser for `SKILL.md` and `rules/*.md`.
 * Supports single-line scalar values, quoted strings, and folded/literal multiline scalars.
 * @param {string} content
 * @returns {{ hasFrontmatter: boolean, fields: Record<string, string>, frontmatterRaw: string, body: string }}
 */
function parseYamlFrontmatter(content) {
  if (typeof content !== 'string') {
    return { hasFrontmatter: false, fields: {}, frontmatterRaw: '', body: '' };
  }

  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { hasFrontmatter: false, fields: {}, frontmatterRaw: '', body: normalized };
  }

  const endMatch = /\n---(?:\n|$)/.exec(normalized.slice(3));
  if (!endMatch) {
    return { hasFrontmatter: false, fields: {}, frontmatterRaw: '', body: normalized };
  }

  const fmEndIdx = 3 + endMatch.index;
  const frontmatterRaw = normalized.slice(4, fmEndIdx);
  const bodyStartIdx = fmEndIdx + endMatch[0].length;
  const body = normalized.slice(bodyStartIdx);

  /** @type {Record<string, string>} */
  const fields = {};
  const lines = frontmatterRaw.split('\n');
  let currentKey = null;
  let blockLines = [];

  const flushBlock = () => {
    if (currentKey !== null) {
      fields[currentKey] = blockLines.join(' ').trim();
      currentKey = null;
      blockLines = [];
    }
  };

  for (const line of lines) {
    if (currentKey !== null) {
      if (/^[ \t]+/.test(line) || line.trim() === '') {
        if (line.trim() !== '') blockLines.push(line.trim());
        continue;
      }
      flushBlock();
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) continue;

    const key = kvMatch[1].trim().toLowerCase();
    let rawVal = kvMatch[2].trim();

    if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
      currentKey = key;
      blockLines = [];
      continue;
    }

    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1);
    }

    fields[key] = rawVal;
  }

  flushBlock();

  return { hasFrontmatter: true, fields, frontmatterRaw, body };
}

/**
 * Determines whether a rule file is always-on based on its YAML frontmatter.
 * @param {Record<string, string>} fields
 * @returns {{ alwaysOn: boolean, trigger: string }}
 */
function classifyRuleTrigger(fields) {
  const triggerRaw = (fields.trigger ?? fields.activation ?? '').trim().toLowerCase();
  const alwaysApplyRaw = (fields.alwaysapply ?? fields.always_apply ?? '').trim().toLowerCase();

  if (alwaysApplyRaw === 'false') {
    return { alwaysOn: false, trigger: triggerRaw || 'conditional' };
  }
  if (alwaysApplyRaw === 'true') {
    return { alwaysOn: true, trigger: 'always_on' };
  }
  if (
    triggerRaw === 'model_decision' ||
    triggerRaw === 'manual' ||
    triggerRaw === 'glob' ||
    triggerRaw === 'on_demand' ||
    triggerRaw === 'conditional'
  ) {
    return { alwaysOn: false, trigger: triggerRaw };
  }
  if (triggerRaw === 'always_on' || triggerRaw === 'always' || triggerRaw === '') {
    return { alwaysOn: true, trigger: triggerRaw || 'always_on' };
  }
  return { alwaysOn: true, trigger: triggerRaw };
}

/**
 * Recursively collects markdown files inside a rules directory (bounded depth).
 * @param {string} dirPath
 * @param {number} [maxDepth]
 * @returns {string[]}
 */
function collectMarkdownFiles(dirPath, maxDepth = 3) {
  const out = [];
  const walk = (currentDir, depth) => {
    if (depth > maxDepth) return;
    const entries = safeReaddir(currentDir).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && /\.(?:md|mdc|txt)$/i.test(entry.name)) {
        out.push(fullPath);
      }
    }
  };
  walk(dirPath, 0);
  return out;
}

/**
 * Collects `SKILL.md` files under a skills directory (direct `skills/<name>/SKILL.md` or nested).
 * @param {string} skillsDir
 * @returns {string[]}
 */
function collectSkillFiles(skillsDir) {
  const out = [];
  const entries = safeReaddir(skillsDir).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(skillsDir, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const st = safeStat(fullPath);
      if (st?.isDirectory()) {
        const directSkill = join(fullPath, 'SKILL.md');
        if (safeStat(directSkill)?.isFile()) {
          out.push(directSkill);
        } else {
          // Fallback: check lowercase skill.md
          const lowerSkill = join(fullPath, 'skill.md');
          if (safeStat(lowerSkill)?.isFile()) {
            out.push(lowerSkill);
          }
        }
      } else if (st?.isFile() && /^skill\.md$/i.test(entry.name)) {
        out.push(fullPath);
      }
    } else if (entry.isFile() && /^skill\.md$/i.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * Audits Turn-0 baseline startup tax and on-demand customization footprint across
 * workspace and global Antigravity paths (`SKILL.md`, `rules/*.md`, `GEMINI.md`,
 * `AGENTS.md`, `mcp_config.json`).
 *
 * Never leaks absolute home directory paths in `relativePath` or `warnings`.
 *
 * @param {string | null | undefined} workspaceDir
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   dataDirs?: Array<string | { path: string, sourceKind?: 'cli' | 'desktop' | 'ide' | 'custom' }>,
 *   includeDefaults?: boolean,
 *   includeEnv?: boolean,
 *   includeGlobal?: boolean,
 * }} [options]
 */
export function auditStartupTax(workspaceDir, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const includeGlobal = safeOpts.includeGlobal !== false;
  const customPaths = resolveWorkspaceCustomizationPaths(workspaceDir, {
    ...safeOpts,
    onlyExisting: true,
  });

  const resolvedWs = customPaths.workspaceDir;
  const homeDir = customPaths.homeDir;

  const scannedFiles = new Set();
  const items = [];
  const warnings = [];

  const categories = {
    rules: 0,
    skillsIndex: 0,
    skillsFullBody: 0,
    mcpSchemas: 0,
    workspaceInstructions: 0,
  };

  let rulesOnDemandTokens = 0;

  const shouldIncludeScope = (scope) => includeGlobal || scope === 'workspace';

  // 1. Rules & Workspace Instruction Files (GEMINI.md, AGENTS.md, CLAUDE.md, rules/*.md)
  for (const entry of customPaths.rules) {
    if (!shouldIncludeScope(entry.scope)) continue;

    if (entry.kind === 'file') {
      const real = safeRealpath(entry.path);
      if (scannedFiles.has(real)) continue;
      const content = safeReadText(entry.path);
      if (content === null) continue;
      scannedFiles.add(real);

      const bytes = Buffer.byteLength(content, 'utf8');
      const estimatedTokens = estimateTokensFromBytes(bytes);
      const relPath = toPrivacySafeRelativePath(entry.path, resolvedWs, homeDir);
      const itemWarnings = [];

      if (estimatedTokens > 4_000) {
        const msg = `Large always-on instruction file ${relPath} (~${estimatedTokens} tokens)`;
        itemWarnings.push(msg);
        warnings.push(msg);
      }

      categories.workspaceInstructions += estimatedTokens;
      items.push({
        name: basename(entry.path),
        kind: 'workspace-instruction',
        scope: entry.scope,
        relativePath: relPath,
        bytes,
        estimatedTokens,
        alwaysOn: true,
        warnings: itemWarnings,
      });
    } else if (entry.kind === 'dir') {
      const ruleFiles = collectMarkdownFiles(entry.path);
      for (const filePath of ruleFiles) {
        const real = safeRealpath(filePath);
        if (scannedFiles.has(real)) continue;
        const content = safeReadText(filePath);
        if (content === null) continue;
        scannedFiles.add(real);

        const parsed = parseYamlFrontmatter(content);
        const { alwaysOn } = classifyRuleTrigger(parsed.fields);
        const bytes = Buffer.byteLength(content, 'utf8');
        const estimatedTokens = estimateTokensFromBytes(bytes);
        const relPath = toPrivacySafeRelativePath(filePath, resolvedWs, homeDir);
        const itemWarnings = [];

        if (alwaysOn && estimatedTokens > 2_000) {
          const msg = `Large always-on rule ${relPath} (~${estimatedTokens} tokens); consider trigger: model_decision`;
          itemWarnings.push(msg);
          warnings.push(msg);
        }

        if (alwaysOn) {
          categories.rules += estimatedTokens;
        } else {
          rulesOnDemandTokens += estimatedTokens;
        }

        items.push({
          name: parsed.fields.name || basename(filePath),
          kind: 'rule',
          scope: entry.scope,
          relativePath: relPath,
          bytes,
          estimatedTokens,
          alwaysOn,
          warnings: itemWarnings,
        });
      }
    }
  }

  // 2. Skills (SKILL.md -> Turn-0 always-on index tax vs on-demand full body)
  for (const entry of customPaths.skills) {
    if (!shouldIncludeScope(entry.scope)) continue;
    if (entry.kind !== 'dir') continue;

    const skillFiles = collectSkillFiles(entry.path);
    for (const filePath of skillFiles) {
      const real = safeRealpath(filePath);
      if (scannedFiles.has(real)) continue;
      const content = safeReadText(filePath);
      if (content === null) continue;
      scannedFiles.add(real);

      const relPath = toPrivacySafeRelativePath(filePath, resolvedWs, homeDir);
      const parsed = parseYamlFrontmatter(content);
      const fallbackName = basename(resolve(filePath, '..'));
      const skillName = parsed.fields.name || fallbackName;
      const description = parsed.fields.description || '';
      const itemWarnings = [];

      if (!parsed.hasFrontmatter) {
        const msg = `Skill ${relPath} is missing YAML frontmatter (name/description)`;
        itemWarnings.push(msg);
        warnings.push(msg);
      } else if (!description) {
        const msg = `Skill ${relPath} is missing frontmatter description`;
        itemWarnings.push(msg);
        warnings.push(msg);
      }

      if (description.length > 300) {
        const msg = `Skill ${skillName} has a verbose frontmatter description (${description.length} chars) inflating Turn-0 index tax`;
        itemWarnings.push(msg);
        warnings.push(msg);
      }

      const indexText = description ? `${skillName}: ${description}` : skillName;
      const indexBytes = Buffer.byteLength(indexText, 'utf8') + SKILL_INDEX_FRAMING_BYTES;
      const indexTokens = estimateTokensFromBytes(indexBytes);

      const bodyText = parsed.hasFrontmatter ? parsed.body.trim() : content.trim();
      const bodyBytes = Buffer.byteLength(bodyText, 'utf8');
      const bodyTokens = estimateTokensFromBytes(bodyBytes);

      categories.skillsIndex += indexTokens;
      categories.skillsFullBody += bodyTokens;

      items.push({
        name: skillName,
        kind: 'skill-index',
        scope: entry.scope,
        relativePath: relPath,
        bytes: indexBytes,
        estimatedTokens: indexTokens,
        alwaysOn: true,
        warnings: itemWarnings,
      });

      if (bodyBytes > 0) {
        items.push({
          name: skillName,
          kind: 'skill-body',
          scope: entry.scope,
          relativePath: relPath,
          bytes: bodyBytes,
          estimatedTokens: bodyTokens,
          alwaysOn: false,
          warnings: [],
        });
      }
    }
  }

  // 3. MCP Configurations (mcp_config.json / .mcp.json)
  let enabledMcpServerCount = 0;
  for (const entry of customPaths.mcpConfigs) {
    if (!shouldIncludeScope(entry.scope)) continue;
    if (entry.kind !== 'file') continue;

    const real = safeRealpath(entry.path);
    if (scannedFiles.has(real)) continue;
    const content = safeReadText(entry.path);
    if (content === null) continue;
    scannedFiles.add(real);

    const relPath = toPrivacySafeRelativePath(entry.path, resolvedWs, homeDir);
    let parsedJson = null;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      const msg = `Malformed JSON in MCP config ${relPath}`;
      warnings.push(msg);
      items.push({
        name: basename(entry.path),
        kind: 'mcp-config',
        scope: entry.scope,
        relativePath: relPath,
        bytes: Buffer.byteLength(content, 'utf8'),
        estimatedTokens: 0,
        alwaysOn: false,
        warnings: [msg],
      });
      continue;
    }

    const serversObj =
      parsedJson && typeof parsedJson === 'object'
        ? (parsedJson.mcpServers ?? parsedJson.servers ?? null)
        : null;

    if (!serversObj || typeof serversObj !== 'object' || Array.isArray(serversObj)) {
      continue;
    }

    for (const [serverName, serverCfg] of Object.entries(serversObj)) {
      if (!serverCfg || typeof serverCfg !== 'object') continue;
      const isDisabled = serverCfg.disabled === true || serverCfg.enabled === false;
      const serializedEntry = JSON.stringify(serverCfg);
      const entryBytes = Buffer.byteLength(serializedEntry, 'utf8');

      let estimatedTokens = 0;
      let estimatedTools = 0;
      const itemWarnings = [];

      if (!isDisabled) {
        enabledMcpServerCount++;
        if (Array.isArray(serverCfg.tools) && serverCfg.tools.length > 0) {
          estimatedTools = serverCfg.tools.length;
          const schemaBytes = Buffer.byteLength(JSON.stringify(serverCfg.tools), 'utf8');
          estimatedTokens = Math.max(
            estimateTokensFromBytes(schemaBytes),
            estimatedTools * DEFAULT_TOKENS_PER_MCP_TOOL,
          );
        } else {
          estimatedTools = DEFAULT_TOOLS_PER_MCP_SERVER;
          estimatedTokens = Math.max(
            estimateTokensFromBytes(entryBytes),
            estimatedTools * DEFAULT_TOKENS_PER_MCP_TOOL,
          );
        }
        categories.mcpSchemas += estimatedTokens;
      }

      items.push({
        name: serverName,
        kind: 'mcp-server',
        scope: entry.scope,
        relativePath: relPath,
        bytes: entryBytes,
        estimatedTokens,
        alwaysOn: !isDisabled,
        warnings: itemWarnings,
      });
    }
  }

  if (enabledMcpServerCount >= 5 || categories.mcpSchemas > 8_000) {
    warnings.push(
      `High MCP schema baseline (${enabledMcpServerCount} enabled servers, ~${categories.mcpSchemas} tokens)`,
    );
  }

  const totalBaselineTokens =
    categories.rules +
    categories.skillsIndex +
    categories.mcpSchemas +
    categories.workspaceInstructions;

  const totalOnDemandTokens = categories.skillsFullBody + rulesOnDemandTokens;

  if (totalBaselineTokens > 20_000) {
    warnings.push(`High Turn-0 startup tax (~${totalBaselineTokens} tokens always loaded)`);
  }

  return {
    workspaceDir: resolvedWs ? toPrivacySafeRelativePath(resolvedWs, null, homeDir) === basename(resolvedWs) ? resolvedWs : toPrivacySafeRelativePath(resolvedWs, null, homeDir) : null,
    totalBaselineTokens,
    totalOnDemandTokens,
    totalFilesScanned: scannedFiles.size,
    categories,
    items,
    warnings,
    estimationRule: `ceil(utf8Bytes / ${BYTES_PER_TOKEN_ESTIMATE})`,
  };
}

// ---------------------------------------------------------------------------
// Context Analysis Helpers
// ---------------------------------------------------------------------------

function roundPct(numerator, denominator) {
  if (!denominator || denominator <= 0 || !Number.isFinite(numerator)) return 0;
  return Number(((numerator / denominator) * 100).toFixed(2));
}

function getGenMaxStepIndex(gen, stepsByExecutionId) {
  if (Array.isArray(gen.stepIndices) && gen.stepIndices.length > 0) {
    let maxIdx = -1;
    for (const s of gen.stepIndices) {
      if (typeof s === 'number' && s > maxIdx) maxIdx = s;
    }
    if (maxIdx >= 0) return maxIdx;
  }
  if (gen.executionId && stepsByExecutionId.has(gen.executionId)) {
    return stepsByExecutionId.get(gen.executionId);
  }
  return typeof gen.idx === 'number' ? gen.idx : -1;
}

function resolveGenModel(gen) {
  return resolveModelInfo(gen.responseModel || gen.modelDisplayName || gen.modelEnum, {
    modelEnum: gen.modelEnum ?? undefined,
    responseModel: gen.responseModel ?? undefined,
    displayName: gen.modelDisplayName ?? undefined,
  });
}

function getLatestHostBreakdown(generations) {
  if (!Array.isArray(generations)) return null;
  for (let i = generations.length - 1; i >= 0; i--) {
    const cw = generations[i]?.contextWindow;
    if (cw && Array.isArray(cw.groups) && cw.groups.length > 0) {
      return cw;
    }
  }
  return null;
}

function classifyHostGroupName(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!lower) return 'chat';
  if (lower.includes('mcp')) return 'mcpTools';
  if (lower.includes('skill')) return 'skills';
  if (lower.includes('rule') || lower.includes('workflow') || lower.includes('instruction')) {
    return 'rules';
  }
  if (
    lower.includes('system') ||
    lower === 'tools' ||
    lower.includes('tool def') ||
    lower.includes('plugin')
  ) {
    return 'systemPrompt';
  }
  if (lower.includes('subagent')) return 'subagents';
  if (lower.includes('chat') || lower.includes('message') || lower.includes('conversation')) {
    return 'chat';
  }
  return 'chat';
}

function computeHostStaticTokens(groups) {
  let staticTotal = 0;
  for (const g of groups) {
    const bucket = classifyHostGroupName(g.name);
    if (
      bucket === 'systemPrompt' ||
      bucket === 'skills' ||
      bucket === 'rules' ||
      bucket === 'mcpTools'
    ) {
      staticTotal += Math.max(0, Number(g.numTokens) || 0);
    }
  }
  return staticTotal;
}

function safeParseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toolCategoryToDimension(category) {
  switch (category) {
    case 'file_read':
    case 'file_edit':
    case 'search':
      return 'files';
    case 'shell':
      return 'terminal';
    case 'web':
      return 'web';
    case 'mcp':
      return 'mcpTools';
    default:
      return 'assistant';
  }
}

function estimateEditCallChars(tc) {
  let payloadChars = 0;
  const args = tc.args;
  if (args && typeof args === 'object') {
    for (const key of ['Content', 'content', 'CodeContent', 'Replacement', 'ReplacementContent', 'replacement']) {
      if (typeof args[key] === 'string') payloadChars += args[key].length;
    }
    for (const listKey of ['Edits', 'edits', 'ReplacementChunks']) {
      if (Array.isArray(args[listKey])) {
        for (const item of args[listKey]) {
          if (item && typeof item === 'object') {
            if (typeof item.Replacement === 'string') payloadChars += item.Replacement.length;
            else if (typeof item.ReplacementContent === 'string') payloadChars += item.ReplacementContent.length;
            else if (typeof item.replacement === 'string') payloadChars += item.replacement.length;
          }
        }
      }
    }
  }
  return Math.max(payloadChars, tc.resultChars || 0);
}

function isSkillFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  return /(?:^|\/)skills\//i.test(filePath) || /(?:^|\/)SKILL\.md$/i.test(filePath);
}

/**
 * Computes raw dynamic weights across dimensions from transcript telemetry
 * (and/or DB steps / Chat Messages children when transcript is unavailable).
 */
function computeDynamicWeights({ dbData, transcriptData, hostGroups, afterStepIndex = -1 }) {
  /** @type {Record<string, number>} */
  const weights = {
    systemPrompt: 0,
    skills: 0,
    rules: 0,
    mcpTools: 0,
    files: 0,
    terminal: 0,
    web: 0,
    thinking: 0,
    assistant: 0,
    userMessages: 0,
  };

  if (transcriptData && Array.isArray(transcriptData.steps) && transcriptData.steps.length > 0) {
    for (const step of transcriptData.steps) {
      if (afterStepIndex >= 0 && step.stepIndex !== null && step.stepIndex <= afterStepIndex) {
        continue;
      }
      if (step.type === 'USER_INPUT') {
        weights.userMessages += estimateTokensFromText(step.content);
      } else if (step.type === 'SYSTEM_MESSAGE') {
        weights.systemPrompt += estimateTokensFromText(step.content);
      } else if (step.type === 'CHECKPOINT' || step.type === 'COMPACTION' || step.type === 'CONTEXT_COMPACTION') {
        weights.assistant += estimateTokensFromText(step.content);
      }
    }

    for (const turn of transcriptData.turns ?? []) {
      if (afterStepIndex >= 0 && turn.stepIndex !== null && turn.stepIndex <= afterStepIndex) {
        continue;
      }
      weights.thinking += estimateTokensFromBytes(turn.thinkingChars);
      weights.assistant += estimateTokensFromBytes(turn.responseChars);

      for (const tc of turn.toolCalls ?? []) {
        if (tc.category === 'file_read' && isSkillFilePath(tc.filePath)) {
          weights.skills += estimateTokensFromBytes(tc.resultChars);
          continue;
        }
        const chars =
          tc.category === 'file_edit'
            ? estimateEditCallChars(tc)
            : (tc.resultChars || 0) + (tc.command ? tc.command.length : 0);
        const dim = toolCategoryToDimension(tc.category);
        weights[dim] += estimateTokensFromBytes(chars);
      }
    }

    return weights;
  }

  // Fallback: DB-only dynamic attribution from Chat Messages children + DB steps
  const stepsByIdx = new Map();
  for (const s of dbData?.steps ?? []) {
    stepsByIdx.set(s.idx, s);
  }

  const chatGroups = (hostGroups ?? []).filter((g) => classifyHostGroupName(g.name) === 'chat');
  let usedHostChildren = false;

  for (const cg of chatGroups) {
    if (!Array.isArray(cg.children) || cg.children.length === 0) continue;
    for (const child of cg.children) {
      const tokens = Math.max(0, Number(child.numTokens) || 0);
      if (tokens <= 0) continue;
      const label = String(child.name ?? '');
      const idxMatch = /^(\d+)\s*:\s*(.*)$/.exec(label);
      const stepIdx = idxMatch ? Number.parseInt(idxMatch[1], 10) : null;
      const kindLabel = (idxMatch ? idxMatch[2] : label).toUpperCase();

      if (afterStepIndex >= 0 && stepIdx !== null && stepIdx <= afterStepIndex) {
        continue;
      }

      usedHostChildren = true;
      if (kindLabel.includes('USER_INPUT')) {
        weights.userMessages += tokens;
      } else if (kindLabel.includes('PLANNER_RESPONSE')) {
        const step = stepIdx !== null ? stepsByIdx.get(stepIdx) : null;
        const thinkLen = step?.plannerThinkingLen ?? 0;
        const respLen = step?.plannerResponseLen ?? 0;
        if (thinkLen > 0 && respLen > 0) {
          const thinkShare = thinkLen / (thinkLen + respLen);
          weights.thinking += tokens * thinkShare;
          weights.assistant += tokens * (1 - thinkShare);
        } else if (thinkLen > 0) {
          weights.thinking += tokens;
        } else {
          weights.assistant += tokens;
        }
      } else if (kindLabel.includes('GENERIC') || kindLabel.includes('TOOL')) {
        const step = stepIdx !== null ? stepsByIdx.get(stepIdx) : null;
        const toolName = step?.toolCall?.name ?? '';
        const cat = classifyTool(toolName);
        if (cat === 'file_read' && step?.toolCall?.argumentsJson) {
          const parsedArgs = safeParseJsonObject(step.toolCall.argumentsJson);
          const fp = extractFilePath(parsedArgs);
          if (isSkillFilePath(fp)) {
            weights.skills += tokens;
            continue;
          }
        }
        weights[toolCategoryToDimension(cat)] += tokens;
      } else {
        weights.assistant += tokens;
      }
    }
  }

  if (!usedHostChildren && Array.isArray(dbData?.steps)) {
    for (const step of dbData.steps) {
      if (afterStepIndex >= 0 && step.idx <= afterStepIndex) continue;
      if (step.stepType === STEP_TYPE_USER_INPUT) {
        weights.userMessages += 150;
      } else if (step.stepType === STEP_TYPE_PLANNER_RESPONSE) {
        weights.thinking += estimateTokensFromBytes(step.plannerThinkingLen);
        weights.assistant += Math.max(50, estimateTokensFromBytes(step.plannerResponseLen));
      } else if (step.stepType === STEP_TYPE_GENERIC && step.toolCall?.name) {
        const dim = toolCategoryToDimension(classifyTool(step.toolCall.name));
        weights[dim] += 250;
      }
    }
  }

  return weights;
}

/**
 * Computes the exact 10-dimension token breakdown such that `sum(10 dims) === usedTokens`.
 */
function buildTenDimensionBreakdown({
  usedTokens,
  effectiveBudgetTokens,
  hostGroups,
  dbData,
  transcriptData,
  startupTax,
  postCompactPending,
  latestCheckpointStepIdx,
  pendingSummaryTokens = 0,
}) {
  const afterStep = postCompactPending && latestCheckpointStepIdx >= 0 ? latestCheckpointStepIdx : -1;
  const dyn = computeDynamicWeights({
    dbData,
    transcriptData,
    hostGroups,
    afterStepIndex: afterStep,
  });

  if (postCompactPending && pendingSummaryTokens > 0) {
    dyn.assistant += pendingSummaryTokens;
  }

  const dynChatKeys = ['files', 'terminal', 'web', 'thinking', 'assistant', 'userMessages'];
  const dynChatSum = dynChatKeys.reduce((acc, k) => acc + dyn[k], 0);

  /** @type {Record<string, number>} */
  const rawWeights = {
    systemPrompt: 0,
    skills: 0,
    rules: 0,
    mcpTools: 0,
    files: 0,
    terminal: 0,
    web: 0,
    thinking: 0,
    assistant: 0,
    userMessages: 0,
  };

  if (Array.isArray(hostGroups) && hostGroups.length > 0) {
    let hostChatTotal = 0;
    let hostSubagentTotal = 0;

    for (const g of hostGroups) {
      const tokens = Math.max(0, Number(g.numTokens) || 0);
      const bucket = classifyHostGroupName(g.name);
      if (bucket === 'systemPrompt') rawWeights.systemPrompt += tokens;
      else if (bucket === 'skills') rawWeights.skills += tokens;
      else if (bucket === 'rules') rawWeights.rules += tokens;
      else if (bucket === 'mcpTools') rawWeights.mcpTools += tokens;
      else if (bucket === 'subagents') hostSubagentTotal += tokens;
      else hostChatTotal += tokens;
    }

    // Add dynamic skill loads / MCP tool results proportionally when present in transcript
    if (dyn.skills > 0 && rawWeights.skills === 0) rawWeights.skills = dyn.skills;
    if (dyn.mcpTools > 0 && rawWeights.mcpTools === 0) rawWeights.mcpTools = dyn.mcpTools;

    const staticSum =
      rawWeights.systemPrompt + rawWeights.skills + rawWeights.rules + rawWeights.mcpTools;
    const effectiveChatTarget = postCompactPending
      ? Math.max(0, usedTokens - staticSum)
      : hostChatTotal;

    if (dynChatSum > 0 && effectiveChatTarget > 0) {
      for (const k of dynChatKeys) {
        rawWeights[k] = (dyn[k] / dynChatSum) * effectiveChatTarget;
      }
    } else if (effectiveChatTarget > 0) {
      rawWeights.assistant += effectiveChatTarget;
    } else if (dynChatSum > 0) {
      for (const k of dynChatKeys) {
        rawWeights[k] = dyn[k];
      }
    }

    rawWeights.assistant += hostSubagentTotal;
  } else {
    // Transcript-only or DB without TokenBreakdown
    for (const k of CONTEXT_DIMENSIONS) {
      rawWeights[k] = dyn[k];
    }

    if (startupTax) {
      rawWeights.rules += startupTax.categories.rules + startupTax.categories.workspaceInstructions;
      rawWeights.skills += startupTax.categories.skillsIndex;
      rawWeights.mcpTools += startupTax.categories.mcpSchemas;
    }

    const accounted = CONTEXT_DIMENSIONS.reduce((acc, k) => acc + rawWeights[k], 0);
    if (usedTokens > accounted) {
      // Unattributed prefix tokens belong to hidden system prompt & built-in tool declarations
      rawWeights.systemPrompt += usedTokens - accounted;
    }
  }

  const orderedWeights = CONTEXT_DIMENSIONS.map((k) => rawWeights[k]);
  const allocated = largestRemainderAllocate(orderedWeights, usedTokens);

  /** @type {Record<string, number>} */
  const dimensionMap = {};
  const dimensions = CONTEXT_DIMENSIONS.map((key, idx) => {
    const tokens = allocated[idx];
    dimensionMap[key] = tokens;
    return {
      key,
      label: DIMENSION_LABELS[key],
      tokens,
      pctOfUsed: roundPct(tokens, usedTokens),
      pctOfBudget: roundPct(tokens, effectiveBudgetTokens),
    };
  });

  return { dimensions, dimensionMap };
}

/**
 * Extracts Top Context Hogs (top N concrete file reads, shell outputs, web fetches, MCP responses, edits).
 */
function computeTopHogs({ transcriptData, dbData, hostGroups, usedTokens, limit = 10 }) {
  const candidates = [];

  if (transcriptData && Array.isArray(transcriptData.turns) && transcriptData.turns.length > 0) {
    for (const turn of transcriptData.turns) {
      for (const tc of turn.toolCalls ?? []) {
        const chars =
          tc.category === 'file_edit'
            ? estimateEditCallChars(tc)
            : tc.resultChars || 0;
        const estimatedTokens = estimateTokensFromBytes(chars);
        if (estimatedTokens <= 0) continue;

        let target = tc.name;
        if (tc.filePath) {
          target = tc.filePath;
        } else if (tc.command) {
          target = tc.command.length > 96 ? `${tc.command.slice(0, 93)}...` : tc.command;
        } else if (tc.url) {
          target = tc.url;
        } else if (tc.args && typeof tc.args === 'object') {
          const candidateTarget =
            tc.args.Query ??
            tc.args.query ??
            tc.args.ToolName ??
            tc.args.toolName ??
            tc.args.ServerName ??
            tc.args.serverName ??
            null;
          if (typeof candidateTarget === 'string' && candidateTarget.trim()) {
            target = candidateTarget.trim();
          }
        }

        candidates.push({
          category: tc.category,
          toolName: tc.name,
          target,
          stepIndex: tc.resultStepIndex ?? turn.stepIndex ?? 0,
          turnIndex: turn.turnIndex,
          estimatedTokens,
        });
      }
    }
  } else if (dbData && Array.isArray(dbData.steps) && Array.isArray(hostGroups)) {
    const stepsByIdx = new Map();
    for (const s of dbData.steps) {
      stepsByIdx.set(s.idx, s);
    }

    for (const g of hostGroups) {
      if (classifyHostGroupName(g.name) !== 'chat') continue;
      for (const child of g.children ?? []) {
        const tokens = Math.max(0, Number(child.numTokens) || 0);
        if (tokens <= 0) continue;
        const idxMatch = /^(\d+)\s*:\s*(.*)$/.exec(String(child.name ?? ''));
        if (!idxMatch) continue;
        const stepIdx = Number.parseInt(idxMatch[1], 10);
        const step = stepsByIdx.get(stepIdx);
        if (!step || !step.toolCall?.name) continue;

        const args = safeParseJsonObject(step.toolCall.argumentsJson);
        const target =
          extractFilePath(args) ??
          (typeof args?.CommandLine === 'string' ? args.CommandLine.slice(0, 96) : null) ??
          (typeof args?.Url === 'string' ? args.Url : null) ??
          step.toolSummary ??
          step.toolCall.name;

        candidates.push({
          category: classifyTool(step.toolCall.name),
          toolName: step.toolCall.name,
          target,
          stepIndex: stepIdx,
          turnIndex: null,
          estimatedTokens: tokens,
        });
      }
    }
  }

  candidates.sort((a, b) => {
    if (b.estimatedTokens !== a.estimatedTokens) return b.estimatedTokens - a.estimatedTokens;
    return (a.stepIndex ?? 0) - (b.stepIndex ?? 0);
  });

  return candidates.slice(0, Math.max(0, limit)).map((item, idx) => ({
    rank: idx + 1,
    category: item.category,
    toolName: item.toolName,
    target: item.target,
    stepIndex: item.stepIndex,
    turnIndex: item.turnIndex,
    estimatedTokens: item.estimatedTokens,
    shareOfUsedPct: roundPct(item.estimatedTokens, usedTokens),
  }));
}

/**
 * Detects duplicate/redundant file reads across the session, resetting redundancy
 * whenever an edit occurs to the same file path between reads.
 */
function computeDuplicateReads({ transcriptData, dbData }) {
  /** @type {Array<{ kind: 'read' | 'edit', path: string, stepIndex: number, turnIndex: number | null, startLine: number | null, endLine: number | null, charLength: number, seq: number }>} */
  const events = [];
  let seq = 0;

  if (
    transcriptData &&
    ((Array.isArray(transcriptData.fileReads) && transcriptData.fileReads.length > 0) ||
      (Array.isArray(transcriptData.fileEdits) && transcriptData.fileEdits.length > 0))
  ) {
    for (const fr of transcriptData.fileReads ?? []) {
      const p = fr.normalizedPath ?? fr.filePath;
      if (!p) continue;
      events.push({
        kind: 'read',
        path: p,
        stepIndex: fr.resultStepIndex ?? fr.stepIndex ?? 0,
        turnIndex: fr.turnIndex ?? null,
        startLine: fr.startLine ?? null,
        endLine: fr.endLine ?? null,
        charLength: fr.charLength ?? 0,
        seq: seq++,
      });
    }
    for (const fe of transcriptData.fileEdits ?? []) {
      const p = fe.normalizedPath ?? fe.filePath;
      if (!p) continue;
      events.push({
        kind: 'edit',
        path: p,
        stepIndex: fe.resultStepIndex ?? fe.stepIndex ?? 0,
        turnIndex: fe.turnIndex ?? null,
        startLine: null,
        endLine: null,
        charLength: fe.charLength ?? 0,
        seq: seq++,
      });
    }
  } else if (dbData && Array.isArray(dbData.steps)) {
    for (const step of dbData.steps) {
      const tc = step.toolCall;
      if (!tc?.name) continue;
      const cat = classifyTool(tc.name);
      if (cat !== 'file_read' && cat !== 'file_edit') continue;
      const args = safeParseJsonObject(tc.argumentsJson);
      const p = extractFilePath(args);
      if (!p) continue;
      events.push({
        kind: cat === 'file_edit' ? 'edit' : 'read',
        path: p,
        stepIndex: step.idx,
        turnIndex: null,
        startLine: typeof args?.StartLine === 'number' ? args.StartLine : null,
        endLine: typeof args?.EndLine === 'number' ? args.EndLine : null,
        charLength: 0,
        seq: seq++,
      });
    }
  }

  events.sort((a, b) => {
    if (a.stepIndex !== b.stepIndex) return a.stepIndex - b.stepIndex;
    if ((a.turnIndex ?? -1) !== (b.turnIndex ?? -1)) return (a.turnIndex ?? -1) - (b.turnIndex ?? -1);
    return a.seq - b.seq;
  });

  /** @type {Map<string, { seenRanges: Array<{ start: number, end: number }>, readCount: number, redundantReads: number, estimatedWastedTokens: number, turnIndices: number[] }>} */
  const byFile = new Map();

  for (const ev of events) {
    let state = byFile.get(ev.path);
    if (!state) {
      state = {
        seenRanges: [],
        readCount: 0,
        redundantReads: 0,
        estimatedWastedTokens: 0,
        turnIndices: [],
      };
      byFile.set(ev.path, state);
    }

    if (ev.kind === 'edit') {
      // Editing a file invalidates prior cached reads of that file
      state.seenRanges = [];
      continue;
    }

    state.readCount += 1;
    if (ev.turnIndex !== null) {
      state.turnIndices.push(ev.turnIndex);
    }

    const curStart = ev.startLine ?? 1;
    const curEnd = ev.endLine ?? Number.POSITIVE_INFINITY;

    const overlapsPrior = state.seenRanges.some(
      (r) => r.start <= curEnd && curStart <= r.end,
    );

    if (overlapsPrior) {
      state.redundantReads += 1;
      state.estimatedWastedTokens += estimateTokensFromBytes(ev.charLength);
    } else {
      state.seenRanges.push({ start: curStart, end: curEnd });
    }
  }

  const files = [];
  let duplicateReadCount = 0;
  let wastedTokens = 0;

  for (const [filePath, st] of byFile.entries()) {
    if (st.redundantReads <= 0) continue;
    duplicateReadCount += st.redundantReads;
    wastedTokens += st.estimatedWastedTokens;
    files.push({
      path: filePath,
      readCount: st.readCount,
      redundantReads: st.redundantReads,
      estimatedWastedTokens: st.estimatedWastedTokens,
      turnIndices: st.turnIndices,
    });
  }

  files.sort((a, b) => {
    if (b.estimatedWastedTokens !== a.estimatedWastedTokens) {
      return b.estimatedWastedTokens - a.estimatedWastedTokens;
    }
    if (b.redundantReads !== a.redundantReads) return b.redundantReads - a.redundantReads;
    return a.path.localeCompare(b.path);
  });

  return {
    duplicateReadCount,
    wastedTokens,
    files,
  };
}

/**
 * Computes Orchestrator Planner vs Executor split metrics.
 */
function computeOrchestratorSplit({ dbData, modelInfo }) {
  const generations = Array.isArray(dbData?.generations) ? dbData.generations : [];
  const steps = Array.isArray(dbData?.steps) ? dbData.steps : [];

  const hasExecGen = generations.some((g) => g.isOrchestratorExecution === true);
  const hasDistinctPlanExec = generations.some(
    (g) =>
      g.plannerModelEnum != null &&
      g.executionModelEnum != null &&
      g.plannerModelEnum > 0 &&
      g.executionModelEnum > 0 &&
      g.plannerModelEnum !== g.executionModelEnum,
  );
  const anyOrchestratorModel =
    Boolean(modelInfo?.isOrchestrator) ||
    generations.some((g) => resolveGenModel(g).isOrchestrator);

  const isOrchestrator = hasExecGen || hasDistinctPlanExec || anyOrchestratorModel;

  const plannerGens = [];
  const executorGens = [];
  let inferredPlannerEnum = null;
  let inferredExecEnum = null;

  for (const g of generations) {
    if (g.plannerModelEnum && !inferredPlannerEnum) inferredPlannerEnum = g.plannerModelEnum;
    if (g.executionModelEnum && !inferredExecEnum) inferredExecEnum = g.executionModelEnum;
    if (g.isOrchestratorExecution) {
      executorGens.push(g);
    } else {
      plannerGens.push(g);
    }
  }

  // Count compactions per side using DB checkpoints attributed by model enum (defaulting to planner)
  let plannerCompactions = 0;
  let executorCompactions = 0;
  const execEnums = new Set(
    [inferredExecEnum, ...executorGens.map((g) => g.modelEnum)].filter((v) => v != null && v > 0),
  );

  for (const step of steps) {
    if (!step.checkpoint?.isCompaction) continue;
    const cpEnum = step.checkpoint.usage?.modelEnum ?? step.generatorModelEnum ?? null;
    if (isOrchestrator && cpEnum !== null && execEnums.has(cpEnum) && cpEnum !== inferredPlannerEnum) {
      executorCompactions += 1;
    } else {
      plannerCompactions += 1;
    }
  }

  const summarizeSide = (gens, fallbackEnum, compactions) => {
    let maxUsedTokens = 0;
    let latestUsedTokens = 0;
    let sideModel = null;

    for (const g of gens) {
      const used =
        g.usage && g.usage.totalPromptTokens > 0
          ? g.usage.totalPromptTokens
          : (g.contextWindow?.estimatedTokensUsed ?? 0);
      if (used > maxUsedTokens) maxUsedTokens = used;
      latestUsedTokens = used;
      sideModel = resolveGenModel(g).id;
    }

    if (!sideModel && fallbackEnum != null) {
      sideModel = resolveModelInfo(fallbackEnum).id;
    }

    return {
      model: sideModel,
      generations: gens.length,
      maxUsedTokens,
      latestUsedTokens,
      compactions,
    };
  };

  return {
    isOrchestrator,
    planner: summarizeSide(plannerGens, inferredPlannerEnum, plannerCompactions),
    executor: summarizeSide(executorGens, inferredExecEnum, executorCompactions),
  };
}

/**
 * Builds the chronological `turnTrajectory[]` array with compaction markers.
 */
function buildTurnTrajectory({ dbData, transcriptData, checkpointStepIndices }) {
  const sortedCheckpoints = [...checkpointStepIndices].sort((a, b) => a - b);

  const hasCheckpointBetween = (stepIdx, nextStepIdx) => {
    for (const cpIdx of sortedCheckpoints) {
      if (cpIdx > stepIdx && (nextStepIdx === null || cpIdx < nextStepIdx)) {
        return true;
      }
    }
    return false;
  };

  if (dbData && Array.isArray(dbData.generations) && dbData.generations.length > 0) {
    const stepsByIdx = new Map();
    const maxStepByExecId = new Map();
    for (const s of dbData.steps ?? []) {
      stepsByIdx.set(s.idx, s);
      if (s.executionId) {
        const prev = maxStepByExecId.get(s.executionId) ?? -1;
        if (s.idx > prev) maxStepByExecId.set(s.executionId, s.idx);
      }
    }

    const trTurnByStep = new Map();
    for (const t of transcriptData?.turns ?? []) {
      if (t.stepIndex !== null) trTurnByStep.set(t.stepIndex, t);
    }

    const rawPoints = dbData.generations.map((g, i) => {
      const stepIndex = getGenMaxStepIndex(g, maxStepByExecId);
      const dbStep = stepsByIdx.get(stepIndex);
      const trTurn = trTurnByStep.get(stepIndex);
      const timestampMs =
        dbStep?.createdAtMs ?? dbStep?.completedAtMs ?? trTurn?.timestampMs ?? null;
      const inputTokens = g.usage?.inputTokens ?? 0;
      const cacheReadTokens = g.usage?.cacheReadTokens ?? 0;
      const usedTokens =
        g.usage && g.usage.totalPromptTokens > 0
          ? g.usage.totalPromptTokens
          : (g.contextWindow?.estimatedTokensUsed ?? 0);
      const outputTokens = g.usage?.outputTokens ?? 0;
      const thinkingTokens = g.usage?.thinkingTokens ?? 0;
      const model = resolveGenModel(g).id;

      return {
        turnIndex: i,
        stepIndex,
        timestampMs,
        usedTokens,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        model,
        isCompactionAfter: false,
      };
    });

    for (let i = 0; i < rawPoints.length; i++) {
      const nextStepIdx = i + 1 < rawPoints.length ? rawPoints[i + 1].stepIndex : null;
      rawPoints[i].isCompactionAfter = hasCheckpointBetween(rawPoints[i].stepIndex, nextStepIdx);
    }

    return rawPoints;
  }

  if (transcriptData && Array.isArray(transcriptData.turns) && transcriptData.turns.length > 0) {
    const rawPoints = transcriptData.turns.map((t) => ({
      turnIndex: t.turnIndex,
      stepIndex: t.stepIndex ?? t.turnIndex,
      timestampMs: t.timestampMs ?? null,
      usedTokens: t.measuredContextTokens,
      inputTokens: t.inputTokens,
      cacheReadTokens: t.cacheReadTokens,
      outputTokens: t.outputTokens,
      thinkingTokens: estimateTokensFromBytes(t.thinkingChars),
      model: resolveModelInfo(t.model).id,
      isCompactionAfter: false,
    }));

    for (let i = 0; i < rawPoints.length; i++) {
      const nextStepIdx = i + 1 < rawPoints.length ? rawPoints[i + 1].stepIndex : null;
      rawPoints[i].isCompactionAfter = hasCheckpointBetween(rawPoints[i].stepIndex, nextStepIdx);
    }

    return rawPoints;
  }

  return [];
}

/**
 * Estimates post-checkpoint token accumulation for pending post-compact state.
 */
function estimatePostCheckpointStepTokens(checkpointStepIdx, dbData, transcriptData) {
  let tokens = 0;
  if (transcriptData && Array.isArray(transcriptData.steps)) {
    for (const s of transcriptData.steps) {
      if (s.stepIndex !== null && s.stepIndex > checkpointStepIdx) {
        tokens += estimateTokensFromText(s.content);
        tokens += estimateTokensFromText(s.thinking);
      }
    }
    return tokens;
  }

  if (dbData && Array.isArray(dbData.steps)) {
    for (const s of dbData.steps) {
      if (s.idx > checkpointStepIdx) {
        tokens += estimateTokensFromBytes(s.plannerThinkingLen);
        tokens += estimateTokensFromBytes(s.plannerResponseLen);
        if (s.stepType === STEP_TYPE_USER_INPUT) tokens += 120;
        if (s.stepType === STEP_TYPE_GENERIC && s.toolCall) tokens += 200;
      }
    }
  }
  return tokens;
}

/**
 * Merges authoritative SQLite conversation telemetry (`dbData`) with fine-grained
 * `transcript.jsonl` telemetry (`transcriptData`) to produce complete context analytics.
 *
 * Works cleanly when either `dbData` or `transcriptData` (or both) is null.
 *
 * @param {{
 *   dbData?: ReturnType<import('./sqlite-reader.mjs').readConversationDb> | null,
 *   transcriptData?: Awaited<ReturnType<import('./transcript-reader.mjs').readTranscript>> | null,
 *   workspaceDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   options?: Record<string, unknown>,
 * }} [params]
 */
export function analyzeContext({
  dbData = null,
  transcriptData = null,
  workspaceDir = null,
  env = process.env,
  options = {},
} = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const generations = Array.isArray(dbData?.generations) ? dbData.generations : [];
  const dbSteps = Array.isArray(dbData?.steps) ? dbData.steps : [];
  const trTurns = Array.isArray(transcriptData?.turns) ? transcriptData.turns : [];

  const stepsMaxByExecId = new Map();
  for (const s of dbSteps) {
    if (s.executionId) {
      const prev = stepsMaxByExecId.get(s.executionId) ?? -1;
      if (s.idx > prev) stepsMaxByExecId.set(s.executionId, s.idx);
    }
  }

  // 1. Locate latest measured generations / client estimates / transcript turns
  let lastMeasuredGen = null;
  let lastMeasuredGenMaxStepIdx = -1;
  let lastClientEstimateGen = null;
  let latestModelGen = null;
  let hostMaxContextTokens = null;

  for (const g of generations) {
    if (g.modelEnum != null || g.responseModel || g.modelDisplayName) {
      latestModelGen = g;
    }
    if (g.contextWindow?.maxContextTokens > 0) {
      hostMaxContextTokens = g.contextWindow.maxContextTokens;
    }
    if (g.usage && g.usage.totalPromptTokens > 0) {
      lastMeasuredGen = g;
      lastMeasuredGenMaxStepIdx = getGenMaxStepIndex(g, stepsMaxByExecId);
    }
    if (
      g.contextWindow &&
      (g.contextWindow.estimatedTokensUsed > 0 || g.contextWindow.breakdownTotalTokens > 0)
    ) {
      lastClientEstimateGen = g;
    }
  }

  let lastMeasuredTurn = null;
  let lastMeasuredTurnStepIdx = -1;
  let latestModelTurn = null;
  for (const t of trTurns) {
    if (t.model) latestModelTurn = t;
    if (t.isMeasured && t.measuredContextTokens > 0) {
      lastMeasuredTurn = t;
      lastMeasuredTurnStepIdx = t.stepIndex ?? t.turnIndex;
    }
  }

  // 2. Resolve model & effective context budget
  const budget = resolveEffectiveContextBudget({
    modelId: latestModelGen?.responseModel ?? latestModelTurn?.model ?? null,
    modelEnum: latestModelGen?.modelEnum ?? null,
    hostMaxContextTokens,
    env,
    hints: {
      responseModel: latestModelGen?.responseModel ?? undefined,
      displayName: latestModelGen?.modelDisplayName ?? undefined,
    },
  });

  // 3. Collect compaction checkpoints from DB & transcript
  const dbCheckpoints = dbSteps
    .filter((s) => s.checkpoint?.isCompaction || (s.stepType === STEP_TYPE_CHECKPOINT && s.checkpoint))
    .filter((s) => s.checkpoint?.isCompaction)
    .map((s) => ({
      stepIndex: s.idx,
      summaryChars: s.checkpoint.summaryLength ?? 0,
      summaryTokens:
        s.checkpoint.usage?.responseTokens ||
        s.checkpoint.usage?.outputTokens ||
        estimateTokensFromBytes(s.checkpoint.summaryLength ?? 0),
      timestampMs: s.completedAtMs ?? s.createdAtMs ?? null,
      source: 'db',
    }));

  const trCheckpoints = (transcriptData?.checkpoints ?? []).map((cp) => ({
    stepIndex: cp.stepIndex ?? -1,
    summaryChars: cp.summaryChars ?? 0,
    summaryTokens: cp.outputTokens || estimateTokensFromBytes(cp.summaryChars ?? 0),
    timestampMs: cp.timestampMs ?? null,
    source: 'transcript',
  }));

  const latestDbCp =
    dbCheckpoints.length > 0
      ? dbCheckpoints.reduce((best, c) => (c.stepIndex > best.stepIndex ? c : best))
      : null;
  const latestTrCp =
    trCheckpoints.length > 0
      ? trCheckpoints.reduce((best, c) => (c.stepIndex > best.stepIndex ? c : best))
      : null;

  const checkpointStepIndices = new Set([
    ...dbCheckpoints.map((c) => c.stepIndex),
    ...trCheckpoints.map((c) => c.stepIndex).filter((i) => i >= 0),
  ]);

  // 4. Detect Post-Compact Pending state
  const dbPending = Boolean(latestDbCp && latestDbCp.stepIndex > lastMeasuredGenMaxStepIdx);
  const trPending = Boolean(latestTrCp && latestTrCp.stepIndex > lastMeasuredTurnStepIdx);

  let postCompactPending = false;
  let activePendingCheckpoint = null;

  if (dbData && !transcriptData) {
    if (dbPending) {
      postCompactPending = true;
      activePendingCheckpoint = latestDbCp;
    }
  } else if (!dbData && transcriptData) {
    if (trPending) {
      postCompactPending = true;
      activePendingCheckpoint = latestTrCp;
    }
  } else if (dbData && transcriptData) {
    const dbCpAfterAllMeasured = Boolean(
      latestDbCp && latestDbCp.stepIndex > Math.max(lastMeasuredGenMaxStepIdx, lastMeasuredTurnStepIdx),
    );
    const trCpAfterAllMeasured = Boolean(
      latestTrCp && latestTrCp.stepIndex > Math.max(lastMeasuredGenMaxStepIdx, lastMeasuredTurnStepIdx),
    );
    if (dbPending && trPending) {
      postCompactPending = true;
      activePendingCheckpoint =
        latestDbCp.stepIndex >= latestTrCp.stepIndex ? latestDbCp : latestTrCp;
    } else if (dbCpAfterAllMeasured) {
      postCompactPending = true;
      activePendingCheckpoint = latestDbCp;
    } else if (trCpAfterAllMeasured) {
      postCompactPending = true;
      activePendingCheckpoint = latestTrCp;
    }
  }

  // 5. Optional Startup Tax Audit
  const startupTax =
    typeof workspaceDir === 'string' && workspaceDir.trim()
      ? auditStartupTax(workspaceDir, { ...safeOpts, env })
      : null;

  // 6. Determine authoritative `usedTokens` and `dataSource`
  const latestBreakdownCw = getLatestHostBreakdown(generations);
  const hostBreakdownGroups = latestBreakdownCw?.groups ?? [];

  let usedTokens = 0;
  /** @type {'provider-usage' | 'post-compact-estimate' | 'client-estimate' | 'transcript' | 'empty'} */
  let dataSource = 'empty';

  if (postCompactPending && activePendingCheckpoint) {
    const hostStatic = computeHostStaticTokens(hostBreakdownGroups);
    const baselineTokens =
      hostStatic > 0
        ? hostStatic
        : startupTax && startupTax.totalBaselineTokens > 0
          ? startupTax.totalBaselineTokens
          : DEFAULT_POST_COMPACT_BASELINE_FALLBACK;
    const summaryTokens = activePendingCheckpoint.summaryTokens;
    const postStepsTokens = estimatePostCheckpointStepTokens(
      activePendingCheckpoint.stepIndex,
      dbData,
      transcriptData,
    );
    usedTokens = Math.max(0, Math.round(baselineTokens + summaryTokens + postStepsTokens));
    dataSource = 'post-compact-estimate';
  } else if (lastMeasuredGen) {
    usedTokens = lastMeasuredGen.usage.totalPromptTokens;
    dataSource = 'provider-usage';
  } else if (lastClientEstimateGen) {
    usedTokens =
      lastClientEstimateGen.contextWindow.estimatedTokensUsed ||
      lastClientEstimateGen.contextWindow.breakdownTotalTokens;
    dataSource = 'client-estimate';
  } else if (lastMeasuredTurn) {
    usedTokens = lastMeasuredTurn.measuredContextTokens;
    dataSource = 'transcript';
  } else if (transcriptData && Array.isArray(transcriptData.steps) && transcriptData.steps.length > 0) {
    const dyn = computeDynamicWeights({ dbData: null, transcriptData, hostGroups: [] });
    const est = Math.round(CONTEXT_DIMENSIONS.reduce((acc, k) => acc + dyn[k], 0));
    if (est > 0) {
      usedTokens = est;
      dataSource = 'transcript';
    }
  }

  // 7. Exact budget arithmetic invariants
  const { physicalWindowTokens, autoCompactTokens, effectiveBudgetTokens, budgetSource, modelInfo } =
    budget;
  const freeSpaceTokens = Math.max(0, effectiveBudgetTokens - usedTokens);
  const overflowTokens = Math.max(0, usedTokens - effectiveBudgetTokens);
  const usedPct = roundPct(usedTokens, effectiveBudgetTokens);
  const remainingPct = roundPct(freeSpaceTokens, effectiveBudgetTokens);
  const physicalUsedPct = roundPct(usedTokens, physicalWindowTokens);

  // 8. 10-Dimension Exact Breakdown
  const { dimensions, dimensionMap } = buildTenDimensionBreakdown({
    usedTokens,
    effectiveBudgetTokens,
    hostGroups: hostBreakdownGroups,
    dbData,
    transcriptData,
    startupTax,
    postCompactPending,
    latestCheckpointStepIdx: activePendingCheckpoint?.stepIndex ?? -1,
    pendingSummaryTokens: postCompactPending ? (activePendingCheckpoint?.summaryTokens ?? 0) : 0,
  });

  // 9. Top Context Hogs, Duplicate Reads, Orchestrator Split, Turn Trajectory
  const topHogs = computeTopHogs({
    transcriptData,
    dbData,
    hostGroups: hostBreakdownGroups,
    usedTokens,
    limit: typeof safeOpts.topHogsLimit === 'number' ? safeOpts.topHogsLimit : 10,
  });

  const duplicateReads = computeDuplicateReads({ transcriptData, dbData });
  const orchestrator = computeOrchestratorSplit({ dbData, modelInfo });
  const turnTrajectory = buildTurnTrajectory({
    dbData,
    transcriptData,
    checkpointStepIndices,
  });

  return {
    usedTokens,
    physicalWindowTokens,
    autoCompactTokens,
    effectiveBudgetTokens,
    freeSpaceTokens,
    overflowTokens,
    usedPct,
    remainingPct,
    physicalUsedPct,
    dataSource,
    budgetSource,
    postCompactPending,
    modelInfo,
    dimensions,
    dimensionMap,
    hostBreakdownGroups,
    topHogs,
    duplicateReads,
    orchestrator,
    turnTrajectory,
    startupTax,
    estimationRule: `ceil(utf8Bytes / ${BYTES_PER_TOKEN_ESTIMATE})`,
  };
}
