import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

function nodeCommand(script) {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function doneMessage({ id, dispatchId, taskId, bodyOverride = null }) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: bodyOverride ?? JSON.stringify({ summary: 'Done', evidence: ['unit-test'], checks: [], blockers: [] }),
    payload: { taskId, dispatchId, outcome: 'succeeded', filesModified: [] },
  };
}

function initWorkflow(home, workspace, steps) {
  const validated = validatePlan({ version: 1, steps });
  assert.equal(validated.ok, true, JSON.stringify(validated.diagnostics));
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: workspace,
      submitterTerminal: 'term_submit',
      host: 'cli',
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const initSteps = {};
  for (const step of validated.plan.steps) {
    initSteps[step.id] = { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    steps: initSteps,
  });
  return { store, workflowId };
}

function startRule(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function workerStartRule({ runId, dispatchId, taskId, terminal, agent = 'antigravity', once = true }) {
  return {
    match: ['orchestration', 'worker-start'],
    stdout: {
      ok: true,
      result: { dispatchId, taskId, runId, state: 'ready', agent, mode: 'terminal', terminal, workspace: 'ws::current', keptOpen: true },
    },
    exitCode: 0,
    once,
  };
}

function followUpRule({ runId, followUpOf, dispatchId, taskId, terminal, once = true }) {
  return {
    match: ['orchestration', 'send'],
    stdout: {
      ok: true,
      result: { delivery: 'follow_up', followUpOf, dispatchId, taskId, runId, state: 'ready', terminal, workspace: 'ws::current', keptOpen: true },
    },
    exitCode: 0,
    once,
  };
}

function checkRule(messages, once = true) {
  return { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0, once };
}

function endedWorkerShow({ dispatchId, runId, taskId, terminal }) {
  const show = realWorkerShow({ dispatchId, runId, taskId, terminal, ended: true });
  show.owned = true;
  show.liveness = 'exited';
  show.projection.liveness.verdict = 'exited';
  return show;
}

function takeoverRules(runId, handle = 'term_new') {
  return [
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: handle } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ];
}

test('FINDING-01: ETIMEDOUT gate failure is non-repairable and fails fast without dispatching repair', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit with slow gate.',
    access: 'write',
    paths: ['a.js'],
    accept: 'report',
    gate: { command: nodeCommand('setTimeout(() => {}, 500)'), timeoutMs: 40 },
  }]);
  const runId = 'run_timeout_nonrepairable';
  const fake = makeFakeOrca([
    ...startRule(runId),
    workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(out.result.steps.edit.gateFixes, 0);
    assert.equal(out.result.steps.edit.gate.passed, false);
    assert.equal(out.result.steps.edit.gate.timedOut, true);
    assert.match(out.result.steps.edit.gate.error, /timed out/i);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'step_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'step_accepted').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02: manual accept on copilot review+gate without gate_passed executes failing gate and rejects accept', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'copilot-gate-ran.txt');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Copilot review step with gate.',
    access: 'read',
    accept: 'review',
    gate: { command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(9);`) },
  }]);
  const runId = 'run_copilot_accept_fail';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'needs_review' } });
  store.writeSnapshot(workflowId, {
    status: 'waiting',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      rev: {
        status: 'awaiting_acceptance',
        attempt: 1,
        dispatchId: 'ctx_1',
        taskId: 'task_1',
        terminal: 'term_1',
        window: 'released',
        verdict: 'needs_review',
        gate: { command: 'forged', passed: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, error: null },
      },
    },
  });
  const acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'rev' });
  const fake = makeFakeOrca(takeoverRules(runId), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(fs.existsSync(marker), true);
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.rev.status, 'failed');
    assert.equal(out.result.steps.rev.gate.passed, false);
    assert.equal(out.result.steps.rev.gate.exitCode, 9);

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 0);
    assert.equal(events.filter((e) => e.type === 'step_accepted').length, 0);
    assert.equal(events.filter((e) => e.type === 'step_failed').length, 1);

    const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId);
    assert.equal(receipt?.outcome, 'rejected');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02: manual accept on copilot review+gate without gate_passed runs passing gate and accepts', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'copilot-pass-ran.txt');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Copilot review step with passing gate.',
    access: 'read',
    accept: 'review',
    gate: { command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok'); process.exit(0);`) },
  }]);
  const runId = 'run_copilot_accept_pass';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'needs_review' } });
  store.writeSnapshot(workflowId, {
    status: 'waiting',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      rev: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released', verdict: 'needs_review' },
    },
  });
  const acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'rev' });
  const fake = makeFakeOrca(takeoverRules(runId), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(fs.existsSync(marker), true);
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.rev.status, 'accepted');
    assert.equal(out.result.steps.rev.gate.passed, true);
    assert.equal(out.result.steps.rev.gate.exitCode, 0);

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 1);
    assert.equal(events.filter((e) => e.type === 'step_accepted').length, 1);
    const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId);
    assert.equal(receipt?.outcome, 'applied');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02: copilot review+gate worker_done runs gate before awaiting_acceptance, preserves human review, and accepts without rerunning passing gate', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const counterFile = path.join(workspace, 'count.txt');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Copilot review with gate.',
    access: 'write',
    paths: ['src/doc.md'],
    accept: 'review',
    gate: {
      command: nodeCommand(`const fs=require('node:fs'); const f=${JSON.stringify(counterFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1; fs.writeFileSync(f,String(n)); process.exit(0);`),
    },
  }]);
  const runId = 'run_copilot_live_review';
  const fake = makeFakeOrca([
    ...startRule(runId),
    workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', agent: 'copilot' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    { match: ['orchestration', 'check'], delayMs: 40, stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c' } });

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  try {
    let entered = false;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      if (store.readSnapshot(workflowId)?.steps?.rev?.status === 'awaiting_acceptance') {
        entered = true;
        break;
      }
    }
    assert.equal(entered, true);
    assert.equal(fs.readFileSync(counterFile, 'utf8'), '1');
    assert.equal(store.readSnapshot(workflowId).steps.rev.gate.passed, true);

    const acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'rev', env: fake.env, home: temp.home });
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.rev.status, 'accepted');
    assert.equal(fs.readFileSync(counterFile, 'utf8'), '1');
    const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId);
    assert.equal(receipt?.outcome, 'applied');
  } finally {
    if (!['succeeded', 'failed', 'cancelled', 'unknown'].includes(store.readSnapshot(workflowId)?.status)) {
      await submitControl({ store, workflowId, action: 'stop', env: fake.env, home: temp.home }).catch(() => {});
    }
    await runPromise.catch(() => {});
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02: copilot review+gate worker_done with failing gate fails without entering awaiting_acceptance or auto-repairing', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Copilot review with failing gate.',
    access: 'write',
    paths: ['src/doc.md'],
    accept: 'review',
    gate: { command: nodeCommand('process.stderr.write("bad"); process.exit(8)') },
  }]);
  const runId = 'run_copilot_live_fail';
  const fake = makeFakeOrca([
    ...startRule(runId),
    workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', agent: 'copilot' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.rev.status, 'failed');
    assert.equal(out.result.steps.rev.gate.exitCode, 8);
    assert.equal(out.result.steps.rev.gateFixes, 0);

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'step_awaiting_acceptance').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'step_failed').length, 1);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'terminal' && c.argv[1] === 'send').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02: human review without gate remains awaiting_acceptance until manual accept or reject', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Plain human review.',
    access: 'read',
    accept: 'review',
  }]);
  const runId = 'run_human_review_plain';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'needs_review' } });
  store.writeSnapshot(workflowId, {
    status: 'waiting',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      rev: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released', verdict: 'needs_review' },
    },
  });
  await submitControl({ store, workflowId, action: 'reject', stepId: 'rev', params: { reason: 'needs edits' } });
  const fake = makeFakeOrca(takeoverRules(runId), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.rev.status, 'failed');
    assert.equal(out.result.steps.rev.reasons[0], 'needs edits');
    assert.equal(out.result.steps.rev.gate, null);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-04: manual retry clears stale gate metadata while preserving gateFixes', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Retry must clear stale gate.',
    access: 'write',
    paths: ['a.js'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(3)') },
  }]);
  const runId = 'run_retry_clear_gate';
  const fake1 = makeFakeOrca([
    ...startRule(runId),
    workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
    checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c' } });

  let fake2 = null;
  try {
    const out1 = await runCoordinator({ workflowId, home: temp.home, env: fake1.env });
    assert.equal(out1.status, 'failed');
    assert.equal(out1.result.steps.edit.gate.exitCode, 3);
    assert.equal(out1.result.steps.edit.gateFixes, 1);

    store.appendControlRequest(workflowId, {
      requestId: 'req_retry_clear',
      action: 'retry',
      stepId: 'edit',
      expectedAttempt: 2,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    fake2 = makeFakeOrca([
      ...takeoverRules(runId, 'term_c2'),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0, once: true },
      workerStartRule({ runId, dispatchId: 'ctx_3', taskId: 'task_2', terminal: 'term_3' }),
      checkRule([doneMessage({ id: 'm3', dispatchId: 'ctx_3', taskId: 'task_2', bodyOverride: 'invalid-json' })]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_3', runId, taskId: 'task_2', terminal: 'term_3' }) }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c2' } });

    const out2 = await runCoordinator({ workflowId, home: temp.home, env: fake2.env, takeover: true });
    assert.equal(out2.status, 'failed');
    assert.equal(out2.result.steps.edit.attempt, 3);
    assert.equal(out2.result.steps.edit.gateFixes, 1);
    assert.equal(out2.result.steps.edit.gate, null);
    assert.equal(store.readSnapshot(workflowId).steps.edit.gate, null);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'gate_fix_dispatched').length, 1);
  } finally {
    fake2?.cleanup();
    fake1.cleanup();
    temp.cleanup();
  }
});

test('FINDING-04: replaying step_retried event clears stale snapshot gate metadata and preserves gateFixes', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Replay step_retried clears stale gate.',
    access: 'write',
    paths: ['a.js'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(3)') },
  }]);
  const runId = 'run_replay_retry_gate';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'gate_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { command: 'node', passed: false, exitCode: 3, stdout: '', stderr: 'bad', timedOut: false, error: null } });
  store.appendEvent(workflowId, { type: 'step_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'failed', reasons: ['gate failed'] } });
  store.writeSnapshot(workflowId, {
    status: 'failed',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      edit: {
        status: 'failed',
        attempt: 1,
        dispatchId: 'ctx_1',
        taskId: 'task_1',
        terminal: 'term_1',
        window: 'released',
        gateFixes: 1,
        gate: { command: 'node', passed: false, exitCode: 3, stdout: '', stderr: 'bad', timedOut: false, error: null },
      },
    },
  });
  store.appendEvent(workflowId, {
    type: 'step_retried',
    runId,
    stepId: 'edit',
    attempt: 1,
    requestId: 'req_r1',
    taskId: 'task_1',
    dispatchId: 'ctx_1',
    payload: { previousAttempt: 1, previousDispatchId: 'ctx_1', previousTaskId: 'task_1', previousReason: 'gate failed' },
  });
  store.appendControlRequest(workflowId, {
    requestId: 'req_stop_after_replay',
    action: 'stop',
    stepId: null,
    expectedAttempt: null,
    snapshotSeq: 0,
    params: {},
  });
  const fake = makeFakeOrca(takeoverRules(runId), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.edit.gate, null);
    assert.equal(out.result.steps.edit.gateFixes, 1);
    assert.equal(store.readSnapshot(workflowId).steps.edit.gate, null);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('FINDING-02 and FINDING-04: stale gate_passed from attempt 1 cannot authorize manual accept on retried copilot review+gate attempt 2', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'attempt2-gate-ran.txt');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Retried copilot review step.',
    access: 'read',
    accept: 'review',
    gate: { command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran2'); process.exit(6);`) },
  }]);
  const runId = 'run_stale_gate_pass_retry';
  const done1 = {
    ...doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' }),
    runId,
    from: 'dispatch:ctx_1',
    to: 'term_old',
  };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: done1 });
  store.appendEvent(workflowId, { type: 'gate_passed', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { command: 'node', passed: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, error: null } });
  store.appendEvent(workflowId, { type: 'step_rejected', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { reason: 'rejected' } });
  store.appendEvent(workflowId, { type: 'step_retried', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { previousAttempt: 1, previousDispatchId: 'ctx_1', previousTaskId: 'task_1', previousReason: 'rejected' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 2, taskId: 'task_1', dispatchId: 'ctx_2', payload: { dispatchId: 'ctx_2', taskId: 'task_1', terminal: 'term_2' } });
  store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 2, taskId: 'task_1', dispatchId: 'ctx_2', payload: { verdict: 'needs_review' } });
  store.writeSnapshot(workflowId, {
    status: 'waiting',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      rev: {
        status: 'awaiting_acceptance',
        attempt: 2,
        dispatchId: 'ctx_2',
        taskId: 'task_1',
        terminal: 'term_2',
        window: 'released',
        verdict: 'needs_review',
        attempts: [{ attempt: 1, dispatchId: 'ctx_1', status: 'failed', reason: 'rejected' }],
      },
    },
  });
  const acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'rev' });
  const fake = makeFakeOrca(takeoverRules(runId), { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(fs.existsSync(marker), true);
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.rev.status, 'failed');
    assert.equal(out.result.steps.rev.gate.exitCode, 6);
    const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId);
    assert.equal(receipt?.outcome, 'rejected');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
