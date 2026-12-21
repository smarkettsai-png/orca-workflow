import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator } from '../src/coordinator/index.js';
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
    steps: [{
      id: 'scan',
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

test('coordinator follows up the original AGY dispatch after a failed gate', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const { store, workflowId } = initGatedWorkflow(temp.home, workspace);
  const initial = doneMessage({ id: 'msg_initial', dispatchId: 'ctx_worker_1', taskId: 'task_worker_1' });
  const fixed = doneMessage({ id: 'msg_fixed', dispatchId: 'ctx_fix_1', taskId: 'task_fix_1' });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId: 'run_gate_1' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_gate_1' } }, exitCode: 0 },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_worker_1', taskId: 'task_worker_1', runId: 'run_gate_1', state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_worker_1', workspace: 'ws::current' } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [initial] } }, exitCode: 0, once: true },
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: { delivery: 'follow_up', followUpOf: 'ctx_worker_1', dispatchId: 'ctx_fix_1', taskId: 'task_fix_1', runId: 'run_gate_1', state: 'ready', terminal: 'term_worker_1', workspace: 'ws::current' } }, exitCode: 0 },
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
    assert.equal(fake.readCalls().filter((call) => call.argv[0] === 'orchestration' && call.argv[1] === 'send').length, 1);
    const compactCall = fake.readCalls().find((call) => call.argv[0] === 'terminal' && call.argv[1] === 'send');
    assert.ok(compactCall);
    assert.equal(compactCall.argv[compactCall.argv.indexOf('--text') + 1], '/compact');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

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
