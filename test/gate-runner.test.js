import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  await assert.rejects(() => runGate({ command: 'node' }, process.cwd(), { killTimeoutMs: 0 }), TypeError);
});

function createFakeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr = new EventEmitter();
  child.stderr.destroy = () => {};
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    return true;
  };
  return child;
}

test('runGate awaits Windows taskkill completion before resolving timeout even if child closes early', async () => {
  const child = createFakeChild(4321);
  const killer = new EventEmitter();
  killer.killCalls = 0;
  killer.unrefCalls = 0;
  killer.kill = () => {
    killer.killCalls += 1;
    return true;
  };
  killer.unref = () => {
    killer.unrefCalls += 1;
  };

  let taskkillCall = null;
  let killerClosed = false;
  const spawn = (cmd, args, opts) => {
    if (cmd === 'taskkill') {
      taskkillCall = { cmd, args, opts };
      setTimeout(() => {
        child.emit('close', 0);
      }, 10);
      setTimeout(() => {
        killerClosed = true;
        killer.emit('close', 0, null);
      }, 60);
      return killer;
    }
    return child;
  };

  const result = await runGate(
    { command: 'slow-cmd', timeoutMs: 20 },
    process.cwd(),
    { platform: 'win32', spawn, killTimeoutMs: 500 },
  );

  assert.deepEqual(taskkillCall, {
    cmd: 'taskkill',
    args: ['/PID', '4321', '/T', '/F'],
    opts: { stdio: 'ignore', windowsHide: true },
  });
  assert.equal(killerClosed, true);
  assert.equal(child.killCalls, 0);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate falls back to direct kill when Windows taskkill errors, throws, or exits non-zero', async () => {
  for (const mode of ['error-event', 'sync-throw', 'nonzero-close']) {
    const child = createFakeChild(5001);
    const killer = new EventEmitter();
    killer.kill = () => true;
    killer.unref = () => {};

    let taskkillCalled = false;
    const spawn = (cmd) => {
      if (cmd === 'taskkill') {
        taskkillCalled = true;
        if (mode === 'sync-throw') {
          throw new Error('spawn failed');
        }
        setTimeout(() => {
          if (mode === 'error-event') {
            killer.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
          } else {
            killer.emit('close', 128, null);
          }
        }, 15);
        return killer;
      }
      return child;
    };

    const result = await runGate(
      { command: 'slow-cmd', timeoutMs: 20 },
      process.cwd(),
      { platform: 'win32', spawn, killTimeoutMs: 500 },
    );

    assert.equal(taskkillCalled, true);
    assert.equal(child.killCalls, 1);
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.timedOut, true);
    assert.equal(result.error.code, 'ETIMEDOUT');
  }
});

test('runGate bounds Windows taskkill wait with fallback when taskkill hangs', async () => {
  const child = createFakeChild(6001);
  const killer = new EventEmitter();
  killer.killCalls = 0;
  killer.unrefCalls = 0;
  killer.kill = () => {
    killer.killCalls += 1;
    return true;
  };
  killer.unref = () => {
    killer.unrefCalls += 1;
  };

  let taskkillCalled = false;
  const spawn = (cmd) => {
    if (cmd === 'taskkill') {
      taskkillCalled = true;
      return killer;
    }
    return child;
  };

  const result = await runGate(
    { command: 'hung-cmd', timeoutMs: 20 },
    process.cwd(),
    { platform: 'win32', spawn, killTimeoutMs: 30 },
  );

  assert.equal(taskkillCalled, true);
  assert.equal(child.killCalls, 1);
  assert.equal(killer.killCalls, 1);
  assert.equal(killer.unrefCalls, 1);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate preserves unix process group cleanup on timeout', async () => {
  for (const shouldThrow of [false, true]) {
    const child = createFakeChild(5150);
    const killCalls = [];
    let taskkillCalls = 0;
    const spawn = (cmd) => {
      if (cmd === 'taskkill') {
        taskkillCalls += 1;
      }
      return child;
    };
    const processKill = (pid, signal) => {
      killCalls.push([pid, signal]);
      if (shouldThrow) {
        throw new Error('ESRCH');
      }
    };

    const result = await runGate(
      { command: 'slow-unix', timeoutMs: 20 },
      process.cwd(),
      { platform: 'linux', spawn, processKill },
    );

    assert.deepEqual(killCalls, [[-5150, 'SIGTERM']]);
    assert.equal(taskkillCalls, 0);
    assert.equal(child.killCalls, shouldThrow ? 1 : 0);
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.timedOut, true);
    assert.equal(result.error.code, 'ETIMEDOUT');
  }
});

test('runGate terminates real Windows child process tree before resolving timeout', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gate-win-kill-'));
  const pidFile = path.join(dir, 'child.pid');
  let childPid = null;
  try {
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 5000);`;
    const result = await runGate(
      { command: nodeCommand(script), timeoutMs: 350 },
      dir,
    );
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.timedOut, true);
    assert.equal(result.error.code, 'ETIMEDOUT');
    assert.equal(fs.existsSync(pidFile), true);
    childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    assert.throws(() => process.kill(childPid, 0));
  } finally {
    if (childPid) {
      try {
        process.kill(childPid);
      } catch {
        childPid = null;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
