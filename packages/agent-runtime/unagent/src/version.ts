/**
 * Version parser for `unagent-daemon --version` output.
 *
 * Released `@unagent/cli@0.1.5` does not yet ship `unagent-daemon`,
 * `--version`, or the `session.options` capability (submitted in
 * `unagent-dev/unagent#3`). Therefore, this module validates the `--version`
 * format only (semver or `dev`), while the real compatibility gate is the
 * daemon `initialize` capability check (`session.options`) during startup.
 */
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

export function isValidUnagentVersion(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === 'dev' || parseUnagentVersion(trimmed) !== null;
}
