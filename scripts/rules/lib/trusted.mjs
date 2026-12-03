// The language server settings the rule gate trusts (SOL-12 and N4, council round 2): the base branch's `lsp` section
// (its servers, their prepare commands and the load and prepare timeouts), held on the gate's own config object
// (trustedConfig) under a symbol rather than as a setting, so nothing a change writes in its own settings reaches the
// surface check. A copy of the gate's config (a rule's fresh export, council round 4) keeps it.
const LSP = Symbol('the rule gate\'s trusted lsp settings');

export function withTrustedLsp(config, settings) {
  config[LSP] = settings;
  return config;
}

// The base branch's `lsp` section for a gate's config, or null outside the gate (the checkout's own settings apply).
export const trustedLsp = (config) => config?.[LSP] ?? null;
