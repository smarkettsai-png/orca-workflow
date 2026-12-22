import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { deriveWindowState, isBorrowedOrUnownedWorker, isWorkerProvenEnded, proveWorkerEnded } from '../src/coordinator/window.js';
import { createOrcaClient } from '../src/orca/client.js';
import { makeFakeOrca } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

const realShowFixture = JSON.parse(
  fs.readFileSync(new URL('./fixtures/orca-worker-show-real.json', import.meta.url), 'utf8'),
);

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

function realSettledRetainedLiveShow({
  dispatchId = dispatch,
  taskId = 'task_1',
  runId = 'run_1',
  terminalHandle = terminal,
  workspace = 'ws_1',
} = {}) {
  return {
    dispatch: {
      id: dispatchId,
      taskId,
      runId,
      assigneeHandle: terminalHandle,
      status: 'completed',
      completedAt: '2026-12-21T12:42:30.000Z',
      capabilityRevokedAt: '2026-12-21T12:42:30.100Z',
    },
    worker: {
      dispatchId,
      agentTerminalHandle: terminalHandle,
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
      handle: terminalHandle,
      ownerDispatchId: dispatchId,
      ownershipState: 'owned',
      releaseState: 'retained',
      retainedReason: 'user_requested',
    },
  };
}

test('worker-show normalizes real settled live retained proof without treating live as ended', async (t) => {
  const payload = realSettledRetainedLiveShow();
  const client = fakeClient(t, 'worker-show', payload);
  const shown = await client.workerShow({ dispatch, full: true });
  assert.equal(shown.liveness, 'live');
  assert.equal(shown.terminalState, 'retained');
  assert.equal(isWorkerProvenEnded(shown), false);
  assert.deepEqual(shown.settledRetained, {
    observationStatus: 'live',
    exactWorker: true,
    agentWait: null,
    dispatchStatus: 'completed',
    completedAt: '2026-12-21T12:42:30.000Z',
    capabilityRevokedAt: '2026-12-21T12:42:30.100Z',
    workerState: 'succeeded',
    workerStage: 'settled',
    projectionStage: {
      worker: 'succeeded',
      dispatch: 'completed',
      detail: 'settled',
      activity: 'done',
    },
    outcome: 'succeeded',
    nextActionKind: 'none',
    requiresAction: false,
    ownershipState: 'owned',
    ownerDispatchId: dispatch,
    releaseState: 'retained',
    retainedReason: 'user_requested',
  });
});

test('worker-show omits settledRetained proof for near-miss live retained payloads', async (t) => {
  const variants = [
    ['missing agentWait', (p) => { delete p.observation.agentWait; }],
    ['pending approval in observation', (p) => { p.observation.agentWait = { kind: 'approval' }; p.agentWait = null; }],
    ['non-null agentWait', (p) => { p.agentWait = { kind: 'approval' }; }],
    ['contradictory worker agentWait', (p) => { p.worker.agentWait = { kind: 'busy' }; }],
    ['missing completedAt', (p) => { delete p.dispatch.completedAt; }],
    ['invalid completedAt', (p) => { p.dispatch.completedAt = 'not-a-date'; }],
    ['missing capabilityRevokedAt', (p) => { delete p.dispatch.capabilityRevokedAt; }],
    ['dispatch not completed', (p) => { p.dispatch.status = 'running'; }],
    ['worker stage not settled', (p) => { p.worker.stage = 'running'; }],
    ['worker state not succeeded', (p) => { p.worker.state = 'completed'; }],
    ['projection activity not done', (p) => { p.projection.stage.activity = 'working'; }],
    ['projection detail not settled', (p) => { p.projection.stage.detail = 'waiting'; }],
    ['projection outcome not succeeded', (p) => { p.projection.outcome = 'failed'; }],
    ['nextAction not none', (p) => { p.projection.nextAction.kind = 'wait'; }],
    ['requiresAction true', (p) => { p.projection.attention.requiresAction = true; }],
    ['observation status not live', (p) => { p.observation.status = 'running'; }],
    ['observation inexact', (p) => { p.observation.exactWorker = false; }],
    ['ownershipState not owned', (p) => { p.terminalResource.ownershipState = 'borrowed'; }],
    ['missing ownerDispatchId', (p) => { delete p.terminalResource.ownerDispatchId; }],
    ['releaseState not retained', (p) => { p.terminalResource.releaseState = 'open'; }],
    ['unexpected retainedReason', (p) => { p.terminalResource.retainedReason = 'manual_hold'; }],
    ['borrowed flag true', (p) => { p.worker.borrowed = true; }],
    ['owned flag false', (p) => { p.owned = false; }],
    ['contradictory keptOpen false', (p) => { p.keptOpen = false; }],
    ['contradictory retained false', (p) => { p.retained = false; }],
    ['waitingOnHuman set', (p) => { p.waitingOnHuman = 'approval'; }],
    ['followUpOf set', (p) => { p.followUpOf = 'ctx_prev'; }],
    ['flat stage conflict', (p) => { p.stage = 'running'; }],
    ['flat window conflict', (p) => { p.window = 'open'; }],
  ];
  const payloads = variants.map(([, mutate]) => {
    const copy = realSettledRetainedLiveShow();
    mutate(copy);
    return copy;
  });
  const client = fakeClient(t, 'worker-show', ...payloads);
  for (const [label] of variants) {
    const shown = await client.workerShow({ dispatch, full: true });
    assert.equal(shown.settledRetained, undefined, label);
    assert.equal(isWorkerProvenEnded(shown), false, label);
  }
});

function realSettledRetainedFollowUpLiveShow({
  dispatchId = 'ctx_599f15ea7522',
  taskId = 'task_ecd958d275b6',
  runId = 'run_52d2e332b3c2',
  terminalHandle = 'term_9db82f8e-b92d-401f-b91e-0e57d00fc42e',
  workspace = '5e6a3bec-c21d-42eb-9e74-412aa59a0503::D:\\Claude\\orca-workflow',
  followUpOf = 'ctx_f73186f2d8f7',
  originDispatchId = 'ctx_f73186f2d8f7',
  priorOwnerDispatchIds = ['ctx_f73186f2d8f7'],
  runtimeEpoch = '824888d1-2d92-4687-84ca-8380595a60ee',
  ptyId = '5e6a3bec-c21d-42eb-9e74-412aa59a0503::D:\\Claude\\orca-workflow@@3a5be8b1',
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
      assigneeHandle: terminalHandle,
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
      agentTerminalHandle: terminalHandle,
      effects: [
        { kind: 'worktree', action: 'reused', id: workspace },
        { kind: 'setup', action: 'not_applicable', state: 'not_applicable' },
        { kind: 'terminal', role: 'agent', action: 'reused', id: terminalHandle },
        { kind: 'dispatch_input', role: 'agent', id: terminalHandle, state: 'accepted' },
      ],
      residualResources: [],
      startOptions: {
        resolvedWorktreeId: workspace,
        terminal: terminalHandle,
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
      terminalHandle,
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
      handle: terminalHandle,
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

test('worker-show normalizes real settled live retained follow-up proof without treating live as ended', async (t) => {
  const payload = realSettledRetainedFollowUpLiveShow();
  const client = fakeClient(t, 'worker-show', payload);
  const shown = await client.workerShow({ dispatch: 'ctx_599f15ea7522', full: true });
  assert.equal(shown.liveness, 'live');
  assert.equal(shown.terminalState, 'retained');
  assert.equal(isWorkerProvenEnded(shown), false);
  assert.deepEqual(shown.settledRetained, {
    observationStatus: 'live',
    exactWorker: true,
    agentWait: null,
    dispatchStatus: 'completed',
    completedAt: '2026-12-21T15:00:41.026Z',
    capabilityRevokedAt: '2026-12-21T15:00:41.026Z',
    workerState: 'succeeded',
    workerStage: 'settled',
    projectionStage: {
      worker: 'succeeded',
      dispatch: 'completed',
      detail: 'settled',
      activity: 'done',
    },
    outcome: 'succeeded',
    nextActionKind: 'none',
    requiresAction: false,
    ownershipState: 'owned',
    ownerDispatchId: 'ctx_599f15ea7522',
    releaseState: 'retained',
    retainedReason: 'user_requested',
    followUpOf: 'ctx_f73186f2d8f7',
    handedOnTo: null,
    originDispatchId: 'ctx_f73186f2d8f7',
    priorOwnerDispatchIds: ['ctx_f73186f2d8f7'],
  });
});

test('worker-show omits settledRetained proof for unsafe or mismatched follow-up live retained payloads', async (t) => {
  const variants = [
    ['handedOnTo set', (p) => { p.handedOnTo = 'ctx_next'; }],
    ['handedOnTo missing', (p) => { delete p.handedOnTo; }],
    ['originDispatchId missing', (p) => { delete p.terminalResource.originDispatchId; }],
    ['originDispatchId equals current', (p) => { p.terminalResource.originDispatchId = 'ctx_599f15ea7522'; }],
    ['originDispatchId mismatches priorOwner[0]', (p) => { p.terminalResource.originDispatchId = 'ctx_other'; }],
    ['priorOwnerDispatchIds missing', (p) => { delete p.terminalResource.priorOwnerDispatchIds; }],
    ['priorOwnerDispatchIds empty', (p) => { p.terminalResource.priorOwnerDispatchIds = []; }],
    ['priorOwnerDispatchIds includes current', (p) => { p.terminalResource.priorOwnerDispatchIds = ['ctx_f73186f2d8f7', 'ctx_599f15ea7522']; }],
    ['priorOwnerDispatchIds duplicate', (p) => { p.terminalResource.priorOwnerDispatchIds = ['ctx_f73186f2d8f7', 'ctx_f73186f2d8f7']; }],
    ['priorOwnerDispatchIds last mismatches followUpOf', (p) => { p.terminalResource.priorOwnerDispatchIds = ['ctx_f73186f2d8f7', 'ctx_other']; }],
    ['followUpOf conflict raw vs dispatch', (p) => { p.followUpOf = 'ctx_other'; }],
    ['followUpOf conflict raw null vs dispatch', (p) => { p.followUpOf = null; }],
    ['followUpOf equals current', (p) => { p.dispatch.followUpOf = 'ctx_599f15ea7522'; }],
    ['retryOfDispatchId set', (p) => { p.dispatch.retryOfDispatchId = 'ctx_retry'; }],
    ['terminal agentWait set', (p) => { p.terminal.agentWait = { kind: 'approval' }; }],
    ['terminal orphaned true', (p) => { p.terminal.orphaned = true; }],
    ['terminal worktreeId mismatch', (p) => { p.terminal.worktreeId = 'ws_other'; }],
    ['terminalResource worktreeId mismatch', (p) => { p.terminalResource.worktreeId = 'ws_other'; }],
    ['processIncarnation missing', (p) => { delete p.dispatch.processIncarnation; }],
    ['endpointIncarnation mismatch', (p) => { p.terminalResource.endpointIncarnation = 'other:inc'; }],
    ['terminal incarnationId mismatch', (p) => { p.terminal.incarnationId = 'other-inc'; }],
    ['endpointId mismatches runtimeEpoch', (p) => { p.terminalResource.endpointId = 'other-epoch'; }],
    ['projection resource missing', (p) => { delete p.projection.resource; }],
    ['projection resource transferred', (p) => { p.projection.resource.state = 'transferred'; }],
    ['projection resource owner mismatch', (p) => { p.projection.resource.ownerDispatchId = 'ctx_other'; }],
    ['projection resource releaseState open', (p) => { p.projection.resource.releaseState = 'open'; }],
    ['projection resource terminalState open', (p) => { p.projection.resource.terminalState = 'open'; }],
    ['projection resource id mismatch', (p) => { p.projection.resource.id = 'wtr_other'; }],
    ['startOptions terminal mismatch', (p) => { p.worker.startOptions.terminal = 'term_other'; }],
    ['worker effect terminal mismatch', (p) => { p.worker.effects[2].id = 'term_other'; }],
    ['worker residualResources non-empty', (p) => { p.worker.residualResources = [{ kind: 'terminal', id: 'term_other' }]; }],
    ['releaseRequestedAt set', (p) => { p.terminalResource.releaseRequestedAt = '2026-12-21T15:01:00.000Z'; }],
    ['releaseCompletedAt set', (p) => { p.terminalResource.releaseCompletedAt = '2026-12-21T15:01:00.000Z'; }],
    ['releaseError set', (p) => { p.terminalResource.releaseError = 'boom'; }],
    ['terminalResource autoReleaseAt set', (p) => { p.terminalResource.autoReleaseAt = '2026-12-21T15:02:00.000Z'; }],
    ['raw autoReleaseAt set', (p) => { p.autoReleaseAt = '2026-12-21T15:02:00.000Z'; }],
    ['borrowed true', (p) => { p.worker.borrowed = true; }],
    ['ownershipState unowned', (p) => { p.terminalResource.ownershipState = 'unowned'; }],
    ['projection activity working', (p) => { p.projection.stage.activity = 'working'; }],
    ['requiresAction true', (p) => { p.projection.attention.requiresAction = true; }],
  ];
  const payloads = variants.map(([, mutate]) => {
    const copy = realSettledRetainedFollowUpLiveShow();
    mutate(copy);
    return copy;
  });
  const client = fakeClient(t, 'worker-show', ...payloads);
  for (const [label] of variants) {
    const shown = await client.workerShow({ dispatch: 'ctx_599f15ea7522', full: true });
    assert.equal(shown.settledRetained, undefined, label);
    assert.equal(isWorkerProvenEnded(shown), false, label);
  }
});

function rawRealShow() {
  return structuredClone(realShowFixture.result);
}

test('worker-show parses null terminal on real fixture shape and proves ended only with positive evidence', async (t) => {
  const ended = rawRealShow();
  ended.terminal = null;
  ended.dispatch.terminal = null;
  ended.worker.terminal = null;
  delete ended.liveness;
  delete ended.terminalState;
  ended.state = 'completed';
  ended.worker.state = 'completed';
  ended.observation = { status: 'missing', exactWorker: false };
  ended.projection = { liveness: { verdict: 'exited' } };
  ended.terminalResource = {
    handle: 'term_captured',
    ownerDispatchId: 'ctx_captured',
    releaseState: 'released',
    ownershipState: 'released',
  };

  const client = fakeClient(t, 'worker-show', ended, ended);
  const shown = await client.workerShow({ dispatch: 'ctx_captured', full: true });
  assert.equal(shown.terminal, 'term_captured');
  assert.equal(shown.liveness, 'exited');
  assert.equal(shown.terminalState, 'released');
  assert.deepEqual(shown.observation, { exactWorker: false });
  assert.equal(shown.settledRetained, undefined);
  assert.equal(isWorkerProvenEnded(shown), true);

  const proof = await proveWorkerEnded(
    client,
    { dispatchId: 'ctx_captured', taskId: 'task_captured', terminal: 'term_captured' },
    'run_captured',
    { forStop: true },
  );
  assert.equal(proof.ended, true);
  assert.equal(proof.liveness, 'exited');
  assert.equal(proof.window, 'released');
});

test('worker-show treats null optional records with no end evidence as absent and not ended', async (t) => {
  const absent = rawRealShow();
  absent.terminal = null;
  delete absent.liveness;
  delete absent.terminalState;
  absent.projection = null;
  absent.terminalResource = null;
  absent.observation = null;

  const client = fakeClient(t, 'worker-show', absent, absent);
  const shown = await client.workerShow({ dispatch: 'ctx_captured', full: true });
  assert.equal(shown.terminal, 'term_captured');
  assert.equal(shown.liveness, undefined);
  assert.equal(shown.terminalState, undefined);
  assert.equal(shown.observation, undefined);
  assert.equal(shown.settledRetained, undefined);
  assert.equal(isWorkerProvenEnded(shown), false);

  const proof = await proveWorkerEnded(
    client,
    { dispatchId: 'ctx_captured', taskId: 'task_captured', terminal: 'term_captured' },
    'run_captured',
    { forStop: true },
  );
  assert.equal(proof.ended, false);
});

test('worker-show still rejects wrong types, null required records, and conflicting terminal handles', async (t) => {
  const cases = [
    ['projection number', (r) => { r.projection = 123; }],
    ['projection array', (r) => { r.projection = []; }],
    ['observation number', (r) => { r.observation = 123; }],
    ['observation array', (r) => { r.observation = []; }],
    ['terminalResource number', (r) => { r.terminalResource = 123; }],
    ['terminalResource array', (r) => { r.terminalResource = []; }],
    ['terminal number', (r) => { r.terminal = 123; }],
    ['terminal array', (r) => { r.terminal = []; }],
    ['terminal object null handle', (r) => { r.terminal = { handle: null }; }],
    ['dispatch null', (r) => { r.dispatch = null; }],
    ['worker null', (r) => { r.worker = null; }],
    ['assigneeHandle null', (r) => { r.dispatch.assigneeHandle = null; }],
    ['agentTerminalHandle null', (r) => { r.worker.agentTerminalHandle = null; }],
    ['terminalResource handle null', (r) => { r.terminalResource.handle = null; }],
    ['conflicting worker handle with null terminal', (r) => {
      r.terminal = null;
      r.worker.agentTerminalHandle = 'term_other';
    }],
    ['conflicting terminalResource handle with null terminal', (r) => {
      r.terminal = null;
      r.terminalResource.handle = 'term_other';
    }],
  ];
  const payloads = cases.map(([, mutate]) => {
    const copy = rawRealShow();
    mutate(copy);
    return copy;
  });
  const client = fakeClient(t, 'worker-show', ...payloads);
  for (const [label] of cases) {
    await assert.rejects(client.workerShow({ dispatch: 'ctx_captured' }), invalidOutput, label);
  }
});

test('worker-stop still rejects null terminal and null optional records', async (t) => {
  const action = { dispatchId: dispatch, state: 'stopped', processAction: 'closed_agent_terminal' };
  const cases = [
    ['terminal null', { ...action, terminal: null }],
    ['projection null', { ...action, projection: null }],
    ['observation null', { ...action, observation: null }],
    ['terminalResource null', { ...action, terminalResource: null }],
  ];
  const client = fakeClient(t, 'worker-stop', ...cases.map(([, payload]) => payload));
  for (const [label] of cases) {
    await assert.rejects(client.workerStop({ dispatch }), invalidOutput, label);
  }
});
