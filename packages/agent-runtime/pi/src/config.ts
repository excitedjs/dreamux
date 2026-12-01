import {
  readOptionalString,
  readStringArray,
  readStringRecord,
  RuleViolation,
} from '@excitedjs/dreamux-utils';

/**
 * Operator configuration for `npm:@excitedjs/agent-runtime-pi`.
 *
 * `bin` selects the Pi CLI executable; `model` and `effort` map to `--model`
 * and `--thinking` ahead of `extra_args` (`null` defers to Pi's own defaults);
 * `extra_args` and `extra_env` pass through verbatim.
 */
export interface PiConfig {
  bin: string;
  model: string | null;
  effort: string | null;
  extra_args: string[];
  extra_env: Record<string, string>;
}

export const DEFAULT_PI_BIN = 'pi';

export function defaultPiConfig(): PiConfig {
  return {
    bin: DEFAULT_PI_BIN,
    model: null,
    effort: null,
    extra_args: [],
    extra_env: {},
  };
}

function readOptionalNonEmptyString(
  raw: Record<string, unknown>,
  key: string,
  file: string,
  prefix: string,
): string | null {
  const value = readOptionalString(raw, key, file, prefix);
  if (value !== null && value.trim() === '') {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}${key} must be a non-empty string`,
    );
  }
  return value;
}

export function readPiConfig(
  raw: Record<string, unknown>,
  file: string,
  prefix: string,
): PiConfig {
  const defaults = defaultPiConfig();
  const bin = readOptionalString(raw, 'bin', file, prefix) ?? defaults.bin;
  if (bin.trim() === '') {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}bin must be a non-empty string`,
    );
  }
  return {
    bin,
    model: readOptionalNonEmptyString(raw, 'model', file, prefix),
    effort: readOptionalNonEmptyString(raw, 'effort', file, prefix),
    extra_args: readStringArray(
      raw,
      'extra_args',
      defaults.extra_args,
      file,
      prefix,
    ),
    extra_env: readStringRecord(
      raw,
      'extra_env',
      defaults.extra_env,
      file,
      prefix,
    ),
  };
}
