import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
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
  const validated = validatePlan({
    version: 1,
    title: 'Formal gates test',
    steps: steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  });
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

let timeoutCoordinator;

function coordinatorWithUnconfirmedGateTimeout() {
  if (timeoutCoordinator) return timeoutCoordinator;
  const suffix = '?gate-timeout-fixture';
  const runner = `data:text/javascript,${encodeURIComponent(`
    export const resolveGateCommand = (command) => command;
    export const runGate = async () => ({
      passed: false, exitCode: null, stdout: '', stderr: '', timedOut: true,
      terminationUnconfirmed: true, error: Object.assign(new Error('Gate timed out'), { code: 'ETIMEDOUT' }),
    });
  `)}`;
  const loader = `data:text/javascript,${encodeURIComponent(`
    let fixture;
    export function initialize(data) { fixture = data; }
    export function resolve(specifier, context, nextResolve) {
      if (context.parentURL?.endsWith(fixture.suffix)) {
        if (specifier === './run.js') return nextResolve(specifier + fixture.suffix, context);
        if (specifier === '../gate/runner.js') return { url: fixture.runner, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `)}`;
  register(loader, { data: { runner, suffix } });
  timeoutCoordinator = import(`../src/coordinator/index.js${suffix}`).then((module) => module.runCoordinator);
  return timeoutCoordinator;
}

for (const gatePath of ['report', 'review', 'manual accept']) {
  test(`gate regression: unconfirmed gate termination during ${gatePath} preserves the write lock`, async (t) => {
    const runWithTimeout = await coordinatorWithUnconfirmedGateTimeout();
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = 'run_gate_timeout';
    const stepId = 'edit';
    const dispatchId = 'ctx_gate';
    const taskId = 'task_gate';
    const terminal = 'term_gate';
    const paths = ['src/app.js'];
    const manual = gatePath === 'manual accept';
    const agent = gatePath === 'report' ? 'antigravity' : 'copilot';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: stepId, agent, task: 'Edit the application.', access: 'write', paths,
      accept: gatePath === 'report' ? 'report' : 'review', gate: { command: 'node --version' },
    }]);
    const locks = createWriteLockManager(temp.home);
    let request;
    if (manual) {
      locks.acquire({ workflowId, stepId, attempt: 1, workspaceRoot: workspace, paths, owner: 'old-coordinator' });
      locks.updateDispatch({ workflowId, stepId, attempt: 1, workspaceRoot: workspace, dispatchId });
      const current = { runId, stepId, attempt: 1, dispatchId, taskId };
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { terminal } });
      store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', ...current, payload: { verdict: 'needs_review' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting', runId, coordinatorTerminal: 'term_old',
        steps: { [stepId]: { status: 'awaiting_acceptance', ...current, terminal, window: 'open', verdict: 'needs_review' } },
      });
      request = await submitControl({ store, workflowId, action: 'accept', stepId });
    }
    const fake = makeFakeOrca([
      ...(manual ? takeoverRules(runId) : [
        ...startRule(runId), workerStartRule({ runId, dispatchId, taskId, terminal, agent }),
        checkRule([doneMessage({ id: 'msg_gate', dispatchId, taskId })]),
      ]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId, runId, taskId, terminal }) }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
    t.after(fake.cleanup);

    const out = await runWithTimeout({ workflowId, home: temp.home, env: fake.env, takeover: manual });
    assert.equal(out.status, 'unknown');
    assert.equal(out.result.steps[stepId].status, 'unknown');
    assert.equal(out.result.steps[stepId].gate.terminationUnconfirmed, true);
    assert.equal(locks.list({ workspaceRoot: workspace }).length, 1);
    assert.ok(out.result.pendingCleanup.some(({ hint }) => /gate process tree for node --version/.test(hint)));
    const calls = fake.readCalls().map(({ argv }) => argv.slice(0, 2).join(' '));
    assert.equal(calls.includes('orchestration send'), false);
    assert.equal(calls.includes('orchestration worker-show'), false);
    if (request) {
      assert.equal(store.readControlReceipts(workflowId).receipts.find(({ requestId }) => requestId === request.requestId)?.outcome, 'rejected');
    }
  });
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
    gate: { command: nodeCommand('setTimeout(() => {}, 5000)'), timeoutMs: 40 },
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

test('P0 regression: retry after worker_done succeeded and gate timeout uses fresh task with original work spec under strict Orca contract', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const gateMarker = path.join(workspace, 'gate-attempt.txt');
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Original task goal for fresh retry.',
    access: 'write',
    paths: ['a.js'],
    accept: 'report',
    gate: {
      command: nodeCommand(
        `const fs = require('node:fs'); if (!fs.existsSync(${JSON.stringify(gateMarker)})) { fs.writeFileSync(${JSON.stringify(gateMarker)}, '1'); setTimeout(() => {}, 5000); } else { process.exit(0); }`,
      ),
      timeoutMs: 500,
    },
  }]);
  const runId = 'run_gate_timeout_retry';
  const fake1 = makeFakeOrca([
    ...startRule(runId),
    workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c1' } });

  let fake2 = null;
  try {
    const out1 = await runCoordinator({ workflowId, home: temp.home, env: fake1.env });
    assert.equal(out1.status, 'failed');
    assert.equal(out1.result.version, 1);
    assert.equal(out1.result.steps.edit.gate.timedOut, true);
    assert.equal(out1.result.steps.edit.gateFixes, 0);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);

    const spec1Path = store.readSnapshot(workflowId).steps.edit.specFile;
    assert.equal(fs.existsSync(spec1Path), true);
    const spec1Before = fs.readFileSync(spec1Path, 'utf8');

    const retryReq = store.appendControlRequest(workflowId, {
      requestId: 'req_retry_after_timeout',
      action: 'retry',
      stepId: 'edit',
      expectedAttempt: 1,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    assert.ok(retryReq);

    fake2 = makeFakeOrca([
      ...takeoverRules(runId, 'term_c2'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0, once: true },
      {
        match: ['orchestration', 'worker-start'],
        matchContains: ['--retry-of', 'ctx_1'],
        stdout: { ok: false, error: { code: 'dispatch_completed', message: 'Cannot retry completed dispatch ctx_1.' } },
        exitCode: 1,
      },
      {
        match: ['orchestration', 'worker-start'],
        matchContains: ['--spec-file'],
        stdout: {
          ok: true,
          result: { dispatchId: 'ctx_2', taskId: 'task_2', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_2', workspace: 'ws::current', keptOpen: true },
        },
        exitCode: 0,
        once: true,
      },
      checkRule([
        doneMessage({ id: 'm1_late', dispatchId: 'ctx_1', taskId: 'task_1', bodyOverride: JSON.stringify({ summary: 'STALE', evidence: [], checks: [], blockers: ['stale'] }) }),
        doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' }),
      ]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_2' }) }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'ok' } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_c2' } });

    const out2 = await runCoordinator({ workflowId, home: temp.home, env: fake2.env, takeover: true });
    assert.equal(out2.status, 'succeeded');
    assert.equal(out2.result.version, 2);
    assert.equal(store.readResult(workflowId, 1).status, 'failed');
    assert.equal(out2.result.steps.edit.attempt, 2);
    assert.equal(out2.result.steps.edit.dispatchId, 'ctx_2');
    assert.equal(out2.result.steps.edit.taskId, 'task_2');
    assert.equal(out2.result.steps.edit.attempts.length, 1);
    assert.equal(out2.result.steps.edit.attempts[0].dispatchId, 'ctx_1');
    assert.equal(out2.result.steps.edit.gate.passed, true);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);

    const startCalls = fake2.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start');
    assert.equal(startCalls.length, 1);
    const startArgv = startCalls[0].argv;
    assert.equal(startArgv.includes('--retry-of'), false);
    assert.equal(startArgv.includes('--task'), false);
    const spec2Index = startArgv.indexOf('--spec-file');
    assert.ok(spec2Index >= 0);
    const spec2Path = startArgv[spec2Index + 1];
    assert.notEqual(spec2Path, spec1Path);
    assert.equal(path.basename(spec2Path), 'edit-2.md');
    assert.match(fs.readFileSync(spec2Path, 'utf8'), /Original task goal for fresh retry\./);
    assert.equal(fs.readFileSync(spec1Path, 'utf8'), spec1Before);

    const { events } = store.readEvents(workflowId);
    const retriedEv = events.find((e) => e.type === 'step_retried');
    assert.equal(retriedEv.payload.previousDispatchId, 'ctx_1');
    assert.equal(retriedEv.payload.previousTaskId, 'task_1');
    assert.equal(retriedEv.payload.retryMode, 'fresh_task');
    const intent2 = events.find((e) => e.type === 'dispatch_intent' && e.attempt === 2);
    assert.equal(intent2.payload.retryOf, undefined);
    assert.equal(intent2.payload.taskId, undefined);
    assert.equal(intent2.payload.retryMode, 'fresh_task');
    assert.equal(intent2.payload.specFile, spec2Path);
    const staleIgnored = events.find((e) => e.type === 'message_ignored' && e.messageId === 'm1_late');
    assert.equal(staleIgnored?.payload?.reason, 'stale dispatch');
  } finally {
    fake2?.cleanup();
    fake1.cleanup();
    temp.cleanup();
  }
});

test('P0 replay and automatic fallback: legacy step_retried snapshot without retryMode falls back to fresh task and preserves fencing', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Legacy snapshot fallback task.',
    access: 'read',
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);
  const runId = 'run_legacy_fallback';
  const done1 = {
    ...doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' }),
    runId,
    from: 'term_1',
    to: 'term_old',
  };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: done1 });
  store.appendEvent(workflowId, { type: 'gate_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { command: 'node', passed: false, exitCode: null, stdout: '', stderr: '', timedOut: true, error: 'Gate command timed out after 40ms.' } });
  store.appendEvent(workflowId, { type: 'step_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { verdict: 'failed', reasons: ['timed out'] } });
  store.appendEvent(workflowId, { type: 'settled', runId, payload: { status: 'failed', version: 1 } });
  store.writeResult(workflowId, {
    status: 'failed',
    steps: { edit: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released' } },
    reasons: ['timed out'],
    pendingCleanup: [],
  });
  const retried = store.appendEvent(workflowId, {
    type: 'step_retried',
    runId,
    stepId: 'edit',
    attempt: 1,
    requestId: 'req_legacy',
    taskId: 'task_1',
    dispatchId: 'ctx_1',
    payload: { previousAttempt: 1, previousDispatchId: 'ctx_1', previousTaskId: 'task_1', previousReason: 'timed out' },
  });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    lastSeq: retried.seq,
    steps: {
      edit: {
        status: 'pending',
        attempt: 1,
        dispatchId: null,
        taskId: null,
        terminal: null,
        window: 'unknown',
        retryOfDispatchId: 'ctx_1',
        retryOfTaskId: 'task_1',
        attempts: [{ attempt: 1, dispatchId: 'ctx_1', status: 'failed', reason: 'timed out' }],
      },
    },
  });

  const fake = makeFakeOrca([
    ...takeoverRules(runId, 'term_new'),
    {
      match: ['orchestration', 'worker-start'],
      matchContains: ['--retry-of', 'ctx_1'],
      stdout: { ok: false, error: { code: 'dispatch_completed', message: 'Cannot retry completed dispatch ctx_1.' } },
      exitCode: 1,
    },
    {
      match: ['orchestration', 'worker-start'],
      matchContains: ['--spec-file'],
      stdout: {
        ok: true,
        result: { dispatchId: 'ctx_2', taskId: 'task_2', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_2', workspace: 'ws::current', keptOpen: true },
      },
      exitCode: 0,
      once: true,
    },
    checkRule([
      doneMessage({ id: 'm1_stale', dispatchId: 'ctx_1', taskId: 'task_1' }),
      doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' }),
    ]),
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_2' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'ok' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.edit.attempt, 2);
    assert.equal(out.result.steps.edit.dispatchId, 'ctx_2');
    const startArgv = fake.readCalls().find((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').argv;
    assert.equal(startArgv.includes('--retry-of'), false);
    assert.equal(startArgv.includes('--task'), false);
    assert.ok(startArgv.includes('--spec-file'));
    const { events } = store.readEvents(workflowId);
    assert.equal(events.find((e) => e.type === 'message_ignored' && e.messageId === 'm1_stale')?.payload?.reason, 'stale dispatch');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('P0 crash recovery: fresh-task retry intent adopts new dispatch after takeover without requiring retryOf', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Recover fresh retry intent.',
    access: 'read',
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);
  const runId = 'run_fresh_intent_recovery';
  const spec2Path = path.join(temp.home, 'specs', workflowId, 'edit-2.md');
  const done1 = {
    ...doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' }),
    runId,
    from: 'term_1',
    to: 'term_old',
  };
  const done2 = {
    ...doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' }),
    runId,
    from: 'term_2',
    to: 'term_old',
    payload: { taskId: 'task_2', dispatchId: 'ctx_2', outcome: 'succeeded', filesModified: [], specFile: spec2Path },
  };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: done1 });
  store.appendEvent(workflowId, { type: 'gate_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { command: 'node', passed: false, exitCode: null, stdout: '', stderr: '', timedOut: true, error: 'timed out' } });
  store.appendEvent(workflowId, { type: 'step_failed', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { verdict: 'failed', reasons: ['timed out'] } });
  store.appendEvent(workflowId, { type: 'step_retried', runId, stepId: 'edit', attempt: 1, requestId: 'req_r', taskId: 'task_1', dispatchId: 'ctx_1', payload: { previousAttempt: 1, previousDispatchId: 'ctx_1', previousTaskId: 'task_1', previousReason: 'timed out', retryMode: 'fresh_task' } });
  store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 'edit', attempt: 2, agent: 'antigravity', payload: { specFile: spec2Path, retryMode: 'fresh_task' } });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [done2] } }, exitCode: 0 },
    {
      match: ['orchestration', 'dispatch-show'],
      stdout: { ok: true, result: { dispatch: { id: 'ctx_2', task_id: 'task_2', run_id: runId, assignee_handle: 'term_2', retry_of_dispatch_id: null } } },
      exitCode: 0,
    },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_2' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'ok' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.edit.attempt, 2);
    assert.equal(out.result.steps.edit.dispatchId, 'ctx_2');
    assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-start'), false);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'intent_adopted' && e.dispatchId === 'ctx_2').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('P0 manual accept gate failure retries via fresh task, while genuine failed dispatch keeps --retry-of', async () => {
  const temp1 = makeTempHome();
  const ws1 = fs.mkdtempSync(path.join(temp1.home, 'ws-'));
  const marker = path.join(ws1, 'review-gate.txt');
  const a = initWorkflow(temp1.home, ws1, [{
    id: 'rev',
    agent: 'copilot',
    task: 'Review with gate.',
    access: 'read',
    accept: 'review',
    gate: {
      command: nodeCommand(
        `const fs = require('node:fs'); if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); process.exit(7); } process.exit(0);`,
      ),
    },
  }]);
  const run1 = 'run_accept_gate_retry';
  const done1 = {
    ...doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' }),
    runId: run1,
    from: 'term_1',
    to: 'term_old',
  };
  a.store.appendEvent(a.workflowId, { type: 'run_bound', runId: run1, payload: { runId: run1, coordinatorTerminal: 'term_old' } });
  a.store.appendEvent(a.workflowId, { type: 'dispatched', runId: run1, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
  a.store.appendEvent(a.workflowId, { type: 'message', runId: run1, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: done1 });
  a.store.appendEvent(a.workflowId, { type: 'step_awaiting_acceptance', runId: run1, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'm1', payload: { verdict: 'needs_review' } });
  a.store.writeSnapshot(a.workflowId, {
    status: 'waiting',
    runId: run1,
    coordinatorTerminal: 'term_old',
    steps: { rev: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released', verdict: 'needs_review' } },
  });
  await submitControl({ store: a.store, workflowId: a.workflowId, action: 'accept', stepId: 'rev' });
  const fakeA1 = makeFakeOrca(takeoverRules(run1, 'term_new1'), { env: { ...temp1.env, ORCA_TERMINAL_HANDLE: 'term_new1' } });
  let fakeA2 = null;

  const temp2 = makeTempHome();
  const ws2 = fs.mkdtempSync(path.join(temp2.home, 'ws-'));
  const b = initWorkflow(temp2.home, ws2, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Genuine dispatch failure.',
    access: 'read',
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);
  const run2 = 'run_genuine_fail_retry';
  const fakeB1 = makeFakeOrca([
    ...startRule(run2),
    workerStartRule({ runId: run2, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
    checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1', bodyOverride: 'invalid-json' })]),
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId: run2, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0 },
  ], { env: { ...temp2.env, ORCA_TERMINAL_HANDLE: 'term_c1' } });
  let fakeB2 = null;

  try {
    const outA1 = await runCoordinator({ workflowId: a.workflowId, home: temp1.home, env: fakeA1.env, takeover: true });
    assert.equal(outA1.status, 'failed');
    a.store.appendControlRequest(a.workflowId, {
      requestId: 'req_retry_rev',
      action: 'retry',
      stepId: 'rev',
      expectedAttempt: 1,
      snapshotSeq: a.store.readSnapshot(a.workflowId).lastSeq,
      params: {},
    });
    fakeA2 = makeFakeOrca([
      ...takeoverRules(run1, 'term_new2'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId: run1, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0, once: true },
      { match: ['orchestration', 'worker-start'], matchContains: ['--retry-of', 'ctx_1'], stdout: { ok: false, error: { code: 'dispatch_completed', message: 'Cannot retry completed dispatch ctx_1.' } }, exitCode: 1 },
      { match: ['orchestration', 'worker-start'], matchContains: ['--spec-file'], stdout: { ok: true, result: { dispatchId: 'ctx_2', taskId: 'task_2', runId: run1, state: 'ready', agent: 'copilot', mode: 'terminal', terminal: 'term_2', workspace: 'ws::current' } }, exitCode: 0, once: true },
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
    ], { env: { ...temp1.env, ORCA_TERMINAL_HANDLE: 'term_new2' } });
    const runA2 = runCoordinator({ workflowId: a.workflowId, home: temp1.home, env: fakeA2.env, takeover: true });
    const startA = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const snap = a.store.readSnapshot(a.workflowId);
        if (snap?.steps?.rev?.attempt === 2 && snap?.steps?.rev?.status === 'awaiting_acceptance') {
          return snap;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Timed out waiting for rev attempt 2 awaiting_acceptance');
    })();
    assert.equal(startA.steps.rev.dispatchId, 'ctx_2');
    await submitControl({ store: a.store, workflowId: a.workflowId, action: 'accept', stepId: 'rev', expectedAttempt: 2 });
    const outA2 = await runA2;
    assert.equal(outA2.status, 'succeeded');
    const argvA = fakeA2.readCalls().find((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').argv;
    assert.equal(argvA.includes('--retry-of'), false);
    assert.equal(argvA.includes('--task'), false);
    assert.ok(argvA.includes('--spec-file'));

    const outB1 = await runCoordinator({ workflowId: b.workflowId, home: temp2.home, env: fakeB1.env });
    assert.equal(outB1.status, 'failed');
    assert.equal(b.store.readEvents(b.workflowId).events.filter((e) => e.type === 'gate_failed').length, 0);
    b.store.appendControlRequest(b.workflowId, {
      requestId: 'req_retry_genuine',
      action: 'retry',
      stepId: 'edit',
      expectedAttempt: 1,
      snapshotSeq: b.store.readSnapshot(b.workflowId).lastSeq,
      params: {},
    });
    fakeB2 = makeFakeOrca([
      ...takeoverRules(run2, 'term_c2'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_1', runId: run2, taskId: 'task_1', terminal: 'term_1' }) }, exitCode: 0, once: true },
      { match: ['orchestration', 'worker-start'], matchContains: ['--retry-of', 'ctx_1', '--task', 'task_1'], stdout: { ok: true, result: { dispatchId: 'ctx_2', taskId: 'task_1', runId: run2, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_2', workspace: 'ws::current', keptOpen: true } }, exitCode: 0, once: true },
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_1' })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: endedWorkerShow({ dispatchId: 'ctx_2', runId: run2, taskId: 'task_1', terminal: 'term_2' }) }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'ok' } }, exitCode: 0 },
    ], { env: { ...temp2.env, ORCA_TERMINAL_HANDLE: 'term_c2' } });
    const outB2 = await runCoordinator({ workflowId: b.workflowId, home: temp2.home, env: fakeB2.env, takeover: true });
    assert.equal(outB2.status, 'succeeded');
    const argvB = fakeB2.readCalls().find((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').argv;
    assert.equal(argvB.includes('--spec-file'), false);
    assert.ok(argvB.includes('--retry-of'));
    assert.ok(argvB.includes('--task'));
  } finally {
    fakeA2?.cleanup();
    fakeA1.cleanup();
    fakeB2?.cleanup();
    fakeB1.cleanup();
    temp1.cleanup();
    temp2.cleanup();
  }
});
