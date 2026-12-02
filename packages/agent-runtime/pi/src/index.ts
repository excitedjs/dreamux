import type { AgentRuntimeProviderFactory } from '@excitedjs/dreamux-types';

import type { PiConfig } from './config.js';
import { createPiAgentRuntimeProvider } from './provider.js';

export { createPiAgentRuntimeProvider } from './provider.js';
export {
  DEFAULT_PI_BIN,
  defaultPiConfig,
  readPiConfig,
  type PiConfig,
} from './config.js';

const providerFactory: AgentRuntimeProviderFactory<PiConfig> = () =>
  createPiAgentRuntimeProvider();
export default providerFactory;
