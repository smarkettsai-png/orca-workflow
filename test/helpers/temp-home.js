import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTempHome(baseEnv = process.env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-workflow-home-'));
  const env = {
    ...baseEnv,
    ORCA_WORKFLOW_HOME: home,
  };

  function cleanup() {
    fs.rmSync(home, { recursive: true, force: true });
  }

  return { home, env, cleanup };
}
