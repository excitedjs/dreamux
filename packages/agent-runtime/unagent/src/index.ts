import type { AgentRuntimeProviderFactory } from '@excitedjs/dreamux-types';

import type { UnagentConfig } from './config.js';
import { createUnagentAgentRuntimeProvider } from './provider.js';

export { createUnagentAgentRuntimeProvider } from './provider.js';
export { createUnagentPlugin } from './plugin.js';
export {
  DEFAULT_UNAGENT_BIN,
  defaultUnagentConfig,
  readUnagentConfig,
  type UnagentConfig,
} from './config.js';

const providerFactory: AgentRuntimeProviderFactory<UnagentConfig> = () =>
  createUnagentAgentRuntimeProvider();
export default providerFactory;
