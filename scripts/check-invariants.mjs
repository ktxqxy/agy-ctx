#!/usr/bin/env node
/**
 * @fileoverview Hard static invariant gate for `agy-ctx`.
 *
 * Enforces 6 non-negotiable architectural, manifest, privacy, security, and syntax
 * invariants using ONLY Node.js built-ins:
 *   1. `zero-runtime-deps`       — `package.json` integrity, zero dependencies, executable bin
 *   2. `no-third-party-imports`  — only `node:*`, relative `./`/`../`, or host `'sidecar_sdk'` in server.mjs
 *   3. `no-circular-imports`     — directed local ESM import graph has zero cycles (DFS)
 *   4. `manifest-and-components` — `plugin.json`, `sidecar.json`, `hooks.json`, `skills/<name>/SKILL.md`, no stray root AGENTS/GEMINI
 *   5. `privacy-and-security`    — zero hardcoded home paths, personal emails, secret tokens, invasive patterns, or unsafe frontend sinks/URLs
 *   6. `syntax-check`            — `node --check` passes on every JS/MJS file in bin/, src/, sidecars/, scripts/
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(THIS_DIR, '..');

const MIN_NODE_SEMVER = Object.freeze([22, 13, 0]);
const CODE_DIRS = Object.freeze(['bin', 'src', 'sidecars', 'scripts']);
const IMPORT_SCAN_DIRS = Object.freeze(['bin', 'src', 'sidecars', 'scripts', 'tests']);

const ALLOWED_FRONTEND_URLS = new Set(['http://www.w3.org/2000/svg']);
const SANCTIONED_HOST_IMPORTS = Object.freeze({
  'sidecars/monitor/server.mjs': new Set(['sidecar_sdk']),
});

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
  'tmp',
  '.agy-ctx-cache',
]);

const TEXT_EXTENSIONS = new Set([
  '.mjs',
  '.js',
  '.cjs',
  '.json',
  '.md',
  '.txt',
  '.yml',
  '.yaml',
  '.sh',
  '.ps1',
  '.html',
  '.css',
  '.svg',
]);

const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.sh', '.ps1', '.yml', '.yaml']);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '!',
  '=',
  '+',
  '-',
  '*',
  '%',
  '&',
  '|',
  '^',
  '~',
  '<',
  '>',
]);

/**
 * Converts a path to POSIX forward slashes relative to `repoRoot`.
 * @param {string} repoRoot
 * @param {string} absPath
 * @returns {string}
 */
function toRelPosix(repoRoot, absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * Computes 1-based line number for a character offset in `text`.
 * @param {string} text
 * @param {number} index
 * @returns {number}
 */
function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Parses `[major, minor, patch]` from a semver string or range like `>=22.13.0`.
 * @param {string} raw
 * @returns {[number, number, number] | null}
 */
function parseMinSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) return null;
  return [
    Number.parseInt(m[1], 10),
    Number.parseInt(m[2], 10),
    m[3] ? Number.parseInt(m[3], 10) : 0,
  ];
}

/**
 * Compares two semver tuples (`>= 0` if `a >= b`).
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 */
function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Recursively lists files matching a predicate under `startDir`.
 * @param {string} startDir
 * @param {(absPath: string, name: string) => boolean} predicate
 * @returns {string[]}
 */
function walkFiles(startDir, predicate) {
  const results = [];
  if (!fs.existsSync(startDir)) return results;

  const visit = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        visit(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const abs = path.join(dir, entry.name);
        if (predicate(abs, entry.name)) {
          results.push(abs);
        }
      }
    }
  };

  visit(startDir);
  return results;
}

/**
 * Lists all `.mjs` and `.js` files across a list of top-level repo subdirectories.
 * @param {string} repoRoot
 * @param {readonly string[]} dirs
 * @returns {string[]}
 */
function collectJsFiles(repoRoot, dirs) {
  const files = [];
  for (const dir of dirs) {
    const absDir = path.join(repoRoot, dir);
    const found = walkFiles(absDir, (_abs, name) => name.endsWith('.mjs') || name.endsWith('.js'));
    files.push(...found);
  }
  files.sort();
  return files;
}

/**
 * Tokenizes JS/ESM source cleanly (handling comments, strings, template literals, and regex
 * literals) so import extraction and comment stripping never misfire on comments or regexes.
 *
 * @param {string} source
 * @returns {{
 *   tokens: Array<{ type: 'ident' | 'string' | 'punct', value: string, line: number }>,
 *   codeWithoutComments: string,
 * }}
 */
function lexJsSource(source) {
  const tokens = [];
  const outChars = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let prevToken = null;
  const braceDepthStack = [];

  const pushToken = (type, value, tokLine) => {
    const tok = { type, value, line: tokLine };
    tokens.push(tok);
    prevToken = tok;
  };

  const canStartRegex = () => {
    if (!prevToken) return true;
    if (prevToken.type === 'ident' && REGEX_PRECEDING_KEYWORDS.has(prevToken.value)) return true;
    if (prevToken.type === 'punct' && REGEX_PRECEDING_PUNCTS.has(prevToken.value)) return true;
    return false;
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Hashbang at file start
    if (i === 0 && ch === '#' && next === '!') {
      while (i < len && source[i] !== '\n') {
        outChars.push(' ');
        i += 1;
      }
      continue;
    }

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (ch === '\n') line += 1;
      outChars.push(ch);
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      outChars.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        outChars.push(' ');
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      outChars.push(' ', ' ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          outChars.push(' ', ' ');
          i += 2;
          break;
        }
        if (source[i] === '\n') {
          line += 1;
          outChars.push('\n');
        } else {
          outChars.push(' ');
        }
        i += 1;
      }
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      const startLine = line;
      outChars.push(ch);
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const c = source[i];
        outChars.push(c);
        if (c === '\n') {
          line += 1;
          i += 1;
          break;
        }
        if (c === '\\' && i + 1 < len) {
          outChars.push(source[i + 1]);
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === '[') inCharClass = true;
        else if (c === ']') inCharClass = false;
        else if (c === '/' && !inCharClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) {
            outChars.push(source[i]);
            i += 1;
          }
          break;
        }
        i += 1;
      }
      pushToken('punct', '/re/', startLine);
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let strVal = '';
      outChars.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i];
        outChars.push(c);
        if (c === '\\' && i + 1 < len) {
          const esc = source[i + 1];
          outChars.push(esc);
          if (esc === '\n') line += 1;
          strVal += esc;
          i += 2;
          continue;
        }
        if (c === '\n') line += 1;
        if (c === quote) {
          i += 1;
          break;
        }
        strVal += c;
        i += 1;
      }
      pushToken('string', strVal, startLine);
      continue;
    }

    // Template literal
    if (ch === '`') {
      const startLine = line;
      let tplVal = '';
      let hasExpr = false;
      outChars.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          outChars.push(c, source[i + 1]);
          if (source[i + 1] === '\n') line += 1;
          tplVal += source[i + 1];
          i += 2;
          continue;
        }
        if (c === '$' && source[i + 1] === '{') {
          hasExpr = true;
          outChars.push('$', '{');
          i += 2;
          braceDepthStack.push(1);
          pushToken('punct', '${', line);
          break;
        }
        outChars.push(c);
        if (c === '\n') line += 1;
        if (c === '`') {
          i += 1;
          break;
        }
        tplVal += c;
        i += 1;
      }
      if (!hasExpr) {
        pushToken('string', tplVal, startLine);
      }
      continue;
    }

    // Close of template expression `${ ... }` -> resume template tail
    if (ch === '}' && braceDepthStack.length > 0) {
      const top = braceDepthStack[braceDepthStack.length - 1];
      if (top === 1) {
        braceDepthStack.pop();
        outChars.push('}');
        pushToken('punct', '}', line);
        i += 1;
        // Consume remainder of template literal until next `${` or closing `` ` ``
        while (i < len) {
          const c = source[i];
          if (c === '\\' && i + 1 < len) {
            outChars.push(c, source[i + 1]);
            if (source[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (c === '$' && source[i + 1] === '{') {
            outChars.push('$', '{');
            i += 2;
            braceDepthStack.push(1);
            pushToken('punct', '${', line);
            break;
          }
          outChars.push(c);
          if (c === '\n') line += 1;
          i += 1;
          if (c === '`') break;
        }
        continue;
      }
      braceDepthStack[braceDepthStack.length - 1] = top - 1;
      outChars.push(ch);
      pushToken('punct', ch, line);
      i += 1;
      continue;
    }

    if (ch === '{' && braceDepthStack.length > 0) {
      braceDepthStack[braceDepthStack.length - 1] += 1;
      outChars.push(ch);
      pushToken('punct', ch, line);
      i += 1;
      continue;
    }

    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        outChars.push(source[i]);
        i += 1;
      }
      pushToken('ident', source.slice(start, i), startLine);
      continue;
    }

    // Number literal (keep out of identifier stream)
    if (/[0-9]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && /[0-9a-fA-FxXoObBn._]/.test(source[i])) {
        outChars.push(source[i]);
        i += 1;
      }
      pushToken('punct', source.slice(start, i), startLine);
      continue;
    }

    // Single punctuation char
    outChars.push(ch);
    pushToken('punct', ch, line);
    i += 1;
  }

  return { tokens, codeWithoutComments: outChars.join('') };
}

/**
 * Extracts all static (`import ... from`, `import '...'`, `export ... from`) and dynamic
 * (`import('...')`) ESM import specifiers from a JS/MJS source string.
 *
 * @param {string} source
 * @returns {Array<{ specifier: string, kind: 'static' | 'dynamic', line: number }>}
 */
function extractImports(source) {
  const { tokens } = lexJsSource(source);
  const imports = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;

    // Ignore property accesses like `obj.import` or `obj.export`
    if (prev && prev.type === 'punct' && prev.value === '.') continue;

    if (tok.type === 'ident' && tok.value === 'import') {
      if (!next) continue;

      // Ignore `import.meta`
      if (next.type === 'punct' && next.value === '.') continue;

      // Dynamic `import(...)`
      if (next.type === 'punct' && next.value === '(') {
        const argTok = tokens[i + 2];
        if (argTok && argTok.type === 'string') {
          imports.push({ specifier: argTok.value, kind: 'dynamic', line: tok.line });
        }
        continue;
      }

      // Side-effect static `import './foo.mjs'`
      if (next.type === 'string') {
        imports.push({ specifier: next.value, kind: 'static', line: tok.line });
        continue;
      }

      // Static `import ... from './foo.mjs'`
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j].type === 'punct' && tokens[j].value === ';') break;
        if (
          tokens[j].type === 'ident' &&
          tokens[j].value === 'from' &&
          tokens[j + 1]?.type === 'string'
        ) {
          imports.push({ specifier: tokens[j + 1].value, kind: 'static', line: tokens[j + 1].line });
          i = j + 1;
          break;
        }
      }
      continue;
    }

    // Re-export: `export * from '...'` or `export { a, b } from '...'`
    if (tok.type === 'ident' && tok.value === 'export') {
      if (!next) continue;
      if (next.type === 'punct' && (next.value === '*' || next.value === '{')) {
        let braceDepth = 0;
        for (let j = i + 1; j < tokens.length; j++) {
          const t = tokens[j];
          if (t.type === 'punct' && t.value === '{') braceDepth += 1;
          else if (t.type === 'punct' && t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (braceDepth === 0 && t.type === 'punct' && t.value === ';') break;
          else if (
            braceDepth === 0 &&
            t.type === 'ident' &&
            t.value === 'from' &&
            tokens[j + 1]?.type === 'string'
          ) {
            imports.push({ specifier: tokens[j + 1].value, kind: 'static', line: tokens[j + 1].line });
            i = j + 1;
            break;
          }
          // Stop if this is a normal `export` declaration without `from`
          if (braceDepth === 0 && t.type === 'ident' && (t.value === 'function' || t.value === 'const' || t.value === 'let' || t.value === 'class' || t.value === 'default' || t.value === 'async')) {
            break;
          }
        }
      }
    }
  }

  return imports;
}

/**
 * Strips `#` shell/PowerShell/YAML comments while preserving newlines.
 * @param {string} source
 * @returns {string}
 */
function stripHashComments(source) {
  return source
    .split('\n')
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '\\' && inDouble) {
          i += 1;
          continue;
        }
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === '#' && !inSingle && !inDouble) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

/**
 * Parses YAML frontmatter (`--- ... ---`) from a `SKILL.md` file.
 * Supports single-line scalar values and folded/literal multiline block scalars (`>`, `>-`, `|`, `|-`).
 *
 * @param {string} content
 * @returns {{ ok: boolean, fields: Record<string, string>, error?: string }}
 */
function parseSkillFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { ok: false, fields: {}, error: 'Missing opening YAML frontmatter delimiter (---)' };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { ok: false, fields: {}, error: 'Missing closing YAML frontmatter delimiter (---)' };
  }

  const block = normalized.slice(4, endIdx);
  const lines = block.split('\n');
  const fields = {};
  let currentBlockKey = null;
  let blockLines = [];

  const flushBlock = () => {
    if (currentBlockKey !== null) {
      fields[currentBlockKey] = blockLines.join(' ').trim();
      currentBlockKey = null;
      blockLines = [];
    }
  };

  for (const rawLine of lines) {
    if (currentBlockKey !== null) {
      if (/^[ \t]+/.test(rawLine)) {
        blockLines.push(rawLine.trim());
        continue;
      }
      if (rawLine.trim() === '') {
        continue;
      }
      flushBlock();
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!kv) {
      return { ok: false, fields, error: `Invalid YAML frontmatter line: "${rawLine}"` };
    }
    const key = kv[1];
    const val = kv[2].trim();
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      currentBlockKey = key;
      blockLines = [];
    } else {
      fields[key] = val.replace(/^["']|["']$/g, '').trim();
    }
  }
  flushBlock();

  return { ok: true, fields };
}

// ---------------------------------------------------------------------------
// Individual Invariant Checks
// ---------------------------------------------------------------------------

/**
 * Check 1: `zero-runtime-deps`
 */
function checkZeroRuntimeDeps(repoRoot) {
  const violations = [];
  const pkgPath = path.join(repoRoot, 'package.json');

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return {
      id: 'zero-runtime-deps',
      status: 'fail',
      detail: 'Unable to parse package.json',
      violations: [{ file: 'package.json', message: err instanceof Error ? err.message : String(err) }],
    };
  }

  if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) {
    violations.push({ file: 'package.json', message: '"dependencies" must be an empty object {}' });
  } else if (Object.keys(pkg.dependencies).length > 0) {
    violations.push({
      file: 'package.json',
      message: `Found forbidden runtime dependencies: ${Object.keys(pkg.dependencies).join(', ')}`,
    });
  }

  if (pkg.type !== 'module') {
    violations.push({ file: 'package.json', message: `Expected "type": "module", got "${pkg.type}"` });
  }

  const nodeRange = pkg?.engines?.node;
  const parsedMin = parseMinSemver(nodeRange);
  if (!parsedMin || compareSemver(parsedMin, MIN_NODE_SEMVER) < 0) {
    violations.push({
      file: 'package.json',
      message: `Expected engines.node >= 22.13.0, got "${nodeRange ?? 'missing'}"`,
    });
  }

  const binRel = pkg?.bin?.['agy-ctx'];
  if (typeof binRel !== 'string' || !binRel.trim()) {
    violations.push({ file: 'package.json', message: 'Missing bin["agy-ctx"] entry' });
  } else {
    const binAbs = path.resolve(repoRoot, binRel);
    if (!fs.existsSync(binAbs)) {
      violations.push({ file: binRel, message: 'bin["agy-ctx"] target file does not exist' });
    } else {
      const st = fs.statSync(binAbs);
      if (process.platform !== 'win32' && (st.mode & 0o111) === 0) {
        violations.push({ file: binRel, message: 'bin["agy-ctx"] file is not executable (missing +x)' });
      }
      const firstLine = fs.readFileSync(binAbs, 'utf8').split(/\r?\n/, 1)[0];
      if (!firstLine.startsWith('#!/usr/bin/env node')) {
        violations.push({ file: binRel, message: 'bin["agy-ctx"] missing #!/usr/bin/env node shebang' });
      }
    }
  }

  return {
    id: 'zero-runtime-deps',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? `dependencies={}, type=module, engines.node="${nodeRange}", bin["agy-ctx"] verified`
        : `${violations.length} package.json invariant violation(s)`,
    violations,
  };
}

/**
 * Check 2: `no-third-party-imports`
 */
function checkNoThirdPartyImports(repoRoot) {
  const violations = [];
  const jsFiles = collectJsFiles(repoRoot, IMPORT_SCAN_DIRS);
  let totalImportsChecked = 0;

  for (const absFile of jsFiles) {
    const rel = toRelPosix(repoRoot, absFile);
    const source = fs.readFileSync(absFile, 'utf8');
    const imports = extractImports(source);

    for (const imp of imports) {
      totalImportsChecked += 1;
      const spec = imp.specifier;
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) continue;

      const allowedHostSet = SANCTIONED_HOST_IMPORTS[rel];
      if (allowedHostSet && imp.kind === 'dynamic' && allowedHostSet.has(spec)) {
        continue;
      }

      violations.push({
        file: rel,
        line: imp.line,
        message: `Disallowed ${imp.kind} import specifier "${spec}" (only node:* or relative paths permitted)`,
      });
    }
  }

  return {
    id: 'no-third-party-imports',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? `Verified ${totalImportsChecked} import(s) across ${jsFiles.length} JS/MJS files`
        : `Found ${violations.length} disallowed import(s)`,
    violations,
  };
}

/**
 * Check 3: `no-circular-imports`
 */
function checkNoCircularImports(repoRoot) {
  const violations = [];
  const jsFiles = collectJsFiles(repoRoot, CODE_DIRS);
  const graph = new Map();

  for (const absFile of jsFiles) {
    const rel = toRelPosix(repoRoot, absFile);
    const source = fs.readFileSync(absFile, 'utf8');
    const imports = extractImports(source);
    const deps = [];

    for (const imp of imports) {
      if (!imp.specifier.startsWith('./') && !imp.specifier.startsWith('../')) continue;
      const targetAbs = path.resolve(path.dirname(absFile), imp.specifier);
      const targetRel = toRelPosix(repoRoot, targetAbs);

      if (!fs.existsSync(targetAbs)) {
        violations.push({
          file: rel,
          line: imp.line,
          message: `Unresolved relative import "${imp.specifier}" -> ${targetRel}`,
        });
        continue;
      }
      deps.push(targetRel);
    }

    graph.set(rel, deps);
  }

  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = done)
  const color = new Map();
  const stack = [];
  const reportedCycles = new Set();

  const dfs = (node) => {
    color.set(node, 1);
    stack.push(node);

    const neighbors = graph.get(node) ?? [];
    for (const next of neighbors) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(next);
        const cyclePath = [...stack.slice(cycleStart), next].join(' -> ');
        if (!reportedCycles.has(cyclePath)) {
          reportedCycles.add(cyclePath);
          violations.push({
            file: node,
            message: `Circular ESM import cycle detected: ${cyclePath}`,
          });
        }
      } else if (state === 0) {
        dfs(next);
      }
    }

    stack.pop();
    color.set(node, 2);
  };

  for (const node of graph.keys()) {
    if ((color.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  return {
    id: 'no-circular-imports',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? `Acyclic ESM dependency graph verified (${graph.size} modules, 0 cycles)`
        : `Detected ${violations.length} dependency graph error(s)`,
    violations,
  };
}

/**
 * Check 4: `manifest-and-components`
 */
function checkManifestAndComponents(repoRoot) {
  const violations = [];

  // 4a. plugin.json
  const pluginPath = path.join(repoRoot, 'plugin.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      violations.push({ file: 'plugin.json', message: 'Root value must be a JSON object' });
    } else {
      for (const field of ['name', 'version', 'description', 'logo']) {
        if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
          violations.push({ file: 'plugin.json', message: `Missing required string field "${field}"` });
        }
      }
      if (typeof manifest.logo === 'string' && manifest.logo.trim()) {
        const logoAbs = path.resolve(repoRoot, manifest.logo);
        if (!fs.existsSync(logoAbs) || !fs.statSync(logoAbs).isFile()) {
          violations.push({
            file: 'plugin.json',
            message: `Referenced logo file "${manifest.logo}" does not exist`,
          });
        }
      }
    }
  } catch (err) {
    violations.push({
      file: 'plugin.json',
      message: `Invalid or missing plugin.json: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4b. sidecars/monitor/sidecar.json and required UI/server files
  const sidecarPath = path.join(repoRoot, 'sidecars', 'monitor', 'sidecar.json');
  try {
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    const views = sidecar?.ui_config?.views;
    const hasAuxPane =
      Array.isArray(views) &&
      views.some((v) => v && v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
    if (!hasAuxPane) {
      violations.push({
        file: 'sidecars/monitor/sidecar.json',
        message: 'Missing view with entrypoint "SIDECAR_UI_ENTRYPOINT_AUX_PANE"',
      });
    }
  } catch (err) {
    violations.push({
      file: 'sidecars/monitor/sidecar.json',
      message: `Invalid or missing sidecar.json: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  for (const rel of [
    'sidecars/monitor/server.mjs',
    'sidecars/monitor/public/index.html',
    'sidecars/monitor/public/styles.css',
    'sidecars/monitor/public/app.js',
  ]) {
    const abs = path.join(repoRoot, ...rel.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      violations.push({ file: rel, message: `Required sidecar component file missing: ${rel}` });
    }
  }

  // 4c. hooks.json (valid JSON, explicit boolean `enabled`, referenced local scripts exist,
  //     and legacy opt-in guardrails stay `enabled: false`)
  const hooksPath = path.join(repoRoot, 'hooks.json');
  const LEGACY_OPT_IN_HOOKS = new Set(['agy-ctx-context-guard', 'agy-ctx-reread-guard']);
  const DEFAULT_ON_COPILOT_HOOKS = new Set(['agy-ctx-shortcut', 'agy-ctx-governor']);
  try {
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
      violations.push({ file: 'hooks.json', message: 'Root value must be a JSON object' });
    } else {
      const entries = Object.entries(hooks);
      if (entries.length === 0) {
        violations.push({ file: 'hooks.json', message: 'hooks.json must define at least one hook entry' });
      }
      for (const [hookName, cfg] of entries) {
        if (!cfg || typeof cfg !== 'object' || typeof cfg.enabled !== 'boolean') {
          violations.push({
            file: 'hooks.json',
            message: `Hook "${hookName}" must define an explicit boolean "enabled" field`,
          });
          continue;
        }
        if (LEGACY_OPT_IN_HOOKS.has(hookName) && cfg.enabled !== false) {
          violations.push({
            file: 'hooks.json',
            message: `Legacy opt-in hook "${hookName}" must ship with "enabled": false`,
          });
        } else if (!DEFAULT_ON_COPILOT_HOOKS.has(hookName) && cfg.enabled !== false) {
          violations.push({
            file: 'hooks.json',
            message: `Unrecognized hook "${hookName}" must ship with "enabled": false`,
          });
        }

        // Verify every referenced relative ./src/... command script exists on disk
        for (const [evtKey, evtList] of Object.entries(cfg)) {
          if (evtKey === 'enabled' || !Array.isArray(evtList)) continue;
          const handlers = evtList.flatMap((item) =>
            Array.isArray(item?.hooks) ? item.hooks : [item],
          );
          for (const h of handlers) {
            const cmd = typeof h?.command === 'string' ? h.command : '';
            const relMatch = cmd.match(/\b(\.\/[^\s"']+\.mjs)\b/);
            if (relMatch) {
              const targetAbs = path.resolve(repoRoot, relMatch[1]);
              if (!fs.existsSync(targetAbs)) {
                violations.push({
                  file: 'hooks.json',
                  message: `Hook "${hookName}" references missing script "${relMatch[1]}"`,
                });
              }
            }
          }
        }
      }
    }
  } catch (err) {
    violations.push({
      file: 'hooks.json',
      message: `Invalid or missing hooks.json: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4d. skills/*/SKILL.md
  const skillsDir = path.join(repoRoot, 'skills');
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    violations.push({ file: 'skills', message: 'Missing skills/ directory' });
  } else {
    const skillDirs = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    if (skillDirs.length === 0) {
      violations.push({ file: 'skills', message: 'skills/ directory contains no skill subdirectories' });
    }

    for (const dirName of skillDirs) {
      const relSkill = `skills/${dirName}/SKILL.md`;
      const absSkill = path.join(skillsDir, dirName, 'SKILL.md');
      if (!fs.existsSync(absSkill)) {
        violations.push({ file: relSkill, message: 'Missing SKILL.md' });
        continue;
      }
      const parsed = parseSkillFrontmatter(fs.readFileSync(absSkill, 'utf8'));
      if (!parsed.ok) {
        violations.push({ file: relSkill, message: parsed.error || 'Invalid YAML frontmatter' });
        continue;
      }
      if (parsed.fields.name !== dirName) {
        violations.push({
          file: relSkill,
          message: `Frontmatter name "${parsed.fields.name ?? ''}" must match directory name "${dirName}"`,
        });
      }
      if (!parsed.fields.description || !parsed.fields.description.trim()) {
        violations.push({ file: relSkill, message: 'Frontmatter missing non-empty description' });
      }
    }
  }

  // 4e. No stray root AGENTS.md / GEMINI.md
  for (const forbiddenRootFile of ['AGENTS.md', 'GEMINI.md']) {
    if (fs.existsSync(path.join(repoRoot, forbiddenRootFile))) {
      violations.push({
        file: forbiddenRootFile,
        message: `Stray root ${forbiddenRootFile} fails strict Antigravity plugin validation`,
      });
    }
  }

  return {
    id: 'manifest-and-components',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? 'plugin.json, sidecar.json (Aux Pane), hooks.json (copilot default-on + legacy opt-in), skills/*/SKILL.md verified'
        : `${violations.length} manifest/component violation(s)`,
    violations,
  };
}

/**
 * Check 5: `privacy-and-security`
 */
function checkPrivacyAndSecurity(repoRoot) {
  const violations = [];
  const allTextFiles = walkFiles(repoRoot, (abs, name) => {
    const ext = path.extname(name).toLowerCase();
    return TEXT_EXTENSIONS.has(ext) || name === 'LICENSE';
  });

  const homePathRe = /(?:\/home|\/Users)\/([A-Za-z0-9._-]+)\//g;
  const personalEmailRe = /[A-Za-z0-9._%+-]+@(?:gmail|google|icloud|qq|163)\.com\b/gi;
  const tokenChecks = [
    { name: 'Google OAuth token (ya29.)', codeRe: /\bya29\.[0-9A-Za-z._-]+/g, docRe: /\bya29\.[0-9A-Za-z._-]{8,}/g },
    { name: 'Secret key (sk-)', codeRe: /\bsk-[A-Za-z0-9]{20,}\b/g, docRe: /\bsk-[A-Za-z0-9]{20,}\b/g },
    { name: 'GitHub PAT (ghp_)', codeRe: /\bghp_[A-Za-z0-9]{20,}\b/g, docRe: /\bghp_[A-Za-z0-9]{20,}\b/g },
    { name: 'Google API key (AIza)', codeRe: /\bAIza[0-9A-Za-z_-]{30,}\b/g, docRe: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  ];

  const invasivePatterns = [
    { name: 'app.asar mutation reference', re: /app\.asar/gi },
    { name: 'CDP remote-debugging-port injection', re: /remote-debugging-port/gi },
  ];

  const frontendUnsafePatterns = [
    { name: 'innerHTML', re: /\binnerHTML\b/g },
    { name: 'outerHTML', re: /\bouterHTML\b/g },
    { name: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/g },
    { name: 'eval(', re: /\beval\s*\(/g },
    { name: 'new Function(', re: /\bnew\s+Function\s*\(/g },
  ];
  const urlRe = /https?:\/\/[^\s"'`<>()\\]+/g;

  for (const absFile of allTextFiles) {
    const rel = toRelPosix(repoRoot, absFile);
    // Exclude this invariant scanner itself (which defines the regexes)
    if (rel === 'scripts/check-invariants.mjs') continue;

    const raw = fs.readFileSync(absFile, 'utf8');
    const ext = path.extname(rel).toLowerCase();
    const isCodeFile = CODE_EXTENSIONS.has(ext);
    const isFrontendPublic = rel.startsWith('sidecars/monitor/public/');

    // 5a. Hardcoded real home paths
    for (const match of raw.matchAll(homePathRe)) {
      violations.push({
        file: rel,
        line: lineNumberAt(raw, match.index ?? 0),
        message: `Hardcoded home directory path detected: "${match[0]}"`,
      });
    }

    // 5b. Personal emails
    for (const match of raw.matchAll(personalEmailRe)) {
      violations.push({
        file: rel,
        line: lineNumberAt(raw, match.index ?? 0),
        message: `Personal email address detected: "${match[0]}"`,
      });
    }

    // 5c. Secret token prefixes
    for (const tc of tokenChecks) {
      const re = isCodeFile ? tc.codeRe : tc.docRe;
      for (const match of raw.matchAll(re)) {
        violations.push({
          file: rel,
          line: lineNumberAt(raw, match.index ?? 0),
          message: `Potential secret token detected (${tc.name})`,
        });
      }
    }

    // 5d. Forbidden invasive patterns in executable code/config (comments stripped)
    if (isCodeFile) {
      let stripped = raw;
      if (ext === '.mjs' || ext === '.js' || ext === '.cjs') {
        stripped = lexJsSource(raw).codeWithoutComments;
      } else if (ext === '.sh' || ext === '.ps1' || ext === '.yml' || ext === '.yaml') {
        stripped = stripHashComments(raw);
      }
      for (const inv of invasivePatterns) {
        for (const match of stripped.matchAll(inv.re)) {
          violations.push({
            file: rel,
            line: lineNumberAt(stripped, match.index ?? 0),
            message: `Forbidden invasive pattern in executable code: ${inv.name}`,
          });
        }
      }
    }

    // 5e. Frontend security in sidecars/monitor/public/
    if (isFrontendPublic) {
      for (const sink of frontendUnsafePatterns) {
        for (const match of raw.matchAll(sink.re)) {
          violations.push({
            file: rel,
            line: lineNumberAt(raw, match.index ?? 0),
            message: `Forbidden unsafe DOM/JS sink "${sink.name}" in sidecar public asset`,
          });
        }
      }
      for (const match of raw.matchAll(urlRe)) {
        const foundUrl = match[0].replace(/[.,;]+$/, '');
        if (!ALLOWED_FRONTEND_URLS.has(foundUrl)) {
          violations.push({
            file: rel,
            line: lineNumberAt(raw, match.index ?? 0),
            message: `Forbidden external URL "${foundUrl}" in sidecar public asset`,
          });
        }
      }
    }
  }

  return {
    id: 'privacy-and-security',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? `Scanned ${allTextFiles.length} file(s): 0 leaks, 0 invasive patterns, 0 unsafe frontend sinks/URLs`
        : `Found ${violations.length} privacy/security violation(s)`,
    violations,
  };
}

/**
 * Check 6: `syntax-check`
 */
function checkSyntax(repoRoot) {
  const violations = [];
  const jsFiles = collectJsFiles(repoRoot, CODE_DIRS);

  for (const absFile of jsFiles) {
    const rel = toRelPosix(repoRoot, absFile);
    const res = spawnSync(process.execPath, ['--check', absFile], { encoding: 'utf8' });
    if (res.status !== 0) {
      violations.push({
        file: rel,
        message: (res.stderr || res.stdout || `node --check exited with code ${res.status}`).trim(),
      });
    }
  }

  return {
    id: 'syntax-check',
    status: violations.length === 0 ? 'pass' : 'fail',
    detail:
      violations.length === 0
        ? `node --check passed on all ${jsFiles.length} JS/MJS file(s)`
        : `${violations.length} syntax check failure(s)`,
    violations,
  };
}

/**
 * Runs all 6 hard static invariant checks against `repoRoot`.
 *
 * @param {string} [repoRoot=DEFAULT_REPO_ROOT]
 * @param {{ skipSyntaxCheck?: boolean }} [options={}]
 * @returns {{
 *   ok: boolean,
 *   repoRoot: string,
 *   checkedAt: string,
 *   summary: { pass: number, fail: number, total: number },
 *   checks: Array<{
 *     id: string,
 *     status: 'pass' | 'fail',
 *     detail: string,
 *     violations: Array<{ file?: string, line?: number, message: string }>,
 *   }>,
 * }}
 */
export function runInvariantChecks(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const safeOpts = options && typeof options === 'object' ? options : {};

  const checks = [
    checkZeroRuntimeDeps(resolvedRoot),
    checkNoThirdPartyImports(resolvedRoot),
    checkNoCircularImports(resolvedRoot),
    checkManifestAndComponents(resolvedRoot),
    checkPrivacyAndSecurity(resolvedRoot),
  ];

  if (!safeOpts.skipSyntaxCheck) {
    checks.push(checkSyntax(resolvedRoot));
  }

  let pass = 0;
  let fail = 0;
  for (const c of checks) {
    if (c.status === 'pass') pass += 1;
    else fail += 1;
  }

  return {
    ok: fail === 0,
    repoRoot: resolvedRoot,
    checkedAt: new Date().toISOString(),
    summary: { pass, fail, total: checks.length },
    checks,
  };
}

function formatHumanReport(report) {
  const lines = [`agy-ctx Static Invariant Gate (${report.summary.pass}/${report.summary.total} passed)`];
  for (const check of report.checks) {
    const badge = check.status === 'pass' ? '[PASS]' : '[FAIL]';
    lines.push(`  ${badge} ${check.id}: ${check.detail}`);
    for (const v of check.violations) {
      const loc = v.file ? (v.line ? `${v.file}:${v.line}` : v.file) : '<repo>';
      lines.push(`         - ${loc}: ${v.message}`);
    }
  }
  lines.push(report.ok ? 'Result: ALL INVARIANTS PASSED' : 'Result: INVARIANT GATE FAILED');
  return `${lines.join('\n')}\n`;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectExecution()) {
  const argv = process.argv.slice(2);
  let json = false;
  let root = DEFAULT_REPO_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--root' && argv[i + 1]) {
      root = argv[++i];
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    }
  }

  const report = runInvariantChecks(root);
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanReport(report));
  }
  process.exitCode = report.ok ? 0 : 1;
}
