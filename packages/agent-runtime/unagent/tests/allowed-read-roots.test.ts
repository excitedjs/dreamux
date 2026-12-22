import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { RuleViolation } from '@excitedjs/dreamux-utils';

import { readUnagentConfig } from '../src/config.js';
import {
  MAX_ALLOWED_READ_ROOTS,
  resolveAllowedReadRoots,
} from '../src/runtime.js';

describe('resolveAllowedReadRoots', () => {
  it('adds the host cache dir first and resolves config roots against cwd', () => {
    const roots = resolveAllowedReadRoots({
      cacheDir: '/home/u/.dreamux/cache',
      cwd: '/work/project',
      configRoots: ['/abs/one', 'relative/dir'],
    });
    expect(roots).toEqual([
      resolve('/home/u/.dreamux/cache'),
      resolve('/abs/one'),
      resolve('/work/project', 'relative/dir'),
    ]);
  });

  it('de-duplicates resolved roots and ignores empty entries', () => {
    const roots = resolveAllowedReadRoots({
      cacheDir: '/cache',
      cwd: '/work',
      configRoots: ['/cache', '  ', './sub/..', '/work'],
    });
    expect(roots).toEqual([resolve('/cache'), resolve('/work')]);
  });

  it('bounds the merged list to the unAgent protocol limit', () => {
    const tooMany = Array.from(
      { length: MAX_ALLOWED_READ_ROOTS },
      (_, i) => `/root/${i}`,
    );
    expect(() =>
      resolveAllowedReadRoots({
        cacheDir: '/cache',
        cwd: '/work',
        configRoots: tooMany,
      }),
    ).toThrow(/at most 32/);

    const exactlyMax = Array.from(
      { length: MAX_ALLOWED_READ_ROOTS - 1 },
      (_, i) => `/root/${i}`,
    );
    expect(
      resolveAllowedReadRoots({
        cacheDir: '/cache',
        cwd: '/work',
        configRoots: exactlyMax,
      }),
    ).toHaveLength(MAX_ALLOWED_READ_ROOTS);
  });
});

describe('allowed_read_roots config validation', () => {
  it('rejects empty or whitespace-only entries', () => {
    expect(() =>
      readUnagentConfig({ allowed_read_roots: ['/ok', '   '] }, 'c.toml', ''),
    ).toThrow(RuleViolation);
  });
});
