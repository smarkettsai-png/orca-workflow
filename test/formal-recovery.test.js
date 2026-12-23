import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

function initWorkflow(home, workspaceRoot, planInput, { submitterTerminal = 'term_sub' } = {}) {
  const withTitles = {
    title: 'Formal recovery test',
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
      submitterTerminal,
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
      terminal: null,
      gate: null,
      gateFixes: 0,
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
  return { store, workflowId, plan: validated.plan };
}

function emptyStep(overrides = {}) {
  return {
    status: 'pending',
    attempt: 0,
    dispatchId: null,
    taskId: null,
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
    terminal: null,
    gate: null,
    gateFixes: 0,
    ...overrides,
  };
}

function emptyResultStep(overrides = {}) {
  return {
    status: 'pending',
    attempt: 0,
    dispatchId: null,
    taskId: null,
    verdict: null,
    reasons: [],
    summary: null,
    evidence: [],
    checks: [],
    startedAt: null,
    endedAt: null,
    window: 'unknown',
    attempts: [],
    terminal: null,
    gate: null,
    gateFixes: 0,
    ...overrides,
  };
}

function takeoverRules(runId, handle, inboxMessages = [], extra = []) {
  return [
    ...extra,
    {
      match: ['orchestration', 'run-use'],
      stdout: { ok: true, result: { runId, coordinatorHandle: handle } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'inbox'],
      stdout: { ok: true, result: { messages: inboxMessages } },
      exitCode: 0,
    },
  ];
}

function doneMessage({ id, runId, dispatchId, taskId, report }) {
  return {
    id,
    type: 'worker_done',
    runId,
    from: `term_${dispatchId}`,
    to: `run:${runId}`,
    subject: 'Done',
    body: JSON.stringify(report),
    payload: {
      taskId,
      dispatchId,
      outcome: 'succeeded',
      filesModified: [],
    },
  };
}

function seedFinalizedUnknown(store, workflowId, { runId, causeEvent, stepOverrides, resultReasons, snapshotOverride }) {
  store.appendEvent(workflowId, {
    type: 'run_bound',
    runId,
    payload: { runId, coordinatorTerminal: 'term_u1' },
  });
  store.appendEvent(workflowId, {
    type: 'dispatch_intent',
    runId,
    stepId: 's1',
    attempt: 1,
    payload: { specFile: 's1-1.md' },
  });
  const cause = store.appendEvent(workflowId, causeEvent);
  const r1 = store.writeResult(workflowId, {
    status: 'unknown',
    steps: {
      s1: {
        status: 'unknown',
        attempt: 1,
        dispatchId: null,
        taskId: null,
        reasons: resultReasons,
        evidence: [],
        ...stepOverrides,
      },
    },
    reasons: resultReasons,
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId, afterSeq: cause.seq, receipts: [] },
  });
  store.appendEvent(workflowId, {
    type: 'settled',
    runId,
    payload: { status: 'unknown', version: r1.version, reasons: resultReasons, pendingCleanup: [] },
  });
  store.writeSnapshot(workflowId, {
    status: 'unknown',
    startedAt: new Date().toISOString(),
    runId,
    coordinatorTerminal: 'term_u1',
    paused: false,
    steps: {
      s1: emptyStep({
        status: 'unknown',
        attempt: 1,
        reason: resultReasons.join('; '),
        specFile: 's1-1.md',
        ...snapshotOverride,
      }),
    },
  });
  return r1;
}

test('repeated takeover of settled unchanged non-stop unknown does not publish duplicate version', async (t) => {
  for (const kind of ['dispatch_failed', 'intent_unresolved']) {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Unk.', access: 'read', accept: 'report' }],
    });
    const runId = `run_unk_${kind}`;
    const r1 = seedFinalizedUnknown(store, workflowId, {
      runId,
      causeEvent:
        kind === 'dispatch_failed'
          ? { type: 'dispatch_failed', runId, stepId: 's1', attempt: 1, payload: { message: 'ambiguous' } }
          : { type: 'intent_unresolved', runId, stepId: 's1', attempt: 1, payload: { reason: 'ambiguous', reasons: ['ambiguous'] } },
      resultReasons: ['ambiguous'],
    });
    for (const handle of ['term_u2', 'term_u2', 'term_u3']) {
      const fake = makeFakeOrca(
        takeoverRules(runId, handle, []),
        { env: { ...temp.env, ORCA_TERMINAL_HANDLE: handle } },
      );
      t.after(fake.cleanup);
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
      assert.equal(out.status, 'unknown', kind);
      assert.equal(out.result?.version, 1, kind);
      assert.deepEqual(out.result, r1, kind);
    }
    assert.equal(store.readResult(workflowId, 2), null, kind);
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((ev) => ev.type === 'settled').length, 1, kind);
    const recovered = events.filter((ev) => ev.type === 'settlement_recovered');
    assert.deepEqual(
      recovered.map((ev) => ev.payload?.coordinatorTerminal),
      ['term_u2', 'term_u3'],
      kind,
    );
  }
});

function seedUnreachableUnknown(t, steps) {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, { version: 1, maxParallel: 2, steps });
  const runId = 'run_unreachable';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
  const cause = store.appendEvent(workflowId, {
    type: 'dispatched',
    runId,
    stepId: 's1',
    attempt: 1,
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    payload: { terminal: 'term_ctx_s1' },
  });
  const active = { status: 'running', attempt: 1, dispatchId: 'ctx_s1', taskId: 'task_s1', terminal: 'term_ctx_s1', window: 'open' };
  const of = (build) => Object.fromEntries(steps.map(({ id }) => [id, build(id === 's1' ? active : {})]));
  const r1 = store.writeResult(workflowId, {
    status: 'unknown',
    steps: of(emptyResultStep),
    reasons: ['inbox unavailable'],
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId, afterSeq: cause.seq, receipts: [] },
  });
  store.appendEvent(workflowId, {
    type: 'settled',
    runId,
    payload: { status: 'unknown', version: r1.version, reasons: ['inbox unavailable'], pendingCleanup: [] },
  });
  store.writeSnapshot(workflowId, {
    status: 'unknown',
    startedAt: new Date().toISOString(),
    runId,
    coordinatorTerminal: 'term_1',
    paused: false,
    steps: of(emptyStep),
  });
  return { temp, store, workflowId, runId, r1 };
}

const readStep = (id) => ({ id, agent: 'antigravity', task: 'Read.', access: 'read', accept: 'report' });

test('takeover that still cannot check Orca starts no worker and publishes no new result', async (t) => {
  for (const ids of [['s1'], ['s1', 's2']]) {
    const { temp, store, workflowId, runId, r1 } = seedUnreachableUnknown(t, ids.map(readStep));
    const fake = makeFakeOrca(
      takeoverRules(runId, 'term_2', [], [
        { match: ['orchestration', 'check'], stderr: 'inbox unavailable', exitCode: 1 },
      ]),
      { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
    );
    t.after(fake.cleanup);
    for (let takeover = 0; takeover < 2; takeover += 1) {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true, checkTimeoutMs: 60 });
      assert.equal(out.status, 'unknown', ids.join());
      assert.equal(out.result?.version, r1.version, ids.join());
      assert.equal(store.readSnapshot(workflowId).status, 'unknown', ids.join());
    }
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0, ids.join());
    assert.equal(store.readResult(workflowId, 2), null, ids.join());
    assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'settled').length, 1, ids.join());
  }
});

test('takeover that can check Orca again starts the ready step', async (t) => {
  const { temp, workflowId, runId, store } = seedUnreachableUnknown(t, ['s1', 's2'].map(readStep));
  const fake = makeFakeOrca(
    takeoverRules(runId, 'term_2', [], [
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ]),
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
  );
  t.after(fake.cleanup);
  await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true, checkTimeoutMs: 60 });
  const calls = fake.readCalls().map((c) => c.argv[1]);
  assert.ok(calls.indexOf('check') >= 0 && calls.indexOf('check') < calls.indexOf('worker-start'), calls.join());
  assert.ok(store.readEvents(workflowId).events.some((ev) => ev.stepId === 's2'));
});

test('repeated takeover with active step and unknown step publishes no duplicate when inbox is empty', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Running.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Unknown.', access: 'read', accept: 'report' },
    ],
  });
  const runId = 'run_unk_empty_inbox';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
  store.appendEvent(workflowId, {
    type: 'dispatched',
    runId,
    stepId: 's1',
    attempt: 1,
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    payload: { terminal: 'term_ctx_s1' },
  });
  const cause = store.appendEvent(workflowId, {
    type: 'intent_unresolved',
    runId,
    stepId: 's2',
    attempt: 1,
    payload: { reason: 'missing receipt', reasons: ['missing receipt'] },
  });
  const r1 = store.writeResult(workflowId, {
    status: 'unknown',
    steps: {
      s1: emptyResultStep({
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        terminal: 'term_ctx_s1',
        window: 'open',
      }),
      s2: emptyResultStep({
        status: 'unknown',
        attempt: 1,
        reasons: ['missing receipt'],
      }),
    },
    reasons: ['missing receipt'],
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId, afterSeq: cause.seq, receipts: [] },
  });
  store.appendEvent(workflowId, {
    type: 'settled',
    runId,
    payload: { status: 'unknown', version: r1.version, reasons: ['missing receipt'], pendingCleanup: [] },
  });
  store.writeSnapshot(workflowId, {
    status: 'unknown',
    startedAt: new Date().toISOString(),
    runId,
    coordinatorTerminal: 'term_1',
    paused: false,
    steps: {
      s1: emptyStep({
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        terminal: 'term_ctx_s1',
        window: 'open',
      }),
      s2: emptyStep({
        status: 'unknown',
        attempt: 1,
        reason: 'missing receipt',
      }),
    },
  });

  const fake = makeFakeOrca(
    takeoverRules(runId, 'term_2', []),
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
  );
  t.after(fake.cleanup);
  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'unknown');
  assert.equal(out.result?.version, 1);
  assert.deepEqual(out.result, r1);
  assert.equal(store.readResult(workflowId, 2), null);
  assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'settled').length, 1);
});

test('takeover of settled non-stop unknown preserves genuine new inbox evidence and publishes v2', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Running.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Unknown.', access: 'read', accept: 'report' },
    ],
  });
  const runId = 'run_unk_new_evidence';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
  store.appendEvent(workflowId, {
    type: 'dispatched',
    runId,
    stepId: 's1',
    attempt: 1,
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    payload: { terminal: 'term_ctx_s1' },
  });
  const cause = store.appendEvent(workflowId, {
    type: 'intent_unresolved',
    runId,
    stepId: 's2',
    attempt: 1,
    payload: { reason: 'missing receipt', reasons: ['missing receipt'] },
  });
  const r1 = store.writeResult(workflowId, {
    status: 'unknown',
    steps: {
      s1: emptyResultStep({
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        terminal: 'term_ctx_s1',
        window: 'open',
      }),
      s2: emptyResultStep({
        status: 'unknown',
        attempt: 1,
        reasons: ['missing receipt'],
      }),
    },
    reasons: ['missing receipt'],
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId, afterSeq: cause.seq, receipts: [] },
  });
  store.appendEvent(workflowId, {
    type: 'settled',
    runId,
    payload: { status: 'unknown', version: r1.version, reasons: ['missing receipt'], pendingCleanup: [] },
  });
  store.writeSnapshot(workflowId, {
    status: 'unknown',
    startedAt: new Date().toISOString(),
    runId,
    coordinatorTerminal: 'term_1',
    paused: false,
    steps: {
      s1: emptyStep({
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        terminal: 'term_ctx_s1',
        window: 'open',
      }),
      s2: emptyStep({
        status: 'unknown',
        attempt: 1,
        reason: 'missing receipt',
      }),
    },
  });

  const fake = makeFakeOrca(
    takeoverRules(runId, 'term_2', [
      doneMessage({
        id: 'msg_s1_done',
        runId,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        report: { summary: 'Fresh evidence', evidence: ['a.js:1'], checks: [], blockers: [] },
      }),
    ]),
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
  );
  t.after(fake.cleanup);
  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'unknown');
  assert.equal(out.result?.version, 2);
  assert.equal(out.result?.steps?.s1?.status, 'accepted');
  assert.equal(out.result?.steps?.s1?.summary, 'Fresh evidence');
  assert.equal(store.readResult(workflowId, 1)?.steps?.s1?.status, 'running');
});

test('takeover of settled non-stop unknown preserves stop, retry, crash recovery, and replay-changed versions', async (t) => {
  {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 'a', agent: 'antigravity', task: 'Stop me.', access: 'read', accept: 'report' }],
    });
    const runId = 'run_unk_stop';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
    const disp = store.appendEvent(workflowId, {
      type: 'dispatched',
      runId,
      stepId: 'a',
      attempt: 1,
      taskId: 'task_a',
      dispatchId: 'ctx_a',
      payload: { terminal: 'term_ctx_a' },
    });
    store.writeResult(workflowId, {
      status: 'unknown',
      steps: {
        a: emptyResultStep({ status: 'running', attempt: 1, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a', window: 'open' }),
      },
      reasons: ['transient'],
      pendingCleanup: [],
      deliveries: [],
      settlement: { runId, afterSeq: disp.seq, receipts: [] },
    });
    store.appendEvent(workflowId, { type: 'settled', runId, payload: { status: 'unknown', version: 1 } });
    store.writeSnapshot(workflowId, {
      status: 'unknown',
      runId,
      coordinatorTerminal: 'term_1',
      paused: false,
      steps: {
        a: emptyStep({ status: 'running', attempt: 1, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a', window: 'open' }),
      },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop',
      action: 'stop',
      params: { stopScope: { lastSeq: store.readSnapshot(workflowId).lastSeq, active: [{ stepId: 'a', attempt: 1, dispatchId: 'ctx_a' }] } },
    });
    const fake = makeFakeOrca(
      takeoverRules(runId, 'term_2', [], [
        {
          match: ['orchestration', 'worker-show'],
          matchContains: ['--full'],
          stdout: {
            ok: true,
            result: {
              runId,
              dispatchId: 'ctx_a',
              taskId: 'task_a',
              terminal: 'term_ctx_a',
              state: 'running',
              liveness: 'alive',
              workspace: 'ws_1::ws',
              terminalState: 'active',
              observation: { exactWorker: true },
            },
          },
        },
        {
          match: ['orchestration', 'worker-stop'],
          stdout: { ok: true, result: { dispatchId: 'ctx_a', state: 'stopped', processAction: 'closed_agent_terminal' } },
        },
      ]),
      { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
    );
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result?.version, 2);
  }

  {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Retry.', access: 'read', accept: 'report' }],
    });
    const runId = 'run_unk_retry';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
    const disp = store.appendEvent(workflowId, {
      type: 'dispatched',
      runId,
      stepId: 's1',
      attempt: 1,
      taskId: 'task_s1',
      dispatchId: 'ctx_old',
      payload: { terminal: 'term_ctx_old' },
    });
    store.writeResult(workflowId, {
      status: 'unknown',
      steps: {
        s1: emptyResultStep({ status: 'failed', attempt: 1, dispatchId: 'ctx_old', taskId: 'task_s1', terminal: 'term_ctx_old', window: 'released' }),
      },
      reasons: ['transient'],
      pendingCleanup: [],
      deliveries: [],
      settlement: { runId, afterSeq: disp.seq, receipts: [] },
    });
    store.appendEvent(workflowId, { type: 'settled', runId, payload: { status: 'unknown', version: 1 } });
    const snap = store.writeSnapshot(workflowId, {
      status: 'unknown',
      runId,
      coordinatorTerminal: 'term_1',
      paused: false,
      steps: {
        s1: emptyStep({ status: 'failed', attempt: 1, dispatchId: 'ctx_old', taskId: 'task_s1', terminal: 'term_ctx_old', window: 'released' }),
      },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_retry',
      action: 'retry',
      stepId: 's1',
      expectedAttempt: 1,
      snapshotSeq: snap.lastSeq,
      params: {},
    });
    const fake = makeFakeOrca(
      takeoverRules(runId, 'term_2', [], [
        {
          match: ['orchestration', 'worker-show'],
          matchContains: ['ctx_old'],
          stdout: {
            ok: true,
            result: {
              runId,
              dispatchId: 'ctx_old',
              taskId: 'task_s1',
              state: 'failed',
              liveness: 'exited',
              terminal: 'term_ctx_old',
              terminalState: 'released',
              workspace: 'ws_1::ws',
            },
          },
        },
        {
          match: ['orchestration', 'worker-start'],
          once: true,
          stdout: {
            ok: true,
            result: {
              runId,
              dispatchId: 'ctx_new',
              taskId: 'task_s1',
              state: 'ready',
              agent: 'antigravity',
              mode: 'terminal',
              terminal: 'term_ctx_new',
              workspace: 'ws_1::ws',
            },
          },
        },
        {
          match: ['orchestration', 'check'],
          once: true,
          stdout: {
            ok: true,
            result: {
              messages: [
                doneMessage({
                  id: 'msg_retry_ok',
                  runId,
                  dispatchId: 'ctx_new',
                  taskId: 'task_s1',
                  report: { summary: 'Retried ok', evidence: ['ok.js:1'], checks: [], blockers: [] },
                }),
              ],
            },
          },
        },
      ]),
      { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
    );
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result?.version, 2);
  }

  {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Unk.', access: 'read', accept: 'report' }],
    });
    const runId = 'run_unk_crash_rec';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
    const cause = store.appendEvent(workflowId, {
      type: 'dispatch_failed',
      runId,
      stepId: 's1',
      attempt: 1,
      payload: { message: 'ambiguous' },
    });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_1',
      paused: false,
      steps: {
        s1: emptyStep({ status: 'dispatching', attempt: 1 }),
      },
    });
    store.writeResult(workflowId, {
      status: 'unknown',
      steps: { s1: emptyResultStep({ status: 'unknown', attempt: 1, reasons: ['ambiguous'] }) },
      reasons: ['ambiguous'],
      pendingCleanup: [],
      deliveries: [],
      settlement: { runId, afterSeq: cause.seq, receipts: [] },
    });
    store.appendEvent(workflowId, {
      type: 'settled',
      runId,
      payload: { status: 'unknown', version: 1, reasons: ['ambiguous'], pendingCleanup: [] },
    });
    const fake = makeFakeOrca([], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } });
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'unknown');
    assert.equal(out.result?.version, 1);
    assert.equal(store.readSnapshot(workflowId).status, 'unknown');
    assert.equal(store.readResult(workflowId, 2), null);
  }

  {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      maxParallel: 2,
      steps: [
        { id: 's1', agent: 'antigravity', task: 'Running.', access: 'read', accept: 'report' },
        { id: 's2', agent: 'antigravity', task: 'Unknown.', access: 'read', accept: 'report' },
      ],
    });
    const runId = 'run_unk_replay_changed';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_1' } });
    store.appendEvent(workflowId, {
      type: 'dispatched',
      runId,
      stepId: 's1',
      attempt: 1,
      taskId: 'task_s1',
      dispatchId: 'ctx_s1',
      payload: { terminal: 'term_ctx_s1' },
    });
    const cause = store.appendEvent(workflowId, {
      type: 'intent_unresolved',
      runId,
      stepId: 's2',
      attempt: 1,
      payload: { reason: 'missing receipt', reasons: ['missing receipt'] },
    });
    const r1 = store.writeResult(workflowId, {
      status: 'unknown',
      steps: {
        s1: emptyResultStep({ status: 'running', attempt: 1, dispatchId: 'ctx_s1', taskId: 'task_s1', terminal: 'term_ctx_s1', window: 'open' }),
        s2: emptyResultStep({ status: 'unknown', attempt: 1, reasons: ['missing receipt'] }),
      },
      reasons: ['missing receipt'],
      pendingCleanup: [],
      deliveries: [],
      settlement: { runId, afterSeq: cause.seq, receipts: [] },
    });
    store.appendEvent(workflowId, {
      type: 'settled',
      runId,
      payload: { status: 'unknown', version: r1.version, reasons: ['missing receipt'], pendingCleanup: [] },
    });
    store.writeSnapshot(workflowId, {
      status: 'unknown',
      runId,
      coordinatorTerminal: 'term_1',
      paused: false,
      steps: {
        s1: emptyStep({ status: 'running', attempt: 1, dispatchId: 'ctx_s1', taskId: 'task_s1', terminal: 'term_ctx_s1', window: 'open' }),
        s2: emptyStep({ status: 'unknown', attempt: 1, reason: 'missing receipt' }),
      },
    });
    const replayedMsg = doneMessage({
      id: 'msg_s1_replayed',
      runId,
      dispatchId: 'ctx_s1',
      taskId: 'task_s1',
      report: { summary: 'Replayed', evidence: ['r.js:1'], checks: [], blockers: [] },
    });
    store.appendEvent(workflowId, {
      type: 'message',
      runId,
      stepId: 's1',
      attempt: 1,
      taskId: 'task_s1',
      dispatchId: 'ctx_s1',
      messageId: 'msg_s1_replayed',
      payload: replayedMsg,
    });
    store.appendEvent(workflowId, {
      type: 'step_accepted',
      runId,
      stepId: 's1',
      attempt: 1,
      taskId: 'task_s1',
      dispatchId: 'ctx_s1',
      messageId: 'msg_s1_replayed',
      payload: { verdict: 'accepted' },
    });
    const fake = makeFakeOrca(
      takeoverRules(runId, 'term_2', []),
      { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
    );
    t.after(fake.cleanup);
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'unknown');
    assert.equal(out.result?.version, 2);
    assert.equal(out.result?.steps?.s1?.status, 'accepted');
    assert.equal(out.result?.steps?.s1?.summary, 'Replayed');
  }
});

test('rejected control request on settled unchanged non-stop unknown does not publish duplicate version', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Unk.', access: 'read', accept: 'report' }],
  });
  const runId = 'run_unk_rejected_ctrl';
  const r1 = seedFinalizedUnknown(store, workflowId, {
    runId,
    causeEvent: { type: 'dispatch_failed', runId, stepId: 's1', attempt: 1, payload: { message: 'ambiguous' } },
    resultReasons: ['ambiguous'],
  });
  store.appendControlRequest(workflowId, {
    requestId: 'req_bad_accept',
    action: 'accept',
    stepId: 's1',
    expectedAttempt: 1,
    snapshotSeq: store.readSnapshot(workflowId).lastSeq,
    params: {},
  });
  const fake = makeFakeOrca(
    takeoverRules(runId, 'term_2', []),
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_2' } },
  );
  t.after(fake.cleanup);
  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'unknown');
  assert.equal(out.result?.version, 1);
  assert.deepEqual(out.result, r1);
  assert.equal(store.readResult(workflowId, 2), null);
  const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === 'req_bad_accept');
  assert.equal(receipt?.outcome, 'rejected');
});
