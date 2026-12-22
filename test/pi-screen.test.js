import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createScreenState,
  createWorkflowScreenController,
  handleScreenKey,
  loadListRows,
  openWorkflowScreen,
  orderSteps,
  parseTerminalKey,
  renderScreenLines,
  visibleWidth,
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
    maxParallel: 2,
    order: ['prep', 'impl', 'review_step'],
    steps: [
      { id: 'review_step', agent: 'antigravity', task: 'Review changes.', access: 'read', accept: 'review', dependsOn: ['impl'], paths: [], requiredChecks: [] },
      { id: 'prep', agent: 'antigravity', task: 'Prepare context.', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
      { id: 'impl', agent: 'antigravity', task: 'Edit target file.', access: 'write', accept: 'review', dependsOn: ['prep'], paths: ['src/app.js'], requiredChecks: ['tests'] },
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
    assert.ok(lines.some((line) => line.includes(`[*] ${mine} | waiting | 1/3 | pending:2`)));
    assert.ok(lines.some((line) => line.includes(`[ ] ${other} | running | 0/3 | pending:0`)));
  } finally {
    temp.cleanup();
  }
});

test('workflow view orders steps by dependency order and renders missing W5 fields as "-"', () => {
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
  const prepIndex = lines.findIndex((line) => line.includes('prep | accepted'));
  const implIndex = lines.findIndex((line) => line.includes('impl | running'));
  const revIndex = lines.findIndex((line) => line.includes('review_step | pending'));
  assert.ok(prepIndex > 0 && prepIndex < implIndex && implIndex < revIndex);
  assert.ok(lines[implIndex].includes('elapsed:-'));
  assert.ok(lines[implIndex].includes('act:-'));
  assert.ok(lines[implIndex].includes('stalled:-'));
  assert.ok(lines[0].includes('orca-workflow - wf-order'));
  assert.ok(lines.some((line) => line.includes('Started: -')));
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
  assert.ok(lines.some((line) => line.includes('unit tests failed')));
  assert.ok(lines.some((line) => line.includes('review_step')));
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
    assert.ok(controller.render(120, 20).some((line) => line.includes('review_step')));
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
    assert.ok(controller.render(120, 20).some((line) => line.includes(workflowId)));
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
    assert.ok(ctrlMissing.render(120, 20).some((line) => line.includes('term_worker_open')));
    await ctrlMissing.handleKey('escape');
    await ctrlMissing.handleKey('char:o');
    const missingFocus = ctrlMissing.render(120, 20).join('\n');
    assert.match(missingFocus, /term_worker_open/);
    assert.match(missingFocus, /orca terminal switch --terminal term_worker_open/);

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
    assert.match(throwFocus, /term_worker_open/);
    assert.match(throwFocus, /orca terminal switch --terminal term_worker_open/);

    await ctrlWorking.handleKey('escape');
    await ctrlWorking.handleKey('down');
    await ctrlWorking.handleKey('char:o');
    const recycledFocus = ctrlWorking.render(200, 20).join('\n');
    assert.match(recycledFocus, /recycled/i);
    assert.match(recycledFocus, /Saved output summary\./);
    assert.match(recycledFocus, new RegExp(workflowId));

    await ctrlWorking.handleKey('escape');
    await ctrlWorking.handleKey('down');
    await ctrlWorking.handleKey('char:o');
    const noTermFocus = ctrlWorking.render(200, 20).join('\n');
    assert.match(noTermFocus, /ctx_no_term \(step review_step\)/);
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
    assert.match(detailsText, /WAITING.*permission/i);
    await controller.handleKey('char:o');
    assert.doesNotMatch(controller.render(180, 40).join('\n'), /STALE ATTEMPT 1 SUMMARY/);
    await controller.handleKey('escape');

    await controller.handleKey('escape');
    await controller.handleKey('down');
    await controller.handleKey('enter');
    const implText = controller.render(160, 40).join('\n');
    assert.match(implText, /none \(observed\)/i);

    await controller.handleKey('escape');
    await controller.handleKey('down');
    await controller.handleKey('enter');
    const revText = controller.render(160, 40).join('\n');
    assert.match(revText, /unobserved/i);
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
    let resolveShow;
    const orca = { workerShow: () => new Promise((resolve) => { resolveShow = resolve; }) };
    const ctrl = createWorkflowScreenController({ store, getOrca: () => orca });
    await ctrl.handleKey('enter');
    const show = { ...prep, window: undefined, runId: 'run_screen', terminalState: 'released', liveness: 'exited' };
    resolveShow({ ...show, liveness: 'alive' });
    await new Promise(setImmediate);
    assert.doesNotMatch(ctrl.render(200).join('\n'), /r retry/);
    ctrl.refresh();
    resolveShow(show);
    await new Promise(setImmediate);
    assert.match(ctrl.render(200).join('\n'), /r retry/);
    assert.equal(store.readSnapshot(workflowId).steps.prep.window, 'open');
    ctrl.refresh();
    const oldProbe = resolveShow;
    store.appendEvent(workflowId, { type: 'dispatched', stepId: 'prep', attempt: 2 });
    store.writeSnapshot(workflowId, { status: 'running', steps: { prep: { ...prep, attempt: 2, dispatchId: 'ctx_new' } } });
    ctrl.refresh();
    oldProbe(show);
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
