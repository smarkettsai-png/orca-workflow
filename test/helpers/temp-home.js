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
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        fs.rmSync(home, { recursive: true, force: true });
        return;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code) || Date.now() > deadline) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }

  return { home, env, cleanup };
}
