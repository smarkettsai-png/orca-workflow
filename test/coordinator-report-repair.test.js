import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeScenario(scenarioPath, rules) {
  fs.writeFileSync(scenarioPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
}

async function waitForCondition(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function initWorkflow(home, workspace, steps, planExtras = {}) {
  const validated = validatePlan({
    version: 1,
    title: 'Report repair test',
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

function doneMessage({ id, dispatchId, taskId, body, outcome = 'succeeded', extraPayload = {} }) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    payload: { taskId, dispatchId, outcome, filesModified: [], ...extraPayload },
  };
}

function validReport(overrides = {}) {
  return {
    summary: 'Completed task cleanly.',
    evidence: ['src/app.js:12'],
    checks: [],
    blockers: [],
    ...overrides,
  };
}

function baseBindRules(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function followUpReceipt({ runId, previousDispatchId, dispatchId, taskId, terminal = 'term_worker_1' }) {
  return {
    delivery: 'follow_up',
    followUpOf: previousDispatchId,
    dispatchId,
    taskId,
    runId,
    state: 'ready',
    terminal,
    workspace: 'ws::current',
  };
}

test('unparseable worker_done report is repaired once on follow-up and accepted', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_ok';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'scan', agent: 'antigravity', task: 'Inspect repo.', access: 'read', accept: 'report' },
  ]);
  const bad = doneMessage({ id: 'msg_bad', dispatchId: 'ctx_1', taskId: 'task_1', body: 'All done, forgot JSON.' });
  const good = doneMessage({ id: 'msg_good', dispatchId: 'ctx_2', taskId: 'task_2', body: validReport() });
  const fake = makeFakeOrca([
    ...baseBindRules(runId),
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [bad] } }, exitCode: 0, once: true },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: followUpReceipt({ runId, previousDispatchId: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [bad, good] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rr' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.result.steps.scan.status, 'accepted');
  assert.equal(out.result.steps.scan.summary, 'Completed task cleanly.');
  assert.equal(out.result.steps.scan.attempt, 2);
  assert.equal(out.result.steps.scan.gateFixes, 0);

  const calls = fake.readCalls();
  const sends = calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send');
  assert.equal(sends.length, 1);
  assert.ok(sends[0].argv.includes('dispatch:ctx_1'));
  assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 1);

  const { events } = store.readEvents(workflowId);
  assert.equal(events.filter((e) => e.type === 'report_repair_intent').length, 1);
  assert.equal(events.filter((e) => e.type === 'report_repair_dispatched').length, 1);
  assert.equal(events.filter((e) => e.type === 'step_accepted').length, 1);
  assert.equal(events.filter((e) => e.type === 'step_failed').length, 0);
});

test('still-malformed report after one resend fails with resend-tried reason and sends no second follow-up', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_twice';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'scan', agent: 'antigravity', task: 'Inspect repo.', access: 'read', accept: 'report' },
  ]);
  const bad1 = doneMessage({ id: 'msg_bad_1', dispatchId: 'ctx_1', taskId: 'task_1', body: '{not json' });
  const bad2 = doneMessage({ id: 'msg_bad_2', dispatchId: 'ctx_2', taskId: 'task_2', body: { summary: '  ', evidence: [] } });
  const fake = makeFakeOrca([
    ...baseBindRules(runId),
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [bad1] } }, exitCode: 0, once: true },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: followUpReceipt({ runId, previousDispatchId: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [bad2] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rr2' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
  assert.equal(out.status, 'failed');
  assert.equal(out.result.steps.scan.status, 'failed');
  assert.match(out.result.steps.scan.reasons.join('; '), /resend/i);

  const calls = fake.readCalls();
  assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
  assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 1);

  const { events } = store.readEvents(workflowId);
  assert.equal(events.filter((e) => e.type === 'report_repair_intent').length, 1);
  assert.equal(events.filter((e) => e.type === 'report_repair_dispatched').length, 1);
  assert.equal(events.filter((e) => e.type === 'step_failed').length, 1);
});

for (const [label, sendRule] of [
  ['dispatch_gone', { stdout: { ok: false, error: { code: 'dispatch_gone', message: 'Dispatch no longer exists.' } }, exitCode: 1 }],
  ['started_fresh receipt', { stdout: { ok: true, result: { delivery: 'started_fresh', dispatchId: 'ctx_fresh', taskId: 'task_fresh', runId: 'run_rr_deliv', state: 'ready', terminal: 'term_fresh', workspace: 'ws::current' } }, exitCode: 0 }],
  ['conflicting followUpOf receipt', { stdout: { ok: true, result: followUpReceipt({ runId: 'run_rr_deliv', previousDispatchId: 'ctx_other', dispatchId: 'ctx_2', taskId: 'task_2' }) }, exitCode: 0 }],
]) {
  test(`report repair delivery failure (${label}) fails without starting a duplicate worker and keeps live write lock`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = 'run_rr_deliv';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      { id: 'edit', agent: 'antigravity', task: 'Edit app.', access: 'write', paths: ['src/app.js'], accept: 'review' },
    ]);
    const bad = doneMessage({ id: 'msg_bad', dispatchId: 'ctx_1', taskId: 'task_1', body: 'not json' });
    const liveShow = realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: false });
    const fake = makeFakeOrca([
      ...baseBindRules(runId),
      { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [bad] } }, exitCode: 0, once: true },
      { match: ['orchestration', 'send'], ...sendRule },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: liveShow }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rrd' } });
    t.after(fake.cleanup);

    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.edit.status, 'failed');
    assert.match(out.result.steps.edit.reasons.join('; '), /resend/i);

    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
    assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 1);
    assert.equal(createWriteLockManager(temp.home).list({ workspaceRoot: workspace }).length, 1);

    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'report_repair_failed').length, 1);
    assert.equal(events.filter((e) => e.type === 'report_repair_dispatched').length, 0);
  });
}

test('write step keeps its write lock while waiting for resent report and blocks conflicting writer', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_lock';
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'w1', agent: 'antigravity', task: 'Edit file.', access: 'write', paths: ['src/shared.js'], accept: 'review' },
    { id: 'w2', agent: 'antigravity', task: 'Edit same file.', access: 'write', paths: ['src/shared.js'], accept: 'review' },
  ], { maxParallel: 2 });
  const bad = doneMessage({ id: 'msg_bad', dispatchId: 'ctx_1', taskId: 'task_1', body: { summary: 'Done' } });
  const good = doneMessage({ id: 'msg_good', dispatchId: 'ctx_2', taskId: 'task_2', body: validReport() });
  const baseRules = [
    ...baseBindRules(runId),
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_w2', taskId: 'task_w2', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_w2', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: followUpReceipt({ runId, previousDispatchId: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0 },
  ];
  const checkRules = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkRules([])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_lock' } });
  t.after(fake.cleanup);

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.w1?.status === 'running', 'w1 running');
    writeScenario(fake.scenarioPath, [...baseRules, checkRules([bad])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'report_repair_dispatched'), 'report_repair_dispatched');
    const held = writeLocks.list({ workspaceRoot: workspace });
    assert.equal(held.length, 1);
    assert.equal(held[0].stepId, 'w1');
    assert.equal(held[0].dispatchId, 'ctx_2');
    assert.equal(held[0].attempt, 2);
    assert.equal(store.readSnapshot(workflowId).steps.w2.status, 'pending');
    assert.equal(fake.readCalls().filter((c) => c.argv[1] === 'worker-start').length, 1);

    writeScenario(fake.scenarioPath, [...baseRules, checkRules([good])]);
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.w1?.status === 'awaiting_acceptance', 'w1 awaiting_acceptance');
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);
    assert.equal(store.readSnapshot(workflowId).steps.w2.status, 'pending');
    await submitControl({ store, workflowId, action: 'accept', stepId: 'w1', expectedAttempt: 2 });
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.w2?.status === 'running', 'w2 running');
  } finally {
    if (!settled) {
      await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
      await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
    }
  }
});

test('pause defers report repair without sending follow-up until resumed', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_pause';
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'edit', agent: 'antigravity', task: 'Edit file.', access: 'write', paths: ['src/app.js'], accept: 'review' },
  ]);
  const bad = doneMessage({ id: 'msg_bad', dispatchId: 'ctx_1', taskId: 'task_1', body: 'not json' });
  const good = doneMessage({ id: 'msg_good', dispatchId: 'ctx_2', taskId: 'task_2', body: validReport() });
  const baseRules = [
    ...baseBindRules(runId),
    { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
    { match: ['orchestration', 'send'], stdout: { ok: true, result: followUpReceipt({ runId, previousDispatchId: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }) }, exitCode: 0 },
  ];
  const checkRules = (messages) => ({ match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0 });
  const fake = makeFakeOrca([...baseRules, checkRules([])], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_pause' } });
  t.after(fake.cleanup);

  const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env, checkTimeoutMs: 60 });
  let settled = false;
  runPromise.finally(() => { settled = true; });
  try {
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.edit?.status === 'running', 'edit running');
    await submitControl({ store, workflowId, action: 'pause' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'paused'), 'paused');
    writeScenario(fake.scenarioPath, [...baseRules, checkRules([bad])]);
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'message' && e.messageId === 'msg_bad'), 'bad message logged');
    await sleep(150);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'report_repair_intent').length, 0);
    assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);

    writeScenario(fake.scenarioPath, [...baseRules, checkRules([])]);
    await submitControl({ store, workflowId, action: 'resume' });
    await waitForCondition(() => store.readEvents(workflowId).events.some((e) => e.type === 'report_repair_dispatched'), 'report_repair_dispatched');
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 1);
    writeScenario(fake.scenarioPath, [...baseRules, checkRules([good])]);
    await waitForCondition(() => store.readSnapshot(workflowId)?.steps?.edit?.status === 'awaiting_acceptance', 'edit awaiting_acceptance');
    await submitControl({ store, workflowId, action: 'accept', stepId: 'edit', expectedAttempt: 2 });
    const out = await runPromise;
    assert.equal(out.status, 'succeeded');
  } finally {
    if (!settled) {
      await submitControl({ store, workflowId, action: 'stop' }).catch(() => {});
      await Promise.race([Promise.allSettled([runPromise]), sleep(3000)]);
    }
  }
});

test('takeover during report repair wait never resends a second request or reapplies original report', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_takeover';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'scan', agent: 'antigravity', task: 'Inspect.', access: 'read', accept: 'report' },
  ]);
  const bad1 = {
    ...doneMessage({ id: 'msg_bad_1', dispatchId: 'ctx_1', taskId: 'task_1', body: 'not json' }),
    runId,
    from: 'dispatch:ctx_1',
    to: `run:${runId}`,
  };
  const bad2 = {
    ...doneMessage({ id: 'msg_bad_2', dispatchId: 'ctx_2', taskId: 'task_2', body: 'still not json' }),
    runId,
    from: 'dispatch:ctx_2',
    to: `run:${runId}`,
  };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { taskId: 'task_1', dispatchId: 'ctx_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: bad1 });
  store.appendEvent(workflowId, { type: 'report_repair_intent', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', specFile: path.join(temp.home, 'repair.md'), reasons: ['Report must be an object.'] } });
  store.appendEvent(workflowId, { type: 'report_repair_dispatched', runId, stepId: 'scan', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', messageId: 'msg_bad_1', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false, reasons: ['Report must be an object.'] } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    lastSeq: store.readEvents(workflowId).events.length,
    steps: {
      scan: { status: 'running', attempt: 2, dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1', reason: null, attempts: [{ attempt: 1, dispatchId: 'ctx_1', status: 'failed', reason: 'Report format invalid' }] },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [bad1, bad2] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'failed');
  assert.match(out.result.steps.scan.reasons.join('; '), /resend/i);
  const calls = fake.readCalls();
  assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
  assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 0);
  assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'report_repair_intent').length, 1);
});

test('takeover during report repair wait accepts a valid repaired report without resending', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_takeover_ok';
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'scan', agent: 'antigravity', task: 'Inspect.', access: 'read', accept: 'report' },
  ]);
  const bad1 = {
    ...doneMessage({ id: 'msg_bad_1', dispatchId: 'ctx_1', taskId: 'task_1', body: 'not json' }),
    runId,
    from: 'dispatch:ctx_1',
    to: `run:${runId}`,
  };
  const good2 = {
    ...doneMessage({ id: 'msg_good_2', dispatchId: 'ctx_2', taskId: 'task_2', body: validReport({ summary: 'Repaired after takeover.' }) }),
    runId,
    from: 'dispatch:ctx_2',
    to: `run:${runId}`,
  };
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { taskId: 'task_1', dispatchId: 'ctx_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: bad1 });
  store.appendEvent(workflowId, { type: 'report_repair_intent', runId, stepId: 'scan', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', specFile: path.join(temp.home, 'repair.md'), reasons: ['Report must be an object.'] } });
  store.appendEvent(workflowId, { type: 'report_repair_dispatched', runId, stepId: 'scan', attempt: 2, taskId: 'task_2', dispatchId: 'ctx_2', messageId: 'msg_bad_1', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', terminal: 'term_1', keptOpen: false, reasons: ['Report must be an object.'] } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    lastSeq: store.readEvents(workflowId).events.length,
    steps: {
      scan: { status: 'running', attempt: 2, dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1', reason: null, attempts: [{ attempt: 1, dispatchId: 'ctx_1', status: 'failed', reason: 'Report format invalid' }] },
    },
  });

  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [bad1, good2] } }, exitCode: 0 },
    { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.result.steps.scan.summary, 'Repaired after takeover.');
  const calls = fake.readCalls();
  assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
  assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 0);
  assert.equal(store.readEvents(workflowId).events.filter((e) => e.type === 'report_repair_intent').length, 1);
});

test('takeover after unconfirmed report_repair_intent fails step without resending and retains live write lock', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const runId = 'run_rr_takeover_intent';
  const writeLocks = createWriteLockManager(temp.home);
  const { store, workflowId } = initWorkflow(temp.home, workspace, [
    { id: 'edit', agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['src/app.js'], accept: 'review' },
  ]);
  const bad1 = doneMessage({ id: 'msg_bad_1', dispatchId: 'ctx_1', taskId: 'task_1', body: 'not json' });
  const specFile = path.join(temp.home, 'specs', workflowId, 'edit-report-repair-1.md');
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { taskId: 'task_1', dispatchId: 'ctx_1', terminal: 'term_1' } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: bad1 });
  store.appendEvent(workflowId, { type: 'report_repair_intent', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'msg_bad_1', payload: { mode: 'follow_up', previousDispatchId: 'ctx_1', previousTaskId: 'task_1', specFile, reasons: ['Report must be an object.'] } });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId,
    coordinatorTerminal: 'term_old',
    lastSeq: store.readEvents(workflowId).events.length,
    steps: {
      edit: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', reason: null, lockHeld: true },
    },
  });
  const lockRes = writeLocks.acquire({ workflowId, stepId: 'edit', workspaceRoot: workspace, paths: ['src/app.js'], owner: 'coordinator:old@term_old', attempt: 1, dispatchId: 'ctx_1' });
  assert.equal(lockRes.ok, true);

  const liveShow = realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: false });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: liveShow }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [bad1] } }, exitCode: 0 },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_new' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'failed');
  assert.equal(out.result.steps.edit.status, 'failed');
  assert.match(out.result.steps.edit.reasons.join('; '), /resend/i);
  assert.match(out.result.steps.edit.reasons.join('; '), /takeover/i);
  assert.equal(writeLocks.list({ workspaceRoot: workspace }).length, 1);
  const calls = fake.readCalls();
  assert.equal(calls.filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
  assert.equal(calls.filter((c) => c.argv[1] === 'worker-start').length, 0);
});

for (const [label, stepOverrides, msgOverrides] of [
  ['non-empty blockers', {}, { body: validReport({ blockers: ['need token'] }) }],
  ['failed requiredChecks', { requiredChecks: ['lint'] }, { body: validReport({ checks: [{ name: 'lint', status: 'failed', evidence: 'exit 1' }] }) }],
  ['missing required check in valid checks array', { requiredChecks: ['lint'] }, { body: validReport({ checks: [] }) }],
  ['failed receipt outcome with unparseable body', {}, { outcome: 'failed', body: 'boom not json' }],
  ['agent mismatch with unparseable body', {}, { body: 'not json', extraPayload: { agent: 'copilot' } }],
]) {
  test(`real failure (${label}) does not trigger report repair`, async (t) => {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const runId = 'run_rr_real_fail';
    const { store, workflowId } = initWorkflow(temp.home, workspace, [
      { id: 'scan', agent: 'antigravity', task: 'Inspect.', access: 'read', accept: 'report', ...stepOverrides },
    ]);
    const msg = doneMessage({ id: 'msg_fail', dispatchId: 'ctx_1', taskId: 'task_1', ...msgOverrides });
    const fake = makeFakeOrca([
      ...baseBindRules(runId),
      { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_1', workspace: 'ws::current' } }, exitCode: 0, once: true },
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [msg] } }, exitCode: 0 },
    ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_rrf' } });
    t.after(fake.cleanup);

    const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env });
    assert.equal(out.status, 'failed');
    assert.equal(out.result.steps.scan.status, 'failed');
    assert.doesNotMatch(out.result.steps.scan.reasons.join('; '), /resend/i);
    assert.equal(fake.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'send').length, 0);
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type.startsWith('report_repair_')).length, 0);
  });
}
