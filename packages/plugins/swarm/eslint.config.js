// Lint config for @excitedjs/dreamux-plugin-swarm.
//
// Enforces the shared synchronous-blocking-IO gate (issue #85) and the
// provider neutrality import boundary (issue #209): this plugin compiles
// strictly against @excitedjs/dreamux-types and never imports @excitedjs/dreamux.
import baseConfig, {
  withProviderImportBoundary,
} from '@excitedjs/eslint-config';

export default withProviderImportBoundary(baseConfig);
