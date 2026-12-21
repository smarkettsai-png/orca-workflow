import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveGateCommand, runGate } from '../src/gate/runner.js';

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


test('resolveGateCommand selects platform commands strictly and reports missing target platform', () => {
  const command = { windows: 'gradlew.bat test', unix: './gradlew test' };
  assert.equal(resolveGateCommand('npm test', 'win32'), 'npm test');
  assert.equal(resolveGateCommand('npm test', 'linux'), 'npm test');
  assert.equal(resolveGateCommand(command, 'win32'), 'gradlew.bat test');
  assert.equal(resolveGateCommand(command, 'linux'), './gradlew test');
  assert.equal(resolveGateCommand(command, 'darwin'), './gradlew test');

  assert.throws(
    () => resolveGateCommand({ unix: './gradlew test' }, 'win32'),
    (error) => error instanceof TypeError && error.code === 'GATE_PLATFORM_UNSUPPORTED' && /windows/.test(error.message),
  );
  assert.throws(
    () => resolveGateCommand({ windows: 'gradlew.bat test' }, 'linux'),
    (error) => error instanceof TypeError && error.code === 'GATE_PLATFORM_UNSUPPORTED' && /unix/.test(error.message),
  );

  const inherited = Object.create({ windows: 'evil.bat', unix: './evil.sh' });
  assert.throws(
    () => resolveGateCommand(inherited, 'win32'),
    (error) => error instanceof TypeError && error.code === 'GATE_PLATFORM_UNSUPPORTED',
  );
});

test('runGate honors options.platform and rejects missing platform commands with GATE_PLATFORM_UNSUPPORTED', async () => {
  const platformKey = process.platform === 'win32' ? 'win32' : 'linux';
  const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32';
  const command = {
    windows: process.platform === 'win32' ? nodeCommand('process.stdout.write("win")') : 'gradlew.bat test',
    unix: process.platform === 'win32' ? './gradlew test' : nodeCommand('process.stdout.write("unix")'),
  };
  const result = await runGate({ command }, process.cwd(), { platform: platformKey });
  assert.equal(result.passed, true);
  assert.equal(result.stdout, process.platform === 'win32' ? 'win' : 'unix');

  const onlyOther = process.platform === 'win32' ? { unix: './gradlew test' } : { windows: 'gradlew.bat test' };
  await assert.rejects(
    () => runGate({ command: onlyOther }, process.cwd()),
    (error) => error instanceof TypeError && error.code === 'GATE_PLATFORM_UNSUPPORTED',
  );
  await assert.rejects(
    () => runGate({ command: { [process.platform === 'win32' ? 'windows' : 'unix']: 'echo ok' } }, process.cwd(), { platform: otherPlatform }),
    (error) => error instanceof TypeError && error.code === 'GATE_PLATFORM_UNSUPPORTED',
  );
});

test('runGate rejects invalid gate and workspace input', async () => {
  await assert.rejects(() => runGate(null, process.cwd()), TypeError);
  await assert.rejects(() => runGate({ command: '   ' }, process.cwd()), TypeError);
  await assert.rejects(() => runGate({ command: 'node' }, ''), TypeError);
  await assert.rejects(() => runGate({ command: 'node', timeoutMs: 0 }, process.cwd()), TypeError);
});
