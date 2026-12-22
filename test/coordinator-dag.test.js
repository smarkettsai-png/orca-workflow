import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function initWorkflow(home, workspaceRoot, planInput, { submitterTerminal = 'term_sub' } = {}) {
  const withTitles = {
    title: 'Coordinator DAG test',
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
      specFile: null,
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps,
  });
  return { store, workflowId, plan: validated.plan };
}

function ownedWorkerShowRule(runId, dispatchId, taskId) {
  return {
    match: ['orchestration', 'worker-show'],
    matchContains: [dispatchId, '--full'],
    stdout: { ok: true, result: {
      runId, dispatchId, taskId, terminal: 'term_' + dispatchId, state: 'running', workspace: 'ws_1::ws',
      liveness: 'alive', terminalState: 'active', observation: { exactWorker: true },
    } },
  };
}

function workerStartRule(runId, dispatchId, taskId, agent = 'antigravity', once = true) {
  return {
    match: ['orchestration', 'worker-start'],
    once,
    stdout: {
      ok: true,
      result: {
        dispatchId,
        taskId,
        runId,
        state: 'ready',
        agent,
        mode: 'terminal',
        terminal: `term_${dispatchId}`,
        workspace: 'ws_1::ws',
      },
    },
    exitCode: 0,
  };
}

function doneMessage({ id, dispatchId, taskId, report, outcome = 'succeeded' }) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: JSON.stringify(report),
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

function bindRules(runId) {
  return [
    {
      match: ['orchestration', 'run-create'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
  ];
}

test('SPEC 4.1 DAG runs config and tests in parallel, handles reverse duplicate completions, passes ordered upstream summaries, and succeeds on review accept', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const before = snapshotRepo();
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      {
        id: 'config',
        agent: 'antigravity',
        task: 'Inspect config loading order.',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'tests',
        agent: 'antigravity',
        task: 'Inspect test coverage.',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'summary',
        agent: 'antigravity',
        dependsOn: ['config', 'tests'],
        task: 'Summarize missing tests.',
        access: 'read',
        accept: 'review',
      },
    ],
  });

  const configDone = doneMessage({
    id: 'msg_config_1',
    dispatchId: 'ctx_config',
    taskId: 'task_config',
    report: {
      summary: 'CONFIG_SUMMARY_FIRST',
      evidence: ['src/config.js:1'],
      checks: [],
      blockers: [],
    },
  });
  const testsDone = doneMessage({
    id: 'msg_tests_1',
    dispatchId: 'ctx_tests',
    taskId: 'task_tests',
    report: {
      summary: 'TESTS_SUMMARY_SECOND',
      evidence: ['test/config.test.js:1'],
      checks: [],
      blockers: [],
    },
  });
  const summaryDone = doneMessage({
    id: 'msg_summary_1',
    dispatchId: 'ctx_summary',
    taskId: 'task_summary',
    report: {
      summary: 'Final gap summary.',
      evidence: ['src/config.js:1', 'test/config.test.js:1'],
      checks: [],
      blockers: [],
    },
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_spec41'),
      workerStartRule('run_spec41', 'ctx_config', 'task_config'),
      workerStartRule('run_spec41', 'ctx_tests', 'task_tests'),
      workerStartRule('run_spec41', 'ctx_summary', 'task_summary'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: { ok: true, result: { messages: [testsDone, configDone, testsDone] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: { ok: true, result: { messages: [summaryDone] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 100,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_spec41' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.summary?.status === 'awaiting_acceptance' ? snap : null;
    }, 'summary awaiting_acceptance');

    assert.equal(waitSnap.status, 'waiting');
    assert.equal(waitSnap.paused, false);
    assert.equal(waitSnap.steps.config.status, 'accepted');
    assert.equal(waitSnap.steps.tests.status, 'accepted');
    assert.equal(waitSnap.steps.summary.verdict, 'needs_review');
    assert.equal(waitSnap.steps.summary.summary, 'Final gap summary.');
    assert.ok(waitSnap.steps.summary.specFile && fs.existsSync(waitSnap.steps.summary.specFile));

    store.appendControlRequest(workflowId, {
      requestId: 'req_accept_summary',
      action: 'accept',
      stepId: 'summary',
      expectedAttempt: 1,
      snapshotSeq: waitSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.pendingCleanup, []);
    assert.deepEqual(result.deliveries, []);
    assert.equal(result.steps.config.status, 'accepted');
    assert.equal(result.steps.tests.status, 'accepted');
    assert.equal(result.steps.summary.status, 'accepted');

    const calls = fake.readCalls().map((c) => c.argv);
    const names = calls.map((argv) => argv.slice(0, 2).join(' '));
    const firstCheckIdx = names.indexOf('orchestration check');
    const startIndices = names
      .map((name, idx) => (name === 'orchestration worker-start' ? idx : -1))
      .filter((idx) => idx !== -1);
    assert.equal(startIndices.length, 3);
    assert.ok(startIndices[0] < firstCheckIdx);
    assert.ok(startIndices[1] < firstCheckIdx);
    assert.ok(startIndices[2] > firstCheckIdx);

    const summarySpecPath = getArgValue(calls[startIndices[2]], '--spec-file');
    const summarySpec = fs.readFileSync(summarySpecPath, 'utf8');
    const configPos = summarySpec.indexOf('CONFIG_SUMMARY_FIRST');
    const testsPos = summarySpec.indexOf('TESTS_SUMMARY_SECOND');
    assert.ok(configPos !== -1);
    assert.ok(testsPos !== -1);
    assert.ok(configPos < testsPos);

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_accept_summary');
    assert.equal(receipts[0].outcome, 'applied');
    const { events } = store.readEvents(workflowId);
    assert.equal(
      events.filter((e) => e.type === 'step_accepted' && e.stepId === 'config').length,
      1,
    );
    assert.equal(
      events.filter((e) => e.type === 'step_accepted' && e.stepId === 'tests').length,
      1,
    );
    assert.equal(store.readOwnership(workflowId), null);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('maxParallel 1 never has two active dispatches for independent steps', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 1,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Task A.', access: 'read', accept: 'report' },
      { id: 'b', agent: 'antigravity', task: 'Task B.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_mp1'),
      workerStartRule('run_mp1', 'ctx_a', 'task_a'),
      workerStartRule('run_mp1', 'ctx_b', 'task_b'),
      {
        match: ['orchestration', 'check'],
        once: true,
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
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
                id: 'msg_a',
                dispatchId: 'ctx_a',
                taskId: 'task_a',
                report: { summary: 'A done', evidence: ['a.txt:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_b',
                dispatchId: 'ctx_b',
                taskId: 'task_b',
                report: { summary: 'B done', evidence: ['b.txt:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_mp1' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');

    const names = fake.readCalls().map((c) => c.argv.slice(0, 2).join(' '));
    const starts = names
      .map((name, idx) => (name === 'orchestration worker-start' ? idx : -1))
      .filter((idx) => idx !== -1);
    const checks = names
      .map((name, idx) => (name === 'orchestration check' ? idx : -1))
      .filter((idx) => idx !== -1);
    assert.equal(starts.length, 2);
    assert.ok(starts[0] < checks[0]);
    assert.ok(checks[1] < starts[1]);
    assert.equal(store.readSnapshot(workflowId).status, 'succeeded');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('overlapping write step waits for first writer accept and is never active concurrently', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      {
        id: 'w1',
        agent: 'antigravity',
        task: 'Write shared file first.',
        access: 'write',
        paths: ['src/shared.js'],
        accept: 'review',
      },
      {
        id: 'w2',
        agent: 'antigravity',
        task: 'Write shared file second.',
        access: 'write',
        paths: ['src'],
        accept: 'review',
      },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_wconf'),
      workerStartRule('run_wconf', 'ctx_w1', 'task_w1'),
      workerStartRule('run_wconf', 'ctx_w2', 'task_w2'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_w1',
                dispatchId: 'ctx_w1',
                taskId: 'task_w1',
                report: { summary: 'W1 done', evidence: ['src/shared.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_w2',
                dispatchId: 'ctx_w2',
                taskId: 'task_w2',
                report: { summary: 'W2 done', evidence: ['src/shared.js:2'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_wconf' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const w1WaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.w1?.status === 'awaiting_acceptance' ? snap : null;
    }, 'w1 awaiting_acceptance');

    store.appendControlRequest(workflowId, {
      requestId: 'req_probe_while_w1_review',
      action: 'resume',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: w1WaitSnap.lastSeq,
      params: {},
    });
    await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.some((r) => r.requestId === 'req_probe_while_w1_review');
    }, 'probe receipt while w1 awaiting_acceptance');

    const heldSnap = store.readSnapshot(workflowId);
    assert.equal(heldSnap.status, 'waiting');
    assert.equal(heldSnap.steps.w2.status, 'pending');
    assert.equal(heldSnap.steps.w2.attempt, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_w1',
      action: 'accept',
      stepId: 'w1',
      expectedAttempt: 1,
      snapshotSeq: heldSnap.lastSeq,
      params: {},
    });

    const w2WaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.w2?.status === 'awaiting_acceptance' ? snap : null;
    }, 'w2 awaiting_acceptance after w1 accepted');

    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 2);

    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_w2',
      action: 'accept',
      stepId: 'w2',
      expectedAttempt: 1,
      snapshotSeq: w2WaitSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('review reject fails step with reason, blocks dependent, and fails workflow; invalid accept/reject statuses are rejected', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review target.', access: 'read', accept: 'review' },
      {
        id: 'downstream',
        agent: 'antigravity',
        dependsOn: ['rev'],
        task: 'Should stay blocked.',
        access: 'read',
        accept: 'report',
      },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_rev_rej'),
      workerStartRule('run_rev_rej', 'ctx_rev', 'task_rev'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_rev',
                dispatchId: 'ctx_rev',
                taskId: 'task_rev',
                report: { summary: 'Needs review', evidence: ['doc.md:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rev_rej' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');
    assert.equal(waitSnap.status, 'waiting');

    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_pending',
      action: 'accept',
      stepId: 'downstream',
      expectedAttempt: 0,
      snapshotSeq: waitSnap.lastSeq,
      params: {},
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_rej_pending',
      action: 'reject',
      stepId: 'downstream',
      expectedAttempt: 0,
      snapshotSeq: waitSnap.lastSeq,
      params: { reason: 'not ready' },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_rej_rev',
      action: 'reject',
      stepId: 'rev',
      expectedAttempt: 1,
      snapshotSeq: waitSnap.lastSeq,
      params: { reason: 'Evidence incomplete' },
    });

    const out = await runPromise;
    assert.equal(out.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps.rev.status, 'failed');
    assert.deepEqual(result.steps.rev.reasons, ['Evidence incomplete']);
    assert.equal(result.steps.downstream.status, 'pending');
    assert.equal(result.steps.downstream.attempt, 0);
    assert.ok(result.reasons.some((r) => r.includes('rev') && r.includes('Evidence incomplete')));
    assert.ok(result.reasons.some((r) => r.includes('downstream') && r.includes('blocked')));

    const starts = fake.readCalls().filter((c) => c.argv[1] === 'worker-start');
    assert.equal(starts.length, 1);

    const { receipts } = store.readControlReceipts(workflowId);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_acc_pending').outcome, 'rejected');
    assert.equal(byId.get('req_rej_pending').outcome, 'rejected');
    assert.equal(byId.get('req_rej_rev').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('missing evidence blocks downstream and workflow is failed', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'first', agent: 'antigravity', task: 'Step 1.', access: 'read', accept: 'report' },
      { id: 'second', agent: 'antigravity', dependsOn: ['first'], task: 'Step 2.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_no_ev'),
      workerStartRule('run_no_ev', 'ctx_first', 'task_first'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_no_ev',
                dispatchId: 'ctx_first',
                taskId: 'task_first',
                report: { summary: 'No proof', evidence: [], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_no_ev' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.first.status, 'failed');
    assert.equal(result.steps.second.attempt, 0);
    assert.ok(result.reasons.some((r) => r.includes('second') && r.includes('blocked')));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('failed required check blocks downstream and workflow is failed', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      {
        id: 'first',
        agent: 'antigravity',
        task: 'Step 1.',
        access: 'read',
        accept: 'report',
        requiredChecks: ['unit'],
      },
      { id: 'second', agent: 'antigravity', dependsOn: ['first'], task: 'Step 2.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_chk_fail'),
      workerStartRule('run_chk_fail', 'ctx_first', 'task_first'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_chk_fail',
                dispatchId: 'ctx_first',
                taskId: 'task_first',
                report: {
                  summary: 'Tests failed',
                  evidence: ['test.log:10'],
                  checks: [{ name: 'unit', status: 'failed', evidence: 'test.log:10' }],
                  blockers: [],
                },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_chk_fail' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.first.status, 'failed');
    assert.equal(result.steps.second.attempt, 0);
    assert.ok(result.reasons.some((r) => r.includes('unit')));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('wrong dispatchId is ignored, downstream stays pending, and workflow is not succeeded', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'first', agent: 'antigravity', task: 'Step 1.', access: 'read', accept: 'report' },
      { id: 'second', agent: 'antigravity', dependsOn: ['first'], task: 'Step 2.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_wrong_disp'),
      workerStartRule('run_wrong_disp', 'ctx_real', 'task_real'),
      ownedWorkerShowRule('run_wrong_disp', 'ctx_real', 'task_real'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_wrong',
                dispatchId: 'ctx_spoofed',
                taskId: 'task_real',
                report: { summary: 'Spoofed', evidence: ['a.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 120,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_real',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_wrong_disp' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => {
      const { events } = store.readEvents(workflowId);
      return events.some((e) => e.type === 'message_ignored' && e.messageId === 'msg_wrong');
    }, 'wrong dispatchId ignored');

    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.steps.first.status, 'running');
    assert.equal(snap.steps.second.status, 'pending');
    assert.equal(snap.steps.second.attempt, 0);
    assert.notEqual(snap.status, 'succeeded');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_wrong',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: snap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.notEqual(out.status, 'succeeded');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stale expectedAttempt, retry, reply, and resume when not paused each get exactly one rejected receipt', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review.', access: 'read', accept: 'review' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_ctrl_rej'),
      workerStartRule('run_ctrl_rej', 'ctx_ctrl', 'task_ctrl'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_ctrl',
                dispatchId: 'ctx_ctrl',
                taskId: 'task_ctrl',
                report: { summary: 'Ready', evidence: ['f.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_ctrl_rej' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');

    const requests = [
      {
        requestId: 'req_stale',
        action: 'accept',
        stepId: 'rev',
        expectedAttempt: 2,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
      {
        requestId: 'req_retry',
        action: 'retry',
        stepId: 'rev',
        expectedAttempt: 1,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
      {
        requestId: 'req_reply',
        action: 'reply',
        stepId: 'rev',
        expectedAttempt: 1,
        snapshotSeq: waitSnap.lastSeq,
        params: { text: 'hello' },
      },
      {
        requestId: 'req_resume_bad',
        action: 'resume',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
      {
        requestId: 'req_accept_ok',
        action: 'accept',
        stepId: 'rev',
        expectedAttempt: 1,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
    ];
    for (const req of requests) {
      store.appendControlRequest(workflowId, req);
    }

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, requests.length);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_stale').outcome, 'rejected');
    assert.equal(byId.get('req_stale').reason, 'stale attempt');
    assert.equal(byId.get('req_retry').outcome, 'rejected');
    assert.match(byId.get('req_retry').reason, /Cannot retry step "rev"/);
    assert.equal(byId.get('req_reply').outcome, 'rejected');
    assert.match(byId.get('req_reply').reason, /Cannot reply to step "rev"/);
    assert.equal(byId.get('req_resume_bad').outcome, 'rejected');
    assert.equal(byId.get('req_accept_ok').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('pause stops new dispatches deterministically while s1 worker_done is held until pause receipt exists', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const pauseQueuedGate = path.join(temp.home, 'pause-queued.flag');
  const releaseS1DoneGate = path.join(temp.home, 'release-s1-done.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'First.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', dependsOn: ['s1'], task: 'Second.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_pause'),
      workerStartRule('run_pause', 'ctx_p1', 'task_p1'),
      workerStartRule('run_pause', 'ctx_p2', 'task_p2'),
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: pauseQueuedGate,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: releaseS1DoneGate,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_p1',
                dispatchId: 'ctx_p1',
                taskId: 'task_p1',
                report: { summary: 'S1 done', evidence: ['s1.txt:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_p2',
                dispatchId: 'ctx_p2',
                taskId: 'task_p2',
                report: { summary: 'S2 done', evidence: ['s2.txt:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_pause' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const runSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.s1?.status === 'running' ? snap : null;
    }, 's1 running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_pause',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });
    fs.writeFileSync(pauseQueuedGate, 'go', 'utf8');

    const pauseReceipt = await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.find((r) => r.requestId === 'req_pause') ?? null;
    }, 'pause receipt');
    assert.equal(pauseReceipt.outcome, 'applied');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    fs.writeFileSync(releaseS1DoneGate, 'go', 'utf8');

    const pausedAfterS1 = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.status === 'paused' && snap?.steps?.s1?.status === 'accepted' ? snap : null;
    }, 'paused after s1 accepted');

    store.appendControlRequest(workflowId, {
      requestId: 'req_probe_paused',
      action: 'retry',
      stepId: 's1',
      expectedAttempt: 1,
      snapshotSeq: pausedAfterS1.lastSeq,
      params: {},
    });
    await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.some((r) => r.requestId === 'req_probe_paused');
    }, 'probe receipt while paused');

    assert.equal(store.readSnapshot(workflowId).paused, true);
    assert.equal(store.readSnapshot(workflowId).steps.s2.status, 'pending');
    assert.equal(store.readSnapshot(workflowId).steps.s2.attempt, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    store.appendControlRequest(workflowId, {
      requestId: 'req_resume',
      action: 'resume',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 2);

    const { receipts } = store.readControlReceipts(workflowId);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_pause').outcome, 'applied');
    assert.equal(byId.get('req_probe_paused').outcome, 'rejected');
    assert.equal(byId.get('req_resume').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('skip of a running step succeeds only when workerStop is proven and blocks dependents', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', dependsOn: ['s1'], task: 'Dependent.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_skip_ok'),
      workerStartRule('run_skip_ok', 'ctx_sk1', 'task_sk1'),
      ownedWorkerShowRule('run_skip_ok', 'ctx_sk1', 'task_sk1'),
      {
        match: ['orchestration', 'check'],
        delayMs: 120,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_sk1',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_skip_ok' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const runSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.s1?.status === 'running' ? snap : null;
    }, 's1 running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_skip_ok',
      action: 'skip',
      stepId: 's1',
      expectedAttempt: 1,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.s1.status, 'skipped');
    assert.equal(result.steps.s2.status, 'pending');
    assert.equal(result.steps.s2.attempt, 0);
    assert.ok(result.reasons.some((r) => r.includes('s1') && r.includes('skipped')));
    assert.ok(result.reasons.some((r) => r.includes('s2') && r.includes('blocked')));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('skip of a running step with unproven stop rejects request and leaves step unchanged', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', dependsOn: ['s1'], task: 'Dependent.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_skip_rej'),
      workerStartRule('run_skip_rej', 'ctx_skr1', 'task_skr1'),
      ownedWorkerShowRule('run_skip_rej', 'ctx_skr1', 'task_skr1'),
      workerStartRule('run_skip_rej', 'ctx_skr2', 'task_skr2'),
      {
        match: ['orchestration', 'check'],
        once: true,
        delayMs: 120,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        once: true,
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_skr1',
            state: 'stopping',
            processAction: 'unproven',
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        delayMs: 120,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_skr1',
                dispatchId: 'ctx_skr1',
                taskId: 'task_skr1',
                report: { summary: 'S1 finished', evidence: ['f.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_skr2',
                dispatchId: 'ctx_skr2',
                taskId: 'task_skr2',
                report: { summary: 'S2 finished', evidence: ['g.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_skip_rej' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const runSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.s1?.status === 'running' ? snap : null;
    }, 's1 running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_skip_unproven',
      action: 'skip',
      stepId: 's1',
      expectedAttempt: 1,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });

    const receipt = await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.find((r) => r.requestId === 'req_skip_unproven') ?? null;
    }, 'skip receipt');

    assert.equal(receipt.outcome, 'rejected');
    assert.equal(receipt.reason, 'stop not proven');
    assert.equal(store.readSnapshot(workflowId).steps.s1.status, 'running');

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop with two active dispatches and one unproven stop settles unknown with pendingCleanup for the unproven dispatch', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Task A.', access: 'read', accept: 'report' },
      { id: 'b', agent: 'antigravity', task: 'Task B.', access: 'read', accept: 'report' },
    ],
  });

  const { realWorkerShow } = await import('./helpers/worker-show-fixture.js');
  const fake = makeFakeOrca(
    [
      ...bindRules('run_stop_half'),
      workerStartRule('run_stop_half', 'ctx_ha', 'task_ha'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_ha', '--full'],
        stdout: { ok: true, result: realWorkerShow({ runId: 'run_stop_half', dispatchId: 'ctx_ha', taskId: 'task_ha', terminal: 'term_ctx_ha', ended: false }) },
      },
      workerStartRule('run_stop_half', 'ctx_hb', 'task_hb'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_hb', '--full'],
        stdout: { ok: true, result: realWorkerShow({ runId: 'run_stop_half', dispatchId: 'ctx_hb', taskId: 'task_hb', terminal: 'term_ctx_hb', ended: false }) },
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 120,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        once: true,
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_ha',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        once: true,
        stdout: {
          ok: false,
          error: { code: 'stop_unknown', message: 'Still alive.' },
        },
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_half' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const runSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.a?.status === 'running' && snap?.steps?.b?.status === 'running'
        ? snap
        : null;
    }, 'both active');

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_half',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'unknown');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'unknown');
    assert.equal(result.steps.a.status, 'cancelled');
    assert.equal(result.steps.a.window, 'released');
    assert.equal(result.steps.b.status, 'running');
    assert.equal(result.steps.b.window, 'open');
    assert.equal(result.steps.b.reasons[0], 'stop not proven');
    assert.match(result.steps.b.reasons[1], /Still alive\.|No fake Orca rule matched/);
    assert.deepEqual(result.pendingCleanup.map((entry) => entry.dispatchId), ['ctx_hb']);

    const stopCalls = fake.readCalls().filter((c) => c.argv[1] === 'worker-stop');
    assert.equal(stopCalls.length, 2);

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_stop_half');
    assert.equal(receipts[0].outcome, 'applied');
    assert.equal(receipts[0].reason, 'stop not proven');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('write path re-check failure right before dispatch fails step without dispatching', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const outside = fs.mkdtempSync(path.join(temp.home, 'outside-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Write inside workspace.',
        access: 'write',
        paths: ['link/target.txt'],
        accept: 'review',
      },
    ],
  });

  fs.symlinkSync(outside, path.join(workspace, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  const fake = makeFakeOrca(bindRules('run_recheck'), {
    env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_recheck' },
  });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.edit.status, 'failed');
    assert.equal(result.steps.edit.attempt, 0);
    assert.ok(result.reasons.some((r) => r.includes('edit') && r.includes('escapes')));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('request appended while workflow settles succeeded gets workflow already settled receipt and result precedes terminal snapshot', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseDoneGate = path.join(temp.home, 'release-done.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'only', agent: 'antigravity', task: 'Single step.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_settle_req'),
      workerStartRule('run_settle_req', 'ctx_only', 'task_only'),
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: releaseDoneGate,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_only',
                dispatchId: 'ctx_only',
                taskId: 'task_only',
                report: { summary: 'Done', evidence: ['a.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_settle_req' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(
      () => fake.readCalls().some((c) => c.argv[1] === 'check'),
      'check in flight',
    );
    const runSnap = store.readSnapshot(workflowId);
    store.appendControlRequest(workflowId, {
      requestId: 'req_during_settle_ok',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });
    fs.writeFileSync(releaseDoneGate, 'go', 'utf8');

    const terminalSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.status === 'succeeded' ? snap : null;
    }, 'terminal succeeded snapshot');
    const resultAtTerminal = store.readLatestResult(workflowId);
    assert.notEqual(resultAtTerminal, null);
    assert.equal(resultAtTerminal.status, terminalSnap.status);

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_during_settle_ok');
    assert.equal(receipts[0].outcome, 'rejected');
    assert.equal(receipts[0].reason, 'workflow already settled');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('request appended during dispatch_failed unknown settle gets workflow already settled receipt', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseStartFailGate = path.join(temp.home, 'release-start-fail.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'only', agent: 'antigravity', task: 'Fail dispatch.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_settle_df'),
      {
        match: ['orchestration', 'worker-start'],
        once: true,
        waitForFile: releaseStartFailGate,
        stderr: 'lost receipt',
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_settle_df' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => {
      const { events } = store.readEvents(workflowId);
      return events.some((e) => e.type === 'dispatch_intent');
    }, 'dispatch_intent logged');

    const snap = store.readSnapshot(workflowId);
    store.appendControlRequest(workflowId, {
      requestId: 'req_during_dispatch_fail',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: snap.lastSeq,
      params: {},
    });
    fs.writeFileSync(releaseStartFailGate, 'go', 'utf8');

    const out = await runPromise;
    assert.equal(out.status, 'unknown');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_during_dispatch_fail');
    assert.equal(receipts[0].outcome, 'rejected');
    assert.equal(receipts[0].reason, 'workflow already settled');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('request appended during final check_error unknown settle gets workflow already settled receipt', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseThirdCheckGate = path.join(temp.home, 'release-third-check.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'only', agent: 'antigravity', task: 'Check fails.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_settle_ce'),
      workerStartRule('run_settle_ce', 'ctx_ce', 'task_ce'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stderr: 'check fail 1',
        exitCode: 1,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        stderr: 'check fail 2',
        exitCode: 1,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: releaseThirdCheckGate,
        stderr: 'check fail 3',
        exitCode: 1,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_settle_ce' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => {
      const { events } = store.readEvents(workflowId);
      return events.filter((e) => e.type === 'check_error').length === 2;
    }, 'two check errors');

    const snap = store.readSnapshot(workflowId);
    store.appendControlRequest(workflowId, {
      requestId: 'req_during_check_err',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: snap.lastSeq,
      params: {},
    });
    fs.writeFileSync(releaseThirdCheckGate, 'go', 'utf8');

    const out = await runPromise;
    assert.equal(out.status, 'unknown');

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, 'req_during_check_err');
    assert.equal(receipts[0].outcome, 'rejected');
    assert.equal(receipts[0].reason, 'workflow already settled');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop receipt is written only after result.json exists', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseCheckGate = path.join(temp.home, 'release-stop-order.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'only', agent: 'antigravity', task: 'Stop me.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_stop_order'),
      workerStartRule('run_stop_order', 'ctx_so', 'task_so'),
      ownedWorkerShowRule('run_stop_order', 'ctx_so', 'task_so'),
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: releaseCheckGate,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_so',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_order' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const runSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.only?.status === 'running' ? snap : null;
    }, 'only running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_order',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: runSnap.lastSeq,
      params: {},
    });
    fs.writeFileSync(releaseCheckGate, 'go', 'utf8');

    let observedResultWhenReceiptAppeared = null;
    let observedReceipt = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { receipts } = store.readControlReceipts(workflowId);
      const found = receipts.find((r) => r.requestId === 'req_stop_order');
      if (found) {
        observedReceipt = found;
        observedResultWhenReceiptAppeared = store.readLatestResult(workflowId);
        break;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    assert.notEqual(observedReceipt, null);
    assert.equal(observedReceipt.outcome, 'applied');
    assert.notEqual(observedResultWhenReceiptAppeared, null);
    assert.equal(observedResultWhenReceiptAppeared.status, 'cancelled');
    assert.ok(Date.parse(observedReceipt.time) >= Date.parse(observedResultWhenReceiptAppeared.createdAt));

    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('fully proven stop cancels awaiting_acceptance steps so cancelled workflow has none', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const releaseCheckGate = path.join(temp.home, 'release-stop-rev.flag');
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review step.', access: 'read', accept: 'review' },
      { id: 'other', agent: 'antigravity', task: 'Other running step.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_stop_rev'),
      workerStartRule('run_stop_rev', 'ctx_sr_rev', 'task_sr_rev'),
      workerStartRule('run_stop_rev', 'ctx_sr_other', 'task_sr_other'),
      ownedWorkerShowRule('run_stop_rev', 'ctx_sr_other', 'task_sr_other'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_sr_rev',
                dispatchId: 'ctx_sr_rev',
                taskId: 'task_sr_rev',
                report: { summary: 'Awaiting', evidence: ['rev.md:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: releaseCheckGate,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_sr_other',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stop_rev' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const revWaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_with_rev',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: revWaitSnap.lastSeq,
      params: {},
    });
    fs.writeFileSync(releaseCheckGate, 'go', 'utf8');

    const out = await runPromise;
    assert.equal(out.status, 'cancelled');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.rev.status, 'cancelled');
    assert.equal(result.steps.other.status, 'cancelled');
    const snap = store.readSnapshot(workflowId);
    assert.equal(
      Object.values(snap.steps).some((s) => s.status === 'awaiting_acceptance'),
      false,
    );
    assert.equal(
      Object.values(result.steps).some((s) => s.status === 'awaiting_acceptance'),
      false,
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('independent ready step is dispatched in the same iteration while a conflicting writer waits', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      {
        id: 'w1',
        agent: 'antigravity',
        task: 'Write shared first.',
        access: 'write',
        paths: ['src/shared.js'],
        accept: 'review',
      },
      {
        id: 'w2',
        agent: 'antigravity',
        task: 'Write shared second.',
        access: 'write',
        paths: ['src'],
        accept: 'review',
      },
      {
        id: 'r1',
        agent: 'antigravity',
        task: 'Independent read.',
        access: 'read',
        accept: 'report',
      },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_starve'),
      workerStartRule('run_starve', 'ctx_st_w1', 'task_st_w1'),
      workerStartRule('run_starve', 'ctx_st_r1', 'task_st_r1'),
      workerStartRule('run_starve', 'ctx_st_w2', 'task_st_w2'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_st_w1',
                dispatchId: 'ctx_st_w1',
                taskId: 'task_st_w1',
                report: { summary: 'W1 done', evidence: ['src/shared.js:1'], checks: [], blockers: [] },
              }),
              doneMessage({
                id: 'msg_st_r1',
                dispatchId: 'ctx_st_r1',
                taskId: 'task_st_r1',
                report: { summary: 'R1 done', evidence: ['README.md:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_st_w2',
                dispatchId: 'ctx_st_w2',
                taskId: 'task_st_w2',
                report: { summary: 'W2 done', evidence: ['src/shared.js:2'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_starve' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const w1WaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return (
        snap?.steps?.w1?.status === 'awaiting_acceptance' &&
        snap?.steps?.r1?.status === 'accepted'
      )
        ? snap
        : null;
    }, 'w1 awaiting_acceptance and r1 accepted');

    assert.equal(w1WaitSnap.steps.w2.status, 'pending');
    assert.equal(w1WaitSnap.steps.w2.attempt, 0);

    const calls = fake.readCalls().map((c) => c.argv);
    const names = calls.map((argv) => argv.slice(0, 2).join(' '));
    const firstCheckIdx = names.indexOf('orchestration check');
    const starts = names
      .map((name, idx) => (name === 'orchestration worker-start' ? idx : -1))
      .filter((idx) => idx !== -1);
    assert.equal(starts.length, 2);
    assert.ok(starts[0] < firstCheckIdx);
    assert.ok(starts[1] < firstCheckIdx);
    const firstSpec = fs.readFileSync(getArgValue(calls[starts[0]], '--spec-file'), 'utf8');
    const secondSpec = fs.readFileSync(getArgValue(calls[starts[1]], '--spec-file'), 'utf8');
    assert.match(firstSpec, /Write shared first\./);
    assert.match(secondSpec, /Independent read\./);

    store.appendControlRequest(workflowId, {
      requestId: 'req_st_acc_w1',
      action: 'accept',
      stepId: 'w1',
      expectedAttempt: 1,
      snapshotSeq: w1WaitSnap.lastSeq,
      params: {},
    });

    const w2WaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.w2?.status === 'awaiting_acceptance' ? snap : null;
    }, 'w2 awaiting_acceptance');

    store.appendControlRequest(workflowId, {
      requestId: 'req_st_acc_w2',
      action: 'accept',
      stepId: 'w2',
      expectedAttempt: 1,
      snapshotSeq: w2WaitSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('dispatch_intent is journalled before the matching worker-start call', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'only', agent: 'antigravity', task: 'Check intent ordering.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_intent_order'),
      workerStartRule('run_intent_order', 'ctx_io', 'task_io'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_io',
                dispatchId: 'ctx_io',
                taskId: 'task_io',
                report: { summary: 'Done', evidence: ['a.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_intent' } },
  );

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');

    const { events } = store.readEvents(workflowId);
    const intent = events.find((e) => e.type === 'dispatch_intent' && e.stepId === 'only');
    const dispatched = events.find((e) => e.type === 'dispatched' && e.stepId === 'only');
    const startCall = fake.readCalls().find((c) => c.argv[1] === 'worker-start');
    assert.ok(intent);
    assert.ok(dispatched);
    assert.ok(startCall);
    assert.equal(intent.payload.specFile, getArgValue(startCall.argv, '--spec-file'));
    assert.ok(intent.seq < dispatched.seq);
    assert.ok(Date.parse(intent.time) <= Date.parse(startCall.time));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('reject without params.reason and accept or reject on wrong status get rejected receipts', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review.', access: 'read', accept: 'review' },
      { id: 'later', agent: 'antigravity', dependsOn: ['rev'], task: 'Later.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_rej_reason'),
      workerStartRule('run_rej_reason', 'ctx_rr', 'task_rr'),
      workerStartRule('run_rej_reason', 'ctx_later', 'task_later'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_rr',
                dispatchId: 'ctx_rr',
                taskId: 'task_rr',
                report: { summary: 'Ready', evidence: ['r.md:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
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
                id: 'msg_later',
                dispatchId: 'ctx_later',
                taskId: 'task_later',
                report: { summary: 'Later done', evidence: ['l.md:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rej_reason' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');

    const badRequests = [
      {
        requestId: 'req_rej_missing_reason',
        action: 'reject',
        stepId: 'rev',
        expectedAttempt: 1,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
      {
        requestId: 'req_rej_blank_reason',
        action: 'reject',
        stepId: 'rev',
        expectedAttempt: 1,
        snapshotSeq: waitSnap.lastSeq,
        params: { reason: '   ' },
      },
      {
        requestId: 'req_acc_wrong_status',
        action: 'accept',
        stepId: 'later',
        expectedAttempt: 0,
        snapshotSeq: waitSnap.lastSeq,
        params: {},
      },
      {
        requestId: 'req_rej_wrong_status',
        action: 'reject',
        stepId: 'later',
        expectedAttempt: 0,
        snapshotSeq: waitSnap.lastSeq,
        params: { reason: 'too early' },
      },
    ];
    for (const req of badRequests) {
      store.appendControlRequest(workflowId, req);
    }

    await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.length === badRequests.length;
    }, 'all four rejected receipts');

    assert.equal(store.readSnapshot(workflowId).steps.rev.status, 'awaiting_acceptance');

    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_rev_final',
      action: 'accept',
      stepId: 'rev',
      expectedAttempt: 1,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const { receipts } = store.readControlReceipts(workflowId);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_rej_missing_reason').outcome, 'rejected');
    assert.equal(byId.get('req_rej_missing_reason').reason, 'reject requires params.reason');
    assert.equal(byId.get('req_rej_blank_reason').outcome, 'rejected');
    assert.equal(byId.get('req_rej_blank_reason').reason, 'reject requires params.reason');
    assert.equal(byId.get('req_acc_wrong_status').outcome, 'rejected');
    assert.match(byId.get('req_acc_wrong_status').reason, /pending/);
    assert.equal(byId.get('req_rej_wrong_status').outcome, 'rejected');
    assert.match(byId.get('req_rej_wrong_status').reason, /pending/);
    assert.equal(byId.get('req_acc_rev_final').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('skip of pending step and awaiting_acceptance step succeed without calling worker-stop', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review.', access: 'read', accept: 'review' },
      { id: 'pend', agent: 'antigravity', dependsOn: ['rev'], task: 'Pending.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_skip_direct'),
      workerStartRule('run_skip_direct', 'ctx_sd', 'task_sd'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_sd',
                dispatchId: 'ctx_sd',
                taskId: 'task_sd',
                report: { summary: 'Review ready', evidence: ['a.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_skip_direct' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');

    store.appendControlRequest(workflowId, {
      requestId: 'req_skip_pend',
      action: 'skip',
      stepId: 'pend',
      expectedAttempt: 0,
      snapshotSeq: waitSnap.lastSeq,
      params: {},
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_skip_rev',
      action: 'skip',
      stepId: 'rev',
      expectedAttempt: 1,
      snapshotSeq: waitSnap.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.pend.status, 'skipped');
    assert.equal(result.steps.rev.status, 'skipped');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);

    const { receipts } = store.readControlReceipts(workflowId);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_skip_pend').outcome, 'applied');
    assert.equal(byId.get('req_skip_rev').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('skipped leaf step with no dependents makes the workflow failed', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'leaf', agent: 'antigravity', task: 'Leaf step.', access: 'read', accept: 'report' },
    ],
  });

  store.appendControlRequest(workflowId, {
    requestId: 'req_skip_leaf',
    action: 'skip',
    stepId: 'leaf',
    expectedAttempt: 0,
    snapshotSeq: 1,
    params: {},
  });

  const fake = makeFakeOrca(bindRules('run_skip_leaf'), {
    env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_skip_leaf' },
  });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps.leaf.status, 'skipped');
    assert.ok(result.reasons.some((r) => r.includes('leaf') && r.includes('skipped')));
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('pending write step waits for skipped peer lock, re-probes until end is proven, then runs before workflow fails', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const runId = 'run_peer_lock_recover';
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Write A.', access: 'write', paths: ['src'], accept: 'review' },
      { id: 'b', agent: 'antigravity', task: 'Write B.', access: 'write', paths: ['src'], accept: 'review' },
    ],
  });
  const baseRules = [
    ...bindRules(runId),
    workerStartRule(runId, 'ctx_a', 'task_a'),
    workerStartRule(runId, 'ctx_b', 'task_b'),
  ];
  const aLiveShow = {
    match: ['orchestration', 'worker-show'],
    matchContains: ['ctx_a'],
    stdout: {
      ok: true,
      result: {
        runId, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a',
        state: 'running', workspace: 'ws_1::ws', liveness: 'alive', terminalState: 'active',
        observation: { exactWorker: true },
      },
    },
  };
  const aEndedShow = {
    match: ['orchestration', 'worker-show'],
    matchContains: ['ctx_a'],
    stdout: {
      ok: true,
      result: {
        runId, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a',
        state: 'succeeded', workspace: 'ws_1::ws', liveness: 'exited', terminalState: 'released',
        observation: { exactWorker: true },
      },
    },
  };
  const checkMsg = (messages) => ({
    match: ['orchestration', 'check'],
    stdout: { ok: true, result: { messages } },
    exitCode: 0,
  });
  const updateScenario = (rules) => {
    const tmp = `${fake.scenarioPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rules, null, 2), 'utf8');
    fs.renameSync(tmp, fake.scenarioPath);
  };
  const aDone = doneMessage({
    id: 'msg_a_done',
    dispatchId: 'ctx_a',
    taskId: 'task_a',
    report: { summary: 'A done', evidence: ['a'], checks: [], blockers: [] },
  });
  const bDone = doneMessage({
    id: 'msg_b_done',
    dispatchId: 'ctx_b',
    taskId: 'task_b',
    report: { summary: 'B done', evidence: ['b'], checks: [], blockers: [] },
  });
  const fake = makeFakeOrca([...baseRules, aLiveShow, checkMsg([aDone])], {
    env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_peer_lock_recover' },
  });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.a?.status === 'awaiting_acceptance' ? snap : null;
    }, 'step a awaiting_acceptance');
    store.appendControlRequest(workflowId, {
      requestId: 'req_skip_a',
      action: 'skip',
      stepId: 'a',
      expectedAttempt: waitSnap.steps.a.attempt,
      snapshotSeq: waitSnap.lastSeq,
      params: {},
    });
    const waitingSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      if (!snap) return null;
      if (settled) return snap;
      return snap.steps?.a?.status === 'skipped' &&
        snap.steps?.a?.lockHeld === true &&
        snap.steps?.b?.status === 'pending' &&
        typeof snap.steps?.b?.reason === 'string' &&
        snap.steps.b.reason.length > 0
        ? snap
        : null;
    }, 'step b waiting with visible reason on step a lock');
    assert.equal(settled, false);
    assert.equal(waitingSnap.steps.a.lockHeld, true);
    assert.equal(waitingSnap.steps.b.status, 'pending');
    assert.match(waitingSnap.steps.b.reason, /Waiting for write lock.*a/i);

    updateScenario([...baseRules, aEndedShow, checkMsg([bDone])]);
    const bWaitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      if (!snap) return null;
      if (settled) return snap;
      return snap.steps?.b?.status === 'awaiting_acceptance' ? snap : null;
    }, 'step b awaiting_acceptance after peer lock released');
    assert.equal(settled, false);
    assert.equal(bWaitSnap.steps.b.status, 'awaiting_acceptance');
    store.appendControlRequest(workflowId, {
      requestId: 'req_accept_b',
      action: 'accept',
      stepId: 'b',
      expectedAttempt: bWaitSnap.steps.b.attempt,
      snapshotSeq: bWaitSnap.lastSeq,
      params: {},
    });
    const out = await runPromise;
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.a.status, 'skipped');
    assert.equal(out.result.steps.b.status, 'accepted');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 2);
    assert.ok(fake.readCalls().filter((c) => c.argv[1] === 'worker-show' && c.argv.includes('ctx_a')).length >= 2);
  } finally {
    if (!settled) {
      store.appendControlRequest(workflowId, {
        requestId: 'req_stop_cleanup',
        action: 'stop',
        params: {},
      });
      await Promise.race([Promise.allSettled([runPromise]), sleep(4000)]);
    }
    fake.cleanup();
    temp.cleanup();
  }
});

test('pending write step stays visibly waiting when rejected peer lock is never proven ended, and stop cancels cleanly', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const runId = 'run_peer_lock_unproven';
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'a', agent: 'antigravity', task: 'Write A.', access: 'write', paths: ['src'], accept: 'review' },
      { id: 'b', agent: 'antigravity', task: 'Write B.', access: 'write', paths: ['src'], accept: 'review' },
    ],
  });
  const aDone = doneMessage({
    id: 'msg_a_done',
    dispatchId: 'ctx_a',
    taskId: 'task_a',
    report: { summary: 'A done', evidence: ['a'], checks: [], blockers: [] },
  });
  const fake = makeFakeOrca([
    ...bindRules(runId),
    workerStartRule(runId, 'ctx_a', 'task_a'),
    workerStartRule(runId, 'ctx_b', 'task_b'),
    {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_a'],
      stdout: {
        ok: true,
        result: {
          runId, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a',
          state: 'running', workspace: 'ws_1::ws', liveness: 'alive', terminalState: 'active',
          observation: { exactWorker: true },
        },
      },
    },
    {
      match: ['orchestration', 'check'],
      stdout: { ok: true, result: { messages: [aDone] } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_peer_lock_unproven' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.a?.status === 'awaiting_acceptance' ? snap : null;
    }, 'step a awaiting_acceptance');
    store.appendControlRequest(workflowId, {
      requestId: 'req_reject_a',
      action: 'reject',
      stepId: 'a',
      expectedAttempt: waitSnap.steps.a.attempt,
      snapshotSeq: waitSnap.lastSeq,
      params: { reason: 'needs rework' },
    });
    const waitingSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      if (!snap) return null;
      if (settled) return snap;
      return snap.steps?.a?.status === 'failed' &&
        snap.steps?.a?.lockHeld === true &&
        snap.steps?.b?.status === 'pending' &&
        typeof snap.steps?.b?.reason === 'string' &&
        snap.steps.b.reason.length > 0
        ? snap
        : null;
    }, 'step b visibly waiting on rejected peer lock');
    assert.equal(settled, false);
    assert.equal(waitingSnap.steps.a.lockHeld, true);
    assert.equal(waitingSnap.steps.b.status, 'pending');
    assert.match(waitingSnap.steps.b.reason, /Waiting for write lock.*a/i);

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_peer_wait',
      action: 'stop',
      params: {},
    });
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.b.status, 'cancelled');
    assert.equal(store.readSnapshot(workflowId).steps.a.lockHeld, true);
    assert.ok(out.result.pendingCleanup.some((entry) => entry.dispatchId === 'ctx_a'));
  } finally {
    if (!settled) {
      store.appendControlRequest(workflowId, {
        requestId: 'req_stop_cleanup',
        action: 'stop',
        params: {},
      });
      await Promise.race([Promise.allSettled([runPromise]), sleep(4000)]);
    }
    fake.cleanup();
    temp.cleanup();
  }
});
