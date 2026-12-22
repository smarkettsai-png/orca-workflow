import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  affectedDownstream,
  availableActions,
  controlOutcome,
  describeStep,
  planResumeAction,
  submitControl,
} from '../src/control/index.js';
import { createStore } from '../src/store/index.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

const WORKFLOW_STATUSES = [
  'starting',
  'running',
  'waiting',
  'paused',
  'stopping',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
];

const STEP_STATUSES = [
  'pending',
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
  'accepted',
  'failed',
  'skipped',
  'cancelled',
];

const EXPECTED_WORKFLOW_ACTIONS = {
  starting: ['stop'],
  running: ['pause', 'stop'],
  waiting: ['pause', 'stop'],
  paused: ['resume', 'stop'],
  stopping: ['stop'],
  succeeded: [],
  failed: [],
  cancelled: [],
  unknown: [],
};

const EXPECTED_ACTIVE_STEP_ACTIONS = {
  pending: ['skip'],
  dispatching: ['skip'],
  running: ['skip'],
  waiting_human: ['skip'],
  awaiting_acceptance: ['accept', 'reject', 'skip'],
  accepted: [],
  failed: ['retry', 'skip'],
  skipped: [],
  cancelled: [],
};

const SETTLED_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

function makeDagPlan() {
  return {
    version: 1,
    maxParallel: 2,
    order: ['a', 'b', 'c', 'd'],
    steps: [
      {
        id: 'a',
        agent: 'antigravity',
        task: 'Read repo A',
        access: 'read',
        accept: 'report',
        dependsOn: [],
        paths: [],
      },
      {
        id: 'b',
        agent: 'antigravity',
        task: 'Read repo B',
        access: 'read',
        accept: 'review',
        dependsOn: ['a'],
        paths: ['src/a.js'],
      },
      {
        id: 'c',
        agent: 'copilot',
        task: 'Edit file C',
        access: 'write',
        accept: 'review',
        dependsOn: ['b'],
        paths: ['src/c.js'],
      },
      {
        id: 'd',
        agent: 'antigravity',
        task: 'Independent step',
        access: 'read',
        accept: 'report',
        dependsOn: [],
        paths: [],
      },
    ],
  };
}

test('availableActions covers every workflow status and step status', () => {
  assert.deepEqual(availableActions(null), ['stop']);
  assert.deepEqual(availableActions(null, 'a'), ['skip']);

  for (const wfStatus of WORKFLOW_STATUSES) {
    const wfSnapshot = { status: wfStatus, steps: {} };
    assert.deepEqual(
      availableActions(wfSnapshot, null),
      EXPECTED_WORKFLOW_ACTIONS[wfStatus],
      `workflow status ${wfStatus}`,
    );
    assert.deepEqual(
      availableActions(wfSnapshot),
      EXPECTED_WORKFLOW_ACTIONS[wfStatus],
      `workflow status ${wfStatus} with omitted stepId`,
    );

    for (const stepStatus of STEP_STATUSES) {
      const snapshot = {
        status: wfStatus,
        paused: wfStatus === 'paused',
        lastSeq: 1,
        steps: {
          s1: { status: stepStatus, attempt: 1 },
        },
      };
      const expected = SETTLED_STATUSES.has(wfStatus)
        ? (wfStatus !== 'unknown' && stepStatus === 'failed' ? ['retry'] : [])
        : EXPECTED_ACTIVE_STEP_ACTIONS[stepStatus];
      assert.deepEqual(
        availableActions(snapshot, 's1'),
        expected,
        `workflow=${wfStatus} step=${stepStatus}`,
      );
    }

    const expectedMissingStep = SETTLED_STATUSES.has(wfStatus) ? [] : ['skip'];
    assert.deepEqual(
      availableActions(wfSnapshot, 'missing-step'),
      expectedMissingStep,
      `workflow=${wfStatus} missing step`,
    );
  }

  assert.deepEqual(availableActions({ status: 'running', paused: true }, null), ['resume', 'stop']);
  assert.deepEqual(availableActions({ status: 'waiting', paused: true }, null), ['resume', 'stop']);
  assert.deepEqual(availableActions({ status: 'stopping', paused: true }, null), ['stop']);
  assert.deepEqual(availableActions({ status: 'succeeded', paused: true }, null), []);
  assert.deepEqual(
    availableActions({
      status: 'waiting',
      steps: {
        q: { status: 'waiting_human', attempt: 1, question: { messageId: 'msg_1', text: 'Need input?' } },
      },
    }, 'q'),
    ['reply', 'skip'],
  );
  assert.deepEqual(
    availableActions({
      status: 'running',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', endedAt: '2026-01-01T00:00:00.000Z' },
      },
    }, 'f'),
    ['skip'],
  );
  assert.deepEqual(
    availableActions({
      status: 'running',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', window: 'released' },
      },
    }, 'f'),
    ['retry', 'skip'],
  );
  assert.deepEqual(
    availableActions({
      status: 'failed',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', window: 'released' },
      },
    }, 'f'),
    ['retry'],
  );
  assert.deepEqual(
    availableActions({
      status: 'failed',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', window: 'open', liveness: 'exited' },
      },
    }, 'f'),
    [],
  );
  assert.deepEqual(
    availableActions({
      status: 'failed',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', window: 'retained', liveness: 'exited' },
      },
    }, 'f'),
    [],
  );
  assert.deepEqual(
    availableActions({
      status: 'unknown',
      steps: {
        f: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', window: 'released' },
      },
    }, 'f'),
    [],
  );
});

test('affectedDownstream returns transitive dependents in plan order without self', () => {
  const plan = makeDagPlan();
  assert.deepEqual(affectedDownstream(plan, 'a'), ['b', 'c']);
  assert.deepEqual(affectedDownstream(plan, 'b'), ['c']);
  assert.deepEqual(affectedDownstream(plan, 'c'), []);
  assert.deepEqual(affectedDownstream(plan, 'd'), []);

  const diamond = {
    order: ['root', 'left', 'right', 'join'],
    steps: [
      { id: 'root', dependsOn: [] },
      { id: 'left', dependsOn: ['root'] },
      { id: 'right', dependsOn: ['root'] },
      { id: 'join', dependsOn: ['left', 'right'] },
    ],
  };
  assert.deepEqual(affectedDownstream(diamond, 'root'), ['left', 'right', 'join']);
});

test('submitControl validates inputs, writes requests with exact fields and params', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    store.initWorkflow('wf-ctl', { plan: makeDagPlan(), source: { submittedBy: 'test' } });
    store.appendEvent('wf-ctl', { type: 'started', payload: null });
    store.appendEvent('wf-ctl', { type: 'step_waiting', payload: null });
    store.writeSnapshot('wf-ctl', {
      status: 'waiting',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      paused: false,
      steps: {
        a: {
          status: 'waiting_human',
          attempt: 2,
          dispatchId: 'ctx-a',
          taskId: 'task-a',
          question: { messageId: 'msg-q1', text: 'Continue?' },
        },
        b: { status: 'awaiting_acceptance', attempt: 3, dispatchId: 'ctx-b', taskId: 'task-b' },
        c: { status: 'failed', attempt: 4, dispatchId: 'ctx-c', taskId: 'task-c' },
        d: { status: 'accepted', attempt: 1, dispatchId: 'ctx-d', taskId: 'task-d' },
      },
    });

    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'bogus' }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'BAD!', action: 'pause' }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-missing', action: 'pause' }),
      (err) => err.code === 'NOT_FOUND' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'pause', stepId: 'a' }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: null }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: 'nope' }),
      (err) => err.code === 'NOT_FOUND' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'resume' }),
      (err) => err.code === 'ACTION_NOT_AVAILABLE' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: 'd' }),
      (err) => err.code === 'ACTION_NOT_AVAILABLE' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'reject', stepId: 'b', params: {} }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'reply', stepId: 'a', params: { text: '   ' } }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );

    assert.deepEqual(store.readControlRequests('wf-ctl').requests, []);

    const replyText = '中文回覆 "引號" \'單引號\'\n第二行內容';
    const replyPromise = submitControl({
      store,
      workflowId: 'wf-ctl',
      action: 'reply',
      stepId: 'a',
      params: { text: replyText },
    });
    assert.equal(typeof replyPromise.then, 'function');
    const replyRes = await replyPromise;
    assert.match(replyRes.requestId, /^req_/);
    assert.equal(replyRes.snapshotSeq, 2);
    assert.equal(replyRes.expectedAttempt, 2);

    const rejectReason = '缺少驗證\n請補充 "evidence"';
    const rejectRes = await submitControl({
      store,
      workflowId: 'wf-ctl',
      action: 'reject',
      stepId: 'b',
      params: { reason: rejectReason },
    });
    assert.equal(rejectRes.expectedAttempt, 3);

    const pauseRes = await submitControl({ store, workflowId: 'wf-ctl', action: 'pause' });
    assert.equal(pauseRes.expectedAttempt, null);

    const overrideRes = await submitControl({
      store,
      workflowId: 'wf-ctl',
      action: 'skip',
      stepId: 'c',
      expectedAttempt: 1,
    });
    assert.equal(overrideRes.expectedAttempt, 1);

    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: 'c', expectedAttempt: -1 }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'pause', expectedAttempt: 0 }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'retry', stepId: 'c' }),
      (err) => err.code === 'ACTION_NOT_AVAILABLE' && err.exitCode === 4,
    );

    const { requests } = store.readControlRequests('wf-ctl');
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[0].params, { text: replyText, messageId: 'msg-q1' });
    assert.equal(requests[0].stepId, 'a');
    assert.equal(requests[0].expectedAttempt, 2);
    assert.deepEqual(requests[1].params, { reason: rejectReason });
    assert.equal(requests[1].stepId, 'b');
    assert.equal(requests[1].expectedAttempt, 3);
    assert.deepEqual(requests[2].params, {});
    assert.equal(requests[2].stepId, null);
    assert.equal(requests[2].expectedAttempt, null);
    assert.equal(requests[3].action, 'skip');
    assert.equal(requests[3].stepId, 'c');
    assert.equal(requests[3].expectedAttempt, 1);

    store.writeSnapshot('wf-ctl', {
      status: 'failed',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      paused: false,
      steps: {
        c: { status: 'failed', attempt: 4, dispatchId: 'ctx-c', taskId: 'task-c' },
        d: { status: 'accepted', attempt: 1, dispatchId: 'ctx-d', taskId: 'task-d' },
      },
    });
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'stop' }),
      (err) => err.code === 'ALREADY_SETTLED' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: 'c' }),
      (err) => err.code === 'ALREADY_SETTLED' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'retry', stepId: 'c' }),
      (err) => err.code === 'ATTEMPT_NOT_PROVEN_ENDED' && err.exitCode === 4,
    );

    store.writeSnapshot('wf-ctl', {
      status: 'unknown',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      paused: false,
      steps: {
        c: { status: 'running', attempt: 4, dispatchId: 'ctx-c', taskId: 'task-c' },
      },
    });
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'stop' }),
      (err) => err.code === 'ALREADY_SETTLED' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'pause' }),
      (err) => err.code === 'ALREADY_SETTLED' && err.exitCode === 4,
    );
    await assert.rejects(
      () => submitControl({ store, workflowId: 'wf-ctl', action: 'skip', stepId: 'c' }),
      (err) => err.code === 'ALREADY_SETTLED' && err.exitCode === 4,
    );
    assert.equal(store.readControlRequests('wf-ctl').requests.length, 4);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('controlOutcome reports pending, applied and rejected states', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    store.initWorkflow('wf-out', { plan: makeDagPlan(), source: { submittedBy: 'test' } });
    store.writeSnapshot('wf-out', {
      status: 'running',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      steps: {},
    });

    const submitted = await submitControl({ store, workflowId: 'wf-out', action: 'pause' });
    assert.deepEqual(
      controlOutcome({ store, workflowId: 'wf-out', requestId: submitted.requestId }),
      { state: 'pending', reason: null },
    );

    store.appendControlReceipt('wf-out', {
      requestId: submitted.requestId,
      action: 'pause',
      outcome: 'applied',
      reason: 'paused now',
    });
    assert.deepEqual(
      controlOutcome({ store, workflowId: 'wf-out', requestId: submitted.requestId }),
      { state: 'applied', reason: 'paused now' },
    );

    store.appendControlReceipt('wf-out', {
      requestId: 'req_rej',
      action: 'skip',
      outcome: 'rejected',
      reason: 'stale attempt',
    });
    assert.deepEqual(
      controlOutcome({ store, workflowId: 'wf-out', requestId: 'req_rej' }),
      { state: 'rejected', reason: 'stale attempt' },
    );

    assert.throws(
      () => controlOutcome({ store, workflowId: 'wf-out', requestId: '' }),
      (err) => err.code === 'INVALID_ARGUMENT' && err.exitCode === 2,
    );
    assert.throws(
      () => controlOutcome({ store, workflowId: 'wf-none', requestId: 'req_1' }),
      (err) => err.code === 'NOT_FOUND' && err.exitCode === 2,
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('describeStep handles full snapshot, legacy snapshot fields and missing result', () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    store.initWorkflow('wf-desc', { plan: makeDagPlan(), source: { submittedBy: 'test' } });
    store.writeSnapshot('wf-desc', {
      status: 'waiting',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      paused: false,
      lastSeq: 2,
      steps: {
        a: {
          status: 'accepted',
          attempt: 1,
          dispatchId: 'ctx-a',
          taskId: 'task-a',
          reason: null,
        },
        b: {
          status: 'awaiting_acceptance',
          attempt: 2,
          dispatchId: 'ctx-b',
          taskId: 'task-b',
          reason: null,
          verdict: 'needs_review',
          summary: 'Checked module B',
          evidence: ['src/a.js:10'],
          specFile: 'C:/tmp/specs/b.md',
        },
      },
    });
    store.writeResult('wf-desc', {
      status: 'failed',
      steps: {
        a: { status: 'accepted', verdict: 'passed', summary: 'done' },
      },
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });

    const legacy = describeStep({ store, workflowId: 'wf-desc', stepId: 'a' });
    assert.equal(legacy.id, 'a');
    assert.equal(legacy.agent, 'antigravity');
    assert.equal(legacy.access, 'read');
    assert.equal(legacy.accept, 'report');
    assert.deepEqual(legacy.dependsOn, []);
    assert.deepEqual(legacy.paths, []);
    assert.equal(legacy.task, 'Read repo A');
    assert.equal(legacy.specFile, null);
    assert.equal(legacy.snapshot.verdict, null);
    assert.equal(legacy.snapshot.summary, null);
    assert.deepEqual(legacy.snapshot.evidence, []);
    assert.equal(legacy.snapshot.specFile, null);
    assert.deepEqual(legacy.result, { status: 'accepted', verdict: 'passed', summary: 'done' });
    assert.deepEqual(legacy.availableActions, []);

    const full = describeStep({ store, workflowId: 'wf-desc', stepId: 'b' });
    assert.equal(full.id, 'b');
    assert.equal(full.specFile, 'C:/tmp/specs/b.md');
    assert.deepEqual(full.dependsOn, ['a']);
    assert.deepEqual(full.paths, ['src/a.js']);
    assert.equal(full.result, null);
    assert.deepEqual(full.availableActions, ['accept', 'reject', 'skip']);

    const unstarted = describeStep({ store, workflowId: 'wf-desc', stepId: 'c' });
    assert.equal(unstarted.id, 'c');
    assert.equal(unstarted.snapshot, null);
    assert.equal(unstarted.specFile, null);
    assert.equal(unstarted.result, null);
    assert.deepEqual(unstarted.availableActions, ['skip']);

    assert.throws(
      () => describeStep({ store, workflowId: 'wf-desc', stepId: 'unknown' }),
      (err) => err.code === 'NOT_FOUND' && err.exitCode === 2,
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('submitControl validates params.stopScope before enqueue and rejects changed seq, attempt, or dispatchId', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    store.initWorkflow('wf-stop-scope', { plan: makeDagPlan(), source: { submittedBy: 'test' } });
    store.appendEvent('wf-stop-scope', { type: 'started', payload: null });
    store.writeSnapshot('wf-stop-scope', {
      status: 'running',
      runId: 'run-s',
      coordinatorTerminal: 'term-s',
      paused: false,
      lastSeq: 5,
      steps: {
        b: { status: 'running', attempt: 1, dispatchId: 'ctx-b1', taskId: 't-b' },
        a: { status: 'waiting_human', attempt: 2, dispatchId: 'ctx-a2', taskId: 't-a' },
        c: { status: 'pending', attempt: 0, dispatchId: null, taskId: null },
      },
    });

    await assert.rejects(
      () =>
        submitControl({
          store,
          workflowId: 'wf-stop-scope',
          action: 'stop',
          params: {
            stopScope: {
              lastSeq: 4,
              active: [
                { stepId: 'a', attempt: 2, dispatchId: 'ctx-a2' },
                { stepId: 'b', attempt: 1, dispatchId: 'ctx-b1' },
              ],
            },
          },
        }),
      (err) => err.code === 'STALE_STOP_SCOPE' && err.exitCode === 4,
    );

    await assert.rejects(
      () =>
        submitControl({
          store,
          workflowId: 'wf-stop-scope',
          action: 'stop',
          params: {
            stopScope: {
              lastSeq: 5,
              active: [
                { stepId: 'a', attempt: 1, dispatchId: 'ctx-a2' },
                { stepId: 'b', attempt: 1, dispatchId: 'ctx-b1' },
              ],
            },
          },
        }),
      (err) => err.code === 'STALE_STOP_SCOPE' && err.exitCode === 4,
    );

    await assert.rejects(
      () =>
        submitControl({
          store,
          workflowId: 'wf-stop-scope',
          action: 'stop',
          params: {
            stopScope: {
              lastSeq: 5,
              active: [
                { stepId: 'a', attempt: 2, dispatchId: 'ctx-a-old' },
                { stepId: 'b', attempt: 1, dispatchId: 'ctx-b1' },
              ],
            },
          },
        }),
      (err) => err.code === 'STALE_STOP_SCOPE' && err.exitCode === 4,
    );

    assert.equal(store.readControlRequests('wf-stop-scope').requests.length, 0);

    const scoped = await submitControl({
      store,
      workflowId: 'wf-stop-scope',
      action: 'stop',
      params: {
        stopScope: {
          lastSeq: 5,
          active: [
            { stepId: 'a', attempt: 2, dispatchId: 'ctx-a2' },
            { stepId: 'b', attempt: 1, dispatchId: 'ctx-b1' },
          ],
        },
      },
    });
    assert.ok(scoped.requestId);
    const reqs = store.readControlRequests('wf-stop-scope').requests;
    assert.equal(reqs.length, 1);
    assert.deepEqual(reqs[0].params, {
      stopScope: {
        lastSeq: 5,
        active: [
          { stepId: 'a', attempt: 2, dispatchId: 'ctx-a2' },
          { stepId: 'b', attempt: 1, dispatchId: 'ctx-b1' },
        ],
      },
    });

    const unscoped = await submitControl({
      store,
      workflowId: 'wf-stop-scope',
      action: 'stop',
    });
    assert.ok(unscoped.requestId);
    assert.deepEqual(store.readControlRequests('wf-stop-scope').requests[1].params, {});
  } finally {
    temp.cleanup();
  }
});

test('describeStep excludes stale historical result for awaiting_acceptance retry attempt and preserves checks, attachments, agentWait', () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    store.initWorkflow('wf-desc-retry', { plan: makeDagPlan(), source: { submittedBy: 'test' } });
    store.appendEvent('wf-desc-retry', { type: 'started', payload: null });
    store.writeResult('wf-desc-retry', {
      status: 'failed',
      steps: {
        b: {
          status: 'failed',
          verdict: 'failed',
          attempt: 1,
          dispatchId: 'ctx-b1',
          summary: 'OLD ATTEMPT 1 FAILURE',
          evidence: ['old.js:1'],
        },
      },
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });
    store.writeSnapshot('wf-desc-retry', {
      status: 'waiting',
      runId: 'run-r',
      coordinatorTerminal: 'term-r',
      paused: false,
      lastSeq: 4,
      steps: {
        b: {
          status: 'awaiting_acceptance',
          attempt: 2,
          dispatchId: 'ctx-b2',
          taskId: 'task-b',
          summary: 'NEW ATTEMPT 2 PASSED',
          evidence: ['new.js:2'],
          checks: [{ name: 'unit', status: 'passed', evidence: 'ok' }],
          attachments: [{ path: 'out.txt', status: 'present' }],
          agentWait: { kind: 'permission', source: 'hook' },
        },
      },
    });

    const desc = describeStep({ store, workflowId: 'wf-desc-retry', stepId: 'b' });
    assert.equal(desc.result, null);
    assert.equal(desc.task, 'Read repo B');
    assert.equal(desc.snapshot.summary, 'NEW ATTEMPT 2 PASSED');
    assert.deepEqual(desc.snapshot.evidence, ['new.js:2']);
    assert.deepEqual(desc.snapshot.checks, [{ name: 'unit', status: 'passed', evidence: 'ok' }]);
    assert.deepEqual(desc.snapshot.attachments, [{ path: 'out.txt', status: 'present' }]);
    assert.deepEqual(desc.snapshot.agentWait, { kind: 'permission', source: 'hook' });
    const current = { attempt: 2, dispatchId: 'ctx-b2', summary: 'MATCH' };
    for (const b of [{ attempt: 2 }, { dispatchId: 'ctx-b2' }, { ...current, dispatchId: 'ctx-b1' }, current]) {
      const result = describeStep({
        store: { ...store, readLatestResult: () => ({ steps: { b } }) },
        workflowId: 'wf-desc-retry',
        stepId: 'b',
      }).result;
      assert.deepEqual(result, b === current ? current : null);
    }
  } finally {
    temp.cleanup();
  }
});

test('planResumeAction handles unknown workflows according to liveness and bound run', () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    const plan = makeDagPlan();

    store.initWorkflow('wf-unk-bound', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-unk-bound', { type: 'run_bound', runId: 'run-u1', payload: { runId: 'run-u1' } });
    const boundSnap = store.writeSnapshot('wf-unk-bound', {
      status: 'unknown',
      runId: 'run-u1',
      coordinatorTerminal: 'term-dead',
      paused: false,
      steps: { a: { status: 'unknown', attempt: 1 } },
    });
    assert.deepEqual(
      planResumeAction({ store, workflowId: 'wf-unk-bound', snapshot: boundSnap }),
      { mode: 'takeover', status: 'unknown', wasPaused: false },
    );

    store.acquireOwnership('wf-unk-bound', { owner: 'coordinator:999999@term_dead', pid: 999999 });
    assert.deepEqual(
      planResumeAction({ store, workflowId: 'wf-unk-bound', snapshot: boundSnap }),
      { mode: 'takeover', status: 'unknown', wasPaused: false },
    );

    store.initWorkflow('wf-unk-live', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-unk-live', { type: 'run_bound', runId: 'run-u2', payload: { runId: 'run-u2' } });
    const liveSnap = store.writeSnapshot('wf-unk-live', {
      status: 'unknown',
      runId: 'run-u2',
      coordinatorTerminal: 'term-live',
      paused: false,
      steps: { a: { status: 'unknown', attempt: 1 } },
    });
    store.acquireOwnership('wf-unk-live', { owner: `coordinator:${process.pid}@term_live`, pid: process.pid });
    const livePlan = planResumeAction({ store, workflowId: 'wf-unk-live', snapshot: liveSnap });
    assert.notEqual(livePlan.mode, 'takeover');
    assert.deepEqual(livePlan, { mode: 'control', status: 'unknown' });

    store.initWorkflow('wf-unk-unbound', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-unk-unbound', { type: 'submitted', payload: {} });
    const unboundSnap = store.writeSnapshot('wf-unk-unbound', {
      status: 'unknown',
      runId: null,
      coordinatorTerminal: null,
      paused: false,
      steps: { a: { status: 'unknown', attempt: 1 } },
    });
    const unboundPlanNoOwner = planResumeAction({ store, workflowId: 'wf-unk-unbound', snapshot: unboundSnap });
    assert.equal(unboundPlanNoOwner.mode, 'refuse');
    assert.equal(unboundPlanNoOwner.code, 'TAKEOVER_UNAVAILABLE');
    assert.equal(unboundPlanNoOwner.status, 'unknown');
    assert.match(unboundPlanNoOwner.message, /no bound Run/);

    store.acquireOwnership('wf-unk-unbound', { owner: 'coordinator:999999@term_dead', pid: 999999 });
    const unboundPlanDeadOwner = planResumeAction({ store, workflowId: 'wf-unk-unbound', snapshot: unboundSnap });
    assert.equal(unboundPlanDeadOwner.mode, 'refuse');
    assert.equal(unboundPlanDeadOwner.code, 'TAKEOVER_UNAVAILABLE');
    assert.equal(unboundPlanDeadOwner.status, 'unknown');

    for (const terminal of ['succeeded', 'failed', 'cancelled']) {
      const id = `wf-term-${terminal}`;
      store.initWorkflow(id, { plan, source: { submittedBy: 'test' } });
      store.appendEvent(id, { type: 'run_bound', runId: `run-${terminal}`, payload: { runId: `run-${terminal}` } });
      const snap = store.writeSnapshot(id, {
        status: terminal,
        runId: `run-${terminal}`,
        coordinatorTerminal: 'term-dead',
        paused: false,
        steps: {},
      });
      assert.deepEqual(
        planResumeAction({ store, workflowId: id, snapshot: snap }),
        { mode: 'control', status: terminal },
      );
    }
  } finally {
    temp.cleanup();
  }
});

test('submitControl flags coordinatorLive false only when takeover is required', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const plan = { version: 1, steps: [{ id: 'a', access: 'read', paths: [] }] };
  try {
    store.initWorkflow('wf-dead-null', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-dead-null', { type: 'run_bound', runId: 'run-dn', payload: { runId: 'run-dn' } });
    store.writeSnapshot('wf-dead-null', { status: 'running', runId: 'run-dn', coordinatorTerminal: 'term-dn', steps: {} });
    const nullRes = await submitControl({ store, workflowId: 'wf-dead-null', action: 'stop' });
    assert.equal(nullRes.coordinatorLive, false);
    assert.equal(store.readControlRequests('wf-dead-null').requests.length, 1);

    store.initWorkflow('wf-dead-pid', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-dead-pid', { type: 'run_bound', runId: 'run-dp', payload: { runId: 'run-dp' } });
    store.writeSnapshot('wf-dead-pid', { status: 'running', runId: 'run-dp', coordinatorTerminal: 'term-dp', steps: {} });
    store.acquireOwnership('wf-dead-pid', { owner: 'coordinator:999999@term-dp', pid: 999999 });
    const deadRes = await submitControl({ store, workflowId: 'wf-dead-pid', action: 'pause' });
    assert.equal(deadRes.coordinatorLive, false);
    assert.equal(store.readControlRequests('wf-dead-pid').requests.length, 1);

    store.initWorkflow('wf-live-pid', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-live-pid', { type: 'run_bound', runId: 'run-lp', payload: { runId: 'run-lp' } });
    store.writeSnapshot('wf-live-pid', { status: 'running', runId: 'run-lp', coordinatorTerminal: 'term-lp', steps: {} });
    store.acquireOwnership('wf-live-pid', { owner: `coordinator:${process.pid}@term-lp`, pid: process.pid });
    const liveRes = await submitControl({ store, workflowId: 'wf-live-pid', action: 'stop' });
    assert.equal(Object.hasOwn(liveRes, 'coordinatorLive'), false);

    store.initWorkflow('wf-uncertain-corrupt', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-uncertain-corrupt', { type: 'run_bound', runId: 'run-uc', payload: { runId: 'run-uc' } });
    store.writeSnapshot('wf-uncertain-corrupt', { status: 'running', runId: 'run-uc', coordinatorTerminal: 'term-uc', steps: {} });
    fs.writeFileSync(path.join(temp.home, 'workflows', 'wf-uncertain-corrupt', 'owner.json'), '{broken', 'utf8');
    const corruptRes = await submitControl({ store, workflowId: 'wf-uncertain-corrupt', action: 'stop' });
    assert.equal(Object.hasOwn(corruptRes, 'coordinatorLive'), false);

    store.initWorkflow('wf-starting-uncertain', { plan, source: { submittedBy: 'test' } });
    const startingRes = await submitControl({ store, workflowId: 'wf-starting-uncertain', action: 'stop' });
    assert.equal(Object.hasOwn(startingRes, 'coordinatorLive'), false);

    store.initWorkflow('wf-opaque-owner', { plan, source: { submittedBy: 'test' } });
    store.appendEvent('wf-opaque-owner', { type: 'run_bound', runId: 'run-oo', payload: { runId: 'run-oo' } });
    store.writeSnapshot('wf-opaque-owner', { status: 'running', runId: 'run-oo', coordinatorTerminal: 'term-oo', steps: {} });
    store.acquireOwnership('wf-opaque-owner', { owner: 'external-opaque' });
    const opaqueRes = await submitControl({ store, workflowId: 'wf-opaque-owner', action: 'stop' });
    assert.equal(Object.hasOwn(opaqueRes, 'coordinatorLive'), false);
  } finally {
    temp.cleanup();
  }
});
