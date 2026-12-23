import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgentPlan, createOrcaWorkflowExtension } from '../src/pi/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const CLI = 'node "' + fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url)) + '"';

const INSTALLED_AGENTS_OK = {
  ok: true,
  result: {
    agents: [{ id: 'antigravity', name: 'Antigravity', default: true }],
  },
};

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createFakePi({ mode = 'auto' } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const messages = [];
  const pending = [];
  const messageEndReturns = [];
  let activeCtx = null;

  function emitMessageEnd(message, ctx = activeCtx) {
    const handler = handlers.get('message_end');
    if (typeof handler === 'function') {
      messageEndReturns.push(handler({ message }, ctx));
    }
  }

  function emitAgentSettled(ctx = activeCtx) {
    const handler = handlers.get('agent_settled');
    if (typeof handler === 'function') {
      handler({}, ctx);
    }
  }

  return {
    tools,
    handlers,
    messages,
    pending,
    messageEndReturns,
    emitMessageEnd,
    emitAgentSettled,
    deliverNext(ctx = activeCtx) {
      const next = pending.shift();
      if (!next) {
        return false;
      }
      emitMessageEnd({ role: 'custom', ...next.message }, ctx);
      return true;
    },
    dropPending({ settle = true, ctx = activeCtx } = {}) {
      pending.length = 0;
      if (settle) {
        emitAgentSettled(ctx);
      }
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(event, handler) {
      if (event === 'session_start') {
        handlers.set(event, (evt, ctx) => {
          activeCtx = ctx;
          return handler(evt, ctx);
        });
        return;
      }
      handlers.set(event, handler);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
      if (mode === 'queue') {
        pending.push({ message, options });
        return;
      }
      queueMicrotask(() => {
        emitMessageEnd({ role: 'custom', ...message }, activeCtx);
      });
    },
  };
}

function createFakeCtx({ sessionId, sessionFile, cwd, isIdle, hasPendingMessages }) {
  const statuses = [];
  const notices = [];
  const ctx = {
    cwd,
    statuses,
    notices,
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      notify(text, level) {
        notices.push({ text, level });
      },
    },
    sessionManager: {
      getSessionId() {
        return sessionId;
      },
      getSessionFile() {
        return sessionFile;
      },
    },
  };
  if (typeof isIdle === 'function') {
    ctx.isIdle = isIdle;
  }
  if (typeof hasPendingMessages === 'function') {
    ctx.hasPendingMessages = hasPendingMessages;
  }
  return ctx;
}

function buildScenarioRules({ coordinatorHandle, runId, dispatchId, taskId, report }) {
  return [
    { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
    {
      match: ['terminal', 'create'],
      spawnCommand: true,
      env: { ORCA_TERMINAL_HANDLE: coordinatorHandle },
      stdout: { ok: true, result: { terminal: { handle: coordinatorHandle } } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-create'],
      stdout: { ok: true, result: { runId, objective: 'orca-workflow' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId, objective: 'orca-workflow' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-start'],
      stdout: {
        ok: true,
        result: {
          dispatchId,
          taskId,
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: 'term_worker_pi',
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      delayMs: 250,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      delayMs: 250,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: `msg_${dispatchId}`,
              type: 'worker_done',
              subject: 'Done',
              body: JSON.stringify(report),
              payload: {
                taskId,
                dispatchId,
                outcome: 'succeeded',
                filesModified: [],
              },
            },
          ],
        },
      },
      exitCode: 0,
    },
  ];
}

async function waitFor(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(30);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function trackIntervals() {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const entries = [];
  globalThis.setInterval = (fn, ms, ...args) => {
    const entry = { count: 0 };
    const wrapped = () => {
      fn();
      entry.count += 1;
    };
    const handle = realSetInterval(wrapped, ms, ...args);
    entry.handle = handle;
    entries.push(entry);
    return handle;
  };
  globalThis.clearInterval = (handle) => realClearInterval(handle);
  return {
    async waitTicks(index, minTicks, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const entry = entries[index];
        if (entry && entry.count >= minTicks) {
          return;
        }
        await sleep(10);
      }
      throw new Error(`Timed out waiting for ${minTicks} poll ticks on timer ${index}`);
    },
    currentCount(index) {
      return entries[index]?.count ?? 0;
    },
    restore() {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

function seedSettledWorkflow(store, { sessionId, status = 'succeeded' }) {
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: buildAgentPlan({ agent: 'antigravity', title: 'Read docs', task: 'Read docs.' }),
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: process.cwd(),
      submitterTerminal: null,
      host: 'pi',
      origin: { sessionId, sessionFile: null },
    },
  });
  store.writeResult(workflowId, {
    status,
    steps: {
      task: {
        status: status === 'succeeded' ? 'accepted' : 'failed',
        verdict: status === 'succeeded' ? 'passed' : 'failed',
        reasons: [],
        summary: 'Seeded summary.',
        evidence: ['README.md:1'],
      },
    },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
  });
  store.appendEvent(workflowId, {
    type: 'settled',
    stepId: 'task',
    attempt: 1,
    payload: { status },
  });
  store.writeSnapshot(workflowId, {
    status,
    runId: 'run_seed',
    coordinatorTerminal: 'term_coord_seed',
    steps: {
      task: {
        status: status === 'succeeded' ? 'accepted' : 'failed',
        attempt: 1,
        dispatchId: 'ctx_seed',
        taskId: 'task_seed',
        reason: null,
      },
    },
  });
  return workflowId;
}

test('OrcaAgent happy path tracks progress, delivers once, records receipts, clears status, and reload stays silent', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const submitterEnv = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_submitter_pi_ok',
  };
  const fake = makeFakeOrca(
    buildScenarioRules({
      coordinatorHandle: 'term_coord_pi_ok',
      runId: 'run_pi_ok',
      dispatchId: 'ctx_pi_ok',
      taskId: 'task_pi_ok',
      report: {
        summary: 'Everything looks good.',
        evidence: ['README.md:1'],
        checks: [],
        blockers: [],
      },
    }),
    { env: submitterEnv },
  );

  const pi1 = createFakePi();
  const ctx1 = createFakeCtx({
    sessionId: 'sess_happy',
    sessionFile: '/tmp/sess_happy.jsonl',
    cwd: workspace,
  });
  const pi2 = createFakePi();
  const ctx2 = createFakeCtx({
    sessionId: 'sess_happy',
    sessionFile: '/tmp/sess_happy.jsonl',
    cwd: workspace,
  });

  const intervals = trackIntervals();
  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 50 })(pi1);
    pi1.handlers.get('session_start')({ reason: 'startup' }, ctx1);

    const tool = pi1.tools.get('OrcaAgent');
    const response = await tool.execute(
      'call_1',
      { agent: 'antigravity', title: 'Summarize README', task: 'Read README and summarize.' },
      undefined,
      undefined,
      ctx1,
    );

    const workflowId = response.details.workflowId;
    assert.equal(typeof workflowId, 'string');
    assert.ok(workflowId.length > 0);
    assert.equal(response.details.title, 'Summarize README');
    assert.match(response.content[0].text, /Summarize README/);
    assert.match(response.content[0].text, new RegExp(workflowId));
    assert.ok(response.content[0].text.includes(`Manual check: ${CLI} status ${workflowId} --json`));

    const store = createStore(temp.home);
    const source = store.readSource(workflowId);
    assert.equal(source.host, 'pi');
    assert.deepEqual(source.origin, {
      sessionId: 'sess_happy',
      sessionFile: '/tmp/sess_happy.jsonl',
    });

    const statusKey = `orca-workflow:${workflowId}`;
    await waitFor(() => pi1.messages.length === 1, 20000, 'single followUp delivery');
    await waitFor(
      () => store.readDeliveryReceipts(workflowId).receipts.length === 2,
      5000,
      'delivery receipts persisted',
    );
    await waitFor(
      () => {
        const list = ctx1.statuses.filter((entry) => entry.key === statusKey);
        return list.length > 0 && list[list.length - 1].text === undefined;
      },
      5000,
      'status cleared',
    );
    const ticksAfterDelivery = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksAfterDelivery + 2);

    assert.equal(pi1.messages.length, 1);
    const delivered = pi1.messages[0];
    assert.equal(delivered.options.deliverAs, 'followUp');
    assert.equal(delivered.options.triggerTurn, true);
    assert.equal(delivered.message.customType, 'orca-workflow-result');
    assert.equal(delivered.message.display, true);
    assert.deepEqual(delivered.message.details, {
      workflowId,
      version: 1,
      title: 'Summarize README',
      status: 'succeeded',
      steps: [{ title: 'Summarize README', verdict: 'passed', summary: 'Everything looks good.' }],
    });
    assert.match(delivered.message.content, /^orca-workflow Summarize README \(.*, v1\): succeeded/);
    assert.match(delivered.message.content, /step task \(Summarize README\): passed/);
    assert.match(
      delivered.message.content,
      new RegExp(`Full result: ${CLI.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} result ${workflowId} --json$`),
    );

    const updates = ctx1.statuses.filter((entry) => entry.key === statusKey);
    assert.ok(updates.some((entry) => typeof entry.text === 'string' && entry.text.includes('完成')));
    assert.equal(updates[updates.length - 1].text, undefined);
    assert.equal(ctx1.notices.length, 0);

    const receipts = store.readDeliveryReceipts(workflowId).receipts;
    assert.deepEqual(
      receipts.map((entry) => [entry.workflowId, entry.version, entry.sessionId, entry.state]),
      [
        [workflowId, 1, 'sess_happy', 'intent'],
        [workflowId, 1, 'sess_happy', 'delivered'],
      ],
    );

    await waitFor(() => store.readOwnership(workflowId) === null, 5000, 'ownership release');
    pi1.handlers.get('session_shutdown')({}, ctx1);

    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 50 })(pi2);
    pi2.handlers.get('session_start')({ reason: 'reload' }, ctx2);
    await intervals.waitTicks(1, 3);
    pi2.handlers.get('session_shutdown')({}, ctx2);

    assert.equal(pi2.messages.length, 0);
    assert.equal(ctx2.notices.length, 0);
    assert.equal(ctx2.statuses.length, 0);
  } finally {
    pi1.handlers.get('session_shutdown')?.({}, ctx1);
    pi2.handlers.get('session_shutdown')?.({}, ctx2);
    intervals.restore();
    fake.cleanup();
    temp.cleanup();
  }
});

test('intent receipt without delivered does not send and notifies once with retrieval command', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_unconfirmed',
    sessionFile: null,
    cwd: temp.home,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedSettledWorkflow(store, { sessionId: 'sess_unconfirmed' });
    store.appendDeliveryReceipt(workflowId, {
      workflowId,
      version: 1,
      sessionId: 'sess_unconfirmed',
      state: 'intent',
      at: new Date().toISOString(),
    });

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'resume' }, ctx);
    await waitFor(() => ctx.notices.length === 1, 5000, 'unconfirmed delivery notice');
    const ticks = intervals.currentCount(0);
    await intervals.waitTicks(0, ticks + 2);

    assert.equal(pi.messages.length, 0);
    assert.equal(ctx.notices.length, 1);
    assert.equal(
      ctx.notices[0].text,
      'orca-workflow Read docs settled (succeeded). Open /orca-workflow to view the result.',
    );
    assert.equal(ctx.notices[0].text.includes(workflowId), false);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('workflow already settled at session_start and never delivered does not send and notifies once without writing receipts', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_missed',
    sessionFile: null,
    cwd: temp.home,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedSettledWorkflow(store, { sessionId: 'sess_missed', status: 'failed' });

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await waitFor(() => ctx.notices.length === 1, 5000, 'settled notice on startup');
    const ticks = intervals.currentCount(0);
    await intervals.waitTicks(0, ticks + 2);

    assert.equal(pi.messages.length, 0);
    assert.equal(ctx.notices.length, 1);
    assert.equal(
      ctx.notices[0].text,
      'orca-workflow Read docs settled (failed). Open /orca-workflow to view the result.',
    );
    assert.equal(ctx.notices[0].text.includes(workflowId), false);
    assert.equal(ctx.statuses.length, 0);
    assert.deepEqual(store.readDeliveryReceipts(workflowId).receipts, []);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('workflow from another session produces no setStatus and no send', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_current',
    sessionFile: null,
    cwd: temp.home,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = newWorkflowId();
    store.initWorkflow(workflowId, {
      plan: buildAgentPlan({ agent: 'antigravity', title: 'Read files', task: 'Read files.' }),
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: temp.home,
        submitterTerminal: null,
        host: 'pi',
        origin: { sessionId: 'sess_other', sessionFile: null },
      },
    });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId: 'run_other',
      coordinatorTerminal: 'term_other',
      steps: {
        task: { status: 'running', attempt: 1, dispatchId: 'ctx_other', taskId: 'task_other', reason: null },
      },
    });

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await intervals.waitTicks(0, 3);

    assert.equal(ctx.statuses.length, 0);
    assert.equal(pi.messages.length, 0);
    assert.equal(ctx.notices.length, 0);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('execute throws INVALID_ARGUMENT before Orca calls and surfaces AGENT_NOT_INSTALLED code', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const fake = makeFakeOrca(
    [
      {
        match: ['agent', 'installed'],
        stdout: { ok: true, result: { agents: [{ id: 'copilot', name: 'Copilot', default: false }] } },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_errors',
    sessionFile: null,
    cwd: workspace,
  });

  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 50 })(pi);
    const tool = pi.tools.get('OrcaAgent');

    await assert.rejects(
      () => tool.execute('call_bad', { agent: 'antigravity' }, undefined, undefined, ctx),
      (error) => {
        assert.equal(error.message.startsWith('INVALID_ARGUMENT: '), true);
        return true;
      },
    );
    assert.equal(fake.readCalls().length, 0);

    await assert.rejects(
      () =>
        tool.execute(
          'call_missing_agent',
          { agent: 'antigravity', title: 'Inspect code', task: 'Inspect code.' },
          undefined,
          undefined,
          ctx,
        ),
      (error) => {
        assert.equal(error.message.startsWith('AGENT_NOT_INSTALLED: '), true);
        return true;
      },
    );
    assert.equal(fake.readCalls().length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

function seedRunningWorkflow(store, { sessionId }) {
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: buildAgentPlan({ agent: 'antigravity', title: 'Check files', task: 'Check files.' }),
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: process.cwd(),
      submitterTerminal: null,
      host: 'pi',
      origin: { sessionId, sessionFile: null },
    },
  });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_live',
    coordinatorTerminal: 'term_live',
    lastSeq: 1,
    steps: {
      task: { status: 'running', attempt: 1, dispatchId: 'ctx_live', taskId: 'task_live', reason: null },
    },
  });
  return workflowId;
}

function settleWorkflow(store, workflowId, { status = 'succeeded', summary = 'Done.', lastSeq = 2 } = {}) {
  store.writeResult(workflowId, {
    status,
    steps: {
      task: {
        status: status === 'succeeded' ? 'accepted' : 'failed',
        verdict: status === 'succeeded' ? 'passed' : 'failed',
        reasons: [],
        summary,
        evidence: ['src/app.js:1'],
      },
    },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
  });
  store.writeSnapshot(workflowId, {
    status,
    runId: 'run_live',
    coordinatorTerminal: 'term_live',
    lastSeq,
    steps: {
      task: {
        status: status === 'succeeded' ? 'accepted' : 'failed',
        attempt: lastSeq - 1,
        dispatchId: 'ctx_live',
        taskId: 'task_live',
        reason: null,
      },
    },
  });
}

test('queued delivery records only intent while busy, avoids resend and notice, and records delivered on message_end', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  let idle = false;
  const pi = createFakePi({ mode: 'queue' });
  const ctx = createFakeCtx({
    sessionId: 'sess_queued',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => idle,
    hasPendingMessages: () => pi.pending.length > 0,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_queued' });
    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await intervals.waitTicks(0, 2);

    settleWorkflow(store, workflowId, { status: 'succeeded', summary: 'Queued result.' });
    await waitFor(() => pi.messages.length === 1, 2000, 'followUp queued');
    const ticksAfterQueue = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksAfterQueue + 3);

    const statusKey = `orca-workflow:${workflowId}`;
    const statusUpdates = ctx.statuses.filter((entry) => entry.key === statusKey);
    assert.equal(statusUpdates[statusUpdates.length - 1].text, undefined);
    assert.equal(pi.messages.length, 1);
    assert.equal(ctx.notices.length, 0);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => [r.workflowId, r.version, r.sessionId, r.state]),
      [[workflowId, 1, 'sess_queued', 'intent']],
    );

    pi.deliverNext(ctx);
    idle = true;
    pi.emitAgentSettled(ctx);

    const receipts = store.readDeliveryReceipts(workflowId).receipts;
    assert.deepEqual(
      receipts.map((r) => [r.workflowId, r.version, r.sessionId, r.state]),
      [
        [workflowId, 1, 'sess_queued', 'intent'],
        [workflowId, 1, 'sess_queued', 'delivered'],
      ],
    );
    assert.ok(receipts.every((r) => typeof r.at === 'string' && r.at.length > 0));
    assert.equal(ctx.notices.length, 0);
    assert.ok(pi.messageEndReturns.every((value) => value === undefined));

    const ticksAfterDeliver = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksAfterDeliver + 2);
    assert.equal(pi.messages.length, 1);
    assert.equal(ctx.notices.length, 0);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('Esc drop gives one warning with no delivered receipt or resend, and reload gives retrieval notice', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  let idle = false;
  const pi1 = createFakePi({ mode: 'queue' });
  const ctx1 = createFakeCtx({
    sessionId: 'sess_drop',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => idle,
    hasPendingMessages: () => pi1.pending.length > 0,
  });
  const pi2 = createFakePi({ mode: 'queue' });
  const ctx2 = createFakeCtx({
    sessionId: 'sess_drop',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => true,
    hasPendingMessages: () => pi2.pending.length > 0,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_drop' });
    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi1);
    pi1.handlers.get('session_start')({ reason: 'startup' }, ctx1);
    await intervals.waitTicks(0, 2);

    settleWorkflow(store, workflowId, { status: 'failed', summary: 'Dropped result.' });
    await waitFor(() => pi1.messages.length === 1, 2000, 'followUp queued');
    const ticksBeforeDrop = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksBeforeDrop + 2);
    assert.equal(ctx1.notices.length, 0);

    idle = true;
    pi1.dropPending({ settle: true, ctx: ctx1 });
    pi1.emitAgentSettled(ctx1);

    assert.equal(ctx1.notices.length, 1);
    assert.equal(ctx1.notices[0].level, 'warning');
    assert.equal(
      ctx1.notices[0].text,
      'orca-workflow Check files settled (failed). Open /orca-workflow to view the result.',
    );

    const ticksAfterDrop = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksAfterDrop + 3);
    assert.equal(pi1.messages.length, 1);
    assert.equal(ctx1.notices.length, 1);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );

    pi1.handlers.get('session_shutdown')({}, ctx1);

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi2);
    pi2.handlers.get('session_start')({ reason: 'reload' }, ctx2);
    await waitFor(() => ctx2.notices.length === 1, 2000, 'reload retrieval notice');
    const ticksAfterReload = intervals.currentCount(1);
    await intervals.waitTicks(1, ticksAfterReload + 2);

    assert.equal(pi2.messages.length, 0);
    assert.equal(ctx2.notices.length, 1);
    assert.equal(
      ctx2.notices[0].text,
      'orca-workflow Check files settled (failed). Open /orca-workflow to view the result.',
    );
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );
  } finally {
    pi1.handlers.get('session_shutdown')?.({}, ctx1);
    pi2.handlers.get('session_shutdown')?.({}, ctx2);
    intervals.restore();
    temp.cleanup();
  }
});

test('idle send does not warn in the same tick, warns on a later tick if unconfirmed, and late message_end records delivered', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi({ mode: 'queue' });
  const ctx = createFakeCtx({
    sessionId: 'sess_idle_gap',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => true,
    hasPendingMessages: () => false,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_idle_gap' });
    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 120 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await intervals.waitTicks(0, 1);

    settleWorkflow(store, workflowId, { status: 'succeeded', summary: 'Idle gap test.' });
    await waitFor(() => pi.messages.length === 1, 2000, 'followUp sent on idle pi');

    assert.equal(ctx.notices.length, 0);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );

    await waitFor(() => ctx.notices.length === 1, 2000, 'warning on subsequent tick');
    assert.equal(ctx.notices[0].level, 'warning');
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );

    pi.deliverNext(ctx);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent', 'delivered'],
    );
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('a newer version dropped by Esc is announced even after an older version was already announced', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  let idle = false;
  const pi = createFakePi({ mode: 'queue' });
  const ctx = createFakeCtx({
    sessionId: 'sess_two_drops',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => idle,
    hasPendingMessages: () => pi.pending.length > 0,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_two_drops' });
    const running = store.readSnapshot(workflowId);
    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await intervals.waitTicks(0, 2);

    settleWorkflow(store, workflowId, { status: 'failed', summary: 'First.' });
    await waitFor(() => pi.messages.length === 1, 2000, 'version 1 queued');
    store.writeSnapshot(workflowId, { ...running, lastSeq: 3 });
    idle = true;
    pi.dropPending({ ctx });
    assert.equal(ctx.notices.length, 1);

    idle = false;
    settleWorkflow(store, workflowId, { status: 'succeeded', summary: 'Second.', lastSeq: 4 });
    await waitFor(() => pi.messages.length === 2, 2000, 'version 2 queued');
    idle = true;
    pi.dropPending({ ctx });
    assert.equal(ctx.notices.length, 2);
    assert.match(ctx.notices[1].text, /succeeded/);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

test('message_end ignores mismatched or malformed messages and writes delivered once on duplicate events', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi({ mode: 'queue' });
  const ctx = createFakeCtx({
    sessionId: 'sess_filter',
    sessionFile: null,
    cwd: temp.home,
    isIdle: () => false,
    hasPendingMessages: () => pi.pending.length > 0,
  });

  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_filter' });
    const otherWorkflowId = seedRunningWorkflow(store, { sessionId: 'sess_filter' });
    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await intervals.waitTicks(0, 2);

    settleWorkflow(store, workflowId, { status: 'succeeded', summary: 'Filter test.' });
    await waitFor(() => pi.messages.length === 1, 2000, 'followUp queued');

    for (const badMessage of [
      null,
      undefined,
      { role: 'assistant', customType: 'orca-workflow-result', details: { workflowId, version: 1 } },
      { role: 'custom', customType: 'other-type', details: { workflowId, version: 1 } },
      { role: 'custom', customType: 'orca-workflow-result' },
      { role: 'custom', customType: 'orca-workflow-result', details: null },
      { role: 'custom', customType: 'orca-workflow-result', details: 'bad' },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId, version: 2 } },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId, version: '1' } },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId, version: 0 } },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId: otherWorkflowId, version: 1 } },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId: '../invalid', version: 1 } },
      { role: 'custom', customType: 'orca-workflow-result', details: { workflowId: '', version: 1 } },
    ]) {
      assert.doesNotThrow(() => pi.emitMessageEnd(badMessage, ctx));
    }

    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent'],
    );
    assert.deepEqual(store.readDeliveryReceipts(otherWorkflowId).receipts, []);

    const validMessage = {
      role: 'custom',
      customType: 'orca-workflow-result',
      content: 'ok',
      display: true,
      details: { workflowId, version: 1 },
    };
    pi.emitMessageEnd(validMessage, ctx);
    pi.emitMessageEnd(validMessage, ctx);

    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((r) => r.state),
      ['intent', 'delivered'],
    );
    assert.ok(pi.messageEndReturns.every((value) => value === undefined));
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

async function stopAndWaitOwnership(store, workflowId) {
  if (!workflowId) {
    return;
  }
  try {
    if (store.readOwnership(workflowId) !== null) {
      const snap = store.readSnapshot(workflowId);
      store.appendControlRequest(workflowId, {
        requestId: `req_cleanup_${Date.now()}`,
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: snap?.lastSeq ?? 0,
        params: {},
      });
    }
  } catch {
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && store.readOwnership(workflowId) !== null) {
    await sleep(30);
  }
}

function makeFastFailOrcaEnv(baseEnv, handle, runId) {
  const script = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(1);
const key = args.slice(0, 2).join(' ');
if (key === 'agent installed') {
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: [{ id: 'antigravity', name: 'Antigravity', default: true }] } }));
} else if (key === 'terminal create') {
  const cmd = args[args.indexOf('--command') + 1];
  const m = cmd.match(/(\\S+)\\s+--home\\s+(?:"([^"]+)"|'([^']+)')/);
  const wfDir = path.join(m[2] ?? m[3], 'workflows', m[1]);
  const snapPath = path.join(wfDir, 'snapshot.json');
  const resPath = path.join(wfDir, 'result-1.json');
  const launcher = "require('node:child_process').spawn(process.argv[1], { shell: true, stdio: 'ignore', windowsHide: true }).on('exit', (c) => process.exit(c ?? 0));";
  const child = spawn(process.execPath, ['-e', launcher, cmd], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ORCA_TERMINAL_HANDLE: ${JSON.stringify(handle)} },
  });
  child.unref();
  const deadline = Date.now() + 10000;
  const poll = () => {
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      if (snap.status === 'failed' && fs.existsSync(resPath)) {
        process.stdout.write(JSON.stringify({ ok: true, result: { terminal: { handle: ${JSON.stringify(handle)} } } }));
        return;
      }
    } catch {}
    if (Date.now() >= deadline) {
      process.stderr.write('timed out waiting for fast fail snapshot');
      process.exit(1);
    }
    setTimeout(poll, 20);
  };
  poll();
} else if (key === 'orchestration run-create' || key === 'orchestration run-current') {
  process.stdout.write(JSON.stringify({ ok: true, result: { runId: ${JSON.stringify(runId)} } }));
} else if (key === 'terminal close') {
  process.stdout.write(JSON.stringify({ ok: true, result: {} }));
} else {
  process.exit(64);
}
`;
  return {
    ...baseEnv,
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, '-e', script]),
  };
}

test('OrcaWorkflow delivers failure result as followUp when gated step fails fast with runId', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const otherPlatform = process.platform === 'win32' ? 'unix' : 'windows';
  const orcaEnv = makeFastFailOrcaEnv(
    { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_submitter_pi_fast_fail' },
    'term_coord_pi_fast_fail',
    'run_pi_fast_fail',
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_pi_fast_fail',
    sessionFile: '/tmp/sess_pi_fast_fail.jsonl',
    cwd: workspace,
  });
  const store = createStore(temp.home);

  try {
    createOrcaWorkflowExtension({ env: orcaEnv, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);

    const tool = pi.tools.get('OrcaWorkflow');
    const response = await tool.execute(
      'call_fast_fail',
      {
        plan: {
          version: 1,
          title: 'Run gate check',
          steps: [
            {
              id: 'gated',
              title: 'Run gate',
              agent: 'antigravity',
              task: 'Run gate.',
              access: 'read',
              accept: 'report',
              gate: { command: { [otherPlatform]: 'echo ok' } },
            },
          ],
        },
      },
      undefined,
      undefined,
      ctx,
    );

    const workflowId = response.details.workflowId;
    assert.equal(response.details.status, 'failed');
    assert.equal(response.details.runId, 'run_pi_fast_fail');

    await waitFor(() => pi.messages.length === 1, 5000, 'fast-fail followUp delivery');
    assert.equal(pi.messages[0].options.deliverAs, 'followUp');
    assert.match(pi.messages[0].message.content, /failed/i);
    assert.match(pi.messages[0].message.content, /has no command for/i);
    await waitFor(
      () => store.readDeliveryReceipts(workflowId).receipts.length === 2,
      5000,
      'fast-fail delivery receipts',
    );
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    for (const item of store.listWorkflows()) {
      await stopAndWaitOwnership(store, item.workflowId);
    }
    temp.cleanup();
  }
});

test('OrcaAgent does not warn as running on definite terminal create rejection', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: {
          ok: false,
          error: {
            code: 'worktree_not_found',
            message: 'Worktree does not exist.',
          },
        },
        exitCode: 1,
      },
    ],
    { env: temp.env },
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_pi_reject_create',
    sessionFile: null,
    cwd: workspace,
  });
  const intervals = trackIntervals();
  const store = createStore(temp.home);

  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    const tool = pi.tools.get('OrcaAgent');

    await assert.rejects(
      () => tool.execute('call_reject', { agent: 'antigravity', title: 'Read files', task: 'Read.' }, undefined, undefined, ctx),
      (error) => {
        assert.match(error.message, /^COORDINATOR_START_FAILED:/);
        assert.match(error.message, /Worktree does not exist\./);
        assert.doesNotMatch(error.message, /may still be running/i);
        return true;
      },
    );

    const [wf] = store.listWorkflows();
    assert.ok(wf);
    assert.equal(store.readSnapshot(wf.workflowId).status, 'failed');
    await intervals.waitTicks(0, 3);
    assert.equal(pi.messages.length, 0);
    assert.equal(ctx.statuses.length, 0);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    fake.cleanup();
    temp.cleanup();
  }
});

test('OrcaAgent watches workflow and warns not to resubmit when terminal create outcome is ambiguous', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: 'unreadable{{{',
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_pi_ambiguous_create',
    sessionFile: null,
    cwd: workspace,
  });
  const store = createStore(temp.home);

  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 40 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    const tool = pi.tools.get('OrcaAgent');

    let thrown = null;
    await assert.rejects(
      () => tool.execute('call_ambig', { agent: 'antigravity', title: 'Read files', task: 'Read.' }, undefined, undefined, ctx),
      (error) => {
        thrown = error;
        assert.match(error.message, /^COORDINATOR_START_FAILED:/);
        assert.match(error.message, /may still be running/i);
        assert.match(error.message, /must not be resubmitted/i);
        return true;
      },
    );

    const [wf] = store.listWorkflows();
    assert.ok(wf);
    assert.ok(thrown.message.includes(`${CLI} status ${wf.workflowId} --json`));
    assert.equal(store.readSnapshot(wf.workflowId).status, 'starting');

    store.writeResult(wf.workflowId, {
      status: 'succeeded',
      steps: { task: { status: 'accepted', verdict: 'passed', reasons: [], summary: 'Late settle.', evidence: [] } },
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });
    store.writeSnapshot(wf.workflowId, {
      status: 'succeeded',
      runId: 'run_late_ambig',
      coordinatorTerminal: 'term_late_ambig',
      lastSeq: 2,
      steps: {
        task: { status: 'accepted', attempt: 1, dispatchId: 'ctx_1', taskId: 't_1', reason: null },
      },
    });

    await waitFor(() => pi.messages.length === 1, 3000, 'late ambiguous result delivered');
    assert.match(pi.messages[0].message.content, /Late settle\./);
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    fake.cleanup();
    temp.cleanup();
  }
});

test('OrcaAgent watches workflow on COORDINATOR_NOT_READY and delivers result when coordinator becomes ready late', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const gateFile = path.join(temp.home, 'release-run-create.flag');
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: 'term_coord_late_ready' },
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_late_ready' } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-create'],
        waitForFile: gateFile,
        waitForFileTimeoutMs: 15000,
        stdout: { ok: true, result: { runId: 'run_late_ready' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_late_ready' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_late_ready',
            taskId: 'task_late_ready',
            runId: 'run_late_ready',
            state: 'ready',
            agent: 'antigravity',
            mode: 'terminal',
            terminal: 'term_worker_late_ready',
            workspace: 'ws_1::ws',
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        delayMs: 100,
        stdout: {
          ok: true,
          result: {
            messages: [
              {
                id: 'msg_late_ready',
                type: 'worker_done',
                subject: 'Done',
                body: JSON.stringify({
                  summary: 'Finished after late ready.',
                  evidence: ['README.md:1'],
                  checks: [],
                  blockers: [],
                }),
                payload: {
                  taskId: 'task_late_ready',
                  dispatchId: 'ctx_late_ready',
                  outcome: 'succeeded',
                  filesModified: [],
                },
              },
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
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_submitter_late_ready' } },
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_pi_late_ready',
    sessionFile: '/tmp/sess_pi_late_ready.jsonl',
    cwd: workspace,
  });
  const store = createStore(temp.home);

  try {
    createOrcaWorkflowExtension({
      env: fake.env,
      home: temp.home,
      pollMs: 40,
      readyTimeoutMs: 350,
    })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    const tool = pi.tools.get('OrcaAgent');

    let thrown = null;
    await assert.rejects(
      () => tool.execute('call_late', { agent: 'antigravity', title: 'Read late', task: 'Read late.' }, undefined, undefined, ctx),
      (error) => {
        thrown = error;
        assert.match(error.message, /^COORDINATOR_NOT_READY:/);
        assert.match(error.message, /may still be running/i);
        assert.match(error.message, /must not be resubmitted/i);
        return true;
      },
    );

    const [wf] = store.listWorkflows();
    assert.ok(wf);
    assert.ok(thrown.message.includes(`${CLI} status ${wf.workflowId} --json`));
    assert.equal(
      fake.readCalls().some((call) => call.argv[0] === 'terminal' && call.argv[1] === 'close'),
      false,
    );

    fs.writeFileSync(gateFile, 'go\n', 'utf8');

    await waitFor(() => pi.messages.length === 1, 15000, 'late ready result delivered');
    assert.equal(pi.messages[0].options.deliverAs, 'followUp');
    assert.match(pi.messages[0].message.content, /Finished after late ready\./);
    await waitFor(
      () => store.readDeliveryReceipts(wf.workflowId).receipts.length === 2,
      5000,
      'late ready delivery receipts',
    );
    await waitFor(() => store.readOwnership(wf.workflowId) === null, 5000, 'late coordinator exited');
  } finally {
    try {
      fs.writeFileSync(gateFile, 'go\n', 'utf8');
    } catch {
    }
    pi.handlers.get('session_shutdown')?.({}, ctx);
    for (const item of store.listWorkflows()) {
      await stopAndWaitOwnership(store, item.workflowId);
    }
    fake.cleanup();
    temp.cleanup();
  }
});

test('reload-settled workflow notifies once for v1 and delivers CLI retry v2 once on message_end', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi({ mode: 'queue' });
  const ctx = createFakeCtx({
    sessionId: 'sess_reload_cli_retry',
    sessionFile: null,
    cwd: temp.home,
  });
  const intervals = trackIntervals();

  try {
    const workflowId = seedSettledWorkflow(store, {
      sessionId: 'sess_reload_cli_retry',
      status: 'failed',
    });

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 25 })(pi);
    pi.handlers.get('session_start')({ reason: 'reload' }, ctx);
    await waitFor(() => ctx.notices.length === 1, 2000, 'v1 retrieval notice');
    assert.equal(ctx.statuses.length, 0);
    assert.equal(pi.messages.length, 0);

    settleWorkflow(store, workflowId, {
      status: 'succeeded',
      summary: 'Retried after reload.',
      lastSeq: 2,
    });

    await waitFor(() => pi.messages.length === 1, 2000, 'v2 queued after reload CLI retry');
    assert.deepEqual(pi.messages[0].message.details, {
      workflowId,
      version: 2,
      title: 'Read docs',
      status: 'succeeded',
      steps: [{ title: 'Read docs', verdict: 'passed', summary: 'Retried after reload.' }],
    });
    assert.match(pi.messages[0].message.content, /Retried after reload\./);
    assert.equal(ctx.statuses.length, 0);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((entry) => [entry.version, entry.state]),
      [[2, 'intent']],
    );

    pi.deliverNext(ctx);
    const ticksAfterV2 = intervals.currentCount(0);
    await intervals.waitTicks(0, ticksAfterV2 + 8);
    assert.equal(pi.messages.length, 1);
    assert.equal(ctx.notices.length, 1);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((entry) => [entry.version, entry.state]),
      [
        [2, 'intent'],
        [2, 'delivered'],
      ],
    );
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});

function setupInlineList(t, { sessionId = 'sess_list', seed = true, mode = 'tui', withWidget = true, extension = {} } = {}) {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const commands = new Map();
  pi.registerCommand = (name, command) => commands.set(name, command);
  const world = {
    temp, store, pi, widgetCalls: [], widget: null, dialogs: [], switched: [], submitted: [], renders: 0,
    tui: { terminal: { rows: 30 }, inputListeners: new Set(), focusedComponent: null, requestRender() { world.renders += 1; } },
    editorText: '',
  };
  const theme = { fg: (_color, text) => text };
  world.makeCtx = (id = sessionId) => {
    const ctx = createFakeCtx({ sessionId: id, sessionFile: null, cwd: temp.home });
    ctx.mode = mode;
    ctx.ui.getEditorText = () => world.editorText;
    ctx.ui.onTerminalInput = (listener) => {
      world.tui.inputListeners.add(listener);
      return () => world.tui.inputListeners.delete(listener);
    };
    if (withWidget) {
      ctx.ui.setWidget = (key, factory, options) => {
        world.widgetCalls.push({ key, shown: factory !== undefined, options });
        world.widget = factory ? factory(world.tui, theme) : null;
      };
    }
    ctx.ui.custom = (factory, options) => new Promise((resolve) => {
      const dialog = { options, open: true, widgetWhileOpen: world.widget };
      world.dialogs.push(dialog);
      dialog.component = factory(world.tui, theme, null, (value) => {
        dialog.open = false;
        resolve(value);
      });
    });
    return ctx;
  };
  world.seed = (id = sessionId, title = 'Read docs') => {
    const workflowId = newWorkflowId();
    store.initWorkflow(workflowId, {
      plan: buildAgentPlan({ agent: 'antigravity', title, task: 'Read docs.' }),
      source: {
        submittedAt: new Date().toISOString(), workspaceRoot: temp.home, submitterTerminal: null,
        host: 'pi', origin: { sessionId: id, sessionFile: null },
      },
    });
    world.write(workflowId, 'running', 'running');
    return workflowId;
  };
  world.write = (workflowId, status, stepStatus) => store.writeSnapshot(workflowId, {
    status, runId: 'run_list1', coordinatorTerminal: 'term_coord_list1', paused: false,
    steps: { task: { status: stepStatus, attempt: 1, dispatchId: 'ctx_list1', taskId: 'task_list1', terminal: 'term_list1', window: 'open' } },
  });
  world.workflowId = seed ? world.seed() : null;
  world.ctx = world.makeCtx();
  createOrcaWorkflowExtension({
    env: temp.env,
    home: temp.home,
    pollMs: 20,
    orca: { terminalSwitch: async (params) => { world.switched.push(params); } },
    submitControlFn: async (args) => {
      world.submitted.push(args);
      return { requestId: 'req_list1', expectedAttempt: args.expectedAttempt, coordinatorLive: true };
    },
    ...extension,
  })(pi);
  world.start = (ctx = world.ctx) => pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
  world.command = () => commands.get('orca-workflow').handler('', world.ctx);
  world.key = (data) => {
    for (const listener of world.tui.inputListeners) {
      const result = listener(data);
      if (result?.consume) return 'consumed';
      data = result?.data ?? data;
    }
    return data;
  };
  world.click = (y) => ['press', 'click'].map((type) => world.widget.handleMouse({ type, y, button: 'left' }));
  t.after(() => {
    pi.handlers.get('session_shutdown')({}, world.ctx);
    for (const dialog of world.dialogs) dialog.component.dispose();
    temp.cleanup();
  });
  return world;
}

test('live workflows show one widget below the editor instead of the footer status', async (t) => {
  const world = setupInlineList(t);
  world.start();
  assert.deepEqual(world.widgetCalls, [{ key: 'orca-workflow', shown: true, options: { placement: 'belowEditor' } }]);
  const [row] = world.widget.render(80);
  assert.deepEqual(world.widget.render(80), [row]);
  assert.match(row, /^● Read docs ▱{20} 0\/1 agents · Stage 1 \(1\/1\)/);
  world.write(world.workflowId, 'running', 'waiting_human');
  await waitFor(() => world.renders > 0, 2000, 'widget redraw');
  assert.match(world.widget.render(80)[0], /Stage 1 \(1\/1\) · reply/);
  assert.equal(world.widgetCalls.length, 1);
  assert.deepEqual(world.ctx.statuses, []);
});

test('widget appears on the next tick for a new workflow and stays away with nothing live', async (t) => {
  const world = setupInlineList(t, { seed: false });
  world.start();
  await sleep(60);
  assert.deepEqual(world.widgetCalls, []);
  world.seed('sess_list', 'Fresh work');
  await waitFor(() => world.widget !== null, 2000, 'widget shown');
  assert.match(world.widget.render(80)[0], /^● Fresh work/);
});

test('widget is cleared once settled rows expire', async (t) => {
  const world = setupInlineList(t);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  world.start();
  world.write(world.workflowId, 'cancelled', 'cancelled');
  await waitFor(() => world.widget.render(80)[0].startsWith('–'), 2000, 'settled row');
  Date.now = () => realNow() + 11_000;
  for (let i = 0; i < 100 && world.widget !== null; i += 1) await sleep(20);
  assert.equal(world.widget, null);
  assert.equal(world.widgetCalls.at(-1).shown, false);
});

test('session change and shutdown clear the widget and stop its updates', async (t) => {
  const world = setupInlineList(t);
  world.start();
  world.start(world.makeCtx('sess_empty'));
  assert.equal(world.widget, null);
  await sleep(60);
  assert.equal(world.widgetCalls.length, 2);
  world.start();
  assert.notEqual(world.widget, null);
  world.pi.handlers.get('session_shutdown')({}, world.ctx);
  assert.equal(world.widget, null);
  const calls = world.widgetCalls.length;
  await sleep(60);
  assert.equal(world.widgetCalls.length, calls);
});

for (const [name, options] of [
  ['RPC mode', { mode: 'rpc' }],
  ['a TUI without setWidget', { withWidget: false }],
]) {
  test(name + ' keeps the footer status and shows no widget', async (t) => {
    const world = setupInlineList(t, options);
    world.start();
    await waitFor(() => world.ctx.statuses.length > 0, 2000, 'footer status');
    assert.deepEqual(world.widgetCalls, []);
  });
}

test('a widget failure does not stop result delivery', async (t) => {
  const world = setupInlineList(t);
  world.ctx.ui.setWidget = () => { throw new Error('widget failed'); };
  world.start();
  await sleep(60);
  world.store.writeResult(world.workflowId, {
    status: 'succeeded',
    steps: { task: { status: 'accepted', verdict: 'passed', reasons: [], summary: 'Done.', evidence: ['a:1'] } },
    reasons: [], pendingCleanup: [], deliveries: [],
  });
  world.write(world.workflowId, 'succeeded', 'accepted');
  await waitFor(() => world.pi.messages.length === 1, 2000, 'result delivered');
});

test('widget clicks pass through while a dialog owns focus', (t) => {
  const world = setupInlineList(t);
  world.start();
  world.widget.render(80);
  world.tui.focusedComponent = { handleInput() {} };
  assert.deepEqual(world.click(0), [undefined, undefined]);
  assert.deepEqual(world.dialogs, []);
});

test('clicking a workflow opens its inspector and ignores the widget meanwhile', async (t) => {
  const world = setupInlineList(t);
  world.seed('sess_other', 'Other work');
  world.start();
  const widget = world.widget;
  widget.render(80);
  world.click(0);
  assert.equal(world.dialogs.length, 1);
  const { component, options } = world.dialogs[0];
  assert.equal(options.overlay, true);
  const text = component.render(120).join('\n');
  assert.match(text, /Read docs/);
  assert.match(text, /Phases.*Stage 1 · 1 agent/);
  assert.doesNotMatch(text, /Other work|term_list1|ctx_list1/);
  assert.equal(widget.handleMouse({ type: 'press', y: 0, button: 'left' }), undefined);
  assert.equal(world.widget, null);
  component.handleInput('\x1b');
  await waitFor(() => world.widget !== null, 2000, 'widget restored');
});

test('Down gives FleetList first refusal, including when FleetList registers after Orca', async (t) => {
  const world = setupInlineList(t);
  const down = '\x1b[B';
  let fleetVisible = true;
  let fleetCalls = 0;
  const fleet = (data) => {
    fleetCalls += 1;
    if (fleetVisible && data === down) return { consume: true };
    return undefined;
  };
  const unsubscribe = world.ctx.ui.onTerminalInput(fleet);
  world.start();
  await waitFor(() => world.tui.inputListeners.size === 2, 2000, 'keyboard listener');
  assert.equal(world.key(down), 'consumed');
  assert.doesNotMatch(world.widget.render(80)[0], /^›/);
  unsubscribe();
  world.ctx.ui.onTerminalInput(fleet);
  assert.equal(world.key(down), 'consumed');
  assert.equal(fleetCalls, 2);
  assert.doesNotMatch(world.widget.render(80)[0], /^›/);

  fleetVisible = false;
  world.editorText = 'draft';
  assert.equal(world.key(down), down);
  world.editorText = '';
  world.tui.focusedComponent = { handleInput() {} };
  assert.equal(world.key(down), down);
  world.tui.focusedComponent = null;
  assert.equal(world.key(down), 'consumed');
  assert.match(world.widget.render(80)[0], /^›/);
  assert.equal(world.key('\x1b'), 'consumed');
  assert.doesNotMatch(world.widget.render(80)[0], /^›/);
});

test('no live rows let Down, Enter and Esc reach the editor', async (t) => {
  const world = setupInlineList(t, { seed: false });
  world.start();
  await waitFor(() => world.tui.inputListeners.size === 1, 2000, 'keyboard listener');
  for (const key of ['\x1b[B', '\r', '\x1b']) assert.equal(world.key(key), key);
  assert.equal(world.dialogs.length, 0);
});

test('keyboard selects a workflow, opens its inspector and m opens management', async (t) => {
  const world = setupInlineList(t);
  world.seed('sess_list', 'Second workflow');
  world.start();
  await waitFor(() => world.tui.inputListeners.size === 1, 2000, 'keyboard listener');
  assert.equal(world.key('\x1b[B'), 'consumed');
  const first = world.widget.render(100).find((line) => line.startsWith('›'));
  assert.equal(world.key('\x1b[B'), 'consumed');
  const second = world.widget.render(100).find((line) => line.startsWith('›'));
  assert.notEqual(first, second);
  assert.equal(world.key('\x1b[A'), 'consumed');
  assert.equal(world.widget.render(100).find((line) => line.startsWith('›')), first);
  assert.equal(world.key('\r'), 'consumed');
  const [inspector] = world.dialogs;
  assert.equal(inspector.options.overlay, true);
  const [title] = inspector.component.render(100);
  assert.ok(first.includes(title));
  inspector.component.handleInput('\x1b[C');
  inspector.component.handleInput('\r');
  assert.deepEqual(world.switched, [{ terminal: 'term_list1' }]);
  inspector.component.handleInput('m');
  await waitFor(() => world.dialogs.length === 2, 2000, 'management screen');
  assert.equal(inspector.open, false);
  const management = world.dialogs[1].component;
  assert.match(management.render(100).join('\n'), /Up\/Down move/);
  management.handleInput('\x1b');
  management.handleInput('\x1b');
});

test('/orca-workflow focuses the list in the editor place and Escape restores the widget', async (t) => {
  const world = setupInlineList(t);
  world.start();
  const done = world.command();
  const [dialog] = world.dialogs;
  assert.equal(dialog.options?.overlay ?? false, false);
  assert.equal(dialog.widgetWhileOpen, null);
  assert.match(dialog.component.render(80)[0], /^> Read docs {2}running/);
  await sleep(60);
  assert.equal(world.widget, null);
  dialog.component.handleInput('\x1b');
  await done;
  assert.equal(dialog.open, false);
  assert.equal(world.dialogs.length, 1);
  assert.notEqual(world.widget, null);
});

test('/orca-workflow stops one subagent after confirmation', async (t) => {
  const world = setupInlineList(t);
  world.start();
  const done = world.command();
  const { component } = world.dialogs[0];
  component.handleInput('\x1b[B');
  component.handleInput('x');
  assert.deepEqual(world.submitted, []);
  component.handleInput('y');
  await waitFor(() => world.submitted.length === 1, 2000, 'stop sent');
  const { action, workflowId, stepId, expectedAttempt } = world.submitted[0];
  assert.deepEqual({ action, workflowId, stepId, expectedAttempt }, {
    action: 'skip', workflowId: world.workflowId, stepId: 'task', expectedAttempt: 1,
  });
  assert.match(component.render(80)[1], /stopping/);
  component.handleInput('\x1b');
  await done;
});

test('choosing a workflow in the focused list closes it and opens that workflow', async (t) => {
  const world = setupInlineList(t);
  world.start();
  const done = world.command();
  world.dialogs[0].component.handleInput('\r');
  await waitFor(() => world.dialogs.length === 2, 2000, 'management screen');
  assert.equal(world.dialogs[0].open, false);
  assert.equal(world.dialogs[1].widgetWhileOpen, null);
  const { component } = world.dialogs[1];
  assert.match(component.render(120).join('\n'), /running/);
  component.handleInput('\x1b');
  component.handleInput('\x1b');
  await done;
  assert.notEqual(world.widget, null);
});

test('session shutdown closes an open focused list without opening anything else', async (t) => {
  const world = setupInlineList(t);
  world.start();
  const done = world.command();
  world.pi.handlers.get('session_shutdown')({}, world.ctx);
  await done;
  assert.equal(world.dialogs[0].open, false);
  assert.equal(world.dialogs.length, 1);
  assert.equal(world.widget, null);
});

test('/orca-workflow outside TUI mode keeps the notice', async (t) => {
  const world = setupInlineList(t, { mode: 'rpc' });
  await world.command();
  assert.equal(world.dialogs.length, 0);
  assert.match(world.ctx.notices[0].text, /requires interactive TUI mode/);
});

test('polling ticks cache workflow title and do not re-read plan.json on every tick', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_no_reread_plan',
    sessionFile: null,
    cwd: temp.home,
  });
  const realReadFileSync = fs.readFileSync;
  let planReadCount = 0;
  const intervals = trackIntervals();
  try {
    const workflowId = seedRunningWorkflow(store, { sessionId: 'sess_no_reread_plan' });
    const planSuffix = path.join(workflowId, 'plan.json');
    fs.readFileSync = (filePath, ...args) => {
      if (typeof filePath === 'string' && filePath.endsWith(planSuffix)) {
        planReadCount += 1;
      }
      return realReadFileSync(filePath, ...args);
    };

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 25 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    const readsAtStart = planReadCount;
    assert.equal(readsAtStart, 1);

    await intervals.waitTicks(0, 5);
    assert.equal(planReadCount, readsAtStart);
    assert.ok(ctx.statuses.some((entry) => typeof entry.text === 'string' && entry.text.includes('Check files')));
    assert.equal(ctx.statuses.some((entry) => typeof entry.text === 'string' && entry.text.includes(workflowId)), false);
  } finally {
    fs.readFileSync = realReadFileSync;
    pi.handlers.get('session_shutdown')?.({}, ctx);
    intervals.restore();
    temp.cleanup();
  }
});
