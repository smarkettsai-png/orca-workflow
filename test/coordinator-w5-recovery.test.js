import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { submitControl } from '../src/control/index.js';
import { runCoordinator, startTakeoverCoordinator } from '../src/coordinator/index.js';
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
    const value = await predicate();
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
  const withTitles = {
    title: 'W5 recovery test',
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
      startedAt: null,
      endedAt: null,
      lastActivityAt: null,
      stalled: false,
      question: null,
      window: 'unknown',
      attempts: [],
      terminal: null,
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

function ownedWorkerShowRule(runId, dispatchId, taskId) {
  return {
    match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'],
    stdout: { ok: true, result: {
      runId, dispatchId, taskId, terminal: `term_${dispatchId}`, state: 'running', workspace: 'ws_1::ws',
      liveness: 'alive', terminalState: 'active', observation: { exactWorker: true },
    } },
  };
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

function doneMessage({ id, dispatchId, taskId, report, outcome = 'succeeded', extraPayload = {} }) {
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
      ...extraPayload,
    },
  };
}

function getArgValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index === -1 || index + 1 >= argv.length ? null : argv[index + 1];
}

test('retry of a failed step during live workflow runs new attempt with --retry-of, ignores late old dispatch, records terminal, and runs dependents', async () => {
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
      workerStartRule('run_retry_live', 'ctx_flaky_2', 'task_flaky_1'),
      workerStartRule('run_retry_live', 'ctx_after_1', 'task_after_1'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_flaky_1'],
        stdout: workerShowFixture('run_retry_live', 'ctx_flaky_1', 'task_flaky_1', {
          state: 'failed',
          terminalState: 'released',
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
                taskId: 'task_flaky_1',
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

    assert.equal(failedSnap.steps.flaky.terminal, 'term_ctx_flaky_1');
    assert.equal(failedSnap.steps.flaky.window, 'released');

    await submitControl({
      store,
      workflowId,
      action: 'retry',
      stepId: 'flaky',
      env: fake.env,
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
    assert.equal(store.readSnapshot(workflowId).steps.flaky.terminal, 'term_ctx_flaky_2');

    const starts = fake.readCalls().filter((c) => c.argv[1] === 'worker-start').map((c) => c.argv);
    const retryStart = starts.find((argv) => getArgValue(argv, '--retry-of') === 'ctx_flaky_1');
    assert.ok(retryStart);
    assert.equal(getArgValue(retryStart, '--task'), 'task_flaky_1');
    assert.equal(retryStart.includes('--spec-file'), false);

    const { events } = store.readEvents(workflowId);
    const staleEvent = events.find(
      (ev) => ev.type === 'message_ignored' && ev.messageId === 'msg_flaky_1_late',
    );
    assert.ok(staleEvent);
    assert.equal(staleEvent.payload.reason, 'stale dispatch');
    const msgEvent = events.find((ev) => ev.type === 'message' && ev.messageId === 'msg_flaky_2');
    assert.equal(msgEvent.stepId, 'flaky');
    assert.equal(msgEvent.attempt, 2);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('retry on a settled workflow takes over, produces result version 2, preserves version 1, and refusal writes no request', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'rev', agent: 'antigravity', task: 'Review.', access: 'write', paths: ['src/app.js'], accept: 'review' },
      { id: 'next', agent: 'antigravity', dependsOn: ['rev'], task: 'Next.', access: 'read', accept: 'report' },
    ],
  });

  const fakeActiveOld = makeFakeOrca(
    [
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_r1'],
        stdout: workerShowFixture('run_settled_retry', 'ctx_r1', 'task_r1', { state: 'failed' }),
        exitCode: 0,
      },
      {
        match: ['terminal', 'show'],
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_old', state: 'open' } } },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env } },
  );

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
      workerStartRule('run_settled_retry', 'ctx_r2', 'task_r1'),
      workerStartRule('run_settled_retry', 'ctx_n1', 'task_n1'),
      {
        match: ['orchestration', 'worker-show'],
        matchContains: ['ctx_r1'],
        stdout: workerShowFixture('run_settled_retry', 'ctx_r1', 'task_r1', {
          state: 'failed',
          terminalState: 'released',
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
                id: 'msg_r1',
                dispatchId: 'ctx_r1',
                taskId: 'task_r1',
                report: { summary: 'Attempt 1', evidence: ['src/app.js:1'], checks: [], attachments: ['old.log'], blockers: [] },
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
                taskId: 'task_r1',
                report: { summary: 'Attempt 2 ok', evidence: ['src/app.js:2'], checks: [{ name: 'unit', status: 'passed', evidence: 'v2' }], blockers: [] },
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
    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.status === 'awaiting_acceptance' ? snap : null;
    }, 'rev awaiting_acceptance');
    await submitControl({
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
    assert.equal(store.readSnapshot(workflowId).steps.rev.window, 'released');

    const reqCountBeforeRefusal = store.readControlRequests(workflowId).requests.length;
    await assert.rejects(
      () => submitControl({
        store,
        workflowId,
        action: 'retry',
        stepId: 'rev',
        env: fakeActiveOld.env,
        home: temp.home,
      }),
      (err) => err.code === 'TAKEOVER_REFUSED',
    );
    assert.equal(store.readControlRequests(workflowId).requests.length, reqCountBeforeRefusal);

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

    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.rev?.attempt === 2 && snap?.steps?.rev?.status === 'awaiting_acceptance'
        ? snap
        : null;
    }, 'rev attempt 2 awaiting_acceptance');
    const rev = store.readSnapshot(workflowId).steps.rev;
    assert.equal(rev.attachments, undefined);
    assert.deepEqual(rev.checks, [{ name: 'unit', status: 'passed', evidence: 'v2' }]);
    const retry = fake.readCalls().find((call) => call.argv.includes('--retry-of')).argv;
    assert.equal(getArgValue(retry, '--task'), 'task_r1');
    assert.equal(retry.includes('--spec-file'), false);

    await submitControl({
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
    assert.equal(v2.steps.rev.attempt, 2);
    assert.equal(v2.steps.rev.dispatchId, 'ctx_r2');
    assert.deepEqual(v2.steps.rev.checks, rev.checks);
    assert.equal(v2.steps.next.status, 'accepted');
  } finally {
    fakeActiveOld.cleanup();
    fake.cleanup();
    temp.cleanup();
  }
});

for (const [failure, legacy] of [['run-use failure', false], ['run-current mismatch', true]]) {
  test(`fix4 retry survives ${failure} (${legacy ? 'legacy' : 'current'} result)`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const runId = 'run_retry_binding';
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1, steps: [{ id: 'a', agent: 'antigravity', task: 'Try again.', access: 'read', accept: 'report' }],
    });
    const oldStep = { status: 'failed', attempt: 1, dispatchId: 'ctx_old', taskId: 'task_original', terminal: 'term_ctx_old', window: 'released' };
    const bound = store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    const v1 = store.writeResult(workflowId, {
      status: 'failed', steps: { a: oldStep }, reasons: ['Attempt 1 failed'], pendingCleanup: [],
      ...(legacy ? {} : { settlement: { runId, afterSeq: bound.seq, receipts: [] } }),
    });
    store.appendEvent(workflowId, { type: 'settled', runId, payload: { status: 'failed', version: 1 } });
    const oldSnapshot = store.writeSnapshot(workflowId, {
      status: 'failed', runId, coordinatorTerminal: 'term_old', steps: { a: oldStep },
    });
    function terminalRules(handle) {
      return [
        { match: ['terminal', 'show'], stdout: { ok: true, result: { terminal: { handle: 'term_old', state: 'closed' } } } },
        { match: ['terminal', 'create'], spawnCommand: true, env: { ORCA_TERMINAL_HANDLE: handle }, stdout: { ok: true, result: { terminal: { handle } } } },
        { match: ['terminal', 'close'], stdout: { ok: true, result: {} } },
        { match: ['orchestration', 'worker-show'], matchContains: ['ctx_old'], stdout: workerShowFixture(runId, 'ctx_old', 'task_original', { state: 'failed' }) },
      ];
    }
    const failed = makeFakeOrca([
      ...terminalRules('term_failed'),
      failure === 'run-use failure'
        ? { match: ['orchestration', 'run-use'], exitCode: 1 }
        : { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_failed' } } },
      ...bindRules('run_wrong'),
    ], { env: temp.env });
    t.after(failed.cleanup);
    const retry = (env) => submitControl({ store, workflowId, action: 'retry', stepId: 'a', home: temp.home, env });
    await assert.rejects(() => retry(failed.env), { code: 'TAKEOVER_FAILED' });
    assert.deepEqual(store.readLatestResult(workflowId), v1);
    assert.deepEqual(store.readSnapshot(workflowId), oldSnapshot);
    assert.deepEqual(store.readControlRequests(workflowId).requests, []);
    const failureEvents = store.readEvents(workflowId).events;
    assert.equal(failureEvents.at(-1).type, 'takeover_failed');
    assert.equal(failureEvents.some(({ type }) => ['run_taken_over', 'settlement_recovered'].includes(type)), false);
    assert.equal(failed.readCalls().some(({ argv }) => argv[1] === 'worker-start'), false);

    const recovered = makeFakeOrca([
      ...terminalRules('term_recovered'),
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_recovered' } } },
      ...bindRules(runId),
      workerStartRule(runId, 'ctx_new', 'task_original'),
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [
        doneMessage({ id: 'msg_new', dispatchId: 'ctx_new', taskId: 'task_original', report: { summary: 'Retried', evidence: ['ok:1'], checks: [], blockers: [] } }),
      ] } } },
    ], { env: temp.env });
    t.after(recovered.cleanup);
    const { requestId } = await retry(recovered.env);
    const result = await waitForCondition(() => store.readResult(workflowId, 2), 'successful retry result');
    assert.equal(result.status, 'succeeded');
    assert.equal(result.steps.a.attempt, 2);
    assert.deepEqual(store.readResult(workflowId, 1), v1);
    assert.ok(store.readControlReceipts(workflowId).receipts.some((r) => r.requestId === requestId && r.outcome === 'applied'));
    assert.equal(recovered.readCalls().filter(({ argv }) => argv[1] === 'worker-start').length, 1);
    await waitForCondition(() => store.readOwnership(workflowId) === null, 'retry coordinator exited');
  });
}

for (const action of ['stop', 'resume']) {
  test(`fix4 two takeovers recover a partial ${action} receipt`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const runId = 'run_receipt_tail';
    const { store, workflowId } = initWorkflow(temp.home, temp.home, {
      version: 1, steps: [{ id: 'a', agent: 'antigravity', task: 'Do not start.', access: 'read', accept: 'report' }],
    });
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    if (action === 'resume') {
      store.writeSnapshot(workflowId, { ...store.readSnapshot(workflowId), status: 'paused', paused: true, runId });
    }
    const prefix = store.appendControlReceipt(workflowId, { requestId: 'req_prefix', action: 'pause', outcome: 'rejected', reason: 'prefix' });
    const requestId = 'req_torn';
    store.appendControlRequest(workflowId, { requestId, action });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId } } },
      ...bindRules(runId),
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_recover' } });
    t.after(fake.cleanup);
    const opts = { workflowId, home: temp.home, env: fake.env, takeover: true };
    const writeSync = fs.writeSync;
    const torn = t.mock.method(fs, 'writeSync', (fd, buffer, ...args) => {
      const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : '';
      if (text.startsWith(`{"requestId":"${requestId}","action":"${action}","outcome":"applied"`)) {
        writeSync(fd, buffer.subarray(0, 19));
        fs.fsyncSync(fd);
        throw new Error('simulated torn receipt');
      }
      return writeSync(fd, buffer, ...args);
    });
    try {
      await assert.rejects(() => runCoordinator(opts), /simulated torn receipt/);
    } finally {
      torn.mock.restore();
    }
    const dir = path.join(store.root, 'workflows', workflowId);
    const receiptsPath = path.join(dir, 'control-receipts.jsonl');
    const tornBytes = fs.readFileSync(receiptsPath);
    const validPrefix = tornBytes.subarray(0, tornBytes.indexOf(10) + 1);
    assert.deepEqual(store.readControlReceipts(workflowId), { receipts: [prefix], tailCorrupt: true });
    if (action === 'resume') {
      store.appendControlRequest(workflowId, { requestId: 'req_stop_after_resume', action: 'stop' });
    }
    const requestsPath = path.join(dir, 'control-requests.jsonl');
    const requests = fs.readFileSync(requestsPath);
    for (let i = 0; i < 2; i += 1) {
      const result = await runCoordinator(opts);
      assert.equal(result.status, 'cancelled');
      assert.equal(result.result.version, 1);
    }
    const { receipts, tailCorrupt } = store.readControlReceipts(workflowId);
    assert.equal(tailCorrupt, false);
    assert.deepEqual(receipts[0], prefix);
    const expected = [[requestId, action, 'applied']];
    if (action === 'resume') expected.push(['req_stop_after_resume', 'stop', 'applied']);
    assert.deepEqual(receipts.slice(1).map((r) => [r.requestId, r.action, r.outcome]), expected);
    assert.deepEqual(fs.readFileSync(receiptsPath).subarray(0, validPrefix.length), validPrefix);
    const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('control-receipts.corrupt-'));
    assert.equal(quarantined.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, quarantined[0])), tornBytes.subarray(validPrefix.length));
    assert.deepEqual(fs.readFileSync(requestsPath), requests);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter(({ type }) => type === 'settled').length, 1);
    assert.equal(events.filter(({ type }) => type === 'resumed').length, action === 'resume' ? 1 : 0);
    assert.equal(fake.readCalls().some(({ argv }) => argv[1] === 'worker-start'), false);
  });
}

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
      ownedWorkerShowRule('run_retry_rej', 'ctx_live', 'task_live'),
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

    const { receivedAt, ...question } = qSnap.steps.ask.question;
    assert.ok(Number.isFinite(Date.parse(receivedAt)));
    assert.deepEqual(question, {
      messageId: 'msg_q_1',
      text: 'Please choose main or dev.',
    });

    await submitControl({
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

    await submitControl({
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

test('takeover serializes parallel calls, refuses dead pid with active terminal, unpauses paused workflow, and closes terminal on COORDINATOR_NOT_READY', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'Step 1.', access: 'read', accept: 'report' },
    ],
  });
  store.appendEvent(workflowId, {
    type: 'run_bound',
    runId: 'run_par_1',
    payload: { runId: 'run_par_1', coordinatorTerminal: 'term_dead' },
  });
  store.appendEvent(workflowId, { type: 'paused', runId: 'run_par_1', payload: {} });
  store.writeSnapshot(workflowId, {
    status: 'paused',
    startedAt: new Date().toISOString(),
    runId: 'run_par_1',
    coordinatorTerminal: 'term_dead',
    paused: true,
    steps: {
      s1: {
        status: 'pending',
        attempt: 0,
        dispatchId: null,
        taskId: null,
        terminal: null,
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

  const fakeActiveTerm = makeFakeOrca([
    {
      match: ['terminal', 'show'],
      stdout: { ok: true, result: { terminal: { handle: 'term_dead', state: 'open' } } },
      exitCode: 0,
    },
  ], { env: temp.env });

  const fakePar = makeFakeOrca([
    {
      match: ['terminal', 'show'],
      stdout: { ok: true, result: { terminal: { handle: 'term_dead', state: 'closed' } } },
      exitCode: 0,
    },
    {
      match: ['terminal', 'create'],
      spawnCommand: true,
      env: { ORCA_TERMINAL_HANDLE: 'term_takeover_par' },
      stdout: { ok: true, result: { terminal: { handle: 'term_takeover_par' } } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-use'],
      stdout: { ok: true, result: { runId: 'run_par_1', coordinatorHandle: 'term_takeover_par' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId: 'run_par_1' } },
      exitCode: 0,
    },
    workerStartRule('run_par_1', 'ctx_par_1', 'task_par_1'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_par_1',
              dispatchId: 'ctx_par_1',
              taskId: 'task_par_1',
              report: { summary: 'Done after unpause', evidence: ['ok:1'], checks: [], blockers: [] },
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
  ], { env: temp.env });

  try {
    store.acquireOwnership(workflowId, { owner: 'coordinator:999999@term_dead', pid: 999999 });
    await assert.rejects(
      () => startTakeoverCoordinator({ workflowId, home: temp.home, env: fakeActiveTerm.env }),
      (err) => err.code === 'TAKEOVER_REFUSED',
    );

    const results = await Promise.allSettled([
      startTakeoverCoordinator({ workflowId, home: temp.home, env: fakePar.env }),
      startTakeoverCoordinator({ workflowId, home: temp.home, env: fakePar.env }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(fakePar.readCalls().filter((c) => c.argv[1] === 'create').length, 1);

    await submitControl({
      store,
      workflowId,
      action: 'resume',
      env: fakePar.env,
      home: temp.home,
    });
    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.status === 'succeeded' && store.readOwnership(workflowId) === null;
    }, 'parallel takeover unpaused and settled');
  } finally {
    fakeActiveTerm.cleanup();
    fakePar.cleanup();
    temp.cleanup();
  }

  const tempPaused = makeTempHome();
  const wsPaused = fs.mkdtempSync(path.join(tempPaused.home, 'ws-'));
  const p = initWorkflow(tempPaused.home, wsPaused, {
    version: 1,
    steps: [{ id: 'p1', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' }],
  });
  p.store.appendEvent(p.workflowId, {
    type: 'run_bound',
    runId: 'run_p_unp',
    payload: { runId: 'run_p_unp', coordinatorTerminal: 'term_p_dead' },
  });
  p.store.appendEvent(p.workflowId, { type: 'paused', runId: 'run_p_unp', payload: {} });
  p.store.writeSnapshot(p.workflowId, {
    status: 'paused',
    runId: 'run_p_unp',
    coordinatorTerminal: 'term_p_dead',
    paused: true,
    steps: {
      p1: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, window: 'unknown', attempts: [] },
    },
  });
  p.store.acquireOwnership(p.workflowId, { owner: 'coordinator:999999@term_p_dead', pid: 999999 });
  const fakeUnpause = makeFakeOrca([
    { match: ['terminal', 'show'], stdout: { ok: true, result: { terminal: { handle: 'term_p_dead', state: 'closed' } } }, exitCode: 0 },
    { match: ['terminal', 'create'], spawnCommand: true, env: { ORCA_TERMINAL_HANDLE: 'term_p_new' }, stdout: { ok: true, result: { terminal: { handle: 'term_p_new' } } }, exitCode: 0 },
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_p_unp', coordinatorHandle: 'term_p_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_p_unp' } }, exitCode: 0 },
    workerStartRule('run_p_unp', 'ctx_p1', 'task_p1'),
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_p1', dispatchId: 'ctx_p1', taskId: 'task_p1', report: { summary: 'ok', evidence: ['e:1'], checks: [], blockers: [] } })] } },
      exitCode: 0,
    },
    { match: ['terminal', 'close'], stdout: { ok: true, result: {} }, exitCode: 0 },
  ], { env: tempPaused.env });
  try {
    const cliRes = await runCli(['resume', p.workflowId, '--yes', '--json'], { cwd: wsPaused, env: fakeUnpause.env });
    assert.equal(cliRes.exitCode, 0);
    assert.ok(parseEnvelope(cliRes).data.requestId);
    await waitForCondition(() => p.store.readSnapshot(p.workflowId)?.status === 'succeeded', 'paused takeover unpaused to succeeded');
  } finally {
    fakeUnpause.cleanup();
    tempPaused.cleanup();
  }

  const tempTimeout = makeTempHome();
  const wsTimeout = fs.mkdtempSync(path.join(tempTimeout.home, 'ws-'));
  const t = initWorkflow(tempTimeout.home, wsTimeout, {
    version: 1,
    steps: [{ id: 't1', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' }],
  });
  t.store.appendEvent(t.workflowId, { type: 'run_bound', runId: 'run_to', payload: { runId: 'run_to' } });
  const fakeTimeout = makeFakeOrca([
    { match: ['terminal', 'create'], stdout: { ok: true, result: { terminal: { handle: 'term_orphan' } } }, exitCode: 0 },
    { match: ['terminal', 'close'], stdout: { ok: true, result: {} }, exitCode: 0 },
  ], { env: tempTimeout.env });
  try {
    await assert.rejects(
      () => startTakeoverCoordinator({ workflowId: t.workflowId, home: tempTimeout.home, env: fakeTimeout.env, readyTimeoutMs: 120 }),
      (err) => err.code === 'COORDINATOR_NOT_READY',
    );
    const closeCall = fakeTimeout.readCalls().find((c) => c.argv[0] === 'terminal' && c.argv[1] === 'close');
    assert.ok(closeCall);
    assert.equal(getArgValue(closeCall.argv, '--terminal'), 'term_orphan');
    assert.equal(t.store.readOwnership(t.workflowId), null);
  } finally {
    fakeTimeout.cleanup();
    tempTimeout.cleanup();
  }
});

test('intent reconciliation adopts matching dispatch, leaves two candidates unknown, isolates parallel intents, and skips old attempt dispatch', async () => {
  const tempMatch = makeTempHome();
  const wsMatch = fs.mkdtempSync(path.join(tempMatch.home, 'ws-'));
  const m = initWorkflow(tempMatch.home, wsMatch, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'One.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Two.', access: 'read', accept: 'report' },
    ],
  });
  m.store.appendEvent(m.workflowId, { type: 'run_bound', runId: 'run_rec_par', payload: { runId: 'run_rec_par' } });
  m.store.appendEvent(m.workflowId, {
    type: 'dispatch_intent',
    runId: 'run_rec_par',
    stepId: 's1',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 's1-1.md' },
  });
  m.store.appendEvent(m.workflowId, {
    type: 'dispatch_intent',
    runId: 'run_rec_par',
    stepId: 's2',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 's2-1.md' },
  });
  function history(runId, input) {
    return { ...doneMessage(input), run_id: runId, from_handle: `term_${input.dispatchId}`, to_handle: `run:${runId}` };
  }
  function dispatchRule(runId, taskId, dispatchId) {
    return {
      match: ['orchestration', 'dispatch-show'], matchContains: [taskId],
      stdout: { ok: true, result: { dispatch: { id: dispatchId, run_id: runId, task_id: taskId, assignee_handle: `term_${dispatchId}` } } },
    };
  }
  const fakeParMatch = makeFakeOrca([
    dispatchRule('run_rec_par', 'task_s1_match', 'ctx_s1_match'),
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_rec_par', coordinatorHandle: 'term_c' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rec_par' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_old_att',
              dispatchId: 'ctx_old_1',
              taskId: 'task_old_1',
              report: { summary: 'Old', evidence: ['old:1'], checks: [], blockers: [] },
              extraPayload: { specFile: 's1-1.md' },
            }),
            history('run_rec_par', {
              id: 'msg_s1_match',
              dispatchId: 'ctx_s1_match',
              taskId: 'task_s1_match',
              report: { summary: 'S1 adopted', evidence: ['s1:1'], checks: [], blockers: [] },
              extraPayload: { specFile: 's1-1.md' },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...tempMatch.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
  m.store.writeSnapshot(m.workflowId, {
    status: 'running',
    runId: 'run_rec_par',
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      s1: { status: 'dispatching', attempt: 1, dispatchId: null, attempts: [{ attempt: 0, dispatchId: 'ctx_old_1', status: 'failed', reason: 'old' }] },
      s2: { status: 'dispatching', attempt: 1, dispatchId: null, attempts: [] },
    },
  });
  try {
    const out = await runCoordinator({
      workflowId: m.workflowId,
      home: tempMatch.home,
      env: fakeParMatch.env,
      takeover: true,
    });
    assert.equal(out.status, 'unknown');
    const result = m.store.readLatestResult(m.workflowId);
    assert.equal(result.steps.s1.dispatchId, 'ctx_s1_match');
    assert.equal(result.steps.s1.status, 'accepted');
    assert.equal(result.steps.s2.status, 'unknown');
    assert.equal(result.steps.s2.dispatchId, null);
    assert.equal(fakeParMatch.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
  } finally {
    fakeParMatch.cleanup();
    tempMatch.cleanup();
  }

  const tempTwo = makeTempHome();
  const wsTwo = fs.mkdtempSync(path.join(tempTwo.home, 'ws-'));
  const tw = initWorkflow(tempTwo.home, wsTwo, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Dup.', access: 'read', accept: 'report' }],
  });
  tw.store.appendEvent(tw.workflowId, { type: 'run_bound', runId: 'run_rec_2', payload: { runId: 'run_rec_2' } });
  tw.store.appendEvent(tw.workflowId, {
    type: 'dispatch_intent',
    runId: 'run_rec_2',
    stepId: 's1',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 'dup.md' },
  });
  const fakeTwo = makeFakeOrca([
    dispatchRule('run_rec_2', 't_a', 'ctx_a'),
    dispatchRule('run_rec_2', 't_b', 'ctx_b'),
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_rec_2', coordinatorHandle: 'term_c2' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_rec_2' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            history('run_rec_2', { id: 'm1', dispatchId: 'ctx_a', taskId: 't_a', report: { summary: 'A', evidence: ['a:1'], checks: [], blockers: [] }, extraPayload: { specFile: 'dup.md' } }),
            history('run_rec_2', { id: 'm2', dispatchId: 'ctx_b', taskId: 't_b', report: { summary: 'B', evidence: ['b:1'], checks: [], blockers: [] }, extraPayload: { specFile: 'dup.md' } }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...tempTwo.env, ORCA_TERMINAL_HANDLE: 'term_c2' } });
  try {
    const out = await runCoordinator({
      workflowId: tw.workflowId,
      home: tempTwo.home,
      env: fakeTwo.env,
      takeover: true,
    });
    assert.equal(out.status, 'unknown');
    assert.match(tw.store.readLatestResult(tw.workflowId).reasons[0], /2 matching Orca dispatches/);
    assert.equal(fakeTwo.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 0);
  } finally {
    fakeTwo.cleanup();
    tempTwo.cleanup();
  }
});

test('stall diagnostics stalls on unchanged worker-read, clears on new text, and makes zero worker-stop or reply calls', async () => {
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
      delayMs: 90,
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
      once: true,
      stdout: { ok: true, result: { text: 'step 1...' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: { ok: true, result: { text: 'step 1...' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      stdout: { ok: true, result: { source: 'terminal', terminal: { tail: ['step 2 new output!'] } } },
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
      stallAfterMs: 120,
    });
    const stalledSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.slow?.stalled === true ? snap : null;
    }, 'step stalled true');

    assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-show'), true);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'reply').length, 0);
    assert.ok(store.readEvents(workflowId).events.some((ev) => ev.type === 'stall_suspected'));

    await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.slow?.stalled === false && snap?.steps?.slow?.lastActivityAt !== stalledSnap.steps.slow.lastActivityAt;
    }, 'stall cleared on new worker-read text');

    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-stop').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'reply').length, 0);

    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_stall',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    await runPromise;
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('inspect --keep-open checks identity and --release refuses failed step reported alive', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [
      { id: 'failedAlive', agent: 'antigravity', task: 'Failed alive.', access: 'read', accept: 'report' },
      { id: 'mismatch', agent: 'antigravity', task: 'Mismatch.', access: 'read', accept: 'report' },
      { id: 'done', agent: 'antigravity', task: 'Done.', access: 'read', accept: 'report' },
    ],
  });

  store.writeSnapshot(workflowId, {
    status: 'failed',
    runId: 'run_win_2',
    coordinatorTerminal: 'term_c',
    paused: false,
    steps: {
      failedAlive: { status: 'failed', attempt: 1, dispatchId: 'ctx_fa', taskId: 'task_fa', terminal: 'term_ctx_fa', window: 'open' },
      mismatch: { status: 'accepted', attempt: 1, dispatchId: 'ctx_mm', taskId: 'task_expected', terminal: 'term_ctx_mm', window: 'open' },
      done: { status: 'accepted', attempt: 1, dispatchId: 'ctx_dn', taskId: 'task_dn', terminal: 'term_ctx_dn', window: 'open' },
    },
  });

  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_fa'],
      stdout: workerShowFixture('run_win_2', 'ctx_fa', 'task_fa', {
        state: 'failed',
        liveness: 'alive',
        terminalState: 'active',
      }),
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_mm'],
      stdout: workerShowFixture('run_win_2', 'ctx_mm', 'task_other', {
        terminalState: 'reclaimable',
      }),
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_dn'],
      stdout: workerShowFixture('run_win_2', 'ctx_dn', 'task_dn', {
        liveness: 'exited',
        terminalState: 'reclaimable',
      }),
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-keep-open'],
      matchContains: ['ctx_dn'],
      stdout: { ok: true, result: { dispatchId: 'ctx_dn', state: 'retained' } },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const relAlive = await runCli(['inspect', workflowId, 'failedAlive', '--release', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(relAlive.exitCode, 4);
    assert.equal(parseEnvelope(relAlive).error.code, 'STEP_NOT_ENDED');

    const keepMismatch = await runCli(['inspect', workflowId, 'mismatch', '--keep-open', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(keepMismatch.exitCode, 4);
    assert.equal(parseEnvelope(keepMismatch).error.code, 'IDENTITY_UNPROVEN');

    const beforeKeep = store.readSnapshot(workflowId);
    const keepOk = await runCli(['inspect', workflowId, 'done', '--keep-open', '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(keepOk.exitCode, 0);
    assert.equal(parseEnvelope(keepOk).data.window, 'retained');
    assert.deepEqual(store.readSnapshot(workflowId), beforeKeep);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('write lock releases on proven stop and stays held for unverifiable rejection, failed validation or unproven stop', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const locks = createWriteLockManager(temp.home);

  async function runSingleWriteScenario(name, setupRules, triggerAction, expectedStatus, expectHeld) {
    const wf = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 'w', agent: 'antigravity', task: `Write ${name}.`, access: 'write', paths: [`src/${name}.js`], accept: 'review' }],
    });
    const fake = makeFakeOrca([
      ...bindRules(`run_wl_${name}`),
      workerStartRule(`run_wl_${name}`, `ctx_wl_${name}`, `task_wl_${name}`),
      ...(['skip', 'stop_ok', 'stop_unproven'].includes(name)
        ? [ownedWorkerShowRule(`run_wl_${name}`, `ctx_wl_${name}`, `task_wl_${name}`)] : []),
      ...setupRules(`run_wl_${name}`, `ctx_wl_${name}`, `task_wl_${name}`),
      { match: ['orchestration', 'check'], delayMs: 80, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_wl_${name}` } });
    try {
      const p = runCoordinator({ workflowId: wf.workflowId, home: temp.home, env: fake.env });
      await triggerAction(wf);
      const out = await p;
      assert.equal(out.status, expectedStatus, name);
      const remaining = locks.list({ workspaceRoot: workspace }).filter((l) => l.workflowId === wf.workflowId);
      assert.equal(remaining.length, expectHeld ? 1 : 0, name);
    } finally {
      fake.cleanup();
    }
  }

  try {
    await runSingleWriteScenario(
      'reject',
      (_r, d, t) => [{ match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_rej', dispatchId: d, taskId: t, report: { summary: 'done', evidence: ['a:1'], checks: [], blockers: [] } })] } }, exitCode: 0 }],
      async (wf) => {
        await waitForCondition(() => wf.store.readSnapshot(wf.workflowId)?.steps?.w?.status === 'awaiting_acceptance', 'reject wait');
        await submitControl({ store: wf.store, workflowId: wf.workflowId, action: 'reject', stepId: 'w', params: { reason: 'bad' }, expectedAttempt: 1 });
      },
      'failed',
      true,
    );

    await runSingleWriteScenario(
      'skip',
      (_r, d) => [{ match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: d, state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 }],
      async (wf) => {
        await waitForCondition(() => wf.store.readSnapshot(wf.workflowId)?.steps?.w?.status === 'running', 'skip wait');
        await submitControl({ store: wf.store, workflowId: wf.workflowId, action: 'skip', stepId: 'w', expectedAttempt: 1 });
      },
      'failed',
      false,
    );

    await runSingleWriteScenario(
      'stop_ok',
      (_r, d) => [{ match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: d, state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 }],
      async (wf) => {
        await waitForCondition(() => wf.store.readSnapshot(wf.workflowId)?.steps?.w?.status === 'running', 'stop wait');
        await submitControl({ store: wf.store, workflowId: wf.workflowId, action: 'stop' });
      },
      'cancelled',
      false,
    );

    await runSingleWriteScenario(
      'validation_fail',
      (_r, d, t) => [{ match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_vf', dispatchId: d, taskId: t, report: { summary: 'bad', evidence: [], checks: [], blockers: ['x'] } })] } }, exitCode: 0 }],
      async () => undefined,
      'failed',
      true,
    );

    await runSingleWriteScenario(
      'stop_unproven',
      (_r, d) => [{ match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: d, state: 'unknown', processAction: 'none' } }, exitCode: 0 }],
      async (wf) => {
        await waitForCondition(() => wf.store.readSnapshot(wf.workflowId)?.steps?.w?.status === 'running', 'unproven wait');
        await submitControl({ store: wf.store, workflowId: wf.workflowId, action: 'stop' });
      },
      'unknown',
      true,
    );
  } finally {
    temp.cleanup();
  }
});

test('takeover terminal ownership race preserves the replacement owner and warns for unsafe mismatches', async (t) => {
  const stderr = [];
  const write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(chunk, ...args) {
    stderr.push(String(chunk));
    return write.call(this, chunk, ...args);
  });

  async function runCase({ terminalBarrier, replacement }) {
    const stderrStart = stderr.length;
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' }],
    });
    const runId = `run_takeover_${replacement}`;
    const terminal = 'term_shared';
    const oldTerminal = 'term_old';
    const terminalBarrierPath = path.join(temp.home, 'terminal-create.barrier');
    const coordinatorBarrierPath = path.join(temp.home, 'coordinator.barrier');
    store.appendEvent(workflowId, {
      type: 'run_bound',
      runId,
      payload: { runId, coordinatorTerminal: oldTerminal },
    });
    store.writeSnapshot(workflowId, {
      status: 'running',
      startedAt: new Date().toISOString(),
      runId,
      coordinatorTerminal: oldTerminal,
      paused: false,
      steps: {
        s1: {
          status: 'pending',
          attempt: 0,
          dispatchId: null,
          taskId: null,
          terminal: null,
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
    const fake = makeFakeOrca([
      {
        match: ['terminal', 'show'],
        stdout: { ok: true, result: { terminal: { handle: oldTerminal, state: 'closed' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        ...(terminalBarrier ? { waitForFile: terminalBarrierPath } : {}),
        spawnCommand: replacement !== 'none',
        env: { ORCA_TERMINAL_HANDLE: terminal },
        stdout: { ok: true, result: { terminal: { handle: terminal } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-use'],
        stdout: { ok: true, result: { runId, coordinatorHandle: terminal } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId } },
        exitCode: 0,
      },
      workerStartRule(runId, 'ctx_takeover', 'task_takeover'),
      {
        match: ['orchestration', 'check'],
        waitForFile: coordinatorBarrierPath,
        stdout: { ok: true, result: { messages: [doneMessage({
          id: 'msg_takeover',
          dispatchId: 'ctx_takeover',
          taskId: 'task_takeover',
          report: { summary: 'Done', evidence: [], checks: [], blockers: [] },
        })] } },
        exitCode: 0,
      },
      { match: ['terminal', 'close'], stdout: { ok: true, result: {} }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: terminal } });
    const ownerPath = path.join(temp.home, 'workflows', workflowId, 'owner.json');
    const launch = startTakeoverCoordinator({
      workflowId,
      home: temp.home,
      env: fake.env,
      readyTimeoutMs: 4000,
    });

    try {
      const launcherOwner = await waitForCondition(() => {
        const owner = store.readOwnership(workflowId);
        return owner?.owner.startsWith('takeover:') ? owner : null;
      }, 'takeover owner');
      if (replacement === 'missing') {
        store.releaseOwnership(workflowId, launcherOwner);
      } else if (replacement === 'different') {
        store.takeoverOwnership(workflowId, {
          owner: 'coordinator:replacement',
          pid: process.pid,
          terminal: 'term_other',
          expectedGeneration: launcherOwner.generation,
        });
      } else if (replacement === 'same') {
        store.takeoverOwnership(workflowId, {
          owner: 'coordinator:replacement',
          pid: process.pid,
          terminal,
          expectedGeneration: launcherOwner.generation,
        });
      }
      const replacementBytes = fs.existsSync(ownerPath) ? fs.readFileSync(ownerPath) : null;
      if (terminalBarrier) {
        fs.writeFileSync(terminalBarrierPath, 'release', 'utf8');
      }

      if (replacement === 'same') {
        store.appendEvent(workflowId, {
          type: 'run_taken_over',
          runId,
          payload: { coordinatorTerminal: terminal },
        }, { ownership: store.readOwnership(workflowId) });
        const result = await launch;
        assert.equal(result.workflowId, workflowId);
        assert.equal(result.status, 'running');
        assert.equal(store.readOwnership(workflowId).terminal, terminal);
        assert.notEqual(store.readOwnership(workflowId).generation, launcherOwner.generation);
        assert.equal(fs.readFileSync(ownerPath).equals(replacementBytes), true);
        assert.equal(stderr.slice(stderrStart).some((line) => line.includes('Ownership generation mismatch')), false);
        fs.writeFileSync(coordinatorBarrierPath, 'release', 'utf8');
      } else if (replacement === 'none') {
        await waitForCondition(() => store.readOwnership(workflowId)?.terminal === terminal, 'launcher terminal');
        store.appendEvent(workflowId, {
          type: 'run_taken_over',
          runId,
          payload: { coordinatorTerminal: terminal },
        }, { ownership: launcherOwner });
        const result = await launch;
        assert.equal(result.workflowId, workflowId);
        assert.equal(result.status, 'running');
        const owner = store.readOwnership(workflowId);
        const takeoverEvent = store.readEvents(workflowId).events.find((event) => event.type === 'takeover_initiated');
        assert.equal(owner.terminal, terminal);
        assert.equal(owner.generation, takeoverEvent.payload.generation);
        assert.equal(stderr.slice(stderrStart).some((line) => line.includes('Ownership generation mismatch')), false);
        fs.writeFileSync(coordinatorBarrierPath, 'release', 'utf8');
      } else {
        await assert.rejects(launch);
        assert.match(stderr.slice(stderrStart).join(''), /Could not record takeover terminal/);
        if (replacement === 'missing') {
          assert.equal(fs.existsSync(ownerPath), false);
        } else {
          const ownerBytes = fs.readFileSync(ownerPath);
          assert.equal(JSON.parse(ownerBytes).terminal, 'term_other');
          assert.equal(ownerBytes.equals(replacementBytes), true);
        }
      }
    } finally {
      if (terminalBarrier && !fs.existsSync(terminalBarrierPath)) {
        fs.writeFileSync(terminalBarrierPath, 'cleanup', 'utf8');
      }
      if (!fs.existsSync(coordinatorBarrierPath)) {
        fs.writeFileSync(coordinatorBarrierPath, 'cleanup', 'utf8');
      }
      await Promise.allSettled([launch]);
      fake.cleanup();
      temp.cleanup();
    }
  }

  await runCase({ terminalBarrier: true, replacement: 'same' });
  await runCase({ terminalBarrier: true, replacement: 'missing' });
  await runCase({ terminalBarrier: true, replacement: 'different' });
  await runCase({ terminalBarrier: false, replacement: 'none' });
});

test('takeover with an unknown step does not dispatch ready dependents and records unknown reasons and cleanup', async () => {
  async function runScenario({ withActiveStep }) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = withActiveStep ? 'run_bug13_active' : 'run_bug13_basic';
    const steps = [
      { id: 's1', agent: 'antigravity', task: 'First.', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'Second.', access: 'read', accept: 'report' },
      { id: 's3', agent: 'antigravity', task: 'Dependent.', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ];
    if (withActiveStep) {
      steps.push({ id: 's4', agent: 'antigravity', task: 'Other running.', access: 'read', accept: 'report' });
    }
    const { store, workflowId } = initWorkflow(temp.home, workspace, {
      version: 1,
      maxParallel: 4,
      steps,
    });
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, {
      type: 'dispatched',
      runId,
      stepId: 's1',
      attempt: 1,
      taskId: 'task_s1',
      dispatchId: 'ctx_s1',
      agent: 'antigravity',
      payload: { dispatchId: 'ctx_s1', taskId: 'task_s1', terminal: 'term_s1' },
    });
    if (withActiveStep) {
      store.appendEvent(workflowId, {
        type: 'dispatched',
        runId,
        stepId: 's2',
        attempt: 1,
        taskId: 'task_s2',
        dispatchId: 'ctx_s2',
        agent: 'antigravity',
        payload: { dispatchId: 'ctx_s2', taskId: 'task_s2', terminal: 'term_s2' },
      });
      store.appendEvent(workflowId, {
        type: 'intent_unresolved',
        runId,
        stepId: 's2',
        attempt: 1,
        dispatchId: 'ctx_s2',
        payload: { reason: 'unconfirmed start', reasons: ['unconfirmed start'] },
      });
      store.appendEvent(workflowId, {
        type: 'dispatched',
        runId,
        stepId: 's4',
        attempt: 1,
        taskId: 'task_s4',
        dispatchId: 'ctx_s4',
        agent: 'antigravity',
        payload: { dispatchId: 'ctx_s4', taskId: 'task_s4', terminal: 'term_s4' },
      });
    } else {
      store.appendEvent(workflowId, {
        type: 'dispatch_intent',
        runId,
        stepId: 's2',
        attempt: 1,
        agent: 'antigravity',
        payload: { specFile: 's2-1.md' },
      });
      store.appendEvent(workflowId, {
        type: 'intent_unresolved',
        runId,
        stepId: 's2',
        attempt: 1,
        payload: { reason: 'unresolved intent', reasons: ['unresolved intent'] },
      });
    }
    const s1Done = {
      ...doneMessage({
        id: 'msg_s1_done',
        dispatchId: 'ctx_s1',
        taskId: 'task_s1',
        report: { summary: 'S1 done', evidence: ['ok'], checks: [], blockers: [] },
      }),
      run_id: runId,
      from_handle: 'term_s1',
      to_handle: `run:${runId}`,
    };
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [s1Done] } }, exitCode: 0 },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: true, result: { dispatchId: 'ctx_s3_bad', taskId: 'task_s3_bad', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_s3', workspace: 'ws::current' } },
        exitCode: 0,
      },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
    try {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
      const calls = fake.readCalls();
      assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 0);
      assert.equal(out.status, 'unknown');
      assert.equal(out.result.steps.s1.status, 'accepted');
      assert.equal(out.result.steps.s2.status, 'unknown');
      assert.equal(out.result.steps.s3.status, 'pending');
      assert.ok(out.result.reasons.some((r) => r.includes('s2') && r.includes(withActiveStep ? 'unconfirmed start' : 'unresolved intent')));
      const cleanupIds = out.result.pendingCleanup.map((e) => e.dispatchId);
      assert.equal(new Set(cleanupIds).size, cleanupIds.length);
      if (withActiveStep) {
        assert.equal(out.result.steps.s4.status, 'running');
        assert.ok(cleanupIds.includes('ctx_s4'));
        assert.ok(cleanupIds.includes('ctx_s2'));
      } else {
        assert.deepEqual(cleanupIds, [null]);
        assert.ok(out.result.pendingCleanup[0].hint.includes('worker-list'));
      }
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }

  await runScenario({ withActiveStep: false });
  await runScenario({ withActiveStep: true });
});

test('first worker-read only records a baseline and healthy changing output never emits stall_suspected', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'slow', agent: 'antigravity', task: 'Slow work.', access: 'read', accept: 'report' }],
  });

  const fake = makeFakeOrca([
    ...bindRules('run_stall_baseline_1'),
    workerStartRule('run_stall_baseline_1', 'ctx_slow', 'task_slow'),
    {
      match: ['orchestration', 'check'],
      delayMs: 90,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      stdout: workerShowFixture('run_stall_baseline_1', 'ctx_slow', 'task_slow', {
        state: 'running',
        stage: 'active',
        liveness: 'alive',
        terminalState: 'active',
        observation: { agentWait: null },
      }),
      exitCode: 0,
    },
    { match: ['orchestration', 'worker-read'], once: true, stdout: { ok: true, result: { text: 'tick 1' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-read'], once: true, stdout: { ok: true, result: { text: 'tick 2' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-read'], once: true, stdout: { ok: true, result: { text: 'tick 3' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-read'], stdout: { ok: true, result: { text: 'tick 4' } }, exitCode: 0 },
    {
      match: ['orchestration', 'worker-stop'],
      stdout: {
        ok: true,
        result: { dispatchId: 'ctx_slow', state: 'stopped', processAction: 'closed_agent_terminal' },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stall_baseline' } });

  const runPromise = runCoordinator({
    workflowId,
    home: temp.home,
    env: fake.env,
    stallAfterMs: 5000,
    outputReadIntervalMs: 100,
    checkTimeoutMs: 60,
  });
  try {
    const initialSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.slow?.dispatchId === 'ctx_slow' ? snap : null;
    }, 'step started');
    const initialLastActivityAt = initialSnap.steps.slow.lastActivityAt;

    await waitForCondition(() => {
      const readCount = fake.readCalls().filter((c) => c.argv[1] === 'worker-read').length;
      const snap = store.readSnapshot(workflowId);
      return readCount >= 2 && snap?.steps?.slow?.lastActivityAt !== initialLastActivityAt;
    }, 'second worker-read updated lastActivityAt');
    const activeStep = store.readSnapshot(workflowId).steps.slow;
    assert.ok(Date.parse(activeStep.lastActivityAt) - Date.parse(activeStep.startedAt) < 5000);

    const stallEvents = store.readEvents(workflowId).events.filter((ev) => ev.type === 'stall_suspected');
    assert.equal(stallEvents.length, 0);
    assert.equal(store.readSnapshot(workflowId).steps.slow.stalled, false);
  } finally {
    const snap = store.readSnapshot(workflowId);
    if (snap && snap.status === 'running') {
      store.appendControlRequest(workflowId, {
        requestId: 'req_stop_stall_baseline',
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: snap.lastSeq,
        params: {},
      });
    }
    await runPromise;
    fake.cleanup();
    temp.cleanup();
  }
});

test('silent worker is not marked stalled on first worker-read but is reported on the next unchanged probe', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, {
    version: 1,
    steps: [{ id: 'slow', agent: 'antigravity', task: 'Slow work.', access: 'read', accept: 'report' }],
  });

  const fake = makeFakeOrca([
    ...bindRules('run_stall_silent_1'),
    workerStartRule('run_stall_silent_1', 'ctx_slow', 'task_slow'),
    {
      match: ['orchestration', 'check'],
      delayMs: 90,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      stdout: workerShowFixture('run_stall_silent_1', 'ctx_slow', 'task_slow', {
        state: 'running',
        stage: 'active',
        liveness: 'alive',
        terminalState: 'active',
        observation: { agentWait: null },
      }),
      exitCode: 0,
    },
    { match: ['orchestration', 'worker-read'], once: true, stdout: { ok: true, result: { text: 'silent output' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-read'], once: true, delayMs: 250, stdout: { ok: true, result: { text: 'silent output' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-read'], stdout: { ok: true, result: { text: 'silent output' } }, exitCode: 0 },
    {
      match: ['orchestration', 'worker-stop'],
      stdout: {
        ok: true,
        result: { dispatchId: 'ctx_slow', state: 'stopped', processAction: 'closed_agent_terminal' },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stall_silent' } });

  const runPromise = runCoordinator({
    workflowId,
    home: temp.home,
    env: fake.env,
    stallAfterMs: 120,
  });
  try {
    await waitForCondition(
      () => fake.readCalls().filter((c) => c.argv[1] === 'worker-read').length >= 2,
      'second worker-read started',
    );
    assert.equal(store.readSnapshot(workflowId).steps.slow.stalled, false);
    assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'stall_suspected').length, 0);

    await waitForCondition(
      () => store.readSnapshot(workflowId)?.steps?.slow?.stalled === true,
      'silent step marked stalled on second probe',
    );
    assert.equal(store.readEvents(workflowId).events.filter((ev) => ev.type === 'stall_suspected').length, 1);
  } finally {
    const snap = store.readSnapshot(workflowId);
    if (snap && snap.status === 'running') {
      store.appendControlRequest(workflowId, {
        requestId: 'req_stop_stall_silent',
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: snap.lastSeq,
        params: {},
      });
    }
    await runPromise;
    fake.cleanup();
    temp.cleanup();
  }
});
