import type { DreamuxPlugin } from '@excitedjs/dreamux-types';

import { createUnagentAgentRuntimeProvider } from './provider.js';

/**
 * The built-in unAgent plugin, loaded by Dreamux when registered as
 * `builtin:unagent`. Contributes the Agent Runtime provider under the name
 * `unagent`, which config addresses as `builtin:unagent`.
 */
export function createUnagentPlugin(): DreamuxPlugin {
  return {
    name: 'unagent',
    contribute(host) {
      host.agentRuntimeProviders.contribute(
        'unagent',
        createUnagentAgentRuntimeProvider(),
      );
    },
  };
}

export default createUnagentPlugin;
