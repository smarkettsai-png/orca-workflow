import assert from 'node:assert/strict';
import test from 'node:test';
import { runGate } from '../src/gate/runner.js';

function nodeCommand(source) {
  return `"${process.execPath}" -e ${JSON.stringify(source)}`;
}

test('runGate runs the trusted command in the workflow workspace and captures output', async () => {
  const result = await runGate(
    { command: nodeCommand('process.stdout.write(process.cwd()); process.stderr.write("warning")') },
    process.cwd(),
  );

  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, process.cwd());
  assert.equal(result.stderr, 'warning');
  assert.equal(result.timedOut, undefined);
});

test('runGate reports non-zero completion as a failed gate', async () => {
  const result = await runGate(
    { command: nodeCommand('process.stderr.write("failed"); process.exit(3)') },
    process.cwd(),
  );

  assert.equal(result.passed, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.stderr, 'failed');
});

test('runGate reports timeout without treating it as a pass', async () => {
  const result = await runGate(
    { command: nodeCommand('setTimeout(() => {}, 1000)'), timeoutMs: 30 },
    process.cwd(),
  );

  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate bounds captured stdout and stderr evidence', async () => {
  const result = await runGate(
    {
      command: nodeCommand('process.stdout.write("x".repeat(70000)); process.stderr.write("y".repeat(70000))'),
    },
    process.cwd(),
  );

  assert.equal(result.passed, true);
  assert.equal(result.stdout.length, 64 * 1024);
  assert.equal(result.stderr.length, 64 * 1024);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
});


test('runGate selects the command for the current host platform', async () => {
  const currentPlatform = process.platform === 'win32' ? 'windows' : 'unix';
  const result = await runGate(
    {
      command: {
        windows: nodeCommand('process.stdout.write("windows")'),
        unix: nodeCommand('process.stdout.write("unix")'),
      },
    },
    process.cwd(),
  );

  assert.equal(result.passed, true);
  assert.equal(result.stdout, currentPlatform);
  assert.match(result.command, /node|node\.exe/i);
});


test('runGate rejects invalid gate and workspace input', async () => {
  await assert.rejects(() => runGate(null, process.cwd()), TypeError);
  await assert.rejects(() => runGate({ command: '   ' }, process.cwd()), TypeError);
  await assert.rejects(() => runGate({ command: 'node' }, ''), TypeError);
  await assert.rejects(() => runGate({ command: 'node', timeoutMs: 0 }, process.cwd()), TypeError);
});
