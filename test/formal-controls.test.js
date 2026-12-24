import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function initWorkflow(home, workspaceRoot, planInput) {
  const withTitles = {
    title: 'Formal controls test',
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
      reason: null,
      verdict: null,
      summary: null,
      evidence: [],
      checks: [],
      window: 'unknown',
      attempts: [],
      terminal: null,
      question: null,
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
  return { store, workflowId, wfDir: path.join(home, 'workflows', workflowId) };
}

function makeStartHookOrca(home, scenario) {
  const scriptPath = path.join(home, 'controls-fake-orca.mjs');
  const statePath = path.join(home, `controls-state-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(statePath, JSON.stringify(scenario, null, 2), 'utf8');
  if (!fs.existsSync(scriptPath)) {
    fs.writeFileSync(
      scriptPath,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const argv = process.argv.slice(2);',
        'const statePath = process.env.FC_ORCA_STATE;',
        'const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };',
        'const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };',
        'const ok = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));',
        'const fail = (code, message) => { process.stdout.write(JSON.stringify({ ok: false, error: { code, message } })); process.exitCode = 1; };',
        'const state = readJson(statePath, {});',
        'const cmd = argv.slice(0, 2).join(" ");',
        'if (cmd === "orchestration run-create" || cmd === "orchestration run-current" || cmd === "orchestration run-use") {',
        '  ok({ runId: state.runId, coordinatorHandle: state.coordinatorHandle ?? "term_coord" });',
        '} else if (cmd === "orchestration worker-start") {',
        '  const startsPath = statePath + ".starts.json";',
        '  const starts = readJson(startsPath, []);',
        '  const specFile = flag("--spec-file");',
        '  const match = specFile ? /^(.+)-([0-9]+)\\.md$/.exec(path.basename(specFile)) : null;',
        '  const stepId = match ? match[1] : `step_${starts.length + 1}`;',
        '  const attempt = match ? Number(match[2]) : starts.length + 1;',
        '  const seq = starts.length + 1;',
        '  const dispatchId = `ctx_${stepId}_${seq}`;',
        '  const taskId = `task_${stepId}_${seq}`;',
        '  const terminal = `term_${stepId}_${seq}`;',
        '  starts.push({ stepId, attempt, dispatchId, taskId, terminal });',
        '  fs.writeFileSync(startsPath, JSON.stringify(starts), "utf8");',
        '  const hook = (state.onStart ?? []).find((h) => h.stepId === stepId);',
        '  if (hook?.appendControls) {',
        '    const reqPath = path.join(state.wfDir, "control-requests.jsonl");',
        '    for (const ctrl of hook.appendControls) {',
        '      fs.appendFileSync(reqPath, JSON.stringify({ schemaVersion: 1, workflowId: state.workflowId, expectedAttempt: null, snapshotSeq: 0, params: {}, time: new Date().toISOString(), ...ctrl }) + "\\n", "utf8");',
        '    }',
        '  }',
        '  ok({ dispatchId, taskId, runId: state.runId, state: "running", agent: flag("--agent") ?? "antigravity", mode: "terminal", terminal, workspace: state.workspaceRoot });',
        '} else if (cmd === "orchestration check") {',
        '  const starts = readJson(statePath + ".starts.json", []);',
        '  const deliveredPath = statePath + ".delivered.json";',
        '  const delivered = new Set(readJson(deliveredPath, []));',
        '  const release = Boolean(state.releaseFlag && fs.existsSync(state.releaseFlag));',
        '  const messages = [];',
        '  if (release) {',
        '    for (const s of starts) {',
        '      if (delivered.has(s.dispatchId)) continue;',
        '      delivered.add(s.dispatchId);',
        '      messages.push({',
        '        id: `msg_${s.dispatchId}`,',
        '        type: "worker_done",',
        '        runId: state.runId,',
        '        from: `dispatch:${s.dispatchId}`,',
        '        to: `run:${state.runId}`,',
        '        subject: "done",',
        '        body: JSON.stringify({ summary: `done ${s.stepId}`, evidence: ["ok"], checks: [], blockers: [] }),',
        '        payload: { dispatchId: s.dispatchId, taskId: s.taskId, runId: state.runId, stepId: s.stepId, attempt: s.attempt, outcome: "succeeded" },',
        '      });',
        '    }',
        '    fs.writeFileSync(deliveredPath, JSON.stringify([...delivered]), "utf8");',
        '  }',
        '  if (messages.length === 0) {',
        '    setTimeout(() => ok({ messages }), 25);',
        '  } else {',
        '    ok({ messages });',
        '  }',
        '} else if (cmd === "orchestration worker-show") {',
        '  const dispatchId = flag("--dispatch");',
        '  const starts = readJson(statePath + ".starts.json", []);',
        '  const s = starts.find((entry) => entry.dispatchId === dispatchId);',
        '  if (!s) { fail("worker_not_found", "missing"); }',
        '  else {',
        '    const ended = (state.ended ?? []).includes(dispatchId);',
        '    ok({ dispatchId: s.dispatchId, taskId: s.taskId, runId: state.runId, terminal: s.terminal, workspace: state.workspaceRoot, state: ended ? "completed" : "running", liveness: ended ? "exited" : "running", terminalState: ended ? "released" : "open", owned: true, retained: false, keptOpen: false, observation: { exactWorker: true } });',
        '  }',
        '} else if (cmd === "orchestration worker-stop") {',
        '  const dispatchId = flag("--dispatch");',
        '  state.ended = [...new Set([...(state.ended ?? []), dispatchId])];',
        '  fs.writeFileSync(statePath, JSON.stringify(state), "utf8");',
        '  ok({ dispatchId, state: "stopped", processAction: "closed_agent_terminal" });',
        '} else if (cmd === "orchestration inbox") {',
        '  ok({ messages: [] });',
        '} else {',
        '  fail("unsupported", cmd);',
        '}',
      ].join('\n'),
      'utf8',
    );
  }
  return {
    env: {
      ...process.env,
      ORCA_TERMINAL_HANDLE: scenario.coordinatorHandle ?? 'term_coord',
      ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, scriptPath]),
      FC_ORCA_STATE: statePath,
    },
    readStarts() {
      try {
        return JSON.parse(fs.readFileSync(`${statePath}.starts.json`, 'utf8'));
      } catch {
        return [];
      }
    },
  };
}

function doneMessage({ id, runId, dispatchId, taskId, summary = 'done' }) {
  return {
    id,
    type: 'worker_done',
    runId,
    from: `dispatch:${dispatchId}`,
    to: `run:${runId}`,
    subject: 'done',
    body: JSON.stringify({ summary, evidence: ['ok'], checks: [], blockers: [] }),
    payload: { dispatchId, taskId, runId, outcome: 'succeeded' },
  };
}

test('F-V01.2: pause queued during first worker-start prevents second dispatch and resumes cleanly', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseFlag = path.join(temp.home, 'release.flag');
  const { store, workflowId, wfDir } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'p1', agent: 'antigravity', task: 'first parallel step', access: 'read', accept: 'report' },
      { id: 'p2', agent: 'antigravity', task: 'second parallel step', access: 'read', accept: 'report' },
    ],
  });
  const orca = makeStartHookOrca(temp.home, {
    runId: 'run_pause_race',
    workflowId,
    wfDir,
    workspaceRoot: workspace,
    releaseFlag,
    onStart: [
      {
        stepId: 'p1',
        appendControls: [{ requestId: 'req_pause_during_p1', action: 'pause' }],
      },
    ],
  });

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: orca.env, checkTimeoutMs: 60 });
  try {
    await waitFor(() => store.readSnapshot(workflowId)?.paused === true, 'workflow paused');
    await sleep(80);
    const eventsPaused = store.readEvents(workflowId).events;
    const pauseSeq = eventsPaused.find((e) => e.type === 'paused')?.seq ?? null;
    assert.ok(pauseSeq !== null);
    assert.equal(eventsPaused.filter((e) => e.type === 'dispatch_intent' && e.stepId === 'p2').length, 0);
    assert.equal(eventsPaused.filter((e) => e.type === 'dispatch_intent' && e.seq > pauseSeq).length, 0);
    assert.deepEqual(orca.readStarts().map((s) => s.stepId), ['p1']);
    assert.equal(store.readSnapshot(workflowId).steps.p2.status, 'pending');

    await submitControl({ store, workflowId, action: 'resume', env: orca.env, home: temp.home });
    await waitFor(() => orca.readStarts().some((s) => s.stepId === 'p2'), 'p2 started after resume');
    fs.writeFileSync(releaseFlag, 'go', 'utf8');
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(orca.readStarts().map((s) => s.stepId), ['p1', 'p2']);
  } finally {
    fs.writeFileSync(releaseFlag, 'go', 'utf8');
    try {
      await submitControl({ store, workflowId, action: 'stop', env: orca.env, home: temp.home });
    } catch {
      void 0;
    }
    await runPromise.catch(() => {});
    temp.cleanup();
  }
});

test('F-V01.2: stop queued during first worker-start prevents second dispatch and cancels workflow', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId, wfDir } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'p1', agent: 'antigravity', task: 'first parallel step', access: 'read', accept: 'report' },
      { id: 'p2', agent: 'antigravity', task: 'second parallel step', access: 'read', accept: 'report' },
    ],
  });
  const orca = makeStartHookOrca(temp.home, {
    runId: 'run_stop_race',
    workflowId,
    wfDir,
    workspaceRoot: workspace,
    onStart: [
      {
        stepId: 'p1',
        appendControls: [{ requestId: 'req_stop_during_p1', action: 'stop' }],
      },
    ],
  });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: orca.env, checkTimeoutMs: 60 });
    assert.equal(out.status, 'cancelled');
    assert.deepEqual(orca.readStarts().map((s) => s.stepId), ['p1']);
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((e) => e.type === 'dispatch_intent' && e.stepId === 'p2').length, 0);
    const receipts = store.readControlReceipts(workflowId).receipts;
    assert.equal(receipts.filter((r) => r.requestId === 'req_stop_during_p1' && r.outcome === 'applied').length, 1);
  } finally {
    temp.cleanup();
  }
});

test('F-V01.2: maxParallel dispatches both ready steps when pause and resume cancel out or no pause is queued', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseFlag = path.join(temp.home, 'release.flag');
  const { store, workflowId, wfDir } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'p1', agent: 'antigravity', task: 'first parallel step', access: 'read', accept: 'report' },
      { id: 'p2', agent: 'antigravity', task: 'second parallel step', access: 'read', accept: 'report' },
    ],
  });
  const orca = makeStartHookOrca(temp.home, {
    runId: 'run_max_parallel',
    workflowId,
    wfDir,
    workspaceRoot: workspace,
    releaseFlag,
    onStart: [
      {
        stepId: 'p1',
        appendControls: [
          { requestId: 'req_p_cancel', action: 'pause' },
          { requestId: 'req_r_cancel', action: 'resume' },
        ],
      },
    ],
  });

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: orca.env, checkTimeoutMs: 60 });
  try {
    await waitFor(
      () => store.readSnapshot(workflowId)?.steps?.p2?.status === 'running',
      'both parallel steps running',
    );
    assert.deepEqual(orca.readStarts().map((s) => s.stepId), ['p1', 'p2']);
    assert.equal(store.readSnapshot(workflowId).paused, false);
    fs.writeFileSync(releaseFlag, 'go', 'utf8');
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    fs.writeFileSync(releaseFlag, 'go', 'utf8');
    try {
      await submitControl({ store, workflowId, action: 'stop', env: orca.env, home: temp.home });
    } catch {
      void 0;
    }
    await runPromise.catch(() => {});
    temp.cleanup();
  }
});

test('FINDING-03: duplicate requestId in same batch emits one event and one receipt for pause and conflicting actions', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' }],
  });
  store.appendControlRequest(workflowId, { requestId: 'req_same', action: 'pause', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_same', action: 'pause', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_same', action: 'resume', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_stop', action: 'stop', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_stop', action: 'stop', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });

  const fake = makeFakeOrca(
    [
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_dup_batch' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_dup_batch' } }, exitCode: 0 },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_dup' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'cancelled');
    const { events } = store.readEvents(workflowId);
    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(events.filter((e) => e.type === 'paused' && e.requestId === 'req_same').length, 1);
    assert.equal(events.filter((e) => e.type === 'resumed' && e.requestId === 'req_same').length, 0);
    assert.equal(receipts.filter((r) => r.requestId === 'req_same').length, 1);
    assert.equal(receipts.find((r) => r.requestId === 'req_same').outcome, 'applied');
    assert.equal(receipts.filter((r) => r.requestId === 'req_stop').length, 1);
    assert.equal(out.result.settlement.receipts.filter((r) => r.requestId === 'req_stop').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-03: replay restoreControlReceipts uses first-wins for duplicate requestId', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' }],
  });
  const runId = 'run_dup_replay';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendControlRequest(workflowId, { requestId: 'req_dup_r', action: 'pause', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_dup_r', action: 'resume', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.appendEvent(workflowId, { type: 'paused', runId, requestId: 'req_dup_r', payload: {} });
  store.appendControlRequest(workflowId, { requestId: 'req_stop_r', action: 'stop', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
  store.writeSnapshot(workflowId, {
    status: 'paused',
    runId,
    coordinatorTerminal: 'term_old',
    paused: true,
    steps: {
      s1: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, window: 'unknown', attempts: [], terminal: null },
    },
  });

  const fake = makeFakeOrca(
    [
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'cancelled');
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((e) => e.type === 'paused' && e.requestId === 'req_dup_r').length, 1);
    const receipts = store.readControlReceipts(workflowId).receipts;
    const dupReceipts = receipts.filter((r) => r.requestId === 'req_dup_r');
    assert.equal(dupReceipts.length, 1);
    assert.equal(dupReceipts[0].action, 'pause');
    assert.equal(dupReceipts[0].outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover fails an overdue question whose snapshot predates receivedAt', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'ask', agent: 'antigravity', task: 'ask step', access: 'read', accept: 'report' }],
  });
  const runId = 'run_overdue';
  const ids = { runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1' };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', ...ids, payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'question_received', ...ids, messageId: 'q1', payload: { kind: 'question', messageId: 'q1', text: 'Old question?' } });
  store.writeSnapshot(workflowId, {
    status: 'waiting', runId, coordinatorTerminal: 'term_old', paused: false,
    steps: {
      ask: {
        status: 'waiting_human', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'open',
        lastActivityAt: new Date(Date.now() - 11 * 60000).toISOString(), question: { messageId: 'q1', text: 'Old question?' },
      },
    },
  });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], delayMs: 40, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
  const running = runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true, checkTimeoutMs: 60 });
  try {
    await waitFor(() => store.readSnapshot(workflowId).steps.ask.status === 'failed', 'overdue question failed');
    assert.equal(store.readSnapshot(workflowId).steps.ask.reason, 'No reply within 10 minutes: Old question?');
  } finally {
    if (store.readSnapshot(workflowId).steps.ask.status !== 'failed') {
      await submitControl({ store, workflowId, action: 'stop', env: fake.env, home: temp.home });
    }
    await running;
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-05: raw replies missing or invalid messageId cannot reply to a newer question and valid reply succeeds', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'ask', agent: 'antigravity', task: 'ask step', access: 'read', accept: 'report' }],
  });
  const runId = 'run_raw_reply';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'question_received', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'q2', payload: { kind: 'question', messageId: 'q2', text: 'Newer question?' } });
  const receivedAt = new Date(Date.now() - 60000).toISOString();
  const snapSeq = store.writeSnapshot(workflowId, {
    status: 'waiting',
    runId,
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      ask: { status: 'waiting_human', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'open', question: { messageId: 'q2', text: 'Newer question?', receivedAt } },
    },
  }).lastSeq;

  const badReplies = [
    { requestId: 'req_missing', params: { text: 'no messageId' } },
    { requestId: 'req_null', params: { text: 'null messageId', messageId: null } },
    { requestId: 'req_empty', params: { text: 'empty messageId', messageId: '' } },
    { requestId: 'req_blank', params: { text: 'blank messageId', messageId: '   ' } },
    { requestId: 'req_num', params: { text: 'numeric messageId', messageId: 123 } },
    { requestId: 'req_stale', params: { text: 'stale messageId', messageId: 'q1' } },
  ];
  for (const entry of badReplies) {
    store.appendControlRequest(workflowId, {
      requestId: entry.requestId,
      action: 'reply',
      stepId: 'ask',
      expectedAttempt: 1,
      snapshotSeq: snapSeq,
      params: entry.params,
    });
  }

  const fake = makeFakeOrca(
    [
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'reply'], stdout: { ok: true, result: { ok: true } }, exitCode: 0 },
      { match: ['orchestration', 'check'], delayMs: 40, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } },
  );

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true, checkTimeoutMs: 60 });
  try {
    await waitFor(() => {
      const receipts = store.readControlReceipts(workflowId).receipts;
      return badReplies.every((entry) => receipts.some((r) => r.requestId === entry.requestId));
    }, 'all malformed and stale reply receipts');

    const receipts = store.readControlReceipts(workflowId).receipts;
    for (const entry of badReplies) {
      const rec = receipts.find((r) => r.requestId === entry.requestId);
      assert.equal(rec.outcome, 'rejected', `${entry.requestId} must be rejected`);
      if (entry.requestId === 'req_stale') {
        assert.equal(rec.reason, 'stale question');
      } else {
        assert.equal(rec.reason, 'reply requires params.messageId');
      }
    }
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'reply').length, 0);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'question_replied').length, 0);
    assert.equal(store.readSnapshot(workflowId).steps.ask.status, 'waiting_human');
    assert.equal(store.readSnapshot(workflowId).steps.ask.question.messageId, 'q2');
    assert.equal(store.readSnapshot(workflowId).steps.ask.question.receivedAt, receivedAt);

    const validReply = await submitControl({
      store,
      workflowId,
      action: 'reply',
      stepId: 'ask',
      params: { text: 'valid answer for q2' },
      env: fake.env,
      home: temp.home,
    });
    await waitFor(() => {
      const rec = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === validReply.requestId);
      return rec?.outcome === 'applied';
    }, 'valid reply applied');

    const replyCalls = fake.readCalls().filter((c) => c.argv[1] === 'reply');
    assert.equal(replyCalls.length, 1);
    assert.ok(replyCalls[0].argv.includes('q2'));

    fs.writeFileSync(
      fake.scenarioPath,
      JSON.stringify([
        { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_ask_done', runId, dispatchId: 'ctx_1', taskId: 'task_1' })] } }, exitCode: 0 },
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: true }) }, exitCode: 0 },
      ], null, 2),
      'utf8',
    );
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    if (!TERMINAL_STATUSES.has(store.readSnapshot(workflowId)?.status)) {
      try {
        await submitControl({ store, workflowId, action: 'stop', env: fake.env, home: temp.home });
      } catch {
        void 0;
      }
    }
    await runPromise.catch(() => {});
    fake.cleanup();
    temp.cleanup();
  }
});
