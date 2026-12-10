// A configuration that cannot load (not JSON, an invalid setting): the CLIs print its message, never a stack trace.
// Its own module so the settings' readers (config.mjs, workspace.mjs) share it without importing each other.
import fs from 'node:fs';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'config';
  }
}

// A settings file's JSON, or null when the file does not exist. `label` names it in the error when it is not JSON.
export function readJsonFile(file, label) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${label} is not valid JSON: ${error.message}`);
  }
}
