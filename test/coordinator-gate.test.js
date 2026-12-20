import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { runGate } from '../src/gate/runner.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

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
