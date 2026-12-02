/**
 * Minimum Pi coding agent CLI version required by this provider:
 * - 0.99.0 introduced built-in MCP (`pi.registerMcpServer`) and RPC prompt
 *   `disposition` (`started` / `queued` / `handled`);
 * - 1.1.0 added `aborted` to `agent_settled` events so aborted runs are
 *   distinguishable from normal completions without guessing.
 */
export const MIN_PI_VERSION = '1.1.0';

const SEMVER_PATTERN = /\b(\d+)\.(\d+)\.(\d+)\b/;

export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parsePiVersion(raw: string): SemverTuple | null {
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

export function piVersionSatisfies(
  raw: string,
  minimum: string = MIN_PI_VERSION,
): boolean {
  const actual = parsePiVersion(raw);
  const min = parsePiVersion(minimum);
  if (actual === null || min === null) return false;
  return compareSemver(actual, min) >= 0;
}
