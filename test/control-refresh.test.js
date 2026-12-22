import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { availableActions, refreshStepForControl, submitControl, withRefreshedWindows } from '../src/control/index.js';
import { createStore } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const workflowId = 'wf-refresh';
const stepId = 'write';
const step = { status: 'failed', attempt: 1, dispatchId: 'ctx_test', taskId: 't_test', window: 'open' };
const snapshot = { status: 'running', runId: 'run_test', steps: { write: step } };
const ended = {
  dispatchId: step.dispatchId,
  taskId: step.taskId,
  runId: snapshot.runId,
  state: 'failed',
  terminal: 'term_test',
  workspace: 'ws_test',
  terminalState: 'released',
  liveness: 'exited',
};

function seed(t) {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  store.initWorkflow(workflowId, {
    plan: { version: 1, steps: [{ id: stepId, access: 'write', paths: ['app.js'] }] },
    source: { submittedBy: 'test' },
  });
  store.writeSnapshot(workflowId, snapshot);
  return store;
}

test('retry resolves orca through PATH and requires fresh matching end evidence', async (t) => {
  const store = seed(t);
  const fake = makeFakeOrca([{ match: ['orchestration', 'worker-show'], stdout: { ok: true, result: ended } }]);
  t.after(fake.cleanup);
  const env = { ...fake.env };
  const [node, script] = JSON.parse(env.ORCA_WORKFLOW_ORCA_ARGV);
  delete env.ORCA_WORKFLOW_ORCA_ARGV;
  delete env.ORCA_CLI_COMMAND;
  const spawn = childProcess.spawn;
  const commands = [];
  const mock = t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
    commands.push(cmd);
    return spawn(node, [script, ...args], options);
  });
  syncBuiltinESMExports();
  try {
    await submitControl({ store, workflowId, stepId, action: 'retry', env });
    assert.deepEqual(commands, ['orca']);
    assert.equal(store.readControlRequests(workflowId).requests.length, 1);
    assert.equal(store.readSnapshot(workflowId).steps.write.window, 'open');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('retry refuses failed probes, unknown or live workers, wrong identity and changes during lookup', async (t) => {
  const store = seed(t);
  const released = { ...step, window: 'released' };
  store.writeSnapshot(workflowId, { ...snapshot, steps: { write: released } });
  for (const workerShow of [
    async () => { throw new Error('offline'); },
    async () => ({ ...ended, liveness: 'unknown', terminalState: 'unknown' }),
    async () => ({ ...ended, liveness: 'alive' }),
    async () => ({ ...ended, dispatchId: 'other' }),
    async () => ({ ...ended, runId: 'other' }),
    async () => ({ ...ended, taskId: 'other' }),
    async () => {
      store.writeSnapshot(workflowId, { ...snapshot, steps: { write: { ...step, attempt: 2, dispatchId: 'new' } } });
      return ended;
    },
  ]) {
    await assert.rejects(submitControl({ store, workflowId, stepId, action: 'retry', orca: { workerShow } }));
  }
  assert.equal(store.readControlRequests(workflowId).requests.length, 0);
});

const recorded = { ...step, terminal: ended.terminal, window: 'released', liveness: 'exited' };
const closed = { handle: ended.terminal, state: 'closed', orphaned: true, connected: false, writable: false,
  exitCause: { kind: 'operator_close' } };

for (const [label, overrides, terminalStatus, expected] of [
  ['exited and reclaimable', { terminalState: 'reclaimable' }, null, true],
  ['unverifiable with operator close', { liveness: 'unverifiable', terminalState: undefined }, closed, true],
  ['unverifiable with release alone', { liveness: 'unverifiable' }, null, false],
  ['unknown with release alone', { liveness: 'unknown' }, null, false],
  ['borrowed', { borrowed: true }, null, false],
  ['retained', { retained: true }, null, false],
  ['live', { liveness: 'alive' }, null, false],
  ['wrong Dispatch', { dispatchId: 'ctx_other' }, null, false],
  ['wrong Task', { taskId: 'task_other' }, null, false],
  ['wrong Run', { runId: 'run_other' }, null, false],
  ['wrong worker terminal', { terminal: 'term_other' }, null, false],
  ['wrong closed terminal', { liveness: 'unverifiable', terminalState: undefined }, { ...closed, handle: 'term_other' }, false],
  ['borrowed operator-close', { liveness: 'unverifiable', terminalState: undefined, mode: 'unsupervised' }, closed, false],
]) {
  test(`retry shares fresh termination evidence for ${label}`, async (t) => {
    const store = seed(t);
    const raw = { ...snapshot, steps: { [stepId]: recorded } };
    store.writeSnapshot(workflowId, raw);
    const orca = {
      workerShow: async () => ({ ...ended, ...overrides }),
      terminalShow: async ({ terminal }) => {
        assert.equal(terminal, recorded.terminal);
        assert.notEqual(terminalStatus, null);
        return { terminal: terminalStatus };
      },
    };
    const refreshed = await refreshStepForControl(raw, stepId, { orca });
    assert.equal(refreshed.steps[stepId].ended, expected);
    assert.equal(availableActions(refreshed, stepId).includes('retry'), expected);
    const submitted = submitControl({ store, workflowId, stepId, action: 'retry', orca });
    if (expected) await submitted;
    else await assert.rejects(submitted, { code: 'ACTION_NOT_AVAILABLE' });
    assert.equal(store.readControlRequests(workflowId).requests.length, Number(expected));
  });
}

test('availableActions ignores persisted end hints and clears a prior proof when lookup fails', async () => {
  const raw = { ...snapshot, steps: { [stepId]: { ...recorded, window: 'open' } } };
  assert.equal(availableActions(raw, stepId).includes('retry'), false);
  const fresh = await refreshStepForControl(raw, stepId, { orca: { workerShow: async () => ended } });
  assert.equal(availableActions(fresh, stepId).includes('retry'), true);
  const lost = await refreshStepForControl(fresh, stepId, { orca: {
    workerShow: async () => { throw new Error('offline'); },
  } });
  assert.equal(lost.steps[stepId].ended, false);
  assert.equal(lost.steps[stepId].liveness, null);
  assert.equal(availableActions(lost, stepId).includes('retry'), false);
});

test('withRefreshedWindows skips released and recycled steps, runs remaining in parallel, and times out cleanly', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owf-refresh-par-'));
  t.after(() => fs.rmSync(scriptDir, { recursive: true, force: true }));
  const logFile = path.join(scriptDir, 'calls.jsonl');
  const fakeScript = path.join(scriptDir, 'fake-orca.mjs');
  fs.writeFileSync(
    fakeScript,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const dispatchIdx = args.indexOf('--dispatch');
const dispatchId = dispatchIdx >= 0 ? args[dispatchIdx + 1] : '';
const mode = process.env.TEST_ORCA_MODE || 'parallel';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'start', dispatchId, t: Date.now() }) + '\\n');
const sleepMs = mode === 'hang' ? 20000 : 250;
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'end', dispatchId, t: Date.now() }) + '\\n');
  console.log(JSON.stringify({
    ok: true,
    result: {
      dispatchId,
      taskId: 'task_' + dispatchId,
      runId: 'run_par',
      state: 'completed',
      terminal: 'term_' + dispatchId,
      workspace: 'ws_1',
      terminalState: 'released',
      liveness: 'exited',
    },
  }));
}, sleepMs);
`,
    'utf8',
  );
  const baseEnv = {
    ...temp.env,
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, fakeScript]),
  };
  const snap = {
    status: 'running',
    runId: 'run_par',
    steps: {
      a: { status: 'accepted', dispatchId: 'ctx_a', taskId: 'task_ctx_a', terminal: 'term_ctx_a', window: 'open' },
      b: { status: 'accepted', dispatchId: 'ctx_b', taskId: 'task_ctx_b', terminal: 'term_ctx_b', window: 'open' },
      c: { status: 'accepted', dispatchId: 'ctx_c', taskId: 'task_ctx_c', terminal: 'term_ctx_c', window: 'released' },
      d: { status: 'accepted', dispatchId: 'ctx_d', taskId: 'task_ctx_d', terminal: 'term_ctx_d', window: 'recycled' },
      e: { status: 'accepted', dispatchId: 'ctx_e', taskId: 'task_ctx_e', terminal: 'term_ctx_e', window: 'unknown' },
    },
  };

  const refreshed = await withRefreshedWindows(snap, { ...baseEnv, TEST_ORCA_MODE: 'parallel' });
  assert.equal(refreshed.steps.a.window, 'released');
  assert.equal(refreshed.steps.b.window, 'released');
  assert.equal(refreshed.steps.c.window, 'released');
  assert.equal(refreshed.steps.d.window, 'recycled');
  assert.equal(refreshed.steps.e.window, 'released');

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const started = lines.filter((l) => l.event === 'start');
  const ended = lines.filter((l) => l.event === 'end');
  assert.deepEqual(started.map((l) => l.dispatchId).sort(), ['ctx_a', 'ctx_b', 'ctx_e']);
  const firstEnd = Math.min(...ended.map((l) => l.t));
  const lastStart = Math.max(...started.map((l) => l.t));
  assert.equal(lastStart < firstEnd, true, `expected parallel start before first end: lastStart=${lastStart}, firstEnd=${firstEnd}`);

  const startHang = Date.now();
  const hung = await withRefreshedWindows(snap, { ...baseEnv, TEST_ORCA_MODE: 'hang' });
  const elapsedHang = Date.now() - startHang;
  assert.equal(elapsedHang < 8000, true, `expected bounded timeout, took ${elapsedHang}ms`);
  assert.equal(hung.steps.a.window, 'open');
  assert.equal(hung.steps.b.window, 'open');
  assert.equal(hung.steps.e.window, 'unknown');
});

test('refreshStepForControl and submitControl report ATTEMPT_NOT_PROVEN_ENDED on terminal failed workflow', async (t) => {
  const store = seed(t);
  const failedSnap = {
    status: 'failed',
    runId: 'run_test',
    steps: { [stepId]: { ...step, window: 'open', liveness: 'alive' } },
  };
  store.writeSnapshot(workflowId, failedSnap);

  const offlineRefreshed = await refreshStepForControl(failedSnap, stepId, {
    orca: { workerShow: async () => { throw new Error('Orca offline'); } },
  });
  assert.equal(offlineRefreshed.steps[stepId].proofError, 'Orca offline');

  await assert.rejects(
    () => submitControl({
      store,
      workflowId,
      stepId,
      action: 'retry',
      orca: { workerShow: async () => { throw new Error('Orca offline'); } },
    }),
    (err) => {
      assert.equal(err.code, 'ATTEMPT_NOT_PROVEN_ENDED');
      assert.match(err.message, /Orca offline/);
      assert.equal(err.details.window, 'unknown');
      assert.equal(err.details.liveness, null);
      assert.equal(err.details.error, 'Orca offline');
      return true;
    },
  );

  const clearedRefreshed = await refreshStepForControl(offlineRefreshed, stepId, {
    orca: { workerShow: async () => ({ ...ended, terminalState: 'retained', liveness: 'alive' }) },
  });
  assert.equal(Object.hasOwn(clearedRefreshed.steps[stepId], 'proofError'), false);

  await assert.rejects(
    () => submitControl({
      store,
      workflowId,
      stepId,
      action: 'retry',
      orca: { workerShow: async () => ({ ...ended, terminalState: 'retained', liveness: 'alive' }) },
    }),
    (err) => {
      assert.equal(err.code, 'ATTEMPT_NOT_PROVEN_ENDED');
      assert.equal(err.details.window, 'retained');
      assert.equal(err.details.liveness, 'alive');
      assert.equal(err.details.error, null);
      return true;
    },
  );
  assert.equal(store.readControlRequests(workflowId).requests.length, 0);
});
