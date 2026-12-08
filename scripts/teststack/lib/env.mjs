// The environment of the test stack's processes. Kept apart from the CLI so a harness site that starts the stack
// (feature verification's slots, implement's stack adapter) can build it without importing the CLI.
import { isolatedEnv } from '../../pipeline/lib/isolation.mjs';

// The names the stack reads from the harness's environment itself: the keys of `stack.env` (fixed test values a
// shell variable overrides) and every store's `passwordEnv`. They are the stack's own settings, not the repository's
// secrets, so they stay in the isolated environment even when their name looks like a credential.
export function stackEnvNames(config) {
  const names = new Set(Object.keys(config.stack?.env ?? {}));
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.passwordEnv === 'string') names.add(value.passwordEnv);
    Object.values(value).forEach(walk);
  };
  walk(config.teststack);
  return [...names];
}

// What a process that runs or starts the stack gets: the isolated environment with the stack's own names kept. The
// teststack CLI isolates again from the environment it is given, so the sites that start it pass this one, not
// `repoEnv` (which has already dropped a credential-named `passwordEnv` or `stack.env` key).
export const stackChildEnv = (config, base = process.env) => isolatedEnv(config, base, { keep: stackEnvNames(config) });
