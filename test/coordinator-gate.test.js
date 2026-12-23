import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeStopScope, submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { waitForRetainedWorkerProof } from '../src/coordinator/run.js';
import { canReleaseAcceptedSettledRetainedWorker, proveWorkerEnded } from '../src/coordinator/window.js';
import { validatePlan } from '../src/plan/index.js';
import { runGate } from '../src/gate/runner.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gate-'));
}

function cleanupWorkspace(workspace) {
  try {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    return;
  }
}

function nodeCommand(script) {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function doneMessage({ id, dispatchId, taskId }) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: JSON.stringify({ summary: 'Done', evidence: ['test'], checks: [], blockers: [] }),
    payload: { taskId, dispatchId, outcome: 'succeeded', filesModified: [] },
  };
}

function initGatedWorkflow(home, workspace) {
  const marker = path.join(workspace, 'gate.marker');
  const validated = validatePlan({
    version: 1,
    title: 'Run gated workflow',
    steps: [{
      id: 'scan',
      title: 'Run gated task',
      agent: 'antigravity',
      task: 'Run the gated task.',
      access: 'read',
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const marker = ${JSON.stringify(marker)}; if (fs.existsSync(marker)) process.exit(0); fs.writeFileSync(marker, 'first'); process.exit(3);`),
      },
    }],
  });
  assert.equal(validated.ok, true);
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
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    steps: {
      scan: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null },
    },
  });
  return { store, workflowId };
}

test('Node gate passes only after the command exits normally with code zero', async () => {
  const workspace = makeWorkspace();
  try {
    const result = await runGate({ command: nodeCommand("process.stdout.write('passed')") }, workspace);
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'passed');
  } finally {
    cleanupWorkspace(workspace);
  }
});

test('Node gate records nonzero exit evidence and timeout state', async () => {
  const workspace = makeWorkspace();
  try {
    const failed = await runGate({ command: nodeCommand("process.stderr.write('failed'); process.exit(3)") }, workspace);
    assert.equal(failed.passed, false);
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.stderr, 'failed');

    const timedOut = await runGate({ command: nodeCommand('setTimeout(() => {}, 1000)'), timeoutMs: 20 }, workspace);
    assert.equal(timedOut.passed, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.error.code, 'ETIMEDOUT');
  } finally {
    cleanupWorkspace(workspace);
  }
});

test('coordinator follows up the original AGY dispatch after a failed gate', () => assertGateRepair('follow_up'));

test('gate regression: coordinator uses a valid started_fresh receipt without starting another worker', () => assertGateRepair('started_fresh'));

async function assertGateRepair(delivery) {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initGatedWorkflow(temp.home, workspace);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_worker_1', taskId: 'task_worker_1' });
  const fixed = doneMessage({ id: 'msg_fixed', dispatchId: 'ctx_fix_1', taskId: 'task_fix_1' });
  const fixReceipt = {
    delivery, dispatchId: 'ctx_fix_1', taskId: 'task_fix_1', runId: 'run_gate_1', state: 'ready', workspace: 'ws::current',
  };
  if (delivery === 'follow_up') {
    fixReceipt.followUpOf = 'ctx_worker_1';
    fixReceipt.terminal = 'term_worker_1';
  } else {
    fixReceipt.terminal = 'term_fix_1';
  }
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_gate_1' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_gate_1' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_worker_1', taskId: 'task_worker_1', runId: 'run_gate_1', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_worker_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: fixReceipt }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [fixed] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_gate' } });

  try {
    const result = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(result.status, 'succeeded');
    const snapshot = store.readSnapshot(workflowId);
    assert.equal(snapshot.steps.scan.status, 'accepted');
    assert.equal(snapshot.steps.scan.gateFixes, 1);
    assert.equal(snapshot.steps.scan.gate.passed, true);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((event) => event.type === 'gate_failed').length, 1);
    assert.equal(events.filter((event) => event.type === 'gate_passed').length, 1);
    assert.equal(events.filter((event) => event.type === 'gate_fix_dispatched').length, 1);
    const calls = fake.readCalls();
    assert.equal(calls.filter((call) => call.argv[0] === 'orchestration' && call.argv[1] === 'send').length, 1);
    assert.equal(calls.filter((call) => call.argv[1] === 'worker-start').length, 1);
    const compactCall = calls.find((call) => call.argv[0] === 'terminal' && call.argv[1] === 'send');
    assert.ok(compactCall);
    assert.equal(compactCall.argv[compactCall.argv.indexOf('--text') + 1], '/compact');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
}

test('coordinator falls back to one new AGY dispatch when follow-up is unavailable', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initGatedWorkflow(temp.home, workspace);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_worker_1', taskId: 'task_worker_1' });
  const fixed = doneMessage({ id: 'msg_fixed', dispatchId: 'ctx_fix_2', taskId: 'task_fix_2' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_gate_2' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_gate_2' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_worker_1', taskId: 'task_worker_1', runId: 'run_gate_2', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_worker_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: false, error: { code: 'dispatch_gone', message: 'Dispatch no longer exists.' } }, exitCode: 1 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_fix_2', taskId: 'task_fix_2', runId: 'run_gate_2', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_worker_2', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [fixed] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_gate_fallback' } });
  try {
    const result = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(result.status, 'succeeded');
    const snapshot = store.readSnapshot(workflowId);
    assert.equal(snapshot.steps.scan.status, 'accepted');
    assert.equal(snapshot.steps.scan.gateFixes, 1);
    const calls = fake.readCalls();
    assert.equal(calls.filter((call) => call.argv[0] === 'orchestration' && call.argv[1] === 'send').length, 1);
    assert.equal(calls.filter((call) => call.argv[0] === 'orchestration' && call.argv[1] === 'worker-start').length, 2);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.find((event) => event.type === 'gate_fix_dispatched').payload.mode, 'new_dispatch');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

function initWorkflow(home, workspace, steps, planExtras = {}) {
  const validated = validatePlan({
    version: 1,
    title: 'Coordinator gate test',
    ...planExtras,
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

const dispatchGone = { ok: false, error: { code: 'dispatch_gone', message: 'Dispatch no longer exists.' } };

for (const [label, sendRule, repairRule, intentModes] of [
  ['ambiguous follow-up send', { stderr: 'socket closed after submit', exitCode: 1 },
    { exitCode: 1 }, ['follow_up']],
  ['ambiguous repair worker-start', { stdout: dispatchGone, exitCode: 1 },
    { stdout: { ok: false, error: { code: 'outcome_unknown', message: 'Start outcome unknown.' } }, exitCode: 1 },
    ['follow_up', 'new_dispatch']],
  ['conflicting repair worker-start receipt', { stdout: dispatchGone, exitCode: 1 }, {
    stdout: { ok: true, result: { runId: 'run_other', dispatchId: 'ctx_fix', taskId: 'task_fix', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_fix', workspace: 'ws::current' } }, exitCode: 0,
  }, ['follow_up', 'new_dispatch']],
  ['repair worker-start exit without an error envelope', { stdout: dispatchGone, exitCode: 1 }, {
    stdout: { ok: true, result: { runId: 'run_uncertain_gate', dispatchId: 'ctx_fix', taskId: 'task_fix', state: 'failed', agent: 'antigravity', mode: 'terminal', terminal: 'term_fix', workspace: 'ws::current' } }, exitCode: 1,
  }, ['follow_up', 'new_dispatch']],
  ['conflicting follow-up receipt', {
    stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_other', dispatchId: 'ctx_fix', taskId: 'task_fix', runId: 'run_uncertain_gate' } }, exitCode: 0,
  }, { exitCode: 1 }, ['follow_up']],
]) {
  test(`gate regression: ${label} preserves the write lock`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = 'run_uncertain_gate';
    const dispatchId = 'ctx_original';
    const taskId = 'task_original';
    const terminal = 'term_original';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: 'edit', agent: 'antigravity', task: 'Edit the application.', access: 'write',
      paths: ['src/app.js'], accept: 'report', gate: { command: nodeCommand('process.exit(3)') },
    }]);
    const initial = doneMessage({ id: 'msg_original', dispatchId, taskId });
    const fixed = doneMessage({ id: 'msg_repair', dispatchId: 'ctx_fix', taskId: 'task_fix' });
    const endedShow = realWorkerShow({ dispatchId, runId, taskId, terminal, ended: true });
    const endedFixShow = realWorkerShow({ dispatchId: 'ctx_fix', runId, taskId: 'task_fix', terminal: 'term_fix', ended: true });
    for (const show of [endedShow, endedFixShow]) {
      show.owned = true;
      show.liveness = 'exited';
      show.projection.liveness.verdict = 'exited';
    }
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId, taskId, runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal, workspace: 'ws::current', keptOpen: true } }, exitCode: 0, once: true },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      { match: ['orchestration', 'send'], ...sendRule },
      { match: ['orchestration', 'worker-start'], ...repairRule },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_fix'], stdout: { ok: true, result: endedFixShow }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: [dispatchId], stdout: { ok: true, result: endedShow }, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [fixed] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_gate' } });
    t.after(fake.cleanup);

    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const calls = fake.readCalls();
    assert.equal(calls.filter((call) => call.argv[1] === 'worker-start').length, intentModes.length);
    assert.equal(out.status, 'unknown');
    assert.equal(out.result.steps.edit.status, 'unknown');
    assert.equal(createWriteLockManager(temp.home).list({ workspaceRoot: workspace }).length, 1);
    assert.ok(out.result.pendingCleanup.some(({ hint }) => hint.includes('worker-list')));
    assert.equal(calls.filter((call) => call.argv[1] === 'worker-show').length, 0);
    const { events } = store.readEvents(workflowId);
    const intents = events.filter(({ type }) => type === 'gate_fix_intent');
    assert.deepEqual(intents.map(({ payload }) => payload.mode), intentModes);
    for (const intent of intents) {
      assert.deepEqual([intent.runId, intent.stepId, intent.attempt, intent.dispatchId, intent.taskId, intent.messageId],
        [runId, 'edit', 1, dispatchId, taskId, undefined]);
      assert.deepEqual([intent.payload.previousDispatchId, intent.payload.previousTaskId], [dispatchId, taskId]);
      assert.ok(fs.existsSync(intent.payload.specFile));
    }
  });
}

function assertNoReviewState(result, snapshot, events) {
  const serializedResult = JSON.stringify(result);
  const serializedEvents = JSON.stringify(events);
  assert.equal(serializedResult.includes('needs_review'), false);
  assert.equal(serializedEvents.includes('needs_review'), false);
  assert.equal(events.some((event) => event.type === 'step_awaiting_acceptance'), false);
  for (const step of Object.values(snapshot.steps)) {
    assert.notEqual(step.status, 'awaiting_acceptance');
    assert.notEqual(step.verdict, 'needs_review');
  }
}

test('AGY gated write step with legacy accept review passes gate, releases lock, and dispatches downstream without awaiting_acceptance', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'review',
      gate: { command: nodeCommand("process.stdout.write('gate-ok')") },
    },
    {
      id: 'verify',
      agent: 'antigravity',
      task: 'Verify downstream.',
      access: 'read',
      accept: 'report',
      dependsOn: ['edit'],
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const editDone = doneMessage({ id: 'msg_edit', dispatchId: 'ctx_edit_1', taskId: 'task_edit_1' });
  const verifyDone = doneMessage({ id: 'msg_verify', dispatchId: 'ctx_verify_1', taskId: 'task_verify_1' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_agy_pass' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_agy_pass' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_edit_1', taskId: 'task_edit_1', runId: 'run_agy_pass', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_edit_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [editDone] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_verify_1', taskId: 'task_verify_1', runId: 'run_agy_pass', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_verify_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [verifyDone] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_agy_pass' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.status, 'succeeded');
    assert.equal(out.result.steps.edit.status, 'accepted');
    assert.equal(out.result.steps.edit.verdict, 'passed');
    assert.equal(out.result.steps.edit.gate.passed, true);
    assert.equal(out.result.steps.edit.gate.exitCode, 0);
    assert.equal(out.result.steps.verify.status, 'accepted');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);

    const snapshot = store.readSnapshot(workflowId);
    const { events } = store.readEvents(workflowId);
    assertNoReviewState(out.result, snapshot, events);
    assert.deepEqual(
      events.filter((e) => ['gate_passed', 'step_accepted', 'settled'].includes(e.type)).map((e) => `${e.type}:${e.stepId ?? 'wf'}`),
      ['gate_passed:edit', 'step_accepted:edit', 'step_accepted:verify', 'settled:wf'],
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('AGY gated write step fails and settles after repair limit without awaiting_acceptance, updating write lock and releasing after post-stop proof', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const counterFile = path.join(workspace, 'gate-count.txt');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const f = ${JSON.stringify(counterFile)}; const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(n)); process.stderr.write('fail-' + n); process.exit(4);`),
      },
    },
    {
      id: 'downstream',
      agent: 'antigravity',
      task: 'Should stay blocked.',
      access: 'read',
      accept: 'report',
      dependsOn: ['edit'],
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_edit_1', taskId: 'task_edit_1' });
  const repaired = doneMessage({ id: 'msg_repaired', dispatchId: 'ctx_edit_2', taskId: 'task_edit_2' });
  const endedShow = realWorkerShow({ dispatchId: 'ctx_edit_2', runId: 'run_agy_fail', taskId: 'task_edit_2', terminal: 'term_edit_1', ended: true });
  endedShow.owned = true;
  endedShow.liveness = 'exited';
  endedShow.projection.liveness.verdict = 'exited';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_agy_fail' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_agy_fail' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_edit_1', taskId: 'task_edit_1', runId: 'run_agy_fail', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_edit_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_edit_1', dispatchId: 'ctx_edit_2', taskId: 'task_edit_2', runId: 'run_agy_fail', state: 'ready', terminal: 'term_edit_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [repaired] } }, exitCode: 0, once: true },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShow }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_agy_fail' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(out.result.steps.edit.verdict, 'failed');
    assert.equal(out.result.steps.edit.attempt, 2);
    assert.equal(out.result.steps.edit.gateFixes, 1);
    assert.equal(out.result.steps.edit.gate.passed, false);
    assert.equal(out.result.steps.edit.gate.exitCode, 4);
    assert.equal(out.result.steps.edit.gate.stderr, 'fail-2');
    assert.ok(out.result.steps.edit.checks.some((c) => c.name === 'node-gate' && c.status === 'failed' && c.evidence.includes('fail-2')));
    assert.equal(out.result.steps.downstream.status, 'pending');
    assert.match(out.result.steps.downstream.reasons[0], /Dependency "edit" failed/);
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    assert.equal(fs.readFileSync(counterFile, 'utf8'), '2');

    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 1);
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
    const showCall = calls.find((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-show');
    assert.ok(showCall);
    assert.equal(showCall.argv[showCall.argv.indexOf('--dispatch') + 1], 'ctx_edit_2');

    const snapshot = store.readSnapshot(workflowId);
    const { events } = store.readEvents(workflowId);
    assertNoReviewState(out.result, snapshot, events);
    assert.deepEqual(
      events.filter((e) => ['gate_failed', 'gate_fix_dispatched', 'step_failed', 'settled'].includes(e.type)).map((e) => e.type),
      ['gate_failed', 'gate_fix_dispatched', 'gate_failed', 'step_failed', 'settled'],
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('AGY gated write step retains write lock and records pendingCleanup when repair worker stop is not proven', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: nodeCommand("process.stderr.write('still-bad'); process.exit(2)") },
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_edit_1', taskId: 'task_edit_1' });
  const repaired = doneMessage({ id: 'msg_repaired', dispatchId: 'ctx_edit_2', taskId: 'task_edit_2' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_agy_lock' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_agy_lock' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_edit_1', taskId: 'task_edit_1', runId: 'run_agy_lock', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_edit_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_edit_1', dispatchId: 'ctx_edit_2', taskId: 'task_edit_2', runId: 'run_agy_lock', state: 'ready', terminal: 'term_edit_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [repaired] } }, exitCode: 0, once: true },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_edit_2', runId: 'run_agy_lock', taskId: 'task_edit_2', terminal: 'term_edit_1', ended: false }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_agy_lock' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(out.result.steps.edit.verdict, 'failed');
    const held = writeLocks.list({ workspaceRoot: workspace });
    assert.equal(held.length, 1);
    assert.equal(held[0].dispatchId, 'ctx_edit_2');
    assert.equal(held[0].attempt, 2);
    assert.equal(out.result.pendingCleanup.length, 1);
    assert.equal(out.result.pendingCleanup[0].dispatchId, 'ctx_edit_2');

    const snapshot = store.readSnapshot(workflowId);
    const { events } = store.readEvents(workflowId);
    assert.equal(snapshot.steps.edit.lockHeld, true);
    assertNoReviewState(out.result, snapshot, events);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('coordinator writes resolved host platform command into gate repair spec and event instead of [object Object]', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'platform-gate.marker');
  const script = `const fs = require('node:fs'); const marker = ${JSON.stringify(marker)}; if (fs.existsSync(marker)) process.exit(0); fs.writeFileSync(marker, 'first'); process.exit(3);`;
  const hostCommand = nodeCommand(script);
  const currentKey = process.platform === 'win32' ? 'windows' : 'unix';
  const otherKey = process.platform === 'win32' ? 'unix' : 'windows';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file with platform gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: {
          [currentKey]: hostCommand,
          [otherKey]: 'other-platform-only-cmd',
        },
      },
    },
  ]);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_plat_1', taskId: 'task_plat_1' });
  const fixed = doneMessage({ id: 'msg_fixed', dispatchId: 'ctx_plat_2', taskId: 'task_plat_2' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_plat_fix' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_plat_fix' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_plat_1', taskId: 'task_plat_1', runId: 'run_plat_fix', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_plat_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_plat_1', dispatchId: 'ctx_plat_2', taskId: 'task_plat_2', runId: 'run_plat_fix', state: 'ready', terminal: 'term_plat_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [fixed] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_plat_fix' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    const fixSpecPath = path.join(temp.home, 'specs', workflowId, 'edit-gate-fix-1.md');
    const fixSpec = fs.readFileSync(fixSpecPath, 'utf8');
    assert.equal(fixSpec.includes('[object Object]'), false);
    assert.ok(fixSpec.includes(`Gate command: ${hostCommand}`));
    assert.equal(fixSpec.includes('other-platform-only-cmd'), false);

    const { events } = store.readEvents(workflowId);
    const fixEvent = events.find((event) => event.type === 'gate_fix_dispatched');
    assert.equal(fixEvent.payload.gate.command, hostCommand);
    assertNoReviewState(out.result, store.readSnapshot(workflowId), events);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('coordinator fails fast before dispatch when gate command has no entry for host platform', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const otherKey = process.platform === 'win32' ? 'unix' : 'windows';
  const currentKey = process.platform === 'win32' ? 'windows' : 'unix';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file with wrong-platform gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: {
          [otherKey]: 'other-platform-only-cmd',
        },
      },
    },
    {
      id: 'downstream',
      agent: 'antigravity',
      task: 'Should stay blocked.',
      access: 'read',
      accept: 'report',
      dependsOn: ['edit'],
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_plat_missing' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_plat_missing' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_plat_missing' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(out.result.steps.edit.attempt, 0);
    assert.equal(typeof out.result.steps.edit.gate.command, 'string');
    assert.match(out.result.steps.edit.gate.error, new RegExp(`no command for ${currentKey}`));
    assert.match(out.result.steps.edit.reasons[0], new RegExp(`no command for ${currentKey}`));
    assert.equal(out.result.steps.downstream.status, 'pending');
    assert.match(out.result.steps.downstream.reasons[0], /Dependency "edit" failed/);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);

    const snapshot = store.readSnapshot(workflowId);
    const { events } = store.readEvents(workflowId);
    assertNoReviewState(out.result, snapshot, events);
    assert.deepEqual(
      events.filter((e) => ['gate_failed', 'gate_fix_dispatched', 'step_failed', 'settled'].includes(e.type)).map((e) => e.type),
      ['gate_failed', 'step_failed', 'settled'],
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('coordinator skips compact and repair dispatch if takeover runs a step whose gate lacks host platform command', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const otherKey = process.platform === 'win32' ? 'unix' : 'windows';
  const currentKey = process.platform === 'win32' ? 'windows' : 'unix';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file before takeover onto incompatible host.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: {
          [otherKey]: 'other-platform-only-cmd',
        },
      },
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  writeLocks.acquire({
    workflowId,
    stepId: 'edit',
    attempt: 1,
    workspaceRoot: workspace,
    paths: ['src/app.js'],
    owner: 'old-coordinator',
  });
  writeLocks.updateDispatch({
    workflowId,
    stepId: 'edit',
    workspaceRoot: workspace,
    dispatchId: 'ctx_tk_1',
    attempt: 1,
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_tk_plat', payload: { runId: 'run_tk_plat', coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatch_intent', runId: 'run_tk_plat', stepId: 'edit', attempt: 1, agent: 'antigravity', payload: { specFile: 'old-spec.md' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId: 'run_tk_plat', stepId: 'edit', attempt: 1, taskId: 'task_tk_1', dispatchId: 'ctx_tk_1', agent: 'antigravity', payload: { dispatchId: 'ctx_tk_1', taskId: 'task_tk_1', terminal: 'term_tk_1', keptOpen: true } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_tk_plat',
    coordinatorTerminal: 'term_old',
    steps: {
      edit: {
        status: 'running',
        attempt: 1,
        dispatchId: 'ctx_tk_1',
        taskId: 'task_tk_1',
        terminal: 'term_tk_1',
        window: 'retained',
        lockHeld: true,
        reason: null,
      },
    },
  });
  const done = doneMessage({ id: 'msg_tk_done', dispatchId: 'ctx_tk_1', taskId: 'task_tk_1' });
  const endedShow = realWorkerShow({ dispatchId: 'ctx_tk_1', runId: 'run_tk_plat', taskId: 'task_tk_1', terminal: 'term_tk_1', ended: true });
  endedShow.owned = true;
  endedShow.liveness = 'exited';
  endedShow.projection.liveness.verdict = 'exited';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_tk_plat', coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_tk_plat' } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShow }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(out.result.steps.edit.gateFixes, 0);
    assert.equal(typeof out.result.steps.edit.gate.command, 'string');
    assert.match(out.result.steps.edit.gate.error, new RegExp(`no command for ${currentKey}`));
    assert.ok(out.result.steps.edit.checks.some((c) => c.name === 'node-gate' && c.status === 'failed' && c.evidence.includes(`no command for ${currentKey}`)));
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'terminal' && c.argv[1] === 'send').length, 0);
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    assertNoReviewState(out.result, store.readSnapshot(workflowId), store.readEvents(workflowId).events);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover accepts a recorded gate pass exactly once without rerunning the gate', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const command = nodeCommand("require('node:fs').appendFileSync('gate.marker', 'ran'); process.stdout.write('passed')");
  const stepId = 'scan';
  const runId = 'run_gate_replay';
  const attempt = 1;
  const taskId = 'task_gate_replay';
  const dispatchId = 'ctx_gate_replay';
  const terminal = 'term_worker_gate';
  const current = { runId, stepId, attempt, taskId, dispatchId };
  const done = {
    ...doneMessage({ id: 'msg_gate_done', dispatchId, taskId }),
    runId,
    from: `dispatch:${dispatchId}`,
    to: 'term_old',
  };
  const stale = { ...done, id: 'msg_gate_stale', payload: { ...done.payload, attempt: 0 } };
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [done, stale] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: stepId, agent: 'antigravity', task: 'Scan the workspace.', access: 'read', accept: 'report', gate: { command },
    }]);
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId, attempt, payload: { specFile: 'old-spec.md' } });
    store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { terminal } });
    store.writeSnapshot(workflowId, {
      status: 'running', runId, coordinatorTerminal: 'term_old',
      steps: { [stepId]: { status: 'running', attempt, taskId, dispatchId, terminal, window: 'open' } },
    });
    store.appendEvent(workflowId, { type: 'message', ...current, messageId: done.id, payload: done });
    const gate = await runGate({ command }, workspace);
    assert.equal(gate.passed, true);
    store.appendEvent(workflowId, {
      type: 'gate_passed', ...current, messageId: done.id,
      payload: { command, passed: true, exitCode: gate.exitCode, stdout: gate.stdout, stderr: gate.stderr, timedOut: false, error: null },
    });

    const options = { workflowId, home: temp.home, env: fake.env, takeover: true };
    const out = await runCoordinator(options);
    assert.equal(out.status, 'succeeded');
    const step = out.result.steps[stepId];
    assert.equal(step.status, 'accepted');
    assert.equal(step.attempt, attempt);
    assert.equal(step.summary, 'Done');
    assert.deepEqual(step.evidence, ['test']);
    assert.equal(step.gate.stdout, 'passed');
    assert.deepEqual((await runCoordinator(options)).result, out.result);
    assert.equal(fs.readFileSync(path.join(workspace, 'gate.marker'), 'utf8'), 'ran');
    const { events } = store.readEvents(workflowId);
    for (const type of ['message', 'gate_passed', 'step_accepted']) {
      assert.deepEqual(events.filter((event) => event.type === type).map((event) => event.messageId), [done.id]);
    }
    assert.equal(events.filter((event) => event.type === 'settled').length, 1);
    assert.deepEqual(fake.readCalls().map((call) => call.argv.slice(0, 2)), [
      ['orchestration', 'run-use'], ['orchestration', 'run-current'], ['orchestration', 'inbox'],
    ]);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

function retainedWorkerShow({ dispatchId, taskId, runId, terminal, ...overrides }) {
  return {
    dispatchId,
    taskId,
    runId,
    terminal,
    workspace: 'ws::current',
    state: 'completed',
    liveness: 'exited',
    terminalState: 'retained',
    owned: true,
    retained: true,
    keptOpen: true,
    observation: { exactWorker: true },
    ...overrides,
  };
}

function workerStartKeptOpenRule(runId, dispatchId, taskId, terminal = `term_${dispatchId}`, extra = {}) {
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
        terminal,
        workspace: 'ws::current',
        keptOpen: true,
        ...extra,
      },
    },
    exitCode: 0,
  };
}

test('successful gated AGY acceptance releases multiple workflow-retained workers including follow-up while leaving ungated worker alone', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'fix.marker');
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit1',
      agent: 'antigravity',
      task: 'Edit first file.',
      access: 'write',
      paths: ['src/a.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
    {
      id: 'edit2',
      agent: 'antigravity',
      task: 'Edit second file.',
      access: 'write',
      paths: ['src/b.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
    {
      id: 'edit3',
      agent: 'antigravity',
      task: 'Edit third file with follow-up.',
      access: 'write',
      paths: ['src/c.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const f = ${JSON.stringify(marker)}; if (fs.existsSync(f)) process.exit(0); fs.writeFileSync(f, '1'); process.exit(3);`),
      },
    },
    {
      id: 'ungated',
      agent: 'antigravity',
      task: 'Ungated read step.',
      access: 'read',
      accept: 'report',
    },
  ], { maxParallel: 4 });

  const runId = 'run_agy_success_multi';
  const e1Done = doneMessage({ id: 'm_e1', dispatchId: 'ctx_e1', taskId: 'task_e1' });
  const e2Done = doneMessage({ id: 'm_e2', dispatchId: 'ctx_e2', taskId: 'task_e2' });
  const e3Init = doneMessage({ id: 'm_e3_1', dispatchId: 'ctx_e3_1', taskId: 'task_e3_1' });
  const e3Fix = {
    ...doneMessage({ id: 'm_e3_2', dispatchId: 'ctx_e3_2', taskId: 'task_e3_2' }),
    from_handle: 'term_e3_1',
  };
  const ungatedDone = doneMessage({ id: 'm_u', dispatchId: 'ctx_u', taskId: 'task_u' });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    workerStartKeptOpenRule(runId, 'ctx_e1', 'task_e1', 'term_e1'),
    workerStartKeptOpenRule(runId, 'ctx_e2', 'task_e2', 'term_e2'),
    workerStartKeptOpenRule(runId, 'ctx_e3_1', 'task_e3_1', 'term_e3_1'),
    workerStartKeptOpenRule(runId, 'ctx_u', 'task_u', 'term_u'),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [e1Done, e2Done, e3Init, ungatedDone] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_e3_1', dispatchId: 'ctx_e3_2', taskId: 'task_e3_2', runId, state: 'ready', terminal: 'term_e3_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [e3Fix] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_e1', '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId: 'ctx_e1', taskId: 'task_e1', runId, terminal: 'term_e1' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_e2', '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId: 'ctx_e2', taskId: 'task_e2', runId, terminal: 'term_e2' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_e3_2', '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId: 'ctx_e3_2', taskId: 'task_e3_2', runId, terminal: 'term_e3_1' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_e1'], stdout: { ok: true, result: { dispatchId: 'ctx_e1', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_e2'], stdout: { ok: true, result: { dispatchId: 'ctx_e2', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_e3_2'], stdout: { ok: true, result: { dispatchId: 'ctx_e3_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_multi' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    assert.deepEqual(out.result.pendingCleanup, []);
    for (const id of ['edit1', 'edit2', 'edit3']) {
      assert.equal(out.result.steps[id].status, 'accepted');
      assert.equal(out.result.steps[id].window, 'released');
    }
    assert.equal(out.result.steps.ungated.status, 'accepted');
    assert.equal(out.result.steps.ungated.window, 'retained');

    const snapshot = store.readSnapshot(workflowId);
    for (const id of ['edit1', 'edit2', 'edit3']) {
      assert.equal(snapshot.steps[id].status, 'accepted');
      assert.equal(snapshot.steps[id].window, 'released');
    }
    assert.equal(snapshot.steps.ungated.window, 'retained');

    const { events } = store.readEvents(workflowId);
    const releasedDispatches = events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId).sort();
    assert.deepEqual(releasedDispatches, ['ctx_e1', 'ctx_e2', 'ctx_e3_2']);
    const settledIndex = events.findIndex((e) => e.type === 'settled');
    assert.ok(events.filter((e) => e.type === 'worker_released').every((e) => events.indexOf(e) < settledIndex));

    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0);
    assert.deepEqual(
      calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').map((c) => c.argv[c.argv.indexOf('--dispatch') + 1]).sort(),
      ['ctx_e1', 'ctx_e2', 'ctx_e3_2'],
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover cleans retained accepted gated AGY workers without write lock and avoids duplicate releases', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_agy_recover_clean';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit_pending_clean',
      agent: 'antigravity',
      task: 'Edit file needing cleanup after takeover.',
      access: 'write',
      paths: ['src/p.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
    {
      id: 'edit_already_released',
      agent: 'antigravity',
      task: 'Edit file already released before takeover.',
      access: 'write',
      paths: ['src/q.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
  ]);

  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit_pending_clean', attempt: 1, taskId: 'task_p', dispatchId: 'ctx_p', agent: 'antigravity', payload: { dispatchId: 'ctx_p', taskId: 'task_p', terminal: 'term_p', keptOpen: true } });
  store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'edit_pending_clean', attempt: 1, taskId: 'task_p', dispatchId: 'ctx_p', payload: { verdict: 'passed' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit_already_released', attempt: 1, taskId: 'task_q', dispatchId: 'ctx_q', agent: 'antigravity', payload: { dispatchId: 'ctx_q', taskId: 'task_q', terminal: 'term_q', keptOpen: true } });
  store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'edit_already_released', attempt: 1, taskId: 'task_q', dispatchId: 'ctx_q', payload: { verdict: 'passed' } });
  store.appendEvent(workflowId, { type: 'worker_released', runId, stepId: 'edit_already_released', attempt: 1, taskId: 'task_q', dispatchId: 'ctx_q', payload: { window: 'released', releasedBy: workflowId, reason: 'step_accepted' } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      edit_pending_clean: { status: 'accepted', attempt: 1, taskId: 'task_p', dispatchId: 'ctx_p', terminal: 'term_p', window: 'retained', verdict: 'passed', summary: 'Done', evidence: ['ok'], checks: [], attempts: [] },
      edit_already_released: { status: 'accepted', attempt: 1, taskId: 'task_q', dispatchId: 'ctx_q', terminal: 'term_q', window: 'released', verdict: 'passed', summary: 'Done', evidence: ['ok'], checks: [], attempts: [] },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_p', '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId: 'ctx_p', taskId: 'task_p', runId, terminal: 'term_p' }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: ['ctx_p'], stdout: { ok: true, result: { dispatchId: 'ctx_p', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(out.result.steps.edit_pending_clean.status, 'accepted');
    assert.equal(out.result.steps.edit_pending_clean.window, 'released');
    assert.equal(out.result.steps.edit_already_released.window, 'released');

    const second = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.deepEqual(second.result, out.result);

    const { events } = store.readEvents(workflowId);
    assert.deepEqual(events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId), ['ctx_q', 'ctx_p']);
    const releaseCalls = fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release');
    assert.deepEqual(releaseCalls.map((c) => c.argv[c.argv.indexOf('--dispatch') + 1]), ['ctx_p']);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-show').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover accepting a recorded gate pass releases workflow-retained AGY worker before settling', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const command = nodeCommand("require('node:fs').appendFileSync('gate.marker', 'ran'); process.stdout.write('passed')");
  const stepId = 'edit';
  const runId = 'run_gate_replay_ret';
  const taskId = 'task_gate_replay_ret';
  const dispatchId = 'ctx_gate_replay_ret';
  const terminal = 'term_gate_replay_ret';
  const done = {
    ...doneMessage({ id: 'msg_gate_ret_done', dispatchId, taskId }),
    runId,
    from: `dispatch:${dispatchId}`,
    to: 'term_old',
  };
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: stepId, agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['src/r.js'], accept: 'report', gate: { command },
  }]);
  const current = { runId, stepId, attempt: 1, taskId, dispatchId };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId, attempt: 1, payload: { specFile: 'old-spec.md' } });
  store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { dispatchId, taskId, terminal, keptOpen: true } });
  store.writeSnapshot(workflowId, {
    status: 'running', runId, coordinatorTerminal: 'term_old',
    steps: { [stepId]: { status: 'running', attempt: 1, taskId, dispatchId, terminal, window: 'retained' } },
  });
  store.appendEvent(workflowId, { type: 'message', ...current, messageId: done.id, payload: done });
  const gate = await runGate({ command }, workspace);
  assert.equal(gate.passed, true);
  store.appendEvent(workflowId, {
    type: 'gate_passed', ...current, messageId: done.id,
    payload: { command, passed: true, exitCode: gate.exitCode, stdout: gate.stdout, stderr: gate.stderr, timedOut: false, error: null },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId, taskId, runId, terminal }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps[stepId].status, 'accepted');
    assert.equal(out.result.steps[stepId].window, 'released');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(fs.readFileSync(path.join(workspace, 'gate.marker'), 'utf8'), 'ran');
    const { events } = store.readEvents(workflowId);
    assert.deepEqual(events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId), [dispatchId]);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('successful gated AGY acceptance does not release direct or inherited user-kept terminals', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_agy_user_kept';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'direct',
      agent: 'antigravity',
      task: 'Direct user-kept.',
      access: 'write',
      paths: ['src/d.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
    {
      id: 'inherited',
      agent: 'antigravity',
      task: 'Inherited user-kept via follow-up.',
      access: 'write',
      paths: ['src/i.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
  ]);

  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'direct', attempt: 1, taskId: 'task_d', dispatchId: 'ctx_d', agent: 'antigravity', payload: { dispatchId: 'ctx_d', taskId: 'task_d', terminal: 'term_d', keptOpen: true } });
  store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'direct', attempt: 1, taskId: 'task_d', dispatchId: 'ctx_d', payload: { window: 'retained' } });
  store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'direct', attempt: 1, taskId: 'task_d', dispatchId: 'ctx_d', payload: { verdict: 'passed' } });

  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'inherited', attempt: 1, taskId: 'task_i1', dispatchId: 'ctx_i1', agent: 'antigravity', payload: { dispatchId: 'ctx_i1', taskId: 'task_i1', terminal: 'term_i', keptOpen: true } });
  store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'inherited', attempt: 1, taskId: 'task_i1', dispatchId: 'ctx_i1', payload: { window: 'retained' } });
  store.appendEvent(workflowId, { type: 'gate_fix_dispatched', runId, stepId: 'inherited', attempt: 2, taskId: 'task_i2', dispatchId: 'ctx_i2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_i1', previousTaskId: 'task_i1', terminal: 'term_i', keptOpen: false } });
  store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'inherited', attempt: 2, taskId: 'task_i2', dispatchId: 'ctx_i2', payload: { verdict: 'passed' } });

  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      direct: { status: 'accepted', attempt: 1, taskId: 'task_d', dispatchId: 'ctx_d', terminal: 'term_d', window: 'retained', verdict: 'passed', summary: 'Done', evidence: ['ok'], checks: [], attempts: [] },
      inherited: { status: 'accepted', attempt: 2, taskId: 'task_i2', dispatchId: 'ctx_i2', terminal: 'term_i', window: 'retained', verdict: 'passed', summary: 'Fixed', evidence: ['ok'], checks: [], attempts: [], gateFixes: 1 },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.direct.window, 'retained');
    assert.equal(out.result.steps.inherited.window, 'retained');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').length, 0);
    assert.equal(fake.readCalls().some((c) => ['worker-show', 'worker-release', 'worker-stop'].includes(c.argv[1])), false);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('successful gated AGY acceptance preserves window and reports pendingCleanup for unsafe or unsuccessful releases even when unlocked', async () => {
  const cases = [
    { name: 'live', expectReleaseCall: false, show: { liveness: 'alive' } },
    { name: 'uncertain', expectReleaseCall: false, show: { liveness: 'unverifiable' } },
    { name: 'unsettled', expectReleaseCall: false, show: { state: 'running' } },
    { name: 'borrowed', expectReleaseCall: false, show: { borrowed: true } },
    { name: 'unowned', expectReleaseCall: false, show: { owned: false } },
    { name: 'inexact', expectReleaseCall: false, show: { observation: { exactWorker: false } } },
    { name: 'mismatched_run', expectReleaseCall: false, show: { runId: 'run_other' } },
    { name: 'mismatched_terminal', expectReleaseCall: false, show: { terminal: 'term_other' } },
    { name: 'show_error', expectReleaseCall: false, showError: true },
    { name: 'release_retained', expectReleaseCall: true, release: { dispatchId: 'ctx_case', state: 'retained', reason: 'ownership_transferred', processAction: 'none', archive: 'none' } },
    { name: 'release_wrong_dispatch', expectReleaseCall: true, release: { dispatchId: 'ctx_other', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } },
    { name: 'release_throw_unproven', expectReleaseCall: true, releaseThrow: true },
  ];

  for (const scenario of cases) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_unsafe_${scenario.name}`;
    const dispatchId = 'ctx_case';
    const taskId = `task_${scenario.name}`;
    const terminal = `term_${scenario.name}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit.',
      access: 'write',
      paths: ['src/x.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);
    const writeLocks = createWriteLockManager(temp.home);

    const rules = [
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      workerStartKeptOpenRule(runId, dispatchId, taskId, terminal),
      { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_case', dispatchId, taskId })] } }, exitCode: 0 },
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      scenario.showError
        ? { match: ['orchestration', 'worker-show'], stdout: { ok: false, error: { code: 'runtime_unavailable', message: 'boom' } }, exitCode: 1 }
        : { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId, taskId, runId, terminal, ...(scenario.show ?? {}) }) }, exitCode: 0 },
    ];
    if (scenario.release) {
      rules.push({ match: ['orchestration', 'worker-release'], stdout: { ok: true, result: scenario.release }, exitCode: 0 });
    } else if (scenario.releaseThrow) {
      rules.push({ match: ['orchestration', 'worker-release'], stdout: { ok: false, error: { code: 'busy', message: 'refused' } }, exitCode: 1 });
    }
    const fake = makeFakeOrca(rules, { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_${scenario.name}` } });

    try {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
      assert.equal(out.status, 'succeeded', scenario.name);
      assert.equal(out.result.steps.edit.status, 'accepted', scenario.name);
      assert.equal(out.result.steps.edit.window, 'retained', scenario.name);
      assert.equal(store.readSnapshot(workflowId).steps.edit.window, 'retained', scenario.name);
      assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0, scenario.name);
      assert.deepEqual(out.result.pendingCleanup.map((e) => e.dispatchId), [dispatchId], scenario.name);
      assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').length, 0, scenario.name);
      const calls = fake.readCalls();
      assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0, scenario.name);
      assert.equal(
        calls.some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release'),
        scenario.expectReleaseCall,
        scenario.name,
      );
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('successful gated AGY acceptance treats already-released recheck after worker-release error as released once', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_release_race';
  const dispatchId = 'ctx_race';
  const taskId = 'task_race';
  const terminal = 'term_race';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit.',
    access: 'write',
    paths: ['src/r.js'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    workerStartKeptOpenRule(runId, dispatchId, taskId, terminal),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_race', dispatchId, taskId })] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], once: true, matchContains: [dispatchId, '--full'], stdout: { ok: true, result: retainedWorkerShow({ dispatchId, taskId, runId, terminal }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], stdout: { ok: false, error: { code: 'dispatch_gone', message: 'already released' } }, exitCode: 1 },
    { match: ['orchestration', 'worker-show'], matchContains: [dispatchId], stdout: { ok: true, result: retainedWorkerShow({ dispatchId, taskId, runId, terminal, terminalState: 'released', retained: false, keptOpen: false }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_race' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.edit.status, 'accepted');
    assert.equal(out.result.steps.edit.window, 'released');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.deepEqual(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId), [dispatchId]);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

function realSettledLiveRetainedShow({ dispatchId, taskId, runId, terminal, workspace = 'ws::current' }) {
  return {
    dispatch: {
      id: dispatchId,
      taskId,
      runId,
      assigneeHandle: terminal,
      status: 'completed',
      completedAt: '2026-12-21T12:42:30.000Z',
      capabilityRevokedAt: '2026-12-21T12:42:30.100Z',
    },
    worker: {
      dispatchId,
      agentTerminalHandle: terminal,
      state: 'succeeded',
      stage: 'settled',
      worktreeId: workspace,
    },
    projection: {
      liveness: { verdict: 'live' },
      stage: {
        worker: 'succeeded',
        dispatch: 'completed',
        detail: 'settled',
        activity: 'done',
      },
      outcome: 'succeeded',
      nextAction: { kind: 'none' },
      attention: { requiresAction: false },
    },
    observation: {
      agentWait: null,
      exactWorker: true,
      status: 'live',
    },
    terminalResource: {
      handle: terminal,
      ownerDispatchId: dispatchId,
      ownershipState: 'owned',
      releaseState: 'retained',
      retainedReason: 'user_requested',
    },
  };
}

test('successful gated AGY acceptance releases real nested live settled retained workers with automatic journal keepOpen', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const writeLocks = createWriteLockManager(temp.home);
  const ids = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const { store, workflowId } = initWorkflow(
    temp.home,
    workspace,
    ids.map((id) => ({
      id,
      agent: 'antigravity',
      task: `Edit ${id}.`,
      access: 'write',
      paths: [`src/${id}.js`],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    })),
    { maxParallel: 5 },
  );
  const runId = 'run_real_live_5';
  const finishing = realSettledLiveRetainedShow({ dispatchId: 'ctx_e5', taskId: 'task_e5', runId, terminal: 'term_e5' });
  finishing.projection.stage.activity = 'working';
  const messages = ids.map((id) => doneMessage({ id: `m_${id}`, dispatchId: `ctx_${id}`, taskId: `task_${id}` }));
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    ...ids.map((id) => workerStartKeptOpenRule(runId, `ctx_${id}`, `task_${id}`, `term_${id}`)),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: ['ctx_e5', '--full'], once: true,
      stdout: { ok: true, result: finishing }, exitCode: 0 },
    ...ids.map((id) => ({
      match: ['orchestration', 'worker-show'],
      matchContains: [`ctx_${id}`, '--full'],
      stdout: { ok: true, result: realSettledLiveRetainedShow({ dispatchId: `ctx_${id}`, taskId: `task_${id}`, runId, terminal: `term_${id}` }) },
      exitCode: 0,
    })),
    ...ids.map((id) => ({
      match: ['orchestration', 'worker-release'],
      matchContains: [`ctx_${id}`],
      stdout: { ok: true, result: { dispatchId: `ctx_${id}`, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } },
      exitCode: 0,
    })),
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_real_live_5' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    for (const id of ids) {
      assert.equal(out.result.steps[id].status, 'accepted');
      assert.equal(out.result.steps[id].window, 'released');
      assert.equal(store.readSnapshot(workflowId).steps[id].window, 'released');
    }
    const { events } = store.readEvents(workflowId);
    assert.deepEqual(
      events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId).sort(),
      ids.map((id) => `ctx_${id}`),
    );
    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0);
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length, 5);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('real nested live settled retained path blocks snapshot-only, follow-up, manual keep, and unsafe near misses while keeping failed path unchanged', async () => {
  const scenarios = [
    {
      name: 'snapshot_only_no_journal_keepOpen',
      dispatchedPayload: { dispatchId: 'ctx_n', taskId: 'task_n', terminal: 'term_n', keptOpen: false },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'follow_up_live_settled',
      followUp: true,
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'manual_window_kept_open',
      manualKeep: true,
      expectRelease: false,
      expectPending: false,
    },
    {
      name: 'cli_keep_open',
      cliKeep: true,
      expectRelease: false,
      expectPending: false,
    },
    {
      name: 'busy_attention_required',
      mutateShow: (p) => { p.projection.attention.requiresAction = true; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'waiting_agent_wait',
      mutateShow: (p) => { p.agentWait = { kind: 'approval' }; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'borrowed_worker',
      mutateShow: (p) => { p.worker.borrowed = true; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'unowned_terminal_resource',
      mutateShow: (p) => { p.terminalResource.ownershipState = 'unowned'; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'mismatched_owner_dispatch',
      mutateShow: (p) => { p.terminalResource.ownerDispatchId = 'ctx_other'; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'missing_revoked_timestamp',
      mutateShow: (p) => { delete p.dispatch.capabilityRevokedAt; },
      expectRelease: false,
      expectPending: true,
    },
    {
      name: 'follow_up_of_in_show',
      mutateShow: (p) => { p.followUpOf = 'ctx_prev'; },
      expectRelease: false,
      expectPending: true,
    },
  ];

  for (const scenario of scenarios) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_live_guard_${scenario.name}`;
    const dispatchId = 'ctx_n';
    const taskId = 'task_n';
    const terminal = 'term_n';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit.',
      access: 'write',
      paths: ['src/n.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);

    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    if (scenario.followUp) {
      store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_n1', dispatchId: 'ctx_n1', agent: 'antigravity', payload: { dispatchId: 'ctx_n1', taskId: 'task_n1', terminal, keptOpen: true } });
      store.appendEvent(workflowId, { type: 'gate_fix_dispatched', runId, stepId: 'edit', attempt: 2, taskId, dispatchId, payload: { mode: 'follow_up', previousDispatchId: 'ctx_n1', previousTaskId: 'task_n1', terminal, keptOpen: false } });
      store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'edit', attempt: 2, taskId, dispatchId, payload: { verdict: 'passed' } });
    } else {
      store.appendEvent(workflowId, {
        type: 'dispatched',
        runId,
        stepId: 'edit',
        attempt: 1,
        taskId,
        dispatchId,
        agent: 'antigravity',
        payload: scenario.dispatchedPayload ?? { dispatchId, taskId, terminal, keptOpen: true },
      });
      if (scenario.cliKeep) store.keepWindowOpen(workflowId, terminal);
      if (scenario.manualKeep) {
        store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, payload: { window: 'retained' } });
      }
      store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, payload: { verdict: 'passed' } });
    }
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        edit: {
          status: 'accepted',
          attempt: scenario.followUp ? 2 : 1,
          dispatchId,
          taskId,
          terminal,
          window: 'retained',
          verdict: 'passed',
          summary: 'Done',
          evidence: ['ok'],
          checks: [],
          attempts: [],
          gateFixes: scenario.followUp ? 1 : 0,
        },
      },
    });

    const showPayload = realSettledLiveRetainedShow({ dispatchId, taskId, runId, terminal });
    if (scenario.mutateShow) {
      scenario.mutateShow(showPayload);
    }
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: showPayload }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

    try {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
      assert.equal(out.status, 'succeeded', scenario.name);
      assert.equal(out.result.steps.edit.status, 'accepted', scenario.name);
      assert.equal(out.result.steps.edit.window, 'retained', scenario.name);
      assert.deepEqual(
        out.result.pendingCleanup.map((e) => e.dispatchId),
        scenario.expectPending ? [dispatchId] : [],
        scenario.name,
      );
      const calls = fake.readCalls();
      assert.equal(calls.some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release'), scenario.expectRelease, scenario.name);
      assert.equal(calls.some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop'), false, scenario.name);
      assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').length, 0, scenario.name);
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }

  const tempFail = makeTempHome();
  const wsFail = fs.mkdtempSync(path.join(tempFail.home, 'ws-'));
  const failLocks = createWriteLockManager(tempFail.home);
  const { store: failStore, workflowId: failWf } = initWorkflow(tempFail.home, wsFail, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit fails gate.',
    access: 'write',
    paths: ['src/f.js'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(2)') },
  }]);
  const failRun = 'run_fail_live_stays_locked';
  const failFake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: failRun } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: failRun } }, exitCode: 0 },
    workerStartKeptOpenRule(failRun, 'ctx_f1', 'task_f1', 'term_f1'),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_f1', dispatchId: 'ctx_f1', taskId: 'task_f1' })] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_f1', dispatchId: 'ctx_f2', taskId: 'task_f2', runId: failRun, state: 'ready', terminal: 'term_f1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [{ ...doneMessage({ id: 'm_f2', dispatchId: 'ctx_f2', taskId: 'task_f2' }), from_handle: 'term_f1' }] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realSettledLiveRetainedShow({ dispatchId: 'ctx_f2', taskId: 'task_f2', runId: failRun, terminal: 'term_f1' }) }, exitCode: 0 },
  ], { env: { ...tempFail.env, ORCA_TERMINAL_HANDLE: 'term_coord_fail_live' } });

  try {
    const out = await runCoordinator({ workflowId: failWf, home: tempFail.home, env: failFake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.equal(failLocks.list({ workspaceRoot: wsFail }).length, 1);
    assert.deepEqual(out.result.pendingCleanup.map((e) => e.dispatchId), ['ctx_f2']);
    assert.equal(failStore.readEvents(failWf).events.filter((e) => e.type === 'worker_released').length, 0);
    assert.equal(failFake.readCalls().some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release'), false);
    assert.equal(failFake.readCalls().some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop'), false);
  } finally {
    failFake.cleanup();
    tempFail.cleanup();
  }
});

function realSettledLiveRetainedFollowUpShow({
  dispatchId = 'ctx_599f15ea7522',
  taskId = 'task_ecd958d275b6',
  runId = 'run_52d2e332b3c2',
  terminal = 'term_9db82f8e-b92d-401f-b91e-0e57d00fc42e',
  workspace = 'ws::current',
  followUpOf = 'ctx_f73186f2d8f7',
  originDispatchId = 'ctx_f73186f2d8f7',
  priorOwnerDispatchIds = ['ctx_f73186f2d8f7'],
  runtimeEpoch = '824888d1-2d92-4687-84ca-8380595a60ee',
  ptyId = 'ws::current@@3a5be8b1',
  incarnationId = '594d2e0b-ad9f-4518-bb2c-5ae78e7034d0',
  resourceId = 'wtr_0f249d6e034b',
} = {}) {
  const incarnation = `${ptyId}:${incarnationId}`;
  return {
    dispatch: {
      id: dispatchId,
      runId,
      taskId,
      task_id: taskId,
      assigneeHandle: terminal,
      processIncarnation: incarnation,
      capabilityRevokedAt: '2026-12-21T15:00:41.026Z',
      retryOfDispatchId: null,
      creatorDispatchId: null,
      followUpOf,
      status: 'completed',
      completedAt: '2026-12-21T15:00:41.026Z',
    },
    worker: {
      dispatchId,
      runtimeEpoch,
      state: 'succeeded',
      stage: 'settled',
      worktreeId: workspace,
      agentTerminalHandle: terminal,
      effects: [
        { kind: 'worktree', action: 'reused', id: workspace },
        { kind: 'setup', action: 'not_applicable', state: 'not_applicable' },
        { kind: 'terminal', role: 'agent', action: 'reused', id: terminal },
        { kind: 'dispatch_input', role: 'agent', id: terminal, state: 'accepted' },
      ],
      residualResources: [],
      startOptions: {
        resolvedWorktreeId: workspace,
        terminal,
      },
    },
    projection: {
      id: dispatchId,
      dispatchId,
      taskId,
      runId,
      stage: {
        worker: 'succeeded',
        dispatch: 'completed',
        detail: 'settled',
        activity: 'done',
      },
      outcome: 'succeeded',
      liveness: {
        verdict: 'live',
        observedAt: 1797865244882,
        source: 'agent_status',
      },
      resource: {
        state: 'owned',
        id: resourceId,
        ownerDispatchId: dispatchId,
        releaseState: 'retained',
        terminalState: 'retained',
      },
      nextAction: { kind: 'none', argv: [] },
      attention: {
        categories: ['root_completion'],
        requiresAction: false,
      },
    },
    handedOnTo: null,
    terminalResource: {
      id: resourceId,
      ownershipState: 'owned',
      releaseState: 'retained',
      retainedReason: 'user_requested',
      terminalHandle: terminal,
      worktreeId: workspace,
      endpointId: runtimeEpoch,
      endpointIncarnation: incarnation,
      originDispatchId,
      ownerDispatchId: dispatchId,
      priorOwnerDispatchIds,
      releaseRequestedAt: null,
      releaseCompletedAt: null,
      releaseError: null,
      recoveryAttemptCount: 0,
      lastRecoveryAt: null,
      autoReleaseAt: null,
    },
    terminal: {
      handle: terminal,
      ptyId,
      incarnationId,
      orphaned: false,
      worktreeId: workspace,
      connected: true,
      writable: true,
      agentWait: null,
    },
    observation: {
      status: 'live',
      exactWorker: true,
      agentWait: null,
    },
    autoReleaseAt: null,
    coordinatedFrom: null,
  };
}

test('successful gated AGY acceptance releases real nested live settled retained follow-up worker matching automatic journal chain', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const writeLocks = createWriteLockManager(temp.home);
  const runId = 'run_52d2e332b3c2';
  const prevDispatchId = 'ctx_f73186f2d8f7';
  const prevTaskId = 'task_9ad10827da33';
  const dispatchId = 'ctx_599f15ea7522';
  const taskId = 'task_ecd958d275b6';
  const terminal = 'term_9db82f8e-b92d-401f-b91e-0e57d00fc42e';
  const target = path.join(workspace, 'repair.txt');
  const gateScript = `const fs = require('node:fs'); if (!fs.existsSync(${JSON.stringify(target)})) { fs.writeFileSync(${JSON.stringify(target)}, 'draft\\n'); process.exit(1); } process.exit(0);`;

  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'repair',
    agent: 'antigravity',
    task: 'Two-phase repair.',
    access: 'write',
    paths: ['repair.txt'],
    accept: 'report',
    gate: { command: nodeCommand(gateScript) },
  }]);

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    workerStartKeptOpenRule(runId, prevDispatchId, prevTaskId, terminal),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_1', dispatchId: prevDispatchId, taskId: prevTaskId })] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    {
      match: ['orchestration', 'send'],
      stdout: {
        ok: true,
        result: {
          delivery: 'follow_up',
          followUpOf: prevDispatchId,
          dispatchId,
          taskId,
          runId,
          state: 'ready',
          terminal,
          workspace: 'ws::current',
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
          messages: [{ ...doneMessage({ id: 'msg_2', dispatchId, taskId }), from_handle: terminal }],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-show'],
      matchContains: [dispatchId, '--full'],
      stdout: { ok: true, result: realSettledLiveRetainedFollowUpShow({ dispatchId, taskId, runId, terminal, followUpOf: prevDispatchId, originDispatchId: prevDispatchId, priorOwnerDispatchIds: [prevDispatchId] }) },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-release'],
      matchContains: [dispatchId],
      stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_followup_release' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.repair.status, 'accepted');
    assert.equal(out.result.steps.repair.attempt, 2);
    assert.equal(out.result.steps.repair.dispatchId, dispatchId);
    assert.equal(out.result.steps.repair.window, 'released');
    assert.equal(store.readSnapshot(workflowId).steps.repair.window, 'released');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    const { events } = store.readEvents(workflowId);
    assert.deepEqual(events.filter((e) => e.type === 'worker_released').map((e) => e.dispatchId), [dispatchId]);
    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0);
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('takeover cleans real nested live settled retained follow-up worker once and stays idempotent', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_followup_takeover';
  const prevDispatchId = 'ctx_prev_1';
  const prevTaskId = 'task_prev_1';
  const dispatchId = 'ctx_follow_2';
  const taskId = 'task_follow_2';
  const terminal = 'term_follow_same';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'repair',
    agent: 'antigravity',
    task: 'Two-phase repair.',
    access: 'write',
    paths: ['repair.txt'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);

  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: prevTaskId, dispatchId: prevDispatchId, agent: 'antigravity', payload: { dispatchId: prevDispatchId, taskId: prevTaskId, terminal, keptOpen: true } });
  store.appendEvent(workflowId, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId, dispatchId, payload: { mode: 'follow_up', previousDispatchId: prevDispatchId, previousTaskId: prevTaskId, terminal, keptOpen: false } });
  store.appendEvent(workflowId, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId, dispatchId, payload: { verdict: 'passed' } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      repair: { status: 'accepted', attempt: 2, taskId, dispatchId, terminal, window: 'retained', verdict: 'passed', summary: 'Fixed', evidence: ['ok'], checks: [], attempts: [{ attempt: 1, dispatchId: prevDispatchId, status: 'failed', reason: 'gate failed' }], gateFixes: 1 },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: realSettledLiveRetainedFollowUpShow({ dispatchId, taskId, runId, terminal, followUpOf: prevDispatchId, originDispatchId: prevDispatchId, priorOwnerDispatchIds: [prevDispatchId] }) }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.repair.window, 'released');
    assert.deepEqual(out.result.pendingCleanup, []);
    const second = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
    assert.deepEqual(second.result, out.result);
    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length, 1);
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('canReleaseAcceptedSettledRetainedWorker rejects mismatched follow-up chain proofs', () => {
  const baseProof = () => ({
    observationStatus: 'live',
    exactWorker: true,
    agentWait: null,
    dispatchStatus: 'completed',
    completedAt: '2026-12-21T15:00:41.026Z',
    capabilityRevokedAt: '2026-12-21T15:00:41.026Z',
    workerState: 'succeeded',
    workerStage: 'settled',
    projectionStage: { worker: 'succeeded', dispatch: 'completed', detail: 'settled', activity: 'done' },
    outcome: 'succeeded',
    nextActionKind: 'none',
    requiresAction: false,
    ownershipState: 'owned',
    ownerDispatchId: 'ctx_2',
    releaseState: 'retained',
    retainedReason: 'user_requested',
    followUpOf: 'ctx_1',
    handedOnTo: null,
    originDispatchId: 'ctx_1',
    priorOwnerDispatchIds: ['ctx_1'],
  });
  const baseInfo = () => ({
    dispatchId: 'ctx_2',
    taskId: 'task_2',
    runId: 'run_1',
    terminal: 'term_1',
    state: 'succeeded',
    liveness: 'live',
    terminalState: 'retained',
    observation: { exactWorker: true },
    settledRetained: baseProof(),
  });
  const expected = {
    originDispatchId: 'ctx_1',
    followUpOf: 'ctx_1',
    priorOwnerDispatchIds: ['ctx_1'],
    terminal: 'term_1',
  };
  assert.equal(canReleaseAcceptedSettledRetainedWorker(baseInfo(), { expectedFollowUpChain: expected }), true);
  assert.equal(canReleaseAcceptedSettledRetainedWorker(baseInfo()), false, 'follow-up proof rejected when no chain expected');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), followUpOf: undefined, handedOnTo: undefined, originDispatchId: undefined, priorOwnerDispatchIds: undefined } }, { expectedFollowUpChain: expected }), false, 'non-follow-up proof rejected when chain expected');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), followUpOf: 'ctx_other' } }, { expectedFollowUpChain: expected }), false, 'followUpOf mismatch');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), originDispatchId: 'ctx_other' } }, { expectedFollowUpChain: expected }), false, 'originDispatchId mismatch');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), priorOwnerDispatchIds: ['ctx_other', 'ctx_1'] } }, { expectedFollowUpChain: expected }), false, 'extra prior owner');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), handedOnTo: 'ctx_3' } }, { expectedFollowUpChain: expected }), false, 'handedOnTo set');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), terminal: 'term_other' }, { expectedFollowUpChain: expected }), false, 'terminal mismatch');
  assert.equal(canReleaseAcceptedSettledRetainedWorker({ ...baseInfo(), settledRetained: { ...baseProof(), ownerDispatchId: 'ctx_1' } }, { expectedFollowUpChain: expected }), false, 'ownerDispatchId mismatch');
});

test('follow-up live settled retained journal guards fail closed for invalid chains, manual keep, and missing acceptance', async () => {
  const cases = [
    {
      name: 'prev_task_mismatch',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_wrong', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: true,
    },
    {
      name: 'attempt_gap',
      attempt: 3,
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 3, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 3, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: true,
    },
    {
      name: 'terminal_mismatch_in_journal',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_other', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: true,
    },
    {
      name: 'root_not_kept_open',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: true,
    },
    {
      name: 'missing_step_accepted',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
      },
      expectPending: true,
    },
    {
      name: 'duplicate_follow_up_event',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: true,
    },
    {
      name: 'manual_window_kept_open_on_root',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'window_kept_open', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { window: 'retained' } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
      },
      expectPending: false,
    },
    {
      name: 'cli_keep_open_on_terminal',
      setup: (store, wf, runId) => {
        store.appendEvent(wf, { type: 'dispatched', runId, stepId: 'repair', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', keptOpen: true } });
        store.appendEvent(wf, { type: 'gate_fix_dispatched', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false } });
        store.appendEvent(wf, { type: 'step_accepted', runId, stepId: 'repair', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', payload: { verdict: 'passed' } });
        store.keepWindowOpen(wf, 'term_1');
      },
      expectPending: false,
    },
  ];

  for (const scenario of cases) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_guard_${scenario.name}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: 'repair',
      agent: 'antigravity',
      task: 'Two-phase repair.',
      access: 'write',
      paths: ['repair.txt'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    scenario.setup(store, workflowId, runId);
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        repair: { status: 'accepted', attempt: scenario.attempt ?? 2, taskId: 'task_2', dispatchId: 'ctx_2', terminal: 'term_1', window: 'retained', verdict: 'passed', summary: 'Fixed', evidence: ['ok'], checks: [], attempts: [], gateFixes: 1 },
      },
    });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2', '--full'], stdout: { ok: true, result: realSettledLiveRetainedFollowUpShow({ dispatchId: 'ctx_2', taskId: 'task_2', runId, terminal: 'term_1', followUpOf: 'ctx_1', originDispatchId: 'ctx_1', priorOwnerDispatchIds: ['ctx_1'] }) }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
    try {
      const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
      assert.equal(out.status, 'succeeded', scenario.name);
      assert.equal(out.result.steps.repair.window, 'retained', scenario.name);
      assert.deepEqual(
        out.result.pendingCleanup.map((e) => e.dispatchId),
        scenario.expectPending ? ['ctx_2'] : [],
        scenario.name,
      );
      const calls = fake.readCalls();
      assert.equal(calls.some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release'), false, scenario.name);
      assert.equal(calls.some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop'), false, scenario.name);
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 10000) {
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

function endedShowFor({ dispatchId, runId, taskId, terminal }) {
  const show = realWorkerShow({ dispatchId, runId, taskId, terminal, ended: true });
  show.owned = true;
  show.liveness = 'exited';
  show.projection.liveness.verdict = 'exited';
  return show;
}

function writeScenario(scenarioPath, rules) {
  const tmpPath = `${scenarioPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(rules, null, 2), 'utf8');
  fs.renameSync(tmpPath, scenarioPath);
}

test('gate repair is deferred when paused before gate fails, blocks conflicts and probing, and sends one repair on resume', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'gate.marker');
  const runId = 'run_gate_paused_before';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'scan',
      agent: 'antigravity',
      task: 'Run gated write.',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const m = ${JSON.stringify(marker)}; if (fs.existsSync(m)) process.exit(0); fs.writeFileSync(m, '1'); process.stderr.write('first-fail'); process.exit(3);`),
      },
    },
    {
      id: 'conflict',
      agent: 'antigravity',
      task: 'Conflicting write.',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    },
  ], { maxParallel: 2 });
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_scan_1', dispatchId: 'ctx_scan_1', taskId: 'task_scan_1' });
  const fixed = doneMessage({ id: 'msg_scan_fix', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix' });
  const conflictDone = doneMessage({ id: 'msg_conflict_1', dispatchId: 'ctx_conflict_1', taskId: 'task_conflict_1' });
  const baseRules = [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_scan_1', taskId: 'task_scan_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_scan_1', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix', runId, state: 'ready', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_conflict_1', taskId: 'task_conflict_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_conflict_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
  ];
  const checkMessages = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkMessages([])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_p1' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, stallAfterMs: 60, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.scan?.status === 'running', 'scan running');
    await submitControl({ store, workflowId, action: 'pause' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), 'paused event');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([initial])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_failed'), 'gate_failed event');
    const callsAtDefer = fake.readCalls();
    const showAtDefer = callsAtDefer.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-show').length;
    const readAtDefer = callsAtDefer.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-read').length;
    const stallAtDefer = store.readEvents(workflowId).events.filter((e) => e.type === 'stall_suspected').length;
    await sleep(220);
    assert.equal(settled, false);
    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'paused');
    assert.equal(snap.steps.scan.status, 'running');
    assert.equal(snap.steps.scan.lockHeld, true);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);
    const midEvents = store.readEvents(workflowId).events;
    assert.equal(midEvents.filter((e) => e.type === 'gate_fix_intent').length, 0);
    assert.equal(midEvents.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(midEvents.filter((e) => e.type === 'stall_suspected').length, stallAtDefer);
    const midCalls = fake.readCalls();
    assert.equal(midCalls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    assert.equal(midCalls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-show').length, showAtDefer);
    assert.equal(midCalls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-read').length, readAtDefer);
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([])]);
    await submitControl({ store, workflowId, action: 'resume' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_fix_dispatched'), 'gate_fix_dispatched');
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 1);
    assert.equal(store.readSnapshot(workflowId).steps.conflict.status, 'pending');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([fixed])]);
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.conflict?.status === 'running', 'conflict running');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([conflictDone])]);
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.scan.status, 'accepted');
    assert.equal(out.result.steps.scan.gateFixes, 1);
    assert.equal(out.result.steps.scan.gate.passed, true);
    assert.equal(out.result.steps.conflict.status, 'accepted');
    const finalEvents = store.readEvents(workflowId).events;
    assert.equal(finalEvents.filter((e) => e.type === 'gate_failed').length, 1);
    assert.equal(finalEvents.filter((e) => e.type === 'gate_fix_intent').length, 1);
    assert.equal(finalEvents.filter((e) => e.type === 'gate_fix_dispatched').length, 1);
    assert.equal(finalEvents.filter((e) => e.type === 'gate_passed' && e.stepId === 'scan').length, 1);
    assert.equal(finalEvents.filter((e) => e.type === 'gate_passed' && e.stepId === 'conflict').length, 1);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
  } finally {
    if (!settled) {
      await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
      await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
    }
    fake.cleanup();
    temp.cleanup();
  }
});

test('pause queued during gate defers repair until resume without writing gate_fix_intent', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'gate.marker');
  const gateStarted = path.join(workspace, 'gate.started');
  const gateRelease = path.join(workspace, 'gate.release');
  const runId = 'run_gate_pause_during';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'scan',
      agent: 'antigravity',
      task: 'Run slow gate.',
      access: 'write',
      paths: ['a.txt'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const m = ${JSON.stringify(marker)}; const s = ${JSON.stringify(gateStarted)}; const r = ${JSON.stringify(gateRelease)}; if (fs.existsSync(m)) process.exit(0); fs.writeFileSync(s, '1'); const deadline = Date.now() + 8000; while (!fs.existsSync(r) && Date.now() < deadline) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } fs.writeFileSync(m, '1'); process.stderr.write('slow-fail'); process.exit(3);`),
      },
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_scan_1', dispatchId: 'ctx_scan_1', taskId: 'task_scan_1' });
  const fixed = doneMessage({ id: 'msg_scan_fix', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix' });
  const baseRules = [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_scan_1', taskId: 'task_scan_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_scan_1', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix', runId, state: 'ready', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0 },
  ];
  const checkMessages = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkMessages([initial])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_p2' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    await waitForCondition(() => fs.existsSync(gateStarted), 'gate started');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([])]);
    await submitControl({ store, workflowId, action: 'pause' });
    fs.writeFileSync(gateRelease, 'go', 'utf8');
    await waitForCondition(() => {
      const evs = store.readEvents(workflowId).events;
      return evs.some((e) => e.type === 'gate_failed') && evs.some((e) => e.type === 'paused');
    }, 'gate_failed and paused');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([{ ...initial, id: 'msg_scan_again' }])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'message' && e.messageId === 'msg_scan_again'), 'second worker_done');
    await sleep(400);
    assert.equal(settled, false);
    assert.equal(store.readSnapshot(workflowId).steps.scan.status, 'running');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'gate_fix_intent').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    await submitControl({ store, workflowId, action: 'resume' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_fix_dispatched'), 'gate_fix_dispatched');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([fixed])]);
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.scan.gateFixes, 1);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'gate_fix_intent').length, 1);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
  } finally {
    if (!fs.existsSync(gateRelease)) {
      fs.writeFileSync(gateRelease, 'cleanup', 'utf8');
    }
    if (!settled) {
      await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
      await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
    }
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop queued during gate cancels without sending repair when finished worker ended', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const gateStarted = path.join(workspace, 'gate.started');
  const gateRelease = path.join(workspace, 'gate.release');
  const runId = 'run_gate_stop_during';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'scan',
      agent: 'antigravity',
      task: 'Run slow gate.',
      access: 'write',
      paths: ['a.txt'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const s = ${JSON.stringify(gateStarted)}; const r = ${JSON.stringify(gateRelease)}; fs.writeFileSync(s, '1'); const deadline = Date.now() + 8000; while (!fs.existsSync(r) && Date.now() < deadline) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } process.stderr.write('stop-fail'); process.exit(3);`),
      },
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_scan_1', dispatchId: 'ctx_scan_1', taskId: 'task_scan_1' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_scan_1', taskId: 'task_scan_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShowFor({ dispatchId: 'ctx_scan_1', runId, taskId: 'task_scan_1', terminal: 'term_scan_1' }) }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_s1' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  try {
    await waitForCondition(() => fs.existsSync(gateStarted), 'gate started');
    await submitControl({ store, workflowId, action: 'stop' });
    fs.writeFileSync(gateRelease, 'go', 'utf8');
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.scan.status, 'cancelled');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'gate_fix_intent').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
  } finally {
    if (!fs.existsSync(gateRelease)) {
      fs.writeFileSync(gateRelease, 'cleanup', 'utf8');
    }
    await Promise.allSettled([runPromise]);
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop while gate repair is deferred cancels without sending repair and releases write lock', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_gate_stop_deferred';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'scan',
      agent: 'antigravity',
      task: 'Run failing gate.',
      access: 'write',
      paths: ['a.txt'],
      accept: 'report',
      gate: { command: nodeCommand("process.stderr.write('deferred-fail'); process.exit(3)") },
    },
  ]);
  const writeLocks = createWriteLockManager(temp.home);
  const initial = doneMessage({ id: 'msg_scan_1', dispatchId: 'ctx_scan_1', taskId: 'task_scan_1' });
  const baseRules = [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_scan_1', taskId: 'task_scan_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShowFor({ dispatchId: 'ctx_scan_1', runId, taskId: 'task_scan_1', terminal: 'term_scan_1' }) }, exitCode: 0 },
  ];
  const checkMessages = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkMessages([])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_s2' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  try {
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.scan?.status === 'running', 'scan running');
    await submitControl({ store, workflowId, action: 'pause' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), 'paused event');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([initial])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_failed'), 'gate_failed event');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'gate_fix_intent').length, 0);
    await submitControl({ store, workflowId, action: 'stop' });
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.scan.status, 'cancelled');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    const events = store.readEvents(workflowId).events;
    assert.equal(events.filter((e) => e.type === 'gate_fix_intent').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
  } finally {
    await Promise.allSettled([runPromise]);
    fake.cleanup();
    temp.cleanup();
  }
});

test('another running step completes while a gate repair is deferred', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const marker = path.join(workspace, 'gate.marker');
  const runId = 'run_gate_peer_completes';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'scan',
      agent: 'antigravity',
      task: 'Run gated step.',
      access: 'read',
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs = require('node:fs'); const m = ${JSON.stringify(marker)}; if (fs.existsSync(m)) process.exit(0); fs.writeFileSync(m, '1'); process.stderr.write('peer-test-fail'); process.exit(3);`),
      },
    },
    {
      id: 'peer',
      agent: 'antigravity',
      task: 'Other running step.',
      access: 'read',
      accept: 'report',
    },
  ], { maxParallel: 2 });
  const scanInitial = doneMessage({ id: 'msg_scan_1', dispatchId: 'ctx_scan_1', taskId: 'task_scan_1' });
  const peerDone = doneMessage({ id: 'msg_peer_1', dispatchId: 'ctx_peer_1', taskId: 'task_peer_1' });
  const scanFixed = doneMessage({ id: 'msg_scan_fix', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix' });
  const baseRules = [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_scan_1', taskId: 'task_scan_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_peer_1', taskId: 'task_peer_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_peer_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_scan_1', dispatchId: 'ctx_scan_fix', taskId: 'task_scan_fix', runId, state: 'ready', terminal: 'term_scan_1', workspace: 'ws::current' } }, exitCode: 0 },
  ];
  const checkMessages = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkMessages([])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_peer' } });
  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    await waitForCondition(() => {
      const steps = store.readSnapshot(workflowId)?.steps;
      return steps?.scan?.status === 'running' && steps?.peer?.status === 'running';
    }, 'both running');
    await submitControl({ store, workflowId, action: 'pause' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), 'paused event');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([scanInitial])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_failed'), 'gate_failed event');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([peerDone])]);
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.peer?.status === 'accepted', 'peer accepted while paused');
    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'paused');
    assert.equal(snap.steps.peer.status, 'accepted');
    assert.equal(snap.steps.scan.status, 'running');
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'gate_fix_intent').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([])]);
    await submitControl({ store, workflowId, action: 'resume' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_fix_dispatched'), 'gate_fix_dispatched');
    writeScenario(fake.scenarioPath, [...baseRules, checkMessages([scanFixed])]);
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.scan.status, 'accepted');
    assert.equal(out.result.steps.scan.gateFixes, 1);
    assert.equal(out.result.steps.peer.status, 'accepted');
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
  } finally {
    if (!settled) {
      await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
      await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
    }
    fake.cleanup();
    temp.cleanup();
  }
});

test('stop and active-step skip succeed on exact owned live auto-kept gated AGY step', async () => {
  for (const mode of ['stop_active_show', 'stop_retained_show', 'skip_retained_show']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_autokept_${mode}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Gated AGY step.',
        access: 'read',
        accept: 'report',
        gate: { command: nodeCommand('process.exit(0)') },
      },
    ]);
    const showResult = mode === 'stop_active_show'
      ? {
          runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1',
          state: 'running', workspace: 'ws::current', liveness: 'alive', terminalState: 'active',
          observation: { exactWorker: true },
        }
      : {
          runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1',
          state: 'running', workspace: 'ws::current', liveness: 'alive', terminalState: 'retained',
          window: 'retained', keptOpen: true, owned: true, observation: { exactWorker: true },
        };
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current', keptOpen: true } },
        exitCode: 0,
      },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1', '--full'], stdout: { ok: true, result: showResult }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_${mode}` } });
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
    let settled = false;
    runPromise.finally(() => { settled = true; });
    try {
      const runningSnap = await waitForCondition(() => {
        const snap = store.readSnapshot(workflowId);
        return snap?.steps?.edit?.status === 'running' ? snap : null;
      }, `${mode} running`);
      assert.equal(runningSnap.steps.edit.window, 'retained', mode);
      if (mode === 'skip_retained_show') {
        await submitControl({ store, workflowId, action: 'skip', stepId: 'edit', expectedAttempt: runningSnap.steps.edit.attempt });
        const out = await runPromise;
        assert.equal(out.status, 'failed', mode);
        assert.equal(out.result.steps.edit.status, 'skipped', mode);
      } else {
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'cancelled', mode);
        assert.equal(out.result.steps.edit.status, 'cancelled', mode);
        assert.deepEqual(out.result.pendingCleanup, [], mode);
      }
      assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 1, mode);
    } finally {
      if (!settled) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('stop refuses user-kept or borrowed auto-kept gated AGY terminals', async () => {
  for (const mode of ['user_keep_store', 'user_keep_event', 'borrowed', 'unowned', 'inexact']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_refuse_${mode}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Gated AGY step.',
        access: 'read',
        accept: 'report',
        gate: { command: nodeCommand('process.exit(0)') },
      },
    ]);
    const showResult = {
      runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1',
      state: 'running', workspace: 'ws::current', liveness: 'alive', terminalState: 'retained',
      window: 'retained', keptOpen: true,
      owned: mode !== 'unowned',
      borrowed: mode === 'borrowed',
      observation: { exactWorker: mode !== 'inexact' },
    };
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current', keptOpen: true } },
        exitCode: 0,
      },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1', '--full'], stdout: { ok: true, result: showResult }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_refuse_${mode}` } });
    let runPromise = null;
    let settled = true;
    try {
      if (mode === 'user_keep_event') {
        store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_prev' } });
        store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 'edit', attempt: 1, agent: 'antigravity', payload: { specFile: 'spec.md' } });
        store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', workspace: 'ws::current', agent: 'antigravity', keptOpen: true } });
        store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { window: 'retained' } });
        store.writeSnapshot(workflowId, {
          status: 'running',
          runId,
          coordinatorTerminal: 'term_prev',
          steps: {
            edit: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'retained', reason: null },
          },
        });
        settled = false;
        runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
        runPromise.finally(() => { settled = true; });
        await waitForCondition(() => store.readSnapshot(workflowId)?.coordinatorTerminal === `term_coord_refuse_${mode}`, `${mode} resumed`);
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'unknown', mode);
        assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0, mode);
        continue;
      }
      settled = false;
      runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
      runPromise.finally(() => { settled = true; });
      await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.edit?.status === 'running', `${mode} running`);
      if (mode === 'user_keep_store') {
        store.keepWindowOpen(workflowId, 'term_1');
      }
      await submitControl({ store, workflowId, action: 'stop' });
      const out = await runPromise;
      assert.equal(out.status, 'unknown', mode);
      assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0, mode);
    } finally {
      if (!settled && runPromise) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('stop and active-step skip close owned auto-kept gated AGY write step via worker-release when worker-stop returns alreadySettled', async () => {
  for (const mode of ['stop_during_gate', 'skip_after_gate_deferred', 'stop_active_settled', 'skip_active_settled', 'stop_already_released']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const writeLocks = createWriteLockManager(temp.home);
    const runId = `run_already_settled_${mode}`;
    const gateMarker = path.join(workspace, `gate-${mode}.started`);
    const isGateStop = mode === 'stop_during_gate';
    const isDeferredSkip = mode === 'skip_after_gate_deferred';
    const gateCmd = isGateStop
      ? nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(gateMarker)}, '1'); setTimeout(() => process.exit(0), 10000);`)
      : isDeferredSkip
        ? nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(gateMarker)}, '1'); process.exit(2);`)
        : nodeCommand('process.exit(0)');
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Gated AGY write step.',
        access: 'write',
        paths: ['src/edit.js'],
        accept: 'report',
        gate: { command: gateCmd },
      },
    ]);
    const showResult = realSettledLiveRetainedShow({ dispatchId: 'ctx_1', taskId: 'task_1', runId, terminal: 'term_1' });
    const done = doneMessage({ id: `m_${mode}`, dispatchId: 'ctx_1', taskId: 'task_1' });
    const baseRules = [
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      workerStartKeptOpenRule(runId, 'ctx_1', 'task_1', 'term_1'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1', '--full'], stdout: { ok: true, result: showResult }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'succeeded', alreadySettled: true, processAction: 'none' } }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], matchContains: ['ctx_1'], stdout: { ok: true, result: mode === 'stop_already_released'
        ? { dispatchId: 'ctx_1', state: 'already_released', processAction: 'none', archive: 'none' }
        : { dispatchId: 'ctx_1', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
    ];
    const checkRule = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
    const fake = makeFakeOrca([
      ...baseRules,
      isGateStop
        ? { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [done] } }, exitCode: 0 }
        : checkRule([]),
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_${mode}` } });
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
    let settled = false;
    runPromise.finally(() => { settled = true; });
    try {
      const runningSnap = await waitForCondition(() => {
        const snap = store.readSnapshot(workflowId);
        return snap?.steps?.edit?.status === 'running' ? snap : null;
      }, `${mode} running`);
      assert.equal(runningSnap.steps.edit.window, 'retained', mode);
      assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1, mode);

      if (isGateStop) {
        await waitForCondition(() => fs.existsSync(gateMarker), `${mode} gate started`);
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'cancelled', mode);
        assert.equal(out.result.steps.edit.status, 'cancelled', mode);
        assert.equal(out.result.steps.edit.window, 'released', mode);
        assert.deepEqual(out.result.pendingCleanup, [], mode);
      } else if (isDeferredSkip) {
        await submitControl({ store, workflowId, action: 'pause' });
        await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), `${mode} paused`);
        writeScenario(fake.scenarioPath, [
          ...baseRules,
          { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [done] } }, exitCode: 0 },
          checkRule([]),
        ]);
        await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'gate_failed'), `${mode} gate failed`);
        await submitControl({ store, workflowId, action: 'skip', stepId: 'edit', expectedAttempt: runningSnap.steps.edit.attempt });
        const out = await runPromise;
        assert.equal(out.status, 'failed', mode);
        assert.equal(out.result.steps.edit.status, 'skipped', mode);
        assert.equal(out.result.steps.edit.window, 'released', mode);
      } else if (mode === 'skip_active_settled') {
        await submitControl({ store, workflowId, action: 'skip', stepId: 'edit', expectedAttempt: runningSnap.steps.edit.attempt });
        const out = await runPromise;
        assert.equal(out.status, 'failed', mode);
        assert.equal(out.result.steps.edit.status, 'skipped', mode);
        assert.equal(out.result.steps.edit.window, 'released', mode);
      } else {
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'cancelled', mode);
        assert.equal(out.result.steps.edit.status, 'cancelled', mode);
        assert.equal(out.result.steps.edit.window, 'released', mode);
        assert.deepEqual(out.result.pendingCleanup, [], mode);
      }

      assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0, mode);
      const calls = fake.readCalls();
      assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 1, mode);
      assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length, 1, mode);
      assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released' && e.dispatchId === 'ctx_1').length, 1, mode);
    } finally {
      if (!settled) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('stop and active-step skip keep write lock when alreadySettled worker-release is refused or failed', async () => {
  const cases = [
    { name: 'release_retained', action: 'stop', release: { ok: true, result: { dispatchId: 'ctx_1', state: 'retained', reason: 'ownership_transferred', processAction: 'none', archive: 'none' } }, exitCode: 0 },
    { name: 'release_error', action: 'stop', release: { ok: false, error: { code: 'busy', message: 'refused' } }, exitCode: 1 },
    { name: 'release_wrong_dispatch', action: 'stop', release: { ok: true, result: { dispatchId: 'ctx_other', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
    { name: 'skip_release_retained', action: 'skip', release: { ok: true, result: { dispatchId: 'ctx_1', state: 'retained', reason: 'ownership_transferred', processAction: 'none', archive: 'none' } }, exitCode: 0 },
  ];
  for (const tc of cases) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const writeLocks = createWriteLockManager(temp.home);
    const runId = `run_rel_fail_${tc.name}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Gated AGY write step.',
        access: 'write',
        paths: ['src/edit.js'],
        accept: 'report',
        gate: { command: nodeCommand('process.exit(0)') },
      },
    ]);
    const showResult = realSettledLiveRetainedShow({ dispatchId: 'ctx_1', taskId: 'task_1', runId, terminal: 'term_1' });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      workerStartKeptOpenRule(runId, 'ctx_1', 'task_1', 'term_1'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1', '--full'], stdout: { ok: true, result: showResult }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'succeeded', alreadySettled: true, processAction: 'none' } }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], matchContains: ['ctx_1'], stdout: tc.release, exitCode: tc.exitCode },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_${tc.name}` } });
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
    let settled = false;
    runPromise.finally(() => { settled = true; });
    try {
      const runningSnap = await waitForCondition(() => {
        const snap = store.readSnapshot(workflowId);
        return snap?.steps?.edit?.status === 'running' ? snap : null;
      }, `${tc.name} running`);
      if (tc.action === 'skip') {
        const { requestId: reqId } = await submitControl({ store, workflowId, action: 'skip', stepId: 'edit', expectedAttempt: runningSnap.steps.edit.attempt });
        await waitForCondition(() => store.readControlReceipts(workflowId).receipts.some((r) => r.requestId === reqId), `${tc.name} skip receipt`);
        const receipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === reqId);
        assert.equal(receipt.outcome, 'rejected', tc.name);
        assert.equal(receipt.reason, 'stop not proven', tc.name);
        assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1, tc.name);
        assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').length, 0, tc.name);
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'unknown', tc.name);
        assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1, tc.name);
      } else {
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'unknown', tc.name);
        assert.equal(out.result.steps.edit.status, 'running', tc.name);
        assert.ok(out.result.steps.edit.reasons.includes('stop not proven'), tc.name);
        assert.ok(out.result.reasons.includes('stop not proven'), tc.name);
        assert.deepEqual(out.result.pendingCleanup.map((e) => e.dispatchId), ['ctx_1'], tc.name);
        assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1, tc.name);
        assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released').length, 0, tc.name);
      }
      assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length >= 1, true, tc.name);
    } finally {
      if (!settled) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('stop never releases user-kept, borrowed, unowned, or inexact auto-kept write step and keeps write lock', async () => {
  for (const mode of ['user_keep_store', 'user_keep_event', 'borrowed', 'unowned', 'inexact']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const writeLocks = createWriteLockManager(temp.home);
    const runId = `run_protect_write_${mode}`;
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      {
        id: 'edit',
        agent: 'antigravity',
        task: 'Gated AGY write step.',
        access: 'write',
        paths: ['src/edit.js'],
        accept: 'report',
        gate: { command: nodeCommand('process.exit(0)') },
      },
    ]);
    const showResult = realSettledLiveRetainedShow({ dispatchId: 'ctx_1', taskId: 'task_1', runId, terminal: 'term_1' });
    if (mode === 'borrowed') {
      showResult.borrowed = true;
    } else if (mode === 'unowned') {
      showResult.terminalResource.ownershipState = 'borrowed';
    } else if (mode === 'inexact') {
      showResult.observation.exactWorker = false;
    }
    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      workerStartKeptOpenRule(runId, 'ctx_1', 'task_1', 'term_1'),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1', '--full'], stdout: { ok: true, result: showResult }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'succeeded', alreadySettled: true, processAction: 'none' } }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], matchContains: ['ctx_1'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_pw_${mode}` } });
    let runPromise = null;
    let settled = true;
    try {
      if (mode === 'user_keep_event') {
        writeLocks.acquire({
          workflowId, stepId: 'edit', attempt: 1, dispatchId: 'ctx_1',
          workspaceRoot: workspace, paths: ['src/edit.js'], owner: 'prev-coordinator',
        });
        store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_prev' } });
        store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 'edit', attempt: 1, agent: 'antigravity', payload: { specFile: 'spec.md' } });
        store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', agent: 'antigravity', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', workspace: 'ws::current', agent: 'antigravity', keptOpen: true } });
        store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { window: 'retained' } });
        store.writeSnapshot(workflowId, {
          status: 'running',
          runId,
          coordinatorTerminal: 'term_prev',
          steps: {
            edit: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'retained', lockHeld: true, reason: null },
          },
        });
        settled = false;
        runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
        runPromise.finally(() => { settled = true; });
        await waitForCondition(() => store.readSnapshot(workflowId)?.coordinatorTerminal === `term_coord_pw_${mode}`, `${mode} resumed`);
      } else {
        settled = false;
        runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
        runPromise.finally(() => { settled = true; });
        await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.edit?.status === 'running', `${mode} running`);
        if (mode === 'user_keep_store') {
          store.keepWindowOpen(workflowId, 'term_1');
        }
      }
      await submitControl({ store, workflowId, action: 'stop' });
      const out = await runPromise;
      assert.equal(out.status, 'unknown', mode);
      assert.equal(out.result.steps.edit.status, 'running', mode);
      assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1, mode);
      assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-stop').length, 0, mode);
      assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release').length, 0, mode);
    } finally {
      if (!settled && runPromise) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('stop releases retained accepted gated AGY step on cancelled settle and merges pendingCleanup without duplicates', async () => {
  for (const mode of ['cancelled_release', 'unknown_merge', 'no_active_report_failure']) {
    const temp = makeTempHome();
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = `run_stop_cleanup_${mode}`;
    const steps = [
      { id: 'a', agent: 'antigravity', task: 'Gated A.', access: 'read', accept: 'report', gate: { command: nodeCommand('process.exit(0)') } },
      { id: 'b', agent: 'antigravity', task: 'Run B.', access: 'read', accept: 'report', dependsOn: ['a'] },
    ];
    const { store, workflowId } = initWorkflow(temp.home, workspace, steps);
    const aDone = doneMessage({ id: 'msg_a', dispatchId: 'ctx_a', taskId: 'task_a' });
    const aShow = {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_a', '--full'],
      stdout: mode === 'no_active_report_failure'
        ? { ok: false, error: { code: 'show_failed', message: 'show boom' } }
        : {
            ok: true,
            result: {
              runId, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_a',
              state: 'succeeded', workspace: 'ws::current', liveness: 'exited',
              terminalState: 'retained', keptOpen: true, observation: { exactWorker: true },
            },
          },
      exitCode: mode === 'no_active_report_failure' ? 1 : 0,
    };
    const bShow = {
      match: ['orchestration', 'worker-show'],
      matchContains: ['ctx_b', '--full'],
      stdout: {
        ok: true,
        result: {
          runId, dispatchId: 'ctx_b', taskId: 'task_b', terminal: 'term_b',
          state: 'running', workspace: 'ws::current', liveness: 'alive', terminalState: 'active',
          observation: { exactWorker: mode !== 'unknown_merge' },
        },
      },
    };
    const aRelease = {
      match: ['orchestration', 'worker-release'],
      matchContains: ['ctx_a'],
      stdout: mode === 'unknown_merge'
        ? { ok: false, error: { code: 'release_failed', message: 'release boom' } }
        : { ok: true, result: { dispatchId: 'ctx_a', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } },
      exitCode: mode === 'unknown_merge' ? 1 : 0,
    };
    const baseRules = [
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      {
        match: ['orchestration', 'worker-start'],
        once: true,
        stdout: { ok: true, result: { dispatchId: 'ctx_a', taskId: 'task_a', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_a', workspace: 'ws::current', keptOpen: true } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        once: true,
        stdout: { ok: true, result: { dispatchId: 'ctx_b', taskId: 'task_b', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_b', workspace: 'ws::current' } },
        exitCode: 0,
      },
      aShow,
      bShow,
      aRelease,
      { match: ['orchestration', 'worker-stop'], matchContains: ['ctx_b'], stdout: { ok: true, result: { dispatchId: 'ctx_b', state: 'stopped', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
    ];
    const checkRule = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
    const fake = makeFakeOrca([...baseRules, checkRule(mode === 'no_active_report_failure' ? [] : [aDone])], {
      env: { ...temp.env, ORCA_TERMINAL_HANDLE: `term_coord_sc_${mode}` },
    });
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
    let settled = false;
    runPromise.finally(() => { settled = true; });
    try {
      if (mode === 'no_active_report_failure') {
        await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.a?.status === 'running', `${mode} a running`);
        await submitControl({ store, workflowId, action: 'pause' });
        await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), `${mode} paused`);
        writeScenario(fake.scenarioPath, [...baseRules, checkRule([aDone])]);
        await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.a?.status === 'accepted', `${mode} a accepted`);
        assert.equal(store.readSnapshot(workflowId).steps.b.status, 'pending', mode);
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        assert.equal(out.status, 'cancelled', mode);
        assert.deepEqual(out.result.pendingCleanup.map((e) => e.dispatchId), ['ctx_a'], mode);
      } else {
        await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.a?.status === 'accepted' && store.readSnapshot(workflowId)?.steps?.b?.status === 'running', `${mode} a accepted b running`);
        writeScenario(fake.scenarioPath, [...baseRules, checkRule([])]);
        await submitControl({ store, workflowId, action: 'stop' });
        const out = await runPromise;
        if (mode === 'cancelled_release') {
          assert.equal(out.status, 'cancelled', mode);
          assert.equal(out.result.steps.a.window, 'released', mode);
          assert.deepEqual(out.result.pendingCleanup, [], mode);
          assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release' && c.argv.includes('ctx_a')).length, 1, mode);
        } else {
          assert.equal(out.status, 'unknown', mode);
          assert.deepEqual(out.result.pendingCleanup.map((e) => e.dispatchId), ['ctx_b', 'ctx_a'], mode);
        }
      }
    } finally {
      if (!settled) {
        await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
        await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
      }
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('accepted gated AGY worker is released when activity becomes done after short retry delays', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit.',
    access: 'write',
    paths: ['src/late-done.js'],
    accept: 'report',
    gate: { command: nodeCommand('process.exit(0)') },
  }]);
  const runId = 'run_late_done';
  const dispatchId = 'ctx_late_done';
  const taskId = 'task_late_done';
  const terminal = 'term_late_done';
  const working = realSettledLiveRetainedShow({ dispatchId, taskId, runId, terminal });
  working.projection.stage.activity = 'working';
  const done = realSettledLiveRetainedShow({ dispatchId, taskId, runId, terminal });
  const workingRules = Array.from({ length: 4 }, () => ({
    match: ['orchestration', 'worker-show'],
    matchContains: [dispatchId, '--full'],
    once: true,
    stdout: { ok: true, result: working },
    exitCode: 0,
  }));
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    workerStartKeptOpenRule(runId, dispatchId, taskId, terminal),
    { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_late', dispatchId, taskId })] } }, exitCode: 0 },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    ...workingRules,
    { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: done }, exitCode: 0 },
    { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_late_done' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(out.result.pendingCleanup, []);
    assert.equal(out.result.steps.edit.window, 'released');
    const releasedEvents = store.readEvents(workflowId).events.filter((e) => e.type === 'worker_released');
    assert.deepEqual(releasedEvents.map((e) => e.dispatchId), [dispatchId]);
    const releaseCalls = fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-release');
    assert.equal(releaseCalls.length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('waitForRetainedWorkerProof enforces a shared 60s limit across two workers that never finish', async () => {
  let now = 1000;
  const deadline = now + 60000;
  const w1Delays = [];
  const w2Delays = [];
  const waiting = {
    ended: false,
    authorizedToStop: false,
    releasableRetained: false,
    waitingForTurnEnd: true,
    window: 'retained',
    liveness: 'live',
  };

  const p1 = await waitForRetainedWorkerProof({
    initialProof: waiting,
    recheck: async () => waiting,
    allowAcceptedSettledRetained: true,
    turnWaitDeadline: deadline,
    sleepFn: async (ms) => {
      w1Delays.push(ms);
      now += ms;
    },
    nowFn: () => now,
  });
  const p2 = await waitForRetainedWorkerProof({
    initialProof: waiting,
    recheck: async () => waiting,
    allowAcceptedSettledRetained: true,
    turnWaitDeadline: deadline,
    sleepFn: async (ms) => {
      w2Delays.push(ms);
      now += ms;
    },
    nowFn: () => now,
  });

  assert.equal(p1.releasableRetained, false);
  assert.equal(p2.releasableRetained, false);
  assert.equal(w1Delays.reduce((sum, ms) => sum + ms, 0), 60000);
  assert.deepEqual(w2Delays, []);
  assert.equal(now, deadline);
});

test('waitForRetainedWorkerProof keeps short delays for non-turn blockers and stops when a blocker appears', async () => {
  const blocked = {
    ended: false,
    authorizedToStop: false,
    releasableRetained: false,
    window: 'retained',
    liveness: 'live',
  };
  const waiting = { ...blocked, waitingForTurnEnd: true };
  const ready = { ...blocked, releasableRetained: true };

  const blockedDelays = [];
  let blockedNow = 0;
  await waitForRetainedWorkerProof({
    initialProof: blocked,
    recheck: async () => blocked,
    allowAcceptedSettledRetained: true,
    turnWaitDeadline: 60000,
    sleepFn: async (ms) => {
      blockedDelays.push(ms);
      blockedNow += ms;
    },
    nowFn: () => blockedNow,
  });
  assert.deepEqual(blockedDelays, [500, 1500, 3000]);

  const shiftDelays = [];
  let shiftNow = 0;
  let shiftCalls = 0;
  await waitForRetainedWorkerProof({
    initialProof: waiting,
    recheck: async () => {
      shiftCalls += 1;
      return shiftCalls >= 5 ? blocked : waiting;
    },
    allowAcceptedSettledRetained: true,
    turnWaitDeadline: 60000,
    sleepFn: async (ms) => {
      shiftDelays.push(ms);
      shiftNow += ms;
    },
    nowFn: () => shiftNow,
  });
  assert.deepEqual(shiftDelays, [500, 1500, 3000, 2000, 2000]);

  const lateDoneDelays = [];
  let lateDoneNow = 0;
  const lateDoneProof = await waitForRetainedWorkerProof({
    initialProof: waiting,
    recheck: async () => (lateDoneNow >= 23000 ? ready : waiting),
    allowAcceptedSettledRetained: true,
    turnWaitDeadline: 60000,
    sleepFn: async (ms) => {
      lateDoneDelays.push(ms);
      lateDoneNow += ms;
    },
    nowFn: () => lateDoneNow,
  });
  assert.equal(lateDoneProof.releasableRetained, true);
  assert.equal(lateDoneNow, 23000);
});

test('proveWorkerEnded sets waitingForTurnEnd only when unfinished activity is the sole gap', async () => {
  const baseProof = (overrides = {}) => ({
    observationStatus: 'live',
    exactWorker: true,
    agentWait: null,
    dispatchStatus: 'completed',
    completedAt: '2026-12-21T12:42:30.000Z',
    capabilityRevokedAt: '2026-12-21T12:42:30.100Z',
    workerState: 'succeeded',
    workerStage: 'settled',
    projectionStage: { worker: 'succeeded', dispatch: 'completed', detail: 'settled', activity: 'working' },
    outcome: 'succeeded',
    nextActionKind: 'none',
    requiresAction: false,
    ownershipState: 'owned',
    ownerDispatchId: 'ctx_2',
    releaseState: 'retained',
    retainedReason: 'user_requested',
    ...overrides,
  });
  const baseShow = (overrides = {}, proofOverrides = {}) => ({
    dispatchId: 'ctx_2',
    taskId: 'task_2',
    runId: 'run_2',
    terminal: 'term_2',
    state: 'succeeded',
    liveness: 'live',
    terminalState: 'retained',
    observation: { exactWorker: true },
    pendingTurnSettledRetained: baseProof(proofOverrides),
    ...overrides,
  });
  const step = { dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_2' };
  const makeOrca = (show) => ({ workerShow: async () => show });

  const waiting = await proveWorkerEnded(makeOrca(baseShow()), step, 'run_2', {
    allowReleaseRetained: true,
    allowAcceptedSettledRetained: true,
  });
  assert.equal(waiting.releasableRetained, false);
  assert.equal(waiting.waitingForTurnEnd, true);

  const followUpMismatch = await proveWorkerEnded(
    makeOrca(baseShow({}, {
      followUpOf: 'ctx_other',
      originDispatchId: 'ctx_other',
      priorOwnerDispatchIds: ['ctx_other'],
      handedOnTo: null,
    })),
    step,
    'run_2',
    {
      allowReleaseRetained: true,
      allowAcceptedSettledRetained: true,
      expectedFollowUpChain: {
        followUpOf: 'ctx_1',
        originDispatchId: 'ctx_1',
        priorOwnerDispatchIds: ['ctx_1'],
        terminal: 'term_2',
      },
    },
  );
  assert.equal(followUpMismatch.waitingForTurnEnd, undefined);

  const cases = [
    ['requiresAction true', baseShow({}, { requiresAction: true }), { allowAcceptedSettledRetained: true }],
    ['agentWait non-null', baseShow({}, { agentWait: { kind: 'approval' } }), { allowAcceptedSettledRetained: true }],
    ['borrowed worker', baseShow({ borrowed: true }), { allowAcceptedSettledRetained: true }],
    ['unowned worker', baseShow({ owned: false }), { allowAcceptedSettledRetained: true }],
    ['wrong identity', baseShow({ dispatchId: 'ctx_other' }), { allowAcceptedSettledRetained: true }],
    ['forStop true', baseShow(), { forStop: true, allowAcceptedSettledRetained: true }],
    ['flag disabled', baseShow(), { allowAcceptedSettledRetained: false }],
  ];
  for (const [label, show, options] of cases) {
    const result = await proveWorkerEnded(makeOrca(show), step, 'run_2', options);
    assert.equal(result.waitingForTurnEnd, undefined, label);
    assert.equal(result.releasableRetained, false, label);
  }
});

test('gate-fix new dispatch passes step title and renames terminal after gate_fix_dispatched even when rename fails', async () => {
  const temp = makeTempHome();
  const workspace = makeWorkspace();
  const { store, workflowId } = initGatedWorkflow(temp.home, workspace);
  const eventsPath = path.join(temp.home, 'workflows', workflowId, 'events.jsonl');
  const observedPath = path.join(temp.home, 'rename-observed.jsonl');
  const logPath = path.join(temp.home, 'calls.jsonl');
  const countPath = path.join(temp.home, 'count.json');
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_worker_1', taskId: 'task_worker_1' });
  const fixed = doneMessage({ id: 'msg_fixed', dispatchId: 'ctx_fix_2', taskId: 'task_fix_2' });
  const script = `
const fs = require('node:fs');
const args = process.argv.slice(1);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n', 'utf8');
const key = args.slice(0, 2).join(' ');
const bumpCount = (name) => {
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(${JSON.stringify(countPath)}, 'utf8')); } catch {}
  obj[name] = (obj[name] ?? 0) + 1;
  fs.writeFileSync(${JSON.stringify(countPath)}, JSON.stringify(obj), 'utf8');
  return obj[name];
};
if (key === 'orchestration run-create' || key === 'orchestration run-current') {
  process.stdout.write(JSON.stringify({ ok: true, result: { runId: 'run_gate_rename' } }));
} else if (key === 'orchestration worker-start') {
  const n = bumpCount('start');
  const dispatchId = n === 1 ? 'ctx_worker_1' : 'ctx_fix_2';
  const taskId = n === 1 ? 'task_worker_1' : 'task_fix_2';
  const terminal = n === 1 ? 'term_worker_1' : 'term_worker_2';
  process.stdout.write(JSON.stringify({ ok: true, result: { dispatchId, taskId, runId: 'run_gate_rename', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal, workspace: 'ws::current', keptOpen: true } }));
} else if (key === 'orchestration check') {
  const n = bumpCount('check');
  const msg = n === 1 ? ${JSON.stringify(initial)} : ${JSON.stringify(fixed)};
  process.stdout.write(JSON.stringify({ ok: true, result: { messages: [msg] } }));
} else if (key === 'terminal send') {
  process.stdout.write(JSON.stringify({ ok: true, result: { accepted: true } }));
} else if (key === 'orchestration send') {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_gone', message: 'Dispatch gone.' } }));
  process.exit(1);
} else if (key === 'terminal rename') {
  const eventTypes = fs.readFileSync(${JSON.stringify(eventsPath)}, 'utf8').trim().split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line).type);
  const term = args[args.indexOf('--terminal') + 1];
  const title = args[args.indexOf('--title') + 1];
  fs.appendFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ term, title, eventTypes }) + '\\n', 'utf8');
  process.stderr.write('rename unavailable');
  process.exit(1);
} else {
  process.exit(64);
}
`;
  const env = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_coord_gate_rename',
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, '-e', script]),
  };

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env });
    assert.equal(out.status, 'succeeded');
    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.steps.scan.status, 'accepted');
    assert.equal(snap.steps.scan.gateFixes, 1);

    const calls = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const startTitles = calls
      .filter((argv) => argv[0] === 'orchestration' && argv[1] === 'worker-start')
      .map((argv) => argv[argv.indexOf('--task-title') + 1]);
    assert.deepEqual(startTitles, ['Run gated task', 'Run gated task']);

    const observed = fs.readFileSync(observedPath, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(observed.length, 2);
    assert.equal(observed[0].term, 'term_worker_1');
    assert.equal(observed[0].title, 'Run gated task');
    assert.equal(observed[0].eventTypes.includes('dispatched'), true);
    assert.equal(observed[1].term, 'term_worker_2');
    assert.equal(observed[1].title, 'Run gated task');
    assert.equal(observed[1].eventTypes.includes('gate_fix_dispatched'), true);
  } finally {
    cleanupWorkspace(workspace);
    temp.cleanup();
  }
});

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(filePath), true, `expected ${filePath} to exist`);
}

async function safeFakeCleanup(fake) {
  for (let i = 0; i < 10; i += 1) {
    try {
      fake.cleanup();
      return;
    } catch (error) {
      if (i === 9 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error?.code)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

let customGateCoordinatorSeq = 0;

function coordinatorWithCustomGateRunner(runnerSource) {
  customGateCoordinatorSeq += 1;
  const suffix = `?custom-gate-${customGateCoordinatorSeq}`;
  const runner = `data:text/javascript,${encodeURIComponent(runnerSource)}`;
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
  return import(`../src/coordinator/index.js${suffix}`).then((module) => module.runCoordinator);
}

test('stop during a long gate settles cancelled within seconds without gate_failed or gate_passed and applies receipt', async () => {
  const temp = makeTempHome();
  const workspace = makeWorkspace();
  const startedFile = path.join(workspace, 'gate-started.marker');
  const childPidFile = path.join(workspace, 'gate-child.pid');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit file with long gate.',
    access: 'write',
    paths: ['src/app.js'],
    accept: 'report',
    gate: {
      command: nodeCommand(
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); fs.writeFileSync(${JSON.stringify(startedFile)}, 'started'); setTimeout(() => {}, 30000);`,
      ),
    },
  }]);
  const writeLocks = createWriteLockManager(temp.home);
  const done = doneMessage({ id: 'msg_long_gate', dispatchId: 'ctx_long_1', taskId: 'task_long_1' });
  const endedShow = realWorkerShow({ dispatchId: 'ctx_long_1', runId: 'run_long_gate', taskId: 'task_long_1', terminal: 'term_long_1', ended: true });
  endedShow.owned = true;
  endedShow.liveness = 'exited';
  endedShow.projection.liveness.verdict = 'exited';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_long_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_long_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_long_1', taskId: 'task_long_1', runId: 'run_long_gate', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_long_1', workspace: 'ws::current', keptOpen: true } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShow }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_long_gate' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForFile(startedFile);
    const gatePid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    const stopScope = computeStopScope(store.readSnapshot(workflowId));
    const stopStartedAt = Date.now();
    const stopReq = await submitControl({ store, workflowId, action: 'stop', params: { stopScope } });

    const out = await runPromise;
    const elapsedMs = Date.now() - stopStartedAt;
    assert.ok(elapsedMs < 5000, `expected stop to settle within 5s, took ${elapsedMs}ms`);
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.edit.status, 'cancelled');
    assert.equal(out.result.steps.edit.gateFixes, 0);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 0);
    assert.throws(() => process.kill(gatePid, 0));

    const stopReceipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === stopReq.requestId);
    assert.equal(stopReceipt?.outcome, 'applied');

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0);
    assert.equal(events.filter((e) => e.type === 'step_accepted').length, 0);
    assert.ok(fake.readCalls().some((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-show'));
  } finally {
    fake.cleanup();
    cleanupWorkspace(workspace);
    temp.cleanup();
  }
});

test('pause during a long gate does not abort the gate', async () => {
  const temp = makeTempHome();
  const workspace = makeWorkspace();
  const startedFile = path.join(workspace, 'gate-started.marker');
  const finishedFile = path.join(workspace, 'gate-finished.marker');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    {
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file before pause.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(
          `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(startedFile)}, 'started'); setTimeout(() => { fs.writeFileSync(${JSON.stringify(finishedFile)}, 'finished'); process.exit(0); }, 1500);`,
        ),
      },
    },
    {
      id: 'next',
      agent: 'antigravity',
      task: 'Should wait while paused.',
      access: 'read',
      accept: 'report',
      dependsOn: ['edit'],
    },
  ]);
  const done = doneMessage({ id: 'msg_pause_gate', dispatchId: 'ctx_pause_1', taskId: 'task_pause_1' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_pause_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_pause_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_pause_1', taskId: 'task_pause_1', runId: 'run_pause_gate', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_pause_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_pause_gate' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForFile(startedFile);
    const pauseReq = await submitControl({ store, workflowId, action: 'pause' });

    const deadline = Date.now() + 8000;
    while (store.readSnapshot(workflowId)?.status !== 'paused' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(store.readSnapshot(workflowId)?.status, 'paused');
    assert.equal(fs.existsSync(finishedFile), true);

    await submitControl({ store, workflowId, action: 'stop' });
    const out = await runPromise;
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.edit.status, 'accepted');
    assert.equal(out.result.steps.next.status, 'cancelled');
    assert.equal(store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === pauseReq.requestId)?.outcome, 'applied');
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 1);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length, 1);
  } finally {
    fake.cleanup();
    cleanupWorkspace(workspace);
    temp.cleanup();
  }
});

test('stop with stale stopScope during a gate does not abort or lose the step', async () => {
  const temp = makeTempHome();
  const workspace = makeWorkspace();
  const startedFile = path.join(workspace, 'gate-started.marker');
  const finishedFile = path.join(workspace, 'gate-finished.marker');
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit file with stale stop during gate.',
    access: 'write',
    paths: ['src/app.js'],
    accept: 'report',
    gate: {
      command: nodeCommand(
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(startedFile)}, 'started'); setTimeout(() => { fs.writeFileSync(${JSON.stringify(finishedFile)}, 'finished'); process.exit(0); }, 1400);`,
      ),
    },
  }]);
  const done = doneMessage({ id: 'msg_stale_gate', dispatchId: 'ctx_stale_1', taskId: 'task_stale_1' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_stale_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_stale_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_stale_1', taskId: 'task_stale_1', runId: 'run_stale_gate', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_stale_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_stale_gate' } });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    await waitForFile(startedFile);
    store.appendControlRequest(workflowId, {
      requestId: 'req_stale_stop',
      action: 'stop',
      stepId: null,
      params: {
        stopScope: {
          lastSeq: 1,
          active: [{ stepId: 'edit', attempt: 1, dispatchId: 'ctx_other' }],
        },
      },
      submittedAt: new Date().toISOString(),
    });

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
    assert.equal(out.result.steps.edit.status, 'accepted');
    assert.equal(fs.existsSync(finishedFile), true);
    const stopReceipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === 'req_stale_stop');
    assert.equal(stopReceipt?.outcome, 'rejected');
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 1);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0);
  } finally {
    fake.cleanup();
    cleanupWorkspace(workspace);
    temp.cleanup();
  }
});

test('stop requested just before a fast gate finishes wins over settling as succeeded', async () => {
  const temp = makeTempHome();
  const workspace = makeWorkspace();
  const { store, workflowId } = initWorkflow(temp.home, workspace, [{
    id: 'edit',
    agent: 'antigravity',
    task: 'Edit file with fast gate.',
    access: 'write',
    paths: ['src/app.js'],
    accept: 'report',
    gate: { command: 'placeholder' },
  }]);
  const requestsFile = path.join(temp.home, 'workflows', workflowId, 'control-requests.jsonl');
  const gateFile = path.join(workspace, 'fast-gate.mjs');
  fs.writeFileSync(
    gateFile,
    [
      "import fs from 'node:fs';",
      `fs.appendFileSync(${JSON.stringify(requestsFile)}, JSON.stringify({ requestId: 'req_late_stop', action: 'stop', stepId: null, params: {}, submittedAt: new Date().toISOString() }) + '\\n');`,
      'process.exit(0);',
    ].join('\n'),
  );
  const plan = store.readPlan(workflowId);
  plan.steps[0].gate.command = `"${process.execPath}" "${gateFile}"`;
  fs.writeFileSync(path.join(temp.home, 'workflows', workflowId, 'plan.json'), JSON.stringify(plan, null, 2));

  const done = doneMessage({ id: 'msg_fast_gate', dispatchId: 'ctx_fast_1', taskId: 'task_fast_1' });
  const endedShow = realWorkerShow({ dispatchId: 'ctx_fast_1', runId: 'run_fast_gate', taskId: 'task_fast_1', terminal: 'term_fast_1', ended: true });
  endedShow.owned = true;
  endedShow.liveness = 'exited';
  endedShow.projection.liveness.verdict = 'exited';
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_fast_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_fast_gate' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_fast_1', taskId: 'task_fast_1', runId: 'run_fast_gate', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_fast_1', workspace: 'ws::current', keptOpen: true } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [done] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: endedShow }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_fast_gate' } });

  try {
    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'cancelled');
    assert.equal(out.result.steps.edit.status, 'cancelled');
    assert.equal(store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === 'req_late_stop')?.outcome, 'applied');
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'gate_passed').length, 0);
    assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0);
    assert.equal(events.filter((e) => e.type === 'step_accepted').length, 0);
  } finally {
    fake.cleanup();
    cleanupWorkspace(workspace);
    temp.cleanup();
  }
});

test('stop turning stale after gate abort does not lose the step and reruns the gate', async () => {
  const runWithAbortOnce = await coordinatorWithCustomGateRunner(`
    import fs from 'node:fs';
    export const resolveGateCommand = (command) => command;
    export const runGate = async (gate, ws) => {
      const countFile = ws + '/gate-calls.txt';
      const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
      fs.writeFileSync(countFile, String(n));
      if (n === 1) {
        fs.appendFileSync(gate.command, JSON.stringify({
          requestId: 'req_stale_after_abort',
          action: 'stop',
          stepId: null,
          params: { stopScope: { lastSeq: 1, active: [{ stepId: 'edit', attempt: 1, dispatchId: 'ctx_stale' }] } },
          submittedAt: new Date().toISOString(),
        }) + '\\n');
        return {
          passed: false, exitCode: null, stdout: '', stderr: '', aborted: true,
          error: Object.assign(new Error('Gate command aborted.'), { name: 'AbortError', code: 'ABORT_ERR' }),
        };
      }
      return { passed: true, exitCode: 0, stdout: 'rerun-ok', stderr: '' };
    };
  `);

  for (const mode of ['report', 'review', 'manual accept']) {
    const modeTemp = makeTempHome();
    const modeWorkspace = makeWorkspace();
    const { store, workflowId } = initWorkflow(modeTemp.home, modeWorkspace, [{
      id: 'edit',
      agent: mode === 'report' ? 'antigravity' : 'copilot',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: mode === 'report' ? 'report' : 'review',
      gate: { command: 'placeholder' },
    }]);
    const actualReqFile = path.join(modeTemp.home, 'workflows', workflowId, 'control-requests.jsonl');
    const plan = store.readPlan(workflowId);
    plan.steps[0].gate.command = actualReqFile;
    fs.writeFileSync(path.join(modeTemp.home, 'workflows', workflowId, 'plan.json'), JSON.stringify(plan, null, 2));

    const runId = `run_stale_abort_${mode.replace(/\s+/g, '_')}`;
    const dispatchId = 'ctx_sa_1';
    const taskId = 'task_sa_1';
    const terminal = 'term_sa_1';
    const locks = createWriteLockManager(modeTemp.home);
    let acceptReq;
    if (mode === 'manual accept') {
      locks.acquire({ workflowId, stepId: 'edit', attempt: 1, workspaceRoot: modeWorkspace, paths: ['src/app.js'], owner: 'old-coordinator' });
      locks.updateDispatch({ workflowId, stepId: 'edit', attempt: 1, workspaceRoot: modeWorkspace, dispatchId });
      const current = { runId, stepId: 'edit', attempt: 1, dispatchId, taskId };
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { terminal } });
      store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', ...current, payload: { verdict: 'needs_review' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting', runId, coordinatorTerminal: 'term_old',
        steps: { edit: { status: 'awaiting_acceptance', ...current, terminal, window: 'open', verdict: 'needs_review' } },
      });
      acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'edit' });
    }
    const fake = makeFakeOrca([
      ...(mode === 'manual accept' ? [
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      ] : [
        { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId, taskId, runId, state: 'ready', agent: mode === 'report' ? 'antigravity' : 'copilot', mode: 'terminal', terminal, workspace: 'ws::current' } }, exitCode: 0 },
        { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_sa_1', dispatchId, taskId })] } }, exitCode: 0, once: true },
      ]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    ], { env: { ...modeTemp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

    try {
      const runPromise = runWithAbortOnce({ workflowId, home: modeTemp.home, env: fake.env, takeover: mode === 'manual accept' });
      if (mode === 'review') {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const snap = store.readSnapshot(workflowId);
          if (snap?.steps?.edit?.status === 'awaiting_acceptance' || ['succeeded', 'failed', 'cancelled', 'unknown'].includes(snap?.status)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (store.readSnapshot(workflowId)?.steps?.edit?.status === 'awaiting_acceptance') {
          await submitControl({ store, workflowId, action: 'accept', stepId: 'edit' });
        }
      }
      const out = await runPromise;
      assert.equal(out.status, 'succeeded', mode);
      assert.equal(out.result.steps.edit.status, 'accepted', mode);
      assert.equal(fs.readFileSync(path.join(modeWorkspace, 'gate-calls.txt'), 'utf8'), '2', mode);
      const { events } = store.readEvents(workflowId);
      assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0, mode);
      assert.equal(events.filter((e) => e.type === 'gate_passed').length, 1, mode);
      assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0, mode);
      const staleReceipt = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === 'req_stale_after_abort');
      assert.equal(staleReceipt?.outcome, 'rejected', mode);
      if (acceptReq) {
        assert.equal(store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId)?.outcome, 'applied', mode);
      }
    } finally {
      await safeFakeCleanup(fake);
      cleanupWorkspace(modeWorkspace);
      modeTemp.cleanup();
    }
  }
});

test('unconfirmed termination on abort for stop settles unknown and keeps the write lock', async () => {
  const runWithUnconfirmedAbort = await coordinatorWithCustomGateRunner(`
    export const resolveGateCommand = (command) => command;
    export const runGate = async () => ({
      passed: false, exitCode: null, stdout: '', stderr: '', aborted: true,
      terminationUnconfirmed: true,
      error: Object.assign(new Error('Gate command aborted.'), { name: 'AbortError', code: 'ABORT_ERR' }),
    });
  `);

  for (const mode of ['report', 'review', 'manual accept']) {
    const temp = makeTempHome();
    const workspace = makeWorkspace();
    const runId = `run_abort_unknown_${mode.replace(/\s+/g, '_')}`;
    const dispatchId = 'ctx_au_1';
    const taskId = 'task_au_1';
    const terminal = 'term_au_1';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [{
      id: 'edit',
      agent: mode === 'report' ? 'antigravity' : 'copilot',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/app.js'],
      accept: mode === 'report' ? 'report' : 'review',
      gate: { command: 'long-gate' },
    }]);
    const locks = createWriteLockManager(temp.home);
    let acceptReq;
    if (mode === 'manual accept') {
      locks.acquire({ workflowId, stepId: 'edit', attempt: 1, workspaceRoot: workspace, paths: ['src/app.js'], owner: 'old-coordinator' });
      locks.updateDispatch({ workflowId, stepId: 'edit', attempt: 1, workspaceRoot: workspace, dispatchId });
      const current = { runId, stepId: 'edit', attempt: 1, dispatchId, taskId };
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', ...current, payload: { terminal } });
      store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', ...current, payload: { verdict: 'needs_review' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting', runId, coordinatorTerminal: 'term_old',
        steps: { edit: { status: 'awaiting_acceptance', ...current, terminal, window: 'open', verdict: 'needs_review' } },
      });
      acceptReq = await submitControl({ store, workflowId, action: 'accept', stepId: 'edit' });
    }
    const fake = makeFakeOrca([
      ...(mode === 'manual accept' ? [
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      ] : [
        { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId, taskId, runId, state: 'ready', agent: mode === 'report' ? 'antigravity' : 'copilot', mode: 'terminal', terminal, workspace: 'ws::current' } }, exitCode: 0 },
        { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [doneMessage({ id: 'msg_au_1', dispatchId, taskId })] } }, exitCode: 0, once: true },
      ]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });

    try {
      const out = await runWithUnconfirmedAbort({ workflowId, home: temp.home, env: fake.env, takeover: mode === 'manual accept' });
      assert.equal(out.status, 'unknown', mode);
      assert.equal(out.result.steps.edit.status, 'unknown', mode);
      assert.equal(out.result.steps.edit.gate.terminationUnconfirmed, true, mode);
      assert.equal(locks.list({ workspaceRoot: workspace }).length, 1, mode);
      assert.ok(out.result.pendingCleanup.some(({ hint }) => /gate process tree for long-gate/.test(hint)), mode);
      const { events } = store.readEvents(workflowId);
      assert.equal(events.filter((e) => e.type === 'gate_failed').length, 0, mode);
      assert.equal(events.filter((e) => e.type === 'gate_passed').length, 0, mode);
      assert.equal(events.filter((e) => e.type === 'gate_fix_dispatched').length, 0, mode);
      const calls = fake.readCalls().map(({ argv }) => argv.slice(0, 2).join(' '));
      assert.equal(calls.includes('orchestration send'), false, mode);
      assert.equal(calls.includes('orchestration worker-show'), false, mode);
      if (acceptReq) {
        assert.equal(store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === acceptReq.requestId)?.outcome, 'rejected', mode);
      }
    } finally {
      await safeFakeCleanup(fake);
      cleanupWorkspace(workspace);
      temp.cleanup();
    }
  }
});

test('reclaimStoppedWriter reclaims settled live retained follow-up and non-follow-up holders and dispatches waiting step', async () => {
  for (const mode of ['follow_up', 'non_follow_up']) {
    const temp = makeTempHome();
    const workspace = makeWorkspace();
    const locks = createWriteLockManager(temp.home);
    const holderRunId = `run_holder_${mode}`;
    const waiterRunId = `run_waiter_${mode}`;
    const terminal = `term_holder_${mode}`;
    const dispatchId = mode === 'follow_up' ? 'ctx_h2' : 'ctx_h1';
    const taskId = mode === 'follow_up' ? 'task_h2' : 'task_h1';
    const { store, workflowId: holderWf } = initWorkflow(temp.home, workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/shared.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);
    store.appendEvent(holderWf, { type: 'run_bound', runId: holderRunId, payload: { runId: holderRunId, coordinatorTerminal: 'term_h_coord' } });
    if (mode === 'follow_up') {
      store.appendEvent(holderWf, { type: 'dispatched', runId: holderRunId, stepId: 'edit', attempt: 1, taskId: 'task_h1', dispatchId: 'ctx_h1', agent: 'antigravity', payload: { dispatchId: 'ctx_h1', taskId: 'task_h1', terminal, keptOpen: true } });
      store.appendEvent(holderWf, { type: 'gate_fix_dispatched', runId: holderRunId, stepId: 'edit', attempt: 2, taskId, dispatchId, payload: { mode: 'follow_up', previousDispatchId: 'ctx_h1', previousTaskId: 'task_h1', terminal, keptOpen: false } });
    } else {
      store.appendEvent(holderWf, { type: 'dispatched', runId: holderRunId, stepId: 'edit', attempt: 1, taskId, dispatchId, agent: 'antigravity', payload: { dispatchId, taskId, terminal, keptOpen: true } });
    }
    store.appendEvent(holderWf, { type: 'step_failed', runId: holderRunId, stepId: 'edit', attempt: mode === 'follow_up' ? 2 : 1, taskId, dispatchId, payload: { verdict: 'failed', reasons: ['invalid repair report'] } });
    store.appendEvent(holderWf, { type: 'settled', runId: holderRunId, payload: { status: 'failed', version: 1, reasons: ['invalid repair report'], pendingCleanup: [] } });
    store.writeSnapshot(holderWf, {
      status: 'failed',
      runId: holderRunId,
      coordinatorTerminal: 'term_h_coord',
      lastSeq: store.readEvents(holderWf).events.at(-1).seq,
      steps: {
        edit: {
          status: 'failed',
          attempt: mode === 'follow_up' ? 2 : 1,
          dispatchId,
          taskId,
          terminal,
          window: 'retained',
          lockHeld: true,
          attempts: [],
        },
      },
    });
    locks.acquire({ workflowId: holderWf, stepId: 'edit', attempt: mode === 'follow_up' ? 2 : 1, dispatchId, workspaceRoot: workspace, paths: ['src/shared.js'], owner: 'holder-coord' });
    locks.updateDispatch({ workflowId: holderWf, stepId: 'edit', attempt: mode === 'follow_up' ? 2 : 1, workspaceRoot: workspace, dispatchId, owner: 'holder-coord' });

    const { workflowId: waiterWf } = initWorkflow(temp.home, workspace, [{
      id: 'next',
      agent: 'antigravity',
      task: 'Next edit.',
      access: 'write',
      paths: ['src/shared.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);

    const showPayload = mode === 'follow_up'
      ? realSettledLiveRetainedFollowUpShow({
          dispatchId,
          taskId,
          runId: holderRunId,
          terminal,
          followUpOf: 'ctx_h1',
          originDispatchId: 'ctx_h1',
          priorOwnerDispatchIds: ['ctx_h1'],
        })
      : realSettledLiveRetainedShow({ dispatchId, taskId, runId: holderRunId, terminal });

    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: waiterRunId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: waiterRunId } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: showPayload }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
      workerStartKeptOpenRule(waiterRunId, 'ctx_w1', 'task_w1', 'term_w1'),
      { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMessage({ id: 'm_w1', dispatchId: 'ctx_w1', taskId: 'task_w1' })] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_w1', '--full'], stdout: { ok: true, result: realSettledLiveRetainedShow({ dispatchId: 'ctx_w1', taskId: 'task_w1', runId: waiterRunId, terminal: 'term_w1' }) }, exitCode: 0 },
      { match: ['orchestration', 'worker-release'], matchContains: ['ctx_w1'], stdout: { ok: true, result: { dispatchId: 'ctx_w1', state: 'released', processAction: 'closed_agent_terminal' } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_w_coord' } });

    try {
      const out = await runCoordinator({ workflowId: waiterWf, home: temp.home, env: fake.env, lockWaitTimeoutMs: 500 });
      assert.equal(out.status, 'succeeded', mode);
      assert.equal(out.result.steps.next.status, 'accepted', mode);
      assert.equal(locks.list({ workspaceRoot: workspace }).length, 0, mode);
      assert.equal(store.readSnapshot(holderWf).steps.edit.window, 'released', mode);
      assert.equal(store.readSnapshot(holderWf).steps.edit.lockHeld, false, mode);
      assert.ok(store.readEvents(holderWf).events.some((e) => e.type === 'worker_released' && e.payload?.reason === 'reclaimed_stopped_writer'), mode);
      assert.ok(fake.readCalls().some((c) => c.argv[1] === 'worker-release' && c.argv.includes(dispatchId)), mode);
    } finally {
      await safeFakeCleanup(fake);
      cleanupWorkspace(workspace);
      temp.cleanup();
    }
  }
});

test('reclaimStoppedWriter refuses user-kept, working, human-waiting, unverifiable, and mismatched-chain retained holders', async () => {
  const cases = [
    { name: 'user-kept file', cliKeep: true },
    { name: 'user-kept event', eventKeep: true },
    { name: 'still working', mutate: (s) => { s.projection.stage.activity = 'working'; } },
    { name: 'human waiting', mutate: (s) => { s.observation.agentWait = 'approval'; s.terminal.agentWait = 'approval'; } },
    { name: 'unverifiable', mutate: (s) => { s.projection.liveness.verdict = 'unverifiable'; s.observation.status = 'unverifiable'; } },
    { name: 'mismatched follow-up chain', mutate: (s) => { s.dispatch.followUpOf = 'ctx_other'; s.terminalResource.originDispatchId = 'ctx_other'; s.terminalResource.priorOwnerDispatchIds = ['ctx_other']; } },
  ];

  for (const tc of cases) {
    const temp = makeTempHome();
    const workspace = makeWorkspace();
    const locks = createWriteLockManager(temp.home);
    const holderRunId = 'run_holder_refuse';
    const waiterRunId = 'run_waiter_refuse';
    const terminal = 'term_holder_refuse';
    const { store, workflowId: holderWf } = initWorkflow(temp.home, workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit file.',
      access: 'write',
      paths: ['src/refuse.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);
    store.appendEvent(holderWf, { type: 'run_bound', runId: holderRunId, payload: { runId: holderRunId, coordinatorTerminal: 'term_h_coord' } });
    store.appendEvent(holderWf, { type: 'dispatched', runId: holderRunId, stepId: 'edit', attempt: 1, taskId: 'task_h1', dispatchId: 'ctx_h1', agent: 'antigravity', payload: { dispatchId: 'ctx_h1', taskId: 'task_h1', terminal, keptOpen: true } });
    store.appendEvent(holderWf, { type: 'gate_fix_dispatched', runId: holderRunId, stepId: 'edit', attempt: 2, taskId: 'task_h2', dispatchId: 'ctx_h2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_h1', previousTaskId: 'task_h1', terminal, keptOpen: false } });
    if (tc.cliKeep) {
      store.keepWindowOpen(holderWf, terminal);
    }
    if (tc.eventKeep) {
      store.appendEvent(holderWf, { type: 'window_kept_open', runId: holderRunId, stepId: 'edit', attempt: 1, taskId: 'task_h1', dispatchId: 'ctx_h1', payload: { window: 'retained', terminal } });
    }
    store.appendEvent(holderWf, { type: 'step_failed', runId: holderRunId, stepId: 'edit', attempt: 2, taskId: 'task_h2', dispatchId: 'ctx_h2', payload: { verdict: 'failed', reasons: ['invalid repair report'] } });
    store.appendEvent(holderWf, { type: 'settled', runId: holderRunId, payload: { status: 'failed', version: 1, reasons: ['invalid repair report'], pendingCleanup: [] } });
    store.writeSnapshot(holderWf, {
      status: 'failed',
      runId: holderRunId,
      coordinatorTerminal: 'term_h_coord',
      lastSeq: store.readEvents(holderWf).events.at(-1).seq,
      steps: {
        edit: { status: 'failed', attempt: 2, dispatchId: 'ctx_h2', taskId: 'task_h2', terminal, window: 'retained', lockHeld: true, attempts: [] },
      },
    });
    locks.acquire({ workflowId: holderWf, stepId: 'edit', attempt: 2, dispatchId: 'ctx_h2', workspaceRoot: workspace, paths: ['src/refuse.js'], owner: 'holder-coord' });
    locks.updateDispatch({ workflowId: holderWf, stepId: 'edit', attempt: 2, workspaceRoot: workspace, dispatchId: 'ctx_h2', owner: 'holder-coord' });

    const { workflowId: waiterWf } = initWorkflow(temp.home, workspace, [{
      id: 'next',
      agent: 'antigravity',
      task: 'Next edit.',
      access: 'write',
      paths: ['src/refuse.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);

    const showPayload = realSettledLiveRetainedFollowUpShow({
      dispatchId: 'ctx_h2',
      taskId: 'task_h2',
      runId: holderRunId,
      terminal,
      followUpOf: 'ctx_h1',
      originDispatchId: 'ctx_h1',
      priorOwnerDispatchIds: ['ctx_h1'],
    });
    if (tc.mutate) tc.mutate(showPayload);

    const fake = makeFakeOrca([
      { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: waiterRunId } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: waiterRunId } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_h2', '--full'], stdout: { ok: true, result: showPayload }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_w_coord' } });

    try {
      const out = await runCoordinator({ workflowId: waiterWf, home: temp.home, env: fake.env, lockWaitTimeoutMs: 120 });
      assert.equal(out.status, 'failed', tc.name);
      assert.equal(out.result.steps.next.status, 'failed', tc.name);
      assert.equal(locks.list({ workspaceRoot: workspace }).length, 1, tc.name);
      assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-release'), false, tc.name);
      assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-start'), false, tc.name);
    } finally {
      await safeFakeCleanup(fake);
      cleanupWorkspace(workspace);
      temp.cleanup();
    }
  }
});
