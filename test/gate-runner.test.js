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

test('runGate uses a 90-minute default timeout when none is specified', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = createFakeChild();
  const killer = new EventEmitter();
  let taskkillCalls = 0;
  const resultPromise = runGate({ command: 'hung-cmd' }, process.cwd(), {
    platform: 'win32',
    spawn(cmd) {
      if (cmd === 'taskkill') {
        taskkillCalls += 1;
        return killer;
      }
      return child;
    },
  });

  t.mock.timers.tick(90 * 60 * 1000 - 1);
  assert.equal(taskkillCalls, 0);
  t.mock.timers.tick(1);
  killer.emit('close', 0, null);
  child.emit('close', 0);
  const result = await resultPromise;

  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal(taskkillCalls, 1);
});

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
  assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate reports unconfirmed Windows termination when taskkill fails even if the child exited', async () => {
  for (const mode of ['error-event', 'sync-throw', 'nonzero-close', 'nonzero-close-after-exit']) {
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
            if (mode === 'nonzero-close-after-exit') {
              child.emit('exit', 0, null);
            }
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
    assert.equal(result.terminationUnconfirmed, true, mode);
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
  assert.equal(result.terminationUnconfirmed, true);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate waits for the Unix process group to end after SIGTERM', async () => {
  const child = createFakeChild(5150);
  let groupAlive = true;
  const signals = [];
  const result = await runGate({ command: 'slow-unix', timeoutMs: 5 }, process.cwd(), {
    platform: 'linux',
    spawn: () => child,
    killTimeoutMs: 100,
    processKill(pid, signal) {
      assert.equal(pid, -child.pid);
      if (signal === 0 && !groupAlive) {
        throw Object.assign(new Error('group ended'), { code: 'ESRCH' });
      }
      if (signal !== 0) {
        signals.push(signal);
      }
      if (signal === 'SIGTERM') {
        child.emit('close', 0);
        setTimeout(() => { groupAlive = false; }, 10);
      }
    },
  });

  assert.equal(groupAlive, false);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate sends SIGKILL to a Unix group that ignores SIGTERM and waits for it to end', async () => {
  const child = createFakeChild(5150);
  let groupAlive = true;
  const signals = [];
  const result = await runGate({ command: 'slow-unix', timeoutMs: 5 }, process.cwd(), {
    platform: 'linux',
    spawn: () => child,
    killTimeoutMs: 35,
    processKill(pid, signal) {
      assert.equal(pid, -child.pid);
      if (signal === 0 && !groupAlive) {
        throw Object.assign(new Error('group ended'), { code: 'ESRCH' });
      }
      if (signal !== 0) {
        signals.push(signal);
      }
      if (signal === 'SIGKILL') {
        setTimeout(() => { groupAlive = false; }, 10);
      }
    },
  });

  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(groupAlive, false);
  assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

for (const endedAt of ['SIGTERM', 'SIGKILL']) {
  test('runGate never signals a Unix group ID again after ' + endedAt + ' reports ESRCH', async () => {
    const child = createFakeChild(5150);
    const signals = [];
    const result = await runGate({ command: 'slow-unix', timeoutMs: 5 }, process.cwd(), {
      platform: 'linux',
      spawn: () => child,
      killTimeoutMs: 20,
      processKill(pid, signal) {
        assert.equal(pid, -child.pid);
        signals.push(signal);
        if (signal === endedAt) {
          throw Object.assign(new Error('group ended'), { code: 'ESRCH' });
        }
      },
    });

    assert.equal(signals.at(-1), endedAt);
    assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
    assert.equal(result.error.code, 'ETIMEDOUT');
  });
}

test('runGate reports unconfirmed Unix termination when process group probes return EPERM', async () => {
  const child = createFakeChild(5150);
  const signals = [];
  const result = await runGate({ command: 'slow-unix', timeoutMs: 5 }, process.cwd(), {
    platform: 'linux',
    spawn: () => child,
    killTimeoutMs: 20,
    processKill(pid, signal) {
      assert.equal(pid, -child.pid);
      if (signal === 0) {
        throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      }
      signals.push(signal);
      if (signal === 'SIGTERM') {
        child.emit('close', 0);
      }
    },
  });

  assert.equal(result.terminationUnconfirmed, true);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(result.error.code, 'ETIMEDOUT');
});

test('runGate kills a real Unix process that ignores SIGTERM before resolving timeout', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gate-unix-kill-'));
  const pidFile = path.join(dir, 'child.pid');
  let childPid;
  try {
    const script = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const result = await runGate({ command: `exec ${nodeCommand(script)}`, timeoutMs: 1000 }, dir, { killTimeoutMs: 50 });
    childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    assert.throws(() => process.kill(-childPid, 0), { code: 'ESRCH' });
    assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
    assert.equal(result.error.code, 'ETIMEDOUT');
  } finally {
    if (childPid) {
      try {
        process.kill(-childPid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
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

test('runGate finishes with recorded exit code when exit fires before close and never times out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const exitCode of [0, 3]) {
    const child = createFakeChild(7100 + exitCode);
    let stdoutDestroyed = 0;
    let stderrDestroyed = 0;
    child.stdout.destroy = () => {
      stdoutDestroyed += 1;
    };
    child.stderr.destroy = () => {
      stderrDestroyed += 1;
    };
    let taskkillCalls = 0;
    const resultPromise = runGate({ command: 'daemon-cmd', timeoutMs: 100 }, process.cwd(), {
      platform: 'win32',
      spawn(cmd) {
        if (cmd === 'taskkill') {
          taskkillCalls += 1;
          const killer = new EventEmitter();
          queueMicrotask(() => killer.emit('close', 0, null));
          return killer;
        }
        return child;
      },
    });

    child.stdout.emit('data', Buffer.from('before-exit-'));
    child.emit('exit', exitCode);
    child.stdout.emit('data', Buffer.from('drained'));
    child.stderr.emit('data', Buffer.from('warn'));
    t.mock.timers.tick(500);

    const result = await resultPromise;
    assert.equal(result.passed, exitCode === 0);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.timedOut, undefined);
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, 'before-exit-drained');
    assert.equal(result.stderr, 'warn');
    assert.equal(taskkillCalls, 0);
    assert.equal(child.killCalls, 0);
    assert.equal(stdoutDestroyed, 1);
    assert.equal(stderrDestroyed, 1);
  }
});

test('runGate returns exit code without killing a background process that inherits stdio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gate-daemon-'));
  const pidFile = path.join(dir, 'daemon.pid');
  const daemonFile = path.join(dir, 'daemon.mjs');
  const gateFile = path.join(dir, 'gate.mjs');
  let daemonPid = null;
  try {
    fs.writeFileSync(daemonFile, 'setTimeout(() => {}, 6000);\n');
    fs.writeFileSync(
      gateFile,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "import os from 'node:os';",
        `const d = spawn(process.execPath, [${JSON.stringify(daemonFile)}], { cwd: os.tmpdir(), stdio: 'inherit', detached: true });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(d.pid));`,
        "fs.writeSync(1, 'gate-ok');",
        'd.unref();',
      ].join('\n'),
    );
    const result = await runGate(
      { command: `"${process.execPath}" "${gateFile}"`, timeoutMs: 1200 },
      dir,
    );

    assert.equal(fs.existsSync(pidFile), true);
    daemonPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(daemonPid) && daemonPid > 0);
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, undefined);
    assert.equal(result.stdout, 'gate-ok');
    assert.doesNotThrow(() => process.kill(daemonPid, 0));
  } finally {
    if (daemonPid) {
      try {
        process.kill(daemonPid);
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runGate aborts and kills a real child process tree when options.signal aborts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gate-abort-kill-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  const parentPidFile = path.join(dir, 'parent.pid');
  const grandchildFile = path.join(dir, 'grandchild.mjs');
  const parentFile = path.join(dir, 'parent.mjs');
  const controller = new AbortController();
  let childPid = null;
  let parentPid = null;
  try {
    fs.writeFileSync(
      grandchildFile,
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'setTimeout(() => {}, 30000);',
      ].join('\n'),
    );
    fs.writeFileSync(
      parentFile,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid));`,
        `spawn(process.execPath, [${JSON.stringify(grandchildFile)}], { stdio: 'ignore' });`,
        'setTimeout(() => {}, 30000);',
      ].join('\n'),
    );
    const resultPromise = runGate(
      { command: `"${process.execPath}" "${parentFile}"`, timeoutMs: 30000 },
      dir,
      { signal: controller.signal },
    );

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(pidFile), true, 'grandchild pid file should appear before abort');
    childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    parentPid = Number(fs.readFileSync(parentPidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    assert.ok(Number.isSafeInteger(parentPid) && parentPid > 0);

    controller.abort();
    const result = await resultPromise;
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, undefined);
    assert.equal(Object.hasOwn(result, 'terminationUnconfirmed'), false);
    assert.equal(result.error?.code, 'ABORT_ERR');
    assert.throws(() => process.kill(childPid, 0));
    assert.throws(() => process.kill(parentPid, 0));
    childPid = null;
    parentPid = null;
  } finally {
    for (const pid of [childPid, parentPid]) {
      if (pid) {
        try {
          process.kill(pid);
        } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runGate does not spawn when options.signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  let spawnCalls = 0;

  const result = await runGate(
    { command: 'never-run', timeoutMs: 5000 },
    process.cwd(),
    {
      signal: controller.signal,
      spawn() {
        spawnCalls += 1;
        return createFakeChild();
      },
    },
  );

  assert.equal(spawnCalls, 0);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, undefined);
  assert.equal(result.error?.code, 'ABORT_ERR');
});

test('runGate preserves real exit result when options.signal aborts after exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const exitCode of [0, 3]) {
    const child = createFakeChild(8200 + exitCode);
    const controller = new AbortController();
    let taskkillCalls = 0;

    const resultPromise = runGate(
      { command: 'fast-cmd', timeoutMs: 5000 },
      process.cwd(),
      {
        platform: 'win32',
        signal: controller.signal,
        spawn(cmd) {
          if (cmd === 'taskkill') {
            taskkillCalls += 1;
            const killer = new EventEmitter();
            queueMicrotask(() => killer.emit('close', 0, null));
            return killer;
          }
          return child;
        },
      },
    );

    child.stdout.emit('data', Buffer.from('real-output'));
    child.emit('exit', exitCode);
    controller.abort();
    t.mock.timers.tick(500);

    const result = await resultPromise;
    assert.equal(result.passed, exitCode === 0);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.stdout, 'real-output');
    assert.equal(result.aborted, undefined);
    assert.equal(result.timedOut, undefined);
    assert.equal(result.error, undefined);
    assert.equal(taskkillCalls, 0);
    assert.equal(child.killCalls, 0);
  }
});

test('runGate reports unconfirmed termination when abort cannot prove tree exit', async () => {
  const winChild = createFakeChild(9001);
  const winController = new AbortController();
  const winKiller = new EventEmitter();
  winKiller.kill = () => true;
  winKiller.unref = () => {};
  const winPromise = runGate(
    { command: 'stuck-win', timeoutMs: 5000 },
    process.cwd(),
    {
      platform: 'win32',
      signal: winController.signal,
      killTimeoutMs: 500,
      spawn(cmd) {
        if (cmd === 'taskkill') {
          setTimeout(() => winKiller.emit('close', 128, null), 10);
          return winKiller;
        }
        return winChild;
      },
    },
  );
  winController.abort();
  const winResult = await winPromise;
  assert.equal(winResult.passed, false);
  assert.equal(winResult.exitCode, null);
  assert.equal(winResult.aborted, true);
  assert.equal(winResult.timedOut, undefined);
  assert.equal(winResult.terminationUnconfirmed, true);
  assert.equal(winChild.killCalls, 1);

  const unixChild = createFakeChild(9002);
  const unixController = new AbortController();
  const unixPromise = runGate(
    { command: 'stuck-unix', timeoutMs: 5000 },
    process.cwd(),
    {
      platform: 'linux',
      signal: unixController.signal,
      killTimeoutMs: 20,
      spawn: () => unixChild,
      processKill(pid, signal) {
        assert.equal(pid, -unixChild.pid);
        if (signal === 0) {
          throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
        }
      },
    },
  );
  unixController.abort();
  const unixResult = await unixPromise;
  assert.equal(unixResult.passed, false);
  assert.equal(unixResult.exitCode, null);
  assert.equal(unixResult.aborted, true);
  assert.equal(unixResult.timedOut, undefined);
  assert.equal(unixResult.terminationUnconfirmed, true);
});

test('runGate cleans up timers and abort listener on every exit path', async () => {
  const makeTrackedSignal = () => {
    const listeners = new Set();
    let added = 0;
    let removed = 0;
    return {
      aborted: false,
      addEventListener(type, listener) {
        if (type === 'abort') {
          added += 1;
          listeners.add(listener);
        }
      },
      removeEventListener(type, listener) {
        if (type === 'abort') {
          removed += 1;
          listeners.delete(listener);
        }
      },
      fire() {
        this.aborted = true;
        for (const listener of [...listeners]) {
          listener();
        }
      },
      stats() {
        return { added, removed, remaining: listeners.size };
      },
    };
  };

  for (const mode of ['close', 'exit-grace', 'timeout', 'abort', 'spawn-throw']) {
    const signal = makeTrackedSignal();
    const child = createFakeChild(9100);
    const resultPromise = runGate(
      { command: 'tracked', timeoutMs: mode === 'timeout' ? 15 : 5000 },
      process.cwd(),
      {
        platform: 'win32',
        signal,
        killTimeoutMs: 200,
        spawn(cmd) {
          if (cmd === 'taskkill') {
            const killer = new EventEmitter();
            setTimeout(() => killer.emit('close', 0, null), 5);
            return killer;
          }
          if (mode === 'spawn-throw') {
            throw new Error('boom');
          }
          return child;
        },
      },
    );

    if (mode === 'close') {
      child.emit('close', 0);
    } else if (mode === 'exit-grace') {
      child.emit('exit', 0);
    } else if (mode === 'abort') {
      signal.fire();
    }
    await resultPromise;
    assert.equal(signal.stats().added, mode === 'spawn-throw' ? 0 : 1, mode);
    assert.equal(signal.stats().remaining, 0, mode);
    assert.equal(signal.stats().added, signal.stats().removed, mode);
  }
});
