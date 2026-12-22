import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCoordinator } from '../src/coordinator/index.js';
import { validatePlan } from '../src/plan/index.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(predicate, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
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

function initTwoStepReviewWorkflow(home, workspaceRoot) {
  const validated = validatePlan({
    version: 1,
    title: 'Scan and review repository',
    steps: [
      {
        id: 'scan',
        title: 'Scan repository',
        agent: 'antigravity',
        task: 'Scan repository files.',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'review',
        title: 'Review scan findings',
        agent: 'antigravity',
        dependsOn: ['scan'],
        task: 'Review scan findings.',
        access: 'read',
        accept: 'review',
      },
    ],
  });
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
      specFile: null,
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps,
  });
  return { store, workflowId };
}

function makeFakeRules(runId) {
  return [
    {
      match: ['orchestration', 'run-create'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-start'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: `ctx_scan_${runId}`,
          taskId: `task_scan_${runId}`,
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: `term_scan_${runId}`,
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-start'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: `ctx_review_${runId}`,
          taskId: `task_review_${runId}`,
          runId,
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: `term_review_${runId}`,
          workspace: 'ws_1::ws',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: `msg_scan_${runId}`,
              type: 'worker_done',
              subject: 'Scan done',
              body: JSON.stringify({
                summary: 'Scan completed.',
                evidence: ['README.md:1'],
                checks: [],
                blockers: [],
              }),
              payload: {
                taskId: `task_scan_${runId}`,
                dispatchId: `ctx_scan_${runId}`,
                outcome: 'succeeded',
                filesModified: [],
              },
            },
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      once: true,
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: `msg_review_${runId}`,
              type: 'worker_done',
              subject: 'Review done',
              body: JSON.stringify({
                summary: 'Review ready.',
                evidence: ['src/index.js:1'],
                checks: [],
                blockers: [],
              }),
              payload: {
                taskId: `task_review_${runId}`,
                dispatchId: `ctx_review_${runId}`,
                outcome: 'succeeded',
                filesModified: [],
              },
            },
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'check'],
      delayMs: 100,
      stdout: { ok: true, result: { messages: [] } },
      exitCode: 0,
    },
  ];
}

test('CLI inspect --accept drives real coordinator to applied receipt and succeeded workflow', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const before = snapshotRepo();
  const { store, workflowId } = initTwoStepReviewWorkflow(temp.home, workspace);
  const fake = makeFakeOrca(makeFakeRules('run_int_accept'), {
    env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_int_accept' },
  });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.review?.status === 'awaiting_acceptance' ? snap : null;
    }, 'review awaiting_acceptance');

    assert.equal(waitSnap.status, 'waiting');
    assert.equal(waitSnap.paused, false);
    assert.equal(waitSnap.steps.review.verdict, 'needs_review');

    const cliRes = await runCli(
      ['inspect', workflowId, 'review', '--accept', '--yes', '--json'],
      { cwd: workspace, env: temp.env },
    );
    assert.equal(cliRes.exitCode, 0);
    const cliEnv = parseEnvelope(cliRes);
    assert.equal(cliEnv.ok, true);
    assert.equal(cliEnv.data.status, 'pending');
    const requestId = cliEnv.data.requestId;

    const out = await runPromise;
    assert.equal(out.status, 'succeeded');

    const { receipts } = store.readControlReceipts(workflowId);
    const receipt = receipts.find((entry) => entry.requestId === requestId);
    assert.ok(receipt);
    assert.equal(receipt.action, 'accept');
    assert.equal(receipt.outcome, 'applied');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.steps.scan.status, 'accepted');
    assert.equal(result.steps.review.status, 'accepted');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('CLI inspect --reject drives real coordinator to failed workflow with reason in result', async () => {
  const temp = makeTempHome();
  const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
  const before = snapshotRepo();
  const { store, workflowId } = initTwoStepReviewWorkflow(temp.home, workspace);
  const fake = makeFakeOrca(makeFakeRules('run_int_reject'), {
    env: { ...temp.env, ORCA_TERMINAL_HANDLE: 'term_coord_int_reject' },
  });

  try {
    const runPromise = runCoordinator({ workflowId, home: temp.home, env: fake.env });
    const waitSnap = await waitForCondition(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.review?.status === 'awaiting_acceptance' ? snap : null;
    }, 'review awaiting_acceptance');

    assert.equal(waitSnap.status, 'waiting');
    assert.equal(waitSnap.paused, false);
    assert.equal(waitSnap.steps.review.verdict, 'needs_review');

    const reason = '證據不足: 缺少 "test" 輸出';
    const cliRes = await runCli(
      ['inspect', workflowId, 'review', '--reject', reason, '--yes', '--json'],
      { cwd: workspace, env: temp.env },
    );
    assert.equal(cliRes.exitCode, 0);
    const cliEnv = parseEnvelope(cliRes);
    assert.equal(cliEnv.ok, true);
    assert.equal(cliEnv.data.status, 'pending');
    const requestId = cliEnv.data.requestId;

    const out = await runPromise;
    assert.equal(out.status, 'failed');

    const { receipts } = store.readControlReceipts(workflowId);
    const receipt = receipts.find((entry) => entry.requestId === requestId);
    assert.ok(receipt);
    assert.equal(receipt.action, 'reject');
    assert.equal(receipt.outcome, 'applied');

    const result = store.readLatestResult(workflowId);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps.review.status, 'failed');
    assert.deepEqual(result.steps.review.reasons, [reason]);
    assert.ok(result.reasons.some((entry) => entry.includes(reason)));

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
