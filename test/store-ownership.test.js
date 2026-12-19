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

    // Second acquire fails with OWNERSHIP_HELD.
    assert.throws(
      () => store.acquireOwnership(id, { owner: 'coord-2' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_HELD',
    );

    // Wrong generation cannot release ownership.
    assert.throws(
      () => store.releaseOwnership(id, { owner: 'coord-2', generation: 'wrong-generation' }),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_MISMATCH',
    );
    assert.equal(store.readOwnership(id).generation, token1.generation);

    // Matching generation releases ownership.
    const released = store.releaseOwnership(id, token1);
    assert.equal(released.released, true);
    assert.equal(store.readOwnership(id), null);

    // Releasing again when unheld throws OWNERSHIP_NOT_HELD.
    assert.throws(
      () => store.releaseOwnership(id, token1),
      (err) => err instanceof Error && err.code === 'OWNERSHIP_NOT_HELD',
    );

    // Re-acquiring produces a distinct generation; stale token1 cannot release token2.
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

    // Simulate a very old owner record from years ago.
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

    // Corrupt owner record is also never auto-deleted or stolen.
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
