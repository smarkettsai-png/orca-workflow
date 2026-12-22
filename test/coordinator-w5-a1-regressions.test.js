import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkTerminalStopped, runCoordinator, startTakeoverCoordinator } from '../src/coordinator/index.js';
import { canReleaseRetainedWorker, isWorkerProvenEnded } from '../src/coordinator/window.js';
import { createOrcaClient } from '../src/orca/client.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function initWorkflow(home, workspaceRoot, planInput) {
  const withTitles = {
    title: 'W5 A1 regression test',
    ...planInput,
    steps: planInput.steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  };
  const validated = validatePlan(withTitles);
  assert.equal(validated.ok, true, JSON.stringify(validated.diagnostics));
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot,
      submitterTerminal: 'term_sub',
      host: 'cli',
      origin: null,
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const steps = {};
  for (const step of validated.plan.steps) {
    steps[step.id] = {
      status: 'pending',
      attempt: 0,
      dispatchId: null,
      taskId: null,
      terminal: null,
      reason: null,
      verdict: null,
      summary: null,
      evidence: [],
      checks: [],
      specFile: null,
      startedAt: null,
      endedAt: null,
      lastActivityAt: null,
      stalled: false,
      question: null,
      window: 'unknown',
      attempts: [],
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    startedAt: new Date().toISOString(),
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps,
  });
  return { store, workflowId };
}

function bindRules(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function workerStartRule(runId, dispatchId, taskId, extra = {}) {
  return {
    match: ['orchestration', 'worker-start'],
    once: true,
    stdout: {
      ok: true,
      result: {
        dispatchId,
        taskId,
        runId,
        state: 'ready',
        agent: 'antigravity',
        mode: 'terminal',
        terminal: `term_${dispatchId}`,
        workspace: 'ws_1::ws',
        ...extra,
      },
    },
    exitCode: 0,
  };
}

function doneMessage({ id, runId, dispatchId, taskId, report, toHandle, rawPayload = false }) {
  const payloadObj = { taskId, dispatchId, outcome: 'succeeded', filesModified: [] };
  return {
    id,
    run_id: runId,
    from_handle: `term_${dispatchId}`,
    to_handle: toHandle ?? `run:${runId}`,
    type: 'worker_done',
    subject: 'Done',
    body: JSON.stringify(report),
    payload: rawPayload ? JSON.stringify(payloadObj) : payloadObj,
  };
}

test('#1 checkTerminalStopped accepts local terminal_handle_stale and rejects ambiguous or wrong-handle errors', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['terminal', 'show'],
      matchContains: ['term_stale_ok'],
      stdout: {
        ok: false,
        error: {
          code: 'terminal_handle_stale',
          message: 'terminal_handle_stale',
          data: { terminalHandle: 'term_stale_ok', nextSteps: ['No live terminal matches.'] },
        },
      },
      exitCode: 1,
    },
    {
      match: ['terminal', 'show'],
      matchContains: ['term_stale_wrong'],
      stdout: {
        ok: false,
        error: {
          code: 'terminal_handle_stale',
          message: 'terminal_handle_stale',
          data: { terminalHandle: 'term_other' },
        },
      },
      exitCode: 1,
    },
    {
      match: ['terminal', 'show'],
      matchContains: ['term_transient'],
      stdout: {
        ok: false,
        error: { code: 'runtime_unavailable', message: 'busy' },
      },
      exitCode: 1,
    },
    {
      match: ['terminal', 'show'],
      matchContains: ['term_ambiguous'],
      stdout: { ok: false, error: { code: 'not_found', message: 'server not found' } },
      exitCode: 1,
    },
    {
      match: ['terminal', 'show'],
      matchContains: ['term_orphaned'],
      stdout: {
        ok: true,
        result: { terminal: { handle: 'term_orphaned', state: 'orphaned' } },
      },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const orca = createOrcaClient({ argv: JSON.parse(fake.env.ORCA_WORKFLOW_ORCA_ARGV), env: fake.env });
    assert.equal((await checkTerminalStopped(orca, 'term_stale_ok')).stopped, true);
    assert.equal((await checkTerminalStopped(orca, 'term_stale_wrong')).stopped, false);
    assert.equal((await checkTerminalStopped(orca, 'term_transient')).stopped, false);
    assert.equal((await checkTerminalStopped(orca, 'term_orphaned')).stopped, false);
    assert.equal((await checkTerminalStopped(orca, 'term_ambiguous')).stopped, false);
    const closed = { handle: 'term_old', orphaned: true, connected: false, writable: false, exitCause: { kind: 'operator_close' } };
    for (const [override, stopped] of [
      [{}, true], [{ exitCause: null }, false], [{ handle: 'term_other' }, false],
      [{ connected: true }, false], [{ alive: true }, false],
      [{ state: 'closed', status: 'running' }, false],
      [{ status: 'exited', liveness: ' LIVE ', exitCause: null }, false],
    ]) {
      const client = { terminalShow: async () => ({ terminal: { ...closed, ...override } }) };
      assert.equal((await checkTerminalStopped(client, 'term_old')).stopped, stopped);
    }
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#1 a live coordinator owner vetoes takeover before consulting the terminal', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([], { env: temp.env });
  try {
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Read.', access: 'read', accept: 'report' }],
    });
    store.acquireOwnership(workflowId, { owner: 'live', pid: process.pid, terminal: 'term_old' });
    await assert.rejects(startTakeoverCoordinator({ workflowId, home: temp.home, env: fake.env }), { code: 'TAKEOVER_REFUSED' });
    assert.equal(fake.readCalls().length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#4 retry persists retryOfTaskId across replay and sends --task with --retry-of without --spec-file', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Do work.', access: 'read', accept: 'report' }],
  });
  const bound = store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_r4', payload: { runId: 'run_r4' } });
  store.writeResult(workflowId, {
    status: 'failed', steps: { s1: { status: 'failed', attempt: 1, dispatchId: 'ctx_orig_4' } },
    reasons: ['failed'], pendingCleanup: [],
    settlement: { runId: 'run_r4', afterSeq: bound.seq, receipts: [] },
  });
  const settled = store.appendEvent(workflowId, { type: 'settled', runId: 'run_r4', payload: { status: 'failed', version: 1 } });
  store.appendControlRequest(workflowId, { requestId: 'req_retry_committed', action: 'retry', stepId: 's1', expectedAttempt: 1 });
  store.appendEvent(workflowId, {
    type: 'step_retried',
    requestId: 'req_retry_committed',
    runId: 'run_r4',
    stepId: 's1',
    attempt: 1,
    taskId: 'task_orig_4',
    dispatchId: 'ctx_orig_4',
    payload: { previousAttempt: 1, previousDispatchId: 'ctx_orig_4', previousTaskId: 'task_orig_4', previousReason: 'failed' },
  });
  store.writeSnapshot(workflowId, {
    status: 'failed',
    runId: 'run_r4',
    coordinatorTerminal: 'term_old',
    paused: false,
    lastSeq: settled.seq,
    steps: {
      s1: {
        status: 'failed',
        attempt: 1,
        dispatchId: 'ctx_orig_4',
        taskId: 'task_orig_4',
        terminal: 'term_w1',
        window: 'released',
        attempts: [],
      },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_r4', coordinatorHandle: 'term_c4' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_r4' } }, exitCode: 0 },
    workerStartRule('run_r4', 'ctx_retry_4', 'task_orig_4'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_r4',
              runId: 'run_r4',
              dispatchId: 'ctx_retry_4',
              taskId: 'task_orig_4',
              report: { summary: 'Retry ok', evidence: ['ok:1'], checks: [], blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c4' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.version, 2);
    assert.equal(store.readResult(workflowId, 1).status, 'failed');
    assert.deepEqual(store.readControlReceipts(workflowId).receipts.map(({ requestId, outcome }) => [requestId, outcome]), [['req_retry_committed', 'applied']]);
    const startArgv = fake.readCalls().find((c) => c.argv[1] === 'worker-start').argv;
    assert.equal(startArgv[startArgv.indexOf('--task') + 1], 'task_orig_4');
    assert.equal(startArgv[startArgv.indexOf('--retry-of') + 1], 'ctx_orig_4');
    assert.equal(startArgv.includes('--spec-file'), false);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#4 failed start retains a verified retry binding, ambiguous start remains unknown', async () => {
  for (const state of ['failed', 'outcome_unknown']) {
    const temp = makeTempHome();
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Read.', access: 'read', accept: 'report' }],
    });
    const runId = 'run_failure';
    const taskId = 'task_failed';
    const dispatchId = 'ctx_failed';
    const binding = { runId, taskId, dispatchId, terminal: 'term_ctx_failed', workspace: 'ws::1', state };
    const fake = makeFakeOrca([
      ...bindRules(runId),
      { match: ['orchestration', 'worker-start'], once: true, stdout: { ok: true, result: { ...binding, failedStage: 'launch' } }, exitCode: 1 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: { ...binding, liveness: 'exited' } } },
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId } } },
      workerStartRule(runId, 'ctx_new', taskId),
      { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_ok', runId, dispatchId: 'ctx_new', taskId, report: { summary: 'Ok', evidence: ['ok'], checks: [], blockers: [] } })] } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord' } });
    try {
      const options = { workflowId, home: temp.home, env: fake.env };
      const out = await runCoordinator(options);
      assert.equal(out.status, state === 'failed' ? 'failed' : 'unknown');
      if (state === 'failed') {
        const snap = store.readSnapshot(workflowId);
        assert.equal(snap.steps.s1.taskId, taskId);
        store.appendControlRequest(workflowId, { requestId: 'req_retry_failure', action: 'retry', stepId: 's1', expectedAttempt: 1, snapshotSeq: snap.lastSeq, params: {} });
        const retry = await runCoordinator({ ...options, takeover: true, awaitControl: true, awaitControlTimeoutMs: 500 });
        assert.equal(retry.status, 'succeeded');
        const argv = fake.readCalls().find((call) => call.argv.includes('--retry-of')).argv;
        assert.equal(argv[argv.indexOf('--task') + 1], taskId);
        assert.equal(argv[argv.indexOf('--retry-of') + 1], dispatchId);
      } else {
        assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-start').length, 1);
      }
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('#4 recovered retry intent requires the exact original Dispatch and Task', async () => {
  for (const retryOf of ['ctx_previous', 'ctx_unrelated']) {
    const temp = makeTempHome();
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Read.', access: 'read', accept: 'report' }],
    });
    const runId = 'run_retry';
    const taskId = 'task_original';
    const dispatchId = 'ctx_retry';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId } });
    store.appendEvent(workflowId, { type: 'step_retried', runId, stepId: 's1', attempt: 1, taskId, dispatchId: 'ctx_previous', payload: { previousTaskId: taskId, previousDispatchId: 'ctx_previous', previousAttempt: 1 } });
    store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 's1', attempt: 2, taskId, payload: { taskId, retryOf: 'ctx_previous' } });
    const message = doneMessage({ id: 'msg_retry', runId, taskId, dispatchId, rawPayload: true, report: { summary: 'Ok', evidence: ['ok'], checks: [], blockers: [] } });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId } } },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } } },
      { match: ['orchestration', 'dispatch-show'], stdout: { ok: true, result: { dispatch: { id: dispatchId, task_id: taskId, run_id: runId, assignee_handle: message.from_handle, retry_of_dispatch_id: retryOf } } } },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [message, message] } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord' } });
    try {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
      const matched = retryOf === 'ctx_previous';
      assert.equal(out.status, matched ? 'succeeded' : 'unknown');
      assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'step_accepted').length, matched ? 1 : 0);
      assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-start'), false);
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('#5 takeover recovers valid former-recipient inbox messages but rejects conflicting Run identities', async () => {
  const tempA = makeTempHome();
  const wsA = fs.mkdtempSync(path.join(tempA.home, 'ws-'));
  const a = initWorkflow(tempA.home, wsA, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Consume.', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ],
  });
  a.store.appendEvent(a.workflowId, { type: 'run_bound', runId: 'run_w5a', payload: { runId: 'run_w5a', coordinatorTerminal: 'term_old' } });
  a.store.appendEvent(a.workflowId, { type: 'dispatch_intent', runId: 'run_w5a', stepId: 's1', attempt: 1, payload: { specFile: 's1.md' } });
  a.store.appendEvent(a.workflowId, { type: 'dispatched', runId: 'run_w5a', stepId: 's1', attempt: 1, taskId: 'task_a', dispatchId: 'ctx_a', payload: { dispatchId: 'ctx_a', taskId: 'task_a' } });
  a.store.writeSnapshot(a.workflowId, {
    status: 'running',
    runId: 'run_w5a',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      s1: { status: 'running', attempt: 1, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a', window: 'open', attempts: [] },
    },
  });
  const fakeA = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_w5a', coordinatorHandle: 'term_ca' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_w5a' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'], once: true, exitCode: 1,
    },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_win_a',
              runId: 'run_w5a',
              toHandle: 'term_old',
              dispatchId: 'ctx_a',
              taskId: 'task_a',
              rawPayload: true,
              report: { summary: 'Recovered A', evidence: ['a:1'], checks: [], blockers: [], attachments: [{ name: 'proof', missing: true }] },
            }),
            ...[
              { from_handle: 'term_wrong' }, { to_handle: 'term_wrong' }, { run_id: 'run_wrong' },
              { payload: { dispatchId: 'ctx_a', taskId: 'task_wrong' } },
              { payload: { dispatchId: 'ctx_a', taskId: 'task_a', stepId: 'wrong' } },
              { payload: { dispatchId: 'ctx_a', taskId: 'task_a', attempt: 2 } },
              { payload: { dispatchId: 'ctx_a', taskId: 'task_a', runId: 'run_other' } },
              { payload: JSON.stringify({ dispatchId: 'ctx_a', taskId: 'task_a', run_id: 'run_other' }) },
            ].map((wrong, i) => ({
              ...doneMessage({
                id: `msg_wrong_${i}`, runId: 'run_w5a', dispatchId: 'ctx_a', taskId: 'task_a', toHandle: 'term_old',
                report: { summary: 'Wrong completion', evidence: ['a:0'], checks: [], blockers: [] },
              }),
              ...wrong,
            })),
          ],
        },
      },
      exitCode: 0,
    },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...tempA.env, ORCA_TERMINAL_HANDLE: 'term_ca' } });
  try {
    const out = await runCoordinator({ workflowId: a.workflowId, home: tempA.home, env: fakeA.env, takeover: true });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.s1.summary, 'Recovered A');
    assert.match(out.result.steps.s2.reasons[0], /Missing attachment/);
    assert.equal(fakeA.readCalls().some((call) => call.argv[1] === 'worker-start'), false);
    const evs = a.store.readEvents(a.workflowId).events;
    assert.equal(evs.filter((e) => e.type === 'step_accepted').length, 1);
    assert.equal(evs.filter((e) => e.type === 'message').length, 1);
    assert.equal(evs.filter((e) => e.type === 'message' && e.messageId === 'msg_win_a').length, 1);
  } finally {
    fakeA.cleanup();
    tempA.cleanup();
  }
});

async function verifyJournaledRunConflict(hasVerdict) {
  const tempB = makeTempHome();
  const wsB = fs.mkdtempSync(path.join(tempB.home, 'ws-'));
  const b = initWorkflow(tempB.home, wsB, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });
  b.store.appendEvent(b.workflowId, { type: 'run_bound', runId: 'run_w5b', payload: { runId: 'run_w5b' } });
  b.store.appendEvent(b.workflowId, { type: 'dispatch_intent', runId: 'run_w5b', stepId: 's1', attempt: 1, payload: { specFile: 's1.md' } });
  b.store.appendEvent(b.workflowId, { type: 'dispatched', runId: 'run_w5b', stepId: 's1', attempt: 1, taskId: 'task_b', dispatchId: 'ctx_b', payload: { dispatchId: 'ctx_b', taskId: 'task_b' } });
  b.store.writeSnapshot(b.workflowId, {
    status: 'running',
    runId: 'run_w5b',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      s1: { status: 'running', attempt: 1, dispatchId: 'ctx_b', taskId: 'task_b', terminal: 'term_ctx_b', window: 'open', attempts: [] },
    },
  });
  const conflicting = doneMessage({
    id: 'msg_conflict_b', runId: 'run_w5b', dispatchId: 'ctx_b', taskId: 'task_b',
    report: { summary: 'Wrong Run', evidence: ['b:0'], checks: [], blockers: [] },
  });
  conflicting.payload.run_id = 'run_other';
  b.store.appendEvent(b.workflowId, {
    type: 'message', runId: 'run_w5b', stepId: 's1', attempt: 1, taskId: 'task_b',
    dispatchId: 'ctx_b', messageId: conflicting.id, payload: conflicting,
  });
  if (hasVerdict) {
    b.store.appendEvent(b.workflowId, {
      type: 'step_accepted', runId: 'run_w5b', stepId: 's1', attempt: 1, taskId: 'task_b',
      dispatchId: 'ctx_b', messageId: conflicting.id, payload: { verdict: 'passed' },
    });
  }
  b.store.appendEvent(b.workflowId, {
    type: 'message',
    runId: 'run_w5b',
    stepId: 's1',
    attempt: 1,
    taskId: 'task_b',
    dispatchId: 'ctx_b',
    messageId: 'msg_win_b',
    payload: doneMessage({
      id: 'msg_win_b',
      runId: 'run_w5b',
      dispatchId: 'ctx_b',
      taskId: 'task_b',
      report: { summary: 'Recovered B', evidence: ['b:1'], checks: [], blockers: [] },
    }),
  });
  const fakeB = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_w5b', coordinatorHandle: 'term_cb' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_w5b' } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...tempB.env, ORCA_TERMINAL_HANDLE: 'term_cb' } });
  try {
    const out = await runCoordinator({ workflowId: b.workflowId, home: tempB.home, env: fakeB.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.s1.summary, 'Recovered B');
    const evs = b.store.readEvents(b.workflowId).events;
    const accepted = evs.filter((e) => e.type === 'step_accepted').slice(hasVerdict ? 1 : 0);
    assert.deepEqual(accepted.map((e) => e.messageId), ['msg_win_b']);
    assert.equal(evs.filter((e) => e.type === 'message' && e.messageId === 'msg_win_b').length, 1);
  } finally {
    fakeB.cleanup();
    tempB.cleanup();
  }
}

test('#5 takeover rejects conflicting Run identities in journaled completions', () => verifyJournaledRunConflict(false));
test('#5 takeover rejects a journaled verdict linked to a conflicting Run identity', () => verifyJournaledRunConflict(true));

test('live completions with conflicting payload Run identity cannot dispatch dependents', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const { store, workflowId } = initWorkflow(temp.home, temp.home, {
    version: 1,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Produce.', access: 'read', accept: 'report' },
      { id: 'b', agent: 'antigravity', task: 'Consume.', access: 'read', accept: 'report', dependsOn: ['a'] },
    ],
  });
  const runId = 'run_live_conflict';
  const identity = { runId, dispatchId: 'ctx_live', taskId: 'task_live' };
  const report = { summary: 'Produced', evidence: ['a:1'], checks: [], blockers: [] };
  const conflict = doneMessage({ ...identity, id: 'msg_conflict', report });
  conflict.payload.runId = 'run_other';
  const valid = doneMessage({ ...identity, id: 'msg_valid', report: { ...report, attachments: [{ name: 'proof', missing: true }] } });
  const fake = makeFakeOrca([
    ...bindRules(runId),
    workerStartRule(runId, identity.dispatchId, identity.taskId),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [conflict, valid] } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_live' } });
  t.after(fake.cleanup);
  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
  const accepted = store.readEvents(workflowId).events.filter((event) => event.type === 'step_accepted');
  assert.deepEqual(accepted.map((event) => event.messageId), [valid.id]);
  assert.equal(out.status, 'failed');
  assert.match(out.result.steps.b.reasons[0], /Missing attachment/);
  assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-start').length, 1);
});

test('#9 takeover after cancelled result and settled event before final snapshot does not re-dispatch or bump result version', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Do not run.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Never dispatch.', access: 'read', accept: 'report' },
    ],
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_c9', payload: { runId: 'run_c9' } });
  store.writeSnapshot(workflowId, {
    status: 'stopping',
    runId: 'run_c9',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      s1: { status: 'running', attempt: 1, dispatchId: 'ctx_c9', taskId: 'task_c9', window: 'open', attempts: [] },
      s2: { status: 'pending', attempt: 0, dispatchId: null, taskId: null },
    },
  });
  store.writeResult(workflowId, {
    status: 'cancelled',
    steps: {
      s1: { status: 'cancelled', attempt: 1, dispatchId: 'ctx_c9', taskId: 'task_c9', reasons: ['Stopped.'], evidence: [] },
      s2: { status: 'cancelled', attempt: 0, dispatchId: null, taskId: null, reasons: ['Stopped.'], evidence: [] },
    },
    reasons: ['Stopped.'],
    pendingCleanup: [],
    deliveries: [],
  });
  store.appendEvent(workflowId, { type: 'settled', runId: 'run_c9', payload: { status: 'cancelled', reasons: ['Stopped.'], pendingCleanup: [] } });

  store.appendControlRequest(workflowId, { requestId: 'stop_9', action: 'stop', snapshotSeq: 2, params: {} });
  store.appendControlReceipt(workflowId, { requestId: 'stop_9', action: 'stop', outcome: 'applied', reason: null });
  const fake = makeFakeOrca([], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c9_new' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'cancelled');
    assert.equal(store.readSnapshot(workflowId).status, 'cancelled');
    assert.equal(store.readSnapshot(workflowId).steps.s1.status, 'cancelled');
    assert.equal(store.readSnapshot(workflowId).steps.s2.status, 'cancelled');
    assert.equal(store.readControlReceipts(workflowId).receipts.length, 1);
    assert.equal(store.readEvents(workflowId).events.at(-1).type, 'settlement_recovered');
    assert.equal(store.readResult(workflowId, 2), null);
    assert.equal(fake.readCalls().length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#10 intent reconciliation rejects free-text specFile mention with wrong taskId or wrong recipient', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_10', payload: { runId: 'run_10' } });
  store.appendEvent(workflowId, {
    type: 'dispatch_intent',
    runId: 'run_10',
    stepId: 's1',
    attempt: 1,
    taskId: 'task_expected',
    payload: { specFile: 's1-1.md', taskId: 'task_expected' },
  });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_10', coordinatorHandle: 'term_10' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_10' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_wrong_task',
              run_id: 'run_10',
              from_handle: 'term_x',
              to_handle: 'run:run_10',
              type: 'worker_done',
              subject: 'Mentioning s1-1.md',
              body: 'see s1-1.md',
              payload: JSON.stringify({ taskId: 'task_other', dispatchId: 'ctx_wrong_task' }),
            },
            {
              id: 'msg_wrong_rcpt',
              run_id: 'run_10',
              from_handle: 'term_y',
              to_handle: 'dispatch:ctx_other_worker',
              type: 'worker_done',
              subject: 'To worker',
              body: 'see s1-1.md',
              payload: JSON.stringify({ taskId: 'task_expected', dispatchId: 'ctx_wrong_rcpt' }),
            },
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_10' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'unknown');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

async function verifyLegacyReviewAttachments(reviewStatus) {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Produce.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', dependsOn: ['s1'], task: 'Consume.', access: 'read', accept: 'report' },
    ],
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_11', payload: { runId: 'run_11' } });
  const identity = { runId: 'run_11', stepId: 's1', attempt: 1, dispatchId: 'ctx_11', taskId: 'task_11' };
  const attachments = [{ name: 'artifact.bin', missing: true }];
  for (const binding of [identity, { ...identity, attempt: 0, dispatchId: 'ctx_older' }]) {
    const message = doneMessage({ ...binding, id: `done_${binding.dispatchId}`, report: { attachments: binding === identity ? attachments : [{ name: 'old.bin' }] } });
    store.appendEvent(workflowId, { type: 'message', ...binding, messageId: message.id, payload: message });
    store.appendEvent(workflowId, { type: 'step_' + reviewStatus, ...binding, messageId: message.id, payload: { verdict: 'needs_review' } });
  }
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_11',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      s1: {
        status: reviewStatus,
        attempt: 1,
        dispatchId: 'ctx_11',
        taskId: 'task_11',
        terminal: 'term_ctx_11',
        summary: 'Has missing att',
        evidence: ['e:1'],
        window: 'released',
        attempts: [],
      },
      s2: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, window: 'unknown', attempts: [] },
    },
  });
  if (reviewStatus === 'awaiting_acceptance') {
    store.appendControlRequest(workflowId, {
      requestId: 'req_accept_legacy', action: 'accept', stepId: identity.stepId, expectedAttempt: identity.attempt,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq, params: {},
    });
  }
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_11', coordinatorHandle: 'term_11' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_11' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_11' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'failed');
    if (reviewStatus === 'awaiting_acceptance') {
      assert.equal(store.readControlReceipts(workflowId).receipts[0]?.outcome, 'applied');
    }
    assert.deepEqual(out.result.steps.s1.attachments, attachments);
    assert.match(out.result.steps.s2.reasons[0], /artifact\.bin/);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
}

for (const reviewStatus of ['accepted', 'awaiting_acceptance']) {
  test('#11 legacy review attachments block downstream from ' + reviewStatus, () => verifyLegacyReviewAttachments(reviewStatus));
}

test('#11 accepted report replay forwards complete attachments and applies the verdict once', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Produce.', access: 'read', accept: 'report' },
      { id: 'b', agent: 'antigravity', task: 'Consume.', access: 'read', accept: 'report', dependsOn: ['a'] },
    ],
  });
  const runId = 'run_replay';
  const identity = { runId, stepId: 'a', attempt: 1, dispatchId: 'ctx_a', taskId: 'task_a' };
  const report = { summary: 'Produced', evidence: ['file:1'], checks: [{ name: 'test', status: 'passed', evidence: 'ok' }], blockers: [], attachments: [{ name: 'proof.txt' }] };
  const message = doneMessage({ ...identity, id: 'done_a', report });
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId } });
  store.appendEvent(workflowId, { type: 'dispatched', ...identity, payload: { terminal: 'term_ctx_a' } });
  store.appendEvent(workflowId, { type: 'message', ...identity, messageId: message.id, payload: message });
  store.appendEvent(workflowId, { type: 'step_accepted', ...identity, messageId: message.id, payload: { verdict: 'passed' } });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId } } },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } } },
    workerStartRule(runId, 'ctx_b', 'task_b'),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [message, doneMessage({ id: 'done_b', runId, dispatchId: 'ctx_b', taskId: 'task_b', report })] } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_replay' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(out.result.steps.a.attachments, report.attachments);
    assert.deepEqual(out.result.steps.a.checks, report.checks);
    assert.match(fs.readFileSync(store.readSnapshot(workflowId).steps.b.specFile, 'utf8'), /proof\.txt/);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.messageId === message.id).length, 2);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#12 write lock is retained after invalid report or rejection when worker is alive or unverifiable', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'w1', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['src/keep.js'], accept: 'review' }],
  });
  const fake = makeFakeOrca([
    ...bindRules('run_12'),
    workerStartRule('run_12', 'ctx_12', 'task_12'),
    {
      match: ['orchestration', 'worker-show'],
      stdout: { ok: true, result: { dispatchId: 'ctx_12', taskId: 'task_12', runId: 'run_12', state: 'running', liveness: 'live', terminal: 'term_ctx_12', terminalState: 'active', workspace: 'ws::1' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_bad_12',
              runId: 'run_12',
              dispatchId: 'ctx_12',
              taskId: 'task_12',
              report: { summary: 'Invalid', evidence: [], checks: [], blockers: ['err'] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c12' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    const held = locks.list({ workspaceRoot: ws });
    assert.equal(held.length, 1);
    assert.equal(held[0].workflowId, workflowId);
    assert.equal(store.readSnapshot(workflowId).steps.w1.lockHeld, true);
    assert.ok(out.result.pendingCleanup.some((e) => e.dispatchId === 'ctx_12'));
    const nested = path.join(ws, 'src');
    fs.mkdirSync(nested, { recursive: true });
    const next = initWorkflow(temp.home, nested, {
      version: 1,
      steps: [{ ...store.readPlan(workflowId).steps[0], paths: ['keep.js'] }],
    });
    const previous = { dispatchId: 'ctx_12', taskId: 'task_12', runId: 'run_12', state: 'failed', liveness: 'exited', terminal: 'term_ctx_12', workspace: 'ws::1' };
    const other = makeFakeOrca([
      ...bindRules('run_other'),
      { match: ['orchestration', 'worker-show'], once: true, stdout: { ok: true, result: { ...previous, taskId: 'task_wrong' } } },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: previous } },
      workerStartRule('run_other', 'ctx_other', 'task_other'),
      { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_other', runId: 'run_other', dispatchId: 'ctx_other', taskId: 'task_other', report: {} })] } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_other' } });
    const pending = runCoordinator({ workflowId: next.workflowId, home: temp.home, env: other.env });
    try {
      await waitForCondition(() => store.readSnapshot(next.workflowId).steps.w1.reason?.includes('write lock'), 'conflicting identity blocks reclamation');
      assert.equal(other.readCalls().some((c) => c.argv[1] === 'worker-start'), false);
      await waitForCondition(() => store.readLatestResult(next.workflowId), 'stopped writer reclaimed');
      await pending;
      assert.equal(store.readOwnership(workflowId), null);
      assert.equal(locks.list({ workspaceRoot: ws }).some((l) => l.workflowId === workflowId), false);
      assert.equal(store.readSnapshot(workflowId).steps.w1.lockHeld, false);
    } finally {
      if (!store.readLatestResult(next.workflowId)) {
        store.appendControlRequest(next.workflowId, { requestId: 'stop_other', action: 'stop', snapshotSeq: 1, params: {} });
        await pending;
      }
      other.cleanup();
    }
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#14 checks and attachments appear in snapshot and result and reset on retry', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Check.', access: 'read', accept: 'report' }],
  });
  const checks = [{ name: 'unit', status: 'passed', evidence: 'ok:1' }];
  const attachments = [{ name: 'log.txt', path: 'log.txt' }];
  const fake = makeFakeOrca([
    ...bindRules('run_14'),
    workerStartRule('run_14', 'ctx_14', 'task_14'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_14',
              runId: 'run_14',
              dispatchId: 'ctx_14',
              taskId: 'task_14',
              report: { summary: 'All green', evidence: ['ok:1'], checks, attachments, blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c14' } });
  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(store.readSnapshot(workflowId).steps.s1.checks, checks);
    assert.deepEqual(store.readSnapshot(workflowId).steps.s1.attachments, attachments);
    assert.deepEqual(out.result.steps.s1.checks, checks);
    assert.deepEqual(out.result.steps.s1.attachments, attachments);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#18 observation.agentWait distinguishes object, null, and absent without auto-answering', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Wait.', access: 'read', accept: 'report' }],
  });
  const waitObj = { kind: 'permission', evidence: 'hook' };
  const fake = makeFakeOrca([
    ...bindRules('run_18'),
    workerStartRule('run_18', 'ctx_18', 'task_18'),
    { match: ['orchestration', 'check'], delayMs: 80, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    {
      match: ['orchestration', 'worker-show'],
      once: true,
      stdout: { ok: true, result: { dispatch: { id: 'ctx_18', taskId: 'task_18', runId: 'run_18', assigneeHandle: 'term_ctx_18' }, worker: { dispatchId: 'ctx_18', state: 'ready', worktreeId: 'ws::1', agentTerminalHandle: 'term_ctx_18' }, projection: { liveness: { verdict: 'live' } }, observation: { exactWorker: true, agentWait: waitObj } } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      once: true,
      stdout: { ok: true, result: { dispatchId: 'ctx_18', taskId: 'task_18', runId: 'run_18', state: 'running', liveness: 'alive', terminal: 'term_ctx_18', terminalState: 'active', workspace: 'ws::1', observation: { agentWait: null } } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      once: true,
      stdout: { ok: true, result: { dispatchId: 'ctx_18', taskId: 'task_18', runId: 'run_18', state: 'running', liveness: 'alive', terminal: 'term_ctx_18', terminalState: 'active', workspace: 'ws::1' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      stdout: { ok: true, result: { dispatchId: 'ctx_18', taskId: 'task_18', runId: 'run_18', state: 'running', liveness: 'live', terminal: 'term_ctx_18', workspace: 'ws::1', observation: { agentWait: null } } },
      exitCode: 0,
    },
    { match: ['orchestration', 'worker-read'], stdout: { ok: true, result: { dispatchId: 'ctx_18', source: 'terminal', terminal: { tail: ['prompt?'] } } }, exitCode: 0 },
    { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_18', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c18' } });
  try {
    const p = runCoordinator({ workflowId, home: temp.home, env: fake.env, stallAfterMs: 100 });
    const waitSnap = await waitForCondition(() => {
      const s = store.readSnapshot(workflowId)?.steps?.s1;
      return s?.agentWait && typeof s.agentWait === 'object' ? s : null;
    }, 'agentWait object recorded');
    assert.deepEqual(waitSnap.agentWait, waitObj);
    assert.equal(waitSnap.status, 'waiting_human');

    const nullSnap = await waitForCondition(() => {
      const s = store.readSnapshot(workflowId)?.steps?.s1;
      return s && Object.hasOwn(s, 'agentWait') && s.agentWait === null ? s : null;
    }, 'agentWait null recorded');
    assert.equal(nullSnap.status, 'waiting_human');

    await waitForCondition(() => {
      const s = store.readSnapshot(workflowId)?.steps?.s1;
      return s && !Object.hasOwn(s, 'agentWait');
    }, 'agentWait absent recorded');
    assert.equal(store.readSnapshot(workflowId).steps.s1.status, 'waiting_human');
    await waitForCondition(() => store.readSnapshot(workflowId).steps.s1.status === 'running', 'consecutive null observations clear native wait');
    assert.ok(fake.readCalls().find((c) => c.argv[1] === 'worker-show').argv.includes('--full'));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'reply').length, 0);

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_18',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    await p;
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('#8 scoped stop rejects stale or malformed stopScope and accepts matching scope despite unrelated lastSeq', async () => {
  const temp = makeTempHome();
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });
  const fake = makeFakeOrca([
    ...bindRules('run_8'),
    workerStartRule('run_8', 'ctx_8', 'task_8'),
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_8', '--full'], stdout: { ok: true, result: {
      runId: 'run_8', taskId: 'task_8', dispatchId: 'ctx_8', terminal: 'term_ctx_8', state: 'running', workspace: 'ws_1::ws',
      liveness: 'alive', terminalState: 'active', observation: { exactWorker: true },
    } } },
    { match: ['orchestration', 'check'], delayMs: 80, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_8', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c8' } });
  try {
    const p = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.s1?.status === 'running', 's1 running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_bad_shape',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
      params: { stopScope: { lastSeq: -1, active: 'bad' } },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_stale',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
      params: { stopScope: { lastSeq: 1, active: [{ stepId: 's1', attempt: 1, dispatchId: 'ctx_old_attempt' }] } },
    });

    for (const [requestId, stopScope] of [['req_stop_null', null], ['req_stop_attempt', { lastSeq: 1, active: [{ stepId: 's1', attempt: 2, dispatchId: 'ctx_8' }] }]]) {
      store.appendControlRequest(workflowId, { requestId, action: 'stop', stepId: null, expectedAttempt: null, snapshotSeq: 1, params: { stopScope } });
    }
    await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.length === 4 && receipts.every((r) => r.outcome === 'rejected');
    }, 'invalid and stale stop rejected');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_ok',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
      params: { stopScope: { lastSeq: 0, active: [{ stepId: 's1', attempt: 1, dispatchId: 'ctx_8' }] } },
    });
    const out = await p;
    assert.equal(out.status, 'cancelled');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

function takeoverRules(runId, messages = []) {
  return [
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId } } },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } } },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages } } },
  ];
}

for (const mode of [null, 'follow_up', 'new_dispatch', 'legacy gate_fix_failed']) {
  test(`gate regression: takeover resolves ${mode ?? 'gate_failed alone'}`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = 'run_gate_crash';
    const stepId = 'edit';
    const dispatchId = 'ctx_gate';
    const taskId = 'task_gate';
    const terminal = 'term_gate';
    const current = { runId, stepId, attempt: 1, dispatchId, taskId };
    const paths = ['src/app.js'];
    const command = 'node -e "process.exit(3)"';
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: stepId, agent: 'antigravity', task: 'Edit the application.', access: 'write', paths, accept: 'report', gate: { command } }],
    });
    const locks = createWriteLockManager(temp.home);
    locks.acquire({ workflowId, stepId, attempt: 1, workspaceRoot: workspace, paths, owner: 'old-coordinator' });
    locks.updateDispatch({ workflowId, stepId, attempt: 1, workspaceRoot: workspace, dispatchId });
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { terminal, keptOpen: true } });
    store.writeSnapshot(workflowId, {
      status: 'running', runId, coordinatorTerminal: 'term_old',
      steps: { [stepId]: { status: 'running', ...current, terminal, window: 'retained' } },
    });
    const done = {
      id: 'msg_gate', runId, from: `dispatch:${dispatchId}`, to: 'term_old', type: 'worker_done',
      payload: { dispatchId, taskId, outcome: 'succeeded', filesModified: [] },
      body: JSON.stringify({ summary: 'Done', evidence: ['test'], checks: [], blockers: [] }),
    };
    store.appendEvent(workflowId, { type: 'message', ...current, messageId: done.id, payload: done });
    store.appendEvent(workflowId, {
      type: 'gate_failed', ...current, messageId: done.id,
      payload: { command, passed: false, exitCode: 3, stdout: '', stderr: '', timedOut: false, error: null },
    });
    if (mode === 'legacy gate_fix_failed') {
      store.appendEvent(workflowId, {
        type: 'gate_fix_failed', ...current, messageId: done.id, payload: { message: 'Repair worker-start timed out.' },
      });
    }
    const modes = { follow_up: ['follow_up'], new_dispatch: ['follow_up', 'new_dispatch'] }[mode] ?? [];
    for (const intentMode of modes) {
      store.appendEvent(workflowId, {
        type: 'gate_fix_intent', ...current,
        payload: { mode: intentMode, previousDispatchId: dispatchId, previousTaskId: taskId, specFile: 'gate-fix.md' },
      });
    }
    const show = realWorkerShow({ dispatchId, runId, taskId, terminal, ended: true });
    show.owned = true;
    show.liveness = 'exited';
    show.projection.liveness.verdict = 'exited';
    const fake = makeFakeOrca([
      ...takeoverRules(runId, [done]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: show }, exitCode: 0 },
      { match: ['orchestration', 'check'], stderr: 'No more inbox messages.', exitCode: 1 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
    t.after(fake.cleanup);

    const options = { workflowId, home: temp.home, env: fake.env, takeover: true, checkTimeoutMs: 10 };
    const out = await runCoordinator(options);
    assert.equal(out.result.steps[stepId].status, mode ? 'unknown' : 'failed');
    assert.equal(out.status, mode ? 'unknown' : 'failed');
    assert.equal(locks.list({ workspaceRoot: workspace }).length, mode ? 1 : 0);
    if (mode) {
      assert.ok(out.result.pendingCleanup.some(({ hint }) => hint.includes('worker-list')));
    }
    assert.deepEqual((await runCoordinator(options)).result, out.result);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter(({ type }) => type === 'settled').length, 1);
    assert.equal(events.filter(({ type }) => type === 'step_failed').length, mode ? 0 : 1);
    const calls = fake.readCalls().map(({ argv }) => argv[1]);
    assert.equal(calls.includes('worker-start'), false);
    assert.equal(calls.includes('send'), false);
    assert.equal(calls.includes('worker-show'), !mode);
  });
}

for (const interruptedFile of ['events.jsonl', 'control-receipts.jsonl']) {
  test(`fix3 restores cancelled settlement interrupted at ${interruptedFile}`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const runId = 'run_crash_stop';
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1,
      steps: [
        { id: 'a', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' },
        { id: 'b', agent: 'antigravity', task: 'Must not start.', access: 'read', accept: 'report', dependsOn: ['a'] },
      ],
    });
    const identity = { runId, stepId: 'a', attempt: 1, dispatchId: 'ctx_crash', taskId: 'task_crash' };
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_initial' } });
    const dispatched = store.appendEvent(workflowId, { type: 'dispatched', ...identity, payload: { terminal: 'term_ctx_crash' } });
    const version = interruptedFile === 'events.jsonl' ? 2 : 1;
    if (version === 2) {
      store.writeResult(workflowId, {
        status: 'unknown', steps: {}, reasons: ['Transient check error.'], pendingCleanup: [],
        settlement: { runId, afterSeq: dispatched.seq, receipts: [] },
      });
      store.appendEvent(workflowId, { type: 'settled', runId, payload: { status: 'unknown', version: 1 } });
      store.writeSnapshot(workflowId, {
        status: 'unknown', runId, coordinatorTerminal: 'term_initial',
        steps: { a: { ...identity, status: 'running', terminal: 'term_ctx_crash' } },
      });
    }
    store.appendControlRequest(workflowId, {
      requestId: 'req_crash_stop', action: 'stop', params: { stopScope: { lastSeq: 3, active: [{ stepId: 'a', attempt: 1, dispatchId: identity.dispatchId }] } },
    });
    const first = makeFakeOrca([
      ...takeoverRules(runId),
      { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: true, result: {
        ...identity, terminal: 'term_ctx_crash', state: 'running', liveness: 'alive', workspace: 'ws_1::ws',
        terminalState: 'active', observation: { exactWorker: true },
      } } },
      { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: identity.dispatchId, state: 'stopped', processAction: 'closed_agent_terminal' } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_stop' } });
    t.after(first.cleanup);
    const open = fs.openSync;
    const interrupt = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
      if (path.basename(String(file)) === interruptedFile && (flags === 'a' || flags === 'ax') &&
          store.readLatestResult(workflowId)?.version === version) {
        throw new Error('simulated crash');
      }
      return open(file, flags, ...rest);
    });
    try {
      await assert.rejects(runCoordinator({ workflowId, home: temp.home, env: first.env, takeover: true }), /simulated crash/);
    } finally {
      interrupt.mock.restore();
    }
    assert.equal(store.readLatestResult(workflowId).status, 'cancelled');
    assert.equal(store.readControlReceipts(workflowId).receipts.length, 0);
    const next = makeFakeOrca(takeoverRules(runId, [doneMessage({
      ...identity, id: 'msg_consumed', report: { summary: 'Finished.', evidence: ['a:1'], checks: [], blockers: [] },
    })]), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_resume' } });
    t.after(next.cleanup);
    for (let i = 0; i < 2; i += 1) {
      const resumed = await runCoordinator({ workflowId, home: temp.home, env: next.env, takeover: true });
      assert.equal(resumed.status, 'cancelled');
      assert.equal(resumed.result.version, version);
      assert.equal(resumed.result.steps.b.status, 'cancelled');
      assert.deepEqual(store.readControlReceipts(workflowId).receipts.map(({ requestId, outcome }) => [requestId, outcome]), [['req_crash_stop', 'applied']]);
    }
    assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'settled').length, version);
    assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'settlement_recovered').length, 1);
    assert.equal(next.readCalls().length, 0);
  });
}

test('fix3 exhausted inbox reads leave active work recoverable without dispatching successors', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const runId = 'run_inbox_down';
  const { store, workflowId } = initWorkflow(temp.home, temp.home, {
    version: 1,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' },
      { id: 'b', agent: 'antigravity', task: 'Do not dispatch.', access: 'read', accept: 'report', dependsOn: ['a'] },
    ],
  });
  const identity = { runId, stepId: 'a', attempt: 1, dispatchId: 'ctx_down', taskId: 'task_down' };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', ...identity, payload: { terminal: 'term_ctx_down' } });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'inbox'], exitCode: 1 },
    ...takeoverRules(runId),
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_down' } });
  t.after(fake.cleanup);
  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'unknown');
  assert.equal(store.readLatestResult(workflowId), null);
  assert.equal(store.readEvents(workflowId).events.at(-1).type, 'takeover_failed');
  const calls = fake.readCalls().map(({ argv }) => argv[1]);
  assert.equal(calls.filter((call) => call === 'inbox').length, 3);
  assert.equal(calls.includes('worker-start') || calls.includes('check'), false);
});

test('fix3 restores applied control receipts even when the snapshot already includes the transitions', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const runId = 'run_controls';
  const { store, workflowId } = initWorkflow(temp.home, temp.home, {
    version: 1,
    steps: [{ id: 'a', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });
  const identity = { runId, stepId: 'a', attempt: 1, dispatchId: 'ctx_controls', taskId: 'task_controls' };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_initial' } });
  store.appendEvent(workflowId, { type: 'dispatched', ...identity, payload: { terminal: 'term_ctx_controls' } });
  for (const [action, type] of [['reply', 'question_replied'], ['resume', 'resumed']]) {
    const requestId = `req_${action}`;
    store.appendControlRequest(workflowId, { requestId, action, stepId: 'a', expectedAttempt: 1 });
    store.appendEvent(workflowId, { type, ...identity, requestId, payload: {} });
  }
  store.writeSnapshot(workflowId, {
    status: 'running', runId, coordinatorTerminal: 'term_initial', paused: false,
    steps: { a: { ...identity, terminal: 'term_ctx_controls', status: 'running' } },
  });
  const fake = makeFakeOrca(takeoverRules(runId, [doneMessage({
    ...identity, id: 'msg_controls', report: { summary: 'Finished.', evidence: ['a:1'], checks: [], blockers: [] },
  })]), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_controls' } });
  t.after(fake.cleanup);
  assert.equal((await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true })).status, 'succeeded');
  assert.deepEqual(store.readControlReceipts(workflowId).receipts.map(({ requestId, outcome }) => [requestId, outcome]), [['req_reply', 'applied'], ['req_resume', 'applied']]);
  assert.equal(fake.readCalls().some(({ argv }) => argv[1] === 'reply'), false);
});

for (const mode of ['stop', 'skip', 'wrong attempt', 'dispatched lock', 'unresolved intent']) {
  test(`fix4 ${mode}: only a writer lock acquired before intent is released`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspaceRoot = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspaceRoot, {
      version: 1, steps: [{ id: 'w', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['a.txt'], accept: 'review' }],
    });
    const runId = 'run_no_intent';
    const locks = createWriteLockManager(temp.home);
    assert.equal(locks.acquire({ workspaceRoot, workflowId, stepId: 'w', attempt: mode === 'wrong attempt' ? 2 : 1, paths: ['a.txt'], owner: 'test' }).ok, true);
    if (mode === 'dispatched lock') {
      locks.updateDispatch({ workspaceRoot, workflowId, stepId: 'w', dispatchId: 'ctx_bound' });
    }
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId } });
    if (mode === 'unresolved intent') {
      const intent = store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 'w', attempt: 1 });
      const unresolved = store.appendEvent(workflowId, { type: 'intent_unresolved', runId, stepId: 'w', attempt: 1, payload: { intentSeq: intent.seq } });
      store.writeSnapshot(workflowId, { status: 'running', runId, lastSeq: unresolved.seq, steps: { w: { attempt: 0, status: 'pending' } } });
    }
    const stop = mode === 'stop';
    store.appendControlRequest(workflowId, stop
      ? { requestId: 'req_no_intent', action: 'stop', params: { stopScope: { lastSeq: 2, active: [] } } }
      : { requestId: 'req_no_intent', action: 'skip', stepId: 'w', expectedAttempt: 0 });
    const fake = makeFakeOrca([
      ...takeoverRules(runId),
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_resume' } });
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.result.steps.w.status, stop ? 'cancelled' : 'skipped');
    assert.equal(locks.list({ workspaceRoot }).length, stop || mode === 'skip' ? 0 : 1);
    assert.equal(out.result.pendingCleanup.length, stop || mode === 'skip' ? 0 : 1);
    assert.equal(fake.readCalls().some(({ argv }) => ['worker-start', 'worker-stop'].includes(argv[1])), false);
  });
}

for (const { ended = false, recordedTerminal = 'term_skip_writer', ...evidence } of [
  { ended: true, liveness: 'exited', terminalState: 'released', observation: { exactWorker: false },
    terminalResource: { ownerDispatchId: 'ctx_skip_writer', ownershipState: 'released', releaseState: 'released' } },
  { terminalResource: { ownerDispatchId: 'ctx_other', ownershipState: 'owned' } },
  { terminalResource: { ownerDispatchId: 'ctx_skip_writer', ownershipState: 'borrowed' } },
  {
    dispatch: { id: 'ctx_skip_writer', runId: 'run_skip_writer', taskId: 'task_skip_writer', assigneeHandle: 'term_skip_writer' },
    worker: { dispatchId: 'ctx_skip_writer', agentTerminalHandle: 'term_skip_writer', owned: true },
    terminalResource: { ownershipState: 'borrowed' },
  },
  { terminalResource: { ownerDispatchId: 'ctx_skip_writer', ownershipState: 'released' } },
  { terminalResource: { releaseState: 'retained' } },
  { terminalState: 'retained' },
  { owned: false },
  { observation: { exactWorker: false } },
  { observation: undefined },
  { terminal: 'term_wrong' },
  { recordedTerminal: null },
  { window: 'released' },
  { taskId: 'task_wrong' },
  { runId: 'run_wrong' },
  { liveness: 'unverifiable' },
  { terminalState: 'released' },
  { worker: { dispatchId: 'ctx_other' } },
]) {
  test(`fix4 running skip does not call worker-stop: ${JSON.stringify({ recordedTerminal, ...evidence })}`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspaceRoot = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspaceRoot, {
      version: 1, steps: [{ id: 'w', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['a.txt'], accept: 'review' }],
    });
    const runId = 'run_skip_writer';
    const dispatchId = 'ctx_skip_writer';
    const taskId = 'task_skip_writer';
    const terminal = 'term_skip_writer';
    const locks = createWriteLockManager(temp.home);
    assert.equal(locks.acquire({ workspaceRoot, workflowId, stepId: 'w', attempt: 1, paths: ['a.txt'], owner: 'test' }).ok, true);
    locks.updateDispatch({ workspaceRoot, workflowId, stepId: 'w', dispatchId });
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId } });
    store.writeSnapshot(workflowId, {
      status: 'running', runId, steps: { w: { attempt: 1, status: 'running', taskId, dispatchId, terminal: recordedTerminal, lockHeld: true } },
    });
    store.appendControlRequest(workflowId, { requestId: 'req_skip_writer', action: 'skip', stepId: 'w', expectedAttempt: 1 });
    const fake = makeFakeOrca([
      ...takeoverRules(runId),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: {
        runId, dispatchId, taskId, terminal, state: 'running', liveness: 'alive', terminalState: 'active', workspace: 'ws_1::ws',
        observation: { exactWorker: true }, ...evidence,
      } } },
      { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: {
        dispatchId, state: 'stopped', processAction: 'closed_agent_terminal',
      } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coordinator' } });
    t.after(fake.cleanup);
    const run = runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    await waitForCondition(() => store.readControlReceipts(workflowId).receipts.find(({ requestId }) => requestId === 'req_skip_writer'), 'skip receipt');
    if (!ended) {
      store.appendControlRequest(workflowId, { requestId: 'req_stop_writer', action: 'stop', params: {} });
    }
    const out = await run;
    assert.equal(fake.readCalls().filter(({ argv }) => argv[1] === 'worker-stop').length, 0);
    assert.equal(store.readControlReceipts(workflowId).receipts[0].outcome, ended ? 'applied' : 'rejected');
    assert.equal(locks.list({ workspaceRoot }).length, ended ? 0 : 1);
    assert.deepEqual(out.result.pendingCleanup.map((entry) => entry.dispatchId), ended ? [] : [dispatchId]);
  });
}

for (const scenario of ['stop mismatch', 'stop proven', 'skip then exit', 'stop borrowed']) {
  test(`fix3 writer ${scenario} at acceptance`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspaceRoot = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const plan = { version: 1, steps: [{ id: 'w', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['a.txt'], accept: 'review' }] };
    const { store, workflowId } = initWorkflow(temp.home, workspaceRoot, plan);
    const runId = 'run_writer';
    const dispatchId = 'ctx_writer';
    const taskId = 'task_writer';
    const locks = createWriteLockManager(temp.home);
    assert.equal(locks.acquire({ workspaceRoot, workflowId, stepId: 'w', attempt: 1, paths: ['a.txt'], owner: 'test' }).ok, true);
    locks.updateDispatch({ workspaceRoot, workflowId, stepId: 'w', dispatchId });
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId } });
    store.writeSnapshot(workflowId, {
      status: 'awaiting_acceptance', runId, coordinatorTerminal: 'term_old',
      steps: { w: { attempt: 1, status: 'awaiting_acceptance', taskId, dispatchId, terminal: 'term_ctx_writer', lockHeld: true } },
    });
    const skip = scenario.startsWith('skip');
    const proven = scenario === 'stop proven';
    const borrowed = scenario === 'stop borrowed';
    store.appendControlRequest(workflowId, { requestId: 'req_writer', action: skip ? 'skip' : 'stop', stepId: 'w', expectedAttempt: 1 });
    const workerShow = (liveness, terminalState) => ({
      match: ['orchestration', 'worker-show'], matchContains: [dispatchId], stdout: { ok: true, result: {
        runId, dispatchId, taskId, state: 'succeeded', stage: 'settled', liveness, terminalState, terminal: 'term_ctx_writer', workspace: 'ws_1::ws',
        observation: { exactWorker: liveness === 'alive' }, ...(borrowed && liveness === 'alive' ? { borrowed: true } : {}),
      } },
    });
    const fake = makeFakeOrca([
      ...takeoverRules(runId),
      workerShow('alive', 'active'),
      { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: {
        dispatchId: proven ? dispatchId : 'ctx_other', state: 'stopped', processAction: 'closed_agent_terminal',
      } } },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_writer' } });
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, skip ? 'failed' : proven ? 'cancelled' : 'unknown');
    assert.equal(out.result.steps.w.status, skip ? 'skipped' : proven ? 'cancelled' : 'awaiting_acceptance');
    assert.deepEqual(out.result.pendingCleanup.map((entry) => entry.dispatchId), proven ? [] : [dispatchId]);
    assert.equal(locks.list({ workspaceRoot }).length, proven ? 0 : 1);
    assert.equal(store.readControlReceipts(workflowId).receipts[0].outcome, 'applied');
    if (borrowed || proven || scenario === 'stop mismatch') {
      const calls = fake.readCalls();
      const showAt = calls.findIndex(({ argv }) => argv[1] === 'worker-show' && argv.includes('--full'));
      const stopAt = calls.findIndex(({ argv }) => argv[1] === 'worker-stop');
      assert.ok(showAt >= 0);
      assert.equal(borrowed ? stopAt === -1 : stopAt > showAt, true);
    }
    if (scenario === 'skip then exit') {
      const fresh = initWorkflow(temp.home, workspaceRoot, plan);
      const successorRun = 'run_successor';
      const successor = makeFakeOrca([
        ...bindRules(successorRun),
        workerShow('exited', 'released'),
        workerStartRule(successorRun, 'ctx_successor', 'task_successor'),
        { match: ['orchestration', 'worker-show'], matchContains: ['ctx_successor', '--full'], stdout: { ok: true, result: {
          runId: successorRun, dispatchId: 'ctx_successor', taskId: 'task_successor', terminal: 'term_ctx_successor',
          state: 'running', liveness: 'alive', terminalState: 'active', observation: { exactWorker: true }, workspace: 'ws_1::ws',
        } } },
        { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_successor', state: 'stopped', processAction: 'closed_agent_terminal' } } },
        { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [doneMessage({
          runId: successorRun, dispatchId: 'ctx_successor', taskId: 'task_successor', id: 'msg_successor',
          report: { summary: 'Finished.', evidence: ['a.txt:1'], checks: [], blockers: [] },
        })] } } },
      ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_successor' } });
      t.after(successor.cleanup);
      const run = runCoordinator({ workflowId: fresh.workflowId, home: temp.home, env: successor.env });
      await waitForCondition(() => successor.readCalls().some(({ argv }) => argv[1] === 'worker-show'), 'old writer checked');
      await waitForCondition(() => successor.readCalls().some(({ argv }) => argv[1] === 'worker-start') || store.readSnapshot(fresh.workflowId)?.steps.w.reason?.includes('write lock'), 'reclaim decided');
      const release = successor.readCalls().some(({ argv }) => argv[1] === 'worker-start');
      store.appendControlRequest(fresh.workflowId, { requestId: 'req_final_stop', action: 'stop', params: {} });
      assert.equal((await run).status, 'cancelled');
      assert.equal(release, true);
      assert.equal(locks.list({ workspaceRoot }).some((lock) => lock.workflowId === workflowId), false);
    }
  });
}

test('retained AGY worker cleanup releases confirmed finished worker, unblocks next workflow, and stays fail-closed', async (t) => {
  const baseEndedRetained = {
    dispatchId: 'ctx_ret_1',
    taskId: 'task_ret_1',
    runId: 'run_ret_1',
    terminal: 'term_ret_1',
    workspace: 'ws::1',
    state: 'failed',
    liveness: 'exited',
    terminalState: 'retained',
    owned: true,
    retained: true,
    keptOpen: true,
    observation: { exactWorker: true },
  };
  assert.equal(isWorkerProvenEnded(baseEndedRetained), false);
  assert.equal(canReleaseRetainedWorker(baseEndedRetained), true);
  assert.equal(canReleaseRetainedWorker({ ...baseEndedRetained, state: 'completed' }), true);
  assert.equal(canReleaseRetainedWorker({ ...baseEndedRetained, state: 'succeeded' }), true);
  assert.equal(canReleaseRetainedWorker({ ...baseEndedRetained, terminalState: 'reclaimable' }), true);
  assert.equal(canReleaseRetainedWorker({ ...baseEndedRetained, terminalState: undefined }), true);
  for (const [label, override] of [
    ['alive', { liveness: 'alive' }],
    ['unverifiable', { liveness: 'unverifiable' }],
    ['unknown liveness', { liveness: 'unknown' }],
    ['running state', { state: 'running' }],
    ['unowned', { owned: false }],
    ['borrowed', { borrowed: true }],
    ['ownership transferred', { reason: 'ownership_transferred' }],
    ['inexact worker', { observation: { exactWorker: false } }],
    ['active terminalState', { terminalState: 'active' }],
    ['unknown release', { terminalState: 'release_unknown' }],
    ['open window', { window: 'open' }],
    ['not retained', { retained: false, keptOpen: false, terminalState: 'reclaimable' }],
    ['contradictory released', { terminalState: 'released' }],
  ]) {
    assert.equal(canReleaseRetainedWorker({ ...baseEndedRetained, ...override }), false, label);
  }

  const temp = makeTempHome();
  t.after(temp.cleanup);
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const gateCmd = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
  const agyPlan = {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/target.js'],
      accept: 'report',
      gate: { command: gateCmd },
    }],
  };

  // Scenario 1: prior failed workflow left retained worker + pendingCleanup + write lock.
  const prev = initWorkflow(temp.home, ws, agyPlan);
  locks.acquire({
    workflowId: prev.workflowId,
    stepId: 'edit',
    attempt: 2,
    dispatchId: 'ctx_ret_1',
    workspaceRoot: ws,
    paths: ['src/target.js'],
    owner: 'old-coordinator',
  });
  prev.store.appendEvent(prev.workflowId, { type: 'run_bound', runId: 'run_ret_1', payload: { runId: 'run_ret_1' } });
  prev.store.appendEvent(prev.workflowId, {
    type: 'dispatched', runId: 'run_ret_1', stepId: 'edit', attempt: 1,
    taskId: 'task_ret_1', dispatchId: 'ctx_ret_0', agent: 'antigravity',
    payload: { dispatchId: 'ctx_ret_0', taskId: 'task_ret_1', terminal: 'term_ret_1', keptOpen: true },
  });
  prev.store.appendEvent(prev.workflowId, {
    type: 'gate_fix_dispatched', runId: 'run_ret_1', stepId: 'edit', attempt: 2,
    taskId: 'task_ret_1', dispatchId: 'ctx_ret_1',
    payload: { mode: 'follow_up', previousDispatchId: 'ctx_ret_0', terminal: 'term_ret_1', keptOpen: false },
  });
  prev.store.writeResult(prev.workflowId, {
    status: 'failed',
    steps: { edit: { status: 'failed', attempt: 2, dispatchId: 'ctx_ret_1', taskId: 'task_ret_1', terminal: 'term_ret_1', window: 'retained', reasons: ['gate failed'] } },
    reasons: ['gate failed'],
    pendingCleanup: [{ dispatchId: 'ctx_ret_1', hint: 'orca orchestration worker-show --dispatch ctx_ret_1 --json' }],
    deliveries: [],
  });
  prev.store.appendEvent(prev.workflowId, { type: 'settled', runId: 'run_ret_1', payload: { status: 'failed', version: 1 } });
  prev.store.writeSnapshot(prev.workflowId, {
    status: 'failed',
    runId: 'run_ret_1',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      edit: {
        status: 'failed', attempt: 2, dispatchId: 'ctx_ret_1', taskId: 'task_ret_1',
        terminal: 'term_ret_1', window: 'retained', lockHeld: true, attempts: [],
      },
    },
  });

  // Fail-closed subcase: live/uncertain/retained-refusal must NOT unblock lock.
  const next = initWorkflow(temp.home, ws, agyPlan);
  const fakeBlocked = makeFakeOrca([
    ...bindRules('run_next_blocked'),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: { ...baseEndedRetained, liveness: 'alive' } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_next_blocked' } });
  t.after(fakeBlocked.cleanup);
  const blockedRun = runCoordinator({ workflowId: next.workflowId, home: temp.home, env: fakeBlocked.env });
  await waitForCondition(() => next.store.readSnapshot(next.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'blocked on live retained worker');
  assert.equal(fakeBlocked.readCalls().some((c) => c.argv[1] === 'worker-release'), false);
  assert.equal(fakeBlocked.readCalls().some((c) => c.argv[1] === 'worker-start'), false);
  next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_blocked', action: 'stop', params: {} });
  assert.equal((await blockedRun).status, 'cancelled');
  assert.equal(locks.list({ workspaceRoot: ws }).filter((l) => l.workflowId === prev.workflowId).length, 1);

  // Unblock subcase: finished retained AGY worker is released and next workflow acquires lock and succeeds.
  const next2 = initWorkflow(temp.home, ws, agyPlan);
  const fakeUnblock = makeFakeOrca([
    ...bindRules('run_next_ok'),
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_ret_1', '--full'], stdout: { ok: true, result: baseEndedRetained } },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_ret_1'], stdout: { ok: true, result: { dispatchId: 'ctx_ret_1', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } } },
    workerStartRule('run_next_ok', 'ctx_next_1', 'task_next_1'),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_next_1', runId: 'run_next_ok', dispatchId: 'ctx_next_1', taskId: 'task_next_1', report: { summary: 'Done', evidence: ['src/target.js:1'], checks: [], blockers: [] } })] } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_next_ok' } });
  t.after(fakeUnblock.cleanup);
  const out2 = await runCoordinator({ workflowId: next2.workflowId, home: temp.home, env: fakeUnblock.env });
  assert.equal(out2.status, 'succeeded');
  assert.equal(locks.list({ workspaceRoot: ws }).length, 0);
  const releaseCalls = fakeUnblock.readCalls().filter((c) => c.argv[1] === 'worker-release');
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0].argv[releaseCalls[0].argv.indexOf('--dispatch') + 1], 'ctx_ret_1');
  const prevSnap = prev.store.readSnapshot(prev.workflowId);
  assert.equal(prevSnap.steps.edit.lockHeld, false);
  assert.equal(prevSnap.steps.edit.window, 'released');
  assert.equal(prev.store.readResult(prev.workflowId, 1).pendingCleanup[0].dispatchId, 'ctx_ret_1');
  assert.ok(prev.store.readEvents(prev.workflowId).events.some((e) => e.type === 'worker_released' && e.dispatchId === 'ctx_ret_1'));

  // Scenario 2: stale cleanup race (worker-release fails, recheck confirms already released).
  const stale = initWorkflow(temp.home, ws, agyPlan);
  locks.acquire({
    workflowId: stale.workflowId, stepId: 'edit', attempt: 1, dispatchId: 'ctx_stale_1',
    workspaceRoot: ws, paths: ['src/target.js'], owner: 'old-coordinator',
  });
  stale.store.appendEvent(stale.workflowId, { type: 'run_bound', runId: 'run_stale_1', payload: { runId: 'run_stale_1' } });
  stale.store.appendEvent(stale.workflowId, { type: 'settled', runId: 'run_stale_1', payload: { status: 'failed', version: 1 } });
  stale.store.writeSnapshot(stale.workflowId, {
    status: 'failed', runId: 'run_stale_1', paused: false,
    steps: { edit: { status: 'failed', attempt: 1, dispatchId: 'ctx_stale_1', taskId: 'task_stale_1', terminal: 'term_stale_1', window: 'retained', lockHeld: true, attempts: [] } },
  });
  const afterStale = initWorkflow(temp.home, ws, agyPlan);
  const fakeStale = makeFakeOrca([
    ...bindRules('run_after_stale'),
    { match: ['orchestration', 'worker-show'], once: true, matchContains: ['ctx_stale_1', '--full'], stdout: { ok: true, result: { ...baseEndedRetained, dispatchId: 'ctx_stale_1', taskId: 'task_stale_1', runId: 'run_stale_1', terminal: 'term_stale_1' } } },
    { match: ['orchestration', 'worker-release'], stdout: { ok: false, error: { code: 'dispatch_gone', message: 'already released' } }, exitCode: 1 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_stale_1'], stdout: { ok: true, result: { ...baseEndedRetained, dispatchId: 'ctx_stale_1', taskId: 'task_stale_1', runId: 'run_stale_1', terminal: 'term_stale_1', terminalState: 'released', retained: false, keptOpen: false } } },
    workerStartRule('run_after_stale', 'ctx_after_stale', 'task_after_stale'),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_after_stale', runId: 'run_after_stale', dispatchId: 'ctx_after_stale', taskId: 'task_after_stale', report: { summary: 'Done', evidence: ['src/target.js:1'], checks: [], blockers: [] } })] } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_after_stale' } });
  t.after(fakeStale.cleanup);
  const outStale = await runCoordinator({ workflowId: afterStale.workflowId, home: temp.home, env: fakeStale.env });
  assert.equal(outStale.status, 'succeeded');
  assert.equal(stale.store.readSnapshot(stale.workflowId).steps.edit.lockHeld, false);
  assert.equal(stale.store.readSnapshot(stale.workflowId).steps.edit.window, 'released');

  // Scenario 3: explicit window_kept_open or non-AGY user-retained worker must NOT be released.
  const userKept = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'edit', agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['src/target.js'], accept: 'review' }],
  });
  locks.acquire({
    workflowId: userKept.workflowId, stepId: 'edit', attempt: 1, dispatchId: 'ctx_user_1',
    workspaceRoot: ws, paths: ['src/target.js'], owner: 'old-coordinator',
  });
  userKept.store.appendEvent(userKept.workflowId, { type: 'run_bound', runId: 'run_user_1', payload: { runId: 'run_user_1' } });
  userKept.store.appendEvent(userKept.workflowId, { type: 'settled', runId: 'run_user_1', payload: { status: 'failed', version: 1 } });
  userKept.store.writeSnapshot(userKept.workflowId, {
    status: 'failed', runId: 'run_user_1', paused: false,
    steps: { edit: { status: 'failed', attempt: 1, dispatchId: 'ctx_user_1', taskId: 'task_user_1', terminal: 'term_user_1', window: 'retained', lockHeld: true, attempts: [] } },
  });
  const afterUser = initWorkflow(temp.home, ws, agyPlan);
  const fakeUser = makeFakeOrca([
    ...bindRules('run_after_user'),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: { ...baseEndedRetained, dispatchId: 'ctx_user_1', taskId: 'task_user_1', runId: 'run_user_1', terminal: 'term_user_1' } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_after_user' } });
  t.after(fakeUser.cleanup);
  const userRun = runCoordinator({ workflowId: afterUser.workflowId, home: temp.home, env: fakeUser.env });
  await waitForCondition(() => afterUser.store.readSnapshot(afterUser.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'blocked on user-retained worker');
  assert.equal(fakeUser.readCalls().some((c) => c.argv[1] === 'worker-release'), false);
  afterUser.store.appendControlRequest(afterUser.workflowId, { requestId: 'req_stop_user', action: 'stop', params: {} });
  assert.equal((await userRun).status, 'cancelled');
  assert.equal(locks.list({ workspaceRoot: ws }).filter((l) => l.workflowId === userKept.workflowId).length, 1);

  // Scenario 4: worker-release returning state:retained or wrong dispatchId keeps lock held.
  const agyRefused = initWorkflow(temp.home, ws, agyPlan);
  locks.acquire({
    workflowId: agyRefused.workflowId, stepId: 'edit', attempt: 1, dispatchId: 'ctx_refused_1',
    workspaceRoot: ws, paths: ['src/other.js'], owner: 'old-coordinator',
  });
  agyRefused.store.appendEvent(agyRefused.workflowId, { type: 'run_bound', runId: 'run_ref_1', payload: { runId: 'run_ref_1' } });
  agyRefused.store.appendEvent(agyRefused.workflowId, { type: 'settled', runId: 'run_ref_1', payload: { status: 'failed', version: 1 } });
  agyRefused.store.writeSnapshot(agyRefused.workflowId, {
    status: 'failed', runId: 'run_ref_1', paused: false,
    steps: { edit: { status: 'failed', attempt: 1, dispatchId: 'ctx_refused_1', taskId: 'task_ref_1', terminal: 'term_ref_1', window: 'retained', lockHeld: true, attempts: [] } },
  });
  const afterRefused = initWorkflow(temp.home, ws, {
    ...agyPlan, steps: [{ ...agyPlan.steps[0], paths: ['src/other.js'] }],
  });
  const fakeRefused = makeFakeOrca([
    ...bindRules('run_after_ref'),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: { ...baseEndedRetained, dispatchId: 'ctx_refused_1', taskId: 'task_ref_1', runId: 'run_ref_1', terminal: 'term_ref_1' } } },
    { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_refused_1', state: 'retained', reason: 'ownership_transferred', processAction: 'none', archive: 'none' } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_after_ref' } });
  t.after(fakeRefused.cleanup);
  const refRun = runCoordinator({ workflowId: afterRefused.workflowId, home: temp.home, env: fakeRefused.env });
  await waitForCondition(() => afterRefused.store.readSnapshot(afterRefused.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'blocked when worker-release returns retained');
  afterRefused.store.appendControlRequest(afterRefused.workflowId, { requestId: 'req_stop_ref', action: 'stop', params: {} });
  assert.equal((await refRun).status, 'cancelled');
  assert.equal(locks.list({ workspaceRoot: ws }).filter((l) => l.workflowId === agyRefused.workflowId).length, 1);
  assert.equal(agyRefused.store.readSnapshot(agyRefused.workflowId).steps.edit.lockHeld, true);
});

test('failing AGY gated write step releases confirmed-finished retained worker during settlement with empty pendingCleanup', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const ws = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const wf = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: `${JSON.stringify(process.execPath)} -e "process.exit(2)"` },
    }],
  });
  const fake = makeFakeOrca([
    ...bindRules('run_agy_rel_settle'),
    workerStartRule('run_agy_rel_settle', 'ctx_e1', 'task_e1', { keptOpen: true }),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_e1', runId: 'run_agy_rel_settle', dispatchId: 'ctx_e1', taskId: 'task_e1', report: { summary: 'Done', evidence: ['src/app.js:1'], checks: [], blockers: [] } })] } } },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } } },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_e1', dispatchId: 'ctx_e2', taskId: 'task_e2', runId: 'run_agy_rel_settle', state: 'ready', terminal: 'term_ctx_e1', workspace: 'ws_1::ws' } } },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [{ ...doneMessage({ id: 'm_e2', runId: 'run_agy_rel_settle', dispatchId: 'ctx_e2', taskId: 'task_e2', report: { summary: 'Fixed', evidence: ['src/app.js:2'], checks: [], blockers: [] } }), from_handle: 'term_ctx_e1' }] } } },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_e2', '--full'], stdout: { ok: true, result: {
      dispatchId: 'ctx_e2', taskId: 'task_e2', runId: 'run_agy_rel_settle', terminal: 'term_ctx_e1',
      workspace: 'ws_1::ws', state: 'completed', liveness: 'exited', terminalState: 'retained',
      owned: true, retained: true, keptOpen: true, observation: { exactWorker: true },
    } } },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_e2'], stdout: { ok: true, result: {
      dispatchId: 'ctx_e2', state: 'released', processAction: 'closed_agent_terminal', archive: 'none',
    } } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rel' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId: wf.workflowId, home: temp.home, env: fake.env });
  assert.equal(out.status, 'failed');
  assert.equal(out.result.steps.edit.attempt, 2);
  assert.equal(out.result.steps.edit.gateFixes, 1);
  assert.equal(out.result.steps.edit.window, 'released');
  assert.deepEqual(out.result.pendingCleanup, []);
  assert.equal(locks.list({ workspaceRoot: ws }).length, 0);
  const snap = wf.store.readSnapshot(wf.workflowId);
  assert.equal(snap.steps.edit.lockHeld, undefined);
  assert.equal(snap.steps.edit.window, 'released');
  assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-release').length, 1);
  assert.ok(wf.store.readEvents(wf.workflowId).events.some((e) => e.type === 'worker_released' && e.dispatchId === 'ctx_e2'));
});
