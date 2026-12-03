// The factory's Windows launcher, `.factory/bin/factory.cmd`: `factory render` writes it from the template below and
// commits it with `text eol=crlf` (cmd.exe misreads labels and `goto` in a file with LF line ends), so it checks out
// with other bytes than its blob. The rule gate exempts it from its export and attribute checks only while it is
// byte for byte the template the factory renders (council round 12, the lead's decision on the owner's open item): any
// other content fails like any other file.
import fs from 'node:fs';
import path from 'node:path';

export const CMD_LAUNCHER = Object.freeze({ path: '.factory/bin/factory.cmd', template: 'shim/factory.cmd', attributes: 'text eol=crlf' });

// Whether `rel` (a checkout path of the checkout `root`) is the launcher, holding exactly the bytes the factory at
// `installRoot` renders.
export function renderedLauncher(installRoot, root, rel) {
  if (rel !== CMD_LAUNCHER.path) return false;
  try {
    return fs.readFileSync(path.join(root, rel)).equals(fs.readFileSync(path.join(installRoot, 'templates', CMD_LAUNCHER.template)));
  } catch {
    return false;
  }
}
