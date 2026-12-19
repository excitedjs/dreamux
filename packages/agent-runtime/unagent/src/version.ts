/**
 * Minimum `@unagent/cli` version for the headless `unagent-daemon` binary.
 *
 * Runtime handshakes also verify the additive `session.options` capability when
 * Dreamux supplies per-session `systemPrompt` or `mcpServers`, so an older
 * daemon without upstream PR #3 fails loudly at startup instead of silently
 * dropping host options.
 */
export const MIN_UNAGENT_VERSION = '0.1.5';

const SEMVER_PATTERN = /\b(\d+)\.(\d+)\.(\d+)\b/;

export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseUnagentVersion(raw: string): SemverTuple | null {
  const match = SEMVER_PATTERN.exec(raw);
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function unagentVersionSatisfies(
  raw: string,
  minimum: string = MIN_UNAGENT_VERSION,
): boolean {
  if (raw.trim() === 'dev') return true;
  const actual = parseUnagentVersion(raw);
  const min = parseUnagentVersion(minimum);
  if (actual === null || min === null) return false;
  return compareSemver(actual, min) >= 0;
}
