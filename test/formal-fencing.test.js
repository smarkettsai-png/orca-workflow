import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, createWriteLockManager, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function initWorkflow(home, workspaceRoot, planInput) {
  const withTitles = {
    title: 'Formal fencing test',
    ...planInput,
    steps: planInput.steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  };
  const validated = validatePlan(withTitles);
  assert.equal(validated.ok, true, JSON.stringify(validated.diagnostics));
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot,
      submitterTerminal: 'term_sub',
      host: 'cli',
      origin: null,
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const steps = {};
  for (const step of validated.plan.steps) {
    steps[step.id] = {
      status: 'pending',
      attempt: 0,
      dispatchId: null,
      taskId: null,
      reason: null,
      verdict: null,
      summary: null,
      evidence: [],
      checks: [],
      specFile: null,
      startedAt: null,
      endedAt: null,
      lastActivityAt: null,
      stalled: false,
      question: null,
      window: 'unknown',
      attempts: [],
      terminal: null,
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    startedAt: new Date().toISOString(),
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps,
  });
  return { store, workflowId, plan: validated.plan };
}

function bindRules(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function takeoverRules(runId, handle) {
  return [
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: handle } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
  ];
}

function workerStartRule(runId, dispatchId, taskId, extra = {}) {
  return {
    match: ['orchestration', 'worker-start'],
    once: true,
    stdout: {
      ok: true,
      result: {
        dispatchId,
        taskId,
        runId,
        state: 'running',
        agent: 'antigravity',
        mode: 'terminal',
        terminal: `term_${dispatchId}`,
        workspace: 'ws_1::ws',
        ...extra,
      },
    },
    exitCode: 0,
  };
}

function doneMessage({ id, runId, dispatchId, taskId, report }) {
  return {
    id,
    type: 'worker_done',
    runId,
    from: `dispatch:${dispatchId}`,
    to: `run:${runId}`,
    subject: 'Done',
    body: JSON.stringify(report),
    payload: {
      taskId,
      dispatchId,
      runId,
      outcome: 'succeeded',
      filesModified: [],
    },
  };
}

test('V03.3/V03.5 writeLockManager fences wrong owner, stale attempt, stale dispatchId, and stale key under mutex', () => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  const locks = createWriteLockManager(temp.home);

  const acq1 = locks.acquire({
    workflowId: 'wf-fence',
    stepId: 'edit',
    attempt: 1,
    dispatchId: 'ctx_1',
    workspaceRoot: ws,
    paths: ['src/a.js'],
    owner: 'owner-A',
  });
  assert.equal(acq1.ok, true);

  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'intruder-B',
  }).released, false);
  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: null,
  }).released, false);
  assert.equal(locks.updateDispatch({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'intruder-B',
    dispatchId: 'ctx_hijack',
  }).updated, false);

  const acq2 = locks.acquire({
    workflowId: 'wf-fence',
    stepId: 'edit',
    attempt: 2,
    dispatchId: 'ctx_2',
    workspaceRoot: ws,
    paths: ['src/b.js'],
    owner: 'owner-B',
  });
  assert.equal(acq2.ok, true);
  assert.notEqual(acq2.key, acq1.key);

  const conflict = locks.acquire({
    workflowId: 'wf-other',
    stepId: 'edit',
    attempt: 1,
    workspaceRoot: ws,
    paths: ['src/b.js'],
    owner: 'owner-C',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.holder.owner, 'owner-B');
  assert.equal(conflict.holder.key, acq2.key);
  assert.equal(conflict.holder.attempt, 2);
  assert.equal(conflict.holder.dispatchId, 'ctx_2');

  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    attempt: 1,
    dispatchId: 'ctx_2',
    key: acq2.key,
  }).released, false);
  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    attempt: 2,
    dispatchId: 'ctx_1',
    key: acq2.key,
  }).released, false);
  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    attempt: 2,
    dispatchId: 'ctx_2',
    key: acq1.key,
  }).released, false);

  assert.equal(locks.updateDispatch({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    expectedAttempt: 1,
    expectedDispatchId: 'ctx_2',
    key: acq2.key,
    dispatchId: 'ctx_stale',
  }).updated, false);
  assert.equal(locks.updateDispatch({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    expectedAttempt: 2,
    expectedDispatchId: 'ctx_1',
    key: acq2.key,
    dispatchId: 'ctx_stale',
  }).updated, false);
  assert.equal(locks.updateDispatch({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    expectedAttempt: 2,
    expectedDispatchId: 'ctx_2',
    key: acq1.key,
    dispatchId: 'ctx_stale',
  }).updated, false);

  assert.equal(locks.list({ workspaceRoot: ws }).length, 1);
  assert.equal(locks.list({ workspaceRoot: ws })[0].dispatchId, 'ctx_2');

  assert.equal(locks.release({
    workflowId: 'wf-fence',
    stepId: 'edit',
    workspaceRoot: ws,
    owner: 'owner-B',
    attempt: 2,
    dispatchId: 'ctx_2',
    key: acq2.key,
  }).released, true);
  assert.equal(locks.list({ workspaceRoot: ws }).length, 0);
});

test('V03.3/V03.5 pre-intent release checks attempt/dispatch/owner/key under mutex when lock mutates after list', async (t) => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'w', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['a.txt'], accept: 'review' }],
  });
  const locks = createWriteLockManager(temp.home);
  const acq = locks.acquire({
    workflowId,
    stepId: 'w',
    attempt: 1,
    workspaceRoot: ws,
    paths: ['a.txt'],
    owner: 'test-pre',
  });
  assert.equal(acq.ok, true);
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_pre', payload: { runId: 'run_pre' } });
  store.appendControlRequest(workflowId, { requestId: 'req_stop_pre', action: 'stop', params: {} });

  const fake = makeFakeOrca(
    takeoverRules('run_pre', 'term_pre'),
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_pre' } },
  );
  t.after(fake.cleanup);

  const origReadFileSync = fs.readFileSync;
  let postTakeoverEventReads = 0;
  let raced = false;
  const readMock = t.mock.method(fs, 'readFileSync', function (filePath, ...args) {
    const out = origReadFileSync.call(this, filePath, ...args);
    if (!raced && typeof filePath === 'string' && filePath.endsWith('events.jsonl') &&
        typeof out === 'string' && out.includes('"run_taken_over"')) {
      postTakeoverEventReads += 1;
      if (postTakeoverEventReads === 2) {
        raced = true;
        locks.updateDispatch({
          workflowId,
          stepId: 'w',
          workspaceRoot: ws,
          dispatchId: 'ctx_raced_in',
        });
      }
    }
    return out;
  });

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  readMock.mock.restore();
  assert.equal(raced, true);
  assert.equal(out.status, 'cancelled');
  const remaining = locks.list({ workspaceRoot: ws });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].dispatchId, 'ctx_raced_in');
});

test('V03.3/V03.5 legitimate takeover transfers lock ownership, fences zombie coordinator, and releases on accept', async (t) => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{
      id: 'w',
      agent: 'antigravity',
      task: 'Write.',
      access: 'write',
      paths: ['a.txt'],
      accept: 'report',
      gate: { command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"` },
    }],
  });
  const locks = createWriteLockManager(temp.home);
  const zombieOwner = 'coordinator:999999@term_zombie';
  const acq = locks.acquire({
    workflowId,
    stepId: 'w',
    attempt: 1,
    workspaceRoot: ws,
    paths: ['a.txt'],
    owner: zombieOwner,
  });
  assert.equal(acq.ok, true);

  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_tk', payload: { runId: 'run_tk', coordinatorTerminal: 'term_zombie' } });
  store.appendEvent(workflowId, {
    type: 'dispatch_intent',
    runId: 'run_tk',
    stepId: 'w',
    attempt: 1,
    agent: 'antigravity',
    payload: { specFile: 'w-1.md' },
  });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_tk',
    coordinatorTerminal: 'term_zombie',
    paused: false,
    steps: { w: { status: 'dispatching', attempt: 1, dispatchId: null, taskId: null, specFile: 'w-1.md', lockHeld: true } },
  });

  const done = doneMessage({
    id: 'msg_tk',
    runId: 'run_tk',
    dispatchId: 'ctx_tk',
    taskId: 'task_tk',
    report: { summary: 'Done', evidence: ['a.txt:1'], checks: [], blockers: [] },
  });
  const fake = makeFakeOrca([
    { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: 'run_tk', coordinatorHandle: 'term_fresh' } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: 'run_tk' } }, exitCode: 0 },
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              ...done,
              payload: { ...done.payload, specFile: 'w-1.md' },
            },
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'dispatch-show'],
      matchContains: ['task_tk'],
      stdout: { ok: true, result: { dispatch: { id: 'ctx_tk', run_id: 'run_tk', task_id: 'task_tk', assignee_handle: 'term_ctx_tk' } } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_fresh' } });
  t.after(fake.cleanup);

  const out = await runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  assert.equal(out.status, 'succeeded');
  assert.equal(locks.list({ workspaceRoot: ws }).length, 0);
});

test('V03.3/V03.5 zombie owner cannot release or update lock after takeover adopts ownership', async (t) => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'w', agent: 'antigravity', task: 'Write.', access: 'write', paths: ['a.txt'], accept: 'review' }],
  });
  const locks = createWriteLockManager(temp.home);
  const zombieOwner = 'coordinator:999999@term_zombie';
  const acq = locks.acquire({
    workflowId,
    stepId: 'w',
    attempt: 1,
    dispatchId: 'ctx_1',
    workspaceRoot: ws,
    paths: ['a.txt'],
    owner: zombieOwner,
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_z', payload: { runId: 'run_z', coordinatorTerminal: 'term_zombie' } });
  store.appendEvent(workflowId, {
    type: 'dispatched',
    runId: 'run_z',
    stepId: 'w',
    attempt: 1,
    taskId: 'task_1',
    dispatchId: 'ctx_1',
    payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_ctx_1' },
  });
  store.writeSnapshot(workflowId, {
    status: 'running',
    runId: 'run_z',
    coordinatorTerminal: 'term_zombie',
    paused: false,
    steps: { w: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_ctx_1', lockHeld: true } },
  });

  const holdFlag = path.join(temp.home, 'hold.flag');
  const fake = makeFakeOrca([
    ...takeoverRules('run_z', 'term_fresh'),
    {
      match: ['orchestration', 'check'],
      waitForFile: holdFlag,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_fresh' } });
  t.after(fake.cleanup);

  const running = runCoordinator({ workflowId, home: temp.home, env: fake.env, takeover: true });
  t.after(async () => {
    if (!fs.existsSync(holdFlag)) {
      fs.writeFileSync(holdFlag, 'cleanup', 'utf8');
    }
    await Promise.allSettled([running]);
    temp.cleanup();
  });
  await waitForCondition(() => {
    const held = locks.list({ workspaceRoot: ws });
    return held.length === 1 && held[0].owner !== zombieOwner;
  }, 'takeover adopted write lock owner');

  assert.equal(locks.release({
    workflowId,
    stepId: 'w',
    workspaceRoot: ws,
    owner: zombieOwner,
    attempt: 1,
    dispatchId: 'ctx_1',
    key: acq.key,
  }).released, false);
  assert.equal(locks.updateDispatch({
    workflowId,
    stepId: 'w',
    workspaceRoot: ws,
    owner: zombieOwner,
    expectedAttempt: 1,
    expectedDispatchId: 'ctx_1',
    key: acq.key,
    dispatchId: 'ctx_zombie',
  }).updated, false);
  assert.equal(locks.list({ workspaceRoot: ws }).length, 1);

  store.appendControlRequest(workflowId, { requestId: 'req_accept_z', action: 'stop', params: {} });
  fs.writeFileSync(holdFlag, 'go', 'utf8');
  const fakeEnded = await waitForCondition(async () => {
    const held = locks.list({ workspaceRoot: ws });
    return held.length === 1 ? held[0] : null;
  }, 'lock still held before stop proves');
  assert.ok(fakeEnded.owner.includes('term_fresh'));
  const settled = await running;
  assert.equal(settled.status, 'unknown');
  assert.equal(locks.list({ workspaceRoot: ws }).length, 1);
});

test('V01.1 store protected writes fence stale tokens under mutex and preserve bootstrap and fresh owner', () => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });

  const tok1 = store.acquireOwnership(workflowId, { owner: 'coord:111@t1', pid: 999991, terminal: 't1' });
  const ev1 = store.appendEvent(workflowId, { type: 'run_bound', runId: 'r1', payload: { runId: 'r1' } }, { ownership: tok1 });
  assert.equal(ev1.seq, 2);

  const tok2 = store.takeoverOwnership(workflowId, {
    owner: 'coord:222@t2',
    pid: process.pid,
    terminal: 't2',
    expectedGeneration: tok1.generation,
  });

  for (const [label, fn] of [
    ['missingOwner', () => store.appendEvent(workflowId, { type: 'stale', payload: {} })],
    ['appendEvent', () => store.appendEvent(workflowId, { type: 'stale', payload: {} }, { ownership: tok1 })],
    ['writeSnapshot', () => store.writeSnapshot(workflowId, { status: 'failed', steps: {} }, { ownership: tok1 })],
    ['writeResult', () => store.writeResult(workflowId, { status: 'failed', steps: {} }, { ownership: tok1 })],
    ['appendControlReceipt', () => store.appendControlReceipt(workflowId, { requestId: 'req_s', action: 'stop', outcome: 'applied' }, { ownership: tok1 })],
    ['quarantineEventsTail', () => store.quarantineEventsTail(workflowId, { ownership: tok1 })],
    ['quarantineControlReceiptsTail', () => store.quarantineControlReceiptsTail(workflowId, { ownership: tok1 })],
    ['wrongOwner', () => store.appendEvent(workflowId, { type: 'wrong', payload: {} }, { ownership: { owner: 'wrong-owner', generation: tok2.generation } })],
  ]) {
    assert.throws(fn, { code: 'OWNERSHIP_MISMATCH' }, label);
  }

  assert.equal(store.readEvents(workflowId).events.length, 2);
  assert.equal(store.readLatestResult(workflowId), null);
  assert.equal(store.readControlReceipts(workflowId).receipts.length, 0);

  const snap2 = store.writeSnapshot(workflowId, { status: 'running', steps: {} }, { ownership: tok2 });
  assert.equal(snap2.status, 'running');
  const receipt2 = store.appendControlReceipt(workflowId, { requestId: 'req_ok', action: 'pause', outcome: 'applied' }, { ownership: tok2 });
  assert.equal(receipt2.seq, 1);
  const res2 = store.writeResult(workflowId, { status: 'succeeded', steps: {} }, { ownership: tok2 });
  assert.equal(res2.version, 1);

  const ownerPath = path.join(temp.home, 'workflows', workflowId, 'owner.json');
  const savedOwner = fs.readFileSync(ownerPath, 'utf8');
  fs.writeFileSync(ownerPath, '{corrupt', 'utf8');
  assert.throws(
    () => store.appendEvent(workflowId, { type: 'after_corrupt', payload: {} }, { ownership: tok2 }),
    { code: 'CORRUPT_OWNERSHIP' },
  );
  fs.writeFileSync(ownerPath, savedOwner, 'utf8');

  store.releaseOwnership(workflowId, tok2);
  assert.throws(
    () => store.appendEvent(workflowId, { type: 'after_release', payload: {} }, { ownership: tok2 }),
    { code: 'OWNERSHIP_NOT_HELD' },
  );
});

test('V01.1 stale runCoordinator is fenced out of store writes after takeover', async (t) => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { store, workflowId } = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
  });

  const staleBlocked = path.join(temp.home, 'stale-in-check.flag');
  const releaseStale = path.join(temp.home, 'release-stale.flag');
  const staleOrca = makeFakeOrca([
    ...bindRules('run_v01_1'),
    workerStartRule('run_v01_1', 'ctx_s1', 'task_s1'),
    {
      match: ['orchestration', 'check'],
      once: true,
      waitForFile: releaseStale,
      stdout: {
        ok: true,
        result: {
          messages: [
            doneMessage({
              id: 'msg_stale_attempt',
              runId: 'run_v01_1',
              dispatchId: 'ctx_s1',
              taskId: 'task_s1',
              report: { summary: 'STALE_OVERWRITE', evidence: ['x:1'], checks: [], blockers: [] },
            }),
          ],
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_stale' } });
  t.after(staleOrca.cleanup);

  const staleRun = runCoordinator({ workflowId, home: temp.home, env: staleOrca.env });
  await waitForCondition(() => {
    const snap = store.readSnapshot(workflowId);
    return snap?.steps?.s1?.status === 'running' && staleOrca.readCalls().some((c) => c.argv[1] === 'check');
  }, 'stale coordinator blocked in check');
  fs.writeFileSync(staleBlocked, '1', 'utf8');

  const staleOwner = store.readOwnership(workflowId);
  assert.ok(staleOwner);
  const freshToken = store.takeoverOwnership(workflowId, {
    owner: 'coordinator:fresh@term_fresh',
    pid: process.pid,
    terminal: 'term_fresh',
    expectedGeneration: staleOwner.generation,
  });
  const freshSnap = store.writeSnapshot(workflowId, {
    ...store.readSnapshot(workflowId),
    coordinatorTerminal: 'term_fresh',
  }, { ownership: freshToken });

  fs.writeFileSync(releaseStale, 'go', 'utf8');
  await assert.rejects(staleRun, (err) => err?.code === 'OWNERSHIP_MISMATCH');

  assert.equal(store.readOwnership(workflowId).generation, freshToken.generation);
  assert.deepEqual(store.readSnapshot(workflowId), freshSnap);
  assert.equal(store.readLatestResult(workflowId), null);
  assert.equal(
    store.readEvents(workflowId).events.some((ev) => ev.type === 'step_accepted'),
    false,
  );
  store.releaseOwnership(workflowId, freshToken);
});

test('V03.3/V03.5 reclaimStoppedWriter fences against concurrent lock rotation during proof', async (t) => {
  const temp = makeTempHome();
  const ws = path.join(temp.home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const locks = createWriteLockManager(temp.home);

  const holder = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'edit', agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['a.txt'], accept: 'review' }],
  });
  locks.acquire({
    workflowId: holder.workflowId,
    stepId: 'edit',
    attempt: 1,
    dispatchId: 'ctx_h1',
    workspaceRoot: ws,
    paths: ['a.txt'],
    owner: 'old-holder',
  });
  holder.store.appendEvent(holder.workflowId, { type: 'run_bound', runId: 'run_h1', payload: { runId: 'run_h1' } });
  holder.store.appendEvent(holder.workflowId, { type: 'settled', runId: 'run_h1', payload: { status: 'failed', version: 1 } });
  holder.store.writeSnapshot(holder.workflowId, {
    status: 'failed',
    runId: 'run_h1',
    coordinatorTerminal: 'term_h1',
    paused: false,
    steps: {
      edit: { status: 'failed', attempt: 1, dispatchId: 'ctx_h1', taskId: 'task_h1', terminal: 'term_ctx_h1', window: 'released', lockHeld: true, attempts: [] },
    },
  });

  const next = initWorkflow(temp.home, ws, {
    version: 1,
    steps: [{ id: 'edit', agent: 'antigravity', task: 'Edit.', access: 'write', paths: ['a.txt'], accept: 'review' }],
  });
  const fake = makeFakeOrca([
    ...bindRules('run_rec_fence'),
    {
      match: ['orchestration', 'worker-show'],
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_h1',
          taskId: 'task_h1',
          runId: 'run_h1',
          terminal: 'term_ctx_h1',
          workspace: 'ws_1::ws',
          state: 'failed',
          liveness: 'exited',
          terminalState: 'released',
          owned: true,
          observation: { exactWorker: true },
        },
      },
      exitCode: 0,
    },
  ], { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_rec_fence' } });
  t.after(fake.cleanup);

  const origReadFileSync = fs.readFileSync;
  const holderSnapPath = path.join(temp.home, 'workflows', holder.workflowId, 'snapshot.json');
  let rotated = false;
  const readMock = t.mock.method(fs, 'readFileSync', function (filePath, ...args) {
    const out = origReadFileSync.call(this, filePath, ...args);
    if (!rotated && filePath === holderSnapPath && fake.readCalls().some((c) => c.argv[1] === 'worker-show')) {
      rotated = true;
      locks.acquire({
        workflowId: holder.workflowId,
        stepId: 'edit',
        attempt: 2,
        dispatchId: 'ctx_h2',
        workspaceRoot: ws,
        paths: ['a.txt'],
        owner: 'new-holder',
      });
    }
    return out;
  });

  const running = runCoordinator({ workflowId: next.workflowId, home: temp.home, env: fake.env });
  t.after(async () => {
    await Promise.allSettled([running]);
  });

  await waitForCondition(() => rotated && fake.readCalls().some((c) => c.argv[1] === 'worker-show'), 'lock rotated during reclaim');
  await sleep(120);
  readMock.mock.restore();
  next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_rec_fence', action: 'stop', params: {} });
  await running;

  const held = locks.list({ workspaceRoot: ws });
  assert.equal(held.length, 1);
  assert.equal(held[0].attempt, 2);
  assert.equal(held[0].dispatchId, 'ctx_h2');
  assert.equal(held[0].owner, 'new-holder');
});
