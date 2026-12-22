import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));

const INSTALLED_AGENTS_OK = {
  ok: true,
  result: {
    agents: [{ id: 'antigravity', name: 'Antigravity', default: true }],
  },
};

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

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

function getArgValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) {
    return null;
  }
  return argv[index + 1];
}

function makePlan() {
  return {
    version: 1,
    title: 'Summarize README',
    steps: [
      {
        id: 'scan',
        title: 'Read README',
        agent: 'antigravity',
        task: 'Read README and summarize.',
        access: 'read',
        accept: 'report',
      },
    ],
  };
}

function buildScenarioRules({ coordinatorHandle, runId, dispatchId, taskId, report }) {
  return [
    { match: ['agent', 'installed'], stdout: INSTALLED_AGENTS_OK, exitCode: 0 },
    {
      match: ['terminal', 'create'],
      spawnCommand: true,
      env: { ORCA_TERMINAL_HANDLE: coordinatorHandle },
      stdout: { ok: true, result: { terminal: { handle: coordinatorHandle } } },
      exitCode: 0,
    },
    {
      match: ['terminal', 'close'],
      stdout: { ok: true, result: {} },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-create'],
      stdout: { ok: true, result: { runId, objective: 'orca-workflow' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId, objective: 'orca-workflow' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-start'],
      stdout: {
        ok: true,
        result: {
          dispatchId,
          taskId,
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: 'term_worker_e2e',
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['terminal', 'rename'],
      stdout: { ok: true, result: { renamed: true } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      delayMs: 200,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      delayMs: 200,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: `msg_${dispatchId}`,
              type: 'worker_done',
              subject: 'Done',
              body: JSON.stringify(report),
              payload: {
                taskId,
                dispatchId,
                outcome: 'succeeded',
                filesModified: [],
              },
            },
          ],
        },
      },
      exitCode: 0,
    },
  ];
}

async function pollStatusUntil(workflowId, targetStatus, { cwd, env }) {
  const deadline = Date.now() + 20000;
  let lastData = null;

  while (Date.now() < deadline) {
    const res = await runCli(['status', workflowId, '--json'], { cwd, env });
    assert.equal(res.exitCode, 0);
    const body = parseEnvelope(res);
    assert.equal(body.ok, true);
    lastData = body.data;
    if (lastData.status === targetStatus) {
      return lastData;
    }
    await sleep(200);
  }

  throw new Error(
    `Timed out waiting for workflow "${workflowId}" status "${targetStatus}", last status was "${lastData?.status}".`,
  );
}

async function waitForOwnershipRelease(home, workflowId) {
  const store = createStore(home);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (store.readOwnership(workflowId) === null) {
      return;
    }
    await sleep(50);
  }
}

test('cli e2e runs single-step read plan to succeeded result', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = path.join(temp.home, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(makePlan()), 'utf8');

  const submitterEnv = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_submitter_e2e_ok',
  };
  const fake = makeFakeOrca(
    buildScenarioRules({
      coordinatorHandle: 'term_coord_e2e_ok',
      runId: 'run_e2e_ok',
      dispatchId: 'ctx_e2e_ok',
      taskId: 'task_e2e_ok',
      report: {
        summary: 'All checks passed.',
        evidence: ['README.md:1'],
        checks: [],
        blockers: [],
      },
    }),
    { env: submitterEnv },
  );
  const observer = makeFakeOrca([], { env: submitterEnv });
  const before = snapshotRepo();

  try {
    const runRes = await runCli(['run', planPath, '--workspace', workspace, '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(runRes.exitCode, 0);
    const runBody = parseEnvelope(runRes);
    assert.equal(runBody.ok, true);
    assert.equal(typeof runBody.data.workflowId, 'string');
    assert.ok(runBody.data.workflowId.length > 0);
    assert.notEqual(runBody.data.status, 'starting');

    const workflowId = runBody.data.workflowId;
    const statusData = await pollStatusUntil(workflowId, 'succeeded', {
      cwd: workspace,
      env: observer.env,
    });
    assert.equal(statusData.status, 'succeeded');

    const resultRes = await runCli(['result', workflowId, '--json'], {
      cwd: workspace,
      env: observer.env,
    });
    assert.equal(resultRes.exitCode, 0);
    const resultBody = parseEnvelope(resultRes);
    assert.equal(resultBody.ok, true);
    assert.equal(resultBody.data.workflowId, workflowId);
    assert.equal(resultBody.data.settled, true);
    assert.equal(resultBody.data.result.status, 'succeeded');
    assert.equal(resultBody.data.result.steps.scan.verdict, 'passed');

    await waitForOwnershipRelease(temp.home, workflowId);

    const closeDeadline = Date.now() + 5000;
    while (
      !fake.readCalls().some((call) => call.argv[1] === 'close') &&
      Date.now() < closeDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const calls = fake.readCalls();
    const callNames = calls.map((call) => call.argv.slice(0, 2).join(' '));
    const coreNames = callNames.filter((name) => name !== 'orchestration worker-show');
    assert.deepEqual(coreNames, [
      'agent installed',
      'terminal create',
      'orchestration run-create',
      'orchestration run-current',
      'orchestration worker-start',
      'terminal rename',
      'orchestration check',
      'orchestration check',
      'terminal close',
    ]);
    const createCall = calls.find((call) => call.argv[0] === 'terminal' && call.argv[1] === 'create');
    const renameCall = calls.find((call) => call.argv[0] === 'terminal' && call.argv[1] === 'rename');
    assert.ok(createCall);
    assert.ok(renameCall);
    assert.equal(getArgValue(createCall.argv, '--title'), 'Summarize README');
    assert.equal(getArgValue(renameCall.argv, '--title'), 'Read README');
    assert.ok(observer.readCalls().some((call) => call.argv[1] === 'worker-show'));
    assert.equal(callNames.at(-1), 'terminal close');
    const closeCall = calls[calls.length - 1];
    assert.deepEqual(closeCall.argv, [
      'terminal',
      'close',
      '--environment',
      'local',
      '--terminal',
      'term_coord_e2e_ok',
      '--tab',
      '--json',
    ]);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    observer.cleanup();
    fake.cleanup();
    temp.cleanup();
  }
});

test('cli e2e settles failed when worker_done report includes blockers', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const planPath = path.join(temp.home, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(makePlan()), 'utf8');

  const submitterEnv = {
    ...temp.env,
    ORCA_TERMINAL_HANDLE: 'term_submitter_e2e_fail',
  };
  const fake = makeFakeOrca(
    buildScenarioRules({
      coordinatorHandle: 'term_coord_e2e_fail',
      runId: 'run_e2e_fail',
      dispatchId: 'ctx_e2e_fail',
      taskId: 'task_e2e_fail',
      report: {
        summary: 'Blocked on missing access.',
        evidence: ['logs.txt:4'],
        checks: [],
        blockers: ['Missing read permission'],
      },
    }),
    { env: submitterEnv },
  );
  const before = snapshotRepo();

  try {
    const runRes = await runCli(['run', planPath, '--workspace', workspace, '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(runRes.exitCode, 0);
    const runBody = parseEnvelope(runRes);
    assert.equal(runBody.ok, true);
    assert.equal(typeof runBody.data.workflowId, 'string');
    assert.ok(runBody.data.workflowId.length > 0);
    assert.notEqual(runBody.data.status, 'starting');

    const workflowId = runBody.data.workflowId;
    const statusData = await pollStatusUntil(workflowId, 'failed', {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(statusData.status, 'failed');

    const resultRes = await runCli(['result', workflowId, '--json'], {
      cwd: workspace,
      env: fake.env,
    });
    assert.equal(resultRes.exitCode, 0);
    const resultBody = parseEnvelope(resultRes);
    assert.equal(resultBody.ok, true);
    assert.equal(resultBody.data.workflowId, workflowId);
    assert.equal(resultBody.data.settled, true);
    assert.equal(resultBody.data.result.status, 'failed');
    assert.equal(resultBody.data.result.steps.scan.verdict, 'failed');
    assert.ok(
      resultBody.data.result.reasons.some((reason) => reason.includes('Missing read permission')),
    );

    await waitForOwnershipRelease(temp.home, workflowId);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
