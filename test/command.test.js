import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { EXIT_INPUT_ERROR } from '../src/cli/output.js';
import { resolveOrcaArgv, runOrca } from '../src/orca/command.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

test('resolveOrcaArgv respects precedence and validates JSON array', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    assert.deepEqual(resolveOrcaArgv({}), ['orca']);
    assert.deepEqual(resolveOrcaArgv({ ORCA_CLI_COMMAND: 'orca-ide' }), ['orca-ide']);
    assert.deepEqual(
      resolveOrcaArgv({
        ORCA_CLI_COMMAND: 'orca-ide',
        ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify(['/usr/bin/node', '/opt/fake.js']),
      }),
      ['/usr/bin/node', '/opt/fake.js'],
    );

    assert.throws(
      () => resolveOrcaArgv({ ORCA_WORKFLOW_ORCA_ARGV: '{bad json' }),
      (error) => error.code === 'INVALID_ORCA_ARGV' && error.exitCode === EXIT_INPUT_ERROR,
    );

    for (const bad of ['"orca"', '[]', '["", "--flag"]', '[123]']) {
      assert.throws(
        () => resolveOrcaArgv({ ORCA_WORKFLOW_ORCA_ARGV: bad }),
        (error) => error.code === 'INVALID_ORCA_ARGV' && error.exitCode === EXIT_INPUT_ERROR,
      );
    }

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('runOrca passes arguments without a shell so quotes, spaces, newlines and $(...) arrive unchanged', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['echo-check'],
        stdout: JSON.stringify({ echoed: true, label: '中文' }),
        stderr: 'diag\n',
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const argv = resolveOrcaArgv(fake.env);
    const trickyArg =
      'say "hi" \'world\' & line1\nline2\r\n$(echo injected) `id` %PATH% 中文 空白';
    const result = await runOrca(argv, ['echo-check', trickyArg], {
      cwd: temp.home,
      env: fake.env,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, 'diag\n');
    assert.deepEqual(result.json, { echoed: true, label: '中文' });

    const calls = fake.readCalls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ['echo-check', trickyArg]);
    assert.equal(calls[0].cwd, temp.home);
    assert.equal(typeof calls[0].time, 'string');
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('fake-orca handles once rules, unmatched exit 64, and non-JSON stdout', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['ping'], stdout: 'first', exitCode: 0, once: true },
      { match: ['ping'], stdout: 'second', exitCode: 0 },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const argv = resolveOrcaArgv(fake.env);

    const first = await runOrca(argv, ['ping'], { cwd: temp.home, env: fake.env });
    assert.equal(first.exitCode, 0);
    assert.equal(first.stdout, 'first');
    assert.equal(first.json, null);

    const second = await runOrca(argv, ['ping'], { cwd: temp.home, env: fake.env });
    assert.equal(second.exitCode, 0);
    assert.equal(second.stdout, 'second');

    const unmatched = await runOrca(argv, ['unknown-op'], { cwd: temp.home, env: fake.env });
    assert.equal(unmatched.exitCode, 64);
    assert.match(unmatched.stderr, /no matching rule/i);

    assert.equal(fake.readCalls().length, 3);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('runOrca reports timeout and missing executable without throwing', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [{ match: ['slow'], stdout: 'late', delayMs: 2000, exitCode: 0 }],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const timed = await runOrca(resolveOrcaArgv(fake.env), ['slow'], {
      cwd: temp.home,
      env: fake.env,
      timeoutMs: 120,
    });
    assert.equal(timed.exitCode, null);
    assert.equal(timed.json, null);
    assert.equal(timed.timedOut, true);
    assert.equal(timed.error?.code, 'ETIMEDOUT');

    const missingExe = path.join(temp.home, 'does-not-exist-orca-bin');
    const missing = await runOrca([missingExe], ['--version'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(missing.exitCode, null);
    assert.equal(missing.json, null);
    assert.equal(missing.error?.code, 'ENOENT');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
