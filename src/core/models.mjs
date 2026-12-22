/**
 * Antigravity model catalog, alias/enum normalizer, and context-budget resolver.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

const GEMINI_1M_WINDOW = 1_048_576;
const GEMINI_DEFAULT_AUTO_COMPACT = 512_000;
const CLAUDE_1M_WINDOW = 1_000_000;
const CLAUDE_LEGACY_WINDOW = 200_000;
const GPT5_WINDOW = 400_000;
const GPT_OSS_WINDOW = 131_072;
const GPT4O_WINDOW = 128_000;
const UNKNOWN_DEFAULT_WINDOW = 200_000;

const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
const EFFORT_LABELS = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
});

/**
 * Helper to create an immutable catalog entry.
 */
function makeEntry({
  id,
  displayName,
  family,
  provider,
  quotaPool,
  effort = null,
  isOrchestrator = false,
  routeVariant = null,
  physicalWindowTokens,
  defaultAutoCompactTokens = physicalWindowTokens,
}) {
  return Object.freeze({
    id,
    displayName,
    family,
    provider,
    quotaPool,
    effort,
    isOrchestrator,
    routeVariant,
    physicalWindowTokens,
    defaultAutoCompactTokens,
  });
}

function buildCatalog() {
  const entries = {};

  function add(entry) {
    entries[entry.id] = makeEntry(entry);
  }

  function addEffortFamily({
    baseId,
    baseDisplayName,
    family,
    provider,
    quotaPool,
    efforts,
    physicalWindowTokens,
    defaultAutoCompactTokens,
  }) {
    add({
      id: baseId,
      displayName: baseDisplayName,
      family,
      provider,
      quotaPool,
      effort: null,
      physicalWindowTokens,
      defaultAutoCompactTokens,
    });
    for (const effort of efforts) {
      add({
        id: `${baseId}-${effort}`,
        displayName: `${baseDisplayName} (${EFFORT_LABELS[effort]})`,
        family,
        provider,
        quotaPool,
        effort,
        physicalWindowTokens,
        defaultAutoCompactTokens,
      });
    }
  }

  // Gemini 4 / element-named models (live `agy models` IDs + response slugs)
  addEffortFamily({
    baseId: 'gemini-4-neon',
    baseDisplayName: 'Gemini Neon',
    family: 'gemini-4-neon',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  addEffortFamily({
    baseId: 'gemini-4-carbon',
    baseDisplayName: 'Gemini Carbon',
    family: 'gemini-4-carbon',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  addEffortFamily({
    baseId: 'gemini-helium',
    baseDisplayName: 'Gemini Helium',
    family: 'gemini-helium',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  addEffortFamily({
    baseId: 'gemini-4-hydrogen',
    baseDisplayName: 'Gemini Hydrogen',
    family: 'gemini-4-hydrogen',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  addEffortFamily({
    baseId: 'gemini-4-argon',
    baseDisplayName: 'Gemini Argon',
    family: 'gemini-4-argon',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  // Orchestrator models
  add({
    id: 'gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator (Neon)',
    family: 'gemini-orchestrator',
    provider: 'google',
    quotaPool: 'gemini',
    isOrchestrator: true,
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });
  add({
    id: 'gemini-pro-orchestrator',
    displayName: 'Orchestrator (Carbon)',
    family: 'gemini-orchestrator',
    provider: 'google',
    quotaPool: 'gemini',
    isOrchestrator: true,
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });
  add({
    id: 'gemini-pro-orchestrator-argon',
    displayName: 'Orchestrator (Argon)',
    family: 'gemini-orchestrator',
    provider: 'google',
    quotaPool: 'gemini',
    isOrchestrator: true,
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });
  add({
    id: 'gemini-pro-orchestrator-hydrogen',
    displayName: 'Orchestrator (Hydrogen)',
    family: 'gemini-orchestrator',
    provider: 'google',
    quotaPool: 'gemini',
    isOrchestrator: true,
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  // Gemini 3.8 & Gemini 3.1
  addEffortFamily({
    baseId: 'gemini-3-8-flash',
    baseDisplayName: 'Gemini 3.8 Flash',
    family: 'gemini-3-8-flash',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });
  addEffortFamily({
    baseId: 'gemini-3-1-pro',
    baseDisplayName: 'Gemini 3.1 Pro',
    family: 'gemini-3-1-pro',
    provider: 'google',
    quotaPool: 'gemini',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });
  add({
    id: 'gemini-3-1-flash',
    displayName: 'Gemini 3.1 Flash',
    family: 'gemini-3-1-flash',
    provider: 'google',
    quotaPool: 'gemini',
    physicalWindowTokens: GEMINI_1M_WINDOW,
    defaultAutoCompactTokens: GEMINI_DEFAULT_AUTO_COMPACT,
  });

  // Claude 5.5 (1M physical context)
  addEffortFamily({
    baseId: 'claude-opus-5-5',
    baseDisplayName: 'Claude Opus 5.5',
    family: 'claude-opus-5-5',
    provider: 'anthropic',
    quotaPool: '3p',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  addEffortFamily({
    baseId: 'claude-sonnet-5-5',
    baseDisplayName: 'Claude Sonnet 5.5',
    family: 'claude-sonnet-5-5',
    provider: 'anthropic',
    quotaPool: '3p',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  add({
    id: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    family: 'claude-haiku-5-5',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });

  // Claude 4.6 (1M physical context)
  add({
    id: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    family: 'claude-opus-4-6',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  add({
    id: 'claude-opus-4-6-thinking',
    displayName: 'Claude Opus 4.6 (Thinking)',
    family: 'claude-opus-4-6',
    provider: 'anthropic',
    quotaPool: '3p',
    routeVariant: 'thinking',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  add({
    id: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    family: 'claude-sonnet-4-6',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  add({
    id: 'claude-sonnet-4-6-thinking',
    displayName: 'Claude Sonnet 4.6 (Thinking)',
    family: 'claude-sonnet-4-6',
    provider: 'anthropic',
    quotaPool: '3p',
    routeVariant: 'thinking',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });
  add({
    id: 'claude-haiku-4-6',
    displayName: 'Claude Haiku 4.6',
    family: 'claude-haiku-4-6',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_1M_WINDOW,
    defaultAutoCompactTokens: CLAUDE_1M_WINDOW,
  });

  // Claude 4.5 (200K legacy tier)
  add({
    id: 'claude-opus-4-5',
    displayName: 'Claude Opus 4.5',
    family: 'claude-opus-4-5',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_LEGACY_WINDOW,
    defaultAutoCompactTokens: CLAUDE_LEGACY_WINDOW,
  });
  add({
    id: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    family: 'claude-sonnet-4-5',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_LEGACY_WINDOW,
    defaultAutoCompactTokens: CLAUDE_LEGACY_WINDOW,
  });
  add({
    id: 'claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    family: 'claude-haiku-4-5',
    provider: 'anthropic',
    quotaPool: '3p',
    physicalWindowTokens: CLAUDE_LEGACY_WINDOW,
    defaultAutoCompactTokens: CLAUDE_LEGACY_WINDOW,
  });

  // OpenAI GPT-5, GPT-OSS 120B, GPT-4o
  for (const [id, displayName] of [
    ['gpt-5', 'GPT-5'],
    ['gpt-5-mini', 'GPT-5 Mini'],
    ['gpt-5-nano', 'GPT-5 Nano'],
    ['gpt-5-codex', 'GPT-5 Codex'],
    ['gpt-5-pro', 'GPT-5 Pro'],
  ]) {
    add({
      id,
      displayName,
      family: 'gpt-5',
      provider: 'openai',
      quotaPool: '3p',
      physicalWindowTokens: GPT5_WINDOW,
      defaultAutoCompactTokens: GPT5_WINDOW,
    });
  }

  addEffortFamily({
    baseId: 'gpt-oss-120b',
    baseDisplayName: 'GPT-OSS 120B',
    family: 'gpt-oss-120b',
    provider: 'openai',
    quotaPool: '3p',
    efforts: ['low', 'medium', 'high'],
    physicalWindowTokens: GPT_OSS_WINDOW,
    defaultAutoCompactTokens: GPT_OSS_WINDOW,
  });

  add({
    id: 'gpt-4o',
    displayName: 'GPT-4o',
    family: 'gpt-4o',
    provider: 'openai',
    quotaPool: '3p',
    physicalWindowTokens: GPT4O_WINDOW,
    defaultAutoCompactTokens: GPT4O_WINDOW,
  });
  add({
    id: 'gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    family: 'gpt-4o',
    provider: 'openai',
    quotaPool: '3p',
    physicalWindowTokens: GPT4O_WINDOW,
    defaultAutoCompactTokens: GPT4O_WINDOW,
  });

  return Object.freeze(entries);
}

export const MODEL_CATALOG = buildCatalog();

/**
 * Verified Protobuf numeric model enums (`chat_model.f3` / `usage.f1`).
 * Each entry maps an integer enum to its canonical catalog ID and optional routeVariant.
 */
export const MODEL_ENUM_MAP = Object.freeze({
  342: Object.freeze({ id: 'gpt-oss-120b-medium', routeVariant: null }),
  1016: Object.freeze({ id: 'gemini-3-1-pro-high', routeVariant: null }),
  1026: Object.freeze({ id: 'claude-opus-4-6-thinking', routeVariant: 'thinking' }),
  1035: Object.freeze({ id: 'claude-sonnet-4-6-thinking', routeVariant: 'thinking' }),
  1318: Object.freeze({ id: 'gemini-3-8-flash-high', routeVariant: null }),
  1319: Object.freeze({ id: 'gemini-3-8-flash-medium', routeVariant: null }),
  1320: Object.freeze({ id: 'gemini-3-8-flash-low', routeVariant: null }),
  1401: Object.freeze({ id: 'claude-opus-5-5-medium', routeVariant: null }),
  1402: Object.freeze({ id: 'claude-opus-5-5-high', routeVariant: null }),
  1417: Object.freeze({ id: 'gemini-4-argon-high', routeVariant: null }),
  1418: Object.freeze({ id: 'gemini-4-argon-medium', routeVariant: null }),
  1419: Object.freeze({ id: 'gemini-4-argon-low', routeVariant: null }),
  1427: Object.freeze({ id: 'gemini-4-carbon-high', routeVariant: null }),
  1437: Object.freeze({ id: 'gemini-4-carbon-medium', routeVariant: null }),
  1438: Object.freeze({ id: 'gemini-4-carbon-low', routeVariant: null }),
  1525: Object.freeze({ id: 'gemini-4-hydrogen-low', routeVariant: null }),
  1526: Object.freeze({ id: 'gemini-4-hydrogen-medium', routeVariant: null }),
  1527: Object.freeze({ id: 'gemini-4-hydrogen-high', routeVariant: null }),
  1528: Object.freeze({ id: 'gemini-4-hydrogen-xhigh', routeVariant: null }),
  1529: Object.freeze({ id: 'gemini-4-hydrogen-medium', routeVariant: 'tiered' }),
  1530: Object.freeze({ id: 'gemini-4-hydrogen-high', routeVariant: 'tiered' }),
  1531: Object.freeze({ id: 'gemini-4-hydrogen-xhigh', routeVariant: 'tiered' }),
  1532: Object.freeze({ id: 'gemini-4-neon-high', routeVariant: null }),
  1533: Object.freeze({ id: 'gemini-4-neon-medium', routeVariant: null }),
  1534: Object.freeze({ id: 'gemini-4-neon-low', routeVariant: null }),
  1535: Object.freeze({ id: 'gemini-4-neon-xhigh', routeVariant: null }),
  1537: Object.freeze({ id: 'gemini-pro-orchestrator-neon', routeVariant: null }),
  1667: Object.freeze({ id: 'gemini-pro-orchestrator', routeVariant: null }),
  1668: Object.freeze({ id: 'gemini-pro-orchestrator-argon', routeVariant: null }),
  1669: Object.freeze({ id: 'gemini-pro-orchestrator-hydrogen', routeVariant: null }),
});

const ALIAS_MAP = Object.freeze({
  'gemini-neon': 'gemini-4-neon',
  'gemini-neon-low': 'gemini-4-neon-low',
  'gemini-neon-medium': 'gemini-4-neon-medium',
  'gemini-neon-high': 'gemini-4-neon-high',
  'gemini-neon-xhigh': 'gemini-4-neon-xhigh',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-carbon-low': 'gemini-4-carbon-low',
  'gemini-carbon-medium': 'gemini-4-carbon-medium',
  'gemini-carbon-high': 'gemini-4-carbon-high',
  'gemini-hydrogen': 'gemini-4-hydrogen',
  'gemini-hydrogen-low': 'gemini-4-hydrogen-low',
  'gemini-hydrogen-medium': 'gemini-4-hydrogen-medium',
  'gemini-hydrogen-high': 'gemini-4-hydrogen-high',
  'gemini-hydrogen-xhigh': 'gemini-4-hydrogen-xhigh',
  'gemini-4-helium': 'gemini-helium',
  'gemini-4-helium-low': 'gemini-helium-low',
  'gemini-4-helium-medium': 'gemini-helium-medium',
  'gemini-4-helium-high': 'gemini-helium-high',
  'gemini-4-helium-xhigh': 'gemini-helium-xhigh',
  'gemini-argon': 'gemini-4-argon',
  'gemini-argon-low': 'gemini-4-argon-low',
  'gemini-argon-medium': 'gemini-4-argon-medium',
  'gemini-argon-high': 'gemini-4-argon-high',
  'gemini-pro-orchestrator-carbon': 'gemini-pro-orchestrator',
  'orchestrator-neon': 'gemini-pro-orchestrator-neon',
  'orchestrator-carbon': 'gemini-pro-orchestrator',
  'orchestrator-argon': 'gemini-pro-orchestrator-argon',
  'orchestrator-hydrogen': 'gemini-pro-orchestrator-hydrogen',
  'claude-4-5-opus': 'claude-opus-4-5',
  'claude-4-5-sonnet': 'claude-sonnet-4-5',
  'claude-4-5-haiku': 'claude-haiku-4-5',
  'claude-4-6-opus': 'claude-opus-4-6',
  'claude-4-6-opus-thinking': 'claude-opus-4-6-thinking',
  'claude-4-6-sonnet': 'claude-sonnet-4-6',
  'claude-4-6-sonnet-thinking': 'claude-sonnet-4-6-thinking',
  'claude-4-6-haiku': 'claude-haiku-4-6',
  'claude-5-5-opus': 'claude-opus-5-5',
  'claude-5-5-opus-low': 'claude-opus-5-5-low',
  'claude-5-5-opus-medium': 'claude-opus-5-5-medium',
  'claude-5-5-opus-high': 'claude-opus-5-5-high',
  'claude-5-5-sonnet': 'claude-sonnet-5-5',
  'claude-5-5-sonnet-low': 'claude-sonnet-5-5-low',
  'claude-5-5-sonnet-medium': 'claude-sonnet-5-5-medium',
  'claude-5-5-sonnet-high': 'claude-sonnet-5-5-high',
  'claude-5-5-haiku': 'claude-haiku-5-5',
});

/**
 * Converts a Protobuf numeric enum `>= 1000` into its Antigravity placeholder name.
 * @param {number} enumValue
 * @returns {string | null}
 */
export function enumToPlaceholderName(enumValue) {
  if (typeof enumValue !== 'number' || !Number.isInteger(enumValue) || enumValue < 1000) {
    return null;
  }
  return `MODEL_PLACEHOLDER_M${enumValue - 1000}`;
}

function parseNumericEnum(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const placeholderMatch = /^model[_-]placeholder[_-]m(\d+)$/i.exec(trimmed);
  if (placeholderMatch) {
    return 1000 + Number.parseInt(placeholderMatch[1], 10);
  }
  return null;
}

function extractRouteVariantFromString(str) {
  if (typeof str !== 'string') return null;
  const lower = str.toLowerCase();
  if (/(?:^|[-_\s(])tiered(?:$|[-_\s)])/.test(lower)) return 'tiered';
  if (/(?:^|[-_\s(])thinking(?:$|[-_\s)])/.test(lower)) return 'thinking';
  return null;
}

function extractEffortFromString(str) {
  if (typeof str !== 'string') return null;
  const lower = str.toLowerCase().trim();
  const parenMatch = /\((xhigh|high|medium|low)\)\s*$/i.exec(lower);
  if (parenMatch) return parenMatch[1].toLowerCase();
  const suffixMatch = /(?:^|[-_\s])(xhigh|high|medium|low)$/.exec(lower);
  if (suffixMatch) return suffixMatch[1].toLowerCase();
  return null;
}

function stripProviderPrefixes(str) {
  let s = str.trim();
  s = s.replace(/^publishers\/[^/]+\/models\//i, '');
  s = s.replace(/^(?:models|google|anthropic|openai|vertex|bedrock)\//i, '');
  return s;
}

function slugifyRawString(str) {
  let s = stripProviderPrefixes(str).toLowerCase();
  // Convert version dots between digits (e.g., 5.5 -> 5-5, 3.8 -> 3-8)
  s = s.replace(/(\d)\.(\d)/g, '$1-$2');
  // Remove parentheses while keeping inner tokens separated
  s = s.replace(/[()]/g, ' ');
  // Normalize separators to hyphens
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s;
}

function stripTieredToken(slug) {
  return slug.replace(/-tiered(?=-|$)/g, '').replace(/--+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Normalizes any Antigravity model ID, numeric enum, placeholder label, response slug,
 * or human display name to a canonical lowercase slug.
 * @param {string | number | null | undefined} raw
 * @returns {string}
 */
export function normalizeModelId(raw) {
  if (raw == null) return 'unknown';

  const enumNum = parseNumericEnum(raw);
  if (enumNum !== null) {
    const mapped = MODEL_ENUM_MAP[enumNum];
    if (mapped) return mapped.id;
    if (enumNum >= 1000) return `model-placeholder-m${enumNum - 1000}`;
    return `model-enum-${enumNum}`;
  }

  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed) return 'unknown';

  let slug = slugifyRawString(trimmed);
  if (!slug) return 'unknown';

  // Direct catalog hit
  if (MODEL_CATALOG[slug]) return slug;

  // Strip route variant `-tiered` (e.g. gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen-high)
  const untiered = stripTieredToken(slug);
  if (MODEL_CATALOG[untiered]) return untiered;
  if (ALIAS_MAP[untiered]) return ALIAS_MAP[untiered];

  if (ALIAS_MAP[slug]) return ALIAS_MAP[slug];

  return untiered || slug;
}

function inferUnknownModelInfo(canonicalId, rawId, hints = {}) {
  const lower = canonicalId.toLowerCase();
  const effort =
    extractEffortFromString(canonicalId) ??
    extractEffortFromString(hints.effort) ??
    extractEffortFromString(hints.displayName) ??
    null;
  const routeVariant =
    extractRouteVariantFromString(typeof rawId === 'string' ? rawId : '') ??
    extractRouteVariantFromString(hints.responseModel) ??
    extractRouteVariantFromString(canonicalId) ??
    null;
  const isOrchestrator = lower.includes('orchestrator');

  let provider = 'unknown';
  let quotaPool = 'unknown';
  let physicalWindowTokens = UNKNOWN_DEFAULT_WINDOW;
  let defaultAutoCompactTokens = UNKNOWN_DEFAULT_WINDOW;
  let family = canonicalId;

  if (lower.startsWith('gemini-') || lower.includes('gemini')) {
    provider = 'google';
    quotaPool = 'gemini';
    physicalWindowTokens = GEMINI_1M_WINDOW;
    defaultAutoCompactTokens = GEMINI_DEFAULT_AUTO_COMPACT;
    family = isOrchestrator
      ? 'gemini-orchestrator'
      : canonicalId.replace(/-(?:xhigh|high|medium|low)$/, '');
  } else if (lower.startsWith('claude-') || lower.includes('claude')) {
    provider = 'anthropic';
    quotaPool = '3p';
    const isLegacy = /(?:^|-)(?:3-5|3-7|4-5)(?:-|$)/.test(lower);
    physicalWindowTokens = isLegacy ? CLAUDE_LEGACY_WINDOW : CLAUDE_1M_WINDOW;
    defaultAutoCompactTokens = physicalWindowTokens;
    family = canonicalId.replace(/-(?:xhigh|high|medium|low|thinking)$/, '');
  } else if (lower.startsWith('gpt-') || /^o[134](?:-|$)/.test(lower)) {
    provider = 'openai';
    quotaPool = '3p';
    if (lower.startsWith('gpt-4o')) {
      physicalWindowTokens = GPT4O_WINDOW;
    } else if (lower.startsWith('gpt-oss')) {
      physicalWindowTokens = GPT_OSS_WINDOW;
    } else if (lower.startsWith('gpt-5')) {
      physicalWindowTokens = GPT5_WINDOW;
    } else {
      physicalWindowTokens = UNKNOWN_DEFAULT_WINDOW;
    }
    defaultAutoCompactTokens = physicalWindowTokens;
    family = canonicalId.replace(/-(?:xhigh|high|medium|low)$/, '');
  }

  let displayName =
    typeof hints.displayName === 'string' && hints.displayName.trim()
      ? hints.displayName.trim()
      : null;

  if (!displayName) {
    const placeholderMatch = /^model-placeholder-m(\d+)$/.exec(canonicalId);
    if (placeholderMatch) {
      displayName = `MODEL_PLACEHOLDER_M${placeholderMatch[1]}`;
    } else if (canonicalId === 'unknown') {
      displayName = 'Unknown Model';
    } else {
      displayName = canonicalId;
    }
  }

  return {
    id: canonicalId,
    rawId,
    displayName,
    family,
    provider,
    quotaPool,
    effort,
    isOrchestrator,
    routeVariant,
    physicalWindowTokens,
    defaultAutoCompactTokens,
  };
}

/**
 * Resolves full model metadata from a raw model ID string or numeric Protobuf enum,
 * optionally enriched with hints (`{ modelEnum, responseModel, displayName, effort }`).
 * @param {string | number | null | undefined} rawIdOrEnum
 * @param {{ modelEnum?: number, responseModel?: string, displayName?: string, effort?: string }} [hints]
 */
export function resolveModelInfo(rawIdOrEnum, hints = {}) {
  const safeHints = hints && typeof hints === 'object' ? hints : {};

  let primaryInput = rawIdOrEnum;
  if (
    primaryInput == null ||
    (typeof primaryInput === 'string' && primaryInput.trim() === '')
  ) {
    if (safeHints.responseModel) {
      primaryInput = safeHints.responseModel;
    } else if (safeHints.modelEnum != null) {
      primaryInput = safeHints.modelEnum;
    } else if (safeHints.displayName) {
      primaryInput = safeHints.displayName;
    }
  }

  const primaryEnum = parseNumericEnum(primaryInput);
  const hintEnum = parseNumericEnum(safeHints.modelEnum);
  const effectiveEnum = primaryEnum ?? hintEnum;

  let rawId;
  if (typeof rawIdOrEnum === 'string' && rawIdOrEnum.trim() !== '') {
    rawId = rawIdOrEnum.trim();
  } else if (typeof rawIdOrEnum === 'number' && Number.isInteger(rawIdOrEnum)) {
    rawId = enumToPlaceholderName(rawIdOrEnum) ?? String(rawIdOrEnum);
  } else if (typeof primaryInput === 'string' && primaryInput.trim() !== '') {
    rawId = primaryInput.trim();
  } else if (typeof primaryInput === 'number' && Number.isInteger(primaryInput)) {
    rawId = enumToPlaceholderName(primaryInput) ?? String(primaryInput);
  } else {
    rawId = 'unknown';
  }

  let canonicalId = normalizeModelId(primaryInput);
  let routeVariant =
    extractRouteVariantFromString(typeof primaryInput === 'string' ? primaryInput : '') ??
    extractRouteVariantFromString(safeHints.responseModel) ??
    null;

  // Enrich from numeric enum mapping when primary input was a base slug or placeholder
  if (effectiveEnum !== null && MODEL_ENUM_MAP[effectiveEnum]) {
    const enumMapping = MODEL_ENUM_MAP[effectiveEnum];
    if (!routeVariant && enumMapping.routeVariant) {
      routeVariant = enumMapping.routeVariant;
    }
    const baseEntry = MODEL_CATALOG[canonicalId];
    const enumEntry = MODEL_CATALOG[enumMapping.id];
    if (
      enumEntry &&
      (canonicalId === 'unknown' ||
        canonicalId.startsWith('model-placeholder-') ||
        (baseEntry && baseEntry.effort === null && baseEntry.family === enumEntry.family))
    ) {
      canonicalId = enumEntry.id;
    }
  }

  // Enrich effort on base slug from explicit hints (effort or displayName)
  const hintEffort =
    extractEffortFromString(safeHints.effort) ??
    extractEffortFromString(safeHints.displayName) ??
    null;

  if (hintEffort && MODEL_CATALOG[canonicalId] && MODEL_CATALOG[canonicalId].effort === null) {
    const withEffort = `${canonicalId}-${hintEffort}`;
    if (MODEL_CATALOG[withEffort]) {
      canonicalId = withEffort;
    }
  }

  const catalogEntry = MODEL_CATALOG[canonicalId];
  if (catalogEntry) {
    return {
      id: catalogEntry.id,
      rawId,
      displayName: catalogEntry.displayName,
      family: catalogEntry.family,
      provider: catalogEntry.provider,
      quotaPool: catalogEntry.quotaPool,
      effort: catalogEntry.effort ?? hintEffort ?? null,
      isOrchestrator: catalogEntry.isOrchestrator,
      routeVariant: routeVariant ?? catalogEntry.routeVariant ?? null,
      physicalWindowTokens: catalogEntry.physicalWindowTokens,
      defaultAutoCompactTokens: catalogEntry.defaultAutoCompactTokens,
    };
  }

  return inferUnknownModelInfo(canonicalId, rawId, safeHints);
}

/**
 * Parses `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`700000`, `800K`, `0.5M`, `80%`),
 * clamping valid positive values to `[1, physicalWindowTokens]`.
 * Returns `null` when unset or invalid.
 * @param {string | number | null | undefined} rawValue
 * @param {number} [physicalWindowTokens]
 * @returns {number | null}
 */
export function parseCompactOverride(rawValue, physicalWindowTokens) {
  if (rawValue == null) return null;

  const hasValidWindow =
    typeof physicalWindowTokens === 'number' &&
    Number.isFinite(physicalWindowTokens) &&
    physicalWindowTokens > 0;
  const maxLimit = hasValidWindow ? Math.floor(physicalWindowTokens) : Number.MAX_SAFE_INTEGER;

  let parsed = null;

  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) return null;
    parsed = Math.round(rawValue);
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;

    const compact = trimmed.replace(/[,_\s]+/g, '');
    const pctMatch = /^([+]?\d+(?:\.\d+)?)%$/.exec(compact);
    if (pctMatch) {
      if (!hasValidWindow) return null;
      const pct = Number.parseFloat(pctMatch[1]);
      if (!Number.isFinite(pct) || pct <= 0) return null;
      parsed = Math.round((pct / 100) * physicalWindowTokens);
    } else {
      const unitMatch = /^([+]?\d+(?:\.\d+)?)([kKmM])?$/.exec(compact);
      if (!unitMatch) return null;
      const num = Number.parseFloat(unitMatch[1]);
      if (!Number.isFinite(num) || num <= 0) return null;
      const unit = unitMatch[2]?.toLowerCase() ?? '';
      if (unit === 'k') {
        parsed = Math.round(num * 1_000);
      } else if (unit === 'm') {
        parsed = Math.round(num * 1_000_000);
      } else {
        parsed = Math.round(num);
      }
    }
  } else {
    return null;
  }

  if (parsed === null || !Number.isFinite(parsed)) return null;
  return Math.max(1, Math.min(maxLimit, parsed));
}

/**
 * Resolves the effective context budget distinguishing physical provider window,
 * host-reported `max_context_tokens`, `AGY_CLI_AUTO_COMPACT_OVERRIDE`, and catalog defaults.
 *
 * Precedence:
 * 1. Explicit valid `env.AGY_CLI_AUTO_COMPACT_OVERRIDE` -> `budgetSource: 'env-override'`
 * 2. Valid `hostMaxContextTokens` (`> 0`) -> `budgetSource: 'host-reported'`
 * 3. Catalog `defaultAutoCompactTokens` -> `budgetSource: 'catalog-default'`
 *
 * @param {{
 *   modelId?: string | number | null,
 *   modelEnum?: number | null,
 *   hostMaxContextTokens?: number | null,
 *   env?: Record<string, string | undefined>,
 *   hints?: Record<string, unknown>,
 * }} [params]
 */
export function resolveEffectiveContextBudget({
  modelId = null,
  modelEnum = null,
  hostMaxContextTokens = null,
  env = process.env,
  hints = {},
} = {}) {
  const mergedHints = { ...hints };
  if (modelEnum != null && mergedHints.modelEnum == null) {
    mergedHints.modelEnum = modelEnum;
  }

  const modelInfo =
    modelId != null && modelId !== ''
      ? resolveModelInfo(modelId, mergedHints)
      : resolveModelInfo(modelEnum, mergedHints);

  const validHostMax =
    typeof hostMaxContextTokens === 'number' &&
    Number.isFinite(hostMaxContextTokens) &&
    hostMaxContextTokens > 0
      ? Math.round(hostMaxContextTokens)
      : null;

  let physicalWindowTokens = modelInfo.physicalWindowTokens;
  if (modelInfo.provider === 'unknown' && validHostMax !== null && validHostMax > physicalWindowTokens) {
    physicalWindowTokens = validHostMax;
  }

  const overrideRaw = env && typeof env === 'object' ? env.AGY_CLI_AUTO_COMPACT_OVERRIDE : undefined;
  const envOverrideTokens = parseCompactOverride(overrideRaw, physicalWindowTokens);

  let autoCompactTokens;
  let effectiveBudgetTokens;
  let budgetSource;

  if (envOverrideTokens !== null) {
    autoCompactTokens = envOverrideTokens;
    effectiveBudgetTokens = envOverrideTokens;
    budgetSource = 'env-override';
  } else if (validHostMax !== null) {
    autoCompactTokens = validHostMax;
    effectiveBudgetTokens = validHostMax;
    budgetSource = 'host-reported';
  } else {
    autoCompactTokens = modelInfo.defaultAutoCompactTokens;
    effectiveBudgetTokens = modelInfo.defaultAutoCompactTokens;
    budgetSource = 'catalog-default';
  }

  return {
    physicalWindowTokens,
    autoCompactTokens,
    effectiveBudgetTokens,
    budgetSource,
    modelInfo,
  };
}

export { EFFORT_LEVELS };
