import type {
  AgentRuntimeBinCheck,
  AgentRuntimeDiagnosticCapability,
  AgentRuntimeDiagnosticContext,
  AgentRuntimeDiagnosticResult,
} from '@excitedjs/dreamux-types';

import { DEFAULT_UNAGENT_BIN, type UnagentConfig } from './config.js';
import { MIN_UNAGENT_VERSION, unagentVersionSatisfies } from './version.js';

type DiagnosticContext = AgentRuntimeDiagnosticContext<UnagentConfig>;

export const unagentAgentRuntimeDiagnostic: AgentRuntimeDiagnosticCapability<UnagentConfig> =
  {
    binChecks(context): AgentRuntimeBinCheck[] {
      return [
        {
          name: 'unAgent daemon binary',
          bin: context.config.bin || DEFAULT_UNAGENT_BIN,
          args: ['--version'],
        },
      ];
    },
    async runDiagnostic(
      context: DiagnosticContext,
      runner,
    ): Promise<AgentRuntimeDiagnosticResult> {
      const errors: string[] = [];
      let version = '';
      try {
        version = await runner.capture(context.config.bin, ['--version'], {
          env: { ...context.env, ...context.config.extra_env },
        });
        if (!unagentVersionSatisfies(version)) {
          errors.push(
            `unagent-daemon reported ${version.trim() || '<empty>'}; requires unagent-daemon >= ${MIN_UNAGENT_VERSION}`,
          );
        }
      } catch (error) {
        errors.push(
          `Could not determine unAgent daemon version: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return {
        ok: errors.length === 0,
        detail: `unAgent daemon RPC: ${version.trim() || 'version unavailable'}`,
        errors,
      };
    },
  };
