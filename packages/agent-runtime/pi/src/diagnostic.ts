import type {
  AgentRuntimeBinCheck,
  AgentRuntimeDiagnosticCapability,
  AgentRuntimeDiagnosticContext,
  AgentRuntimeDiagnosticResult,
} from '@excitedjs/dreamux-types';

import { DEFAULT_PI_BIN, type PiConfig } from './config.js';
import { MIN_PI_VERSION, piVersionSatisfies } from './version.js';

type DiagnosticContext = AgentRuntimeDiagnosticContext<PiConfig>;

export const piAgentRuntimeDiagnostic: AgentRuntimeDiagnosticCapability<PiConfig> =
  {
    binChecks(context): AgentRuntimeBinCheck[] {
      return [
        {
          name: 'Pi CLI binary',
          bin: context.config.bin || DEFAULT_PI_BIN,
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
        if (!piVersionSatisfies(version)) {
          errors.push(
            `Pi reported ${version.trim() || '<empty>'}; requires pi >= ${MIN_PI_VERSION}`,
          );
        }
      } catch (error) {
        errors.push(
          `Could not determine Pi version: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return {
        ok: errors.length === 0,
        detail: `Pi RPC: ${version.trim() || 'version unavailable'}`,
        errors,
      };
    },
  };
