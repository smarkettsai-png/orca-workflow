import os from 'node:os';
import path from 'node:path';

const APP_DIR_NAME = 'orca-workflow';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveHome(
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
) {
  const isWindows = platform === 'win32';
  const p = isWindows ? path.win32 : path.posix;

  if (nonEmpty(env?.ORCA_WORKFLOW_HOME)) {
    const override = env.ORCA_WORKFLOW_HOME;
    return p.isAbsolute(override) ? override : p.resolve(override);
  }

  if (isWindows && nonEmpty(env?.LOCALAPPDATA)) {
    const target = p.join(env.LOCALAPPDATA, APP_DIR_NAME);
    return p.isAbsolute(target) ? target : p.resolve(target);
  }

  if (!isWindows && nonEmpty(env?.XDG_STATE_HOME)) {
    const target = p.join(env.XDG_STATE_HOME, APP_DIR_NAME);
    return p.isAbsolute(target) ? target : p.resolve(target);
  }

  if (!nonEmpty(homedir)) {
    throw new Error('Cannot resolve state home directory: homedir is empty.');
  }

  const fallback = p.join(homedir, '.local', 'state', APP_DIR_NAME);
  return p.isAbsolute(fallback) ? fallback : p.resolve(fallback);
}
