// The third-party actions the factory's GitHub workflows and actions use, each pinned by commit: a tag can be moved, and
// the workflow linters (zizmor's unpinned-uses) fail a pull request that brings an action pinned only by tag. The
// templates name an action by its major tag (`actions/checkout@v4`), which stays readable; render writes the commit, with
// the release it is in as a comment. One table for every rendered workflow, the analysis jobs' included.
export const ACTION_PINS = {
  'actions/checkout@v4': { sha: '34e114876b0b11c390a56381ad16ebd13914f8d5', release: 'v4.3.1' },
  'actions/setup-node@v4': { sha: '49933ea5288caeca8642d1e84afbd3f7d6820020', release: 'v4.4.0' },
  'actions/upload-artifact@v4': { sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02', release: 'v4.6.2' },
  'actions/download-artifact@v4': { sha: 'd3f86a106a0bac45b974a628896c90dbdf5c8093', release: 'v4.3.0' },
  'astral-sh/setup-uv@v6': { sha: 'd0cc045d04ccac9d8b7881df0226f9e82c39688e', release: 'v6.8.0' },
};

// `owner/name@tag` as a `uses:` value pinned by commit, with its release as a trailing comment.
export function pinnedUses(ref) {
  const pin = ACTION_PINS[ref];
  if (!pin) throw new Error(`no commit pin for ${ref}: add it to ACTION_PINS (scripts/pipeline/lib/action-pins.mjs)`);
  return `${ref.slice(0, ref.lastIndexOf('@'))}@${pin.sha} # ${pin.release}`;
}

// Every `uses: owner/name@tag` line of a workflow or action pinned by commit. A local action (`./...`) and a reference
// already pinned by commit stay as they are; an action the table does not know fails the render, so a template cannot
// bring an unpinned one.
export function pinActions(text) {
  return text.replace(/^(\s*-?\s*uses:\s*)([\w.-]+\/[\w./-]+@[\w.-]+)[ \t]*$/gm, (line, lead, ref) => (/@[0-9a-f]{40}$/.test(ref) ? line : `${lead}${pinnedUses(ref)}`));
}
