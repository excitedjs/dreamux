/**
 * The one-line token summary the Feishu card appends for a neutral
 * `token.usage` activity. Formatting lives only in this display layer: the
 * runtime emits structured cumulative counters and nothing else.
 */
import { expect, it } from 'vitest';

import type { RuntimeActivity } from '@excitedjs/dreamux-types';

import { tokenUsageSummary } from '../src/cot/card.js';

type TokenUsage = Extract<RuntimeActivity, { kind: 'token.usage' }>;

function event(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return {
    kind: 'token.usage',
    occurredAt: 1,
    id: 'turn-1',
    inputTokens: 0,
    outputTokens: 0,
    context: null,
    ...overrides,
  };
}

it('renders context as a percentage when the runtime supplies a window', () => {
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 28_568,
        outputTokens: 69,
        context: { usedTokens: 14_500, windowTokens: 29_000 },
      }),
    ),
  ).toBe('ctx 50% | total=28.6k in=28.6k out=69');
});

it('renders context as the compacted used count when no window is known', () => {
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 28_531,
        outputTokens: 69,
        context: { usedTokens: 14_500, windowTokens: null },
      }),
    ),
  ).toBe('ctx 14.5k | total=28.6k in=28.5k out=69');
});

it('renders context as n/a when the runtime reports no context at all', () => {
  expect(tokenUsageSummary(event({ inputTokens: 10, outputTokens: 5 }))).toBe(
    'ctx n/a | total=15 in=10 out=5',
  );
});

it.each([
  [0, '0'],
  [69, '69'],
  [999, '999'],
  [1_000, '1k'],
  [28_637, '28.6k'],
  [999_949, '999.9k'],
  [999_950, '1m'],
  [1_450_000, '1.5m'],
  [999_950_000, '1b'],
  [1_250_000_000, '1.3b'],
])('compacts %i tokens as %s', (count, formatted) => {
  expect(
    tokenUsageSummary(event({ inputTokens: count, outputTokens: 0 })),
  ).toBe(`ctx n/a | total=${formatted} in=${formatted} out=0`);
});

it('appends compact speed and cache hit rate when present', () => {
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 2_100_000,
        outputTokens: 24_400,
        context: { usedTokens: 16_000, windowTokens: 200_000 },
        speed: { outputTokens: 423, generationMs: 10_000 },
        cache: { cachedTokens: 830, cacheBaseTokens: 1_000 },
      }),
    ),
  ).toBe('ctx 8% | total=2.1m in=2.1m out=24.4k | 42.3 tok/s | cache 83%');
});

it('drops trailing .0 on integer tok/s and renders only whichever optional metric is valid', () => {
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 1_000,
        outputTokens: 200,
        speed: { outputTokens: 200, generationMs: 5_000 },
      }),
    ),
  ).toBe('ctx n/a | total=1.2k in=1k out=200 | 40 tok/s');

  expect(
    tokenUsageSummary(
      event({
        inputTokens: 1_000,
        outputTokens: 200,
        cache: { cachedTokens: 0, cacheBaseTokens: 1_000 },
      }),
    ),
  ).toBe('ctx n/a | total=1.2k in=1k out=200 | cache 0%');
});

it('rounds exact half-up speed and cache ties without floating-point drift', () => {
  // 34 / 1.088 = 31.25 tok/s -> 31.3; 14720 / 25600 = 57.5% -> 58%
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 25_600,
        outputTokens: 34,
        speed: { outputTokens: 34, generationMs: 1_088 },
        cache: { cachedTokens: 14_720, cacheBaseTokens: 25_600 },
      }),
    ),
  ).toBe('ctx n/a | total=25.6k in=25.6k out=34 | 31.3 tok/s | cache 58%');
});

it('omits speed or cache segments when their denominator is zero', () => {
  expect(
    tokenUsageSummary(
      event({
        inputTokens: 10,
        outputTokens: 5,
        speed: { outputTokens: 5, generationMs: 0 },
        cache: { cachedTokens: 0, cacheBaseTokens: 0 },
      }),
    ),
  ).toBe('ctx n/a | total=15 in=10 out=5');
});
