import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { submitControl } from '../src/control/index.js';
import { runCoordinator, submitWorkflow } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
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
    title: 'Read README',
    steps: [
      {
        id: 'scan',
        title: 'Summarize README',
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
        match: ['terminal', 'rename'],
        stdout: { ok: true, result: { renamed: true } },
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
      'terminal rename',
      'orchestration check',
      'terminal close',
    ]);
    assert.equal(getArgValue(calls[1], '--title'), 'Read README');
    assert.equal(getArgValue(calls[7], '--terminal'), 'term_coord_1');

    const startArgv = calls[4];
    const renameArgv = calls[5];
    const checkArgv = calls[6];
    assert.equal(getArgValue(startArgv, '--run'), 'run_coord_1');
    assert.equal(getArgValue(startArgv, '--worktree'), 'current');
    assert.equal(getArgValue(startArgv, '--task-title'), 'Summarize README');
    assert.equal(startArgv.includes('--name'), false);
    assert.equal(getArgValue(renameArgv, '--terminal'), 'term_worker_1');
    assert.equal(getArgValue(renameArgv, '--title'), 'Summarize README');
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

test('worker terminal rename runs after dispatched event and failure does not fail step', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const eventsPath = path.join(temp.home, 'workflows', workflowId, 'events.jsonl');
  const observedPath = path.join(temp.home, 'rename-observed.json');
  const logPath = path.join(temp.home, 'calls.jsonl');
  const script = `
const fs = require('node:fs');
const args = process.argv.slice(1);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n', 'utf8');
const key = args.slice(0, 2).join(' ');
if (key === 'orchestration run-create' || key === 'orchestration run-current') {
  process.stdout.write(JSON.stringify({ ok: true, result: { runId: 'run_rename_1' } }));
} else if (key === 'orchestration worker-start') {
  process.stdout.write(JSON.stringify(${JSON.stringify(workerStartFixture({ runId: 'run_rename_1', dispatchId: 'ctx_rename_1', taskId: 'task_rename_1', terminal: 'term_rename_1' }))}));
} else if (key === 'terminal rename') {
  const eventsText = fs.readFileSync(${JSON.stringify(eventsPath)}, 'utf8');
  const eventTypes = eventsText.trim().split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line).type);
  fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ args, hasDispatched: eventTypes.includes('dispatched') }), 'utf8');
  process.stderr.write('rename failed');
  process.exit(1);
} else if (key === 'orchestration check') {
  process.stdout.write(JSON.stringify({ ok: true, result: { messages: [${JSON.stringify(doneMessage({ dispatchId: 'ctx_rename_1', taskId: 'task_rename_1' }))}] } }));
} else {
  process.exit(64);
}
`;
  const env = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_coord_rename',
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, '-e', script]),
  };

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env });
    assert.equal(out.status, 'succeeded');
    assert.equal(store.readSnapshot(workflowId).steps.scan.status, 'accepted');

    const observed = JSON.parse(fs.readFileSync(observedPath, 'utf8'));
    assert.equal(observed.hasDispatched, true);
    assert.equal(getArgValue(observed.args, '--terminal'), 'term_rename_1');
    assert.equal(getArgValue(observed.args, '--title'), 'Summarize README');

    const calls = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.filter((argv) => argv[1] === 'worker-start').length, 1);
    assert.equal(calls.filter((argv) => argv[0] === 'terminal' && argv[1] === 'rename').length, 1);
  } finally {
    temp.cleanup();
  }
});

function initWriteWorkflow(home, workspace, { stepId = 'edit', paths = ['src/a.js'] } = {}) {
  const validated = validatePlan({
    version: 1,
    title: 'Write workflow',
    steps: [{
      id: stepId,
      title: 'Edit file',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths,
      accept: 'review',
    }],
  });
  assert.equal(validated.ok, true);
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: { submittedAt: new Date().toISOString(), workspaceRoot: workspace, submitterTerminal: 'term_sub', host: 'cli' },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli', workspaceRoot: workspace } });
  return { store, workflowId };
}

test('bounded lock wait fails waiting step for settled or dead holder without deleting lock and leaves step retryable', async () => {
  for (const kind of ['settled', 'dead_owner']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const locks = createWriteLockManager(temp.home);
    const { store, workflowId: holderWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'hold' });
    store.writeSnapshot(holderWf, {
      status: kind === 'settled' ? 'failed' : 'running',
      runId: 'run_holder',
      coordinatorTerminal: 'term_holder_coord',
      paused: false,
      steps: { hold: { status: kind === 'settled' ? 'failed' : 'running', attempt: 1, dispatchId: 'ctx_hold', taskId: 'task_hold', terminal: 'term_hold', window: 'retained', lockHeld: true } },
    });
    if (kind === 'settled') {
      store.keepWindowOpen(holderWf, 'term_hold');
    }
    locks.acquire({ workflowId: holderWf, stepId: 'hold', attempt: 1, dispatchId: 'ctx_hold', workspaceRoot: workspace, paths: ['src/a.js'], owner: 'holder-owner' });
    locks.updateDispatch({ workflowId: holderWf, stepId: 'hold', attempt: 1, workspaceRoot: workspace, dispatchId: 'ctx_hold', owner: 'holder-owner' });

    const { workflowId: waiterWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'wait' });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_wait' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_wait' } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: false, error: { code: 'unavailable', message: 'busy' } }, exitCode: 1 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_wait_coord' } });

    try {
      const out = await runCoordinator({ workflowId: waiterWf, home: temp.home, env: fake.env, lockWaitTimeoutMs: 120 });
      assert.equal(out.status, 'failed', kind);
      const step = out.result.steps.wait;
      assert.equal(step.status, 'failed', kind);
      assert.equal(step.attempt, 0, kind);
      assert.equal(step.dispatchId, null, kind);
      const reason = step.reasons.join(' ');
      assert.ok(reason.includes(holderWf), kind);
      assert.ok(reason.includes('hold'), kind);
      assert.match(reason, new RegExp(`inspect\\s+${holderWf}\\s+hold\\s+--json`), kind);
      assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-start'), false, kind);
      assert.equal(locks.list({ workspaceRoot: workspace }).length, 1, kind);
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('bounded lock wait never times out for a live running holder', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const { store, workflowId: holderWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'hold' });
  store.writeSnapshot(holderWf, {
    status: 'running',
    runId: 'run_live',
    coordinatorTerminal: 'term_live_coord',
    paused: false,
    steps: { hold: { status: 'running', attempt: 1, dispatchId: 'ctx_live', taskId: 'task_live', terminal: 'term_live', window: 'open', lockHeld: true } },
  });
  const holderToken = store.acquireOwnership(holderWf, { owner: 'live-owner', pid: process.pid, terminal: 'term_live_coord' });
  locks.acquire({ workflowId: holderWf, stepId: 'hold', attempt: 1, dispatchId: 'ctx_live', workspaceRoot: workspace, paths: ['src/a.js'], owner: 'live-owner' });

  const { workflowId: waiterWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'wait' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_wait_live' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_wait_live' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_wait_live_coord' } });

  try {
    const running = runCoordinator({ workflowId: waiterWf, home: temp.home, env: fake.env, lockWaitTimeoutMs: 100 });
    await sleep(320);
    const snap = store.readSnapshot(waiterWf);
    assert.equal(snap.status, 'running');
    assert.equal(snap.steps.wait.status, 'pending');
    await submitControl({ store, workflowId: waiterWf, action: 'stop' });
    const out = await running;
    assert.equal(out.status, 'cancelled');
    assert.equal(locks.list({ workspaceRoot: workspace }).length, 1);
  } finally {
    store.releaseOwnership(holderWf, holderToken);
    fake.cleanup();
    temp.cleanup();
  }
});

test('bounded lock wait excludes paused time and resets when holder changes', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const { store, workflowId: holderA } = initWriteWorkflow(temp.home, workspace, { stepId: 'holdA' });
  const { workflowId: holderB } = initWriteWorkflow(temp.home, workspace, { stepId: 'holdB' });
  for (const [id, stepId] of [[holderA, 'holdA'], [holderB, 'holdB']]) {
    store.writeSnapshot(id, {
      status: 'failed',
      runId: `run_${stepId}`,
      coordinatorTerminal: `term_${stepId}`,
      paused: false,
      steps: { [stepId]: { status: 'failed', attempt: 1, dispatchId: `ctx_${stepId}`, taskId: `task_${stepId}`, terminal: `term_${stepId}`, window: 'retained', lockHeld: true } },
    });
    store.keepWindowOpen(id, `term_${stepId}`);
  }
  locks.acquire({ workflowId: holderA, stepId: 'holdA', attempt: 1, dispatchId: 'ctx_holdA', workspaceRoot: workspace, paths: ['src/a.js'], owner: 'owner-a' });
  const { workflowId: waiterWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'wait' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_wait_pause' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_wait_pause' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_wait_pause' } });

  try {
    const running = runCoordinator({ workflowId: waiterWf, home: temp.home, env: fake.env, lockWaitTimeoutMs: 400 });
    await waitForStepStatus(store, waiterWf, 'wait', 'pending');
    await sleep(100);
    await submitControl({ store, workflowId: waiterWf, action: 'pause' });
    await sleep(500);
    assert.equal(store.readSnapshot(waiterWf).status, 'paused');
    await submitControl({ store, workflowId: waiterWf, action: 'resume' });
    await sleep(120);
    assert.equal(store.readSnapshot(waiterWf).steps.wait.status, 'pending');
    locks.release({ workflowId: holderA, stepId: 'holdA', workspaceRoot: workspace });
    locks.acquire({ workflowId: holderB, stepId: 'holdB', attempt: 1, dispatchId: 'ctx_holdB', workspaceRoot: workspace, paths: ['src/a.js'], owner: 'owner-b' });
    await sleep(250);
    assert.equal(store.readSnapshot(waiterWf).steps.wait.status, 'pending');
    const out = await running;
    assert.equal(out.status, 'failed');
    assert.ok(out.result.steps.wait.reasons.join(' ').includes(holderB));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('Orca restart check errors longer than three checks recover with first and recovered journal events', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const restartStderr = 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_rst_ok' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rst_ok' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_rst_ok', dispatchId: 'ctx_rst_ok' }), exitCode: 0 },
    { match: ['orchestration', 'check'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'check'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'check'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'check'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [doneMessage({ dispatchId: 'ctx_rst_ok' })] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rst_ok' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, orcaOutageTimeoutMs: 5000, orcaOutageInitialDelayMs: 50 });
    assert.equal(out.status, 'succeeded');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'check').length, 5);
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((e) => e.type === 'check_error').length, 1);
    assert.equal(events.filter((e) => e.type === 'check_recovered').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('Orca restart outage beyond limit settles unknown and records start and timeout events only', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const restartStderr = 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_rst_to' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rst_to' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_rst_to', dispatchId: 'ctx_rst_to' }), exitCode: 0 },
    { match: ['orchestration', 'check'], stderr: restartStderr, exitCode: 1 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rst_to' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, orcaOutageTimeoutMs: 300, orcaOutageInitialDelayMs: 50 });
    assert.equal(out.status, 'unknown');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);
    assert.ok(fake.readCalls().filter((c) => c.argv[1] === 'check').length >= 2);
    const checkErrors = store.readEvents(workflowId).events.filter((e) => e.type === 'check_error');
    assert.equal(checkErrors.length, 2);
    assert.equal(checkErrors[0].payload.phase, 'started');
    assert.equal(checkErrors[1].payload.phase, 'timeout');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('Orca restart outage does not dispatch a step that becomes ready before Orca recovers', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);
  const { store, workflowId: holderWf } = initWriteWorkflow(temp.home, workspace, { stepId: 'hold' });
  store.writeSnapshot(holderWf, {
    status: 'running',
    runId: 'run_hold',
    coordinatorTerminal: 'term_hold_coord',
    paused: false,
    steps: { hold: { status: 'running', attempt: 1, dispatchId: 'ctx_hold', taskId: 'task_hold', terminal: 'term_hold', window: 'open', lockHeld: true } },
  });
  const holderToken = store.acquireOwnership(holderWf, { owner: 'hold-owner', pid: process.pid, terminal: 'term_hold_coord' });
  const holderLock = { workflowId: holderWf, stepId: 'hold', attempt: 1, dispatchId: 'ctx_hold', workspaceRoot: workspace, owner: 'hold-owner' };
  locks.acquire({ ...holderLock, paths: ['src/a.js'] });

  const validated = validatePlan({
    version: 1,
    title: 'Outage workflow',
    maxParallel: 2,
    steps: [
      { id: 'scan', title: 'Scan', agent: 'antigravity', task: 'Scan.', access: 'read', accept: 'report' },
      { id: 'edit', title: 'Edit', agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['src/a.js'], accept: 'review' },
    ],
  });
  assert.equal(validated.ok, true);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: { submittedAt: new Date().toISOString(), workspaceRoot: workspace, submitterTerminal: 'term_sub', host: 'cli' },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli', workspaceRoot: workspace } });
  const restartStderr = 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_rst_ready' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rst_ready' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], once: true, stdout: workerStartFixture({ runId: 'run_rst_ready', dispatchId: 'ctx_rst_ready' }), exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'check'], stderr: restartStderr, exitCode: 1 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rst_ready' } });

  try {
    const running = runCoordinator({ workflowId, home: temp.home, env: fake.env, orcaOutageTimeoutMs: 3000, orcaOutageInitialDelayMs: 50 });
    const deadline = Date.now() + 10000;
    while (!store.readEvents(workflowId).events.some((e) => e.type === 'check_error')) {
      assert.ok(Date.now() < deadline);
      await sleep(20);
    }
    assert.equal(locks.release(holderLock).released, true);
    const out = await running;
    assert.equal(out.status, 'unknown');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'check_error').at(-1).payload.phase, 'timeout');
    assert.equal(out.result.steps.edit.attempt, 0);
  } finally {
    store.releaseOwnership(holderWf, holderToken);
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop request is handled during Orca restart outage wait', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initReadWorkflow(temp.home, workspace);
  const restartStderr = 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_rst_stop' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rst_stop' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: workerStartFixture({ runId: 'run_rst_stop', dispatchId: 'ctx_rst_stop' }), exitCode: 0 },
    { match: ['orchestration', 'check'], stderr: restartStderr, exitCode: 1 },
    { match: ['orchestration', 'worker-show'], stderr: restartStderr, exitCode: 1 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rst_stop' } });

  try {
    const startedAt = Date.now();
    const running = runCoordinator({ workflowId, home: temp.home, env: fake.env, orcaOutageTimeoutMs: 60000 });
    await waitForStepStatus(store, workflowId, 'scan', 'running');
    await sleep(100);
    await submitControl({ store, workflowId, action: 'stop' });
    const out = await running;
    assert.ok(Date.now() - startedAt < 5000);
    assert.equal(out.status, 'unknown');
    assert.ok(store.readControlReceipts(workflowId).receipts.some((r) => r.action === 'stop'));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
