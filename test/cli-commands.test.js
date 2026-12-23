import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));
const CLI = 'node "' + BIN_PATH + '"';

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

function seedWorkflow(store, id) {
  store.initWorkflow(id, {
    plan: {
      version: 1,
      steps: [
        {
          id: 'step-a',
          agent: 'antigravity',
          task: 'inspect',
          access: 'read',
          accept: 'report',
        },
      ],
    },
    source: { submittedBy: 'test' },
  });
}

function setWorkflowCreatedAt(home, id, createdAt) {
  const metaPath = path.join(home, 'workflows', id, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.createdAt = createdAt;
  fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, 'utf8');
}

test('list returns empty array when no workflows exist and creates no files', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const res = await runCli(['list', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    const env = parseEnvelope(res);
    assert.deepEqual(env, {
      schemaVersion: 1,
      ok: true,
      data: { workflows: [] },
      error: null,
    });
    assert.deepEqual(fs.readdirSync(temp.home), []);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('list returns workflows newest first with starting fallback when snapshot is missing', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    store.initWorkflow('wf-old', { plan: { version: 1, steps: [] }, source: 'test' });
    setWorkflowCreatedAt(temp.home, 'wf-old', '2026-01-01T00:00:00.000Z');
    store.writeSnapshot('wf-old', {
      status: 'succeeded',
      runId: 'run-old',
      coordinatorTerminal: 'term-old',
      steps: {},
    });

    store.initWorkflow('wf-mid', { plan: { version: 1, steps: [] }, source: 'test' });
    setWorkflowCreatedAt(temp.home, 'wf-mid', '2026-01-02T00:00:00.000Z');
    store.writeSnapshot('wf-mid', {
      status: 'running',
      runId: 'run-mid',
      coordinatorTerminal: 'term-mid',
      steps: {},
    });

    store.initWorkflow('wf-new', { plan: { version: 1, steps: [] }, source: 'test' });
    setWorkflowCreatedAt(temp.home, 'wf-new', '2026-01-03T00:00:00.000Z');

    const res = await runCli(['list', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    const env = parseEnvelope(res);
    assert.deepEqual(env, {
      schemaVersion: 1,
      ok: true,
      data: {
        workflows: [
          { workflowId: 'wf-new', createdAt: '2026-01-03T00:00:00.000Z', status: 'starting' },
          { workflowId: 'wf-mid', createdAt: '2026-01-02T00:00:00.000Z', status: 'running' },
          { workflowId: 'wf-old', createdAt: '2026-01-01T00:00:00.000Z', status: 'succeeded' },
        ],
      },
      error: null,
    });

    const badFlag = await runCli(['list', '--bogus', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(badFlag.exitCode, 2);
    assert.match(badFlag.stderr, /Unknown option/);
    assert.equal(parseEnvelope(badFlag).error.code, 'INVALID_ARGUMENT');

    const extraArg = await runCli(['list', 'extra', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(extraArg.exitCode, 2);
    assert.equal(parseEnvelope(extraArg).error.code, 'INVALID_ARGUMENT');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('status returns snapshot and controls with and without receipts', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedWorkflow(store, 'wf-status');
    store.appendEvent('wf-status', { type: 'started', payload: null });
    const snapshot = store.writeSnapshot('wf-status', {
      status: 'running',
      runId: 'run-123',
      coordinatorTerminal: 'term-abc',
      steps: {
        'step-a': {
          status: 'running',
          attempt: 1,
          dispatchId: 'ctx-1',
          taskId: 'task-1',
          reason: null,
        },
      },
    });

    store.appendControlRequest('wf-status', {
      requestId: 'req-1',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
    });
    store.appendControlRequest('wf-status', {
      requestId: 'req-2',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 1,
    });
    store.appendControlReceipt('wf-status', {
      requestId: 'req-1',
      action: 'pause',
      outcome: 'applied',
      reason: 'paused before dispatch',
    });

    const res = await runCli(['status', 'wf-status', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    const env = parseEnvelope(res);
    assert.deepEqual(env, {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-status',
        status: 'running',
        startedAt: null,
        runId: 'run-123',
        coordinatorTerminal: 'term-abc',
        steps: {
          'step-a': {
            status: 'running',
            attempt: 1,
            dispatchId: 'ctx-1',
            taskId: 'task-1',
            reason: null,
          },
        },
        lastSeq: snapshot.lastSeq,
        updatedAt: snapshot.updatedAt,
        controls: [
          {
            requestId: 'req-1',
            action: 'pause',
            stepId: null,
            state: 'applied',
            reason: 'paused before dispatch',
          },
          {
            requestId: 'req-2',
            action: 'stop',
            stepId: null,
            state: 'pending',
            reason: null,
          },
        ],
      },
      error: null,
    });

    seedWorkflow(store, 'wf-starting');
    const startingRes = await runCli(['status', 'wf-starting', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(startingRes.exitCode, 0);
    assert.equal(startingRes.stderr, '');
    assert.deepEqual(parseEnvelope(startingRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-starting',
        status: 'starting',
        startedAt: null,
        runId: null,
        coordinatorTerminal: null,
        steps: {},
        lastSeq: 0,
        updatedAt: null,
        controls: [],
      },
      error: null,
    });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('status exits 2 for missing workflow, bad id and bad args without creating files', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const missingId = await runCli(['status', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(missingId.exitCode, 2);
    assert.equal(parseEnvelope(missingId).error.code, 'INVALID_ARGUMENT');

    const badFlag = await runCli(['status', 'wf-1', '--unknown', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(badFlag.exitCode, 2);
    assert.equal(parseEnvelope(badFlag).error.code, 'INVALID_ARGUMENT');

    const badId = await runCli(['status', 'INVALID_ID!', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(badId.exitCode, 2);
    assert.match(badId.stderr, /Invalid workflowId/);
    const badIdEnv = parseEnvelope(badId);
    assert.equal(badIdEnv.ok, false);
    assert.equal(badIdEnv.error.code, 'INVALID_WORKFLOW_ID');

    const notFound = await runCli(['status', 'wf-does-not-exist', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(notFound.exitCode, 2);
    assert.match(notFound.stderr, /not found/);
    const notFoundEnv = parseEnvelope(notFound);
    assert.equal(notFoundEnv.ok, false);
    assert.equal(notFoundEnv.error.code, 'WORKFLOW_NOT_FOUND');

    assert.deepEqual(fs.readdirSync(temp.home), []);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('result handles settled, unsettled, --version and bad versions', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedWorkflow(store, 'wf-unsettled');
    store.writeSnapshot('wf-unsettled', {
      status: 'waiting',
      runId: 'run-wait',
      coordinatorTerminal: 'term-wait',
      steps: {},
    });

    const unsettledRes = await runCli(['result', 'wf-unsettled', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(unsettledRes.exitCode, 0);
    assert.equal(unsettledRes.stderr, '');
    assert.deepEqual(parseEnvelope(unsettledRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-unsettled',
        settled: false,
        status: 'waiting',
        result: null,
        nextAction: CLI + ' status wf-unsettled --json',
      },
      error: null,
    });

    seedWorkflow(store, 'wf-settled');
    const v1 = store.writeResult('wf-settled', {
      status: 'failed',
      steps: {},
      reasons: ['first try failed'],
      pendingCleanup: [],
      deliveries: [],
    });
    const v2 = store.writeResult('wf-settled', {
      status: 'succeeded',
      steps: {},
      reasons: [],
      pendingCleanup: [{ dispatchId: 'ctx-9', hint: 'retained' }],
      deliveries: [],
    });

    const latestRes = await runCli(['result', 'wf-settled', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(latestRes.exitCode, 0);
    assert.equal(latestRes.stderr, '');
    assert.deepEqual(parseEnvelope(latestRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-settled',
        settled: true,
        result: v2,
      },
      error: null,
    });

    const v1Res = await runCli(['result', 'wf-settled', '--version', '1', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(v1Res.exitCode, 0);
    assert.equal(v1Res.stderr, '');
    assert.deepEqual(parseEnvelope(v1Res), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-settled',
        settled: true,
        result: v1,
      },
      error: null,
    });

    const missingVersion = await runCli(['result', 'wf-settled', '--version', '9', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(missingVersion.exitCode, 2);
    assert.equal(parseEnvelope(missingVersion).error.code, 'RESULT_VERSION_NOT_FOUND');

    for (const badArgs of [
      ['result', '--json'],
      ['result', 'wf-settled', '--version', '--json'],
      ['result', 'wf-settled', '--version', '0', '--json'],
      ['result', 'wf-settled', '--version', '-1', '--json'],
      ['result', 'wf-settled', '--version', 'abc', '--json'],
      ['result', 'wf-settled', '--version', '1.5', '--json'],
      ['result', 'wf-settled', '--extra', '--json'],
    ]) {
      const badRes = await runCli(badArgs, { cwd: temp.home, env: temp.env });
      assert.equal(badRes.exitCode, 2);
      const env = parseEnvelope(badRes);
      assert.equal(env.ok, false);
      assert.equal(env.error.code, 'INVALID_ARGUMENT');
      assert.ok(badRes.stderr.length > 0);
    }

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('result returns unsettled state with previousVersion while a retried workflow is running', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedWorkflow(store, 'wf-retry-running');
    const v1 = store.writeResult('wf-retry-running', {
      status: 'failed',
      steps: {},
      reasons: ['attempt 1 failed'],
      pendingCleanup: [],
      deliveries: [],
    });
    store.writeSnapshot('wf-retry-running', {
      status: 'running',
      runId: 'run-retry-2',
      coordinatorTerminal: 'term-retry-2',
      steps: {
        'step-a': {
          status: 'running',
          attempt: 2,
          dispatchId: 'ctx-2',
          taskId: 'task-2',
          reason: null,
        },
      },
    });

    const runningRes = await runCli(['result', 'wf-retry-running', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(runningRes.exitCode, 0);
    assert.equal(runningRes.stderr, '');
    assert.deepEqual(parseEnvelope(runningRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-retry-running',
        settled: false,
        status: 'running',
        result: null,
        nextAction: CLI + ' status wf-retry-running --json',
        previousVersion: 1,
      },
      error: null,
    });

    const versionRes = await runCli(['result', 'wf-retry-running', '--version', '1', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(versionRes.exitCode, 0);
    assert.equal(versionRes.stderr, '');
    assert.deepEqual(parseEnvelope(versionRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-retry-running',
        settled: true,
        result: v1,
      },
      error: null,
    });

    const v2 = store.writeResult('wf-retry-running', {
      status: 'succeeded',
      steps: {},
      reasons: [],
      pendingCleanup: [],
      deliveries: [],
    });
    store.writeSnapshot('wf-retry-running', {
      status: 'succeeded',
      runId: 'run-retry-2',
      coordinatorTerminal: 'term-retry-2',
      steps: {
        'step-a': {
          status: 'succeeded',
          attempt: 2,
          dispatchId: 'ctx-2',
          taskId: 'task-2',
          reason: null,
        },
      },
    });

    const settledRes = await runCli(['result', 'wf-retry-running', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(settledRes.exitCode, 0);
    assert.equal(settledRes.stderr, '');
    assert.deepEqual(parseEnvelope(settledRes), {
      schemaVersion: 1,
      ok: true,
      data: {
        workflowId: 'wf-retry-running',
        settled: true,
        result: v2,
      },
      error: null,
    });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('stop requires --yes, rejects terminal workflows, and appends stop request otherwise', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedWorkflow(store, 'wf-active');
    store.appendEvent('wf-active', { type: 'started', payload: null });
    store.appendEvent('wf-active', { type: 'dispatched', payload: null });
    store.writeSnapshot('wf-active', {
      status: 'running',
      runId: 'run-a',
      coordinatorTerminal: 'term-a',
      steps: {},
    });

    const noYes = await runCli(['stop', 'wf-active', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(noYes.exitCode, 4);
    assert.match(noYes.stderr, /--yes/);
    assert.deepEqual(parseEnvelope(noYes), {
      schemaVersion: 1,
      ok: false,
      data: {
        workflowId: 'wf-active',
        status: 'running',
        nextAction: CLI + ' stop wf-active --yes --json',
      },
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Stopping workflow "wf-active" requires explicit confirmation with --yes.',
      },
    });
    assert.deepEqual(store.readControlRequests('wf-active').requests, []);

    const accepted = await runCli(['stop', 'wf-active', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(accepted.exitCode, 0);
    assert.equal(accepted.stderr, '');
    const acceptedEnv = parseEnvelope(accepted);
    assert.equal(acceptedEnv.ok, true);
    assert.equal(acceptedEnv.data.workflowId, 'wf-active');
    assert.equal(acceptedEnv.data.status, 'pending');
    assert.equal(acceptedEnv.data.nextAction, CLI + ' status wf-active --json');
    assert.match(acceptedEnv.data.requestId, /^req_/);

    const { requests } = store.readControlRequests('wf-active');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].requestId, acceptedEnv.data.requestId);
    assert.equal(requests[0].action, 'stop');
    assert.equal(requests[0].stepId, null);
    assert.equal(requests[0].expectedAttempt, null);
    assert.equal(requests[0].snapshotSeq, 2);

    seedWorkflow(store, 'wf-starting-stop');
    const stopStarting = await runCli(['stop', 'wf-starting-stop', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(stopStarting.exitCode, 0);
    const startingEnv = parseEnvelope(stopStarting);
    const startingReqs = store.readControlRequests('wf-starting-stop').requests;
    assert.equal(startingReqs.length, 1);
    assert.equal(startingReqs[0].requestId, startingEnv.data.requestId);
    assert.equal(startingReqs[0].snapshotSeq, 0);

    for (const status of ['succeeded', 'failed', 'cancelled']) {
      const id = `wf-${status}`;
      seedWorkflow(store, id);
      store.writeSnapshot(id, {
        status,
        runId: `run-${status}`,
        coordinatorTerminal: `term-${status}`,
        steps: {},
      });
      const settledStop = await runCli(['stop', id, '--yes', '--json'], {
        cwd: temp.home,
        env: temp.env,
      });
      assert.equal(settledStop.exitCode, 4);
      const settledEnv = parseEnvelope(settledStop);
      assert.equal(settledEnv.ok, false);
      assert.equal(settledEnv.error.code, 'ALREADY_SETTLED');
      assert.equal(settledEnv.data.workflowId, id);
      assert.equal(settledEnv.data.status, status);
      assert.equal(settledEnv.data.nextAction, CLI + ` status ${id} --json`);
      assert.deepEqual(store.readControlRequests(id).requests, []);
    }

    const badStopId = await runCli(['stop', 'BAD!', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(badStopId.exitCode, 2);
    assert.equal(parseEnvelope(badStopId).error.code, 'INVALID_WORKFLOW_ID');

    const missingStop = await runCli(['stop', 'wf-missing', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(missingStop.exitCode, 2);
    assert.equal(parseEnvelope(missingStop).error.code, 'WORKFLOW_NOT_FOUND');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('run rejects argument errors before loading coordinator', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const cases = [
      ['run', '--json'],
      ['run', '--unknown', '--json'],
      ['run', 'plan.json', '--unknown', '--json'],
      ['run', 'plan.json', '--workspace', '--json'],
      ['run', 'plan.json', 'extra.json', '--json'],
    ];

    for (const args of cases) {
      const res = await runCli(args, { cwd: temp.home, env: temp.env });
      assert.equal(res.exitCode, 2);
      const env = parseEnvelope(res);
      assert.equal(env.ok, false);
      assert.equal(env.error.code, 'INVALID_ARGUMENT');
      assert.ok(res.stderr.length > 0);
      assert.doesNotMatch(res.stderr, /coordinator/i);
    }

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('missing and unknown command messages work', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const missing = await runCli([], { cwd: temp.home, env: temp.env });
    assert.equal(missing.exitCode, 2);
    assert.match(missing.stderr, /Supported commands:/);
    const missingEnv = parseEnvelope(missing);
    assert.equal(missingEnv.ok, false);
    assert.equal(missingEnv.error.code, 'MISSING_COMMAND');
    for (const cmd of [
      '--version',
      '--help',
      'doctor',
      'run',
      'list',
      'status',
      'result',
      'pause',
      'resume',
      'retry',
      'skip',
      'inspect',
      'stop',
      'remove',
    ]) {
      assert.match(missingEnv.error.message, new RegExp(cmd));
    }

    const unknown = await runCli(['unknown-cmd', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(unknown.exitCode, 2);
    assert.match(unknown.stderr, /Unknown command/);
    assert.deepEqual(parseEnvelope(unknown), {
      schemaVersion: 1,
      ok: false,
      data: null,
      error: {
        code: 'UNKNOWN_COMMAND',
        message: 'Unknown command: unknown-cmd',
      },
    });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('result refreshes window states using settlement.runId without changing JSON shape', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const fake = makeFakeOrca([{
    match: ['orchestration', 'worker-show'],
    stdout: {
      ok: true,
      result: {
        dispatchId: 'ctx-settled-1',
        taskId: 'task-settled-1',
        runId: 'run-settled-1',
        state: 'completed',
        terminal: 'term-settled-1',
        workspace: 'ws-1',
        terminalState: 'released',
        liveness: 'exited',
      },
    },
  }], { env: temp.env });
  t.after(fake.cleanup);

  seedWorkflow(store, 'wf-res-refresh');
  const stored = store.writeResult('wf-res-refresh', {
    status: 'succeeded',
    steps: {
      build: {
        status: 'accepted',
        attempt: 1,
        dispatchId: 'ctx-settled-1',
        taskId: 'task-settled-1',
        terminal: 'term-settled-1',
        window: 'open',
      },
    },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
    settlement: {
      runId: 'run-settled-1',
      afterSeq: 1,
      receipts: [],
    },
  });
  store.writeSnapshot('wf-res-refresh', {
    status: 'succeeded',
    runId: 'run-settled-1',
    coordinatorTerminal: 'term-coord',
    steps: {},
  });

  const latestRes = await runCli(['result', 'wf-res-refresh', '--json'], { cwd: temp.home, env: fake.env });
  assert.equal(latestRes.exitCode, 0);
  const latestBody = parseEnvelope(latestRes);
  assert.equal(latestBody.data.result.steps.build.window, 'released');
  assert.equal(Object.hasOwn(latestBody.data.result, 'runId'), false);
  assert.deepEqual(Object.keys(latestBody.data.result), Object.keys(stored));

  const versionRes = await runCli(['result', 'wf-res-refresh', '--version', '1', '--json'], { cwd: temp.home, env: fake.env });
  assert.equal(versionRes.exitCode, 0);
  const versionBody = parseEnvelope(versionRes);
  assert.equal(versionBody.data.result.steps.build.window, 'released');
  assert.equal(Object.hasOwn(versionBody.data.result, 'runId'), false);
  assert.deepEqual(Object.keys(versionBody.data.result), Object.keys(stored));
});

test('run settles definite terminal create rejection as failed so stop rejects it as already settled', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = path.join(temp.home, 'plan.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      version: 1,
      title: 'Inspect workspace',
      steps: [
        {
          id: 'scan',
          title: 'Scan workspace',
          agent: 'antigravity',
          task: 'Inspect.',
          access: 'read',
          accept: 'report',
        },
      ],
    }),
    'utf8',
  );
  const fake = makeFakeOrca(
    [
      {
        match: ['agent', 'installed'],
        stdout: { ok: true, result: { agents: [{ id: 'antigravity', name: 'Antigravity', default: true }] } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        stdout: {
          ok: false,
          error: { code: 'worktree_not_found', message: 'Worktree does not exist.' },
        },
        exitCode: 1,
      },
    ],
    { env: temp.env },
  );

  try {
    const runRes = await runCli(['run', planPath, '--workspace', workspace, '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(runRes.exitCode, 5);
    const runEnv = parseEnvelope(runRes);
    assert.equal(runEnv.ok, false);
    assert.equal(runEnv.error.code, 'COORDINATOR_START_FAILED');
    assert.match(runEnv.error.message, /Worktree does not exist\./);
    assert.equal(runEnv.data.status, 'failed');
    assert.equal(runEnv.data.orcaCode, 'worktree_not_found');
    assert.deepEqual(runEnv.data.reasons, ['Worktree does not exist.']);

    const stopRes = await runCli(['stop', runEnv.data.workflowId, '--yes', '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(stopRes.exitCode, 4);
    const stopEnv = parseEnvelope(stopRes);
    assert.equal(stopEnv.error.code, 'ALREADY_SETTLED');
    assert.equal(stopEnv.data.status, 'failed');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
