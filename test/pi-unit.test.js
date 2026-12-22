import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import defaultExtension from '../extensions/orca-workflow.js';
import { validatePlan } from '../src/plan/index.js';
import {
  buildAgentPlan,
  deliverResult,
  formatProgress,
  formatResultMessage,
} from '../src/pi/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeTempHome } from './helpers/index.js';

test('buildAgentPlan builds a valid single-step read report plan and rejects invalid input', () => {
  const plan = buildAgentPlan({ agent: 'antigravity', task: 'Inspect module boundaries.' });
  const validated = validatePlan(plan);
  assert.equal(validated.ok, true);
  assert.equal(plan.steps.length, 1);
  assert.deepEqual(plan.steps[0], {
    id: 'task',
    agent: 'antigravity',
    task: 'Inspect module boundaries.',
    access: 'read',
    accept: 'report',
  });

  for (const badInput of [
    undefined,
    {},
    { agent: '', task: 'ok' },
    { agent: '   ', task: 'ok' },
    { agent: 123, task: 'ok' },
    { agent: 'antigravity' },
    { agent: 'antigravity', task: '' },
    { agent: 'antigravity', task: '   ' },
    { agent: 'antigravity', task: null },
  ]) {
    assert.throws(
      () => buildAgentPlan(badInput),
      (error) => {
        assert.equal(error.code, 'INVALID_ARGUMENT');
        return true;
      },
    );
  }
});

test('formatProgress counts step statuses and omits zero suffixes', () => {
  assert.equal(
    formatProgress({
      steps: {
        a: { status: 'accepted' },
        b: { status: 'skipped' },
        c: { status: 'running' },
        d: { status: 'waiting_human' },
      },
    }),
    '2/4 完成 · 1 執行中 · 1 等待人工',
  );

  assert.equal(
    formatProgress({
      steps: {
        a: { status: 'dispatching' },
        b: { status: 'awaiting_acceptance' },
        c: { status: 'failed' },
        d: { status: 'pending' },
      },
    }),
    '0/4 完成 · 2 執行中 · 1 失敗',
  );

  assert.equal(
    formatProgress({
      steps: {
        a: { status: 'accepted' },
      },
    }),
    '1/1 完成',
  );

  assert.equal(formatProgress({ steps: {} }), '0/0 完成');
});

test('formatResultMessage includes summary, reasons, evidence, cleanup hints, and result command', () => {
  const message = formatResultMessage('wf-abc', {
    version: 2,
    status: 'failed',
    steps: {
      task: {
        status: 'failed',
        verdict: 'failed',
        reasons: ['Missing evidence'],
        summary: 'Could not verify claim.',
        evidence: ['src/app.js:12', { file: 'README.md', line: 3 }],
      },
    },
    reasons: ['Step task failed'],
    pendingCleanup: [
      { dispatchId: 'ctx_1', hint: 'orca orchestration worker-show --dispatch ctx_1 --json' },
    ],
  });

  const lines = message.split('\n');
  assert.match(lines[0], /wf-abc/);
  assert.match(lines[0], /v2/);
  assert.match(lines[0], /failed/);
  assert.ok(lines.some((line) => line.includes('step task: failed')));
  assert.ok(lines.some((line) => line.includes('Missing evidence')));
  assert.ok(lines.some((line) => line.includes('Could not verify claim.')));
  assert.ok(lines.some((line) => line.includes('src/app.js:12')));
  assert.ok(lines.some((line) => line.includes('README.md')));
  assert.ok(lines.some((line) => line.includes('Step task failed')));
  assert.ok(
    lines.some((line) =>
      line.includes('orca orchestration worker-show --dispatch ctx_1 --json'),
    ),
  );
  const cli = 'node "' + fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url)) + '"';
  assert.equal(lines[lines.length - 1], 'Full result: ' + cli + ' result wf-abc --json');
});

test('deliverResult handles none, queued, unconfirmed, and send failure', () => {
  const temp = makeTempHome();
  try {
    const store = createStore(temp.home);
    const workflowId = newWorkflowId();
    store.initWorkflow(workflowId, {
      plan: buildAgentPlan({ agent: 'antigravity', task: 'Check files.' }),
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: temp.home,
        submitterTerminal: null,
        host: 'pi',
        origin: { sessionId: 'sess_unit', sessionFile: null },
      },
    });

    const sent = [];
    assert.equal(
      deliverResult({ store, workflowId, sessionId: 'sess_unit', send: (msg) => sent.push(msg) }),
      'none',
    );
    assert.equal(sent.length, 0);

    store.writeResult(workflowId, {
      status: 'succeeded',
      steps: {
        task: {
          status: 'accepted',
          verdict: 'passed',
          reasons: [],
          summary: 'Checked.',
          evidence: ['a.js:1'],
        },
      },
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });

    assert.equal(
      deliverResult({ store, workflowId, sessionId: 'sess_unit', send: (msg) => sent.push(msg) }),
      'queued',
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0], /succeeded/);

    const receiptsAfterQueue = store.readDeliveryReceipts(workflowId).receipts;
    assert.deepEqual(
      receiptsAfterQueue.map((r) => [r.workflowId, r.version, r.sessionId, r.state]),
      [[workflowId, 1, 'sess_unit', 'intent']],
    );

    assert.equal(
      deliverResult({ store, workflowId, sessionId: 'sess_unit', send: (msg) => sent.push(msg) }),
      'unconfirmed',
    );
    assert.equal(sent.length, 1);

    store.appendDeliveryReceipt(workflowId, {
      workflowId,
      version: 1,
      sessionId: 'sess_unit',
      at: new Date().toISOString(),
      state: 'delivered',
    });
    assert.equal(
      deliverResult({ store, workflowId, sessionId: 'sess_unit', send: (msg) => sent.push(msg) }),
      'already',
    );
    assert.equal(sent.length, 1);

    const wf2 = newWorkflowId();
    store.initWorkflow(wf2, {
      plan: buildAgentPlan({ agent: 'antigravity', task: 'Check files.' }),
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: temp.home,
        submitterTerminal: null,
        host: 'pi',
        origin: { sessionId: 'sess_unit', sessionFile: null },
      },
    });
    store.writeResult(wf2, {
      status: 'succeeded',
      steps: { task: { status: 'accepted', verdict: 'passed', reasons: [], summary: 'Ok.', evidence: ['b.js:2'] } },
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });

    assert.equal(
      deliverResult({
        store,
        workflowId: wf2,
        sessionId: 'sess_unit',
        send: () => {
          throw new Error('send failed');
        },
      }),
      'unconfirmed',
    );
    assert.deepEqual(
      store.readDeliveryReceipts(wf2).receipts.map((r) => r.state),
      ['intent'],
    );

    assert.equal(
      deliverResult({ store, workflowId: wf2, sessionId: 'sess_unit', send: (msg) => sent.push(msg) }),
      'unconfirmed',
    );
    assert.equal(sent.length, 1);
  } finally {
    temp.cleanup();
  }
});

test('extensions/orca-workflow.js default export registers OrcaAgent and OrcaWorkflow on a fake pi', () => {
  const registeredTools = [];
  const registeredCommands = [];
  const handlers = new Map();
  const fakePi = {
    registerTool(tool) {
      registeredTools.push(tool);
    },
    registerCommand(name, options) {
      registeredCommands.push({ name, options });
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    sendMessage() {},
  };

  assert.equal(typeof defaultExtension, 'function');
  defaultExtension(fakePi);
  assert.equal(registeredTools.length, 2);
  const agentTool = registeredTools.find((tool) => tool.name === 'OrcaAgent');
  const workflowTool = registeredTools.find((tool) => tool.name === 'OrcaWorkflow');
  assert.ok(agentTool);
  assert.ok(workflowTool);
  assert.equal(agentTool.parameters.type, 'object');
  assert.equal(agentTool.parameters.additionalProperties, false);
  assert.deepEqual(agentTool.parameters.required, ['agent', 'task']);
  assert.equal(workflowTool.parameters.type, 'object');
  assert.equal(workflowTool.parameters.additionalProperties, false);
  assert.deepEqual(workflowTool.parameters.required, ['plan']);
  assert.equal(registeredCommands.length, 1);
  assert.equal(registeredCommands[0].name, 'orca-workflow');
  assert.equal(typeof handlers.get('session_start'), 'function');
  assert.equal(typeof handlers.get('session_shutdown'), 'function');
  assert.equal(typeof handlers.get('message_end'), 'function');
  assert.equal(typeof handlers.get('agent_settled'), 'function');
});
