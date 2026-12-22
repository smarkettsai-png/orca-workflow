import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildCoordinatorCommand, startTakeoverCoordinator, submitWorkflow } from '../src/coordinator/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

function writePlan(dir, name, plan) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, JSON.stringify(plan, null, 2), 'utf8');
  return filePath;
}

const INSTALLED_AGENTS_OK = {
  ok: true,
  result: {
    agents: [
      { id: 'antigravity', name: 'Antigravity', default: true },
    ],
  },
};

function validReadPlan() {
  return {
    version: 1,
    title: 'Inspect repository layout',
    steps: [
      {
        id: 'scan',
        title: 'Scan repository',
        agent: 'antigravity',
        task: 'Inspect repository layout.',
        access: 'read',
        accept: 'report',
      },
    ],
  };
}

test('buildCoordinatorCommand formats both platforms and rejects unsafe quotes', () => {
  const winCmd = buildCoordinatorCommand({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    scriptPath: 'C:\\repo\\bin\\orca-workflow-coordinator.js',
    workflowId: 'wf-123',
    home: 'C:\\Users\\Alice\\orca workflow',
    platform: 'win32',
  });
  assert.equal(
    winCmd,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\bin\\orca-workflow-coordinator.js" wf-123 --home "C:\\Users\\Alice\\orca workflow" & exit',
  );

  const posixCmd = buildCoordinatorCommand({
    nodePath: '/usr/local/bin/node',
    scriptPath: '/opt/orca workflow/bin/orca-workflow-coordinator.js',
    workflowId: 'wf-123',
    home: '/home/alice/.local/state/orca-workflow',
    platform: 'linux',
  });
  assert.equal(
    posixCmd,
    "'/usr/local/bin/node' '/opt/orca workflow/bin/orca-workflow-coordinator.js' wf-123 --home '/home/alice/.local/state/orca-workflow'; exit",
  );

  assert.throws(() =>
    buildCoordinatorCommand({
      nodePath: 'C:\\bad"node.exe',
      scriptPath: 'C:\\script.js',
      workflowId: 'wf-1',
      home: 'C:\\home',
      platform: 'win32',
    }),
  );
  assert.throws(() =>
    buildCoordinatorCommand({
      nodePath: 'C:\\node.exe',
      scriptPath: 'C:\\script.js',
      workflowId: 'wf-1',
      home: 'C:\\home\\%TEMP%',
      platform: 'win32',
    }),
  );
  assert.throws(() =>
    buildCoordinatorCommand({
      nodePath: '/usr/bin/node',
      scriptPath: "/tmp/a'b/coord.js",
      workflowId: 'wf-1',
      home: '/tmp/home',
      platform: 'linux',
    }),
  );
  assert.throws(() =>
    buildCoordinatorCommand({
      nodePath: '/usr/bin/node',
      scriptPath: '/tmp/coord.js',
      workflowId: '../bad',
      home: '/tmp/home',
      platform: 'linux',
    }),
  );
});

test('submitWorkflow accepts multi-step and write plans and rejects out-of-workspace paths', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: 'term_coord_write' },
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_write' } } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_coord_write' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_coord_write' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_write_1',
            taskId: 'task_write_1',
            runId: 'run_coord_write',
            state: 'ready',
            agent: 'antigravity',
            mode: 'terminal',
            terminal: 'term_worker_write',
            workspace: 'ws_1::ws',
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
                id: 'msg_write_done',
                type: 'worker_done',
                subject: 'Done',
                body: JSON.stringify({
                  summary: 'Edited notes.txt.',
                  evidence: ['notes.txt:1'],
                  checks: [],
                  blockers: [],
                }),
                payload: {
                  taskId: 'task_write_1',
                  dispatchId: 'ctx_write_1',
                  outcome: 'succeeded',
                  filesModified: ['notes.txt'],
                },
              },
            ],
          },
        },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_submitter_write' } },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const before = snapshotRepo();

  try {
    const escapedPlanPath = writePlan(temp.home, 'escaped-write.json', {
      version: 1,
      title: 'Escape workspace test',
      steps: [
        {
          id: 'edit',
          title: 'Write outside workspace',
          agent: 'antigravity',
          task: 'Escape workspace.',
          access: 'write',
          paths: ['../outside.txt'],
          accept: 'review',
        },
      ],
    });

    await assert.rejects(
      () => submitWorkflow({ planPath: escapedPlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'PLAN_INVALID');
        assert.equal(error.exitCode, 2);
        return true;
      },
    );

    const store = createStore(temp.home);
    assert.deepEqual(store.listWorkflows(), []);
    assert.equal(fake.readCalls().length, 0);

    const writePlanPath = writePlan(temp.home, 'write.json', {
      version: 1,
      title: 'Edit notes file',
      steps: [
        {
          id: 'edit',
          title: 'Update notes.txt',
          agent: 'antigravity',
          task: 'Edit file.',
          access: 'write',
          paths: ['notes.txt'],
          accept: 'review',
        },
      ],
    });

    const submitted = await submitWorkflow({
      planPath: writePlanPath,
      workspaceRoot: workspace,
      env: fake.env,
      home: temp.home,
      readyTimeoutMs: 10000,
    });
    assert.equal(submitted.status, 'running');
    assert.equal(submitted.runId, 'run_coord_write');

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const snap = store.readSnapshot(submitted.workflowId);
      if (snap?.steps?.edit?.status === 'awaiting_acceptance') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const waitingSnap = store.readSnapshot(submitted.workflowId);
    assert.equal(waitingSnap.status, 'waiting');
    assert.equal(waitingSnap.paused, false);
    assert.equal(waitingSnap.steps.edit.status, 'awaiting_acceptance');

    store.appendControlRequest(submitted.workflowId, {
      requestId: 'req_accept_edit',
      action: 'accept',
      stepId: 'edit',
      expectedAttempt: 1,
      snapshotSeq: waitingSnap.lastSeq,
      params: {},
    });

    const settleDeadline = Date.now() + 10000;
    while (Date.now() < settleDeadline) {
      const snap = store.readSnapshot(submitted.workflowId);
      if (snap?.status === 'succeeded' && store.readOwnership(submitted.workflowId) === null) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(store.readSnapshot(submitted.workflowId).status, 'succeeded');

    const closeDeadline = Date.now() + 5000;
    while (
      !fake.readCalls().some((c) => c.argv[1] === 'close') &&
      Date.now() < closeDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    const twoStepMissingAgentPath = writePlan(temp.home, 'two-step-missing-agent.json', {
      version: 1,
      title: 'Two-step missing agent',
      steps: [
        {
          id: 'step-a',
          title: 'Read A',
          agent: 'antigravity',
          task: 'Read A.',
          access: 'read',
          accept: 'report',
        },
        {
          id: 'step-b',
          title: 'Read B',
          agent: 'copilot',
          task: 'Read B.',
          access: 'read',
          accept: 'report',
          dependsOn: ['step-a'],
        },
      ],
    });
    const fakeOnlyAgy = makeFakeOrca(
      [{ match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 }],
      { env: temp.env },
    );
    try {
      await assert.rejects(
        () =>
          submitWorkflow({
            planPath: twoStepMissingAgentPath,
            workspaceRoot: workspace,
            env: fakeOnlyAgy.env,
            home: temp.home,
          }),
        (error) => {
          assert.equal(error.code, 'AGENT_NOT_INSTALLED');
          assert.equal(error.exitCode, 3);
          assert.equal(error.details.agent, 'copilot');
          return true;
        },
      );
    } finally {
      fakeOnlyAgy.cleanup();
    }

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('submitWorkflow validates plan readability, JSON validity, workspace, Orca availability, and agent', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['agent', 'installed'],
        stdout: { ok: true, result: { agents: [{ id: 'copilot', name: 'Copilot', default: false }] } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['agent', 'installed'],
        stderr: 'runtime offline',
        exitCode: 1,
      },
    ],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));

  try {
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath: path.join(temp.home, 'missing.json'),
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
        }),
      (error) => {
        assert.equal(error.code, 'PLAN_FILE_UNREADABLE');
        assert.equal(error.exitCode, 2);
        return true;
      },
    );

    const invalidPlanPath = writePlan(temp.home, 'bad.json', { version: 2, steps: [] });
    await assert.rejects(
      () => submitWorkflow({ planPath: invalidPlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'PLAN_INVALID');
        assert.equal(error.exitCode, 2);
        assert.ok(Array.isArray(error.details.diagnostics));
        assert.ok(error.details.diagnostics.length > 0);
        return true;
      },
    );

    const goodPlanPath = writePlan(temp.home, 'good.json', validReadPlan());
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath: goodPlanPath,
          workspaceRoot: path.join(temp.home, 'no-such-dir'),
          env: fake.env,
          home: temp.home,
        }),
      (error) => {
        assert.equal(error.code, 'WORKSPACE_INVALID');
        assert.equal(error.exitCode, 2);
        return true;
      },
    );

    await assert.rejects(
      () => submitWorkflow({ planPath: goodPlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'AGENT_NOT_INSTALLED');
        assert.equal(error.exitCode, 3);
        return true;
      },
    );

    await assert.rejects(
      () => submitWorkflow({ planPath: goodPlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'ORCA_UNAVAILABLE');
        assert.equal(error.exitCode, 3);
        return true;
      },
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('terminal create succeeding without spawning coordinator throws COORDINATOR_NOT_READY with workflowId', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_ghost' } } },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'plan.json', validReadPlan());
  const before = snapshotRepo();

  try {
    let thrown = null;
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 350,
        }),
      (error) => {
        thrown = error;
        assert.equal(error.code, 'COORDINATOR_NOT_READY');
        assert.equal(error.exitCode, 5);
        assert.equal(typeof error.details.workflowId, 'string');
        assert.ok(error.details.workflowId.length > 0);
        return true;
      },
    );

    const store = createStore(temp.home);
    const snap = store.readSnapshot(thrown.details.workflowId);
    assert.equal(snap.status, 'starting');
    assert.equal(snap.coordinatorTerminal, null);
    const created = store
      .readEvents(thrown.details.workflowId)
      .events.find((event) => event.type === 'coordinator_terminal_created');
    assert.equal(created.payload.coordinatorTerminal, 'term_ghost');
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('submitWorkflow stores host cli and origin null when origin is omitted', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_ghost_origin' } } },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'plan.json', validReadPlan());

  try {
    let workflowId = null;
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 100,
        }),
      (error) => {
        workflowId = error.details.workflowId;
        assert.equal(error.code, 'COORDINATOR_NOT_READY');
        return true;
      },
    );

    const store = createStore(temp.home);
    const source = store.readSource(workflowId);
    assert.equal(source.host, 'cli');
    assert.equal(source.origin, null);
    assert.equal(typeof source.submittedAt, 'string');
    assert.equal(typeof source.workspaceRoot, 'string');

    let piWorkflowId = null;
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 100,
          origin: {
            host: 'pi',
            sessionId: 'sess_123',
            sessionFile: '/tmp/sess_123.jsonl',
          },
        }),
      (error) => {
        piWorkflowId = error.details.workflowId;
        assert.equal(error.code, 'COORDINATOR_NOT_READY');
        return true;
      },
    );

    const piSource = store.readSource(piWorkflowId);
    assert.equal(piSource.host, 'pi');
    assert.deepEqual(piSource.origin, {
      sessionId: 'sess_123',
      sessionFile: '/tmp/sess_123.jsonl',
    });
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

async function waitForWorkflowIdle(store, workflowId, timeoutMs = 10000) {
  if (!workflowId) {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = store.readSnapshot(workflowId);
    const owner = store.readOwnership(workflowId);
    if (owner === null && snap && ['succeeded', 'failed', 'cancelled', 'unknown'].includes(snap.status)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

async function stopAndWait(store, workflowId) {
  if (!workflowId) {
    return;
  }
  try {
    const owner = store.readOwnership(workflowId);
    if (owner !== null) {
      const snap = store.readSnapshot(workflowId);
      store.appendControlRequest(workflowId, {
        requestId: `req_cleanup_${Date.now()}`,
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: snap?.lastSeq ?? 0,
        params: {},
      });
    }
  } catch {
  }
  await waitForWorkflowIdle(store, workflowId, 5000);
}

function makeFastFailOrcaEnv(baseEnv, handle, runId) {
  const script = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(1);
const key = args.slice(0, 2).join(' ');
if (key === 'agent installed') {
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: [{ id: 'antigravity', name: 'Antigravity', default: true }] } }));
} else if (key === 'terminal create') {
  const cmd = args[args.indexOf('--command') + 1];
  const m = cmd.match(/(\\S+)\\s+--home\\s+(?:"([^"]+)"|'([^']+)')/);
  const wfDir = path.join(m[2] ?? m[3], 'workflows', m[1]);
  const snapPath = path.join(wfDir, 'snapshot.json');
  const resPath = path.join(wfDir, 'result-1.json');
  const launcher = "require('node:child_process').spawn(process.argv[1], { shell: true, stdio: 'ignore', windowsHide: true }).on('exit', (c) => process.exit(c ?? 0));";
  const child = spawn(process.execPath, ['-e', launcher, cmd], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ORCA_TERMINAL_HANDLE: ${JSON.stringify(handle)} },
  });
  child.unref();
  const deadline = Date.now() + 10000;
  const poll = () => {
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      if (snap.status === 'failed' && fs.existsSync(resPath)) {
        process.stdout.write(JSON.stringify({ ok: true, result: { terminal: { handle: ${JSON.stringify(handle)} } } }));
        return;
      }
    } catch {}
    if (Date.now() >= deadline) {
      process.stderr.write('timed out waiting for fast fail snapshot');
      process.exit(1);
    }
    setTimeout(poll, 20);
  };
  poll();
} else if (key === 'orchestration run-create' || key === 'orchestration run-current') {
  process.stdout.write(JSON.stringify({ ok: true, result: { runId: ${JSON.stringify(runId)} } }));
} else if (key === 'terminal close') {
  process.stdout.write(JSON.stringify({ ok: true, result: {} }));
} else {
  process.exit(64);
}
`;
  return {
    ...baseEnv,
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, '-e', script]),
  };
}

test('submitWorkflow returns failed snapshot with runId as a normal submission', async () => {
  const temp = makeTempHome();
  const otherPlatform = process.platform === 'win32' ? 'unix' : 'windows';
  const orcaEnv = makeFastFailOrcaEnv(
    { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_submitter_fast_fail' },
    'term_coord_fast_fail',
    'run_fast_fail',
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'fast-fail-gate.json', {
    version: 1,
    title: 'Fast fail gate check',
    steps: [
      {
        id: 'gated',
        title: 'Run gated check',
        agent: 'antigravity',
        task: 'Run gated check.',
        access: 'read',
        accept: 'report',
        gate: { command: { [otherPlatform]: 'echo ok' } },
      },
    ],
  });
  const store = createStore(temp.home);
  let workflowId = null;

  try {
    const submitted = await submitWorkflow({
      planPath,
      workspaceRoot: workspace,
      env: orcaEnv,
      home: temp.home,
      readyTimeoutMs: 10000,
    });
    workflowId = submitted.workflowId;
    assert.equal(submitted.status, 'failed');
    assert.equal(submitted.runId, 'run_fast_fail');
    const latestResult = store.readLatestResult(workflowId);
    assert.ok(latestResult);
    assert.equal(latestResult.status, 'failed');
    assert.ok(latestResult.reasons.some((reason) => /has no command for/i.test(reason)));
  } finally {
    const ids = store.listWorkflows().map((entry) => entry.workflowId);
    for (const id of ids) {
      await stopAndWait(store, id);
    }
    temp.cleanup();
  }
});

test('submitWorkflow includes stored reasons when coordinator fails before binding runId', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        spawnCommand: true,
        env: { ORCA_TERMINAL_HANDLE: '' },
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_no_env' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_submitter_no_env' } },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'prebind-fail.json', validReadPlan());
  const store = createStore(temp.home);
  let workflowId = null;

  try {
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 10000,
        }),
      (error) => {
        workflowId = error.details.workflowId;
        assert.equal(error.code, 'COORDINATOR_START_FAILED');
        assert.equal(error.exitCode, 5);
        assert.equal(error.details.status, 'failed');
        assert.equal(error.details.runId, null);
        assert.ok(Array.isArray(error.details.reasons));
        assert.ok(error.details.reasons.some((reason) => reason.includes('ORCA_TERMINAL_HANDLE')));
        assert.match(error.message, /ORCA_TERMINAL_HANDLE/);
        return true;
      },
    );
  } finally {
    await stopAndWait(store, workflowId);
    fake.cleanup();
    temp.cleanup();
  }
});

test('definite Orca terminal create rejection settles workflow as failed with result and reason', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: {
          ok: false,
          error: {
            code: 'worktree_not_found',
            message: 'Worktree does not exist.',
          },
        },
        exitCode: 1,
      },
    ],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'reject-create.json', validReadPlan());
  const store = createStore(temp.home);

  try {
    let thrown = null;
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 5000,
        }),
      (error) => {
        thrown = error;
        assert.equal(error.code, 'COORDINATOR_START_FAILED');
        assert.equal(error.exitCode, 5);
        assert.equal(typeof error.details.workflowId, 'string');
        assert.equal(error.details.status, 'failed');
        assert.equal(error.details.orcaCode, 'worktree_not_found');
        assert.deepEqual(error.details.reasons, ['Worktree does not exist.']);
        assert.match(error.message, /Worktree does not exist\./);
        return true;
      },
    );

    const workflowId = thrown.details.workflowId;
    const snap = store.readSnapshot(workflowId);
    assert.equal(snap.status, 'failed');
    assert.equal(snap.runId, null);
    assert.equal(snap.steps.scan.status, 'failed');
    assert.equal(snap.steps.scan.reason, 'Worktree does not exist.');

    const result = store.readLatestResult(workflowId);
    assert.ok(result);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.reasons, ['Worktree does not exist.']);
    assert.equal(result.steps.scan.status, 'failed');
    assert.deepEqual(result.steps.scan.reasons, ['Worktree does not exist.']);

    const failEvent = store
      .readEvents(workflowId)
      .events.find((event) => event.type === 'coordinator_start_failed');
    assert.ok(failEvent);
    assert.equal(failEvent.payload.orcaCode, 'worktree_not_found');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('ambiguous Orca terminal create failures keep workflow starting and report unknown start', async () => {
  const cases = [
    {
      name: 'unparseable output',
      rule: {
        match: ['terminal', 'create'],
        stdout: 'not-json{{{',
        exitCode: 0,
      },
    },
    {
      name: 'killed CLI without envelope',
      rule: {
        match: ['terminal', 'create'],
        stderr: 'terminated',
        exitCode: 137,
      },
    },
    {
      name: 'runtime timeout envelope',
      rule: {
        match: ['terminal', 'create'],
        stdout: { ok: false, error: { code: 'runtime_timeout', message: 'Timed out waiting for the Orca runtime.' } },
        exitCode: 1,
      },
    },
  ];

  for (const item of cases) {
    const temp = makeTempHome();
    const fake = makeFakeOrca(
      [
        { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
        item.rule,
      ],
      { env: temp.env },
    );
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const planPath = writePlan(temp.home, 'ambiguous-create.json', validReadPlan());
    const store = createStore(temp.home);

    try {
      let thrown = null;
      await assert.rejects(
        () =>
          submitWorkflow({
            planPath,
            workspaceRoot: workspace,
            env: fake.env,
            home: temp.home,
            readyTimeoutMs: 5000,
          }),
        (error) => {
          thrown = error;
          assert.equal(error.code, 'COORDINATOR_START_FAILED', item.name);
          assert.equal(error.exitCode, 5, item.name);
          assert.equal(typeof error.details.workflowId, 'string', item.name);
          assert.equal(error.details.startOutcome, 'unknown', item.name);
          assert.match(error.message, /unknown/i, item.name);
          assert.match(error.message, /may still be running/i, item.name);
          assert.match(error.message, /do not submit/i, item.name);
          assert.ok(error.message.includes(`status ${error.details.workflowId} --json`), item.name);
          return true;
        },
      );

      const workflowId = thrown.details.workflowId;
      const snap = store.readSnapshot(workflowId);
      assert.equal(snap.status, 'starting', item.name);
      assert.equal(store.readLatestResult(workflowId), null, item.name);

      const failEvent = store
        .readEvents(workflowId)
        .events.find((event) => event.type === 'coordinator_start_failed');
      assert.ok(failEvent, item.name);
      assert.equal(failEvent.payload.outcome, 'unknown', item.name);
    } finally {
      fake.cleanup();
      temp.cleanup();
    }
  }
});

test('COORDINATOR_NOT_READY leaves terminal open and warns not to resubmit with status command', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_slow_ready' } } },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'slow-ready.json', validReadPlan());

  try {
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 120,
        }),
      (error) => {
        assert.equal(error.code, 'COORDINATOR_NOT_READY');
        assert.equal(error.exitCode, 5);
        assert.equal(error.details.coordinatorTerminal, 'term_slow_ready');
        assert.match(error.message, /may still be running/i);
        assert.match(error.message, /do not submit/i);
        assert.ok(error.message.includes(`status ${error.details.workflowId} --json`));
        return true;
      },
    );

    assert.equal(
      fake.readCalls().some((call) => call.argv[0] === 'terminal' && call.argv[1] === 'close'),
      false,
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('submitWorkflow and startTakeoverCoordinator use plan title and fall back to Untitled', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'titled-plan.json', validReadPlan());
  const fake = makeFakeOrca(
    [
      { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
      {
        match: ['terminal', 'show'],
        stdout: { ok: true, result: { terminal: { handle: 'term_old', alive: false, state: 'closed' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_new_title' } } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'close'],
        stdout: { ok: true, result: {} },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );

  try {
    await assert.rejects(
      () =>
        submitWorkflow({
          planPath,
          workspaceRoot: workspace,
          env: fake.env,
          home: temp.home,
          readyTimeoutMs: 80,
        }),
      (error) => error.code === 'COORDINATOR_NOT_READY',
    );

    const store = createStore(temp.home);
    const legacyId = newWorkflowId();
    store.initWorkflow(legacyId, {
      plan: {
        version: 1,
        steps: [
          {
            id: 'scan',
            agent: 'antigravity',
            task: 'Legacy untitled workflow.',
            access: 'read',
            accept: 'report',
          },
        ],
      },
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: workspace,
        submitterTerminal: 'term_sub',
        host: 'cli',
      },
    });
    store.appendEvent(legacyId, { type: 'submitted', payload: { host: 'cli' } });
    store.writeSnapshot(legacyId, {
      status: 'running',
      runId: 'run_legacy',
      coordinatorTerminal: 'term_old',
      paused: false,
      steps: { scan: { status: 'pending', attempt: 0 } },
    });

    await assert.rejects(
      () =>
        startTakeoverCoordinator({
          workflowId: legacyId,
          home: temp.home,
          env: fake.env,
          readyTimeoutMs: 80,
        }),
      (error) => error.code === 'COORDINATOR_NOT_READY',
    );

    const titledId = newWorkflowId();
    store.initWorkflow(titledId, {
      plan: {
        version: 1,
        title: 'Resume release checks',
        steps: [
          {
            id: 'scan',
            title: 'Run checks',
            agent: 'antigravity',
            task: 'Titled takeover workflow.',
            access: 'read',
            accept: 'report',
          },
        ],
      },
      source: {
        submittedAt: new Date().toISOString(),
        workspaceRoot: workspace,
        submitterTerminal: 'term_sub',
        host: 'cli',
      },
    });
    store.appendEvent(titledId, { type: 'submitted', payload: { host: 'cli' } });
    store.writeSnapshot(titledId, {
      status: 'running',
      runId: 'run_titled',
      coordinatorTerminal: 'term_old',
      paused: false,
      steps: { scan: { status: 'pending', attempt: 0 } },
    });

    await assert.rejects(
      () =>
        startTakeoverCoordinator({
          workflowId: titledId,
          home: temp.home,
          env: fake.env,
          readyTimeoutMs: 80,
        }),
      (error) => error.code === 'COORDINATOR_NOT_READY',
    );

    const createTitles = fake
      .readCalls()
      .filter((call) => call.argv[0] === 'terminal' && call.argv[1] === 'create')
      .map((call) => call.argv[call.argv.indexOf('--title') + 1]);
    assert.deepEqual(createTitles, ['Inspect repository layout', 'Untitled', 'Resume release checks']);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('submitWorkflow retries transient agent installed errors without retrying terminal create', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'retry-plan.json', validReadPlan());
  const restartStderr = 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.';
  const fake = makeFakeOrca([
    { match: ['agent', 'installed'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['agent', 'installed'], once: true, stderr: restartStderr, exitCode: 1 },
    { match: ['agent', 'installed'], once: true, stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
    { match: ['terminal', 'create'], once: true, stderr: restartStderr, exitCode: 1 },
  ], { env: temp.env });

  try {
    await assert.rejects(
      () => submitWorkflow({
        planPath,
        workspaceRoot: workspace,
        env: fake.env,
        home: temp.home,
        agentsRetryTimeoutMs: 5000,
      }),
      (error) => error.code === 'COORDINATOR_START_FAILED',
    );
    const calls = fake.readCalls();
    assert.equal(calls.filter((c) => c.argv[0] === 'agent' && c.argv[1] === 'installed').length, 3);
    assert.equal(calls.filter((c) => c.argv[0] === 'terminal' && c.argv[1] === 'create').length, 1);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('submitWorkflow gives up retrying agent installed after agentsRetryTimeoutMs', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = writePlan(temp.home, 'retry-timeout.json', validReadPlan());
  const fake = makeFakeOrca([
    { match: ['agent', 'installed'], stderr: 'Orca is restarting (an update or relaunch is in progress).', exitCode: 1 },
  ], { env: temp.env });

  try {
    await assert.rejects(
      () => submitWorkflow({
        planPath,
        workspaceRoot: workspace,
        env: fake.env,
        home: temp.home,
        agentsRetryTimeoutMs: 250,
      }),
      (error) => error.code === 'ORCA_UNAVAILABLE',
    );
    assert.ok(fake.readCalls().filter((c) => c.argv[0] === 'agent' && c.argv[1] === 'installed').length >= 2);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
