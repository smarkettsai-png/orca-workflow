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

function createFakePi() {
  const tools = new Map();
  const handlers = new Map();
  const messages = [];
  return {
    tools,
    handlers,
    messages,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };
}

function createFakeCtx({ sessionId, sessionFile, cwd }) {
  const statuses = [];
  const notices = [];
  return {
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
    plan: buildAgentPlan({ agent: 'antigravity', task: 'Read docs.' }),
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
      { agent: 'antigravity', task: 'Read README and summarize.' },
      undefined,
      undefined,
      ctx1,
    );

    const workflowId = response.details.workflowId;
    assert.equal(typeof workflowId, 'string');
    assert.ok(workflowId.length > 0);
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
    assert.deepEqual(delivered.message.details, { workflowId, version: 1 });
    assert.match(delivered.message.content, new RegExp(workflowId));
    assert.match(delivered.message.content, /succeeded/);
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
    assert.ok(ctx.notices[0].text.includes(`${CLI} result ${workflowId} --json`));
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
      `orca-workflow ${workflowId} settled (failed); retrieve with: ${CLI} result ${workflowId} --json`,
    );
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
      plan: buildAgentPlan({ agent: 'antigravity', task: 'Read files.' }),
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
          { agent: 'antigravity', task: 'Inspect code.' },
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
