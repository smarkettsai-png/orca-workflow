import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveWindowState, isBorrowedOrUnownedWorker, isWorkerProvenEnded } from '../src/coordinator/window.js';
import { createOrcaClient } from '../src/orca/client.js';
import { makeFakeOrca } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

const invalidOutput = { code: 'ORCA_INVALID_OUTPUT' };
const dispatch = 'ctx_1';
const terminal = 'term_1';
const dispatchRecord = { id: dispatch, taskId: 'task_1', runId: 'run_1', assigneeHandle: terminal };
const worker = { dispatchId: dispatch, agentTerminalHandle: terminal, state: 'failed', worktreeId: 'ws_1' };

function fakeClient(t, command, ...results) {
  const fake = makeFakeOrca(results.map((result) => ({
    match: ['orchestration', command], once: true, stdout: { ok: true, result }, exitCode: 0,
  })));
  t.after(fake.cleanup);
  return createOrcaClient({ env: fake.env });
}

test('worker-stop rejects another Dispatch even when the process action says it closed', async (t) => {
  const action = { state: 'stopped', processAction: 'closed_agent_terminal' };
  const client = fakeClient(t, 'worker-stop', { ...action, dispatchId: 'ctx_other' });
  await assert.rejects(client.workerStop({ dispatch }), invalidOutput);
});

test('worker-stop verifies nested and flat evidence without trusting conflicting aliases', async (t) => {
  const action = { state: 'stopped', processAction: 'closed_agent_terminal' };
  const nested = { ...action, dispatch: dispatchRecord, worker: { ...worker, state: 'stopped' } };
  const client = fakeClient(t, 'worker-stop', nested,
    { ...nested, dispatchId: dispatch, worker: { ...nested.worker, dispatchId: 'ctx_other' } },
    { ...action, dispatchId: dispatch, dispatch_id: 'ctx_other' },
    { ...action, dispatch: { id: 'ctx_other' } }, action);
  assert.deepEqual(await client.workerStop({ dispatch }), { dispatchId: dispatch, ...action });
  for (let i = 0; i < 4; i += 1) await assert.rejects(client.workerStop({ dispatch }), invalidOutput);
});

test('worker-show retains ownership and terminal protections of nested workers', async (t) => {
  const nested = {
    dispatch: dispatchRecord,
    worker: { ...worker, borrowed: true, mode: 'unsupervised', reason: 'ownership_transferred' },
    projection: { dispatchId: dispatch, liveness: { verdict: 'exited' } },
    terminalResource: { handle: terminal, releaseState: 'reclaimable' },
  };
  const client = fakeClient(t, 'worker-show', nested, {
    ...nested,
    terminalResource: { ...nested.terminalResource, retained: true, keptOpen: true },
  });
  const borrowed = await client.workerShow({ dispatch });
  assert.equal(borrowed.terminal, terminal);
  assert.equal(borrowed.borrowed, true);
  assert.equal(borrowed.mode, 'unsupervised');
  assert.equal(borrowed.reason, 'ownership_transferred');
  assert.equal(isBorrowedOrUnownedWorker(borrowed), true);
  assert.equal(isWorkerProvenEnded(borrowed), false);
  const retained = await client.workerShow({ dispatch });
  assert.equal(retained.retained, true);
  assert.equal(retained.keptOpen, true);
  assert.equal(deriveWindowState(retained), 'retained');
});

test('worker-show rejects ambiguous nested, terminal and flat Dispatch identity', async (t) => {
  const nested = { dispatch: dispatchRecord, worker };
  const flat = { dispatchId: dispatch, runId: 'run_1', taskId: 'task_1', terminal, workspace: 'ws_1', state: 'failed' };
  const client = fakeClient(t, 'worker-show',
    { ...nested, terminalResource: { terminalHandle: 'term_other', releaseState: 'released' } },
    { ...nested, runId: 'run_other' },
    { ...nested, dispatch: { ...dispatchRecord, assignee_handle: 'term_other' } },
    { ...flat, dispatchId: 'ctx_other' },
    { ...flat, worker: { dispatchId: dispatch } });
  for (let i = 0; i < 5; i += 1) await assert.rejects(client.workerShow({ dispatch }), invalidOutput);
});

test('worker-show normalizes terminal objects and rejects invalid terminal sources', async (t) => {
  const base = () => realWorkerShow({
    dispatchId: dispatch,
    runId: 'run_1',
    taskId: 'task_1',
    terminal,
    ended: true,
  });
  const handled = base();
  handled.terminal = { handle: terminal };
  const handledClient = fakeClient(t, 'worker-show', handled);
  assert.equal((await handledClient.workerShow({ dispatch })).terminal, terminal);

  const handleLess = base();
  handleLess.terminal = {};
  const handleLessClient = fakeClient(t, 'worker-show', handleLess);
  assert.equal((await handleLessClient.workerShow({ dispatch })).terminal, terminal);

  const differentHandle = base();
  differentHandle.terminal = { handle: 'term_other' };
  const differentHandleClient = fakeClient(t, 'worker-show', differentHandle);
  await assert.rejects(differentHandleClient.workerShow({ dispatch }), invalidOutput);

  const numericTerminal = base();
  numericTerminal.terminal = 42;
  const numericTerminalClient = fakeClient(t, 'worker-show', numericTerminal);
  await assert.rejects(numericTerminalClient.workerShow({ dispatch }), invalidOutput);
});
test('live check normalizes identity aliases and isolates conflicting messages', async (t) => {
  const valid = {
    id: 'msg_1', type: 'worker_done', from_handle: terminal, to_handle: 'run:run_1', run_id: 'run_1',
    payload: JSON.stringify({ dispatch_id: dispatch, task_id: 'task_1', outcome: 'succeeded' }),
  };
  const flat = { ...valid, payload: JSON.parse(valid.payload) };
  const malformed = [
    { ...flat, from: 'term_other' },
    { ...flat, to: 'run:other' },
    { ...flat, to_handle: 42 },
    { ...flat, runId: 'run_other' },
    { ...flat, dispatchId: 'ctx_other' },
    { ...flat, from_handle: 'dispatch:ctx_other' },
    { ...flat, payload: { ...flat.payload, taskId: 'task_other' } },
    { ...flat, payload: { ...flat.payload, dispatch_id: 42 } },
    { ...flat, payload: '{not JSON' },
  ];
  const client = fakeClient(t, 'check', { messages: [valid, ...malformed] });
  const [message, ...rest] = await client.check({ run: 'run_1' });
  assert.equal(message.from, terminal);
  assert.equal(message.to, 'run:run_1');
  assert.equal(message.runId, 'run_1');
  assert.equal(message.payload.dispatchId, dispatch);
  assert.equal(message.payload.taskId, 'task_1');
  assert.deepEqual(rest, malformed.map((raw) => ({ malformed: true, raw })));
});

test('worker-read keeps the latest complete UTF-8 bytes as output grows', async (t) => {
  const prefix = '界'.repeat(1500);
  const result = (text) => ({ source: 'terminal', terminal: { tail: [text] } });
  const client = fakeClient(t, 'worker-read', result(prefix + '甲😀'), result(prefix + '甲😀新'));
  const first = await client.workerRead({ dispatchId: dispatch, maxBytes: 4096 });
  const second = await client.workerRead({ dispatchId: dispatch, maxBytes: 4096 });
  assert.equal(first.text, '界'.repeat(1363) + '甲😀');
  assert.equal(second.text, '界'.repeat(1362) + '甲😀新');
  assert.equal(Buffer.byteLength(second.text), 4096);
});
