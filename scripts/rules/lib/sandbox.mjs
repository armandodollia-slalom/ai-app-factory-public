// The sandbox of the code the rule gate runs that the change controls (spike GEN-20 prerequisite for GEN-25 and GEN-26;
// council round 3, SOL-15: change-controlled code never shares a trust domain with the gate). Building a prover's files
// runs the prover's code (Lean elaborates `run_cmd` and macros with IO; Rust runs `build.rs` and procedural macros); the
// differential test's code side runs the application; a language server loads the change's project. Each runs here:
// write access to its own folders only, no network (unless a step names it: a dependency restore), and, through
// `gateSandbox`, an environment with no secret in it and the user's home hidden except the toolchains and caches it needs,
// so it can neither read a credential nor write the gate's files, lock or results. macOS `sandbox-exec`, Linux
// bubblewrap (`bwrap`). Where neither is available the step does not run: the gate fails closed and says why.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALL_ROOT } from '../../pipeline/lib/config.mjs';
import { CHILD_ENV, expandHome, isInside, onPath } from '../../pipeline/lib/util.mjs';
import { credentialNames } from '../../pipeline/lib/redact.mjs';

export class SandboxError extends Error {}

// A new folder for sandboxed steps, at a short path: a local socket a step makes (a build host's pipe, .NET's in its
// TMPDIR) must fit a socket path (104 bytes on macOS) inside the step's folder, the only place it may make one. Its real
// path (council round 12, SOL-46: /tmp is a link on macOS).
export const stepRoot = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), prefix)));

const REAPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'reaper.mjs');

const real = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p);

// The mach services a sandboxed step may look up on macOS (council round 5, R5-1: LaunchServices, reached by `open` or
// any app framework, starts an app outside the sandbox that outlives the step, so every other service is denied): what
// the C library itself asks for (user and group lookups, the per-user folders, notifications, preferences), and, for a
// step with the network, the name resolver and certificate trust. A pack or kernel adds its toolchain's (`sandbox.mach`).
const MACH = ['com.apple.system.opendirectoryd.libinfo', 'com.apple.bsd.dirhelper', 'com.apple.system.notification_center', 'com.apple.cfprefsd.daemon', 'com.apple.cfprefsd.agent'];
const MACH_NETWORK = ['com.apple.dnssd.service', 'com.apple.SystemConfiguration.configd', 'com.apple.SystemConfiguration.DNSConfiguration', 'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.SecurityServer'];

// A macOS sandbox profile (council round 6, the owner's ruling: default-deny): nothing but what a step needs. It may
// fork and run programs (never `/usr/bin/open`), signal its own processes and read its own process's information, read
// system settings (sysctl) and every file but the contents of `hidden` folders other than the `readable` ones inside
// them, write `writable` (and the null devices, and `socketPaths`' sockets), make local sockets inside `sockets` (the
// step's own folder: a language server's pipe; never the Docker daemon's or another service's, council round 4, R4-1)
// and at `socketPaths` (a toolchain's own, at a path it fixes: Roslyn's build host at /tmp/<guid>), look up the mach
// services MACH (and `mach`), and reach the network only when `network`. Everything else is denied: user preferences
// (cfprefsd writes and reads them outside the step's folder: C6-F), shared memory, Apple events, LaunchServices, other
// processes' information.
const macProfile = (writable, { network = false, hidden = [], readable = [], sockets, socketPaths = [], mach = [] }) => {
  const own = [`(subpath ${JSON.stringify(real(sockets))})`, ...socketPaths.map((p) => `(regex #${JSON.stringify(p)})`)];
  const services = [...MACH, ...(network ? MACH_NETWORK : []), ...mach];
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec*)',
    '(deny process-exec (literal "/usr/bin/open"))',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target self))',
    '(allow sysctl-read)',
    '(allow file-read*)',
    ...hidden.map((h) => `(deny file-read-data (subpath ${JSON.stringify(real(h))}))`),
    ...(hidden.length ? [`(allow file-read-data ${[...readable, ...writable].map((r) => `(subpath ${JSON.stringify(real(r))})`).join(' ')})`] : []),
    `(allow file-write* ${writable.map((w) => `(subpath ${JSON.stringify(real(w))})`).join(' ')} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    ...socketPaths.map((p) => `(allow file-write* (require-all (regex #${JSON.stringify(p)}) (vnode-type SOCKET)))`),
    '(allow file-ioctl)',
    '(allow system-socket)',
    `(allow mach-lookup ${services.map((s) => `(global-name ${JSON.stringify(s)})`).join(' ')})`,
    ...own.map((o) => `(allow network* (local unix-socket ${o}) (remote unix-socket ${o}))`),
    // The network, for a step that has it: IP, and the system resolver's socket (getaddrinfo asks mDNSResponder); never
    // another service's socket.
    ...(network ? ['(allow network* (local ip) (remote ip))', '(allow network* (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'] : []),
  ].join('\n');
};

// The bubblewrap arguments: the root read-only, `hidden` folders replaced by empty ones with the `readable` folders inside
// them read-only again, `writable` writable, a fresh /tmp, an empty /run (no service's socket, the Docker daemon's
// included: R4-1), no network (unless `network`; a network namespace of its own also takes the abstract sockets away).
// A step with the network keeps the name resolver's file: where /etc/resolv.conf links into /run (systemd-resolved, as
// on GitHub's Ubuntu runners) the empty /run took it, and the restore could not resolve nuget.org (dogfood c48).
export const bwrapArgs = (writable, { network = false, hidden = [], readable = [], resolv = '/etc/resolv.conf' } = {}) => [
  '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
  ...[...new Set(['/run', ...['/var/run'].filter((p) => fs.existsSync(p)).map(real)])].flatMap((p) => ['--tmpfs', p]),
  ...(network && fs.existsSync(resolv) && real(resolv) !== resolv ? ['--ro-bind', real(resolv), real(resolv)] : []),
  ...hidden.flatMap((h) => ['--tmpfs', real(h)]),
  ...readable.filter((r) => fs.existsSync(r) && [...hidden, '/tmp'].some((h) => isInside(real(r), real(h)))).flatMap((r) => ['--ro-bind', real(r), real(r)]),
  ...writable.flatMap((w) => ['--bind', real(w), real(w)]),
  ...(network ? [] : ['--unshare-net']),
  // A process namespace of its own: nothing the step starts outlives it (council round 3, R3-5).
  '--unshare-pid', '--die-with-parent', '--',
];

// `cmd args` wrapped to run with write access to `writable` only (unix sockets inside its first folder only), no network
// unless `network`, and the contents of `hidden` folders unreadable but for `readable`. Throws SandboxError when this
// machine has no sandbox (`platform` and `available` are for tests). Only gateSandbox calls it.
function sandboxed(cmd, args, { writable, network = false, hidden = [], readable = [], socketPaths = [], mach = [], platform = process.platform, available = onPath }) {
  // sandbox-exec has no process namespace: the reaper kills the step's whole process group when it ends (R3-5).
  if (platform === 'darwin' && available('sandbox-exec')) return { cmd: process.execPath, args: [REAPER, '--', 'sandbox-exec', '-p', macProfile(writable, { network, hidden, readable, sockets: writable[0], socketPaths, mach }), cmd, ...args] };
  if (platform === 'linux' && available('bwrap')) return { cmd: 'bwrap', args: [...bwrapArgs(writable, { network, hidden, readable }), cmd, ...args] };
  throw new SandboxError(`no sandbox for the code the change controls on ${platform}: install bubblewrap (bwrap) on Linux; macOS has sandbox-exec. It does not run without one`);
}

// The variables every step of the gate that runs change-controlled code keeps from the gate's environment: an allow-list
// of where the tools are and how text is read. A pack or a kernel names its own toolchain's (`sandbox.keep`); nothing
// else (no token, key or credential of the gate's, whatever its name) reaches the step.
const KEPT = [...CHILD_ENV, 'LANGUAGE', 'TERM', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'WINDIR'];

// No process may hold a credential in its environment while a step of the gate runs (council round 7): on macOS a step
// reads the environment any process of the user started with (sysctl KERN_PROCARGS2). A credential is what redaction
// calls one (redact.mjs isCredential, the one definition, R7-CC-1). `env` without its credentials, and them alone.
const split = (env, keep) => {
  const held = new Set(credentialNames(env));
  return Object.fromEntries(Object.entries(env).filter(([k]) => held.has(k) === keep));
};
export const withoutCredentials = (env) => split(env, false);
export const credentialsOf = (env) => split(env, true);

// The allow-listed variables of the gate's environment for a step with the sandbox `own` (its `keep`).
export const gateEnv = (own = {}) => {
  const keep = new Set([...KEPT, ...(own.keep ?? [])]);
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.has(k) || /^LC_[A-Z]+$/.test(k)));
};

// A sandboxed step of the gate: `cmd args` wrapped, and its environment. `dir` is the step's own folder (writable: its
// temp and tool caches, its local sockets), `writable` any other folder it may write, `readable` other folders it needs
// inside the user's home (hidden but for these, the checkout, the factory's install, the pack's rule tooling, the
// configured toolchains, node, the PATH entries there and the program `cmd` itself, each with its install prefix). `env`:
// the step's own variables (a
// language server's, from the pack), never the gate's secrets. The pack's `sandbox` (rules.json), or a kernel's own
// (`sandbox`), adds:
//   keep      its toolchain's variables of the gate's environment to keep
//   env       its own variables (`{dir}` the step's folder, `{shared}` the folder its steps share (`shared`, else the
//             step's), `{home}` the user's: caches, offline switches), `online` those of a step that reaches the network;
//             a surface check's step adds its own (`stepEnv`, `{restored}` the folder its restore fetched into: `restored`)
//   packages  its package cache (home-relative), read by every step and named `{packages}` in `env` (and in its
//             `surface.trusted`)
//   readable  the other folders of the home it reads (home-relative: tool homes)
//   writable  the system folders its toolchain must write (absolute: inter-process locks)
//   sockets   on macOS, the paths of the local sockets its toolchain makes outside the step's folder (regular expressions
//             of real paths in the sandbox profile's language, which has no `{n}`; on Linux /tmp is the step's own)
//   mach      on macOS, the mach services its toolchain looks up beyond the C library's (MACH)
export function gateSandbox(config, cmd, args, { dir, shared = dir, writable = [], readable = [], hide = [], network = false, env = {}, stepEnv, restored, tooling = null, pack = null, sandbox = null, home = os.homedir(), platform, available }) {
  const own = sandbox ?? pack?.rules?.sandbox ?? {};
  const kept = gateEnv(own);
  // The step's folder exists before its profile names it by its real path (/tmp is /private/tmp on macOS).
  fs.mkdirSync(dir, { recursive: true });
  // A pack's system folders the toolchain must write (its `writable`: inter-process locks), created if they are missing.
  const system = (own.writable ?? []).map((w) => (fs.mkdirSync(w, { recursive: true }), w));
  const wrapped = sandboxed(cmd, args, { writable: [dir, ...writable, ...system], network, hidden: [home, ...hide], readable: homeReadable(config, { own, kept, readable, tooling, home, cmd }), socketPaths: own.sockets, mach: own.mach, platform, available });
  return { ...wrapped, env: { ...kept, ...stepVars(own, { kept, dir, shared, home, network, packDir: pack?.dir, stepEnv, restored }), ...env } };
}

// A pack's package cache (its `sandbox.packages`, home-relative), or null: the folder the gate's environment names in the
// variable the pack sets to `{packages}` (NUGET_PACKAGES), when it names one, so the server verified is the one that runs.
export function packagesDir(own, { env = process.env, home = os.homedir() } = {}) {
  if (!own?.packages) return null;
  const named = Object.entries(own.env ?? {}).find(([k, v]) => v === '{packages}' && env[k]);
  return named ? env[named[0]] : path.join(home, own.packages);
}

// What a sandboxed step reads inside the user's home: the checkout, the factory, the pack's rule tooling, node, the
// configured toolchains, the PATH entries there with their install prefix, the program the step runs (`cmd`, as named
// and through its links: a language server configured by its path, off PATH, read its own files: council round 13), the
// pack's tool homes and caches.
function homeReadable(config, { own, kept, readable, tooling, home, cmd = null }) {
  const program = path.isAbsolute(String(cmd ?? '')) ? [path.dirname(cmd), path.dirname(real(cmd))] : [];
  const prefixes = [...(kept.PATH ?? '').split(path.delimiter), ...program].filter((p) => p && isInside(path.resolve(p), home)).flatMap((p) => [p, path.dirname(p)]);
  const gate = [config.root, INSTALL_ROOT, tooling, path.dirname(path.dirname(process.execPath)), ...Object.values(config.rules?.toolchains ?? {})].filter(Boolean).map((p) => expandHome(String(p)));
  const toolHomes = (own.keep ?? []).map((k) => kept[k]).filter(Boolean);
  const packages = packagesDir(own, { env: kept, home });
  return [...gate, ...readable, ...prefixes, ...toolHomes, ...(own.readable ?? []).map((r) => path.join(home, r)), ...(packages ? [packages] : [])].filter((p) => fs.existsSync(p));
}

// A sandboxed step's own variables: its home and temp folder in its folder `dir` (what a tool writes per user lands
// there), and the pack's (`{dir}` that folder, `{home}` the user's real one, where the package caches are; such a variable
// gives way to one the gate's environment already sets), with its `online` ones for a step that reaches the network and
// the step's own (`stepEnv`), each filled here, the one place the placeholders are.
function stepVars(own, { kept, dir, shared, home, network, packDir, stepEnv = {}, restored = null }) {
  const tmp = path.join(dir, 'tmp');
  const ownHome = path.join(dir, 'home');
  for (const d of [tmp, ownHome]) fs.mkdirSync(d, { recursive: true });
  const places = { packages: packagesDir(own, { env: kept, home }) ?? '', dir, shared, home, pack: packDir ?? '{pack}', restored: restored ?? '{restored}' };
  const fill = (v) => String(v).replace(/\{(packages|dir|shared|home|pack|restored)\}/g, (_, name) => places[name]);
  const packVars = Object.entries({ ...(own.env ?? {}), ...(network ? own.online ?? {} : {}), ...stepEnv }).filter(([k, v]) => k !== '$comment' && !(/\{(home|packages)\}/.test(String(v)) && kept[k]));
  return { HOME: ownHome, TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: path.join(dir, 'cache'), ...Object.fromEntries(packVars.map(([k, v]) => [k, fill(v)])) };
}
