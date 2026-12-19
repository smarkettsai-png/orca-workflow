import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOrcaWorkflowExtension, formatWorkflowStatusLine, summarizeSnapshot } from '../src/pi/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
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

function createFakePi() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const messages = [];
  return {
    tools,
    commands,
    handlers,
    messages,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };
}

function createFakeCtx({ sessionId, sessionFile = null, cwd }) {
  const statuses = [];
  const notices = [];
  return {
    mode: 'tui',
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

function buildTwoStepRules({ coordinatorHandle, runId }) {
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
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_step_1',
          taskId: 'task_step_1',
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: 'term_step_1',
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-start'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_step_2',
          taskId: 'task_step_2',
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: 'term_step_2',
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      delayMs: 250,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_step_1',
              type: 'worker_done',
              subject: 'Step 1 done',
              body: JSON.stringify({
                summary: 'First step report.',
                evidence: ['README.md:1'],
                checks: [],
                blockers: [],
              }),
              payload: {
                taskId: 'task_step_1',
                dispatchId: 'ctx_step_1',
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
      match: ['orchestration', 'check'],
      delayMs: 250,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_step_2',
              type: 'worker_done',
              subject: 'Step 2 done',
              body: JSON.stringify({
                summary: 'Second step report.',
                evidence: ['package.json:1'],
                checks: [],
                blockers: [],
              }),
              payload: {
                taskId: 'task_step_2',
                dispatchId: 'ctx_step_2',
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

test('OrcaWorkflow submits a two-step plan, shows progress counts, and delivers result once', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const submitterEnv = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_submitter_wf',
  };
  const fake = makeFakeOrca(
    buildTwoStepRules({ coordinatorHandle: 'term_coord_wf', runId: 'run_wf_two' }),
    { env: submitterEnv },
  );
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_wf_two',
    sessionFile: '/tmp/sess_wf_two.jsonl',
    cwd: workspace,
  });

  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 50 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);

    const tool = pi.tools.get('OrcaWorkflow');
    assert.ok(tool);
    assert.match(tool.description, /paths/i);
    assert.match(tool.description, /review/i);
    assert.match(tool.description, /follow-up/i);
    assert.match(tool.description, /never poll/i);

    const response = await tool.execute(
      'call_wf_1',
      {
        plan: {
          version: 1,
          maxParallel: 1,
          steps: [
            {
              id: 'first',
              agent: 'antigravity',
              task: 'Read README.',
              access: 'read',
              accept: 'report',
            },
            {
              id: 'second',
              agent: 'antigravity',
              dependsOn: ['first'],
              task: 'Summarize findings.',
              access: 'read',
              accept: 'report',
            },
          ],
        },
      },
      undefined,
      undefined,
      ctx,
    );

    const workflowId = response.details.workflowId;
    assert.equal(response.details.stepCount, 2);
    assert.ok(response.content[0].text.includes(workflowId));
    assert.ok(response.content[0].text.includes('2 step(s)'));
    assert.ok(response.content[0].text.includes(`${CLI} status ${workflowId} --json`));

    await waitFor(() => pi.messages.length === 1, 20000, 'single two-step followUp delivery');
    await sleep(150);

    assert.equal(pi.messages.length, 1);
    const delivered = pi.messages[0];
    assert.equal(delivered.options.deliverAs, 'followUp');
    assert.equal(delivered.options.triggerTurn, true);
    assert.deepEqual(delivered.message.details, { workflowId, version: 1 });
    assert.match(delivered.message.content, /step first: passed/);
    assert.match(delivered.message.content, /step second: passed/);

    const statusKey = `orca-workflow:${workflowId}`;
    const updates = ctx.statuses.filter((entry) => entry.key === statusKey);
    assert.ok(updates.some((entry) => typeof entry.text === 'string' && /\/2 完成/.test(entry.text)));
    assert.equal(updates[updates.length - 1].text, undefined);

    const store = createStore(temp.home);
    assert.deepEqual(
      store.readDeliveryReceipts(workflowId).receipts.map((entry) => entry.state),
      ['intent', 'delivered'],
    );
    await waitFor(() => store.readOwnership(workflowId) === null, 5000, 'ownership release');
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    fake.cleanup();
    temp.cleanup();
  }
});

test('OrcaWorkflow returns submitWorkflow error for invalid plan and starts nothing', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const fake = makeFakeOrca([], { env: temp.env });
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_invalid_plan',
    cwd: workspace,
  });

  try {
    createOrcaWorkflowExtension({ env: fake.env, home: temp.home, pollMs: 50 })(pi);
    const tool = pi.tools.get('OrcaWorkflow');

    await assert.rejects(
      () =>
        tool.execute(
          'call_bad_plan',
          {
            plan: {
              version: 1,
              steps: [
                {
                  id: 'write_bad',
                  agent: 'antigravity',
                  task: 'Write without paths.',
                  access: 'write',
                  accept: 'report',
                },
              ],
            },
          },
          undefined,
          undefined,
          ctx,
        ),
      (error) => {
        assert.equal(error.message.startsWith('PLAN_INVALID: '), true);
        return true;
      },
    );

    assert.equal(fake.readCalls().length, 0);
    const store = createStore(temp.home);
    assert.deepEqual(store.listWorkflows(), []);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('progress status refreshes only when snapshot lastSeq changes and lists pending human items', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const pi = createFakePi();
  const ctx = createFakeCtx({
    sessionId: 'sess_seq',
    cwd: temp.home,
  });

  try {
    const workflowId = newWorkflowId();
    store.initWorkflow(workflowId, {
      plan: {
        version: 1,
        maxParallel: 2,
        order: ['a', 'b', 'c'],
        steps: [
          { id: 'a', agent: 'antigravity', task: 'Step a', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
          { id: 'b', agent: 'antigravity', task: 'Step b', access: 'read', accept: 'review', dependsOn: [], paths: [], requiredChecks: [] },
          { id: 'c', agent: 'antigravity', task: 'Step c', access: 'read', accept: 'report', dependsOn: [], paths: [], requiredChecks: [] },
        ],
      },
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: temp.home,
        submitterTerminal: null,
        host: 'pi',
        origin: { sessionId: 'sess_seq', sessionFile: null },
      },
    });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId: 'run_seq',
      coordinatorTerminal: 'term_seq',
      lastSeq: 1,
      steps: {
        a: { status: 'accepted', attempt: 1, dispatchId: 'd1', taskId: 't1', reason: null },
        b: { status: 'waiting_human', attempt: 1, dispatchId: 'd2', taskId: 't2', reason: 'Need input', question: { messageId: 'm1', text: 'Proceed?' } },
        c: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'd3', taskId: 't3', reason: null },
      },
    });

    const line = formatWorkflowStatusLine(workflowId, store.readSnapshot(workflowId));
    assert.ok(line.includes('1/3 完成'));
    assert.ok(line.includes('b(question)'));
    assert.ok(line.includes('c(review)'));

    const summary = summarizeSnapshot(store.readSnapshot(workflowId));
    assert.equal(summary.accepted, 1);
    assert.equal(summary.waitingHuman, 1);
    assert.equal(summary.awaitingAcceptance, 1);
    assert.equal(summary.pendingHuman, 2);

    createOrcaWorkflowExtension({ env: temp.env, home: temp.home, pollMs: 30 })(pi);
    pi.handlers.get('session_start')({ reason: 'startup' }, ctx);
    await sleep(160);

    const statusKey = `orca-workflow:${workflowId}`;
    assert.equal(ctx.statuses.filter((entry) => entry.key === statusKey).length, 1);

    store.writeSnapshot(workflowId, {
      status: 'waiting',
      runId: 'run_seq',
      coordinatorTerminal: 'term_seq',
      lastSeq: 2,
      steps: {
        a: { status: 'accepted', attempt: 1, dispatchId: 'd1', taskId: 't1', reason: null },
        b: { status: 'waiting_human', attempt: 1, dispatchId: 'd2', taskId: 't2', reason: 'Need input', question: { messageId: 'm1', text: 'Proceed?' } },
        c: { status: 'accepted', attempt: 1, dispatchId: 'd3', taskId: 't3', reason: null },
      },
    });

    await waitFor(
      () => ctx.statuses.filter((entry) => entry.key === statusKey).length === 2,
      2000,
      'status refresh on lastSeq increment',
    );
    assert.ok(ctx.statuses[1].text.includes('2/3 完成'));
  } finally {
    pi.handlers.get('session_shutdown')?.({}, ctx);
    temp.cleanup();
  }
});

test('package.json pi field lists extension and skill and SKILL.md exists', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.pi.extensions, ['./extensions/orca-workflow.js']);
  assert.deepEqual(pkg.pi.skills, ['./skills/orca-workflow']);

  const skillPath = path.join(REPO_ROOT, 'skills', 'orca-workflow', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true);
  const content = fs.readFileSync(skillPath, 'utf8');
  assert.match(content, /^---\r?\nname: orca-workflow\r?\n/);
  assert.match(content, /OrcaWorkflow/);
  assert.match(content, /OrcaAgent/);
  assert.match(content, /dependsOn/);
  assert.match(content, /maxParallel/);
  assert.match(content, /access/);
  assert.match(content, /paths/);
  assert.match(content, /report/);
  assert.match(content, /review/);
  assert.match(content, /follow-up/);
  assert.match(content, /retry/);
  assert.match(content, /recover/i);
  assert.match(content, /bin\/orca-workflow\.js/);
});
