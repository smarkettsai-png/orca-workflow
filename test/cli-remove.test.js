import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore, createWriteLockManager } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));
const WORKFLOW_ID = 'wf-remove';
const RUN_ID = 'run_remove';
const TERMINAL = 'term_worker';

function setup(t, { status = 'unknown', rules = [], workers = [] } = {}) {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const store = createStore(temp.home);
  const locks = createWriteLockManager(temp.home);
  store.initWorkflow(WORKFLOW_ID, {
    plan: { version: 1, title: 'Remove', steps: [{ id: 'edit' }] },
    source: { workspaceRoot: workspace },
  });
  store.appendEvent(WORKFLOW_ID, {
    type: 'dispatched', runId: RUN_ID, stepId: 'edit', attempt: 1, dispatchId: 'ctx_1', payload: { terminal: TERMINAL },
  });
  store.writeSnapshot(WORKFLOW_ID, {
    status, runId: RUN_ID, steps: { edit: { status: 'unknown', attempt: 2, dispatchId: null } },
  });
  fs.mkdirSync(path.join(temp.home, 'specs', WORKFLOW_ID), { recursive: true });
  fs.writeFileSync(path.join(temp.home, 'specs', WORKFLOW_ID, 'edit-1.md'), 'spec');
  for (const [workflowId, file] of [[WORKFLOW_ID, 'a.js'], ['wf-other', 'b.js']]) {
    locks.acquire({ workflowId, stepId: 'edit', attempt: 2, workspaceRoot: workspace, paths: [file] });
  }
  const fake = makeFakeOrca([
    { match: ['orchestration', 'worker-list'], matchContains: ['--run', RUN_ID], stdout: { ok: true, result: { workers } } },
    ...rules,
  ], { env: temp.env });
  t.after(fake.cleanup);
  const remove = (...flags) => {
    const res = spawnSync(process.execPath, [BIN_PATH, 'remove', WORKFLOW_ID, ...flags, '--json'], {
      cwd: temp.home, env: fake.env, encoding: 'utf8', windowsHide: true,
    });
    return { exitCode: res.status, ...JSON.parse(res.stdout) };
  };
  const assertKept = () => {
    assert.equal(store.listWorkflows().length, 1);
    assert.equal(locks.listAll().length, 2);
  };
  return { home: temp.home, store, locks, remove, assertKept };
}

function terminalShow(terminal, state) {
  return {
    match: ['terminal', 'show'], matchContains: [terminal],
    stdout: { ok: true, result: { terminal: { handle: terminal, state } } },
  };
}

test('remove archives a settled workflow and releases only its own lock', (t) => {
  const { home, store, locks, remove } = setup(t, { rules: [terminalShow(TERMINAL, 'closed')] });
  const res = remove('--yes');
  assert.equal(res.exitCode, 0, JSON.stringify(res));
  assert.deepEqual(store.listWorkflows(), []);
  assert.deepEqual(locks.listAll().map((lock) => lock.workflowId), ['wf-other']);
  assert.equal(res.data.removedTo, path.join(home, 'removed', WORKFLOW_ID));
  assert.equal(fs.existsSync(path.join(res.data.removedTo, 'workflow', 'events.jsonl')), true);
  assert.equal(fs.existsSync(path.join(res.data.removedTo, 'specs', 'edit-1.md')), true);
});

test('remove requires --yes', (t) => {
  const { remove, assertKept } = setup(t);
  assert.equal(remove().error.code, 'CONFIRMATION_REQUIRED');
  assertKept();
});

test('remove refuses a workflow that has not settled', (t) => {
  const { remove, assertKept } = setup(t, { status: 'running' });
  assert.equal(remove('--yes').error.code, 'WORKFLOW_NOT_SETTLED');
  assertKept();
});

test('remove refuses while the coordinator is alive', (t) => {
  const { store, remove, assertKept } = setup(t);
  store.acquireOwnership(WORKFLOW_ID, { owner: 'coordinator', pid: process.pid });
  assert.equal(remove('--yes').error.code, 'COORDINATOR_LIVE');
  assertKept();
});

test('remove refuses a recorded worker that is still running and gives ownership back', (t) => {
  const { store, remove, assertKept } = setup(t, { rules: [terminalShow(TERMINAL, 'running')] });
  const res = remove('--yes');
  assert.equal(res.error.code, 'WORKER_NOT_ENDED');
  assert.deepEqual(res.data.workers, [{ dispatchId: 'ctx_1', terminal: TERMINAL }]);
  assert.equal(store.readOwnership(WORKFLOW_ID), null);
  assertKept();
});

test('remove refuses a running worker that only Orca knows about', (t) => {
  const { remove, assertKept } = setup(t, {
    workers: [{ dispatchId: 'ctx_2', terminal: 'term_lost' }],
    rules: [terminalShow(TERMINAL, 'closed'), terminalShow('term_lost', 'running')],
  });
  assert.deepEqual(remove('--yes').data.workers, [{ dispatchId: 'ctx_2', terminal: 'term_lost' }]);
  assertKept();
});

test('remove refuses when Orca cannot list the workers', (t) => {
  const { store, remove, assertKept } = setup(t);
  store.writeSnapshot(WORKFLOW_ID, { status: 'unknown', runId: 'run_unlisted', steps: {} });
  assert.equal(remove('--yes').ok, false);
  assertKept();
});
