import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  STORE_SCHEMA_VERSION,
  assertWorkflowId,
  createStore,
  isValidWorkflowId,
  newWorkflowId,
} from '../src/store/index.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

function makeFrozenPlan() {
  const step1 = Object.freeze({
    id: 'config',
    agent: 'antigravity',
    task: '唯讀調查設定載入順序\n列出檔案與 "行號" 與 \'引號\'。',
    access: 'read',
    paths: Object.freeze([]),
    accept: 'report',
    dependsOn: Object.freeze([]),
    requiredChecks: Object.freeze([]),
  });
  const step2 = Object.freeze({
    id: 'tests',
    agent: 'copilot',
    task: '檢查測試涵蓋率。',
    access: 'read',
    paths: Object.freeze([]),
    accept: 'review',
    dependsOn: Object.freeze(['config']),
    requiredChecks: Object.freeze(['unit-tests']),
  });
  return Object.freeze({
    version: 1,
    maxParallel: 2,
    order: Object.freeze(['config', 'tests']),
    steps: Object.freeze([step1, step2]),
  });
}

test('newWorkflowId produces unique, time-sortable [a-z0-9-] IDs under rapid calls', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const ids = [];
    const seen = new Set();
    for (let i = 0; i < 500; i += 1) {
      const id = newWorkflowId();
      assert.match(id, /^[a-z0-9-]+$/);
      assert.equal(isValidWorkflowId(id), true);
      assert.equal(assertWorkflowId(id), id);
      assert.equal(seen.has(id), false, `duplicate workflowId: ${id}`);
      seen.add(id);
      ids.push(id);
    }

    const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(ids, sorted);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('workflowId validation rejects path traversal, uppercase, spaces, and empty values', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const badIds = [
      '',
      '   ',
      '../escape',
      'a/b',
      'a\\b',
      'a.b',
      'WF-1',
      'has_underscore',
      'has space',
      '-leading-hyphen',
      'null\0byte',
      'a'.repeat(129),
      null,
      123,
    ];
    for (const bad of badIds) {
      assert.equal(isValidWorkflowId(bad), false);
      assert.throws(
        () => assertWorkflowId(bad),
        (err) => err instanceof Error && err.code === 'INVALID_WORKFLOW_ID',
      );
    }

    const store = createStore(temp.home);
    assert.throws(
      () => store.initWorkflow('../bad', { plan: {}, source: {} }),
      (err) => err instanceof Error && err.code === 'INVALID_WORKFLOW_ID',
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('createStore defaults to resolveHome using ORCA_WORKFLOW_HOME', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  const prevHome = process.env.ORCA_WORKFLOW_HOME;
  try {
    process.env.ORCA_WORKFLOW_HOME = temp.home;
    const store = createStore();
    const id = newWorkflowId();
    store.initWorkflow(id, { plan: makeFrozenPlan(), source: { host: 'cli' } });

    assert.equal(fs.existsSync(path.join(temp.home, 'workflows', id, 'plan.json')), true);
    assert.equal(fs.existsSync(path.join(temp.home, 'workflows', id, 'source.json')), true);
    assert.deepEqual(store.listWorkflows().map((w) => w.workflowId), [id]);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    if (prevHome === undefined) {
      delete process.env.ORCA_WORKFLOW_HOME;
    } else {
      process.env.ORCA_WORKFLOW_HOME = prevHome;
    }
    temp.cleanup();
  }
});

test('initWorkflow stores immutable plan and source once and refuses re-initialization', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    const plan = makeFrozenPlan();
    const source = { host: 'pi', sessionId: 'sess-1', submittedBy: 'user' };

    const init = store.initWorkflow(id, { plan, source });
    assert.equal(init.workflowId, id);
    assert.equal(Number.isNaN(Date.parse(init.createdAt)), false);

    assert.deepEqual(store.readPlan(id), plan);
    assert.deepEqual(store.readSource(id), source);

    assert.throws(
      () => store.initWorkflow(id, { plan: { version: 1, tampered: true }, source }),
      (err) => err instanceof Error && err.code === 'WORKFLOW_EXISTS',
    );
    assert.deepEqual(store.readPlan(id), plan);
    assert.deepEqual(store.readSource(id), source);

    assert.equal(store.readPlan(newWorkflowId()), null);
    assert.equal(store.readSource(newWorkflowId()), null);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('appendEvent persists fsynced JSONL with schemaVersion, seq, ISO time, and optional fields', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    store.initWorkflow(id, { plan: makeFrozenPlan(), source: { host: 'cli' } });

    assert.deepEqual(store.readEvents(id), { events: [], tailCorrupt: false });

    const e1 = store.appendEvent(id, {
      type: 'workflow.started',
      payload: { note: '開始\n第二行 "quotes"' },
      runId: 'run-1',
    });
    assert.equal(e1.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(e1.workflowId, id);
    assert.equal(e1.seq, 1);
    assert.equal(Number.isNaN(Date.parse(e1.time)), false);
    assert.equal(e1.type, 'workflow.started');
    assert.deepEqual(e1.payload, { note: '開始\n第二行 "quotes"' });
    assert.equal(e1.runId, 'run-1');
    assert.equal('stepId' in e1, false);

    // Reopen with a new store instance to verify seq continues from persisted journal.
    const reopened = createStore(temp.home);
    const e2 = reopened.appendEvent(id, {
      type: 'step.dispatched',
      payload: { ok: true },
      stepId: 'config',
      attempt: 1,
      runId: 'run-1',
      taskId: 'task-1',
      dispatchId: 'ctx-1',
    });
    assert.equal(e2.seq, 2);
    assert.equal(e2.stepId, 'config');
    assert.equal(e2.attempt, 1);
    assert.equal(e2.taskId, 'task-1');
    assert.equal(e2.dispatchId, 'ctx-1');

    const { events, tailCorrupt } = reopened.readEvents(id);
    assert.equal(tailCorrupt, false);
    assert.deepEqual(events, [e1, e2]);

    const raw = fs.readFileSync(path.join(temp.home, 'workflows', id, 'events.jsonl'), 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.split('\n').filter(Boolean).length, 2);

    assert.throws(
      () => store.appendEvent(newWorkflowId(), { type: 'x', payload: {} }),
      (err) => err instanceof Error && err.code === 'WORKFLOW_NOT_FOUND',
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('readEvents reports truncated or invalid last line and throws on invalid middle line', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    store.initWorkflow(id, { plan: makeFrozenPlan(), source: { host: 'cli' } });

    const e1 = store.appendEvent(id, { type: 'one', payload: { n: 1 } });
    const e2 = store.appendEvent(id, { type: 'two', payload: { n: 2 } });
    const eventsPath = path.join(temp.home, 'workflows', id, 'events.jsonl');

    // Crash simulation 1: truncated JSON line with no trailing newline.
    fs.appendFileSync(eventsPath, '{"schemaVersion":1,"seq":3,"type":"cut', 'utf8');
    const truncated = store.readEvents(id);
    assert.equal(truncated.tailCorrupt, true);
    assert.deepEqual(truncated.events, [e1, e2]);

    // Refuses to append over corrupt tail instead of turning it into middle corruption.
    assert.throws(
      () => store.appendEvent(id, { type: 'three', payload: {} }),
      (err) => err instanceof Error && err.code === 'CORRUPT_JOURNAL',
    );

    // Crash simulation 2: invalid JSON last line ending with newline.
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n{not-json}\n`,
      'utf8',
    );
    const invalidLast = store.readEvents(id);
    assert.equal(invalidLast.tailCorrupt, true);
    assert.deepEqual(invalidLast.events, [e1, e2]);

    // Crash simulation 3: valid JSON last line missing trailing newline (cut before LF).
    fs.writeFileSync(eventsPath, `${JSON.stringify(e1)}\n${JSON.stringify(e2)}`, 'utf8');
    const noNewline = store.readEvents(id);
    assert.equal(noNewline.tailCorrupt, true);
    assert.deepEqual(noNewline.events, [e1]);

    // Crash simulation 4: invalid middle line must throw.
    const e3 = { ...e2, seq: 3, type: 'three' };
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify(e1)}\n{broken-middle\n${JSON.stringify(e3)}\n`,
      'utf8',
    );
    assert.throws(
      () => store.readEvents(id),
      (err) => err instanceof Error && err.code === 'CORRUPT_JOURNAL',
    );

    // Crash simulation 5: empty middle line must throw.
    fs.writeFileSync(eventsPath, `${JSON.stringify(e1)}\n\n${JSON.stringify(e3)}\n`, 'utf8');
    assert.throws(
      () => store.readEvents(id),
      (err) => err instanceof Error && err.code === 'CORRUPT_JOURNAL',
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('control requests, control receipts, and delivery receipts use separate JSONL files', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    const id = newWorkflowId();
    store.initWorkflow(id, { plan: makeFrozenPlan(), source: { host: 'pi' } });

    const req = store.appendControlRequest(id, {
      requestId: 'req-1',
      stepId: null,
      expectedAttempt: null,
      action: 'pause',
    });
    const ctrlReceipt = store.appendControlReceipt(id, {
      requestId: 'req-1',
      status: 'accepted',
    });
    const delivery = store.appendDeliveryReceipt(id, {
      resultVersion: 1,
      sessionId: 'sess-1',
      status: 'delivered',
    });

    assert.equal(req.seq, 1);
    assert.equal(ctrlReceipt.seq, 1);
    assert.equal(delivery.seq, 1);
    assert.equal(req.workflowId, id);
    assert.equal(ctrlReceipt.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(Number.isNaN(Date.parse(delivery.time)), false);

    assert.deepEqual(store.readControlRequests(id), { requests: [req], tailCorrupt: false });
    assert.deepEqual(store.readControlReceipts(id), { receipts: [ctrlReceipt], tailCorrupt: false });
    assert.deepEqual(store.readDeliveryReceipts(id), { receipts: [delivery], tailCorrupt: false });

    const wfDir = path.join(temp.home, 'workflows', id);
    assert.equal(fs.existsSync(path.join(wfDir, 'control-requests.jsonl')), true);
    assert.equal(fs.existsSync(path.join(wfDir, 'control-receipts.jsonl')), true);
    assert.equal(fs.existsSync(path.join(wfDir, 'delivery-receipts.jsonl')), true);

    // Same tail-corrupt rule applies to auxiliary journals.
    fs.appendFileSync(path.join(wfDir, 'control-requests.jsonl'), '{"requestId":"cut', 'utf8');
    const cr = store.readControlRequests(id);
    assert.equal(cr.tailCorrupt, true);
    assert.deepEqual(cr.requests, [req]);

    // Same middle-corrupt throw applies to delivery receipts.
    fs.writeFileSync(
      path.join(wfDir, 'delivery-receipts.jsonl'),
      `${JSON.stringify(delivery)}\nbad-line\n${JSON.stringify({ ...delivery, seq: 2 })}\n`,
      'utf8',
    );
    assert.throws(
      () => store.readDeliveryReceipts(id),
      (err) => err instanceof Error && err.code === 'CORRUPT_JOURNAL',
    );

    // Events journal remains untouched.
    assert.deepEqual(store.readEvents(id), { events: [], tailCorrupt: false });
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('listWorkflows returns initialized workflows newest first and ignores unrelated entries', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const store = createStore(temp.home);
    assert.deepEqual(store.listWorkflows(), []);

    const id1 = newWorkflowId();
    const id2 = newWorkflowId();
    const id3 = newWorkflowId();
    store.initWorkflow(id1, { plan: makeFrozenPlan(), source: { order: 1 } });
    store.initWorkflow(id2, { plan: makeFrozenPlan(), source: { order: 2 } });
    store.initWorkflow(id3, { plan: makeFrozenPlan(), source: { order: 3 } });

    // Place unrelated entries under workflows/ to ensure they are ignored.
    const wfRoot = path.join(temp.home, 'workflows');
    fs.writeFileSync(path.join(wfRoot, 'stray-file.txt'), 'ignore', 'utf8');
    fs.mkdirSync(path.join(wfRoot, 'Invalid_Dir_Name'));
    fs.mkdirSync(path.join(wfRoot, 'uninitialized-id'));

    const listed = store.listWorkflows();
    assert.deepEqual(
      listed.map((item) => item.workflowId),
      [id3, id2, id1],
    );
    for (const item of listed) {
      assert.equal(Number.isNaN(Date.parse(item.createdAt)), false);
    }

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
