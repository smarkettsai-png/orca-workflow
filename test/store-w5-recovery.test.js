import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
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

test('takeoverOwnership enforces expectedGeneration and rotates generation', () => {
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

test('writeLockManager enforces overlap and platform case rules and releases cleanly', () => {
  const temp = makeTempHome();
  try {
    const locks = createWriteLockManager(temp.home);
    const ws = path.join(temp.home, 'ws-case');

    const acquiredA = locks.acquire({
      workflowId: 'wf-a',
      stepId: 'w1',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['src/App.js'],
      platform: 'win32',
    });
    assert.equal(acquiredA.ok, true);

    const conflictChildWin = locks.acquire({
      workflowId: 'wf-b',
      stepId: 'w2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC'],
      platform: 'win32',
    });
    assert.equal(conflictChildWin.ok, false);
    assert.equal(conflictChildWin.holder.workflowId, 'wf-a');
    assert.equal(conflictChildWin.holder.stepId, 'w1');

    const allowedCasePosix = locks.acquire({
      workflowId: 'wf-c',
      stepId: 'w3',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC/App.js'],
      platform: 'linux',
    });
    assert.equal(allowedCasePosix.ok, true);

    const disjoint = locks.acquire({
      workflowId: 'wf-d',
      stepId: 'w4',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['docs/readme.md'],
      platform: 'win32',
    });
    assert.equal(disjoint.ok, true);

    locks.release({ workflowId: 'wf-a', stepId: 'w1', workspaceRoot: ws, platform: 'win32' });
    const afterRelease = locks.acquire({
      workflowId: 'wf-b',
      stepId: 'w2',
      attempt: 1,
      workspaceRoot: ws,
      paths: ['SRC'],
      platform: 'win32',
    });
    assert.equal(afterRelease.ok, true);
  } finally {
    temp.cleanup();
  }
});
