import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) {
      return value;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.once('close', (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function parseEnvelope(res) {
  const body = JSON.parse(res.stdout);
  assert.equal(body.schemaVersion, 1);
  return body;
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
  return { store, workflowId, plan: validated.plan };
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

function workerShowFixture(runId, dispatchId, taskId, overrides = {}) {
  return {
    ok: true,
    result: {
      dispatchId,
      taskId,
      runId,
      state: 'succeeded',
      stage: 'settled',
      liveness: 'exited',
      terminal: `term_${dispatchId}`,
      terminalState: 'released',
      workspace: 'ws_1::ws',
      ...overrides,
    },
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
  return index === -1 || index + 1 >= argv.length ? null : argv[index + 1];
}

test('retry of a failed step during live workflow runs new attempt with --retry-of, ignores late old dispatch, and runs dependents', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'flaky', agent: 'antigravity', task: 'Flaky task.', access: 'read', accept: 'report' },
      { id: 'after', agent: 'antigravity', dependsOn: ['flaky'], task: 'Downstream.', access: 'read', accept: 'report' },
      { id: 'keeper', agent: 'antigravity', task: 'Keeps workflow alive.', access: 'read', accept: 'report' },
    ],
  });

  const retryQueuedFlag = path.join(temp.home, 'retry-queued.flag');
  const fake = makeFakeOrca(
    [
      ...bindRules('run_retry_live'),
      workerStartRule('run_retry_live', 'ctx_flaky_1', 'task_flaky_1'),
      workerStartRule('run_retry_live', 'ctx_keeper_1', 'task_keeper_1'),
      workerStartRule('run_retry_live', 'ctx_flaky_2', 'task_flaky_2'),
      workerStartRule('run_retry_live', 'ctx_after_1', 'task_after_1'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_flaky_1'],
        stdout: workerShowFixture('run_retry_live', 'ctx_flaky_1', 'task_flaky_1', {
          state: 'failed',
        }),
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
                id: 'msg_flaky_1',
                dispatchId: 'ctx_flaky_1',
                taskId: 'task_flaky_1',
                report: { summary: 'Fail', evidence: [], checks: [], blockers: ['boom'] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: retryQueuedFlag,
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
                id: 'msg_flaky_1_late',
                dispatchId: 'ctx_flaky_1',
                taskId: 'task_flaky_1',
                report: { summary: 'STALE_OLD', evidence: ['old.js:1'], checks: [], blockers: [] },
              }),
              doneMessage({
                id: 'msg_flaky_2',
                dispatchId: 'ctx_flaky_2',
                taskId: 'task_flaky_2',
                report: { summary: 'Retry passed', evidence: ['new.js:1'], checks: [], blockers: [] },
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
                id: 'msg_keeper_1',
                dispatchId: 'ctx_keeper_1',
                taskId: 'task_keeper_1',
                report: { summary: 'Keeper done', evidence: ['k.js:1'], checks: [], blockers: [] },
              }),
              doneMessage({
                id: 'msg_after_1',
                dispatchId: 'ctx_after_1',
                taskId: 'task_after_1',
                report: { summary: 'After done', evidence: ['a.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_retry_live' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const failedSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.flaky?.status === 'failed' ? snap : null;
    }, 'flaky failed');

    submitControl({
      store,
      workflowId,
      action: 'retry',
      stepId: 'flaky',
      expectedAttempt: 1,
    });
    fs.writeFileSync(retryQueuedFlag, 'go', 'utf8');

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.steps.flaky.attempt, 2);
    assert.equal(result.steps.flaky.dispatchId, 'ctx_flaky_2');
    assert.equal(result.steps.flaky.summary, 'Retry passed');
    assert.equal(result.steps.flaky.attempts.length, 1);
    assert.equal(result.steps.flaky.attempts[0].attempt, 1);
    assert.equal(result.steps.flaky.attempts[0].dispatchId, 'ctx_flaky_1');
    assert.equal(result.steps.after.status, 'accepted');

    const starts = fake.readCalls().filter((c) => c.argv[1] === 'worker-start').map((c) => c.argv);
    const retryStart = starts.find((argv) => getArgValue(argv, '--retry-of') === 'ctx_flaky_1');
    assert.ok(retryStart);
    const spec1 = getArgValue(starts[0], '--spec-file');
    const spec2 = getArgValue(retryStart, '--spec-file');
    assert.notEqual(spec1, spec2);

    const { events } = store.readEvents(workflowId);
    const staleEvent = events.find(
      (ev) => ev.type === 'message_ignored' && ev.messageId === 'msg_flaky_1_late',
    );
    assert.ok(staleEvent);
    assert.equal(staleEvent.payload.reason, 'stale dispatch');
    assert.ok(failedSnap.lastSeq > 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('retry on a settled workflow takes over, produces result version 2, and preserves version 1', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review.', access: 'write', paths: ['src/app.js'], accept: 'review' },
      { id: 'next', agent: 'antigravity', dependsOn: ['rev'], task: 'Next.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_settled_retry'),
      {
        match: ['terminal', 'show'],
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_old', state: 'closed' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: 'term_coord_new' },
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_new' } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-use'],
        stdout: { ok: true, result: { runId: 'run_settled_retry', coordinatorHandle: 'term_coord_new' } },
        exitCode: 0,
      },
      workerStartRule('run_settled_retry', 'ctx_r1', 'task_r1'),
      workerStartRule('run_settled_retry', 'ctx_r2', 'task_r2'),
      workerStartRule('run_settled_retry', 'ctx_n1', 'task_n1'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_r1'],
        stdout: workerShowFixture('run_settled_retry', 'ctx_r1', 'task_r1', { state: 'failed' }),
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
                id: 'msg_r1',
                dispatchId: 'ctx_r1',
                taskId: 'task_r1',
                report: { summary: 'Attempt 1', evidence: ['src/app.js:1'], checks: [], blockers: [] },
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
                id: 'msg_r2',
                dispatchId: 'ctx_r2',
                taskId: 'task_r2',
                report: { summary: 'Attempt 2 ok', evidence: ['src/app.js:2'], checks: [], blockers: [] },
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
                id: 'msg_n1',
                dispatchId: 'ctx_n1',
                taskId: 'task_n1',
                report: { summary: 'Next ok', evidence: ['next.js:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_old' } },
  );

  try {
    const run1 = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const revWait = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');
    submitControl({
      store,
      workflowId,
      action: 'reject',
      stepId: 'rev',
      params: { reason: 'incomplete patch' },
      expectedAttempt: 1,
    });
    const out1 = await run1;
    assert.equal(out1.status, 'failed');
    assert.equal(store.readResult(workflowId, 1).status, 'failed');

    const noYes = await runCli(['retry', workflowId, 'rev', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(noYes.exitCode, 4);
    const noYesEnv = parseEnvelope(noYes);
    assert.equal(noYesEnv.error.code, 'CONFIRMATION_REQUIRED');
    assert.deepEqual(noYesEnv.data.affected, ['next']);
    assert.deepEqual(noYesEnv.data.paths, ['src/app.js']);
    assert.match(noYesEnv.data.failure, /incomplete patch/);

    const retryOk = await runCli(['retry', workflowId, 'rev', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(retryOk.exitCode, 0);

    const rev2Await = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.attempt === 2 && snap?.steps?.rev?.status === 'awaiting_acceptance'
        ? snap
        : null;
    }, 'rev attempt 2 awaiting_acceptance');
    assert.ok(rev2Await);

    submitControl({
      store,
      workflowId,
      action: 'accept',
      stepId: 'rev',
      expectedAttempt: 2,
    });

    await waitForCondition(() => {
      const r2 = store.readResult(workflowId, 2);
      return r2 !== null && store.readOwnership(workflowId) === null;
    }, 'result version 2');

    const v1 = store.readResult(workflowId, 1);
    const v2 = store.readResult(workflowId, 2);
    assert.equal(v1.version, 1);
    assert.equal(v1.status, 'failed');
    assert.equal(v2.version, 2);
    assert.equal(v2.status, 'succeeded');
    assert.equal(v2.steps.next.status, 'accepted');
    assert.ok(revWait.lastSeq > 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('retry of a running or unproven step is rejected', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'live', agent: 'antigravity', task: 'Still running.', access: 'read', accept: 'report' },
      { id: 'unproven', agent: 'antigravity', task: 'Failed unproven.', access: 'read', accept: 'report' },
    ],
  });

  const fake = makeFakeOrca(
    [
      ...bindRules('run_retry_rej'),
      workerStartRule('run_retry_rej', 'ctx_live', 'task_live'),
      workerStartRule('run_retry_rej', 'ctx_unp', 'task_unp'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_unp'],
        stdout: workerShowFixture('run_retry_rej', 'ctx_unp', 'task_unp', {
          state: 'running',
          stage: 'active',
          liveness: 'alive',
          terminalState: 'active',
        }),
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
                id: 'msg_unp_fail',
                dispatchId: 'ctx_unp',
                taskId: 'task_unp',
                report: { summary: 'Failed', evidence: [], checks: [], blockers: ['err'] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: { dispatchId: 'ctx_live', state: 'stopped', processAction: 'closed_agent_terminal' },
        },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_retry_rej' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.unproven?.status === 'failed' && snap?.steps?.live?.status === 'running';
    }, 'unproven failed and live running');

    store.appendControlRequest(workflowId, {
      requestId: 'req_retry_live',
      action: 'retry',
      stepId: 'live',
      expectedAttempt: 1,
      snapshotSeq: 1,
      params: {},
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_retry_unproven',
      action: 'retry',
      stepId: 'unproven',
      expectedAttempt: 1,
      snapshotSeq: 1,
      params: {},
    });

    await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return (
        receipts.some((r) => r.requestId === 'req_retry_live') &&
        receipts.some((r) => r.requestId === 'req_retry_unproven')
      );
    }, 'retry rejections recorded');

    const { receipts } = store.readControlReceipts(workflowId);
    const byId = new Map(receipts.map((r) => [r.requestId, r]));
    assert.equal(byId.get('req_retry_live').outcome, 'rejected');
    assert.equal(byId.get('req_retry_unproven').outcome, 'rejected');
    assert.equal(byId.get('req_retry_unproven').reason, 'previous attempt is not proven ended');

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_after_rej',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
      params: {},
    });
    await runPromise;
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('question -> reply -> running -> done and stale question reply is rejected', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'ask', agent: 'antigravity', task: 'Ask user.', access: 'read', accept: 'report' },
    ],
  });

  const staleQueuedFlag = path.join(temp.home, 'stale-queued.flag');
  const replyQueuedFlag = path.join(temp.home, 'reply-queued.flag');
  const repliedFlag = path.join(temp.home, 'replied.flag');
  const fake = makeFakeOrca(
    [
      ...bindRules('run_reply_1'),
      workerStartRule('run_reply_1', 'ctx_ask_1', 'task_ask_1'),
      {
        match: ['orchestration', 'reply'],
        stdout: { ok: true, result: { id: 'msg_rep_1' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              {
                id: 'msg_q_1',
                type: 'question',
                subject: 'Which branch?',
                body: 'Please choose main or dev.',
                payload: { dispatchId: 'ctx_ask_1', taskId: 'task_ask_1' },
              },
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: staleQueuedFlag,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: replyQueuedFlag,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        once: true,
        waitForFile: repliedFlag,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_ask_done',
                dispatchId: 'ctx_ask_1',
                taskId: 'task_ask_1',
                report: { summary: 'Used main branch', evidence: ['git:main'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_reply' } },
  );

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const qSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.ask?.status === 'waiting_human' ? snap : null;
    }, 'waiting_human with question');

    assert.deepEqual(qSnap.steps.ask.question, {
      messageId: 'msg_q_1',
      text: 'Please choose main or dev.',
    });

    submitControl({
      store,
      workflowId,
      action: 'reply',
      stepId: 'ask',
      expectedAttempt: 1,
      params: { messageId: 'msg_stale_999', text: 'wrong' },
    });
    fs.writeFileSync(staleQueuedFlag, 'go', 'utf8');
    const staleReceipt = await waitForCondition(() => {
      const { receipts } = store.readControlReceipts(workflowId);
      return receipts.find((r) => r.action === 'reply');
    }, 'stale question receipt');
    assert.equal(staleReceipt.outcome, 'rejected');
    assert.equal(staleReceipt.reason, 'stale question');

    submitControl({
      store,
      workflowId,
      action: 'reply',
      stepId: 'ask',
      expectedAttempt: 1,
      params: { messageId: 'msg_q_1', text: 'Use main' },
    });
    fs.writeFileSync(replyQueuedFlag, 'go', 'utf8');

    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.ask?.status === 'running' && snap?.steps?.ask?.question === null;
    }, 'step resumed running after reply');

    fs.writeFileSync(repliedFlag, 'done', 'utf8');
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const replyCall = fake.readCalls().find((c) => c.argv[1] === 'reply');
    assert.ok(replyCall);
    assert.equal(getArgValue(replyCall.argv, '--id'), 'msg_q_1');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover via resume calls run-use, quarantines truncated tail, skips accepted steps, refuses live owner', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Step 1.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', dependsOn: ['s1'], task: 'Step 2.', access: 'read', accept: 'report' },
    ],
  });

  store.appendEvent(workflowId, {
    type: 'run_bound',
    runId: 'run_take_1',
    payload: { runId: 'run_take_1', coordinatorTerminal: 'term_dead' },
  });
  store.appendEvent(workflowId, {
    type: 'dispatch_intent',
    runId: 'run_take_1',
    stepId: 's1',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 's1.md' },
  });
  store.appendEvent(workflowId, {
    type: 'dispatched',
    runId: 'run_take_1',
    stepId: 's1',
    attempt: 1,
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    agent: 'antigravity',
    payload: { dispatchId: 'ctx_s1', taskId: 'task_s1' },
  });
  store.appendEvent(workflowId, {
    type: 'message',
    runId: 'run_take_1',
    messageId: 'msg_s1',
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    payload: doneMessage({
      id: 'msg_s1',
      dispatchId: 'ctx_s1',
      taskId: 'task_s1',
      report: { summary: 'S1 accepted', evidence: ['s1.txt:1'], checks: [], blockers: [] },
    }),
  });
  store.appendEvent(workflowId, {
    type: 'step_accepted',
    runId: 'run_take_1',
    stepId: 's1',
    attempt: 1,
    taskId: 'task_s1',
    dispatchId: 'ctx_s1',
    messageId: 'msg_s1',
    payload: { verdict: 'passed' },
  });
  store.writeSnapshot(workflowId, {
    status: 'running',
    startedAt: new Date().toISOString(),
    runId: 'run_take_1',
    coordinatorTerminal: 'term_dead',
    paused: false,
    lastSeq: 6,
    steps: {
      s1: {
        status: 'accepted',
        attempt: 1,
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        reason: null,
        verdict: 'passed',
        summary: 'S1 accepted',
        evidence: ['s1.txt:1'],
        specFile: 's1.md',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        stalled: false,
        question: null,
        window: 'released',
        attempts: [],
      },
      s2: {
        status: 'pending',
        attempt: 0,
        dispatchId: null,
        taskId: null,
        reason: null,
        verdict: null,
        summary: null,
        evidence: [],
        specFile: null,
        startedAt: null,
        endedAt: null,
        lastActivityAt: null,
        stalled: false,
        question: null,
        window: 'unknown',
        attempts: [],
      },
    },
  });

  const eventsPath = path.join(temp.home, 'workflows', workflowId, 'events.jsonl');
  fs.appendFileSync(eventsPath, '{"seq":7,"type":"truncated', 'utf8');

  const fake = makeFakeOrca(
    [
      {
        match: ['terminal', 'show'],
        stdout: { ok: true, result: { terminal: { handle: 'term_dead', state: 'closed' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: 'term_takeover_2' },
        stdout: { ok: true, result: { terminal: { handle: 'term_takeover_2' } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-use'],
        stdout: { ok: true, result: { runId: 'run_take_1', coordinatorHandle: 'term_takeover_2' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_take_1' } },
        exitCode: 0,
      },
      workerStartRule('run_take_1', 'ctx_s2', 'task_s2'),
      {
        match: ['orchestration', 'check'],
        once: true,
        stdout: {
          ok: true,
          result: {
            messages: [
              doneMessage({
                id: 'msg_s2',
                dispatchId: 'ctx_s2',
                taskId: 'task_s2',
                report: { summary: 'S2 done', evidence: ['s2.txt:1'], checks: [], blockers: [] },
              }),
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env } },
  );

  try {
    const liveToken = store.acquireOwnership(workflowId, {
      owner: `coordinator:${process.pid}@term_dead`,
      pid: process.pid,
    });
    const refusedRes = await runCli(['resume', workflowId, '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(refusedRes.exitCode, 4);
    assert.equal(parseEnvelope(refusedRes).error.code, 'ACTION_NOT_AVAILABLE');
    store.releaseOwnership(workflowId, liveToken);

    const deadToken = store.acquireOwnership(workflowId, {
      owner: 'coordinator:999999@term_dead',
      pid: 999999,
    });
    assert.ok(deadToken.generation);

    const resumeOk = await runCli(['resume', workflowId, '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(resumeOk.exitCode, 0);
    assert.equal(parseEnvelope(resumeOk).data.takeover, true);

    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.status === 'succeeded' && store.readOwnership(workflowId) === null;
    }, 'takeover settled succeeded');

    const calls = fake.readCalls().map((c) => c.argv);
    assert.ok(calls.some((argv) => argv[1] === 'run-use' && argv.includes('run_take_1')));
    const starts = calls.filter((argv) => argv[1] === 'worker-start');
    assert.equal(starts.length, 1);

    const { events, tailCorrupt } = store.readEvents(workflowId);
    assert.equal(tailCorrupt, false);
    assert.ok(events.some((ev) => ev.type === 'tail_quarantined'));
    assert.ok(events.some((ev) => ev.type === 'run_taken_over'));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('intent without receipt adopts single Orca match and marks zero matches unknown without redispatch', async () => {
  const temp1 = makeTempHome();
  const ws1 = fs.mkdtempSync(path.join(temp1.home, 'ws-'));
  const w1 = initWorkflow(temp1.home, ws1, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Do work.', access: 'read', accept: 'report' }],
  });
  w1.store.appendEvent(w1.workflowId, { type: 'run_bound', runId: 'run_rec_1', payload: { runId: 'run_rec_1' } });
  w1.store.appendEvent(w1.workflowId, {
    type: 'dispatch_intent',
    runId: 'run_rec_1',
    stepId: 's1',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 's1.md' },
  });
  const fakeAdopt = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_rec_1', coordinatorHandle: 'term_c1' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rec_1' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_adopt_1',
              dispatchId: 'ctx_adopted_1',
              taskId: 'task_adopted_1',
              report: { summary: 'Adopted ok', evidence: ['ok.txt:1'], checks: [], blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp1.env, ORCA_TERMINAL_HANDLE: 'term_c1' } });

  try {
    const out1 = await runCoordinator({
      workflowId: w1.workflowId,
      home: temp1.home,
      env: fakeAdopt.env,
      takeover: true,
    });
    assert.equal(out1.status, 'succeeded');
    assert.equal(fakeAdopt.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
    assert.ok(w1.store.readEvents(w1.workflowId).events.some((ev) => ev.type === 'intent_adopted'));
  } finally {
    fakeAdopt.cleanup();
    temp1.cleanup();
  }

  const temp2 = makeTempHome();
  const ws2 = fs.mkdtempSync(path.join(temp2.home, 'ws-'));
  const w2 = initWorkflow(temp2.home, ws2, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Do work.', access: 'read', accept: 'report' }],
  });
  w2.store.appendEvent(w2.workflowId, { type: 'run_bound', runId: 'run_rec_0', payload: { runId: 'run_rec_0' } });
  w2.store.appendEvent(w2.workflowId, {
    type: 'dispatch_intent',
    runId: 'run_rec_0',
    stepId: 's1',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 's1.md' },
  });
  const fakeZero = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_rec_0', coordinatorHandle: 'term_c2' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rec_0' } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp2.env, ORCA_TERMINAL_HANDLE: 'term_c2' } });

  try {
    const out2 = await runCoordinator({
      workflowId: w2.workflowId,
      home: temp2.home,
      env: fakeZero.env,
      takeover: true,
    });
    assert.equal(out2.status, 'unknown');
    assert.equal(fakeZero.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
    const result = w2.store.readLatestResult(w2.workflowId);
    assert.equal(result.steps.s1.status, 'unknown');
    assert.match(result.reasons[0], /intent:/);
    assert.match(result.reasons[0], /orca orchestration inbox --run run_rec_0/);
  } finally {
    fakeZero.cleanup();
    temp2.cleanup();
  }
});

test('stall diagnostics marks stalled true after stallAfterMs without stopping and agentWait=null does not clear escalation', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'slow', agent: 'antigravity', task: 'Slow work.', access: 'read', accept: 'report' }],
  });

  const fake = makeFakeOrca([
    ...bindRules('run_stall_1'),
    workerStartRule('run_stall_1', 'ctx_slow', 'task_slow'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_esc_1',
              type: 'escalation',
              subject: 'Need human',
              body: 'Permission prompt waiting',
              payload: { dispatchId: 'ctx_slow', taskId: 'task_slow' },
            },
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
      match: ['orchestration', 'worker-show'],
      stdout: workerShowFixture('run_stall_1', 'ctx_slow', 'task_slow', {
        state: 'running',
        stage: 'active',
        liveness: 'alive',
        terminalState: 'active',
        observation: { agentWait: null },
      }),
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      stdout: { ok: true, result: { text: 'waiting...' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-stop'],
      stdout: {
        ok: true,
        result: { dispatchId: 'ctx_slow', state: 'stopped', processAction: 'closed_agent_terminal' },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stall' } });

  try {
    const runPromise = runCoordinator({
      workflowId,
      home: temp.home,
      env: fake.env,
      stallAfterMs: 150,
    });
    const stalledSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.slow?.stalled === true ? snap : null;
    }, 'step stalled true');

    assert.equal(stalledSnap.steps.slow.status, 'waiting_human');
    assert.ok(stalledSnap.steps.slow.question);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);
    assert.ok(store.readEvents(workflowId).events.some((ev) => ev.type === 'stall_suspected'));

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_stall',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: stalledSnap.lastSeq,
      params: {},
    });
    await runPromise;
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('inspect --keep-open and --release enforce settled and identity rules', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'done', agent: 'antigravity', task: 'Done step.', access: 'read', accept: 'report' },
      { id: 'active', agent: 'antigravity', task: 'Active step.', access: 'read', accept: 'report' },
      { id: 'ret', agent: 'antigravity', task: 'Retained step.', access: 'read', accept: 'report' },
      { id: 'unk', agent: 'antigravity', task: 'Unknown step.', access: 'read', accept: 'report' },
    ],
  });

  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_win_1',
    coordinatorTerminal: 'term_c',
    paused: false,
    steps: {
      done: { status: 'accepted', attempt: 1, dispatchId: 'ctx_done', taskId: 'task_done', window: 'open' },
      active: { status: 'running', attempt: 1, dispatchId: 'ctx_active', taskId: 'task_active', window: 'open' },
      ret: { status: 'accepted', attempt: 1, dispatchId: 'ctx_ret', taskId: 'task_ret', window: 'retained' },
      unk: { status: 'accepted', attempt: 1, dispatchId: null, taskId: null, window: 'unknown' },
    },
  });

  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-keep-open'],
      stdout: { ok: true, result: { dispatchId: 'ctx_active', state: 'retained' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_done'],
      stdout: workerShowFixture('run_win_1', 'ctx_done', 'task_done', { terminalState: 'reclaimable' }),
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-release'],
      matchContains: ['ctx_done'],
      stdout: { ok: true, result: { dispatchId: 'ctx_done', state: 'released', processAction: 'closed_agent_terminal', archive: 'ok' } },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const keepRes = await runCli(['inspect', workflowId, 'active', '--keep-open', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(keepRes.exitCode, 0);
    assert.equal(parseEnvelope(keepRes).data.window, 'retained');

    const relUnsettled = await runCli(['inspect', workflowId, 'active', '--release', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(relUnsettled.exitCode, 4);
    assert.equal(parseEnvelope(relUnsettled).error.code, 'STEP_NOT_SETTLED');

    const relRetained = await runCli(['inspect', workflowId, 'ret', '--release', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(relRetained.exitCode, 4);
    assert.equal(parseEnvelope(relRetained).error.code, 'WINDOW_PROTECTED');

    const relUnknown = await runCli(['inspect', workflowId, 'unk', '--release', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(relUnknown.exitCode, 4);
    assert.equal(parseEnvelope(relUnknown).error.code, 'IDENTITY_UNPROVEN');

    const relOk = await runCli(['inspect', workflowId, 'done', '--release', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(relOk.exitCode, 0);
    assert.equal(parseEnvelope(relOk).data.window, 'released');

    const statusRes = await runCli(['status', workflowId, '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(statusRes.exitCode, 0);
    assert.equal(parseEnvelope(statusRes).data.steps.done.window, 'open');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('cross-workflow write lock serializes overlapping writers, releases on accept, and keeps lock on unproven stop', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const wA = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'wa', agent: 'antigravity', task: 'Write A.', access: 'write', paths: ['src/shared.js'], accept: 'review' }],
  });
  const wB = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'wb', agent: 'antigravity', task: 'Write B.', access: 'write', paths: ['src'], accept: 'review' }],
  });

  const fakeA = makeFakeOrca([
    ...bindRules('run_lock_a'),
    workerStartRule('run_lock_a', 'ctx_wa', 'task_wa'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_wa',
              dispatchId: 'ctx_wa',
              taskId: 'task_wa',
              report: { summary: 'WA done', evidence: ['src/shared.js:1'], checks: [], blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      delayMs: 80,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_lock_a' } });

  const fakeB = makeFakeOrca([
    ...bindRules('run_lock_b'),
    workerStartRule('run_lock_b', 'ctx_wb', 'task_wb'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_wb',
              dispatchId: 'ctx_wb',
              taskId: 'task_wb',
              report: { summary: 'WB done', evidence: ['src/shared.js:2'], checks: [], blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      delayMs: 80,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_lock_b' } });

  try {
    const runA = runCoordinator({ workflowId: wA.workflowId, home: temp.home, env: fakeA.env });
    const waitA = await waitForCondition(() => {
      const snap = wA.store.readSnapshot(wA.workflowId);
      return snap?.steps?.wa?.status === 'awaiting_acceptance' ? snap : null;
    }, 'wa awaiting_acceptance');

    const runB = runCoordinator({ workflowId: wB.workflowId, home: temp.home, env: fakeB.env });
    const blockedB = await waitForCondition(() => {
      const snap = wB.store.readSnapshot(wB.workflowId);
      return snap?.steps?.wb?.reason && snap.steps.wb.reason.includes(wA.workflowId) ? snap : null;
    }, 'wb waiting for lock held by wA');

    assert.match(blockedB.steps.wb.reason, new RegExp(wA.workflowId));
    assert.match(blockedB.steps.wb.reason, /wa/);
    assert.equal(fakeB.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);

    wA.store.appendControlRequest(wA.workflowId, {
      requestId: 'req_acc_wa',
      action: 'accept',
      stepId: 'wa',
      expectedAttempt: 1,
      snapshotSeq: waitA.lastSeq,
      params: {},
    });
    assert.equal((await runA).status, 'succeeded');

    const waitB = await waitForCondition(() => {
      const snap = wB.store.readSnapshot(wB.workflowId);
      return snap?.steps?.wb?.status === 'awaiting_acceptance' ? snap : null;
    }, 'wb awaiting_acceptance after wa released lock');

    wB.store.appendControlRequest(wB.workflowId, {
      requestId: 'req_acc_wb',
      action: 'accept',
      stepId: 'wb',
      expectedAttempt: 1,
      snapshotSeq: waitB.lastSeq,
      params: {},
    });
    assert.equal((await runB).status, 'succeeded');

    const locks = createWriteLockManager(temp.home);
    assert.equal(locks.list({ workspaceRoot: workspace }).length, 0);

    const wC = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 'wc', agent: 'antigravity', task: 'Write C.', access: 'write', paths: ['src/unproven.js'], accept: 'review' }],
    });
    const fakeC = makeFakeOrca([
      ...bindRules('run_lock_c'),
      workerStartRule('run_lock_c', 'ctx_wc', 'task_wc'),
      {
        match: ['orchestration', 'check'],
        delayMs: 80,
        stdout: { ok: true, result: { messages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: { ok: true, result: { dispatchId: 'ctx_wc', state: 'unknown', processAction: 'none' } },
        exitCode: 0,
      },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_lock_c' } });

    try {
      const runC = runCoordinator({ workflowId: wC.workflowId, home: temp.home, env: fakeC.env });
      const wcRunning = await waitForCondition(() => {
        const snap = wC.store.readSnapshot(wC.workflowId);
        return snap?.steps?.wc?.status === 'running' ? snap : null;
      }, 'wc running');
      wC.store.appendControlRequest(wC.workflowId, {
        requestId: 'req_stop_wc',
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: wcRunning.lastSeq,
        params: {},
      });
      const outC = await runC;
      assert.equal(outC.status, 'unknown');
      const held = locks.list({ workspaceRoot: workspace });
      assert.equal(held.length, 1);
      assert.equal(held[0].workflowId, wC.workflowId);
      assert.equal(held[0].stepId, 'wc');
    } finally {
      fakeC.cleanup();
    }
  } finally {
    fakeA.cleanup();
    fakeB.cleanup();
    temp.cleanup();
  }
});
