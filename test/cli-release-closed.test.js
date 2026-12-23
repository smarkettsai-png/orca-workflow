import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore, createWriteLockManager } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.once('close', (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function parseEnvelope(res) {
  assert.equal(res.stdout.endsWith('\n'), true);
  assert.equal(res.stdout.trim().includes('\n'), false);
  const body = JSON.parse(res.stdout);
  assert.equal(body.schemaVersion, 1);
  assert.equal(typeof body.ok, 'boolean');
  assert.equal('data' in body, true);
  assert.equal('error' in body, true);
  return body;
}

function seedRetainedFailedWorkflow(store, workspace, workflowId, { runId, userKept = false }) {
  const terminal = `term-${workflowId}`;
  const attempt = 1;
  const dispatchId = 'ctx-closed-1';
  const taskId = 'task-closed-1';
  store.initWorkflow(workflowId, {
    plan: {
      version: 1,
      title: 'Retained failed edit',
      steps: [{
        id: 'edit',
        title: 'Edit file',
        agent: 'antigravity',
        task: 'Edit.',
        access: 'write',
        paths: ['src/app.js'],
        accept: 'report',
        gate: { command: 'node -e "process.exit(0)"' },
      }],
    },
    source: { submittedAt: new Date().toISOString(), workspaceRoot: workspace, submitterTerminal: 'term-sub', host: 'cli' },
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term-coord' } });
  store.appendEvent(workflowId, {
    type: 'dispatched',
    runId,
    stepId: 'edit',
    attempt,
    taskId,
    dispatchId,
    agent: 'antigravity',
    payload: { dispatchId, taskId, terminal, keptOpen: true },
  });
  if (userKept) {
    store.keepWindowOpen(workflowId, terminal);
  }
  store.appendEvent(workflowId, {
    type: 'step_failed',
    runId,
    stepId: 'edit',
    attempt,
    taskId,
    dispatchId,
    payload: { verdict: 'failed', reasons: ['failed gate'] },
  });
  store.writeSnapshot(workflowId, {
    status: 'failed',
    runId,
    coordinatorTerminal: 'term-coord',
    paused: false,
    steps: {
      edit: { status: 'failed', attempt, dispatchId, taskId, terminal, window: 'retained', lockHeld: true, attempts: [] },
    },
  });
  return { terminal, attempt, dispatchId, taskId };
}

function closedInexactShow({ dispatchId, taskId, runId, terminal, overrides = {} }) {
  return {
    dispatchId,
    taskId,
    runId,
    terminal,
    workspace: 'ws-window',
    state: 'failed',
    liveness: 'exited',
    terminalState: 'released',
    observation: { exactWorker: false },
    ...overrides,
  };
}

test('inspect --release releases a settled failed retained step whose terminal is already closed', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const store = createStore(temp.home);
  const locks = createWriteLockManager(temp.home);
  const workflowId = 'wf-rel-closed';
  const runId = 'run-rel-closed';
  const { terminal, attempt, dispatchId, taskId } = seedRetainedFailedWorkflow(store, workspace, workflowId, { runId });
  locks.acquire({ workflowId, stepId: 'edit', attempt, dispatchId, workspaceRoot: workspace, paths: ['src/app.js'], owner: 'coord' });

  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-show'],
      matchContains: [dispatchId, '--full'],
      stdout: {
        ok: true,
        result: closedInexactShow({
          dispatchId,
          taskId,
          runId,
          terminal,
          overrides: { terminalResource: { ownerDispatchId: dispatchId, ownershipState: 'released', releaseState: 'released' } },
        }),
      },
    },
    {
      match: ['orchestration', 'worker-release'],
      matchContains: [dispatchId],
      stdout: {
        ok: true,
        result: { dispatchId, state: 'already_released', processAction: 'none', archive: 'none' },
      },
    },
  ], { env: temp.env });
  t.after(fake.cleanup);

  const res = await runCli(
    ['inspect', workflowId, 'edit', '--release', '--yes', '--json'],
    { cwd: temp.home, env: fake.env },
  );
  assert.equal(res.exitCode, 0);
  const envelope = parseEnvelope(res);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.state, 'released');
  assert.equal(envelope.data.window, 'released');
  assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-release'), true);
  assert.equal(locks.list({ workspaceRoot: workspace }).length, 0);
});

test('inspect --release keeps WINDOW_PROTECTED for protected or unclosed workers with exactWorker false', async (t) => {
  const cases = [
    { name: 'borrowed with released terminal', overrides: { borrowed: true } },
    { name: 'owned false with released terminal', overrides: { owned: false } },
    { name: 'user-kept with released terminal', userKept: true, overrides: {} },
    { name: 'reclaimable unclosed terminal', overrides: { terminalState: 'reclaimable' } },
    { name: 'live liveness with released terminal', overrides: { liveness: 'alive' } },
    { name: 'unverifiable liveness with released terminal', overrides: { liveness: 'unverifiable' } },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (sub) => {
      const temp = makeTempHome();
      sub.after(temp.cleanup);
      const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
      const store = createStore(temp.home);
      const locks = createWriteLockManager(temp.home);
      const workflowId = 'wf-rel-closed-refuse';
      const runId = 'run-rel-closed-refuse';
      const { terminal, attempt, dispatchId, taskId } = seedRetainedFailedWorkflow(store, workspace, workflowId, {
        runId,
        userKept: tc.userKept === true,
      });
      locks.acquire({ workflowId, stepId: 'edit', attempt, dispatchId, workspaceRoot: workspace, paths: ['src/app.js'], owner: 'coord' });

      const fake = makeFakeOrca([
        {
          match: ['orchestration', 'worker-show'],
          matchContains: [dispatchId, '--full'],
          stdout: { ok: true, result: closedInexactShow({ dispatchId, taskId, runId, terminal, overrides: tc.overrides }) },
        },
      ], { env: temp.env });
      sub.after(fake.cleanup);

      const res = await runCli(
        ['inspect', workflowId, 'edit', '--release', '--yes', '--json'],
        { cwd: temp.home, env: fake.env },
      );
      assert.equal(res.exitCode, 4);
      const envelope = parseEnvelope(res);
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error.code, 'WINDOW_PROTECTED');
      assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-release'), false);
      assert.equal(locks.list({ workspaceRoot: workspace }).length, 1);
    });
  }
});

test('inspect --keep-open keeps WINDOW_PROTECTED for closed worker with exactWorker false', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const store = createStore(temp.home);
  const workflowId = 'wf-keep-closed-inexact';
  const runId = 'run-keep-closed-inexact';
  const { terminal, dispatchId, taskId } = seedRetainedFailedWorkflow(store, workspace, workflowId, { runId });
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-show'],
      matchContains: [dispatchId, '--full'],
      stdout: { ok: true, result: closedInexactShow({ dispatchId, taskId, runId, terminal }) },
    },
  ], { env: temp.env });
  t.after(fake.cleanup);

  const res = await runCli(
    ['inspect', workflowId, 'edit', '--keep-open', '--yes', '--json'],
    { cwd: temp.home, env: fake.env },
  );
  assert.equal(res.exitCode, 4);
  const envelope = parseEnvelope(res);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, 'WINDOW_PROTECTED');
  assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-keep-open'), false);
});
