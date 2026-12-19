import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

function initSampleWorkflow(store) {
  const id = newWorkflowId();
  store.initWorkflow(id, {
    plan: {
      version: 1,
      maxParallel: 1,
      order: ['step-a'],
      steps: [
        {
          id: 'step-a',
          agent: 'antigravity',
          task: 'check',
          access: 'read',
          paths: [],
          accept: 'report',
          dependsOn: [],
          requiredChecks: [],
        },
      ],
    },
    source: { host: 'cli' },
  });
  return id;
}

test('writeSnapshot writes atomically with lastSeq and leaves no temp files behind', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const wfDir = path.join(temp.home, 'workflows', id);

    assert.equal(store.readSnapshot(id), null);

    store.appendEvent(id, { type: 'workflow.started', payload: {} });
    store.appendEvent(id, { type: 'step.dispatched', payload: {}, stepId: 'step-a' });

    const snap1 = store.writeSnapshot(id, { status: 'running', steps: { 'step-a': 'running' } });
    assert.equal(snap1.lastSeq, 2);
    assert.equal(snap1.workflowId, id);
    assert.equal(snap1.status, 'running');
    assert.equal(Number.isNaN(Date.parse(snap1.updatedAt)), false);
    assert.deepEqual(store.readSnapshot(id), snap1);

    const largePayload = '資料'.repeat(20_000);
    for (let i = 1; i <= 10; i += 1) {
      const snap = store.writeSnapshot(id, {
        status: i === 10 ? 'succeeded' : 'running',
        lastSeq: i + 10,
        payload: largePayload,
        iteration: i,
      });
      assert.equal(snap.lastSeq, i + 10);
      const readBack = store.readSnapshot(id);
      assert.equal(readBack.iteration, i);
      assert.equal(readBack.payload.length, largePayload.length);
    }

    const entries = fs.readdirSync(wfDir);
    assert.equal(
      entries.some((name) => name.includes('.tmp-')),
      false,
      `unexpected temp files left behind: ${entries.join(', ')}`,
    );

    assert.throws(
      () => store.writeSnapshot(id, { status: 'running', lastSeq: -1 }),
      (err) => err instanceof Error && err.code === 'INVALID_ARGUMENT',
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('readSnapshot throws CORRUPT_SNAPSHOT on invalid JSON', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    fs.writeFileSync(path.join(temp.home, 'workflows', id, 'snapshot.json'), '{partial', 'utf8');

    assert.throws(
      () => store.readSnapshot(id),
      (err) => err instanceof Error && err.code === 'CORRUPT_SNAPSHOT',
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('writeResult creates immutable sequential result-<version>.json and readLatestResult orders numerically', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const wfDir = path.join(temp.home, 'workflows', id);

    assert.equal(store.readLatestResult(id), null);
    assert.equal(store.readResult(id, 1), null);

    const written = [];
    for (let v = 1; v <= 11; v += 1) {
      const res = store.writeResult(id, {
        status: v % 2 === 0 ? 'failed' : 'succeeded',
        attemptSummary: `version-${v}`,
      });
      assert.equal(res.version, v);
      assert.equal(res.workflowId, id);
      assert.equal(fs.existsSync(path.join(wfDir, `result-${v}.json`)), true);
      written.push(res);
    }

    assert.deepEqual(store.readLatestResult(id), written[10]);
    assert.deepEqual(store.readResult(id, 1), written[0]);
    assert.deepEqual(store.readResult(id, 2), written[1]);

    assert.throws(
      () => store.writeResult(id, { version: 1, status: 'tampered' }),
      (err) => err instanceof Error && err.code === 'IMMUTABLE_FILE_EXISTS',
    );
    assert.deepEqual(store.readResult(id, 1), written[0]);

    assert.throws(
      () => store.writeResult(id, { version: 0, status: 'bad' }),
      (err) => err instanceof Error && err.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => store.writeResult(id, { version: 99, status: 'gap' }),
      (err) => err instanceof Error && err.code === 'INVALID_ARGUMENT',
    );
    assert.equal(store.readLatestResult(id).version, 11);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('writeSnapshot preserves previous snapshot and cleans temp file when renameSync fails', (t) => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const wfDir = path.join(temp.home, 'workflows', id);
    const previous = store.writeSnapshot(id, { status: 'running', lastSeq: 1 });

    t.mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
    });

    assert.throws(
      () => store.writeSnapshot(id, { status: 'succeeded', lastSeq: 2 }),
      /simulated rename failure/,
    );
    assert.deepEqual(store.readSnapshot(id), previous);
    assert.equal(
      fs.readdirSync(wfDir).some((name) => name.includes('.tmp-')),
      false,
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('writeResult leaves no final or temp file when fsyncSync fails', (t) => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const wfDir = path.join(temp.home, 'workflows', id);

    const fsyncMock = t.mock.method(fs, 'fsyncSync', () => {
      throw Object.assign(new Error('simulated enospc'), { code: 'ENOSPC' });
    });

    assert.throws(
      () => store.writeResult(id, { status: 'succeeded' }),
      /simulated enospc/,
    );
    assert.equal(fs.existsSync(path.join(wfDir, 'result-1.json')), false);
    assert.equal(store.readLatestResult(id), null);
    assert.equal(
      fs.readdirSync(wfDir).some((name) => name.includes('.tmp-')),
      false,
    );

    fsyncMock.mock.restore();
    const saved = store.writeResult(id, { status: 'succeeded' });
    assert.equal(saved.version, 1);
    assert.deepEqual(store.readLatestResult(id), saved);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
