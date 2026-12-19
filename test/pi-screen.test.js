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
    let reqs = store.readControlRequests(workflowId).requests;
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].action, 'accept');
    assert.equal(reqs[0].stepId, 'prep');
    assert.equal(reqs[0].expectedAttempt, 2);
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
    assert.equal(reqs[1].expectedAttempt, 2);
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
    assert.deepEqual(reqs[2].params, { text: 'yes go' });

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

test('c shows workerRead text and o falls back when terminalSwitch is missing, throws, or window is recycled', async () => {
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
        review_step: { status: 'pending', attempt: 0, dispatchId: null, taskId: null },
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

test('Esc closes the screen without any control request and releases focus', async () => {
  const temp = makeTempHome();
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

    let capturedComponent = null;
    const fakeCtx = {
      mode: 'tui',
      ui: {
        async custom(factory) {
          return await new Promise((resolve) => {
            capturedComponent = factory(
              { terminal: { rows: 20 }, requestRender() {} },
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
    capturedComponent.handleInput('\x1b');
    await openPromise;
    assert.equal(capturedComponent.focused, false);
    assert.deepEqual(store.readControlRequests(workflowId).requests, []);
    assert.equal(parseTerminalKey('\x1b'), 'escape');
    assert.equal(parseTerminalKey('\r'), 'enter');
    assert.equal(parseTerminalKey('\x1b[A'), 'up');
    assert.equal(parseTerminalKey('\x1b[B'), 'down');
    assert.equal(parseTerminalKey('\x7f'), 'backspace');
    assert.equal(parseTerminalKey('o'), 'char:o');
  } finally {
    temp.cleanup();
  }
});
