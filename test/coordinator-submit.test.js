import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildCoordinatorCommand, submitWorkflow } from '../src/coordinator/index.js';
import { createStore } from '../src/store/index.js';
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
    steps: [
      {
        id: 'scan',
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

test('two-step and write-access plans fail with PHASE_UNSUPPORTED and create no workflow', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [{ match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 }],
    { env: temp.env },
  );
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const before = snapshotRepo();

  try {
    const twoStepPlanPath = writePlan(temp.home, 'two-step.json', {
      version: 1,
      steps: [
        {
          id: 'step-a',
          agent: 'antigravity',
          task: 'Read A.',
          access: 'read',
          accept: 'report',
        },
        {
          id: 'step-b',
          agent: 'antigravity',
          task: 'Read B.',
          access: 'read',
          accept: 'report',
          dependsOn: ['step-a'],
        },
      ],
    });
    const writePlanPath = writePlan(temp.home, 'write.json', {
      version: 1,
      steps: [
        {
          id: 'edit',
          agent: 'antigravity',
          task: 'Edit file.',
          access: 'write',
          paths: ['notes.txt'],
          accept: 'review',
        },
      ],
    });

    await assert.rejects(
      () => submitWorkflow({ planPath: twoStepPlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'PHASE_UNSUPPORTED');
        assert.equal(error.exitCode, 2);
        return true;
      },
    );

    await assert.rejects(
      () => submitWorkflow({ planPath: writePlanPath, workspaceRoot: workspace, env: fake.env, home: temp.home }),
      (error) => {
        assert.equal(error.code, 'PHASE_UNSUPPORTED');
        assert.equal(error.exitCode, 2);
        return true;
      },
    );

    const store = createStore(temp.home);
    assert.deepEqual(store.listWorkflows(), []);
    assert.equal(fake.readCalls().length, 0);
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
