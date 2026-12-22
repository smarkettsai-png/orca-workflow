import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  createStore,
  createWriteLockManager,
  newWorkflowId,
  normalizeWorkspaceKey,
} from '../src/store/index.js';
import { withFileMutex } from '../src/store/mutex.js';
import { makeTempHome } from './helpers/index.js';

function waitForPath(targetPath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(targetPath) && Date.now() < deadline) {
    Atomics.wait(sleep, 0, 0, 5);
  }
  return fs.existsSync(targetPath);
}

function runNodeScript(code, args = [], timeout = 10000) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ORCA_WORKFLOW_HOME: args[0] },
    timeout,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const done = once(child, 'close').then(([exitCode]) => ({
    exitCode,
    stdout,
    stderr,
  }));
  return { child, done };
}

function v2LockDirFor(home, platform) {
  return path.join(home, 'write-locks', `v2-${platform}`);
}

function writeLegacyLock(home, workspaceRoot, platform, record) {
  const wsKey = normalizeWorkspaceKey(workspaceRoot, platform);
  const dir = path.join(home, 'write-locks', crypto.createHash('sha256').update(wsKey, 'utf8').digest('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${crypto.createHash('sha256').update(`${record.workflowId}\0${record.stepId}`, 'utf8').digest('hex')}.json`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      key: 'legacy-key',
      attempt: 1,
      dispatchId: null,
      workspaceRoot: path.resolve(workspaceRoot),
      normalizedWorkspace: wsKey,
      owner: 'legacy',
      acquiredAt: new Date().toISOString(),
      ...record,
    }),
    'utf8',
  );
  return { dir, filePath };
}

function initMinimal(store, id) {
  store.initWorkflow(id, {
    plan: {
      version: 1,
      maxParallel: 1,
      order: ['s1'],
      steps: [
        {
          id: 's1',
          agent: 'antigravity',
          task: 'Task',
          access: 'write',
          paths: ['src'],
          accept: 'review',
          dependsOn: [],
          requiredChecks: [],
        },
      ],
    },
    source: { host: 'cli' },
  });
}

test('quarantineEventsTail isolates truncated last line and preserves valid events', () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    initMinimal(store, id);
    store.appendEvent(id, { type: 'submitted', payload: { ok: true } });
    store.appendEvent(id, { type: 'run_bound', runId: 'run_1', payload: { runId: 'run_1' } });

    const eventsPath = path.join(temp.home, 'workflows', id, 'events.jsonl');
    fs.appendFileSync(eventsPath, '{"seq":3,"type":"broken', 'utf8');

    const before = store.readEvents(id);
    assert.equal(before.tailCorrupt, true);
    assert.equal(before.events.length, 2);

    const quarantined = store.quarantineEventsTail(id);
    assert.equal(quarantined.quarantined, true);
    assert.equal(quarantined.validEvents, 2);
    assert.ok(fs.existsSync(quarantined.file));
    assert.equal(fs.readFileSync(quarantined.file, 'utf8'), '{"seq":3,"type":"broken');

    const after = store.readEvents(id);
    assert.equal(after.tailCorrupt, false);
    assert.equal(after.events.length, 2);

    const noop = store.quarantineEventsTail(id);
    assert.equal(noop.quarantined, false);
  } finally {
    temp.cleanup();
  }
});

test('receipt quarantine preserves raw tail bytes and refuses middle corruption', (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const id = newWorkflowId();
  initMinimal(store, id);
  const ownership = store.acquireOwnership(id, { owner: 'test', pid: process.pid });
  const dir = path.join(temp.home, 'workflows', id);
  const receiptPath = path.join(dir, 'control-receipts.jsonl');
  const valid = Buffer.from('{"seq":1,"requestId":"req_first"}\r\n');
  const tail = Buffer.concat([Buffer.from('{"reason":"'), Buffer.from([0xe5, 0xa4])]);
  fs.writeFileSync(receiptPath, Buffer.concat([valid, tail]));

  const { file, bytes, validRecords } = store.quarantineControlReceiptsTail(id, { ownership });
  assert.equal(bytes, tail.length);
  assert.equal(validRecords, 1);
  assert.deepEqual(fs.readFileSync(file), tail);
  assert.deepEqual(fs.readFileSync(receiptPath), valid);
  assert.equal(store.appendControlReceipt(id, { requestId: 'req_next' }, { ownership }).seq, 2);
  assert.equal(store.quarantineControlReceiptsTail(id, { ownership }).quarantined, false);

  const middle = Buffer.concat([valid, Buffer.from('{bad}\n{"seq":2}\n')]);
  fs.writeFileSync(receiptPath, middle);
  assert.throws(() => store.quarantineControlReceiptsTail(id, { ownership }), { code: 'CORRUPT_JOURNAL' });
  assert.deepEqual(fs.readFileSync(receiptPath), middle);
  assert.deepEqual(fs.readdirSync(dir).filter((entry) => entry.startsWith('control-receipts.corrupt-')), [path.basename(file)]);
});

test('takeoverOwnership enforces expectedGeneration, updates terminal, recovers dead lock, and fails closed on empty, corrupt, or live lock', () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    initMinimal(store, id);

    const initial = store.acquireOwnership(id, { owner: 'coordinator:999999@term_old', pid: 999999 });
    assert.throws(
      () => store.takeoverOwnership(id, { owner: 'bad', expectedGeneration: 'wrong-gen' }),
      (err) => err.code === 'OWNERSHIP_HELD',
    );

    const lockPath = path.join(temp.home, 'workflows', id, 'owner.takeover.lock');
    fs.writeFileSync(lockPath, '', 'utf8');
    assert.throws(
      () =>
        store.takeoverOwnership(id, {
          owner: 'coordinator:1234@term_empty',
          pid: 1234,
          expectedGeneration: initial.generation,
        }),
      (err) => err.code === 'OWNERSHIP_HELD',
    );
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(store.readOwnership(id).generation, initial.generation);

    fs.writeFileSync(lockPath, '{not-json', 'utf8');
    assert.throws(
      () =>
        store.takeoverOwnership(id, {
          owner: 'coordinator:1234@term_corrupt',
          pid: 1234,
          expectedGeneration: initial.generation,
        }),
      (err) => err.code === 'OWNERSHIP_HELD',
    );
    assert.equal(fs.existsSync(lockPath), true);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }), 'utf8');
    assert.throws(
      () =>
        store.takeoverOwnership(id, {
          owner: 'coordinator:1234@term_live',
          pid: 1234,
          expectedGeneration: initial.generation,
        }),
      (err) => err.code === 'OWNERSHIP_HELD',
    );
    assert.equal(fs.existsSync(lockPath), true);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, time: '2026-01-01T00:00:00.000Z' }), 'utf8');
    const next = store.takeoverOwnership(id, {
      owner: 'coordinator:1234@term_new',
      pid: 1234,
      terminal: 'term_new',
      expectedGeneration: initial.generation,
    });
    assert.notEqual(next.generation, initial.generation);
    assert.equal(store.readOwnership(id).generation, next.generation);
    assert.equal(store.readOwnership(id).pid, 1234);
    assert.equal(store.readOwnership(id).terminal, 'term_new');

    store.updateOwnershipTerminal(id, next, 'term_updated');
    assert.equal(store.readOwnership(id).terminal, 'term_updated');
    assert.equal(store.readOwnership(id).generation, next.generation);

    assert.throws(
      () => store.releaseOwnership(id, initial),
      (err) => err.code === 'OWNERSHIP_MISMATCH',
    );
    store.releaseOwnership(id, next);
    assert.equal(store.readOwnership(id), null);
  } finally {
    temp.cleanup();
  }
});

test('writeLockManager enforces win32 case-insensitive and posix case-sensitive overlap on same workspace', () => {
  const temp = makeTempHome();
  try {
    const locks = createWriteLockManager(temp.home);
    const ws = path.join(temp.home, 'ws-case');

    const winA = locks.acquire({
      workflowId: 'wf-a',
      stepId: 'w1',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/App.js'],
      platform: 'win32',
    });
    assert.equal(winA.ok, true);
    const winConflict = locks.acquire({
      workflowId: 'wf-b',
      stepId: 'w2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC'],
      platform: 'win32',
    });
    assert.equal(winConflict.ok, false);
    assert.equal(winConflict.holder.workflowId, 'wf-a');
    assert.equal(winConflict.holder.stepId, 'w1');
    locks.release({ workflowId: 'wf-a', stepId: 'w1', workspaceRoot: ws, platform: 'win32' });
    const winAfterRelease = locks.acquire({
      workflowId: 'wf-b',
      stepId: 'w2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC'],
      platform: 'win32',
    });
    assert.equal(winAfterRelease.ok, true);

    const posixA = locks.acquire({
      workflowId: 'wf-p1',
      stepId: 'p1',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/App.js'],
      platform: 'linux',
    });
    assert.equal(posixA.ok, true);
    const posixDiffCase = locks.acquire({
      workflowId: 'wf-p2',
      stepId: 'p2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC/App.js'],
      platform: 'linux',
    });
    assert.equal(posixDiffCase.ok, true);
    const posixSameCase = locks.acquire({
      workflowId: 'wf-p3',
      stepId: 'p3',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src'],
      platform: 'linux',
    });
    assert.equal(posixSameCase.ok, false);
    assert.equal(posixSameCase.holder.workflowId, 'wf-p1');
  } finally {
    temp.cleanup();
  }
});

test('writeLockManager breaks dead-pid mutex safely and fails closed on live, empty, or corrupt mutex', () => {
  const temp = makeTempHome();
  try {
    const ws = path.join(temp.home, 'ws-mutex');
    const dir = v2LockDirFor(temp.home, 'linux');
    fs.mkdirSync(dir, { recursive: true });
    const mutexPath = path.join(dir, 'mutex.lock');
    fs.writeFileSync(mutexPath, JSON.stringify({ pid: 999999, time: '2026-01-01T00:00:00.000Z' }), 'utf8');

    const locks = createWriteLockManager(temp.home, { mutexTimeoutMs: 60 });
    const broken = locks.acquire({
      workflowId: 'wf-dead',
      stepId: 's1',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/a.js'],
      platform: 'linux',
    });
    assert.equal(broken.ok, true);

    fs.writeFileSync(mutexPath, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }), 'utf8');
    const busy = locks.acquire({
      workflowId: 'wf-busy',
      stepId: 's2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/b.js'],
      platform: 'linux',
    });
    assert.equal(busy.ok, false);
    assert.equal(busy.busy, true);
    assert.equal(busy.holder, null);

    fs.writeFileSync(mutexPath, '', 'utf8');
    const emptyMutex = locks.acquire({
      workflowId: 'wf-empty',
      stepId: 's3',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/c.js'],
      platform: 'linux',
    });
    assert.equal(emptyMutex.ok, false);
    assert.equal(emptyMutex.busy, true);
    assert.equal(fs.existsSync(mutexPath), true);

    fs.writeFileSync(mutexPath, '{corrupt', 'utf8');
    const corruptMutex = locks.acquire({
      workflowId: 'wf-corrupt',
      stepId: 's4',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/d.js'],
      platform: 'linux',
    });
    assert.equal(corruptMutex.ok, false);
    assert.equal(corruptMutex.busy, true);
    assert.equal(fs.existsSync(mutexPath), true);

    fs.unlinkSync(mutexPath);
  } finally {
    temp.cleanup();
  }
});

test('writeLockManager prevents two-process publication races and preserves replacement holder on release', async () => {
  const temp = makeTempHome();
  try {
    const ws = path.join(temp.home, 'ws-race');
    fs.mkdirSync(ws, { recursive: true });
    const ready = path.join(temp.home, 'ready-publish');
    const resume = path.join(temp.home, 'resume-publish');
    const moduleUrl = pathToFileURL(path.resolve('src/store/write-lock.js')).href;
    const childCode = `
      import fs from 'node:fs';
      import { createWriteLockManager } from ${JSON.stringify(moduleUrl)};
      const [home, ws, ready, resume] = process.argv.slice(1);
      const wait = (p) => {
        const end = Date.now() + 5000;
        const buf = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(p) && Date.now() < end) Atomics.wait(buf, 0, 0, 5);
        return fs.existsSync(p);
      };
      const origReaddir = fs.readdirSync;
      fs.readdirSync = function (...args) {
        const res = origReaddir.apply(this, args);
        if (!fs.existsSync(ready)) {
          fs.mkdirSync(ready);
          if (!wait(resume)) throw new Error('resume barrier timeout');
        }
        return res;
      };
      const locks = createWriteLockManager(home, { mutexTimeoutMs: 200 });
      const res = locks.acquire({ workflowId: 'child', stepId: 's', attempt: 1, workspaceRoot: ws, paths: ['race.js'] });
      if (!fs.existsSync(ready)) fs.mkdirSync(ready);
      process.stdout.write(JSON.stringify(res));
    `;

    const locks = createWriteLockManager(temp.home, { mutexTimeoutMs: 200 });
    const origLink = fs.linkSync;
    let worker;
    fs.linkSync = function (existingPath, newPath) {
      origLink.call(this, existingPath, newPath);
      if (!worker && path.basename(newPath) === 'mutex.lock') {
        assert.equal(JSON.parse(fs.readFileSync(newPath, 'utf8')).pid, process.pid);
        worker = runNodeScript(childCode, [temp.home, ws, ready, resume]);
        assert.equal(waitForPath(ready), true);
      }
    };

    let outer;
    try {
      outer = locks.acquire({ workflowId: 'parent', stepId: 's', attempt: 1, workspaceRoot: ws, paths: ['race.js'] });
    } finally {
      fs.linkSync = origLink;
      if (!fs.existsSync(resume)) {
        fs.mkdirSync(resume);
      }
    }

    assert.equal(outer.ok, true);
    assert.ok(worker);
    const childResult = await worker.done;
    assert.equal(childResult.exitCode, 0, childResult.stderr);
    const parsedChild = JSON.parse(childResult.stdout);
    assert.equal(parsedChild.ok, false);
    assert.equal(parsedChild.busy, true);

    const mutexDir = v2LockDirFor(temp.home, process.platform);
    const mutexPath = path.join(mutexDir, 'mutex.lock');
    const replacementPayload = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      token: 'replacement-holder-token',
      time: new Date().toISOString(),
    });
    const origReaddir = fs.readdirSync;
    let replaced = false;
    fs.readdirSync = function (...args) {
      const entries = origReaddir.apply(this, args);
      if (!replaced && fs.existsSync(mutexPath)) {
        replaced = true;
        fs.writeFileSync(mutexPath, replacementPayload, 'utf8');
      }
      return entries;
    };
    try {
      const lost = locks.acquire({ workflowId: 'other', stepId: 's', attempt: 1, workspaceRoot: ws, paths: ['other.js'] });
      assert.equal(lost.busy, true);
    } finally {
      fs.readdirSync = origReaddir;
    }
    assert.equal(replaced, true);
    assert.equal(fs.readFileSync(mutexPath, 'utf8'), replacementPayload);
    fs.unlinkSync(mutexPath);
  } finally {
    temp.cleanup();
  }
});

test('writeLockManager concurrent dead-lock recovery never breaks replacement holder and recovers dead guard', async () => {
  const temp = makeTempHome();
  try {
    const ws = path.join(temp.home, 'ws-stale-race');
    fs.mkdirSync(ws, { recursive: true });
    const mutexDir = v2LockDirFor(temp.home, process.platform);
    fs.mkdirSync(mutexDir, { recursive: true });
    const mutexPath = path.join(mutexDir, 'mutex.lock');
    const deadPayload = JSON.stringify({
      schemaVersion: 1,
      pid: 999999,
      token: 'dead-token-1',
      time: '2026-01-01T00:00:00.000Z',
    });
    fs.writeFileSync(mutexPath, deadPayload, 'utf8');

    const deadHash = crypto.createHash('sha256').update(deadPayload, 'utf8').digest('hex').slice(0, 16);
    const deadGuardPath = `${mutexPath}.recover-${deadHash}`;
    fs.writeFileSync(
      deadGuardPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: 999998,
        token: 'dead-guard-token',
        time: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );

    const moduleUrl = pathToFileURL(path.resolve('src/store/write-lock.js')).href;
    const ready = path.join(temp.home, 'stale-ready');
    const go = path.join(temp.home, 'stale-go');
    const workerCode = `
      import fs from 'node:fs';
      import { createWriteLockManager } from ${JSON.stringify(moduleUrl)};
      const [home, ws, id, ready, go] = process.argv.slice(1);
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        const value = read(file, ...args);
        if (file === ${JSON.stringify(mutexPath)} && !fs.existsSync(ready)) {
          if (JSON.parse(value).pid !== 999999) throw new Error('did not observe stale owner');
          fs.mkdirSync(ready);
          const end = Date.now() + 5000;
          const buf = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(buf, 0, 0, 5);
          if (!fs.existsSync(go)) throw new Error('stale recovery barrier timeout');
        }
        return value;
      };
      const locks = createWriteLockManager(home, { mutexTimeoutMs: 3000 });
      const res = locks.acquire({ workflowId: id, stepId: 's', attempt: 1, workspaceRoot: ws, paths: ['shared.js'] });
      process.stdout.write(JSON.stringify(res));
    `;
    const w1 = runNodeScript(workerCode, [temp.home, ws, 'wf-1', `${ready}-1`, go]);
    const w2 = runNodeScript(workerCode, [temp.home, ws, 'wf-2', `${ready}-2`, go]);
    assert.equal(waitForPath(`${ready}-1`), true);
    assert.equal(waitForPath(`${ready}-2`), true);
    fs.mkdirSync(go);

    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.exitCode, 0, r1.stderr);
    assert.equal(r2.exitCode, 0, r2.stderr);
    const j1 = JSON.parse(r1.stdout);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(Number(j1.ok) + Number(j2.ok), 1);
    assert.equal((j1.ok ? j2 : j1).holder?.workflowId, j1.ok ? 'wf-1' : 'wf-2');
    assert.equal(fs.existsSync(deadGuardPath), false);
    assert.equal(fs.existsSync(mutexPath), false);
  } finally {
    temp.cleanup();
  }
});

test('stale observation cannot remove a replacement takeover lock, and uncertain process checks fail closed', (t) => {
  const temp = makeTempHome();
  t.after(() => temp.cleanup());
  const store = createStore(temp.home);
  const id = newWorkflowId();
  initMinimal(store, id);
  const lockPath = path.join(temp.home, 'workflows', id, 'owner.takeover.lock');
  const replacement = JSON.stringify({ pid: process.pid, token: 'replacement' });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999 }));
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === 999999) {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, replacement);
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }
    if (pid === 999998) throw Object.assign(new Error('unknown'), { code: 'EINVAL' });
    return kill(pid, signal);
  });
  const takeover = () => store.takeoverOwnership(id, { owner: 'new', expectedGeneration: null });
  assert.throws(takeover, { code: 'OWNERSHIP_HELD' });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), replacement);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999998 }));
  assert.throws(takeover, { code: 'OWNERSHIP_HELD' });
  assert.equal(store.readOwnership(id), null);
});

test('ownership takeover lock prevents two-process race and protects replacement owner.json', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    initMinimal(store, id);
    const initial = store.acquireOwnership(id, { owner: 'initial', pid: 999999 });

    const ready = path.join(temp.home, 'own-ready');
    const go = path.join(temp.home, 'own-go');
    const storeUrl = pathToFileURL(path.resolve('src/store/store.js')).href;
    const workerCode = `
      import fs from 'node:fs';
      import { createStore } from ${JSON.stringify(storeUrl)};
      const [home, id, expectedGen, ownerName, ready, go] = process.argv.slice(1);
      fs.mkdirSync(ready);
      const end = Date.now() + 5000;
      const buf = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(buf, 0, 0, 5);
      const store = createStore(home);
      try {
        const tok = store.takeoverOwnership(id, { owner: ownerName, pid: process.pid, expectedGeneration: expectedGen });
        process.stdout.write(JSON.stringify({ ok: true, tok }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, code: err.code }));
      }
    `;
    const w1 = runNodeScript(workerCode, [temp.home, id, initial.generation, 'take-1', `${ready}-1`, go]);
    const w2 = runNodeScript(workerCode, [temp.home, id, initial.generation, 'take-2', `${ready}-2`, go]);
    assert.equal(waitForPath(`${ready}-1`), true);
    assert.equal(waitForPath(`${ready}-2`), true);
    fs.mkdirSync(go);
    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.exitCode, 0, r1.stderr);
    assert.equal(r2.exitCode, 0, r2.stderr);
    const j1 = JSON.parse(r1.stdout);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(Number(j1.ok) + Number(j2.ok), 1);
    const winner = j1.ok ? j1.tok : j2.tok;
    assert.equal(store.readOwnership(id).generation, winner.generation);

    const lockPath = path.join(temp.home, 'workflows', id, 'owner.takeover.lock');
    const replacement = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      token: 'takeover-replacement-token',
      time: new Date().toISOString(),
    });
    const origLink = fs.linkSync;
    let swapped = false;
    fs.linkSync = function (existingPath, newPath) {
      origLink.call(this, existingPath, newPath);
      if (!swapped && newPath === lockPath) {
        swapped = true;
        fs.writeFileSync(lockPath, replacement, 'utf8');
      }
    };
    try {
      assert.throws(() => store.updateOwnershipTerminal(id, winner, 'term_next'), { code: 'OWNERSHIP_HELD' });
      assert.equal(store.readOwnership(id).terminal, undefined);
    } finally {
      fs.linkSync = origLink;
    }
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), replacement);
    fs.unlinkSync(lockPath);

    const id2 = newWorkflowId();
    initMinimal(store, id2);
    const tokA = store.acquireOwnership(id2, { owner: 'a', pid: process.pid });
    const relReady = path.join(temp.home, 'rel-ready');
    const relGo = path.join(temp.home, 'rel-go');
    const relCode = `
      import fs from 'node:fs';
      import { createStore } from ${JSON.stringify(storeUrl)};
      const [home, id, gen, ready, go] = process.argv.slice(1);
      const store = createStore(home);
      const origRead = fs.readFileSync;
      let paused = false;
      fs.readFileSync = function (p, enc) {
        const value = origRead.call(this, p, enc);
        if (!paused && typeof p === 'string' && p.endsWith('owner.json')) {
          paused = true;
          fs.mkdirSync(ready);
          const end = Date.now() + 5000;
          const buf = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(buf, 0, 0, 5);
        }
        return value;
      };
      store.releaseOwnership(id, { generation: gen });
      process.stdout.write(JSON.stringify({ released: true }));
    `;
    const relProc = runNodeScript(relCode, [temp.home, id2, tokA.generation, relReady, relGo]);
    assert.equal(waitForPath(relReady), true);
    let takeoverDuringRelease = null;
    let takeoverErr = null;
    try {
      takeoverDuringRelease = store.takeoverOwnership(id2, {
        owner: 'take-during-rel',
        pid: process.pid,
        expectedGeneration: tokA.generation,
      });
    } catch (err) {
      takeoverErr = err;
    }
    fs.mkdirSync(relGo);
    const relOut = await relProc.done;
    assert.equal(relOut.exitCode, 0, relOut.stderr);
    if (takeoverDuringRelease) {
      assert.equal(store.readOwnership(id2)?.generation, takeoverDuringRelease.generation);
    } else {
      assert.equal(takeoverErr?.code, 'OWNERSHIP_HELD');
      assert.equal(store.readOwnership(id2), null);
    }

    const id3 = newWorkflowId();
    initMinimal(store, id3);
    const takeoverReady = path.join(temp.home, 'to-ready');
    const takeoverGo = path.join(temp.home, 'to-go');
    const raceCode = `
      import fs from 'node:fs';
      import { createStore } from ${JSON.stringify(storeUrl)};
      const [home, id, ready, go] = process.argv.slice(1);
      const store = createStore(home);
      const origRead = fs.readFileSync;
      let paused = false;
      fs.readFileSync = function (p, enc) {
        try {
          return origRead.call(this, p, enc);
        } catch (error) {
          if (!paused && error.code === 'ENOENT' && typeof p === 'string' && p.endsWith('owner.json')) {
            paused = true;
            fs.mkdirSync(ready);
            const end = Date.now() + 5000;
            const buf = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(buf, 0, 0, 5);
          }
          throw error;
        }
      };
      try {
        const tok = store.takeoverOwnership(id, { owner: 'takeover', pid: process.pid, expectedGeneration: null });
        process.stdout.write(JSON.stringify({ ok: true, tok }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, code: err.code }));
      }
    `;
    const rProc = runNodeScript(raceCode, [temp.home, id3, takeoverReady, takeoverGo]);
    assert.equal(waitForPath(takeoverReady), true);
    const acquiredFirst = store.acquireOwnership(id3, { owner: 'acquire-first', pid: process.pid });
    fs.mkdirSync(takeoverGo);
    const rOut = await rProc.done;
    assert.equal(rOut.exitCode, 0, rOut.stderr);
    const rJson = JSON.parse(rOut.stdout);
    assert.equal(rJson.ok, false);
    assert.equal(rJson.code, 'OWNERSHIP_HELD');
    assert.equal(store.readOwnership(id3).generation, acquiredFirst.generation);
  } finally {
    temp.cleanup();
  }
});

test('writeLockManager enforces canonical overlap across nested roots, symlinks/junctions, out-of-root links, and boundaries', (t) => {
  const temp = makeTempHome();
  try {
    const workspace = path.join(temp.home, 'workspace');
    const nested = path.join(workspace, 'sub');
    const inner = path.join(nested, 'inner');
    const outside = path.join(temp.home, 'outside');
    fs.mkdirSync(inner, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(nested, path.join(workspace, 'alias'), linkType);
      fs.symlinkSync(inner, path.join(workspace, 'inner-alias'), linkType);
      fs.symlinkSync(outside, path.join(workspace, 'escape-alias'), linkType);
      fs.symlinkSync(workspace, path.join(temp.home, 'ws-alias'), linkType);
    } catch (error) {
      if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP')) {
        t.skip(`OS refused symlink/junction creation (${error.code}).`);
        return;
      }
      throw error;
    }

    const locks = createWriteLockManager(temp.home, { mutexTimeoutMs: 200 });
    const acq = (workflowId, root, paths, platform = process.platform, stepId = 'w') =>
      locks.acquire({ workflowId, stepId, attempt: 1, workspaceRoot: root, paths, platform });

    assert.equal(acq('orig', workspace, ['sub/a']).ok, true);
    assert.equal(acq('nested-dup', nested, ['a']).ok, false);
    assert.equal(acq('alias-dup', workspace, ['alias/a']).ok, false);
    assert.equal(acq('ws-alias-dup', path.join(temp.home, 'ws-alias'), ['sub/a']).ok, false);
    assert.equal(acq('parent-sub', workspace, ['sub']).ok, false);
    assert.equal(acq('parent-alias', workspace, ['alias']).ok, false);
    assert.equal(acq('parent-root', workspace, ['.']).ok, false);
    assert.equal(acq('dotdot-alias', workspace, ['inner-alias/../a']).ok, false);

    assert.equal(acq('orig', workspace, ['sub/a']).ok, true);
    assert.equal(acq('sibling-file', workspace, ['sub/b']).ok, true);
    assert.equal(acq('sibling-prefix', workspace, ['sub2']).ok, true);
    assert.equal(acq('dotdot-safe', workspace, ['inner-alias/../c']).ok, true);

    assert.equal(acq('escape-link', workspace, ['escape-alias/shared.txt']).ok, true);
    assert.equal(acq('outside-direct', outside, ['shared.txt']).ok, false);

    assert.equal(locks.release({ workflowId: 'orig', stepId: 'w', workspaceRoot: outside }).released, false);
    assert.equal(acq('still-blocked', nested, ['a']).ok, false);
    assert.equal(locks.release({ workflowId: 'orig', stepId: 'w', workspaceRoot: path.join(temp.home, 'ws-alias') }).released, true);
    assert.equal(acq('now-free', nested, ['a']).ok, true);
    assert.equal(acq('other-still-held', workspace, ['sub/b']).ok, false);
    assert.equal(locks.release({ workflowId: 'now-free', stepId: 'w', workspaceRoot: nested }).released, true);
    assert.equal(acq('sib-still-held', workspace, ['sub/b']).ok, false);

    assert.equal(acq('invalid-path', workspace, ['../escape']).ok, false);
  } finally {
    temp.cleanup();
  }
});

test('write locks retain original targets, fence malformed identities and preserve retry and dispatch updates', (t) => {
  const temp = makeTempHome();
  t.after(() => temp.cleanup());
  const root = path.join(temp.home, 'root');
  const target = path.join(root, 'target');
  const alias = path.join(root, 'via');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const locks = createWriteLockManager(temp.home);
  const request = { workflowId: 'one', stepId: 's', workspaceRoot: root, paths: ['via/new'] };
  const first = locks.acquire(request);
  assert.equal(first.ok, true);
  assert.equal(locks.acquire({ ...request, attempt: 2 }).ok, true);
  assert.equal(locks.updateDispatch({ ...request, dispatchId: 'dispatch-2' }).updated, true);
  fs.unlinkSync(alias);
  const other = { ...request, workflowId: 'two', paths: ['target/new/file'] };
  assert.equal(locks.acquire(other).holder?.dispatchId, 'dispatch-2');
  assert.equal(locks.listAll().length, 1);
  const original = fs.readFileSync(first.lockFile, 'utf8');
  const read = fs.readFileSync;
  const denied = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === first.lockFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(file, ...args);
  });
  assert.equal(locks.acquire(other).busy, true);
  assert.equal(locks.release(request).released, false);
  denied.mock.restore();
  const swapped = JSON.stringify({ ...JSON.parse(original), workflowId: 'other' });
  fs.writeFileSync(first.lockFile, swapped);
  assert.equal(locks.release(request).released, false);
  assert.equal(locks.updateDispatch({ ...request, dispatchId: 'wrong' }).updated, false);
  assert.equal(fs.readFileSync(first.lockFile, 'utf8'), swapped);
  fs.writeFileSync(first.lockFile, original);
  assert.equal(locks.release(request).released, true);
  assert.equal(locks.acquire(other).ok, true);
});

test('writeLockManager fails closed on corrupt or unsafe records and coexists with pre-fix locks', () => {
  const temp = makeTempHome();
  try {
    const workspace = path.join(temp.home, 'ws-coexist');
    const nested = path.join(workspace, 'sub');
    const separate = path.join(temp.home, 'ws-separate');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(separate, { recursive: true });

    const platform = process.platform;
    const legacy = writeLegacyLock(temp.home, nested, platform, {
      workflowId: 'wf-legacy',
      stepId: 's-leg',
      paths: ['a.js'],
    });

    const locks = createWriteLockManager(temp.home, { mutexTimeoutMs: 60 });
    const blockedByLegacy = locks.acquire({
      workflowId: 'wf-new',
      stepId: 's-new',
      attempt: 1,
      workspaceRoot: workspace,
      paths: ['sub/a.js'],
      platform,
    });
    assert.equal(blockedByLegacy.ok, false);
    assert.equal(blockedByLegacy.holder.workflowId, 'wf-legacy');

    const separateOk = locks.acquire({
      workflowId: 'wf-sep',
      stepId: 's-sep',
      attempt: 1,
      workspaceRoot: separate,
      paths: ['a.js'],
      platform,
    });
    assert.equal(separateOk.ok, true);

    assert.equal(locks.release({ workflowId: 'wf-sep', stepId: 's-sep', workspaceRoot: separate }).released, true);
    assert.equal(fs.existsSync(legacy.filePath), true);

    const legacyMutexPath = path.join(legacy.dir, 'mutex.lock');
    fs.writeFileSync(legacyMutexPath, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }), 'utf8');
    const liveLegacyMutex = locks.acquire({
      workflowId: 'wf-wait',
      stepId: 's-wait',
      attempt: 1,
      workspaceRoot: separate,
      paths: ['b.js'],
      platform,
    });
    assert.equal(liveLegacyMutex.ok, false);
    assert.equal(liveLegacyMutex.busy, true);

    fs.writeFileSync(legacyMutexPath, JSON.stringify({ pid: 999999, time: '2026-01-01T00:00:00.000Z' }), 'utf8');
    const afterDeadLegacyMutex = locks.acquire({
      workflowId: 'wf-wait',
      stepId: 's-wait',
      attempt: 1,
      workspaceRoot: separate,
      paths: ['b.js'],
      platform,
    });
    assert.equal(afterDeadLegacyMutex.ok, true);

    const legacyCorruptPath = path.join(legacy.dir, `${'a'.repeat(64)}.json`);
    fs.writeFileSync(legacyCorruptPath, '{corrupt', 'utf8');
    const blockedByCorruptLegacy = locks.acquire({
      workflowId: 'wf-corrupt-leg',
      stepId: 's-c',
      attempt: 1,
      workspaceRoot: separate,
      paths: ['c.js'],
      platform,
    });
    assert.equal(blockedByCorruptLegacy.ok, false);
    assert.equal(blockedByCorruptLegacy.holder, null);
    fs.unlinkSync(legacyCorruptPath);

    const retry = locks.acquire({ workflowId: 'wf-legacy', stepId: 's-leg', workspaceRoot: nested, paths: ['a.js'], attempt: 2 });
    assert.equal(retry.ok, true);
    assert.equal(locks.list({ workspaceRoot: nested }).length, 1);
    assert.equal(locks.release({ workflowId: 'wf-legacy', stepId: 's-leg', workspaceRoot: nested }).released, true);
    assert.equal(fs.existsSync(legacy.filePath), false);

    const v2Dir = v2LockDirFor(temp.home, platform);
    const badV2Path = path.join(v2Dir, 'bad-record.json');
    fs.writeFileSync(badV2Path, JSON.stringify({ workflowId: 'wf-bad', stepId: 's' }), 'utf8');
    const blockedByBadV2 = locks.acquire({
      workflowId: 'wf-after-bad',
      stepId: 's-a',
      attempt: 1,
      workspaceRoot: separate,
      paths: ['d.js'],
      platform,
    });
    assert.equal(blockedByBadV2.ok, false);
    assert.equal(blockedByBadV2.holder, null);
    fs.unlinkSync(badV2Path);
  } finally {
    temp.cleanup();
  }
});

test('withFileMutex retries win32 EPERM, EACCES, and EBUSY without treating them as dead owners or hiding fn errors', () => {
  const temp = makeTempHome();
  const origPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const withPlatform = (platform, fn) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process, 'platform', origPlatformDescriptor);
    }
  };
  const makeFsError = (code) => Object.assign(new Error(`${code} injected`), { code });

  try {
    const mutexPath = path.join(temp.home, 'retry.lock');
    const origReadFileSync = fs.readFileSync;
    const origLinkSync = fs.linkSync;

    withPlatform('win32', () => {
      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        fs.writeFileSync(mutexPath, JSON.stringify({ pid: process.pid, token: 'holder' }), 'utf8');
        let injected = false;
        fs.readFileSync = function (file, ...args) {
          if (file === mutexPath && !injected) {
            injected = true;
            fs.unlinkSync(mutexPath);
            throw makeFsError(code);
          }
          return origReadFileSync.call(this, file, ...args);
        };
        try {
          const out = withFileMutex(mutexPath, 300, () => 'acquired', () => 'timeout');
          assert.equal(out, 'acquired', `expected retry after readFileSync ${code}`);
          assert.equal(injected, true);
        } finally {
          fs.readFileSync = origReadFileSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }

      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        const deadPayload = JSON.stringify({ pid: 999999, token: 'dead-never-break' });
        fs.writeFileSync(mutexPath, deadPayload, 'utf8');
        let readCalls = 0;
        fs.readFileSync = function (file, ...args) {
          if (file === mutexPath) {
            readCalls += 1;
            throw makeFsError(code);
          }
          return origReadFileSync.call(this, file, ...args);
        };
        try {
          const out = withFileMutex(mutexPath, 40, () => 'acquired', () => 'timeout');
          assert.equal(out, 'timeout', `expected timeout after persistent readFileSync ${code}`);
          assert.ok(readCalls >= 2, `expected multiple retries for readFileSync ${code}, got ${readCalls}`);
          assert.equal(origReadFileSync(mutexPath, 'utf8'), deadPayload);
        } finally {
          fs.readFileSync = origReadFileSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }

      {
        const codes = ['EPERM', 'EACCES', 'EBUSY'];
        let index = 0;
        fs.linkSync = function (src, dest) {
          if (dest === mutexPath && index < codes.length) {
            const code = codes[index++];
            throw makeFsError(code);
          }
          return origLinkSync.call(this, src, dest);
        };
        try {
          const out = withFileMutex(mutexPath, 300, () => 'acquired', () => 'timeout');
          assert.equal(out, 'acquired');
          assert.equal(index, codes.length);
        } finally {
          fs.linkSync = origLinkSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }

      {
        let linkCalls = 0;
        fs.linkSync = function (src, dest) {
          if (dest === mutexPath) {
            linkCalls += 1;
            throw makeFsError('EBUSY');
          }
          return origLinkSync.call(this, src, dest);
        };
        try {
          const out = withFileMutex(mutexPath, 40, () => 'acquired', () => 'timeout');
          assert.equal(out, 'timeout');
          assert.ok(linkCalls >= 2);
        } finally {
          fs.linkSync = origLinkSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }

      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        assert.throws(
          () => withFileMutex(mutexPath, 300, () => {
            throw makeFsError(code);
          }, () => 'timeout'),
          (err) => err?.code === code,
        );
        assert.equal(fs.existsSync(mutexPath), false);
      }
    });

    withPlatform('linux', () => {
      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        fs.writeFileSync(mutexPath, JSON.stringify({ pid: process.pid, token: 'holder' }), 'utf8');
        let readCalls = 0;
        fs.readFileSync = function (file, ...args) {
          if (file === mutexPath) {
            readCalls += 1;
            throw makeFsError(code);
          }
          return origReadFileSync.call(this, file, ...args);
        };
        try {
          assert.throws(
            () => withFileMutex(mutexPath, 300, () => 'acquired', () => 'timeout'),
            (err) => err?.code === code,
          );
          assert.equal(readCalls, 1);
        } finally {
          fs.readFileSync = origReadFileSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }

      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        let linkCalls = 0;
        fs.linkSync = function (src, dest) {
          if (dest === mutexPath) {
            linkCalls += 1;
            throw makeFsError(code);
          }
          return origLinkSync.call(this, src, dest);
        };
        try {
          assert.throws(
            () => withFileMutex(mutexPath, 300, () => 'acquired', () => 'timeout'),
            (err) => err?.code === code,
          );
          assert.equal(linkCalls, 1);
        } finally {
          fs.linkSync = origLinkSync;
          fs.rmSync(mutexPath, { force: true });
        }
      }
    });
  } finally {
    temp.cleanup();
  }
});
