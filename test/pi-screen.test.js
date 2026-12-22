import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createOrcaWorkflowExtension,
  createResultMessageRenderer,
  createScreenState,
  createWorkflowScreenController,
  formatControlStatus,
  formatTabName,
  formatWorkflowStatusLine,
  handleScreenKey,
  loadListRows,
  openWorkflowScreen,
  orderSteps,
  parseTerminalKey,
  renderScreenLines,
  stripAnsi,
  truncateLine,
  visibleWidth,
  wrapLine,
} from '../src/pi/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeTempHome } from './helpers/index.js';

function seedWorkflow(store, {
  sessionId = 'sess_a',
  status = 'running',
  paused = false,
  plan,
  steps,
  events = [],
  result = null,
}) {
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: process.cwd(),
      submitterTerminal: null,
      host: 'pi',
      origin: { sessionId, sessionFile: null },
    },
  });
  for (const evt of events) {
    store.appendEvent(workflowId, evt);
  }
  if (result) {
    store.writeResult(workflowId, result);
  }
  store.writeSnapshot(workflowId, {
    status,
    runId: 'run_screen',
    coordinatorTerminal: 'term_coord',
    paused,
    steps,
  });
  return workflowId;
}

function makeSamplePlan() {
  return {
    version: 1,
    title: 'Sample Feature Workflow',
    maxParallel: 2,
    order: ['prep', 'impl', 'review_step'],
    steps: [
      { id: 'review_step', title: 'Review changes', agent: 'antigravity', task: 'Review changes.', access: 'read', accept: 'review', dependsOn: ['impl'], paths: [], requiredChecks: [] },
      { id: 'prep', title: 'Prepare context', agent: 'antigravity', task: 'Prepare context.', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
      { id: 'impl', title: 'Edit target file', agent: 'antigravity', task: 'Edit target file.', access: 'write', accept: 'review', dependsOn: ['prep'], paths: ['src/app.js'], requiredChecks: ['tests'] },
    ],
  };
}

test('list rows show progress, pending human count, session marker, and persist across reload', () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const mine = seedWorkflow(store, {
      sessionId: 'sess_current',
      status: 'waiting',
      plan,
      steps: {
        prep: { status: 'accepted', attempt: 1, dispatchId: 'd1', taskId: 't1', reason: null },
        impl: { status: 'waiting_human', attempt: 1, dispatchId: 'd2', taskId: 't2', reason: 'question' },
        review_step: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'd3', taskId: 't3', reason: null },
      },
    });
    const other = seedWorkflow(store, {
      sessionId: 'sess_other',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'd4', taskId: 't4', reason: null },
        impl: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
        review_step: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
      },
    });

    const reloadedStore = createStore(temp.home);
    const rows = loadListRows(reloadedStore, 'sess_current');
    assert.equal(rows.length, 2);

    const mineRow = rows.find((r) => r.workflowId === mine);
    const otherRow = rows.find((r) => r.workflowId === other);
    assert.equal(mineRow.fromThisSession, true);
    assert.equal(mineRow.accepted, 1);
    assert.equal(mineRow.total, 3);
    assert.equal(mineRow.pendingHuman, 2);
    assert.equal(otherRow.fromThisSession, false);

    const state = createScreenState({ sessionId: 'sess_current', workflows: rows });
    const lines = renderScreenLines(state, { width: 120, height: 20 });
    assert.ok(lines.some((line) => line.includes('[*] Sample Feature Workflow | waiting | 1/3 | pending:2')));
    assert.ok(lines.some((line) => line.includes('[ ] Sample Feature Workflow | running | 0/3 | pending:0')));
    assert.equal(lines.join('\n').includes(mine), false);
    assert.equal(lines.join('\n').includes(other), false);
  } finally {
    temp.cleanup();
  }
});

test('workflow view orders steps by dependency order and omits empty optional fields and placeholder dashes', () => {
  const plan = makeSamplePlan();
  const snapshot = {
    status: 'running',
    steps: {
      review_step: { status: 'pending', attempt: 0 },
      prep: { status: 'accepted', attempt: 1, dispatchId: 'd1', taskId: 't1', reason: null },
      impl: { status: 'running', attempt: 2, dispatchId: 'd2', taskId: 't2', reason: null },
    },
  };

  const ordered = orderSteps(plan, snapshot);
  assert.deepEqual(
    ordered.map((entry) => entry.id),
    ['prep', 'impl', 'review_step'],
  );

  const state = {
    ...createScreenState({ nowMs: Date.parse('2026-01-01T00:01:00.000Z') }),
    view: 'workflow',
    workflowId: 'wf-order',
    plan,
    snapshot,
    steps: ordered,
  };
  const lines = renderScreenLines(state, { width: 180, height: 20 });
  const prepIndex = lines.findIndex((line) => line.includes('Prepare context | accepted'));
  const implIndex = lines.findIndex((line) => line.includes('Edit target file | running'));
  const revIndex = lines.findIndex((line) => line.includes('Review changes | pending'));
  assert.ok(prepIndex > 0 && prepIndex < implIndex && implIndex < revIndex);
  assert.equal(lines[prepIndex].includes('att:'), false);
  assert.ok(lines[implIndex].includes('att:2'));
  assert.equal(lines[implIndex].includes('elapsed:-'), false);
  assert.equal(lines[implIndex].includes('act:'), false);
  assert.equal(lines[implIndex].includes('stalled:-'), false);
  assert.equal(lines[implIndex].includes('agent:'), false);
  assert.equal(lines[revIndex].includes('waiting on Edit target file'), true);
  assert.ok(lines[0].includes('orca-workflow - Sample Feature Workflow'));
  assert.equal(lines[0].includes('wf-order'), false);
  assert.equal(lines.some((line) => line.includes('Started: -')), false);
});

test('only availableActions keys are offered and non-available keys emit no control effects', () => {
  const plan = makeSamplePlan();
  const settledSnapshot = {
    status: 'succeeded',
    paused: false,
    steps: {
      prep: { status: 'accepted', attempt: 1 },
      impl: { status: 'accepted', attempt: 1 },
      review_step: { status: 'accepted', attempt: 1 },
    },
  };
  const state = {
    ...createScreenState(),
    view: 'workflow',
    workflowId: 'wf-settled',
    plan,
    snapshot: settledSnapshot,
    steps: orderSteps(plan, settledSnapshot),
  };

  const lines = renderScreenLines(state, { width: 140, height: 20 });
  const hintLine = lines[lines.length - 1];
  assert.equal(hintLine.includes('p pause'), false);
  assert.equal(hintLine.includes('p resume'), false);
  assert.equal(hintLine.includes('r retry'), false);
  assert.equal(hintLine.includes('s skip'), false);
  assert.equal(hintLine.includes('x stop'), false);

  for (const key of ['char:p', 'char:r', 'char:s', 'char:x']) {
    const res = handleScreenKey(state, key);
    assert.deepEqual(res.effects, []);
  }
});

test('retry confirm renders old failure, affected downstream, and write paths, and submits expectedAttempt', () => {
  const plan = makeSamplePlan();
  const snapshot = {
    status: 'failed',
    steps: {
      prep: { status: 'accepted', attempt: 1 },
      impl: {
        status: 'failed',
        attempt: 3,
        reason: 'unit tests failed',
        attempts: [{ attempt: 2, dispatchId: 'ctx_old', status: 'failed', reason: 'timeout' }],
      },
      review_step: { status: 'pending', attempt: 0 },
    },
  };
  const state = {
    ...createScreenState(),
    view: 'confirm',
    previousView: 'workflow',
    workflowId: 'wf-retry',
    plan,
    snapshot,
    steps: orderSteps(plan, snapshot),
    confirm: {
      kind: 'retry',
      stepId: 'impl',
      expectedAttempt: 3,
      expectedDispatchId: 'ctx-impl',
      oldFailure: 'unit tests failed',
      downstream: ['review_step'],
      writePaths: ['src/app.js'],
    },
  };

  const lines = renderScreenLines(state, { width: 120, height: 20 });
  assert.ok(lines.some((line) => line.includes('Edit target file')));
  assert.ok(lines.some((line) => line.includes('unit tests failed')));
  assert.ok(lines.some((line) => line.includes('Review changes')));
  assert.ok(lines.some((line) => line.includes('src/app.js')));

  const confirmed = handleScreenKey(state, 'char:y');
  assert.deepEqual(confirmed.effects, [
    {
      type: 'submitControl',
      workflowId: 'wf-retry',
      action: 'retry',
      stepId: 'impl',
      expectedAttempt: 3,
      expectedDispatchId: 'ctx-impl',
      params: {},
    },
  ]);
});

test('accept, reject, reply, skip, pause/resume, and stop call submitControl with shown attempt and track receipts', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_ctrl',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'awaiting_acceptance', attempt: 2, dispatchId: 'ctx_prep', taskId: 'task_prep', reason: null },
        impl: { status: 'waiting_human', attempt: 4, dispatchId: 'ctx_impl', taskId: 'task_impl', reason: 'question', question: { messageId: 'm1', text: 'Continue?' } },
        review_step: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
      },
      events: [
        { type: 'dispatched', stepId: 'prep', attempt: 2, dispatchId: 'ctx_prep', payload: {} },
      ],
    });

    const controller = createWorkflowScreenController({ store, sessionId: 'sess_ctrl' });
    await controller.handleKey('enter');
    assert.equal(controller.getState().view, 'workflow');

    await controller.handleKey('enter');
    assert.equal(controller.getState().view, 'details');
    assert.ok(controller.render(120, 30).some((line) => line.includes('Timeline:')));
    assert.ok(controller.render(120, 30).some((line) => line.includes('dispatched')));

    store.writeSnapshot(workflowId, {
      status: 'running',
      runId: 'run_screen',
      coordinatorTerminal: 'term_coord',
      paused: false,
      steps: {
        prep: { status: 'awaiting_acceptance', attempt: 5, dispatchId: 'ctx_prep_new', taskId: 'task_prep', reason: null },
        impl: { status: 'waiting_human', attempt: 4, dispatchId: 'ctx_impl', taskId: 'task_impl', reason: 'question', question: { messageId: 'm1', text: 'Continue?' } },
        review_step: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
      },
    });

    await controller.handleKey('char:a');
    assert.deepEqual(store.readControlRequests(workflowId).requests, []);
    assert.match(controller.getState().notice, /Attempt changed/i);
    await controller.handleKey('char:a');
    let reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].action, 'accept');
    assert.equal(reqs[0].stepId, 'prep');
    assert.equal(reqs[0].expectedAttempt, 5);
    assert.ok(controller.render(120, 30).some((line) => line.includes('request sent')));

    store.appendControlReceipt(workflowId, {
      requestId: reqs[0].requestId,
      action: 'accept',
      outcome: 'rejected',
      reason: 'stale attempt',
    });
    controller.refresh();
    assert.ok(controller.render(120, 30).some((line) => line.includes('rejected: stale attempt')));

    await controller.handleKey('char:e');
    assert.equal(controller.getState().view, 'input');
    for (const ch of 'needs fix') {
      await controller.handleKey(`char:${ch}`);
    }
    await controller.handleKey('enter');
    reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 2);
    assert.equal(reqs[1].action, 'reject');
    assert.equal(reqs[1].expectedAttempt, 5);
    assert.deepEqual(reqs[1].params, { reason: 'needs fix' });

    store.appendControlReceipt(workflowId, {
      requestId: reqs[1].requestId,
      action: 'reject',
      outcome: 'applied',
      reason: null,
    });
    controller.refresh();
    assert.ok(controller.render(120, 30).some((line) => line.includes('applied')));

    await controller.handleKey('escape');
    await controller.handleKey('down');
    await controller.handleKey('enter');
    await controller.handleKey('char:q');
    for (const ch of 'yes go') {
      await controller.handleKey(`char:${ch}`);
    }
    await controller.handleKey('enter');
    reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 3);
    assert.equal(reqs[2].action, 'reply');
    assert.equal(reqs[2].stepId, 'impl');
    assert.equal(reqs[2].expectedAttempt, 4);
    assert.deepEqual(reqs[2].params, { messageId: 'm1', text: 'yes go' });

    await controller.handleKey('escape');
    await controller.handleKey('char:s');
    assert.equal(controller.getState().view, 'confirm');
    assert.ok(controller.render(120, 20).some((line) => line.includes('Review changes')));
    await controller.handleKey('char:y');
    reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 4);
    assert.equal(reqs[3].action, 'skip');
    assert.equal(reqs[3].stepId, 'impl');
    assert.equal(reqs[3].expectedAttempt, 4);

    await controller.handleKey('char:p');
    reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 5);
    assert.equal(reqs[4].action, 'pause');

    await controller.handleKey('char:x');
    assert.equal(controller.getState().confirm.kind, 'stop-1');
    await controller.handleKey('char:y');
    assert.equal(controller.getState().confirm.kind, 'stop-2');
    assert.ok(controller.render(120, 20).some((line) => line.includes('Sample Feature Workflow')));
    assert.equal(controller.render(120, 20).join('\n').includes(workflowId), false);
    assert.equal(store.readControlRequests(workflowId).requests.length, 5);
    await controller.handleKey('char:y');
    reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 6);
    assert.equal(reqs[5].action, 'stop');
    assert.equal(reqs[5].stepId, null);
  } finally {
    temp.cleanup();
  }
});

test('controller-level retry awaits submitControl, shows interim notice, tracks receipts, and surfaces takeover errors', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_retry_ctrl',
      status: 'failed',
      plan,
      steps: {
        prep: { status: 'accepted', attempt: 1, dispatchId: 'ctx_p', taskId: 't_p', reason: null },
        impl: {
          status: 'failed',
          attempt: 3,
          dispatchId: 'ctx_i',
          taskId: 't_i',
          reason: 'build failed',
          endedAt: '2026-12-19T00:00:00.000Z',
          window: 'released',
        },
        review_step: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
      },
    });

    const notices = [];
    let releaseSubmit;
    let calls = 0;
    const asyncSubmit = async (args) => {
      calls += 1;
      await new Promise((resolve) => {
        releaseSubmit = resolve;
      });
      const reqId = `req_retry_${calls}`;
      store.appendControlRequest(args.workflowId, {
        requestId: reqId,
        action: args.action,
        stepId: args.stepId,
        expectedAttempt: args.expectedAttempt,
        snapshotSeq: 1,
        params: args.params,
      });
      return {
        requestId: reqId,
        snapshotSeq: 1,
        expectedAttempt: args.expectedAttempt,
      };
    };

    const getOrca = () => ({
      workerShow: async () => ({
        dispatchId: 'ctx_i', taskId: 't_i', runId: 'run_screen', terminalState: 'released', liveness: 'exited',
      }),
    });
    const controller = createWorkflowScreenController({
      store,
      getOrca,
      sessionId: 'sess_retry_ctrl',
      submitControlFn: asyncSubmit,
      onChange() {
        const notice = controller.getState().notice;
        if (notice) {
          notices.push(notice);
        }
      },
    });

    await controller.handleKey('enter');
    await controller.handleKey('down');
    await new Promise(setImmediate);
    await controller.handleKey('char:r');
    assert.equal(controller.getState().view, 'confirm');
    assert.equal(controller.getState().confirm.kind, 'retry');
    assert.equal(controller.getState().confirm.expectedAttempt, 3);

    const confirmPromise = controller.handleKey('char:y');
    assert.ok(notices.includes('retry: starting coordinator...'));
    releaseSubmit();
    await confirmPromise;

    const reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].action, 'retry');
    assert.equal(reqs[0].stepId, 'impl');
    assert.equal(reqs[0].expectedAttempt, 3);
    assert.ok(controller.render(120, 24).some((line) => line.includes('request sent')));

    store.appendControlReceipt(workflowId, {
      requestId: reqs[0].requestId,
      action: 'retry',
      outcome: 'applied',
      reason: null,
    });
    controller.refresh();
    assert.ok(controller.render(120, 24).some((line) => line.includes('applied')));

    const failingController = createWorkflowScreenController({
      store,
      getOrca,
      sessionId: 'sess_retry_ctrl',
      submitControlFn: async () => {
        throw new Error('takeover lock held');
      },
    });
    await failingController.handleKey('enter');
    await failingController.handleKey('down');
    await new Promise(setImmediate);
    await failingController.handleKey('char:r');
    await failingController.handleKey('char:y');
    assert.match(failingController.getState().notice ?? '', /takeover lock held/);
  } finally {
    temp.cleanup();
  }
});

test('c shows workerRead text and o falls back when terminalSwitch is missing, throws, terminal is absent, or window is recycled', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_io',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_open', taskId: 'task_open', terminal: 'term_worker_open', window: 'open' },
        impl: { status: 'accepted', attempt: 1, dispatchId: 'ctx_recycled', taskId: 'task_recycled', terminal: 'term_worker_old', window: 'recycled' },
        review_step: { status: 'running', attempt: 1, dispatchId: 'ctx_no_term', taskId: 'task_no_term', window: 'open' },
      },
      result: {
        status: 'succeeded',
        steps: {
          impl: { status: 'accepted', verdict: 'passed', summary: 'Saved output summary.', evidence: [] },
        },
        reasons: [],
        pendingCleanup: [],
        deliveries: [],
      },
    });

    const missingOrca = {};
    const ctrlMissing = createWorkflowScreenController({
      store,
      sessionId: 'sess_io',
      getOrca: () => missingOrca,
    });
    await ctrlMissing.handleKey('enter');
    await ctrlMissing.handleKey('char:c');
    const missingOutput = ctrlMissing.render(120, 20).join('\n');
    assert.match(missingOutput, /Prepare context/);
    assert.equal(missingOutput.includes('term_worker_open'), false);
    assert.equal(missingOutput.includes('ctx_open'), false);
    assert.equal(missingOutput.includes('CLI:'), false);
    await ctrlMissing.handleKey('escape');
    await ctrlMissing.handleKey('char:o');
    const missingFocus = ctrlMissing.render(120, 20).join('\n');
    assert.match(missingFocus, /Prepare context/);
    assert.equal(missingFocus.includes('term_worker_open'), false);
    assert.equal(missingFocus.includes('orca terminal switch'), false);

    const workingOrca = {
      async workerRead({ dispatchId }) {
        return { text: `live log for ${dispatchId}\nline two` };
      },
      async terminalSwitch() {
        throw new Error('tab not found');
      },
    };
    const ctrlWorking = createWorkflowScreenController({
      store,
      sessionId: 'sess_io',
      getOrca: () => workingOrca,
    });
    await ctrlWorking.handleKey('enter');
    await ctrlWorking.handleKey('char:c');
    const outputLines = ctrlWorking.render(120, 20);
    assert.ok(outputLines.some((line) => line.includes('live log for ctx_open')));
    assert.ok(outputLines.some((line) => line.includes('line two')));

    await ctrlWorking.handleKey('escape');
    await ctrlWorking.handleKey('char:o');
    const throwFocus = ctrlWorking.render(120, 20).join('\n');
    assert.match(throwFocus, /tab not found/);
    assert.match(throwFocus, /Prepare context/);
    assert.equal(throwFocus.includes('term_worker_open'), false);
    assert.equal(throwFocus.includes('orca terminal switch'), false);

    await ctrlWorking.handleKey('escape');
    await ctrlWorking.handleKey('down');
    await ctrlWorking.handleKey('char:o');
    const recycledFocus = ctrlWorking.render(200, 20).join('\n');
    assert.match(recycledFocus, /recycled/i);
    assert.match(recycledFocus, /Saved output summary\./);
    assert.match(recycledFocus, /Edit target file: passed/);
    assert.equal(recycledFocus.includes(workflowId), false);
    assert.equal(recycledFocus.includes('Full result:'), false);

    await ctrlWorking.handleKey('escape');
    await ctrlWorking.handleKey('down');
    await ctrlWorking.handleKey('char:o');
    const noTermFocus = ctrlWorking.render(200, 20).join('\n');
    assert.match(noTermFocus, /Review changes/);
    assert.equal(noTermFocus.includes('ctx_no_term'), false);
  } finally {
    temp.cleanup();
  }
});

test('narrow terminals scroll and long output never covers input area', () => {
  const plan = makeSamplePlan();
  const snapshot = {
    status: 'waiting',
    steps: {
      prep: { status: 'waiting_human', attempt: 1, question: { messageId: 'm1', text: 'Question?' } },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  };
  const longText = Array.from({ length: 40 }, (_, i) => `line-${i + 1}-very-long-output-text`).join('\n');
  const state = {
    ...createScreenState(),
    view: 'input',
    previousView: 'details',
    workflowId: 'wf-narrow',
    plan,
    snapshot,
    steps: orderSteps(plan, snapshot),
    details: {
      agent: 'antigravity',
      access: 'read',
      accept: 'report',
      specFile: 'spec.json',
      dependsOn: [],
      paths: [],
      snapshot: { status: 'waiting_human', attempt: 1, summary: longText },
      result: null,
    },
    input: {
      action: 'reply',
      stepId: 'prep',
      expectedAttempt: 1,
      prompt: 'Reply: ',
      value: 'ok',
      error: null,
    },
    scrollOffset: 0,
  };

  const lines = renderScreenLines(state, { width: 32, height: 12 });
  assert.ok(lines.length <= 12);
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 32, `Line exceeded width 32: "${line}"`);
  }
  assert.ok(lines.some((line) => line.includes('Reply: ok_')));
  assert.ok(lines[lines.length - 1].includes('Enter submit'));
});

test('Esc closes the screen without any control request, dispose clears timer, and refresh skips unchanged lastSeq', async () => {
  const temp = makeTempHome();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const createdTimers = [];
  const clearedTimers = [];
  const scheduledCallbacks = [];

  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = realSetInterval(fn, ms, ...args);
    createdTimers.push(handle);
    scheduledCallbacks.push(fn);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    clearedTimers.push(handle);
    return realClearInterval(handle);
  };

  try {
    const store = createStore(temp.home);
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_esc',
      status: 'running',
      plan: makeSamplePlan(),
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_e', taskId: 't_e' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });

    let readPlanCount = 0;
    const countingStore = {
      ...store,
      readPlan(id) {
        readPlanCount += 1;
        return store.readPlan(id);
      },
    };
    const ctrl = createWorkflowScreenController({ store: countingStore, sessionId: 'sess_esc' });
    await ctrl.handleKey('enter');
    const readsAfterEnter = readPlanCount;
    ctrl.refresh();
    assert.equal(readPlanCount, readsAfterEnter);

    let capturedComponent = null;
    let renderCalls = 0;
    const fakeCtx = {
      mode: 'tui',
      ui: {
        async custom(factory) {
          return await new Promise((resolve) => {
            capturedComponent = factory(
              { terminal: { rows: 20 }, requestRender() { renderCalls += 1; } },
              { fg: (_color, text) => text },
              null,
              (value) => resolve(value),
            );
          });
        },
        notify() {},
      },
    };

    const openPromise = openWorkflowScreen({
      ctx: fakeCtx,
      store,
      sessionId: 'sess_esc',
      refreshMs: 5000,
    });
    assert.equal(capturedComponent.focused, true);
    assert.equal(createdTimers.length, 1);
    capturedComponent.handleInput('\x1b');
    await openPromise;
    assert.equal(capturedComponent.focused, false);
    assert.equal(clearedTimers.includes(createdTimers[0]), true);
    const rendersAtClose = renderCalls;
    scheduledCallbacks[0]();
    assert.equal(renderCalls, rendersAtClose);
    assert.deepEqual(store.readControlRequests(workflowId).requests, []);

    const openPromise2 = openWorkflowScreen({
      ctx: fakeCtx,
      store,
      sessionId: 'sess_esc',
      refreshMs: 5000,
    });
    assert.equal(createdTimers.length, 2);
    const rendersBeforeDispose = renderCalls;
    capturedComponent.dispose();
    assert.equal(capturedComponent.focused, false);
    assert.equal(clearedTimers.includes(createdTimers[1]), true);
    scheduledCallbacks[1]();
    assert.equal(renderCalls, rendersBeforeDispose);
    void openPromise2;

    assert.equal(parseTerminalKey('\x1b'), 'escape');
    assert.equal(parseTerminalKey('\r'), 'enter');
    assert.equal(parseTerminalKey('\x1b[A'), 'up');
    assert.equal(parseTerminalKey('\x1b[B'), 'down');
    assert.equal(parseTerminalKey('\x7f'), 'backspace');
    assert.equal(parseTerminalKey('o'), 'char:o');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    temp.cleanup();
  }
});

test('initialWorkflowId opens that workflow directly and an unknown id falls back to the list', async (t) => {
  const temp = makeTempHome();
  t.after(() => temp.cleanup());
  const store = createStore(temp.home);
  const steps = { prep: { status: 'running', attempt: 1, dispatchId: 'ctx_init', taskId: 't_init', reason: null } };
  const wanted = seedWorkflow(store, { plan: makeSamplePlan(), steps });
  seedWorkflow(store, { plan: { ...makeSamplePlan(), title: 'Another workflow' }, steps });

  const controller = createWorkflowScreenController({ store, sessionId: 'sess_a', initialWorkflowId: wanted });
  assert.equal(controller.getState().view, 'workflow');
  assert.equal(controller.getState().workflowId, wanted);
  assert.match(controller.render(120, 24).join('\n'), /Prepare context/);
  await controller.handleKey('escape');
  assert.equal(controller.getState().view, 'list');
  assert.equal(controller.getState().workflows[controller.getState().listIndex].workflowId, wanted);
  controller.dispose();

  const missing = createWorkflowScreenController({ store, sessionId: 'sess_a', initialWorkflowId: newWorkflowId() });
  assert.equal(missing.getState().view, 'list');
  missing.dispose();
});

test('scoped stop captures lastSeq and sorted active identities on first confirmation', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_stop_scope',
      status: 'running',
      plan,
      steps: {
        review_step: { status: 'waiting_human', attempt: 2, dispatchId: 'ctx_rev', taskId: 't_rev', question: { messageId: 'm1', text: 'Q?' } },
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_prep', taskId: 't_prep' },
        impl: { status: 'pending', attempt: 0, dispatchId: null, taskId: null },
      },
    });

    const controller = createWorkflowScreenController({ store, sessionId: 'sess_stop_scope' });
    await controller.handleKey('enter');
    await controller.handleKey('char:x');
    const capturedScope = controller.getState().confirm.stopScope;
    assert.deepEqual(capturedScope.active, [
      { stepId: 'prep', attempt: 1, dispatchId: 'ctx_prep' },
      { stepId: 'review_step', attempt: 2, dispatchId: 'ctx_rev' },
    ]);

    store.writeSnapshot(workflowId, {
      status: 'running',
      runId: 'run_screen',
      coordinatorTerminal: 'term_coord',
      paused: false,
      lastSeq: capturedScope.lastSeq + 1,
      steps: {
        review_step: { status: 'waiting_human', attempt: 2, dispatchId: 'ctx_rev', taskId: 't_rev', question: { messageId: 'm1', text: 'Q?' } },
        prep: { status: 'running', attempt: 2, dispatchId: 'ctx_prep_new', taskId: 't_prep' },
        impl: { status: 'pending', attempt: 0, dispatchId: null, taskId: null },
      },
    });

    await controller.handleKey('char:y');
    await controller.handleKey('char:y');
    assert.equal(store.readControlRequests(workflowId).requests.length, 0);
    assert.match(controller.getState().notice ?? '', /stale/i);
  } finally {
    temp.cleanup();
  }
});

test('details view shows only current attempt evidence, checks, attachments, task, and distinguishes agentWait', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    seedWorkflow(store, {
      sessionId: 'sess_ev',
      status: 'waiting',
      plan,
      steps: {
        prep: {
          status: 'awaiting_acceptance',
          attempt: 2,
          dispatchId: 'ctx_p2',
          taskId: 't_p',
          summary: 'ATTEMPT 2 SUMMARY',
          evidence: ['new-ev.js:10'],
          checks: [{ name: 'lint', status: 'passed', evidence: '0 errors' }],
          attachments: [{ path: 'artifact.txt', status: 'present' }],
          agentWait: { kind: 'permission', source: 'hook' },
        },
        impl: {
          status: 'running',
          attempt: 1,
          dispatchId: 'ctx_i1',
          taskId: 't_i',
          agentWait: null,
        },
        review_step: {
          status: 'pending',
          attempt: 0,
        },
      },
      result: {
        status: 'failed',
        steps: {
          prep: {
            status: 'failed',
            verdict: 'failed',
            attempt: 1,
            dispatchId: 'ctx_p1',
            summary: 'STALE ATTEMPT 1 SUMMARY',
            evidence: ['old-ev.js:1'],
          },
        },
        reasons: [],
        pendingCleanup: [],
        deliveries: [],
      },
    });

    const controller = createWorkflowScreenController({ store, sessionId: 'sess_ev' });
    await controller.handleKey('enter');
    await controller.handleKey('enter');
    const detailsText = controller.render(160, 40).join('\n');
    assert.match(detailsText, /Prepare context\./);
    assert.match(detailsText, /ATTEMPT 2 SUMMARY/);
    assert.equal(detailsText.includes('STALE ATTEMPT 1 SUMMARY'), false);
    assert.equal(detailsText.includes('old-ev.js:1'), false);
    assert.match(detailsText, /new-ev\.js:10/);
    assert.match(detailsText, /lint: passed/);
    assert.match(detailsText, /artifact\.txt/);
    assert.match(detailsText, /Agent wait: WAITING.*permission/i);
    await controller.handleKey('char:o');
    assert.doesNotMatch(controller.render(180, 40).join('\n'), /STALE ATTEMPT 1 SUMMARY/);
    await controller.handleKey('escape');

    await controller.handleKey('escape');
    await controller.handleKey('down');
    await controller.handleKey('enter');
    const implText = controller.render(160, 40).join('\n');
    assert.equal(implText.includes('Agent wait:'), false);
    assert.equal(implText.includes('none (observed)'), false);

    await controller.handleKey('escape');
    await controller.handleKey('down');
    await controller.handleKey('enter');
    const revText = controller.render(160, 40).join('\n');
    assert.equal(revText.includes('Agent wait:'), false);
    assert.equal(revText.includes('unobserved'), false);
  } finally {
    temp.cleanup();
  }
});

test('stale async workerRead and terminalSwitch responses are discarded after switching workflows', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const wfA = seedWorkflow(store, {
      sessionId: 'sess_stale',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_a', taskId: 't_a', terminal: 'term_a', window: 'open' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });
    const wfB = seedWorkflow(store, {
      sessionId: 'sess_stale',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_b', taskId: 't_b', terminal: 'term_b', window: 'open' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });

    const resolvers = new Map();
    const orca = {
      workerRead({ dispatchId }) {
        return new Promise((resolve) => {
          resolvers.set(dispatchId, resolve);
        });
      },
      terminalSwitch({ terminal }) {
        return new Promise((resolve) => {
          resolvers.set(terminal, resolve);
        });
      },
    };

    const controller = createWorkflowScreenController({
      store,
      sessionId: 'sess_stale',
      getOrca: () => orca,
    });
    const rows = controller.getState().workflows;
    const indexA = rows.findIndex((r) => r.workflowId === wfA);
    const indexB = rows.findIndex((r) => r.workflowId === wfB);
    while (controller.getState().listIndex !== indexA) {
      await controller.handleKey('down');
    }
    await controller.handleKey('enter');
    const readA = controller.handleKey('char:c');
    await controller.handleKey('escape');
    await controller.handleKey('escape');
    while (controller.getState().listIndex !== indexB) {
      await controller.handleKey('down');
    }
    await controller.handleKey('enter');
    const readB = controller.handleKey('char:c');

    resolvers.get('ctx_b')({ text: 'OUTPUT_B' });
    await readB;
    resolvers.get('ctx_a')({ text: 'STALE_OUTPUT_A' });
    await readA;

    const rendered = controller.render(120, 24).join('\n');
    assert.match(rendered, /OUTPUT_B/);
    assert.equal(rendered.includes('STALE_OUTPUT_A'), false);
  } finally {
    temp.cleanup();
  }
});

test('terminal control sequences including OSC, DCS, C0, and C1 are stripped from rendered output', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    seedWorkflow(store, {
      sessionId: 'sess_osc',
      status: 'running',
      plan,
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_osc', taskId: 't_osc', terminal: 'term_osc', window: 'open' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });

    const dirty = '\u001b]52;c;ZXZpbA==\u0007hello\u001bP1$q\u001b\\\u0007\u001b[31m world\u001b[0m\u009b31m!';
    const controller = createWorkflowScreenController({
      store,
      sessionId: 'sess_osc',
      getOrca: () => ({
        async workerRead() {
          return { text: dirty };
        },
      }),
    });
    await controller.handleKey('enter');
    await controller.handleKey('char:c');
    const rendered = controller.render(120, 24).join('\n');
    assert.match(rendered, /hello world!/);
    assert.equal(rendered.includes('\u001b'), false);
    assert.equal(rendered.includes('\u0007'), false);
    assert.equal(rendered.includes('\u009b'), false);
    assert.equal(rendered.includes('ZXZpbA=='), false);
  } finally {
    temp.cleanup();
  }
});

test('Pi confirms takeover for a running workflow and never enqueues after refusal', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const workflowId = seedWorkflow(store, {
      plan: makeSamplePlan(), steps: {}, events: [{ type: 'run_bound', runId: 'run_screen' }],
    });
    let calls = 0;
    const ctrl = createWorkflowScreenController({
      store,
      takeoverFn: async () => {
        if (++calls === 1) throw new Error('old terminal still active');
        return { status: 'running', previousPaused: false };
      },
    });
    await ctrl.handleKey('enter');
    await ctrl.handleKey('char:p');
    assert.equal(ctrl.getState().confirm?.kind, 'resume-takeover');
    assert.equal(calls, 0);
    await ctrl.handleKey('char:y');
    assert.match(ctrl.getState().notice, /old terminal still active/);
    await ctrl.handleKey('char:p');
    await ctrl.handleKey('char:y');
    assert.equal(calls, 2);
    assert.equal(ctrl.getState().pendingControl, null);
    assert.equal(store.readControlRequests(workflowId).requests.length, 0);
  } finally {
    temp.cleanup();
  }
});

test('Pi hides retry until the released snapshot is verified and drops output on attempt change', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const prep = { status: 'failed', attempt: 1, dispatchId: 'old', window: 'released' };
    const workflowId = seedWorkflow(store, { plan: makeSamplePlan(), steps: { prep } });
    let finish;
    const orca = {
      workerShow: async () => ({ dispatchId: 'old', runId: 'run_screen', liveness: 'alive' }),
      workerRead: () => new Promise((resolve) => { finish = resolve; }),
    };
    const ctrl = createWorkflowScreenController({ store, getOrca: () => orca });
    await ctrl.handleKey('enter');
    assert.doesNotMatch(ctrl.render(200).join('\n'), /r retry/);
    const output = ctrl.handleKey('char:c');
    store.writeSnapshot(workflowId, { status: 'running', steps: { prep: { status: 'running', attempt: 2, dispatchId: 'new' } } });
    ctrl.refresh();
    finish({ text: 'old worker output' });
    await output;
    assert.equal(ctrl.getState().snapshot.steps.prep.dispatchId, 'new');
    assert.doesNotMatch(ctrl.render(200).join('\n'), /old worker output/);
  } finally {
    temp.cleanup();
  }
});

test('Pi rechecks stale open dispatch without a new snapshot and ignores late probes', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const prep = { status: 'failed', attempt: 1, dispatchId: 'ctx_p', taskId: 't_p', window: 'open' };
    const workflowId = seedWorkflow(store, { plan: makeSamplePlan(), steps: { prep } });
    let nowMs = Date.parse('2026-12-22T00:00:00.000Z');
    let resolveShow;
    let showCalls = 0;
    const orca = {
      workerShow: () => new Promise((resolve) => {
        showCalls += 1;
        resolveShow = resolve;
      }),
    };
    const ctrl = createWorkflowScreenController({ store, getOrca: () => orca, now: () => nowMs });
    await ctrl.handleKey('enter');
    const show = { ...prep, window: undefined, runId: 'run_screen', terminalState: 'released', liveness: 'exited' };
    resolveShow({ ...show, liveness: 'alive' });
    await new Promise(setImmediate);
    assert.doesNotMatch(ctrl.render(200).join('\n'), /r retry/);
    nowMs += 5000;
    ctrl.refresh();
    resolveShow(show);
    await new Promise(setImmediate);
    assert.match(ctrl.render(200).join('\n'), /r retry/);
    assert.equal(store.readSnapshot(workflowId).steps.prep.window, 'open');
    const callsBeforeSettledRefresh = showCalls;
    ctrl.refresh();
    assert.equal(showCalls, callsBeforeSettledRefresh);
    store.appendEvent(workflowId, { type: 'dispatched', stepId: 'prep', attempt: 2 });
    store.writeSnapshot(workflowId, { status: 'running', steps: { prep: { ...prep, attempt: 2, dispatchId: 'ctx_p2' } } });
    ctrl.refresh();
    const oldProbe = resolveShow;
    store.appendEvent(workflowId, { type: 'dispatched', stepId: 'prep', attempt: 3 });
    store.writeSnapshot(workflowId, { status: 'running', steps: { prep: { ...prep, attempt: 3, dispatchId: 'ctx_new' } } });
    ctrl.refresh();
    oldProbe({ ...show, attempt: 2, dispatchId: 'ctx_p2' });
    await new Promise(setImmediate);
    assert.equal(ctrl.getState().snapshot.steps.prep.dispatchId, 'ctx_new');
    assert.doesNotMatch(ctrl.render(200).join('\n'), /r retry/);
    ctrl.dispose();
  } finally {
    temp.cleanup();
  }
});

test('open Pi details submit the attempt whose evidence is displayed after an external retry', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const step = { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'ctx-prep-1', evidence: ['first-proof'] };
  const workflowId = seedWorkflow(store, { plan: makeSamplePlan(), steps: { prep: step } });
  const ctrl = createWorkflowScreenController({ store });
  t.after(() => ctrl.dispose());
  await ctrl.handleKey('enter');
  await ctrl.handleKey('enter');
  const previous = store.readSnapshot(workflowId);
  store.writeSnapshot(workflowId, {
    ...previous,
    steps: { prep: { ...step, attempt: 2, dispatchId: 'ctx-prep-2', evidence: ['second-proof'] } },
  });
  ctrl.refresh();
  assert.match(ctrl.render(200).join('\n'), /second-proof/);
  assert.doesNotMatch(ctrl.render(200).join('\n'), /first-proof/);
  await ctrl.handleKey('char:a');
  assert.deepEqual(store.readControlRequests(workflowId).requests.map(({ expectedAttempt }) => expectedAttempt), [2]);
});

test('Pi rejects an open skip confirmation or reply input for an attempt superseded externally', async (t) => {
  for (const [label, key, modal, finish, nextAttempt] of [
    ['skip after retry', 'char:s', 'confirm', 'char:y', 2],
    ['reply after retry', 'char:q', 'input', 'enter', 2],
    ['skip after dispatch replacement', 'char:s', 'confirm', 'char:y', 1],
  ]) {
    await t.test(label, async (sub) => {
      const temp = makeTempHome();
      sub.after(temp.cleanup);
      const store = createStore(temp.home);
      const step = {
        status: 'waiting_human', attempt: 1, dispatchId: 'ctx-prep-1', question: { messageId: 'msg-old', text: 'Old question' },
      };
      const workflowId = seedWorkflow(store, { plan: makeSamplePlan(), steps: { prep: step } });
      const ctrl = createWorkflowScreenController({ store });
      sub.after(() => ctrl.dispose());
      await ctrl.handleKey('enter');
      await ctrl.handleKey('enter');
      await ctrl.handleKey(key);
      assert.equal(ctrl.getState().view, modal);
      if (modal === 'input') await ctrl.handleKey('char:old answer');
      const previous = store.readSnapshot(workflowId);
      store.writeSnapshot(workflowId, {
        ...previous,
        steps: { prep: { ...step, attempt: nextAttempt, dispatchId: 'ctx-prep-2', question: { messageId: 'msg-new', text: 'New question' } } },
      });
      if (modal === 'confirm') ctrl.refresh();
      assert.equal(ctrl.getState()[modal].expectedAttempt, 1);
      await ctrl.handleKey(finish);
      assert.match(ctrl.getState().notice, /Attempt changed/i);
      assert.deepEqual(store.readControlRequests(workflowId).requests, []);
      assert.match(ctrl.render(200).join('\n'), /New question/);
    });
  }
});

test('disposed and navigated screens ignore late control updates but still track delivery', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const workflowId = seedWorkflow(store, { plan: makeSamplePlan(), steps: { prep: { status: 'failed', attempt: 1 } } });
    for (const dispose of [false, true]) {
      let finish;
      let tracked;
      const ctrl = createWorkflowScreenController({
        store,
        submitControlFn: () => new Promise((resolve) => { finish = resolve; }),
        onControlSubmitted: (event) => { tracked = event.workflowId; },
      });
      await ctrl.handleKey('enter');
      await ctrl.handleKey('char:r');
      const pending = ctrl.handleKey('char:y');
      if (dispose) ctrl.dispose();
      else await ctrl.handleKey('escape');
      const before = ctrl.getState();
      finish({ requestId: 'req_late' });
      await pending;
      assert.equal(tracked, workflowId);
      assert.equal(ctrl.getState(), before);
    }
  } finally {
    temp.cleanup();
  }
});

test('Pi p offers takeover resume confirmation for stopped coordinator and refuses without orphan request', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_takeover_pi',
      status: 'paused',
      paused: true,
      plan,
      steps: {
        prep: { status: 'accepted', attempt: 1, dispatchId: 'ctx_p', taskId: 't_p' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
      events: [{ type: 'run_bound', runId: 'run_screen', payload: {} }],
    });

    let takeoverCalls = 0;
    const controller = createWorkflowScreenController({
      store,
      sessionId: 'sess_takeover_pi',
      takeoverFn: async () => {
        takeoverCalls += 1;
        return { previousPaused: true, status: 'paused', runId: 'run_screen' };
      },
    });
    await controller.handleKey('enter');
    await controller.handleKey('char:p');
    assert.equal(controller.getState().view, 'confirm');
    assert.equal(controller.getState().confirm.kind, 'resume-takeover');
    assert.equal(takeoverCalls, 0);
    await controller.handleKey('char:y');
    assert.equal(takeoverCalls, 1);
    assert.deepEqual(store.readControlRequests(workflowId).requests.map((r) => r.action), ['resume']);

    const wfNoBind = seedWorkflow(store, {
      sessionId: 'sess_takeover_pi',
      status: 'paused',
      paused: true,
      plan,
      steps: {
        prep: { status: 'pending', attempt: 0 },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });
    store.acquireOwnership(wfNoBind, { owner: 'coordinator:999999@term_dead', pid: 999999 });
    const refusedCtrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_takeover_pi',
    });
    const rows = refusedCtrl.getState().workflows;
    const idx = rows.findIndex((r) => r.workflowId === wfNoBind);
    while (refusedCtrl.getState().listIndex !== idx) {
      await refusedCtrl.handleKey('down');
    }
    await refusedCtrl.handleKey('enter');
    await refusedCtrl.handleKey('char:p');
    if (refusedCtrl.getState().view === 'confirm') {
      await refusedCtrl.handleKey('char:y');
    }
    assert.match(refusedCtrl.getState().notice, /no bound Run/);
    assert.equal(store.readControlRequests(wfNoBind).requests.length, 0);
  } finally {
    temp.cleanup();
  }
});

test('Pi p offers takeover confirmation and footer hint for unknown workflow with bound run', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const wfUnknown = seedWorkflow(store, {
      sessionId: 'sess_unknown_pi',
      status: 'unknown',
      paused: false,
      plan,
      steps: {
        prep: { status: 'unknown', attempt: 1, reason: 'missing receipt' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
      events: [{ type: 'run_bound', runId: 'run_screen', payload: {} }],
    });

    let takeoverCalls = 0;
    const ctrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_unknown_pi',
      takeoverFn: async () => {
        takeoverCalls += 1;
        return { previousPaused: false, status: 'unknown', runId: 'run_screen' };
      },
    });
    await ctrl.handleKey('enter');
    assert.match(ctrl.render(160).join('\n'), /p resume \(takeover\)/);
    await ctrl.handleKey('char:p');
    assert.equal(ctrl.getState().view, 'confirm');
    assert.equal(ctrl.getState().confirm.kind, 'resume-takeover');
    assert.equal(ctrl.getState().confirm.status, 'unknown');
    const confirmLines = ctrl.render(160).join('\n');
    assert.match(confirmLines, /Resume workflow via takeover/);
    assert.match(confirmLines, /Previous status: unknown/);
    assert.equal(takeoverCalls, 0);
    await ctrl.handleKey('char:y');
    assert.equal(takeoverCalls, 1);
    assert.equal(store.readControlRequests(wfUnknown).requests.length, 0);

    const wfUnbound = seedWorkflow(store, {
      sessionId: 'sess_unknown_pi',
      status: 'unknown',
      paused: false,
      plan,
      steps: {
        prep: { status: 'unknown', attempt: 1, reason: 'no run' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });
    const unboundCtrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_unknown_pi',
      takeoverFn: async () => {
        takeoverCalls += 1;
        return { previousPaused: false, status: 'unknown', runId: null };
      },
    });
    const rows = unboundCtrl.getState().workflows;
    const idx = rows.findIndex((r) => r.workflowId === wfUnbound);
    while (unboundCtrl.getState().listIndex !== idx) {
      await unboundCtrl.handleKey('down');
    }
    await unboundCtrl.handleKey('enter');
    assert.doesNotMatch(unboundCtrl.render(160).join('\n'), /p resume \(takeover\)/);
    await unboundCtrl.handleKey('char:p');
    assert.notEqual(unboundCtrl.getState().view, 'confirm');
    assert.match(unboundCtrl.getState().notice ?? '', /no bound Run/);
    assert.equal(takeoverCalls, 1);
    assert.equal(store.readControlRequests(wfUnbound).requests.length, 0);
  } finally {
    temp.cleanup();
  }
});

test('refresh redraws when snapshot updatedAt changes without a new event and skips unchanged snapshots', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const workflowId = seedWorkflow(store, {
      sessionId: 'sess_updated_at',
      status: 'running',
      plan: makeSamplePlan(),
      steps: {
        prep: { status: 'running', attempt: 1, dispatchId: 'ctx_u1', taskId: 't_u1' },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });
    const initial = store.readSnapshot(workflowId);
    let currentUpdatedAt = '2026-12-22T00:00:01.000Z';
    let readPlanCount = 0;
    const countingStore = {
      ...store,
      readSnapshot(id) {
        const snap = store.readSnapshot(id);
        return snap ? { ...snap, updatedAt: currentUpdatedAt } : snap;
      },
      readPlan(id) {
        readPlanCount += 1;
        return store.readPlan(id);
      },
    };
    let changeCount = 0;
    const ctrl = createWorkflowScreenController({
      store: countingStore,
      sessionId: 'sess_updated_at',
      onChange() {
        changeCount += 1;
      },
    });
    await ctrl.handleKey('enter');
    const readsAfterEnter = readPlanCount;
    const changesAfterEnter = changeCount;

    ctrl.refresh();
    assert.equal(readPlanCount, readsAfterEnter);
    assert.equal(changeCount, changesAfterEnter);

    store.writeSnapshot(workflowId, {
      status: 'waiting',
      runId: 'run_screen',
      coordinatorTerminal: 'term_coord',
      paused: false,
      lastSeq: initial.lastSeq,
      steps: {
        prep: {
          status: 'waiting_human',
          attempt: 1,
          dispatchId: 'ctx_u1',
          taskId: 't_u1',
          agentWait: { kind: 'permission', source: 'hook' },
        },
        impl: { status: 'pending', attempt: 0 },
        review_step: { status: 'pending', attempt: 0 },
      },
    });
    currentUpdatedAt = '2026-12-22T00:00:02.000Z';

    ctrl.refresh();
    assert.equal(readPlanCount, readsAfterEnter + 1);
    assert.equal(changeCount, changesAfterEnter + 1);
    assert.match(ctrl.render(180, 24).join('\n'), /WAITING \(permission\).*open the worker tab/i);

    const readsAfterUpdate = readPlanCount;
    const changesAfterUpdate = changeCount;
    ctrl.refresh();
    assert.equal(readPlanCount, readsAfterUpdate);
    assert.equal(changeCount, changesAfterUpdate);
  } finally {
    temp.cleanup();
  }
});

test('parseTerminalKey handles Kitty escape, Ctrl+C, and enter via keybindings while preserving raw keys and printable text', () => {
  const bindings = {
    'tui.select.cancel': new Set(['\x1b[27u', '\x1b[99;5u', '\x03']),
    'tui.select.confirm': new Set(['\x1b[13u']),
  };
  const keybindings = {
    matches(data, action) {
      return bindings[action]?.has(data) ?? false;
    },
  };

  assert.equal(parseTerminalKey('\x1b[27u', keybindings), 'escape');
  assert.equal(parseTerminalKey('\x1b[99;5u', keybindings), 'escape');
  assert.equal(parseTerminalKey('\x03', keybindings), 'escape');
  assert.equal(parseTerminalKey('\x1b[13u', keybindings), 'enter');

  assert.equal(parseTerminalKey('\x1b'), 'escape');
  assert.equal(parseTerminalKey('\r'), 'enter');
  assert.equal(parseTerminalKey('a', keybindings), 'char:a');

  const printableBound = {
    matches(data, action) {
      return (data === 'c' && action === 'tui.select.cancel') ||
        (data === 'k' && action === 'tui.select.confirm');
    },
  };
  assert.equal(parseTerminalKey('c', printableBound), 'char:c');
  assert.equal(parseTerminalKey('k', printableBound), 'char:k');
});

test('resume passes afterVersion only when current snapshot status is unknown', async () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const plan = makeSamplePlan();
    const recorded = [];
    for (const status of ['unknown', 'paused', 'running']) {
      const workflowId = seedWorkflow(store, {
        sessionId: 'sess_resume_av',
        status,
        paused: status === 'paused',
        plan,
        steps: {
          prep: { status: status === 'unknown' ? 'unknown' : 'running', attempt: 1 },
          impl: { status: 'pending', attempt: 0 },
          review_step: { status: 'pending', attempt: 0 },
        },
        events: [{ type: 'run_bound', runId: 'run_screen', payload: {} }],
        result: {
          status: status === 'unknown' ? 'unknown' : 'failed',
          steps: { prep: { status: 'unknown', verdict: 'unknown', summary: 'V1.', evidence: [] } },
          reasons: [],
          pendingCleanup: [],
          deliveries: [],
        },
      });
      const ctrl = createWorkflowScreenController({
        store,
        sessionId: 'sess_resume_av',
        takeoverFn: async () => ({ previousPaused: false, status, runId: 'run_screen' }),
        onControlSubmitted: (event) => recorded.push(event),
      });
      const idx = ctrl.getState().workflows.findIndex((r) => r.workflowId === workflowId);
      while (ctrl.getState().listIndex !== idx) {
        await ctrl.handleKey('down');
      }
      await ctrl.handleKey('enter');
      await ctrl.handleKey('char:p');
      await ctrl.handleKey('char:y');
      ctrl.dispose();
    }
    assert.deepEqual(
      recorded.map((e) => e.afterVersion),
      [1, null, null],
    );
  } finally {
    temp.cleanup();
  }
});

test('bug #65: control outcome is kept across navigation inside the same workflow and dropped after leaving and re-entering', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const plan = makeSamplePlan();
  const workflowId = seedWorkflow(store, {
    sessionId: 'sess_ctrl_nav',
    status: 'failed',
    plan,
    steps: {
      prep: {
        status: 'failed',
        attempt: 1,
        dispatchId: 'ctx_nav_1',
        taskId: 't_nav_1',
        endedAt: '2026-12-22T00:00:00.000Z',
        window: 'released',
      },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  });
  const getOrca = () => ({
    workerShow: async () => ({
      dispatchId: 'ctx_nav_1',
      taskId: 't_nav_1',
      runId: 'run_screen',
      terminalState: 'released',
      liveness: 'exited',
    }),
  });

  await t.test('error outcome shown after pressing Down', async () => {
    let rejectSubmit;
    const ctrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_ctrl_nav',
      getOrca,
      submitControlFn: () => new Promise((_, reject) => {
        rejectSubmit = reject;
      }),
    });
    t.after(() => ctrl.dispose());
    await ctrl.handleKey('enter');
    await new Promise(setImmediate);
    await ctrl.handleKey('char:r');
    const pending = ctrl.handleKey('char:y');
    assert.equal(ctrl.getState().notice, 'retry: starting coordinator...');
    await ctrl.handleKey('down');
    rejectSubmit(new Error('takeover failed'));
    await pending;
    assert.match(ctrl.getState().notice ?? '', /takeover failed/);
  });

  await t.test('success sets pendingControl and surfaces later rejected receipt after navigating inside workflow', async () => {
    let resolveSubmit;
    const reqId = 'req_nav_ok';
    const ctrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_ctrl_nav',
      getOrca,
      submitControlFn: async (args) => {
        await new Promise((resolve) => {
          resolveSubmit = resolve;
        });
        store.appendControlRequest(args.workflowId, {
          requestId: reqId,
          action: args.action,
          stepId: args.stepId,
          expectedAttempt: args.expectedAttempt,
          snapshotSeq: 1,
          params: args.params,
        });
        return { requestId: reqId, snapshotSeq: 1, expectedAttempt: args.expectedAttempt };
      },
    });
    t.after(() => ctrl.dispose());
    await ctrl.handleKey('enter');
    await new Promise(setImmediate);
    await ctrl.handleKey('char:r');
    const pending = ctrl.handleKey('char:y');
    await ctrl.handleKey('down');
    await ctrl.handleKey('enter');
    resolveSubmit();
    await pending;
    assert.equal(ctrl.getState().pendingControl?.requestId, reqId);
    store.appendControlReceipt(workflowId, {
      requestId: reqId,
      action: 'retry',
      outcome: 'rejected',
      reason: 'stale worker',
    });
    ctrl.refresh();
    assert.match(ctrl.render(160, 24).join('\n'), /rejected: stale worker/);
  });

  await t.test('leaving to list and re-entering the same workflow still drops the old late result', async () => {
    let resolveSubmit;
    const ctrl = createWorkflowScreenController({
      store,
      sessionId: 'sess_ctrl_nav',
      getOrca,
      submitControlFn: () => new Promise((resolve) => {
        resolveSubmit = resolve;
      }),
    });
    t.after(() => ctrl.dispose());
    await ctrl.handleKey('enter');
    await new Promise(setImmediate);
    await ctrl.handleKey('char:r');
    const pending = ctrl.handleKey('char:y');
    await ctrl.handleKey('escape');
    await ctrl.handleKey('enter');
    resolveSubmit({ requestId: 'req_stale_reenter', expectedAttempt: 1 });
    await pending;
    assert.equal(ctrl.getState().pendingControl, null);
  });
});

test('bug #66: list selection follows selected workflowId across refresh and refreshList reloads', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const plan = makeSamplePlan();
  const wfOld = seedWorkflow(store, {
    sessionId: 'sess_sel',
    status: 'running',
    plan,
    steps: { prep: { status: 'running', attempt: 1 } },
  });

  const ctrl = createWorkflowScreenController({ store, sessionId: 'sess_sel' });
  t.after(() => ctrl.dispose());
  assert.equal(ctrl.getState().workflows[ctrl.getState().listIndex].workflowId, wfOld);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const wfNew = seedWorkflow(store, {
    sessionId: 'sess_sel',
    status: 'running',
    plan,
    steps: { prep: { status: 'running', attempt: 1 } },
  });
  ctrl.refresh();
  assert.equal(ctrl.getState().workflows[0].workflowId, wfNew);
  assert.equal(ctrl.getState().workflows[ctrl.getState().listIndex].workflowId, wfOld);
  await ctrl.handleKey('enter');
  assert.equal(ctrl.getState().workflowId, wfOld);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const wfNewest = seedWorkflow(store, {
    sessionId: 'sess_sel',
    status: 'running',
    plan,
    steps: { prep: { status: 'running', attempt: 1 } },
  });
  await ctrl.handleKey('escape');
  assert.equal(ctrl.getState().view, 'list');
  assert.equal(ctrl.getState().workflows[0].workflowId, wfNewest);
  assert.equal(ctrl.getState().workflows[ctrl.getState().listIndex].workflowId, wfOld);

  fs.rmSync(path.join(store.root, 'workflows', wfOld), { recursive: true, force: true });
  ctrl.refresh();
  assert.equal(ctrl.getState().workflows.some((row) => row.workflowId === wfOld), false);
  assert.equal(ctrl.getState().listIndex, ctrl.getState().workflows.length - 1);
});

test('bug #68: list refresh caches plan/source and unchanged snapshots, detects retried workflow, and skips unchanged renders', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const plan = makeSamplePlan();
  const settledId = seedWorkflow(store, {
    sessionId: 'sess_cache',
    status: 'succeeded',
    plan,
    steps: { prep: { status: 'accepted', attempt: 1 } },
  });
  const runningId = seedWorkflow(store, {
    sessionId: 'sess_cache',
    status: 'running',
    plan,
    steps: { prep: { status: 'running', attempt: 1 } },
  });

  let readPlanCount = 0;
  let readSourceCount = 0;
  const readSnapshotIds = [];
  const countingStore = {
    ...store,
    readPlan(id) {
      readPlanCount += 1;
      return store.readPlan(id);
    },
    readSource(id) {
      readSourceCount += 1;
      return store.readSource(id);
    },
    readSnapshot(id) {
      readSnapshotIds.push(id);
      return store.readSnapshot(id);
    },
  };
  let changeCount = 0;
  const ctrl = createWorkflowScreenController({
    store: countingStore,
    sessionId: 'sess_cache',
    onChange() {
      changeCount += 1;
    },
  });
  t.after(() => ctrl.dispose());

  readPlanCount = 0;
  readSourceCount = 0;
  readSnapshotIds.length = 0;
  changeCount = 0;

  ctrl.refresh();
  ctrl.refresh();
  assert.equal(readPlanCount, 0);
  assert.equal(readSourceCount, 0);
  assert.deepEqual(readSnapshotIds, []);
  assert.equal(changeCount, 0);

  store.writeSnapshot(settledId, {
    status: 'running',
    runId: 'run_screen',
    coordinatorTerminal: 'term_coord',
    paused: false,
    steps: { prep: { status: 'running', attempt: 2 } },
  });
  ctrl.refresh();
  assert.equal(readPlanCount, 0);
  assert.equal(readSourceCount, 0);
  assert.deepEqual(readSnapshotIds, [settledId]);
  assert.equal(changeCount, 1);
  assert.equal(ctrl.getState().workflows.find((row) => row.workflowId === settledId).status, 'running');

  readSnapshotIds.length = 0;
  changeCount = 0;
  ctrl.refresh();
  assert.deepEqual(readSnapshotIds, []);
  assert.equal(changeCount, 0);

  const runningSnap = store.readSnapshot(runningId);
  store.writeSnapshot(runningId, {
    ...runningSnap,
    steps: { prep: { status: 'running', attempt: 1, lastActivityAt: '2026-12-22T01:00:00.000Z' } },
  });
  readSnapshotIds.length = 0;
  changeCount = 0;
  ctrl.refresh();
  assert.equal(readPlanCount, 0);
  assert.equal(readSourceCount, 0);
  assert.deepEqual(readSnapshotIds, [runningId]);
  assert.equal(changeCount, 0);
});

test('bug #69: refreshRetry stops probing ended dispatches, backs off unproven probes for 5 s, and probes new dispatches or steps at once', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const workflowId = seedWorkflow(store, {
    sessionId: 'sess_probe',
    status: 'failed',
    plan: makeSamplePlan(),
    steps: {
      prep: { status: 'failed', attempt: 1, dispatchId: 'ctx_p1', taskId: 't_p1', window: 'open' },
      impl: { status: 'failed', attempt: 1, dispatchId: 'ctx_i1', taskId: 't_i1', window: 'open' },
      review_step: { status: 'pending', attempt: 0 },
    },
  });

  let nowMs = Date.parse('2026-12-22T00:00:00.000Z');
  const callsByDispatch = new Map();
  const responses = new Map([
    ['ctx_p1', { dispatchId: 'ctx_p1', taskId: 't_p1', runId: 'run_screen', liveness: 'alive', terminalState: 'open' }],
    ['ctx_i1', { dispatchId: 'ctx_i1', taskId: 't_i1', runId: 'run_screen', liveness: 'exited', terminalState: 'released' }],
    ['ctx_p2', { dispatchId: 'ctx_p2', taskId: 't_p2', runId: 'run_screen', liveness: 'alive', terminalState: 'open' }],
  ]);
  const orca = {
    async workerShow({ dispatch }) {
      callsByDispatch.set(dispatch, (callsByDispatch.get(dispatch) ?? 0) + 1);
      return responses.get(dispatch);
    },
  };

  const ctrl = createWorkflowScreenController({
    store,
    sessionId: 'sess_probe',
    getOrca: () => orca,
    now: () => nowMs,
  });
  t.after(() => ctrl.dispose());

  await ctrl.handleKey('enter');
  await new Promise(setImmediate);
  assert.equal(callsByDispatch.get('ctx_p1'), 1);

  for (let i = 0; i < 5; i += 1) {
    nowMs += 500;
    ctrl.refresh();
    await new Promise(setImmediate);
  }
  assert.equal(callsByDispatch.get('ctx_p1'), 1);

  await ctrl.handleKey('down');
  await new Promise(setImmediate);
  assert.equal(callsByDispatch.get('ctx_i1'), 1);
  assert.match(ctrl.render(160, 24).join('\n'), /r retry/);

  for (let i = 0; i < 10; i += 1) {
    nowMs += 1000;
    ctrl.refresh();
    await new Promise(setImmediate);
  }
  assert.equal(callsByDispatch.get('ctx_i1'), 1);

  await ctrl.handleKey('enter');
  await new Promise(setImmediate);
  assert.equal(callsByDispatch.get('ctx_i1'), 1);
  assert.match(ctrl.render(160, 24).join('\n'), /r retry/);

  await ctrl.handleKey('escape');
  await ctrl.handleKey('up');
  await new Promise(setImmediate);
  assert.equal(callsByDispatch.get('ctx_p1'), 2);

  store.writeSnapshot(workflowId, {
    status: 'failed',
    runId: 'run_screen',
    coordinatorTerminal: 'term_coord',
    paused: false,
    steps: {
      prep: { status: 'failed', attempt: 2, dispatchId: 'ctx_p2', taskId: 't_p2', window: 'open' },
      impl: { status: 'failed', attempt: 1, dispatchId: 'ctx_i1', taskId: 't_i1', window: 'open' },
      review_step: { status: 'pending', attempt: 0 },
    },
  });
  ctrl.refresh();
  await new Promise(setImmediate);
  assert.equal(callsByDispatch.get('ctx_p2'), 1);
});

test('bug #72: refresh updates running step elapsed time without journal events at most once per second', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const startIso = '2026-12-22T00:00:00.000Z';
  const workflowId = seedWorkflow(store, {
    sessionId: 'sess_elapsed',
    status: 'running',
    plan: makeSamplePlan(),
    steps: {
      prep: { status: 'running', attempt: 1, dispatchId: 'ctx_el', taskId: 't_el', startedAt: startIso },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  });

  let nowMs = Date.parse(startIso);
  let readPlanCount = 0;
  let readResultCount = 0;
  const countingStore = {
    ...store,
    readPlan(id) {
      readPlanCount += 1;
      return store.readPlan(id);
    },
    readLatestResult(id) {
      readResultCount += 1;
      return store.readLatestResult(id);
    },
  };
  let changeCount = 0;
  const ctrl = createWorkflowScreenController({
    store: countingStore,
    sessionId: 'sess_elapsed',
    now: () => nowMs,
    onChange() {
      changeCount += 1;
    },
  });
  t.after(() => ctrl.dispose());

  await ctrl.handleKey('enter');
  assert.match(ctrl.render(160, 24).join('\n'), /elapsed:0s\+/);

  readPlanCount = 0;
  readResultCount = 0;
  changeCount = 0;

  nowMs += 500;
  ctrl.refresh();
  assert.equal(changeCount, 0);
  assert.match(ctrl.render(160, 24).join('\n'), /elapsed:0s\+/);

  nowMs += 500;
  ctrl.refresh();
  assert.equal(changeCount, 1);
  assert.match(ctrl.render(160, 24).join('\n'), /elapsed:1s\+/);
  assert.equal(readPlanCount, 0);
  assert.equal(readResultCount, 0);

  nowMs += 500;
  ctrl.refresh();
  assert.equal(changeCount, 1);

  nowMs = Date.parse(startIso) + 600_000;
  ctrl.refresh();
  assert.equal(changeCount, 2);
  assert.match(ctrl.render(160, 24).join('\n'), /elapsed:10m00s\+/);
  assert.equal(readPlanCount, 0);
  assert.equal(readResultCount, 0);

  store.writeSnapshot(workflowId, {
    status: 'succeeded',
    runId: 'run_screen',
    coordinatorTerminal: 'term_coord',
    paused: false,
    steps: {
      prep: {
        status: 'accepted',
        attempt: 1,
        dispatchId: 'ctx_el',
        taskId: 't_el',
        startedAt: startIso,
        endedAt: '2026-12-22T00:10:00.000Z',
      },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  });
  ctrl.refresh();
  changeCount = 0;
  nowMs += 5000;
  ctrl.refresh();
  assert.equal(changeCount, 0);
});

test('bug #67: visibleWidth, wrapLine, truncateLine, and output rendering count common wide emoji as 2 columns', () => {
  const emoji = ['\u2705', '\u274C', '\u2B50', '\u26A1', '\u23F3', '\u2728', '\u2757', '\u1F197'];
  for (const ch of emoji) {
    assert.equal(visibleWidth(ch), 2, `expected U+${ch.codePointAt(0).toString(16).toUpperCase()} to be width 2`);
  }
  assert.ok(visibleWidth('\u26A0\uFE0F') >= 2);
  assert.ok(visibleWidth('\u2714\uFE0F') >= 2);

  const emojiWidth = (text) => {
    let total = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      total += /\p{Emoji_Presentation}/u.test(ch) || (cp >= 0x4e00 && cp <= 0x9fff) ? 2 : 1;
    }
    return total;
  };

  const line = `${'\u2705'.repeat(3)}${'\u274C'.repeat(3)}${'x'.repeat(68)}TAIL`;
  assert.equal(emojiWidth(line), 84);

  const wrapped = wrapLine(line, 80);
  assert.ok(wrapped.length >= 2);
  for (const part of wrapped) {
    assert.ok(emojiWidth(part) <= 80, `wrapped line exceeded 80 columns: ${emojiWidth(part)}`);
  }
  assert.ok(wrapped.join('').includes('TAIL'));

  const truncated = truncateLine(line, 80);
  assert.ok(emojiWidth(truncated) <= 80, `truncated line exceeded 80 columns: ${emojiWidth(truncated)}`);

  const plan = makeSamplePlan();
  const snapshot = {
    status: 'running',
    steps: {
      prep: { status: 'running', attempt: 1, dispatchId: 'ctx_emoji' },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  };
  const state = {
    ...createScreenState(),
    view: 'output',
    previousView: 'workflow',
    workflowId: 'wf-emoji',
    plan,
    snapshot,
    steps: orderSteps(plan, snapshot),
    outputText: line,
    outputTabName: 'tab-emoji',
  };
  const rendered = renderScreenLines(state, { width: 80, height: 24 });
  for (const renderedLine of rendered) {
    assert.ok(emojiWidth(renderedLine) <= 80, `rendered line exceeded 80 columns: ${emojiWidth(renderedLine)}`);
  }
  assert.ok(rendered.some((renderedLine) => renderedLine.includes('TAIL')));
});

test('bug #70: bracketed paste works only in input view and never confirms dialogs or submits', async (t) => {
  assert.equal(parseTerminalKey('\x1b[200~hello\x1b[201~'), 'paste:hello');
  assert.equal(
    parseTerminalKey('\x1b[200~line1\r\nline2\nline3\x00!\t?\x1b[31mred\x1b[0m\x1b[201~'),
    'paste:line1 line2 line3 ! ?red',
  );
  assert.equal(parseTerminalKey('\x1b[200~\x1b[201~'), null);
  assert.equal(parseTerminalKey('\x1b[200~y\x1b[201~'), 'paste:y');
  const alwaysMatch = { matches: () => true };
  assert.equal(parseTerminalKey('\x1b[200~y\x1b[201~', alwaysMatch), 'paste:y');

  const plan = makeSamplePlan();
  const snapshot = {
    status: 'waiting',
    steps: {
      prep: { status: 'waiting_human', attempt: 1, dispatchId: 'ctx_p', question: { messageId: 'm1', text: 'Q?' } },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  };
  const baseState = {
    ...createScreenState(),
    workflowId: 'wf-paste',
    plan,
    snapshot,
    steps: orderSteps(plan, snapshot),
  };

  const inputState = {
    ...baseState,
    view: 'input',
    previousView: 'details',
    input: {
      action: 'reply',
      stepId: 'prep',
      expectedAttempt: 1,
      expectedDispatchId: 'ctx_p',
      messageId: 'm1',
      prompt: 'Reply to prep: ',
      value: 'start ',
      error: 'Value must not be empty.',
    },
  };
  const pasted = handleScreenKey(inputState, parseTerminalKey('\x1b[200~hello\ny\x1b[201~'));
  assert.equal(pasted.state.view, 'input');
  assert.equal(pasted.state.input.value, 'start hello y');
  assert.equal(pasted.state.input.error, null);
  assert.deepEqual(pasted.effects, []);

  for (const kind of ['stop-1', 'stop-2', 'retry', 'skip', 'resume-takeover']) {
    const confirmState = {
      ...baseState,
      view: 'confirm',
      previousView: 'workflow',
      confirm: { kind, stepId: 'prep', expectedAttempt: 1, workflowId: 'wf-paste' },
    };
    const res = handleScreenKey(confirmState, parseTerminalKey('\x1b[200~y\x1b[201~'));
    assert.equal(res.state.view, 'confirm', `${kind} must ignore pasted y`);
    assert.deepEqual(res.effects, []);
  }

  for (const view of ['list', 'workflow', 'details', 'output', 'focus']) {
    const viewState = { ...baseState, view };
    const res = handleScreenKey(viewState, parseTerminalKey('\x1b[200~y\nr\na\nx\x1b[201~'));
    assert.equal(res.state, viewState, `${view} must ignore bracketed paste`);
    assert.deepEqual(res.effects, []);
  }

  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  seedWorkflow(store, {
    sessionId: 'sess_paste',
    status: 'waiting',
    plan,
    steps: snapshot.steps,
  });
  let submitted = 0;
  let capturedComponent = null;
  let closeResolve;
  const closed = new Promise((resolve) => {
    closeResolve = resolve;
  });
  const screenPromise = openWorkflowScreen({
    ctx: {
      mode: 'tui',
      ui: {
        custom(factory) {
          return new Promise((resolve) => {
            capturedComponent = factory({ terminal: { rows: 24 }, requestRender() {} }, {}, null, () => {
              closeResolve();
              resolve();
            });
          });
        },
      },
    },
    store,
    sessionId: 'sess_paste',
    submitControlFn: async () => {
      submitted += 1;
      return { requestId: 'req_1', expectedAttempt: 1 };
    },
    refreshMs: 60_000,
  });
  t.after(async () => {
    capturedComponent?.dispose?.();
    await Promise.race([screenPromise, closed, new Promise((r) => setTimeout(r, 100))]);
  });

  capturedComponent.handleInput('\r');
  await new Promise(setImmediate);
  capturedComponent.handleInput('\r');
  await new Promise(setImmediate);
  capturedComponent.handleInput('q');
  await new Promise(setImmediate);
  capturedComponent.handleInput('\x1b[200~answer\ny\x1b[201~');
  await new Promise(setImmediate);
  const rendered = capturedComponent.render(80).join('\n');
  assert.match(rendered, /answer y_/);
  assert.equal(submitted, 0);
  capturedComponent.handleInput('\x1b');
  capturedComponent.handleInput('\x1b');
  capturedComponent.handleInput('\x1b');
  capturedComponent.handleInput('\x1b');
  await closed;
});

test('bug #71: input line keeps the tail of the text and cursor visible including full-width CJK', () => {
  const plan = makeSamplePlan();
  const snapshot = {
    status: 'waiting',
    steps: {
      prep: { status: 'waiting_human', attempt: 1, question: { messageId: 'm1', text: 'Q?' } },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  };
  const makeInputState = (prompt, value) => ({
    ...createScreenState(),
    view: 'input',
    previousView: 'details',
    workflowId: 'wf-input',
    plan,
    snapshot,
    steps: orderSteps(plan, snapshot),
    input: {
      action: 'reply',
      stepId: 'prep',
      expectedAttempt: 1,
      prompt,
      value,
      error: null,
    },
  });

  const asciiValue = `${'a'.repeat(94)}END_MARKER`;
  const asciiLines = renderScreenLines(makeInputState('Reply to prep: ', asciiValue), { width: 80, height: 24 });
  const asciiInputLine = asciiLines[asciiLines.length - 2];
  assert.ok(visibleWidth(asciiInputLine) <= 80);
  assert.ok(asciiInputLine.endsWith('END_MARKER_'), `expected tail + cursor in "${asciiInputLine}"`);

  const cjkValue = '一二三四五六七八九十甲乙丙丁';
  const cjkLines = renderScreenLines(makeInputState('Reply: ', cjkValue), { width: 24, height: 24 });
  const cjkInputLine = cjkLines[cjkLines.length - 2];
  assert.ok(visibleWidth(cjkInputLine) <= 24, `CJK input line exceeded width 24: ${visibleWidth(cjkInputLine)}`);
  assert.ok(cjkInputLine.endsWith('乙丙丁_'), `expected CJK tail + cursor in "${cjkInputLine}"`);

  const emojiValue = `${'\u2705'.repeat(12)}終`;
  const emojiLines = renderScreenLines(makeInputState('Reply: ', emojiValue), { width: 20, height: 24 });
  const emojiInputLine = emojiLines[emojiLines.length - 2];
  assert.ok(visibleWidth(emojiInputLine) <= 20, `emoji input line exceeded width 20: ${visibleWidth(emojiInputLine)}`);
  assert.ok(emojiInputLine.endsWith('終_'), `expected emoji tail + cursor in "${emojiInputLine}"`);

  const longPromptLines = renderScreenLines(
    makeInputState('Reject reason for very-long-step-name: ', '你好世界'),
    { width: 20, height: 24 },
  );
  const longPromptLine = longPromptLines[longPromptLines.length - 2];
  assert.ok(visibleWidth(longPromptLine) <= 20);
  assert.ok(longPromptLine.endsWith('界_'), `expected cursor visible with long prompt in "${longPromptLine}"`);

  const shortLines = renderScreenLines(makeInputState('Reply: ', 'ok'), { width: 40, height: 24 });
  assert.equal(shortLines[shortLines.length - 2], 'Reply: ok_');
});

test('bug #73: scrollOffset is clamped in details, output, and focus views so Up responds immediately', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const longLines = Array.from({ length: 60 }, (_, i) => `row-${String(i + 1).padStart(2, '0')}`).join('\n');
  seedWorkflow(store, {
    sessionId: 'sess_scroll',
    status: 'running',
    plan: makeSamplePlan(),
    steps: {
      prep: {
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_scroll',
        taskId: 't_scroll',
        terminal: 'term_scroll',
        summary: longLines,
      },
      impl: { status: 'pending', attempt: 0 },
      review_step: { status: 'pending', attempt: 0 },
    },
  });

  const ctrl = createWorkflowScreenController({
    store,
    sessionId: 'sess_scroll',
    getOrca: () => ({
      workerRead: async () => ({ text: longLines }),
      terminalSwitch: async () => {
        throw new Error(longLines);
      },
    }),
  });
  t.after(() => ctrl.dispose());

  const assertScrollClamped = async (label) => {
    ctrl.render(80, 12);
    for (let i = 0; i < 200; i += 1) {
      await ctrl.handleKey('down');
    }
    const bottomOffset = ctrl.getState().scrollOffset;
    const bottomFrame = ctrl.render(80, 12).join('\n');
    assert.ok(bottomOffset > 5 && bottomOffset < 100, `${label}: expected clamped offset in (5, 100), got ${bottomOffset}`);

    await ctrl.handleKey('up');
    assert.equal(ctrl.getState().scrollOffset, bottomOffset - 1, `${label}: up must decrement immediately`);
    assert.notEqual(ctrl.render(80, 12).join('\n'), bottomFrame, `${label}: rendered frame must change on first up`);

    await ctrl.handleKey('char:j');
    assert.equal(ctrl.getState().scrollOffset, bottomOffset, `${label}: j must clamp at bottom`);
    await ctrl.handleKey('char:j');
    assert.equal(ctrl.getState().scrollOffset, bottomOffset, `${label}: repeated j must stay clamped`);

    ctrl.render(80, 20);
    await ctrl.handleKey('up');
    const resizedOffset = ctrl.getState().scrollOffset;
    assert.ok(resizedOffset < bottomOffset - 1, `${label}: up after taller render must clamp first (${resizedOffset} vs ${bottomOffset})`);
  };

  await ctrl.handleKey('enter');
  await ctrl.handleKey('enter');
  assert.equal(ctrl.getState().view, 'details');
  await assertScrollClamped('details');

  await ctrl.handleKey('char:c');
  assert.equal(ctrl.getState().view, 'output');
  await assertScrollClamped('output');

  await ctrl.handleKey('char:o');
  assert.equal(ctrl.getState().view, 'focus');
  await assertScrollClamped('focus');
});

test('no workflow, dispatch, task, message, terminal, or request ids leak to human-facing views, renderers, status line, or notices', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);

  const dispatchId = 'ctx_7f3a91c2b8e4';
  const taskId = 'task_9d4e21a6c0f8';
  const messageId = 'msg_3b8c52e7d1a9';
  const terminal = 'term_6a1f84d3e2b7';
  const coordinatorTerminal = 'term_coord_5e2b91c4a8d0';
  const requestId = 'req_4c7d82f1b5a3';
  const dirtySummary = '\x1b[31mWorker summary\x1b[0m\x07 clean\x9b31m!';
  const dirtyReason = '\x1b]52;c;ZXZpbA==\x07Check failed';

  const plan = {
    version: 1,
    title: 'Ship login fix',
    maxParallel: 1,
    order: ['audit', 'patch'],
    steps: [
      { id: 'audit', title: 'Audit auth flow', agent: 'antigravity', task: 'Audit auth.', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
      { id: 'patch', title: 'Patch auth guard', agent: 'antigravity', task: 'Patch auth.', access: 'write', accept: 'review', dependsOn: ['audit'], paths: ['src/auth.js'], requiredChecks: ['unit'] },
    ],
  };

  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: process.cwd(),
      submitterTerminal: null,
      host: 'pi',
      origin: { sessionId: 'sess_noleak', sessionFile: null },
    },
  });
  store.appendEvent(workflowId, { type: 'dispatched', stepId: 'patch', attempt: 2, dispatchId, payload: {} });
  store.writeResult(workflowId, {
    status: 'failed',
    steps: {
      audit: { status: 'accepted', verdict: 'passed', summary: 'All clear.', evidence: ['src/auth.js:1'], reasons: [] },
      patch: { status: 'failed', verdict: 'failed', summary: dirtySummary, evidence: ['src/auth.js:9'], reasons: [dirtyReason] },
    },
    reasons: [dirtyReason],
    pendingCleanup: [],
    deliveries: [],
  });
  const snapshot = {
    status: 'waiting',
    runId: 'run_noleak',
    coordinatorTerminal,
    paused: false,
    lastSeq: 3,
    steps: {
      audit: { status: 'accepted', attempt: 1, dispatchId: 'ctx_audit_1111', taskId: 'task_audit_1111', terminal: 'term_audit_1111', window: 'recycled' },
      patch: {
        status: 'waiting_human',
        attempt: 2,
        dispatchId,
        taskId,
        terminal,
        window: 'open',
        stalled: true,
        startedAt: '2026-12-22T00:00:00.000Z',
        lastActivityAt: '2026-12-22T00:01:00.000Z',
        specFile: 'C:\\secret\\spec.json',
        reason: 'waiting on input',
        question: { messageId, text: 'Apply patch?' },
        attempts: [{ attempt: 1, status: 'failed', dispatchId, reason: 'timeout' }],
        summary: dirtySummary,
        evidence: ['src/auth.js:9'],
        checks: [{ name: 'unit', status: 'failed', evidence: '1 failed' }],
        attachments: ['report.txt'],
        agentWait: { kind: 'permission', source: 'hook' },
      },
    },
  };
  store.writeSnapshot(workflowId, snapshot);

  const forbidden = [
    workflowId,
    dispatchId,
    taskId,
    messageId,
    terminal,
    coordinatorTerminal,
    requestId,
    'ctx_audit_1111',
    'task_audit_1111',
    'term_audit_1111',
    'Dispatch:',
    'TaskId:',
    'Spec file:',
    'spec.json',
    'orca terminal switch',
    'orca orchestration worker-read',
    'Full result:',
  ];

  const assertClean = (label, text) => {
    const plain = stripAnsi(text);
    for (const token of forbidden) {
      assert.equal(plain.includes(token), false, `${label} leaked "${token}" in:\n${plain}`);
    }
    assert.equal(text.includes('\x1b]52'), false, `${label} leaked OSC sequence`);
    assert.equal(text.includes('\x07'), false, `${label} leaked BEL`);
    assert.equal(text.includes('\x9b'), false, `${label} leaked C1 CSI`);
  };

  assert.equal(formatTabName({ title: 'Patch auth guard', stepId: 'patch', step: snapshot.steps.patch, plan }), 'Patch auth guard');

  const ctrl = createWorkflowScreenController({
    store,
    sessionId: 'sess_noleak',
    getOrca: () => ({}),
    now: () => Date.parse('2026-12-22T00:02:00.000Z'),
  });
  t.after(() => ctrl.dispose());
  assertClean('list view', ctrl.render(160, 30).join('\n'));

  await ctrl.handleKey('enter');
  assertClean('workflow view', ctrl.render(160, 30).join('\n'));
  const workflowText = ctrl.render(160, 30).join('\n');
  assert.match(workflowText, /Patch auth guard/);
  assert.match(workflowText, /STALLED/);
  assert.match(workflowText, /\[QUESTION\]/);
  assert.match(workflowText, /WAITING/);

  await ctrl.handleKey('down');
  await ctrl.handleKey('enter');
  const detailsText = ctrl.render(160, 60).join('\n');
  assertClean('details view', detailsText);
  assert.match(detailsText, /Worker summary clean!/);
  assert.equal(detailsText.includes('ZXZpbA=='), false);

  await ctrl.handleKey('char:q');
  assertClean('input reply view', ctrl.render(160, 30).join('\n'));
  await ctrl.handleKey('escape');

  await ctrl.handleKey('char:c');
  assertClean('output view', ctrl.render(160, 30).join('\n'));
  await ctrl.handleKey('escape');

  await ctrl.handleKey('char:o');
  assertClean('focus view (unavailable)', ctrl.render(160, 30).join('\n'));
  await ctrl.handleKey('escape');

  await ctrl.handleKey('escape');
  await ctrl.handleKey('up');
  await ctrl.handleKey('char:o');
  assertClean('focus view (recycled)', ctrl.render(160, 30).join('\n'));
  await ctrl.handleKey('escape');

  const baseState = {
    ...ctrl.getState(),
    pendingControl: { requestId, action: 'retry', stepId: 'patch', state: 'sent', reason: null },
  };
  assertClean('control status sent', formatControlStatus(baseState.pendingControl, plan));
  assertClean(
    'control status rejected',
    formatControlStatus({ ...baseState.pendingControl, state: 'rejected', reason: 'stale' }, plan),
  );

  for (const confirm of [
    { kind: 'retry', stepId: 'patch', expectedAttempt: 2, oldFailure: 'boom', downstream: ['audit'], writePaths: ['src/auth.js'] },
    { kind: 'skip', stepId: 'patch', stepStatus: 'failed', expectedAttempt: 2, downstream: ['audit'] },
    { kind: 'stop-1', workflowId, activeIds: ['patch'], allCount: 2 },
    { kind: 'stop-2', workflowId, activeIds: ['patch'], allCount: 2 },
    { kind: 'resume-takeover', workflowId, status: 'paused', wasPaused: true },
  ]) {
    const rendered = renderScreenLines({ ...baseState, view: 'confirm', confirm }, { width: 160, height: 30 }).join('\n');
    assertClean(`confirm ${confirm.kind}`, rendered);
  }

  assertClean(
    'status line',
    formatWorkflowStatusLine(plan.title, snapshot, { audit: 'Audit auth flow', patch: 'Patch auth guard' }),
  );

  const notifications = [];
  await openWorkflowScreen({
    ctx: { mode: 'print', ui: { notify: (msg) => notifications.push(msg) } },
    store,
    sessionId: 'sess_noleak',
  });
  assert.equal(notifications.length, 1);
  assertClean('non-TUI notice', notifications[0]);

  const renderer = createResultMessageRenderer();
  const resultMsg = {
    role: 'custom',
    customType: 'orca-workflow-result',
    content: `raw ${workflowId} ${dispatchId}`,
    details: {
      workflowId,
      version: 1,
      title: plan.title,
      status: 'failed',
      steps: [
        { title: 'Patch auth guard', verdict: 'failed', summary: dirtySummary, reasons: [dirtyReason] },
      ],
    },
  };
  const theme = { fg: (_c, s) => s };
  assertClean('message renderer collapsed', renderer(resultMsg, { expanded: false }, theme).render(120).join('\n'));
  const expandedRendered = renderer(resultMsg, { expanded: true }, theme).render(120).join('\n');
  assertClean('message renderer expanded', expandedRendered);
  assert.match(expandedRendered, /Worker summary clean!/);

  const tools = new Map();
  const notices = [];
  const fakePi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    registerMessageRenderer: () => {},
    on: (evt, fn) => {
      if (evt === 'session_start') {
        fakePi._start = fn;
      } else if (evt === 'session_shutdown') {
        fakePi._stop = fn;
      }
    },
    sendMessage: () => {},
  };
  store.writeSnapshot(workflowId, { ...snapshot, status: 'failed' });
  createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 5000 })(fakePi);
  const agentTool = tools.get('OrcaAgent');
  const wfTool = tools.get('OrcaWorkflow');
  assertClean('OrcaAgent renderCall partial', agentTool.renderCall({}, theme, {}).render(80).join('\n'));
  assertClean('OrcaAgent renderCall full', agentTool.renderCall({ agent: 'antigravity', title: 'Quick audit', task: workflowId }, theme, {}).render(80).join('\n'));
  assertClean('OrcaAgent renderResult ok', agentTool.renderResult({ content: [{ type: 'text', text: workflowId }], details: { workflowId, title: 'Quick audit', status: 'starting', runId: 'run_x' } }, { expanded: false }, theme, {}).render(80).join('\n'));
  assertClean('OrcaWorkflow renderCall partial', wfTool.renderCall(undefined, theme, {}).render(80).join('\n'));
  assertClean('OrcaWorkflow renderCall full', wfTool.renderCall({ plan }, theme, {}).render(80).join('\n'));
  assertClean('OrcaWorkflow renderResult ok', wfTool.renderResult({ content: [{ type: 'text', text: workflowId }], details: { workflowId, title: plan.title, status: 'running' } }, { expanded: false }, theme, {}).render(80).join('\n'));
  const errRender = wfTool.renderResult({ isError: true, content: [{ type: 'text', text: 'PLAN_INVALID: bad title' }] }, { expanded: false }, theme, {}).render(80).join('\n');
  assert.match(errRender, /PLAN_INVALID: bad title/);
  const colorTheme = { fg: (color, s) => `<${color}>${s}</${color}>` };
  const agentCtxErr = agentTool.renderResult(
    { content: [{ type: 'text', text: 'ORCA_UNAVAILABLE: agent failed' }], details: {} },
    { expanded: false },
    colorTheme,
    { isError: true },
  ).render(80).join('\n');
  assert.match(agentCtxErr, /<error>ORCA_UNAVAILABLE: agent failed<\/error>/);
  assert.equal(agentCtxErr.includes('submitted'), false);
  const wfCtxErr = wfTool.renderResult(
    { content: [{ type: 'text', text: 'PLAN_INVALID: missing title' }], details: {} },
    { expanded: false },
    colorTheme,
    { isError: true },
  ).render(80).join('\n');
  assert.match(wfCtxErr, /<error>PLAN_INVALID: missing title<\/error>/);
  assert.equal(wfCtxErr.includes('submitted'), false);

  fakePi._start({ reason: 'startup' }, {
    cwd: temp.home,
    ui: { setStatus() {}, notify: (msg) => notices.push(msg) },
    sessionManager: { getSessionId: () => 'sess_noleak', getSessionFile: () => null },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  fakePi._stop({}, {});
  for (const notice of notices) {
    assertClean('settled notice', notice);
  }
});

test('old workflows without titles show Untitled with local creation time and omit missing details lines', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);

  const legacyPlan = {
    version: 1,
    maxParallel: 1,
    order: ['legacy_step'],
    steps: [
      { id: 'legacy_step', agent: 'antigravity', task: 'Run legacy check.', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
    ],
  };

  const wf1 = seedWorkflow(store, {
    sessionId: 'sess_legacy',
    status: 'running',
    plan: legacyPlan,
    steps: { legacy_step: { status: 'running', attempt: 1, dispatchId: 'ctx_leg_1', taskId: 'task_leg_1' } },
  });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const wf2 = seedWorkflow(store, {
    sessionId: 'sess_legacy',
    status: 'running',
    plan: legacyPlan,
    steps: { legacy_step: { status: 'running', attempt: 1, dispatchId: 'ctx_leg_2', taskId: 'task_leg_2' } },
  });

  const rows = loadListRows(store, 'sess_legacy');
  assert.equal(rows.length, 2);
  assert.match(rows[0].title, /^Untitled \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(rows[1].title, /^Untitled \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.notEqual(rows[0].title, rows[1].title);
  assert.equal(rows[0].title.includes(wf1), false);
  assert.equal(rows[0].title.includes(wf2), false);

  const ctrl = createWorkflowScreenController({ store, sessionId: 'sess_legacy' });
  t.after(() => ctrl.dispose());
  await ctrl.handleKey('enter');
  const wfText = ctrl.render(160, 24).join('\n');
  assert.match(wfText, /orca-workflow - Untitled/);
  assert.match(wfText, /legacy_step \| running/);
  assert.equal(wfText.includes(wf1), false);
  assert.equal(wfText.includes(wf2), false);

  await ctrl.handleKey('enter');
  const detailsText = ctrl.render(160, 40).join('\n');
  assert.match(detailsText, /Step: legacy_step/);
  assert.equal(detailsText.includes('Dispatch:'), false);
  assert.equal(detailsText.includes('TaskId:'), false);
  assert.equal(detailsText.includes('Spec file:'), false);
  assert.equal(detailsText.includes('Summary: -'), false);
  assert.equal(detailsText.includes('Evidence: -'), false);
  assert.equal(detailsText.includes('Checks: -'), false);
  assert.equal(detailsText.includes('Attachments: -'), false);
  assert.equal(detailsText.includes('Depends on: -'), false);
  assert.equal(detailsText.includes('Paths: -'), false);
  assert.equal(detailsText.includes('Reason: -'), false);
  assert.equal(detailsText.includes('Question: -'), false);
  assert.equal(detailsText.includes('Previous attempts: -'), false);
});
