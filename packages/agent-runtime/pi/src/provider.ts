import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeProvider,
} from '@excitedjs/dreamux-types';
import { unsupportedFeatureError } from '@excitedjs/dreamux-utils';

import { readPiRecentActivity } from './activity-reader.js';
import { DEFAULT_PI_BIN, readPiConfig, type PiConfig } from './config.js';
import { piAgentRuntimeDiagnostic } from './diagnostic.js';
import { resolvePiAgentDir } from './paths.js';
import { PiRuntime } from './runtime.js';

/** Create the external Pi CLI (`pi --mode rpc`) Agent Runtime provider. */
export function createPiAgentRuntimeProvider(): AgentRuntimeProvider<PiConfig> {
  return {
    diagnostic: piAgentRuntimeDiagnostic,
    operatorStateRoot: (env) => resolvePiAgentDir(env),
    onboard: {
      async collect(_context, prompts): Promise<Record<string, unknown>> {
        const bin = await prompts.text({
          message: 'Pi CLI binary',
          initialValue: DEFAULT_PI_BIN,
          required: true,
        });
        return { bin };
      },
    },
    config: {
      read(rawConfig, context) {
        return readPiConfig(rawConfig, context.file, context.prefix);
      },
    },
    readRecentActivity: readPiRecentActivity,
    async createRuntime(
      context: AgentRuntimeCreateContext<PiConfig>,
    ): Promise<AgentRuntime> {
      if (context.outputSchema !== undefined) {
        throw unsupportedFeatureError(
          'outputSchema',
          'Pi CLI RPC mode does not support neutral structured output',
        );
      }
      return new PiRuntime(context);
    },
  };
}
