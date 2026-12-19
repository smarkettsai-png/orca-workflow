#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function appendCallLog(logPath, entry) {
  if (!logPath) {
    return;
  }
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function formatStreamOutput(value) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

function readConsumedIndices(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return new Set();
    }
    throw error;
  }
}

function writeConsumedIndices(statePath, consumed) {
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify([...consumed]), 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function matchesPrefix(match, argv) {
  if (match === undefined || match === null) {
    return true;
  }
  if (!Array.isArray(match)) {
    return false;
  }
  if (match.length > argv.length) {
    return false;
  }
  return match.every((expected, index) => argv[index] === expected);
}

function matchesRule(rule, argv) {
  if (!matchesPrefix(rule?.match, argv)) {
    return false;
  }
  if (rule?.matchContains !== undefined && rule?.matchContains !== null) {
    if (!Array.isArray(rule.matchContains)) {
      return false;
    }
    for (const token of rule.matchContains) {
      if (typeof token !== 'string' || !argv.includes(token)) {
        return false;
      }
    }
  }
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const scenarioPath = process.env.ORCA_FAKE_SCENARIO;
  const logPath = process.env.ORCA_FAKE_LOG;

  appendCallLog(logPath, {
    argv,
    cwd: process.cwd(),
    time: new Date().toISOString(),
  });

  if (argv[0] === 'orchestration' && argv[1] === 'worker-start') {
    const specs = argv.filter((arg) => ['--task', '--spec', '--spec-file'].includes(arg));
    if (specs.length !== 1 || (argv.includes('--retry-of') && specs[0] !== '--task')) {
      process.stderr.write('fake-orca: choose one task or spec, --retry-of requires --task.\n');
      process.exitCode = 64;
      return;
    }
  }

  if (!scenarioPath) {
    process.stderr.write('fake-orca: ORCA_FAKE_SCENARIO is not set.\n');
    process.exitCode = 64;
    return;
  }

  let rules;
  try {
    const raw = fs.readFileSync(scenarioPath, 'utf8');
    rules = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(
      `fake-orca: failed to read scenario file "${scenarioPath}": ${error.message}\n`,
    );
    process.exitCode = 64;
    return;
  }

  if (!Array.isArray(rules)) {
    process.stderr.write('fake-orca: scenario file must contain a JSON array of rules.\n');
    process.exitCode = 64;
    return;
  }

  const statePath = `${scenarioPath}.consumed.json`;
  const consumed = readConsumedIndices(statePath);

  const matchedIndex = rules.findIndex(
    (rule, index) => !consumed.has(index) && matchesRule(rule, argv),
  );

  if (matchedIndex === -1) {
    process.stderr.write(
      `fake-orca: no matching rule for argv ${JSON.stringify(argv)}\n`,
    );
    process.exitCode = 64;
    return;
  }

  const rule = rules[matchedIndex];
  if (rule.once) {
    consumed.add(matchedIndex);
    writeConsumedIndices(statePath, consumed);
  }

  if (typeof rule.delayMs === 'number' && rule.delayMs > 0) {
    await sleep(rule.delayMs);
  }

  if (typeof rule.waitForFile === 'string' && rule.waitForFile.length > 0) {
    const timeoutMs =
      typeof rule.waitForFileTimeoutMs === 'number' && rule.waitForFileTimeoutMs > 0
        ? rule.waitForFileTimeoutMs
        : 10000;
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(rule.waitForFile)) {
      if (Date.now() >= deadline) {
        process.stderr.write(
          `fake-orca: timed out waiting for file "${rule.waitForFile}"\n`,
        );
        process.exitCode = 64;
        return;
      }
      await sleep(10);
    }
  }

  if (rule.spawnCommand === true) {
    const cmdIndex = argv.indexOf('--command');
    if (cmdIndex === -1 || cmdIndex + 1 >= argv.length) {
      process.stderr.write('fake-orca: spawnCommand requires --command <text>.\n');
      process.exitCode = 64;
      return;
    }
    const commandText = argv[cmdIndex + 1];
    const extraEnv =
      rule.env && typeof rule.env === 'object' && !Array.isArray(rule.env) ? rule.env : {};
    const launcher =
      "require('node:child_process').spawn(process.argv[1], { shell: true, stdio: 'ignore', windowsHide: true })" +
      ".on('exit', (code) => process.exit(code ?? 0));";
    const child = spawn(process.execPath, ['-e', launcher, commandText], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
    });
    child.unref();
  }

  const stdoutText = formatStreamOutput(rule.stdout);
  const stderrText = formatStreamOutput(rule.stderr);

  if (stdoutText.length > 0) {
    process.stdout.write(stdoutText);
  }
  if (stderrText.length > 0) {
    process.stderr.write(stderrText);
  }

  process.exitCode = typeof rule.exitCode === 'number' ? rule.exitCode : 0;
}

main().catch((error) => {
  process.stderr.write(`fake-orca: unexpected error: ${error.message}\n`);
  process.exitCode = 64;
});
