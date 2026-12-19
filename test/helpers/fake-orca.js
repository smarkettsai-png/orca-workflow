import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FAKE_ORCA_PATH = fileURLToPath(
  new URL('../fake-orca/fake-orca.js', import.meta.url),
);

export function makeFakeOrca(rules = [], options = {}) {
  const dir =
    options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'orca-workflow-fake-'));
  const ownsDir = options.dir === undefined;
  const scenarioPath = path.join(dir, 'scenario.json');
  const logPath = path.join(dir, 'calls.jsonl');

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(scenarioPath, JSON.stringify(rules, null, 2), 'utf8');

  const baseEnv = options.env ?? process.env;
  const env = {
    ...baseEnv,
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, FAKE_ORCA_PATH]),
    ORCA_FAKE_SCENARIO: scenarioPath,
    ORCA_FAKE_LOG: logPath,
  };

  function readCalls() {
    try {
      const content = fs.readFileSync(logPath, 'utf8');
      return content
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  function cleanup() {
    if (ownsDir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return { env, readCalls, cleanup, scenarioPath, logPath };
}
