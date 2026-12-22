import {
  readOptionalBoolean,
  readOptionalString,
  readStringArray,
  readStringRecord,
  RuleViolation,
} from '@excitedjs/dreamux-utils';

/**
 * Operator configuration for `npm:@excitedjs/agent-runtime-unagent`.
 *
 * `bin` selects the headless `unagent-daemon` executable; `data_dir`,
 * `settings`, and `profile` map to `--data-dir`, `--settings`, and `--profile`
 * (`null` uses unAgent's own defaults under `$UNAGENT_HOME` or `~/.unAgent`);
 * `auto_approve_injected_mcp` is opt-in (default `false`) and, when enabled,
 * auto-approves only Dreamux-injected MCP tools (`dreamux-<name>.*`) while
 * continuing to deny all other unattended approval prompts.
 * `auto_approve_agent_tools` defaults to `true` and auto-approves the exact
 * unAgent multi-agent/background coordination tools (`subagent`,
 * `start_agent`, `agent_send`, `agent_close`, `background_tasks`,
 * `background_task_output`, `background_task_kill`), which are kernel-bounded
 * orchestration primitives; their spawned children still face the normal
 * approval policy for shell/file tools. Set it to `false` to deny those too.
 */
export type UnagentApprovalMode = 'allow-all' | 'read-only' | 'ask';

const MAX_UNAGENT_MODEL_NAME_LENGTH = 128;
const MAX_UNAGENT_EFFORT_LENGTH = 64;

export interface UnagentConfig {
  bin: string;
  provider: string | null;
  model: string | null;
  effort: string | null;
  data_dir: string | null;
  settings: string | null;
  profile: string | null;
  auto_approve_injected_mcp: boolean;
  auto_approve_agent_tools: boolean;
  allowed_read_roots: string[];
  approval_mode: UnagentApprovalMode;
  extra_args: string[];
  extra_env: Record<string, string>;
}

export const DEFAULT_UNAGENT_BIN = 'unagent-daemon';

export function defaultUnagentConfig(): UnagentConfig {
  return {
    bin: DEFAULT_UNAGENT_BIN,
    provider: null,
    model: null,
    effort: null,
    data_dir: null,
    settings: null,
    profile: null,
    auto_approve_injected_mcp: false,
    auto_approve_agent_tools: true,
    allowed_read_roots: [],
    approval_mode: 'allow-all',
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

const readApprovalMode = (
  raw: Record<string, unknown>,
  file: string,
  prefix: string,
): UnagentApprovalMode => {
  const value =
    readOptionalString(raw, 'approval_mode', file, prefix) ?? 'allow-all';
  if (value !== 'allow-all' && value !== 'read-only' && value !== 'ask') {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}approval_mode must be "allow-all", "read-only", or "ask"`,
    );
  }
  return value;
};

const readAllowedReadRoots = (
  raw: Record<string, unknown>,
  file: string,
  prefix: string,
): string[] => {
  const roots = readStringArray(
    raw,
    'allowed_read_roots',
    defaultUnagentConfig().allowed_read_roots,
    file,
    prefix,
  );
  for (const root of roots) {
    if (root.trim() === '') {
      throw new RuleViolation(
        `dreamux config error in ${file}: ${prefix}allowed_read_roots entries must be non-empty paths`,
      );
    }
  }
  return roots;
};

export function readUnagentConfig(
  raw: Record<string, unknown>,
  file: string,
  prefix: string,
): UnagentConfig {
  const defaults = defaultUnagentConfig();
  const bin = readOptionalString(raw, 'bin', file, prefix) ?? defaults.bin;
  if (bin.trim() === '') {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}bin must be a non-empty string`,
    );
  }
  const provider = readOptionalNonEmptyString(raw, 'provider', file, prefix);
  const model = readOptionalNonEmptyString(raw, 'model', file, prefix);
  const effort = readOptionalNonEmptyString(raw, 'effort', file, prefix);
  if (provider !== null && model === null) {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}provider requires ${prefix}model to also be set`,
    );
  }
  if (
    provider === null &&
    model !== null &&
    model.length > MAX_UNAGENT_MODEL_NAME_LENGTH
  ) {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}model must be at most ${String(MAX_UNAGENT_MODEL_NAME_LENGTH)} characters`,
    );
  }
  if (effort !== null && effort.length > MAX_UNAGENT_EFFORT_LENGTH) {
    throw new RuleViolation(
      `dreamux config error in ${file}: ${prefix}effort must be at most ${String(MAX_UNAGENT_EFFORT_LENGTH)} characters`,
    );
  }
  return {
    bin,
    provider,
    model,
    effort,
    data_dir: readOptionalNonEmptyString(raw, 'data_dir', file, prefix),
    settings: readOptionalNonEmptyString(raw, 'settings', file, prefix),
    profile: readOptionalNonEmptyString(raw, 'profile', file, prefix),
    auto_approve_injected_mcp: readOptionalBoolean(
      raw,
      'auto_approve_injected_mcp',
      defaults.auto_approve_injected_mcp,
      file,
      prefix,
    ),
    auto_approve_agent_tools: readOptionalBoolean(
      raw,
      'auto_approve_agent_tools',
      defaults.auto_approve_agent_tools,
      file,
      prefix,
    ),
    allowed_read_roots: readAllowedReadRoots(raw, file, prefix),
    approval_mode: readApprovalMode(raw, file, prefix),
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
