import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { submitControl } from '../src/control/index.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { WORKER_ENDED_REASON } from '../src/coordinator/window.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const RUN_ID = 'run_ended';
const REPORT = { summary: 'Done', evidence: ['a:1'], checks: [], blockers: [] };
const STOPPED = { state: 'stopped', liveness: 'exited', terminalState: 'released' };
const ALIVE = {
  state: 'running', liveness: 'alive', terminalState: 'active', observation: { exactWorker: true, agentWait: null },
};
const UNVERIFIABLE = { state: 'failed', liveness: 'unverifiable' };
const READ_STEP = { agent: 'antigravity', task: 'Read work.', access: 'read', accept: 'report' };
const WRITE_STEP = {
  agent: 'antigravity', task: 'Write work.', access: 'write', paths: ['src/a.js'], accept: 'review',
};

const ESCALATION = {
  id: 'm_escalation', type: 'escalation', subject: 'Blocked', body: 'Gate script is wrong',
  payload: { taskId: 'task_a', dispatchId: 'ctx_a' },
};

function ok(match, result, extra = {}) {
  return { match, stdout: { ok: true, result }, exitCode: 0, ...extra };
}

function startRule(id) {
  return ok(['orchestration', 'worker-start'], {
    dispatchId: `ctx_${id}`, taskId: `task_${id}`, runId: RUN_ID, state: 'ready', agent: 'antigravity',
    mode: 'terminal', terminal: `term_${id}`, workspace: 'ws_1::ws',
  }, { once: true });
}

function showRule(id, state, extra = {}) {
  return ok(['orchestration', 'worker-show'], {
    dispatchId: `ctx_${id}`, taskId: `task_${id}`, runId: RUN_ID, terminal: `term_${id}`, workspace: 'ws_1::ws', ...state,
  }, { matchContains: [`ctx_${id}`], ...extra });
}

function probeOnce(id, state) {
  return showRule(id, state, { matchContains: [`ctx_${id}`, '--full'], once: true });
}

function checkRule(messages = [], extra = {}) {
  return ok(['orchestration', 'check'], { messages }, { delayMs: 150, ...extra });
}

function terminalRule(id, terminal) {
  return ok(['terminal', 'show'], { terminal: { handle: `term_${id}`, ...terminal } }, { matchContains: [`term_${id}`] });
}

function doneMessage(id) {
  return {
    id: `m_done_${id}`, type: 'worker_done', subject: 'Done', body: JSON.stringify(REPORT),
    payload: { taskId: `task_${id}`, dispatchId: `ctx_${id}`, outcome: 'succeeded', filesModified: [] },
  };
}

function setup(t, steps, rules) {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const validated = validatePlan({
    version: 1, title: 'Ended worker', steps: steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  });
  assert.equal(validated.ok, true, JSON.stringify(validated.diagnostics));
  const store = createStore(temp.home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(), workspaceRoot: workspace, submitterTerminal: 'term_sub', host: 'cli', origin: null,
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const fake = makeFakeOrca([
    ok(['orchestration', 'run-create'], { runId: RUN_ID }),
    ok(['orchestration', 'run-current'], { runId: RUN_ID }),
    ...steps.map((step) => startRule(step.id)),
    ...rules,
    ok(['orchestration', 'worker-read'], { text: 'same output' }),
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord' } });
  t.after(() => {
    fake.cleanup();
    temp.cleanup();
  });
  return {
    store,
    workflowId,
    calls: (action, group = 'orchestration') =>
      fake.readCalls().filter(({ argv }) => argv[0] === group && argv[1] === action),
    allCalls: fake.readCalls,
    events: () => store.readEvents(workflowId).events,
    step: (id) => store.readSnapshot(workflowId)?.steps?.[id],
    locks: () => createWriteLockManager(temp.home).list({ workspaceRoot: workspace }),
    run: (options) => runCoordinator({ workflowId, home: temp.home, env: fake.env, stallAfterMs: 120, ...options }),
    stop: () => submitControl({ store, workflowId, action: 'stop' }),
  };
}

async function waitFor(predicate, description, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

async function runUntilSettled(wf, options) {
  const running = wf.run(options);
  let settled = false;
  running.then(() => { settled = true; }, () => { settled = true; });
  try {
    await waitFor(() => settled, 'workflow settled');
  } catch (error) {
    await wf.stop();
    await running;
    throw error;
  }
  return running;
}

test('a worker stopped outside the workflow fails its step and the workflow without a retry', async (t) => {
  const wf = setup(t, [{ id: 'a', ...WRITE_STEP }], [showRule('a', STOPPED), checkRule()]);

  const result = await runUntilSettled(wf);

  assert.equal(result.status, 'failed');
  const step = wf.step('a');
  assert.equal(step.status, 'failed');
  assert.equal(step.reason, WORKER_ENDED_REASON);
  assert.equal(step.window, 'released');
  assert.ok(step.endedAt);
  const failures = wf.events().filter((event) => event.type === 'step_failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].dispatchId, 'ctx_a');
  assert.deepEqual(failures[0].payload.reasons, [WORKER_ENDED_REASON]);
  assert.equal(wf.locks().length, 0);
  assert.equal(wf.calls('worker-start').length, 1);
});

test('a replied escalation lets the same worker finish even after the reply limit', async (t) => {
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    showRule('a', ALIVE),
    ok(['orchestration', 'reply'], { message: { id: 'm_reply' } }),
    checkRule([ESCALATION], { once: true }),
    checkRule([], { once: true, delayMs: 3000 }),
    checkRule([doneMessage('a')], { once: true }),
    checkRule(),
  ]);

  const running = runUntilSettled(wf, { humanWaitTimeoutMs: 2500 });
  await waitFor(() => wf.step('a')?.question, 'escalation recorded');
  assert.equal(wf.step('a').status, 'waiting_human');
  assert.ok(wf.step('a').question.receivedAt);
  await submitControl({
    store: wf.store, workflowId: wf.workflowId, action: 'reply', stepId: 'a', expectedAttempt: 1,
    params: { messageId: 'm_escalation', text: 'Fixed, continue.' },
  });
  const result = await running;

  assert.equal(result.status, 'succeeded');
  assert.equal(wf.calls('reply').length, 1);
  assert.equal(wf.calls('worker-start').length, 1);
});

test('an unanswered native prompt fails the step after the reply limit', async (t) => {
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    showRule('a', { ...ALIVE, observation: { exactWorker: true, agentWait: { kind: 'permission' } } }),
    ok(['orchestration', 'worker-stop'], { dispatchId: 'ctx_a', state: 'stopped', processAction: 'closed_agent_terminal' }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf, { humanWaitTimeoutMs: 300 });

  assert.equal(result.status, 'failed');
  assert.equal(wf.step('a').reason, 'Native prompt not answered within 0.005 minutes.');
  assert.equal(wf.calls('worker-stop').length, 1);
});

test('an unanswered escalation stops the worker and fails the step after the reply limit', async (t) => {
  const wf = setup(t, [{ id: 'a', ...WRITE_STEP }], [
    showRule('a', ALIVE),
    ok(['orchestration', 'worker-stop'], { dispatchId: 'ctx_a', state: 'stopped', processAction: 'closed_agent_terminal' }),
    checkRule([ESCALATION], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf, { humanWaitTimeoutMs: 300 });

  assert.equal(result.status, 'failed');
  const step = wf.step('a');
  assert.equal(step.status, 'failed');
  assert.equal(step.reason, 'No reply within 0.005 minutes: Gate script is wrong');
  assert.equal(step.question, null);
  assert.equal(wf.calls('worker-stop').length, 1);
  assert.equal(wf.calls('worker-start').length, 1);
  assert.equal(wf.events().filter((event) => event.type === 'step_failed').length, 1);
  assert.equal(wf.locks().length, 0);
});

test('an idle notice does not replace the question the worker is waiting on', async (t) => {
  const payload = { taskId: 'task_a', dispatchId: 'ctx_a' };
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    showRule('a', ALIVE),
    ok(['orchestration', 'worker-stop'], { dispatchId: 'ctx_a', state: 'stopped', processAction: 'closed_agent_terminal' }),
    checkRule([{ id: 'm_question', type: 'question', subject: 'Question', body: 'Which file?', payload }], { once: true }),
    checkRule([{
      id: 'm_idle', type: 'escalation', subject: 'Worker stopped without reporting', body: 'Worker ended its turn',
      payload: { ...payload, stopReason: 'finished' },
    }], { once: true }),
    checkRule(),
  ]);

  await runUntilSettled(wf, { humanWaitTimeoutMs: 1500 });

  assert.match(wf.step('a').reason, /^No reply within .*: Which file\?$/);
  const messageIds = (type) => wf.events().filter((event) => event.type === type).map((event) => event.messageId);
  assert.deepEqual(messageIds('question_received'), ['m_question']);
  assert.deepEqual(messageIds('message_ignored'), ['m_idle']);
});

test('an unanswered worker that cannot be stopped still fails but keeps its write lock', async (t) => {
  const wf = setup(t, [{ id: 'a', ...WRITE_STEP }], [
    showRule('a', ALIVE),
    { match: ['orchestration', 'worker-stop'], exitCode: 1, stdout: { ok: false, error: { code: 'invalid_argument', message: 'stop rejected' } } },
    checkRule([ESCALATION], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf, { humanWaitTimeoutMs: 300 });

  assert.equal(result.status, 'failed');
  assert.equal(wf.step('a').status, 'failed');
  assert.equal(wf.locks().length, 1);
});

test('an escalated step whose tab was closed by the operator fails and releases its lock', async (t) => {
  const wf = setup(t, [{ id: 'a', ...WRITE_STEP }], [
    showRule('a', UNVERIFIABLE),
    terminalRule('a', {
      connected: false, writable: false, orphaned: true, exitCause: { kind: 'operator_close' },
    }),
    checkRule([{
      id: 'm_escalation', type: 'escalation', subject: 'Worker exited', body: 'Worker exited',
      payload: { taskId: 'task_a', dispatchId: 'ctx_a' },
    }], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf);

  assert.equal(result.status, 'failed');
  const step = wf.step('a');
  assert.equal(step.status, 'failed');
  assert.equal(step.reason, WORKER_ENDED_REASON);
  assert.equal(step.question, null);
  assert.equal(step.window, 'released');
  assert.equal(wf.locks().length, 0);
});

test('worker_done arriving after the first ended probe is still accepted', async (t) => {
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    showRule('a', STOPPED),
    checkRule([], { once: true }),
    checkRule([doneMessage('a')], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf);

  assert.equal(result.status, 'succeeded');
  assert.equal(wf.step('a').status, 'accepted');
  const actions = wf.allCalls().map(({ argv }) => argv[1]);
  const firstCheck = actions.indexOf('check');
  const secondCheck = actions.indexOf('check', firstCheck + 1);
  assert.ok(actions.slice(firstCheck, secondCheck).includes('worker-show'));
});

test('a live probe resets the ended count and a succeeded worker keeps waiting for its report', async (t) => {
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    probeOnce('a', STOPPED),
    probeOnce('a', ALIVE),
    probeOnce('a', STOPPED),
    showRule('a', { ...STOPPED, state: 'succeeded' }),
    ...Array.from({ length: 7 }, () => checkRule([], { once: true })),
    checkRule([doneMessage('a')], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf);

  assert.equal(result.status, 'succeeded');
  assert.equal(wf.step('a').status, 'accepted');
  assert.ok(wf.calls('worker-show').length >= 5);
});

test('failed message checks do not count towards an ended worker', async (t) => {
  const checkError = {
    match: ['orchestration', 'check'], once: true, delayMs: 150, exitCode: 1,
    stdout: { ok: false, error: { code: 'invalid_argument', message: 'check rejected' } },
  };
  const wf = setup(t, [{ id: 'a', ...READ_STEP }], [
    showRule('a', STOPPED),
    checkError,
    checkError,
    checkRule([doneMessage('a')], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf);

  assert.equal(wf.events().filter((event) => event.type === 'check_error').length, 2);
  assert.equal(result.status, 'succeeded');
});

test('an ended state that cannot be proven keeps the step and its write lock', async (t) => {
  const wf = setup(t, [{ id: 'a', ...WRITE_STEP }], [
    showRule('a', UNVERIFIABLE),
    terminalRule('a', { connected: true, writable: true }),
    checkRule(),
  ]);

  const running = wf.run();
  try {
    await waitFor(() => wf.calls('show', 'terminal').length >= 2, 'two attempts to prove the end');
    assert.equal(wf.step('a').status, 'running');
    assert.equal(wf.locks().length, 1);
    assert.equal(wf.events().some((event) => event.type === 'step_failed'), false);
  } finally {
    await wf.stop();
    await running;
  }
});

test('an independent step keeps running after another worker ended', async (t) => {
  const wf = setup(t, [{ id: 'a', ...READ_STEP }, { id: 'b', ...READ_STEP }], [
    showRule('a', STOPPED),
    ...Array.from({ length: 8 }, () => probeOnce('b', ALIVE)),
    showRule('b', { ...STOPPED, state: 'succeeded' }),
    ...Array.from({ length: 8 }, () => checkRule([], { once: true })),
    checkRule([doneMessage('b')], { once: true }),
    checkRule(),
  ]);

  const result = await runUntilSettled(wf);

  assert.equal(result.status, 'failed');
  assert.equal(wf.step('a').status, 'failed');
  assert.equal(wf.step('b').status, 'accepted');
  const events = wf.events();
  const failedAt = events.findIndex((event) => event.type === 'step_failed' && event.stepId === 'a');
  const acceptedAt = events.findIndex((event) => event.type === 'step_accepted' && event.stepId === 'b');
  assert.ok(failedAt !== -1 && failedAt < acceptedAt);
});
