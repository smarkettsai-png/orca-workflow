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
      order: ['s1'],
      steps: [
        {
          id: 's1',
          agent: 'antigravity',
          task: 'inspect',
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

test('ownership enforces exclusive acquire, matching-generation release, and no ABA reuse', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);

    assert.equal(store.readOwnership(id), null);

    const token1 = store.acquireOwnership(id, { owner: 'coord-1' });
    assert.equal(token1.owner, 'coord-1');
    assert.equal(typeof token1.generation, 'string');
    assert.ok(token1.generation.length > 0);

    const current = store.readOwnership(id);
    assert.equal(current.owner, 'coord-1');
    assert.equal(current.generation, token1.generation);

    assert.throws(
      () => store.acquireOwnership(id, { owner: 'coord-2' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_HELD',
    );

    assert.throws(
      () => store.releaseOwnership(id, { owner: 'coord-2', generation: 'wrong-generation' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_MISMATCH',
    );
    assert.equal(store.readOwnership(id).generation, token1.generation);

    const released = store.releaseOwnership(id, token1);
    assert.equal(released.released, true);
    assert.equal(store.readOwnership(id), null);

    assert.throws(
      () => store.releaseOwnership(id, token1),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_NOT_HELD',
    );

    const token2 = store.acquireOwnership(id, { owner: 'coord-2' });
    assert.notEqual(token2.generation, token1.generation);
    assert.throws(
      () => store.releaseOwnership(id, token1),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_MISMATCH',
    );
    assert.equal(store.readOwnership(id).owner, 'coord-2');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('ownership never performs automatic timeout-based takeover', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const ownerPath = path.join(temp.home, 'workflows', id, 'owner.json');

    const staleRecord = {
      owner: 'old-coordinator',
      generation: 'old-gen-2020',
      acquiredAt: '2020-01-01T00:00:00.000Z',
    };
    fs.writeFileSync(ownerPath, JSON.stringify(staleRecord), 'utf8');

    assert.throws(
      () => store.acquireOwnership(id, { owner: 'new-coordinator' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_HELD',
    );
    assert.deepEqual(store.readOwnership(id), staleRecord);

    fs.writeFileSync(ownerPath, '{corrupt', 'utf8');
    assert.throws(
      () => store.acquireOwnership(id, { owner: 'new-coordinator' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_HELD',
    );
    assert.throws(
      () => store.releaseOwnership(id, { generation: 'anything' }),
      (err) => err instanceof Error && err.code === 'CORRUPT_OWNERSHIP',
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('acquireOwnership leaves no owner.json or temp file when writeSync fails', (t) => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = initSampleWorkflow(store);
    const wfDir = path.join(temp.home, 'workflows', id);
    const ownerPath = path.join(wfDir, 'owner.json');

    const writeMock = t.mock.method(fs, 'writeSync', () => {
      throw Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' });
    });

    assert.throws(
      () => store.acquireOwnership(id, { owner: 'coord-1' }),
      /simulated write failure/,
    );
    assert.equal(fs.existsSync(ownerPath), false);
    assert.equal(store.readOwnership(id), null);
    assert.equal(
      fs.readdirSync(wfDir).some((name) => name.includes('.tmp-')),
      false,
    );

    writeMock.mock.restore();
    const token = store.acquireOwnership(id, { owner: 'coord-1' });
    assert.equal(token.owner, 'coord-1');
    assert.equal(store.readOwnership(id).generation, token.generation);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
