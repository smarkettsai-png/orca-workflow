import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createStore,
  createWriteLockManager,
  newWorkflowId,
  normalizeWorkspaceKey,
} from '../src/store/index.js';
import { makeTempHome } from './helpers/index.js';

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

function lockDirFor(home, workspaceRoot, platform) {
  const wsKey = normalizeWorkspaceKey(workspaceRoot, platform);
  const hash = crypto.createHash('sha256').update(wsKey, 'utf8').digest('hex');
  return path.join(home, 'write-locks', hash);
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

test('takeoverOwnership enforces expectedGeneration, updates terminal, and treats empty or corrupt lock as stale', () => {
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

    fs.writeFileSync(lockPath, '{not-json', 'utf8');
    const afterCorruptLock = store.takeoverOwnership(id, {
      owner: 'coordinator:5678@term_after',
      pid: 5678,
      expectedGeneration: next.generation,
    });
    assert.notEqual(afterCorruptLock.generation, next.generation);

    assert.throws(
      () => store.releaseOwnership(id, initial),
      (err) => err.code === 'OWNERSHIP_MISMATCH',
    );
    store.releaseOwnership(id, afterCorruptLock);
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

test('writeLockManager breaks dead-pid mutex atomically and returns busy on live-pid timeout', () => {
  const temp = makeTempHome();
  try {
    const ws = path.join(temp.home, 'ws-mutex');
    const dir = lockDirFor(temp.home, ws, 'linux');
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
    fs.unlinkSync(mutexPath);
  } finally {
    temp.cleanup();
  }
});
