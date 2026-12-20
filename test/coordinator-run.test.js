import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator, submitWorkflow } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

const INSTALLED_AGENTS_OK = {
  ok: true,
  result: {
    agents: [{ id: 'antigravity', name: 'Antigravity', default: true }],
  },
};

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForStepStatus(store, workflowId, stepId, expectedStatus, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = store.readSnapshot(workflowId);
    if (snap?.steps?.[stepId]?.status === expectedStatus) {
      return snap;
    }
    await sleep(20);
  }
  throw new Error(
    `Timed out waiting for step "${stepId}" in workflow "${workflowId}" to reach "${expectedStatus}".`,
  );
}

async function waitForSettled(store, workflowId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = store.readSnapshot(workflowId);
    const owner = store.readOwnership(workflowId);
    if (snap && TERMINAL_STATES.has(snap.status) && owner === null) {
      return snap;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for workflow "${workflowId}" to settle.`);
}

function makePlan(overrides = {}) {
  return {
    version: 1,
    steps: [
      {
        id: 'scan',
        agent: 'antigravity',
        task: 'Read README and summarize.',
        access: 'read',
        accept: 'report',
        ...overrides,
      },
    ],
  };
}

function initReadWorkflow(home, workspaceRoot, { submitterTerminal = 'term_sub', stepOverrides = {} } = {}) {
  const validated = validatePlan(makePlan(stepOverrides));
  assert.equal(validated.ok, true);
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot,
      submitterTerminal,
      host: 'cli',
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    steps: {
      scan: {
        status: 'pending',
        attempt: 0,
        dispatchId: null,
        taskId: null,
        reason: null,
      },
    },
  });
  return { store, workflowId };
}

function workerStartFixture(overrides = {}) {
  return {
    ok: true,
    result: {
      dispatchId: 'ctx_worker_1',
      taskId: 'task_worker_1',
      runId: 'run_coord_1',
      state: 'ready',
      agent: 'antigravity',
      mode: 'terminal',
      terminal: 'term_worker_1',
      workspace: 'ws_1::/tmp/ws',
      ...overrides,
    },
  };
}

function doneMessage({
  id = 'msg_done_1',
  dispatchId = 'ctx_worker_1',
  taskId = 'task_worker_1',
  outcome = 'succeeded',
  body,
} = {}) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body:
      body ??
      JSON.stringify({
        summary: 'All checks passed.',
        evidence: ['README.md:1'],
        checks: [],
        blockers: [],
      }),
    payload: {
      taskId,
      dispatchId,
      outcome,
      filesModified: [],
    },
  };
}

function getArgValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) {
    return null;
  }
  return argv[index + 1];
}

test('happy path submits, spawns coordinator, verifies call order, and settles succeeded', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = path.join(temp.home, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(makePlan()), 'utf8');

  const submitterEnv = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_submitter',
  };
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: 'term_coord_1' },
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_1' } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_coord_1', objective: 'orca-workflow' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_coord_1', objective: 'orca-workflow' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture(),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 300,
        stdout: { ok: true, result: { messages: [doneMessage()] } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: submitterEnv },
  );
  const before = snapshotRepo();

  try {
    const submitted = await submitWorkflow({
      planPath,
      workspaceRoot: workspace,
      env: fake.env,
      home: temp.home,
      readyTimeoutMs: 10000,
    });
    assert.equal(submitted.status, 'running');
    assert.equal(submitted.runId, 'run_coord_1');
    assert.equal(submitted.coordinatorTerminal, 'term_coord_1');

    const store = createStore(temp.home);
    const settledSnap = await waitForSettled(store, submitted.workflowId);
    assert.equal(settledSnap.status, 'succeeded');
    assert.equal(settledSnap.steps.scan.status, 'accepted');
    assert.equal(settledSnap.steps.scan.dispatchId, 'ctx_worker_1');
    assert.equal(settledSnap.steps.scan.taskId, 'task_worker_1');

    const result = store.readLatestResult(submitted.workflowId);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.steps.scan.verdict, 'passed');
    assert.equal(result.steps.scan.summary, 'All checks passed.');
    assert.deepEqual(result.steps.scan.evidence, ['README.md:1']);
    assert.deepEqual(result.pendingCleanup, []);
    assert.deepEqual(result.deliveries, []);

    const { events } = store.readEvents(submitted.workflowId);
    const eventTypes = events.map((e) => e.type);
    const settledIdx = eventTypes.indexOf('settled');
    assert.ok(eventTypes.indexOf('run_bound') < eventTypes.indexOf('dispatch_intent'));
    assert.ok(eventTypes.indexOf('dispatch_intent') < eventTypes.indexOf('dispatched'));
    assert.ok(eventTypes.indexOf('dispatched') < eventTypes.indexOf('message'));
    assert.ok(eventTypes.indexOf('message') < settledIdx);

    const closeDeadline = Date.now() + 5000;
    while (
      !fake.readCalls().some((c) => c.argv[1] === 'close') &&
      Date.now() < closeDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const calls = fake.readCalls().map((c) => c.argv);
    const names = calls.map((argv) => argv.slice(0, 2).join(' '));
    assert.deepEqual(names, [
      'agent installed',
      'terminal create',
      'orchestration run-create',
      'orchestration run-current',
      'orchestration worker-start',
      'orchestration check',
      'terminal close',
    ]);
    assert.equal(getArgValue(calls[6], '--terminal'), 'term_coord_1');

    const startArgv = calls[4];
    const checkArgv = calls[5];
    assert.equal(getArgValue(startArgv, '--run'), 'run_coord_1');
    assert.equal(getArgValue(startArgv, '--worktree'), 'current');
    assert.equal(startArgv.includes('--name'), false);
    const specFile = getArgValue(startArgv, '--spec-file');
    assert.ok(specFile && fs.existsSync(specFile));
    assert.match(fs.readFileSync(specFile, 'utf8'), /Read README and summarize\./);
    assert.equal(getArgValue(checkArgv, '--run'), 'run_coord_1');
    assert.equal(getArgValue(checkArgv, '--terminal'), 'term_coord_1');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('worker_done with blockers settles failed and parses fenced json report', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const body = [
    'Summary text before code block.',
    '```json',
    '{"summary":"stale","evidence":["old"],"checks":[],"blockers":[]}',
    '```',
    '```json',
    JSON.stringify({
      summary: 'Blocked on access.',
      evidence: ['logs.txt:4'],
      checks: [],
      blockers: ['Missing permission'],
    }),
    '```',
  ].join('\n');

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_b1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_b1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_b1' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        stdout: { ok: true, result: { messages: [doneMessage({ body })] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_b' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');

    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'failed');
    assert.equal(snap.steps.scan.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps.scan.verdict, 'failed');
    assert.ok(result.reasons.some((r) => r.includes('Missing permission')));
    assert.equal(store.readOwnership(workflowId), null);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('message for another dispatch is ignored and audited while matching message settles', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const foreignMsg = doneMessage({ id: 'msg_other', dispatchId: 'ctx_foreign' });
  const validMsg = doneMessage({ id: 'msg_real', dispatchId: 'ctx_worker_1' });

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_m1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_m1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_m1' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        stdout: { ok: true, result: { messages: [foreignMsg, foreignMsg] } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'check'],
        stdout: { ok: true, result: { messages: [validMsg] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_m' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');

    const { events } = store.readEvents(workflowId);
    const foreignEvents = events.filter((e) => e.type === 'message' && e.messageId === 'msg_other');
    const ignoredEvents = events.filter((e) => e.type === 'message_ignored' && e.messageId === 'msg_other');
    assert.equal(foreignEvents.length, 1);
    assert.equal(ignoredEvents.length, 1);
    assert.match(ignoredEvents[0].payload.reason, /dispatchId mismatch/);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop queued before readiness settles cancelled and never calls run-create or worker-start', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  store.appendControlRequest(workflowId, {
    requestId: 'req_stop_pre',
    action: 'stop',
    stepId: null,
    expectedAttempt: null,
    snapshotSeq: 1,
  });

  const fake = makeFakeOrca([], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_pre' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'cancelled');

    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'cancelled');
    assert.equal(snap.steps.scan.status, 'cancelled');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_stop_pre');
    assert.equal(receipts[0].outcome, 'applied');
    assert.equal(receipts[0].reason, null);

    assert.equal(fake.readCalls().length, 0);
    assert.equal(store.readOwnership(workflowId), null);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop while running settles cancelled when worker-stop returns closed_agent_terminal', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_s1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_s1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_s1', dispatchId: 'ctx_stop_ok' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['--full'],
        stdout: { ok: true, result: realWorkerShow({
          runId: 'run_s1', dispatchId: 'ctx_stop_ok', taskId: 'task_worker_1',
          terminal: 'term_worker_1', ended: false,
        }) },
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 250,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_stop_ok',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_s1' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_1',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 2,
    });

    const out = await runPromise;
    assert.equal(out.status, 'cancelled');

    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'cancelled');
    assert.equal(snap.steps.scan.status, 'cancelled');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_stop_1');
    assert.equal(receipts[0].outcome, 'applied');
    assert.equal(receipts[0].reason, null);

    const stopCall = fake.readCalls().find((c) => c.argv[1] === 'worker-stop');
    assert.ok(stopCall);
    assert.equal(getArgValue(stopCall.argv, '--dispatch'), 'ctx_stop_ok');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop authorizes real worker-show not_requested terminal state', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const activeShow = realWorkerShow({
    runId: 'run_stop_not_requested', dispatchId: 'ctx_stop_not_requested', taskId: 'task_worker_1',
    terminal: 'term_worker_1', ended: false,
  });
  activeShow.terminalState = 'not_requested';
  activeShow.terminalResource.releaseState = 'not_requested';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stop_not_requested' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stop_not_requested' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_stop_not_requested', dispatchId: 'ctx_stop_not_requested' }), exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: true, result: activeShow } },
    { match: ['orchestration', 'check'], delayMs: 250, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_stop_not_requested', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_not_requested' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_not_requested', action: 'stop', stepId: null,
      expectedAttempt: null, snapshotSeq: 2,
    });
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.ok(fake.readCalls().some((call) => call.argv[1] === 'worker-stop'));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop while running settles unknown when worker-stop fails with stop_unknown', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_s2' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_s2' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_s2', dispatchId: 'ctx_stop_u' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['--full'],
        stdout: { ok: true, result: realWorkerShow({
          runId: 'run_s2', dispatchId: 'ctx_stop_u', taskId: 'task_worker_1',
          terminal: 'term_worker_1', ended: false,
        }) },
        once: true,
      },
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['--full'],
        stdout: { ok: true, result: realWorkerShow({
          runId: 'run_s2', dispatchId: 'ctx_stop_u', taskId: 'task_worker_1',
          terminal: 'term_worker_1', ended: false,
        }) },
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 250,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: false,
          error: { code: 'stop_unknown', message: 'Cannot confirm stop.' },
        },
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_s2' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_u',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 2,
    });

    const out = await runPromise;
    assert.equal(out.status, 'unknown');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.pendingCleanup, [
      {
        dispatchId: 'ctx_stop_u',
        hint: 'orca orchestration worker-show --dispatch ctx_stop_u --json',
      },
    ]);

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_stop_u');
    assert.equal(receipts[0].outcome, 'applied');
    assert.equal(receipts[0].reason, 'stop not proven');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop keeps unknown cleanup when worker-show output stays invalid and does not call worker-stop', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const invalidShow = realWorkerShow({
    runId: 'run_stop_invalid', dispatchId: 'ctx_stop_invalid', taskId: 'task_worker_1',
    terminal: 'term_worker_1', ended: false,
  });
  invalidShow.terminal = 7;
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stop_invalid' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stop_invalid' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_stop_invalid', dispatchId: 'ctx_stop_invalid' }), exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: true, result: invalidShow } },
    { match: ['orchestration', 'check'], delayMs: 250, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_invalid' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_invalid', action: 'stop', stepId: null, expectedAttempt: null,
      snapshotSeq: 2,
    });
    const out = await runPromise;
    assert.equal(out.status, 'unknown');
    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.scan.status, 'running');
    assert.deepEqual(result.steps.scan.reasons, ['stop not proven', 'Orca returned invalid or conflicting worker-show field "terminal".']);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-stop').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop merges worker-stop and second worker-show errors in order without duplicates', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stop_errors' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stop_errors' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_stop_errors', dispatchId: 'ctx_stop_errors' }), exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], once: true, stdout: { ok: true, result: realWorkerShow({ runId: 'run_stop_errors', dispatchId: 'ctx_stop_errors', taskId: 'task_worker_1', terminal: 'term_worker_1', ended: false }) } },
    { match: ['orchestration', 'check'], delayMs: 250, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-stop'], stdout: { ok: false, error: { code: 'stop_unknown', message: 'Cannot confirm stop.' } }, exitCode: 1 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: false, error: { code: 'show_unknown', message: 'Cannot confirm stop.' } }, exitCode: 1 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_errors' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_errors', action: 'stop', stepId: null, expectedAttempt: null,
      snapshotSeq: 2,
    });
    const out = await runPromise;
    assert.equal(out.status, 'unknown');
    const result = store.readLatestResult(workflowId);
    assert.deepEqual(result.steps.scan.reasons, ['stop not proven', 'Cannot confirm stop.']);
    assert.deepEqual(result.reasons, ['stop not proven', 'Cannot confirm stop.']);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-stop').length, 1);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-show').length, 2);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop accepts ended proof after an unproven worker-stop and releases the lock', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const endedShow = realWorkerShow({ runId: 'run_stop_ended', dispatchId: 'ctx_stop_ended', taskId: 'task_worker_1', terminal: 'term_worker_1', ended: true });
  endedShow.owned = true;
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stop_ended' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stop_ended' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_stop_ended', dispatchId: 'ctx_stop_ended' }), exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], once: true, stdout: { ok: true, result: realWorkerShow({ runId: 'run_stop_ended', dispatchId: 'ctx_stop_ended', taskId: 'task_worker_1', terminal: 'term_worker_1', ended: false }) } },
    { match: ['orchestration', 'check'], delayMs: 250, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_stop_ended', state: 'running', processAction: 'still_running' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: true, result: endedShow } },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_ended' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_ended', action: 'stop', stepId: null, expectedAttempt: null,
      snapshotSeq: 2,
    });
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.scan.status, 'cancelled');
    assert.equal(result.steps.scan.window, 'released');
    assert.deepEqual(result.pendingCleanup, []);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-stop').length, 1);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-show').length, 2);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('unproven stop preserves awaiting_acceptance status and write lock', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace, {
    stepOverrides: { access: 'write', paths: ['src/a.js'], accept: 'review' },
  });
  const invalidShow = realWorkerShow({
    runId: 'run_stop_waiting', dispatchId: 'ctx_stop_waiting', taskId: 'task_worker_1',
    terminal: 'term_worker_1', ended: false,
  });
  invalidShow.terminal = 7;
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stop_waiting' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stop_waiting' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_stop_waiting', dispatchId: 'ctx_stop_waiting' }), exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['--full'], stdout: { ok: true, result: invalidShow } },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ dispatchId: 'ctx_stop_waiting', taskId: 'task_worker_1' })] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], delayMs: 250, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_waiting' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waiting = await waitForStepStatus(store, workflowId, 'scan', 'awaiting_acceptance');
    assert.equal(waiting.steps.scan.lockHeld, true);
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_waiting', action: 'stop', stepId: null, expectedAttempt: null,
      snapshotSeq: waiting.lastSeq,
    });
    const out = await runPromise;
    assert.equal(out.status, 'unknown', JSON.stringify(store.readLatestResult(workflowId)));
    const result = store.readLatestResult(workflowId);
    assert.equal(store.readSnapshot(workflowId).steps.scan.lockHeld, true);
    assert.deepEqual(result.steps.scan.reasons, ['stop not proven', 'Orca returned invalid or conflicting worker-show field "terminal".']);
    assert.equal(fake.readCalls().filter((call) => call.argv[1] === 'worker-stop').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('coordinator handle equal to submitter handle settles failed and never calls run-create', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace, {
    submitterTerminal: 'term_same',
  });
  const fake = makeFakeOrca([], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_same' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(store.readSnapshot(workflowId).status, 'failed');
    assert.equal(store.readLatestResult(workflowId).status, 'failed');
    assert.equal(fake.readCalls().length, 0);
    assert.equal(store.readOwnership(workflowId), null);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerStart throw settles unknown without retry and includes worker-list hint', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_ws_err' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_ws_err' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stderr: 'dispatch lost',
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_ws' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'unknown');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.pendingCleanup, [
      { dispatchId: null, hint: 'orca orchestration worker-list --json' },
    ]);

    const startCalls = fake.readCalls().filter((c) => c.argv[1] === 'worker-start');
    assert.equal(startCalls.length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('three consecutive check OrcaError failures settle unknown', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_chk_err' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_chk_err' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_chk_err', dispatchId: 'ctx_chk' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        stderr: 'inbox unavailable',
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_chk' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'unknown');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'unknown');
    assert.ok(result.reasons.some((r) => r.includes('inbox unavailable')));

    const checkCalls = fake.readCalls().filter((c) => c.argv[1] === 'check');
    assert.equal(checkCalls.length, 3);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('runCurrent mismatch settles failed with binding mismatch', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_expected' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_other' } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_mm' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'failed');
    assert.ok(result.reasons.some((r) => r.includes('binding mismatch')));
    const startCalls = fake.readCalls().filter((c) => c.argv[1] === 'worker-start');
    assert.equal(startCalls.length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('question message marks workflow waiting and step waiting_human before final worker_done', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);

  const questionMsg = {
    id: 'msg_q1',
    type: 'question',
    subject: 'Clarify',
    body: 'Which branch?',
    payload: {
      taskId: 'task_worker_1',
      dispatchId: 'ctx_worker_1',
    },
  };

  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_q1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_q1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: workerStartFixture({ runId: 'run_q1' }),
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        stdout: { ok: true, result: { messages: [questionMsg] } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 120,
        stdout: { ok: true, result: { messages: [doneMessage()] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_q1' } },
  );

  let sawWaiting = false;
  let capturedStdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    capturedStdout += String(chunk);
    return origWrite(chunk, ...rest);
  };

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    try {
      await waitForStepStatus(store, workflowId, 'scan', 'waiting_human', 5000);
      sawWaiting = store.readSnapshot(workflowId).status === 'waiting';
    } catch {
      sawWaiting = false;
    }

    const out = await runPromise;
    assert.equal(sawWaiting, true);
    assert.equal(out.status, 'succeeded');
    assert.match(capturedStdout, /Open the worker tab/);
  } finally {
    process.stdout.write = origWrite;
    fake.cleanup();
    temp.cleanup();
  }
});
