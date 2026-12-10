// One cache per machine for pinned tool binaries, rule sources, tool data (an offline vulnerability database) and the
// workspace members' base clones: FACTORY_CACHE_DIR, else the platform's user cache folder. `factory prune` removes what
// no configuration pins.
import os from 'node:os';
import path from 'node:path';

export function machineCache(env = process.env) {
  if (env.FACTORY_CACHE_DIR) return env.FACTORY_CACHE_DIR;
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ai-app-factory', 'cache');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ai-app-factory');
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ai-app-factory');
}
