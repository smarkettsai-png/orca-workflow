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
  const validated = validatePlan(planInput);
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

test('two independent write steps with overlapping paths are never active at the same time', async () => {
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
      {
        match: ['orchestration', 'check'],
        delayMs: 100,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_wconf' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return (
        snap?.steps?.w1?.status === 'awaiting_acceptance' &&
        snap?.steps?.w2?.status === 'awaiting_acceptance'
      );
    }, 'both write steps awaiting_acceptance');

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

    const snap = store.readSnapshot(workflowId);
    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_w1',
      action: 'accept',
      stepId: 'w1',
      expectedAttempt: 1,
      snapshotSeq: snap.lastSeq,
      params: {},
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_acc_w2',
      action: 'accept',
      stepId: 'w2',
      expectedAttempt: 1,
      snapshotSeq: snap.lastSeq,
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
    assert.equal(byId.get('req_retry').reason, 'not supported yet');
    assert.equal(byId.get('req_reply').outcome, 'rejected');
    assert.equal(byId.get('req_reply').reason, 'not supported yet');
    assert.equal(byId.get('req_resume_bad').outcome, 'rejected');
    assert.equal(byId.get('req_accept_ok').outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('pause stops new dispatches while an active step completes and resume continues', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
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
        delayMs: 180,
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

    const pausedAfterS1 = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.status === 'paused' && snap?.steps?.s1?.status === 'accepted' ? snap : null;
    }, 'paused after s1 accepted');

    assert.equal(pausedAfterS1.paused, true);
    assert.equal(pausedAfterS1.steps.s2.status, 'pending');
    assert.equal(pausedAfterS1.steps.s2.attempt, 0);
    await sleep(120);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    store.appendControlRequest(workflowId, {
      requestId: 'req_resume',
      action: 'resume',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: pausedAfterS1.lastSeq,
      params: {},
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 2);

    const { receipts } = store.readControlReceipts(workflowId);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].outcome, 'applied');
    assert.equal(receipts[1].outcome, 'applied');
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

  const fake = makeFakeOrca(
    [
      ...bindRules('run_stop_half'),
      workerStartRule('run_stop_half', 'ctx_ha', 'task_ha'),
      workerStartRule('run_stop_half', 'ctx_hb', 'task_hb'),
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
    assert.equal(result.steps.b.status, 'running');
    assert.deepEqual(result.pendingCleanup, [
      {
        dispatchId: 'ctx_hb',
        hint: 'orca orchestration worker-show --dispatch ctx_hb --json',
      },
    ]);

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
