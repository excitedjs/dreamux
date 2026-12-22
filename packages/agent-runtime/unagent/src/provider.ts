import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeProvider,
} from '@excitedjs/dreamux-types';

import { readUnagentRecentActivity } from './activity-reader.js';
import {
  DEFAULT_UNAGENT_BIN,
  readUnagentConfig,
  type UnagentConfig,
} from './config.js';
import { unagentAgentRuntimeDiagnostic } from './diagnostic.js';
import { resolveUnagentHome } from './paths.js';
import { UnagentRuntime } from './runtime.js';

/** Create the external unAgent headless daemon Agent Runtime provider. */
export function createUnagentAgentRuntimeProvider(): AgentRuntimeProvider<UnagentConfig> {
  return {
    diagnostic: unagentAgentRuntimeDiagnostic,
    operatorStateRoot: (env) => resolveUnagentHome(env),
    onboard: {
      async collect(_context, prompts): Promise<Record<string, unknown>> {
        const bin = await prompts.text({
          message: 'unAgent daemon binary',
          initialValue: DEFAULT_UNAGENT_BIN,
          required: true,
        });
        return { bin };
      },
    },
    config: {
      read(rawConfig, context) {
        return readUnagentConfig(rawConfig, context.file, context.prefix);
      },
    },
    readRecentActivity: readUnagentRecentActivity,
    async createRuntime(
      context: AgentRuntimeCreateContext<UnagentConfig>,
    ): Promise<AgentRuntime> {
      // outputSchema is capability-gated after initialize() in UnagentRuntime.start():
      // older daemons without turn.outputSchema reject with unsupportedFeatureError then.
      return new UnagentRuntime(context);
    },
  };
}
