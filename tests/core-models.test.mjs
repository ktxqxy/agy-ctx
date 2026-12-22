import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MODEL_CATALOG,
  MODEL_ENUM_MAP,
  enumToPlaceholderName,
  normalizeModelId,
  parseCompactOverride,
  resolveEffectiveContextBudget,
  resolveModelInfo,
} from '../src/core/models.mjs';

const LIVE_23_AGY_MODEL_IDS = [
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-helium-low',
  'gemini-helium-medium',
  'gemini-helium-high',
  'gemini-helium-xhigh',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
];

const VERIFIED_MODEL_ENUMS = [
  342, 1016, 1026, 1035, 1318, 1319, 1320, 1401, 1402, 1417, 1418, 1419, 1427, 1437, 1438,
  1525, 1526, 1527, 1528, 1529, 1530, 1531, 1532, 1533, 1534, 1535, 1537, 1667, 1668, 1669,
];

describe('core/models: catalog & normalization', () => {
  it('supports all 23 live `agy models` IDs with accurate metadata', () => {
    assert.equal(LIVE_23_AGY_MODEL_IDS.length, 23);

    for (const id of LIVE_23_AGY_MODEL_IDS) {
      assert.ok(MODEL_CATALOG[id], `missing catalog entry for ${id}`);
      assert.equal(normalizeModelId(id), id);
      const info = resolveModelInfo(id);
      assert.equal(info.id, id);
      assert.equal(info.rawId, id);
      if (id.startsWith('claude-')) {
        assert.equal(info.quotaPool, '3p');
        assert.equal(info.provider, 'anthropic');
        assert.equal(info.physicalWindowTokens, 1_000_000);
      } else {
        assert.equal(info.quotaPool, 'gemini');
        assert.equal(info.provider, 'google');
        assert.equal(info.physicalWindowTokens, 1_048_576);
        assert.equal(info.defaultAutoCompactTokens, 512_000);
      }
    }

    assert.equal(resolveModelInfo('gemini-pro-orchestrator-neon').isOrchestrator, true);
    assert.equal(resolveModelInfo('gemini-pro-orchestrator').isOrchestrator, true);
    assert.equal(resolveModelInfo('gemini-4-neon-high').isOrchestrator, false);
  });

  it('resolves all verified Protobuf numeric model enums and placeholder names', () => {
    for (const enumVal of VERIFIED_MODEL_ENUMS) {
      assert.ok(MODEL_ENUM_MAP[enumVal], `missing MODEL_ENUM_MAP entry for ${enumVal}`);
      const viaNumber = resolveModelInfo(enumVal);
      const viaString = resolveModelInfo(String(enumVal));
      assert.equal(viaNumber.id, viaString.id);
      assert.ok(MODEL_CATALOG[viaNumber.id], `mapped ID ${viaNumber.id} not in catalog`);

      if (enumVal >= 1000) {
        const placeholder = enumToPlaceholderName(enumVal);
        assert.equal(placeholder, `MODEL_PLACEHOLDER_M${enumVal - 1000}`);
        assert.equal(resolveModelInfo(placeholder).id, viaNumber.id);
      } else {
        assert.equal(enumToPlaceholderName(enumVal), null);
      }
    }

    assert.equal(resolveModelInfo(342).id, 'gpt-oss-120b-medium');
    assert.equal(resolveModelInfo(342).physicalWindowTokens, 131_072);
    assert.equal(resolveModelInfo(1016).id, 'gemini-3-1-pro-high');
    assert.equal(resolveModelInfo(1026).id, 'claude-opus-4-6-thinking');
    assert.equal(resolveModelInfo(1026).routeVariant, 'thinking');
    assert.equal(resolveModelInfo(1035).id, 'claude-sonnet-4-6-thinking');
    assert.equal(resolveModelInfo(1318).id, 'gemini-3-8-flash-high');
    assert.equal(resolveModelInfo(1427).id, 'gemini-4-carbon-high');
    assert.equal(resolveModelInfo(1530).id, 'gemini-4-hydrogen-high');
    assert.equal(resolveModelInfo(1530).routeVariant, 'tiered');
    assert.equal(resolveModelInfo(1532).id, 'gemini-4-neon-high');
    assert.equal(resolveModelInfo(1535).id, 'gemini-4-neon-xhigh');
    assert.equal(resolveModelInfo(1537).id, 'gemini-pro-orchestrator-neon');
    assert.equal(resolveModelInfo(1537).isOrchestrator, true);
    assert.equal(resolveModelInfo(1667).id, 'gemini-pro-orchestrator');
    assert.equal(resolveModelInfo(1668).id, 'gemini-pro-orchestrator-argon');
    assert.equal(resolveModelInfo(1669).id, 'gemini-pro-orchestrator-hydrogen');
  });

  it('maps unknown numeric enums >= 1000 to MODEL_PLACEHOLDER_M<n-1000>', () => {
    assert.equal(normalizeModelId(1999), 'model-placeholder-m999');
    const info = resolveModelInfo(1999);
    assert.equal(info.id, 'model-placeholder-m999');
    assert.equal(info.rawId, 'MODEL_PLACEHOLDER_M999');
    assert.equal(info.displayName, 'MODEL_PLACEHOLDER_M999');
    assert.equal(info.quotaPool, 'unknown');
  });

  it('normalizes response model slugs, route variants, display names, and provider prefixes', () => {
    const tiered = resolveModelInfo('gemini-4-hydrogen-tiered-high');
    assert.equal(tiered.id, 'gemini-4-hydrogen-high');
    assert.equal(tiered.rawId, 'gemini-4-hydrogen-tiered-high');
    assert.equal(tiered.routeVariant, 'tiered');
    assert.equal(tiered.effort, 'high');
    assert.equal(tiered.quotaPool, 'gemini');

    const baseNeon = resolveModelInfo('gemini-4-neon');
    assert.equal(baseNeon.id, 'gemini-4-neon');
    assert.equal(baseNeon.effort, null);
    assert.equal(baseNeon.physicalWindowTokens, 1_048_576);
    assert.equal(baseNeon.defaultAutoCompactTokens, 512_000);

    const enrichedNeon = resolveModelInfo('gemini-4-neon', {
      modelEnum: 1532,
      displayName: 'Gemini Neon (High)',
    });
    assert.equal(enrichedNeon.id, 'gemini-4-neon-high');
    assert.equal(enrichedNeon.effort, 'high');
    assert.equal(enrichedNeon.displayName, 'Gemini Neon (High)');

    assert.equal(normalizeModelId('publishers/google/models/gemini-4-carbon'), 'gemini-4-carbon');
    assert.equal(normalizeModelId('Gemini Neon (XHigh)'), 'gemini-4-neon-xhigh');
    assert.equal(normalizeModelId('Claude Opus 5.5 (High)'), 'claude-opus-5-5-high');
    assert.equal(normalizeModelId('Orchestrator (Neon)'), 'gemini-pro-orchestrator-neon');
    assert.equal(normalizeModelId('gemini-4-helium-medium'), 'gemini-helium-medium');
  });

  it('distinguishes physical context windows across Claude 4.5/4.6/5.5 and GPT families', () => {
    assert.equal(resolveModelInfo('claude-sonnet-4-5').physicalWindowTokens, 200_000);
    assert.equal(resolveModelInfo('claude-opus-4-5').physicalWindowTokens, 200_000);
    assert.equal(resolveModelInfo('claude-opus-4-6').physicalWindowTokens, 1_000_000);
    assert.equal(resolveModelInfo('claude-sonnet-5-5-medium').physicalWindowTokens, 1_000_000);
    assert.equal(resolveModelInfo('gpt-5').physicalWindowTokens, 400_000);
    assert.equal(resolveModelInfo('gpt-oss-120b-medium').physicalWindowTokens, 131_072);
    assert.equal(resolveModelInfo('gpt-4o').physicalWindowTokens, 128_000);
  });
});

describe('core/models: parseCompactOverride & resolveEffectiveContextBudget', () => {
  it('parses integers, K/M shorthand, percentages, and clamps to [1, physicalWindowTokens]', () => {
    const win = 1_048_576;
    assert.equal(parseCompactOverride('700000', win), 700_000);
    assert.equal(parseCompactOverride('700,000', win), 700_000);
    assert.equal(parseCompactOverride('800K', win), 800_000);
    assert.equal(parseCompactOverride('800k', win), 800_000);
    assert.equal(parseCompactOverride('0.5M', win), 500_000);
    assert.equal(parseCompactOverride('80%', win), Math.round(0.8 * win));
    assert.equal(parseCompactOverride('150%', win), win);
    assert.equal(parseCompactOverride('2M', win), win);
    assert.equal(parseCompactOverride('0.00001%', win), 1);

    assert.equal(parseCompactOverride('', win), null);
    assert.equal(parseCompactOverride(null, win), null);
    assert.equal(parseCompactOverride(undefined, win), null);
    assert.equal(parseCompactOverride('0', win), null);
    assert.equal(parseCompactOverride('-50000', win), null);
    assert.equal(parseCompactOverride('0%', win), null);
    assert.equal(parseCompactOverride('abc', win), null);
    assert.equal(parseCompactOverride('80%', 0), null);
  });

  it('prefers valid hostMaxContextTokens over catalog default unless env override is set', () => {
    // 1. Host-reported 512K vs Gemini 4 physical 1M
    const hostBudget = resolveEffectiveContextBudget({
      modelId: 'gemini-4-neon',
      modelEnum: 1532,
      hostMaxContextTokens: 512_000,
      env: {},
    });
    assert.equal(hostBudget.physicalWindowTokens, 1_048_576);
    assert.equal(hostBudget.autoCompactTokens, 512_000);
    assert.equal(hostBudget.effectiveBudgetTokens, 512_000);
    assert.equal(hostBudget.budgetSource, 'host-reported');
    assert.equal(hostBudget.modelInfo.id, 'gemini-4-neon-high');

    // 2. Host-reported custom budget (e.g. 640K) preserved rather than overwritten by catalog default
    const customHost = resolveEffectiveContextBudget({
      modelId: 'gemini-4-carbon-high',
      hostMaxContextTokens: 640_000,
      env: {},
    });
    assert.equal(customHost.physicalWindowTokens, 1_048_576);
    assert.equal(customHost.effectiveBudgetTokens, 640_000);
    assert.equal(customHost.budgetSource, 'host-reported');

    // 3. Explicit env override takes precedence and computes % against physicalWindowTokens
    const envOverride = resolveEffectiveContextBudget({
      modelId: 'gemini-4-neon-high',
      hostMaxContextTokens: 512_000,
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%' },
    });
    assert.equal(envOverride.physicalWindowTokens, 1_048_576);
    assert.equal(envOverride.autoCompactTokens, Math.round(0.8 * 1_048_576));
    assert.equal(envOverride.effectiveBudgetTokens, Math.round(0.8 * 1_048_576));
    assert.equal(envOverride.budgetSource, 'env-override');

    // 4. Fallback to catalog default when hostMaxContextTokens is absent or 0
    const catalogFallback = resolveEffectiveContextBudget({
      modelEnum: 1530,
      hostMaxContextTokens: 0,
      env: {},
    });
    assert.equal(catalogFallback.physicalWindowTokens, 1_048_576);
    assert.equal(catalogFallback.autoCompactTokens, 512_000);
    assert.equal(catalogFallback.effectiveBudgetTokens, 512_000);
    assert.equal(catalogFallback.budgetSource, 'catalog-default');
    assert.equal(catalogFallback.modelInfo.routeVariant, 'tiered');

    // 5. Invalid env override falls through to host-reported budget
    const invalidEnv = resolveEffectiveContextBudget({
      modelId: 'gemini-4-neon-high',
      hostMaxContextTokens: 512_000,
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: 'not-a-budget' },
    });
    assert.equal(invalidEnv.budgetSource, 'host-reported');
    assert.equal(invalidEnv.effectiveBudgetTokens, 512_000);

    // 6. Unknown/null input returns safe defaults
    const unknown = resolveModelInfo(null);
    assert.equal(unknown.id, 'unknown');
    assert.equal(unknown.quotaPool, 'unknown');
    assert.equal(unknown.physicalWindowTokens, 200_000);
  });
});
