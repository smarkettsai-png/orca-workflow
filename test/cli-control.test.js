import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { executeResume } from '../src/control/index.js';
import { quoteCliArg } from '../src/cli/commands/control-helpers.js';
import { createStore, createWriteLockManager } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';
import { realWorkerShow } from './helpers/worker-show-fixture.js';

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

function seedDagWorkflow(store, id, snapshot) {
  store.initWorkflow(id, {
    plan: {
      version: 1,
      maxParallel: 2,
      order: ['scan', 'review-step', 'build'],
      steps: [
        {
          id: 'scan',
          agent: 'antigravity',
          task: 'Scan repository',
          access: 'read',
          accept: 'report',
          dependsOn: [],
          paths: [],
        },
        {
          id: 'review-step',
          agent: 'antigravity',
          task: 'Review findings',
          access: 'read',
          accept: 'review',
          dependsOn: ['scan'],
          paths: ['src/index.js'],
        },
        {
          id: 'build',
          agent: 'copilot',
          task: 'Apply edits',
          access: 'write',
          accept: 'review',
          dependsOn: ['review-step'],
          paths: ['src/out.js'],
        },
      ],
    },
    source: { submittedBy: 'test' },
  });
  if (snapshot) {
    store.appendEvent(id, { type: 'started', payload: null });
    store.writeSnapshot(id, snapshot);
  }
}

test('pause and resume enforce --yes, check availability, and write requests', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedDagWorkflow(store, 'wf-run', {
      status: 'running',
      runId: 'run-1',
      coordinatorTerminal: 'term-1',
      paused: false,
      steps: {},
    });

    const pauseNoYes = await runCli(['pause', 'wf-run', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(pauseNoYes.exitCode, 4);
    const pauseNoYesEnv = parseEnvelope(pauseNoYes);
    assert.equal(pauseNoYesEnv.error.code, 'CONFIRMATION_REQUIRED');
    assert.equal(pauseNoYesEnv.data.nextAction, CLI + ' pause wf-run --yes --json');
    assert.deepEqual(store.readControlRequests('wf-run').requests, []);

    const resumeWrongState = await runCli(['resume', 'wf-run', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(resumeWrongState.exitCode, 4);
    assert.equal(parseEnvelope(resumeWrongState).error.code, 'ACTION_NOT_AVAILABLE');
    assert.deepEqual(store.readControlRequests('wf-run').requests, []);

    const pauseOk = await runCli(['pause', 'wf-run', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(pauseOk.exitCode, 0);
    const pauseOkEnv = parseEnvelope(pauseOk);
    assert.equal(pauseOkEnv.data.workflowId, 'wf-run');
    assert.equal(pauseOkEnv.data.status, 'pending');
    assert.equal(pauseOkEnv.data.nextAction, CLI + ' status wf-run --json');

    const pauseReqs = store.readControlRequests('wf-run').requests;
    assert.equal(pauseReqs.length, 1);
    assert.equal(pauseReqs[0].requestId, pauseOkEnv.data.requestId);
    assert.equal(pauseReqs[0].action, 'pause');
    assert.equal(pauseReqs[0].stepId, null);
    assert.equal(pauseReqs[0].expectedAttempt, null);
    assert.deepEqual(pauseReqs[0].params, {});

    seedDagWorkflow(store, 'wf-paused', {
      status: 'paused',
      runId: 'run-2',
      coordinatorTerminal: 'term-2',
      paused: true,
      steps: {},
    });

    store.acquireOwnership('wf-paused', { owner: `coordinator:${process.pid}@term-2`, pid: process.pid });
    const resumeNoYes = await runCli(['resume', 'wf-paused', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(resumeNoYes.exitCode, 4);
    assert.equal(parseEnvelope(resumeNoYes).error.code, 'CONFIRMATION_REQUIRED');
    assert.equal(parseEnvelope(resumeNoYes).data.nextAction, CLI + ' resume wf-paused --yes --json');

    const resumeOk = await runCli(['resume', 'wf-paused', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(resumeOk.exitCode, 0);
    const resumeOkEnv = parseEnvelope(resumeOk);
    assert.equal(resumeOkEnv.data.status, 'pending');
    assert.equal(resumeOkEnv.data.nextAction, CLI + ' status wf-paused --json');

    const resumeReqs = store.readControlRequests('wf-paused').requests;
    assert.equal(resumeReqs.length, 1);
    assert.equal(resumeReqs[0].action, 'resume');
    assert.equal(resumeReqs[0].stepId, null);
    assert.equal(resumeReqs[0].expectedAttempt, null);
    assert.deepEqual(resumeReqs[0].params, {});

    const missingWf = await runCli(['pause', 'wf-missing', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(missingWf.exitCode, 2);
    assert.equal(parseEnvelope(missingWf).error.code, 'WORKFLOW_NOT_FOUND');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('skip prints downstream impact and retry refreshes a stale open window before confirmation', async (t) => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([{
    match: ['orchestration', 'worker-show'],
    stdout: {
      ok: true,
      result: {
        dispatchId: 'ctx-scan', taskId: 'task-scan', runId: 'run-dag', state: 'failed',
        terminal: 'term-scan', workspace: 'ws-scan', terminalState: 'released', liveness: 'exited',
      },
    },
  }], { env: temp.env });
  t.after(fake.cleanup);
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedDagWorkflow(store, 'wf-dag', {
      status: 'running',
      runId: 'run-dag',
      coordinatorTerminal: 'term-dag',
      paused: false,
      lastSeq: 1,
      steps: {
        scan: {
          status: 'failed',
          attempt: 2,
          dispatchId: 'ctx-scan',
          taskId: 'task-scan',
          reason: 'failed check',
          verdict: 'failed',
          summary: 'scan failed',
          evidence: ['log.txt:1'],
          specFile: 'C:/tmp/scan.md',
          window: 'open',
        },
        'review-step': {
          status: 'pending',
          attempt: 0,
          dispatchId: null,
          taskId: null,
          reason: null,
          verdict: null,
          summary: null,
          evidence: [],
          specFile: null,
        },
        build: {
          status: 'pending',
          attempt: 0,
          dispatchId: null,
          taskId: null,
          reason: null,
          verdict: null,
          summary: null,
          evidence: [],
          specFile: null,
        },
      },
    });

    const skipNoYes = await runCli(['skip', 'wf-dag', 'scan', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(skipNoYes.exitCode, 4);
    assert.match(skipNoYes.stderr, /review-step, build/);
    const skipNoYesEnv = parseEnvelope(skipNoYes);
    assert.equal(skipNoYesEnv.error.code, 'CONFIRMATION_REQUIRED');
    assert.deepEqual(skipNoYesEnv.data.affected, ['review-step', 'build']);
    assert.equal(skipNoYesEnv.data.nextAction, CLI + ' skip wf-dag scan --attempt 2 --yes --json');
    assert.deepEqual(store.readControlRequests('wf-dag').requests, []);

    const skipWithAttemptNoYes = await runCli(
      ['skip', 'wf-dag', 'scan', '--attempt', '1', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(skipWithAttemptNoYes.exitCode, 4);
    assert.equal(
      parseEnvelope(skipWithAttemptNoYes).data.nextAction,
      CLI + ' skip wf-dag scan --attempt 1 --yes --json',
    );
    assert.deepEqual(store.readControlRequests('wf-dag').requests, []);

    const staleSkip = await runCli(['skip', 'wf-dag', 'scan', '--attempt', '1', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(staleSkip.exitCode, 4);
    assert.equal(parseEnvelope(staleSkip).error.code, 'STALE_ATTEMPT');
    assert.deepEqual(store.readControlRequests('wf-dag').requests, []);

    const skipOk = await runCli(['skip', 'wf-dag', 'scan', '--attempt', '2', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(skipOk.exitCode, 0);
    assert.match(skipOk.stderr, /review-step, build/);
    const skipOkEnv = parseEnvelope(skipOk);
    assert.equal(skipOkEnv.data.status, 'pending');
    assert.deepEqual(skipOkEnv.data.affected, ['review-step', 'build']);
    assert.equal(skipOkEnv.data.nextAction, CLI + ' status wf-dag --json');

    const inspected = await runCli(['inspect', 'wf-dag', 'scan', '--json'], { cwd: temp.home, env: fake.env });
    assert.ok(parseEnvelope(inspected).data.availableActions.includes('retry'));
    assert.equal(store.readSnapshot('wf-dag').steps.scan.window, 'open');
    const retryNoYes = await runCli(['retry', 'wf-dag', 'scan', '--json'], {
      cwd: temp.home,
      env: fake.env,
    });
    assert.equal(retryNoYes.exitCode, 4);
    const retryNoYesEnv = parseEnvelope(retryNoYes);
    assert.equal(retryNoYesEnv.error.code, 'CONFIRMATION_REQUIRED');
    assert.deepEqual(retryNoYesEnv.data.affected, ['review-step', 'build']);
    assert.deepEqual(retryNoYesEnv.data.paths, []);
    assert.equal(retryNoYesEnv.data.failure, 'failed check');
    assert.equal(retryNoYesEnv.data.nextAction, CLI + ' retry wf-dag scan --attempt 2 --yes --json');

    const callsBefore = fake.readCalls().length;
    const staleRetry = await runCli(['retry', 'wf-dag', 'scan', '--attempt', '1', '--yes', '--json'], {
      cwd: temp.home,
      env: fake.env,
    });
    assert.equal(staleRetry.exitCode, 4);
    assert.equal(parseEnvelope(staleRetry).error.code, 'STALE_ATTEMPT');
    assert.equal(fake.readCalls().length, callsBefore);

    const retryOk = await runCli(['retry', 'wf-dag', 'scan', '--yes', '--json'], {
      cwd: temp.home,
      env: fake.env,
    });
    assert.equal(retryOk.exitCode, 0);
    assert.equal(parseEnvelope(retryOk).data.status, 'pending');

    const retryBadStepState = await runCli(['retry', 'wf-dag', 'build', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(retryBadStepState.exitCode, 4);
    assert.equal(parseEnvelope(retryBadStepState).error.code, 'ACTION_NOT_AVAILABLE');

    const skipUnknownStep = await runCli(['skip', 'wf-dag', 'no-such-step', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(skipUnknownStep.exitCode, 2);
    assert.equal(parseEnvelope(skipUnknownStep).error.code, 'NOT_FOUND');

    const retryUnknownStep = await runCli(['retry', 'wf-dag', 'no-such-step', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(retryUnknownStep.exitCode, 2);
    assert.equal(parseEnvelope(retryUnknownStep).error.code, 'NOT_FOUND');

    const { requests } = store.readControlRequests('wf-dag');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].action, 'skip');
    assert.equal(requests[0].stepId, 'scan');
    assert.equal(requests[0].expectedAttempt, 2);
    assert.deepEqual(requests[0].params, {});
    assert.equal(requests[1].action, 'retry');
    assert.equal(requests[1].stepId, 'scan');
    assert.equal(requests[1].expectedAttempt, 2);
    assert.deepEqual(requests[1].params, {});

    seedDagWorkflow(store, 'wf-dag-failed', {
      status: 'failed',
      runId: 'run-dag-failed',
      coordinatorTerminal: 'term-dag-failed',
      paused: false,
      lastSeq: 1,
      steps: {
        scan: {
          status: 'failed',
          attempt: 1,
          dispatchId: 'ctx-scan-f',
          taskId: 'task-scan-f',
          reason: 'failed',
          verdict: 'failed',
          summary: 'failed',
          evidence: [],
          specFile: null,
        },
      },
    });
    const retrySettled = await runCli(['retry', 'wf-dag-failed', 'scan', '--yes', '--json'], {
      cwd: temp.home,
      env: fake.env,
    });
    assert.equal(retrySettled.exitCode, 4);
    assert.equal(parseEnvelope(retrySettled).error.code, 'ATTEMPT_NOT_PROVEN_ENDED');
    assert.deepEqual(store.readControlRequests('wf-dag-failed').requests, []);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('inspect supports read-only commands with --attempt, accept, reject, reply and preserves special text', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedDagWorkflow(store, 'wf-ins', {
      status: 'waiting',
      runId: 'run-ins',
      coordinatorTerminal: 'term-ins',
      paused: false,
      lastSeq: 3,
      steps: {
        scan: {
          status: 'waiting_human',
          attempt: 1,
          dispatchId: 'ctx-scan',
          taskId: 'task-scan',
          reason: 'Need clarification',
          verdict: null,
          summary: null,
          evidence: [],
          specFile: 'C:/tmp/scan.md',
          question: { messageId: 'msg_q1', text: 'Need clarification' },
        },
        'review-step': {
          status: 'awaiting_acceptance',
          attempt: 3,
          dispatchId: 'ctx-rev',
          taskId: 'task-rev',
          reason: null,
          verdict: 'needs_review',
          summary: 'Ready for human review',
          evidence: ['src/index.js:12'],
          specFile: 'C:/tmp/review-step.md',
        },
      },
    });

    const viewReview = await runCli(['inspect', 'wf-ins', 'review-step', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(viewReview.exitCode, 0);
    const viewReviewEnv = parseEnvelope(viewReview);
    assert.equal(viewReviewEnv.data.id, 'review-step');
    assert.equal(viewReviewEnv.data.specFile, 'C:/tmp/review-step.md');
    assert.equal(viewReviewEnv.data.snapshot.verdict, 'needs_review');
    assert.deepEqual(viewReviewEnv.data.availableActions, ['accept', 'reject', 'skip']);
    assert.equal(
      viewReviewEnv.data.commands.accept,
      CLI + ' inspect wf-ins review-step --accept --attempt 3 --yes --json',
    );
    assert.equal(
      viewReviewEnv.data.commands.reject,
      CLI + ' inspect wf-ins review-step --reject "<reason>" --attempt 3 --yes --json',
    );
    assert.equal(
      viewReviewEnv.data.commands.skip,
      CLI + ' skip wf-ins review-step --attempt 3 --yes --json',
    );
    assert.equal('retry' in viewReviewEnv.data.commands, false);

    const viewHuman = await runCli(['inspect', 'wf-ins', 'scan', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(viewHuman.exitCode, 0);
    const viewHumanEnv = parseEnvelope(viewHuman);
    assert.deepEqual(viewHumanEnv.data.availableActions, ['reply', 'skip']);
    assert.equal(
      viewHumanEnv.data.commands.reply,
      `${CLI} inspect wf-ins scan --reply "<text>" --message-id msg_q1 --attempt 1 --yes --json`,
    );
    assert.equal(
      viewHumanEnv.data.commands.skip,
      CLI + ' skip wf-ins scan --attempt 1 --yes --json',
    );

    const acceptNoYes = await runCli(['inspect', 'wf-ins', 'review-step', '--accept', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(acceptNoYes.exitCode, 4);
    assert.equal(parseEnvelope(acceptNoYes).error.code, 'CONFIRMATION_REQUIRED');
    assert.equal(
      parseEnvelope(acceptNoYes).data.nextAction,
      CLI + ' inspect wf-ins review-step --accept --attempt 3 --yes --json',
    );

    const staleAccept = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--accept', '--attempt', '2', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(staleAccept.exitCode, 4);
    assert.equal(parseEnvelope(staleAccept).error.code, 'STALE_ATTEMPT');
    assert.deepEqual(store.readControlRequests('wf-ins').requests, []);
    const acceptOk = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--accept', '--attempt', '3', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(acceptOk.exitCode, 0);
    assert.equal(parseEnvelope(acceptOk).data.status, 'pending');

    const rejectReason = '拒絕原因: 包含 "雙引號" 與 \'單引號\'\n第二行內容 100%';
    const rejectNoYes = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--reject', rejectReason, '--attempt', '3', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(rejectNoYes.exitCode, 4);
    assert.equal(parseEnvelope(rejectNoYes).error.code, 'CONFIRMATION_REQUIRED');
    const rejectNextAction = parseEnvelope(rejectNoYes).data.nextAction;
    const rejectArgStart = rejectNextAction.indexOf('--reject ') + '--reject '.length;
    const rejectArgEnd = rejectNextAction.indexOf(' --attempt 3 --yes --json');
    assert.ok(rejectArgEnd > rejectArgStart, `unexpected nextAction: ${rejectNextAction}`);
    const bashPath = findWorkingBash();
    if (bashPath) {
      const roundTripped = await bashRoundTrip(bashPath, rejectNextAction.slice(rejectArgStart, rejectArgEnd));
      assert.equal(roundTripped, rejectReason);
    } else {
      assert.equal(rejectNextAction.slice(rejectArgStart, rejectArgEnd), quoteCliArg(rejectReason));
    }

    const rejectOk = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--reject', rejectReason, '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(rejectOk.exitCode, 0);

    const replyText = '回覆內容: "允許繼續" \'ok\'\n- 第一項\n- 第二項';
    const replyOk = await runCli(
      ['inspect', 'wf-ins', 'scan', '--reply', replyText, '--attempt', '1', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(replyOk.exitCode, 0);

    const missingRejectVal = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--reject', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(missingRejectVal.exitCode, 2);
    assert.equal(parseEnvelope(missingRejectVal).error.code, 'INVALID_ARGUMENT');

    const missingReplyVal = await runCli(
      ['inspect', 'wf-ins', 'scan', '--reply', '   ', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(missingReplyVal.exitCode, 2);
    assert.equal(parseEnvelope(missingReplyVal).error.code, 'INVALID_ARGUMENT');

    const attemptWithoutAction = await runCli(
      ['inspect', 'wf-ins', 'scan', '--attempt', '1', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(attemptWithoutAction.exitCode, 2);
    assert.equal(parseEnvelope(attemptWithoutAction).error.code, 'INVALID_ARGUMENT');

    const badAttempt = await runCli(
      ['inspect', 'wf-ins', 'review-step', '--accept', '--attempt', '-1', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(badAttempt.exitCode, 2);
    assert.equal(parseEnvelope(badAttempt).error.code, 'INVALID_ARGUMENT');

    const wrongAction = await runCli(
      ['inspect', 'wf-ins', 'scan', '--accept', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(wrongAction.exitCode, 4);
    assert.equal(parseEnvelope(wrongAction).error.code, 'ACTION_NOT_AVAILABLE');

    const unknownStep = await runCli(['inspect', 'wf-ins', 'missing-step', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(unknownStep.exitCode, 2);
    assert.equal(parseEnvelope(unknownStep).error.code, 'NOT_FOUND');

    const { requests } = store.readControlRequests('wf-ins');
    assert.equal(requests.length, 3);
    assert.equal(requests[0].action, 'accept');
    assert.equal(requests[0].stepId, 'review-step');
    assert.equal(requests[0].expectedAttempt, 3);
    assert.deepEqual(requests[0].params, {});
    assert.equal(requests[1].action, 'reject');
    assert.equal(requests[1].stepId, 'review-step');
    assert.equal(requests[1].expectedAttempt, 3);
    assert.deepEqual(requests[1].params, { reason: rejectReason });
    assert.equal(requests[2].action, 'reply');
    assert.equal(requests[2].stepId, 'scan');
    assert.equal(requests[2].expectedAttempt, 1);
    assert.deepEqual(requests[2].params, { text: replyText, messageId: 'msg_q1' });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('stop, skip and pause reject unknown workflow with ALREADY_SETTLED and write no request', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedDagWorkflow(store, 'wf-unknown', {
      status: 'unknown',
      runId: 'run-unknown',
      coordinatorTerminal: 'term-unknown',
      paused: false,
      lastSeq: 1,
      steps: {
        scan: {
          status: 'running',
          attempt: 1,
          dispatchId: 'ctx-scan',
          taskId: 'task-scan',
          reason: 'stop_unknown',
          verdict: null,
          summary: null,
          evidence: [],
          specFile: null,
        },
      },
    });

    for (const args of [
      ['stop', 'wf-unknown', '--yes', '--json'],
      ['skip', 'wf-unknown', 'scan', '--yes', '--json'],
      ['pause', 'wf-unknown', '--yes', '--json'],
    ]) {
      const res = await runCli(args, { cwd: temp.home, env: temp.env });
      assert.equal(res.exitCode, 4);
      assert.equal(parseEnvelope(res).error.code, 'ALREADY_SETTLED');
    }

    assert.deepEqual(store.readControlRequests('wf-unknown').requests, []);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('inspect includes exact --message-id in read-only reply command and confirmation nextAction', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    seedDagWorkflow(store, 'wf-reply-mid', {
      status: 'waiting',
      runId: 'run-mid',
      coordinatorTerminal: 'term-mid',
      paused: false,
      lastSeq: 1,
      steps: {
        scan: {
          status: 'waiting_human',
          attempt: 1,
          dispatchId: 'ctx-scan-mid',
          taskId: 'task-scan-mid',
          question: { messageId: 'msg_q "1"', text: 'Proceed?' },
        },
      },
    });

    const readRes = await runCli(['inspect', 'wf-reply-mid', 'scan', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(readRes.exitCode, 0);
    const replyCmd = parseEnvelope(readRes).data.commands.reply;
    assert.match(replyCmd, /--message-id 'msg_q "1"'/);
    assert.match(replyCmd, /--attempt 1/);

    const confirmRes = await runCli(
      ['inspect', 'wf-reply-mid', 'scan', '--reply', 'go ahead', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(confirmRes.exitCode, 4);
    const nextAction = parseEnvelope(confirmRes).data.nextAction;
    assert.match(nextAction, /--message-id 'msg_q "1"'/);
    assert.match(nextAction, /--reply 'go ahead'/);
    assert.match(nextAction, /--attempt 1/);

    const snapshot = store.readSnapshot('wf-reply-mid');
    snapshot.steps.scan.question.messageId = 'next $(echo x) `id`';
    store.writeSnapshot('wf-reply-mid', snapshot);
    const stale = await runCli(
      ['inspect', 'wf-reply-mid', 'scan', '--reply', 'go ahead', '--message-id', 'msg_q "1"', '--attempt', '1', '--yes', '--json'],
      { cwd: temp.home, env: temp.env },
    );
    assert.equal(stale.exitCode, 4);
    assert.equal(store.readControlRequests('wf-reply-mid').requests.length, 0);
    const current = await runCli(['inspect', 'wf-reply-mid', 'scan', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.ok(parseEnvelope(current).data.commands.reply.includes('--message-id \'next $(echo x) `id`\''));
  } finally {
    temp.cleanup();
  }
});

test('status shows control request lifecycle from pending to applied and rejected', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  const before = snapshotRepo();
  try {
    seedDagWorkflow(store, 'wf-life', {
      status: 'running',
      runId: 'run-life',
      coordinatorTerminal: 'term-life',
      steps: {
        scan: { status: 'running', attempt: 1, dispatchId: 'ctx-1', taskId: 'task-1' },
      },
    });

    const skipRes = await runCli(['skip', 'wf-life', 'scan', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(skipRes.exitCode, 0);
    const skipReqId = parseEnvelope(skipRes).data.requestId;

    const pauseRes = await runCli(['pause', 'wf-life', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(pauseRes.exitCode, 0);
    const pauseReqId = parseEnvelope(pauseRes).data.requestId;

    const pendingStatus = await runCli(['status', 'wf-life', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(pendingStatus.exitCode, 0);
    assert.deepEqual(parseEnvelope(pendingStatus).data.controls, [
      {
        requestId: skipReqId,
        action: 'skip',
        stepId: 'scan',
        state: 'pending',
        reason: null,
      },
      {
        requestId: pauseReqId,
        action: 'pause',
        stepId: null,
        state: 'pending',
        reason: null,
      },
    ]);

    store.appendControlReceipt('wf-life', {
      requestId: skipReqId,
      action: 'skip',
      outcome: 'rejected',
      reason: 'stale attempt',
    });
    store.appendControlReceipt('wf-life', {
      requestId: pauseReqId,
      action: 'pause',
      outcome: 'applied',
      reason: null,
    });

    const settledStatus = await runCli(['status', 'wf-life', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(settledStatus.exitCode, 0);
    assert.deepEqual(parseEnvelope(settledStatus).data.controls, [
      {
        requestId: skipReqId,
        action: 'skip',
        stepId: 'scan',
        state: 'rejected',
        reason: 'stale attempt',
      },
      {
        requestId: pauseReqId,
        action: 'pause',
        stepId: null,
        state: 'applied',
        reason: null,
      },
    ]);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('retry checks availableActions before CONFIRMATION_REQUIRED and resume rejects corrupt or unbound takeover', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    seedDagWorkflow(store, 'wf-retry-gate', {
      status: 'running',
      runId: 'run-gate',
      coordinatorTerminal: 'term-gate',
      paused: false,
      lastSeq: 1,
      steps: {
        scan: {
          status: 'running',
          attempt: 1,
          dispatchId: 'ctx-scan',
          taskId: 'task-scan',
          window: 'open',
        },
      },
    });
    const retryRunningNoYes = await runCli(['retry', 'wf-retry-gate', 'scan', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(retryRunningNoYes.exitCode, 4);
    assert.equal(parseEnvelope(retryRunningNoYes).error.code, 'ACTION_NOT_AVAILABLE');
    assert.equal(retryRunningNoYes.stderr.includes('Retrying step'), false);

    seedDagWorkflow(store, 'wf-corrupt-own', {
      status: 'running',
      runId: 'run-corrupt',
      coordinatorTerminal: 'term-corrupt',
      paused: false,
      steps: {},
    });
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.writeFileSync(path.join(temp.home, 'workflows', 'wf-corrupt-own', 'owner.json'), '{bad', 'utf8');
    const corruptRes = await runCli(['resume', 'wf-corrupt-own', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(corruptRes.exitCode, 4);
    assert.equal(parseEnvelope(corruptRes).error.code, 'OWNERSHIP_CORRUPT');
    assert.deepEqual(store.readControlRequests('wf-corrupt-own').requests, []);

    seedDagWorkflow(store, 'wf-unbound-dead', {
      status: 'paused',
      runId: null,
      coordinatorTerminal: null,
      paused: true,
      steps: {},
    });
    const noOwner = await runCli(['resume', 'wf-unbound-dead', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(noOwner.exitCode, 4);
    assert.equal(parseEnvelope(noOwner).error.code, 'TAKEOVER_UNAVAILABLE');
    store.acquireOwnership('wf-unbound-dead', { owner: 'coordinator:999999@term_dead', pid: 999999 });
    const unboundRes = await runCli(['resume', 'wf-unbound-dead', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(unboundRes.exitCode, 4);
    assert.equal(parseEnvelope(unboundRes).error.code, 'TAKEOVER_UNAVAILABLE');
    assert.deepEqual(store.readControlRequests('wf-unbound-dead').requests, []);
  } finally {
    temp.cleanup();
  }
});

const windowStep = {
  status: 'accepted', attempt: 2, dispatchId: 'ctx-window', taskId: 'task-window',
  terminal: 'term-worker', window: 'open',
};
const windowRun = { status: 'running', runId: 'run-window', coordinatorTerminal: 'term-coord' };

function windowFake(env, overrides = {}, waitForFile, ended = false) {
  return makeFakeOrca([
    {
      match: ['orchestration', 'worker-show'],
      stdout: { ok: true, result: {
        ...realWorkerShow({
          dispatchId: windowStep.dispatchId,
          taskId: windowStep.taskId,
          runId: windowRun.runId,
          terminal: windowStep.terminal,
          ended,
        }),
        ...overrides,
      } },
    },
    {
      match: ['orchestration', 'worker-keep-open'], waitForFile, waitForFileTimeoutMs: 5000,
      stdout: { ok: true, result: { dispatchId: windowStep.dispatchId, state: 'retained' } },
    },
    {
      match: ['orchestration', 'worker-release'],
      stdout: { ok: true, result: {
        dispatchId: windowStep.dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none',
      } },
    },
  ], { env });
}

test('inspect window actions refuse wrong, missing, and protected worker identity', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  const workflowId = 'wf-window';
  seedDagWorkflow(store, workflowId, { ...windowRun, steps: { scan: windowStep } });
  const dispatch = { id: windowStep.dispatchId, taskId: windowStep.taskId, runId: windowRun.runId, assigneeHandle: windowStep.terminal };
  const worker = { dispatchId: dispatch.id, agentTerminalHandle: windowStep.terminal, state: 'succeeded', worktreeId: 'ws-window' };
  for (const [label, observed, recorded] of [
    ['wrong terminal', { terminal: 'term-other' }, {}, 'IDENTITY_UNPROVEN'],
    ['missing terminal record', {}, { terminal: null }, 'IDENTITY_UNPROVEN'],
    ['missing task record', {}, { taskId: null }, 'IDENTITY_UNPROVEN'],
    ['borrowed even when retained', { borrowed: true, retained: true }, {}, 'WINDOW_PROTECTED'],
    ['reused', { reason: 'reused' }, {}, 'WINDOW_PROTECTED'],
    ['unowned', { owned: false }, {}, 'WINDOW_PROTECTED'],
    ['nested unowned', { dispatch, worker: { ...worker, owned: false } }, {}, 'WINDOW_PROTECTED'],
    ['inexact observation', { dispatch, worker, observation: { exactWorker: false } }, {}, 'WINDOW_PROTECTED'],
    ['unsupervised', { mode: 'unsupervised' }, {}, 'WINDOW_PROTECTED'],
    ['ambiguous', { liveness: 'unverifiable' }, {}, 'WINDOW_PROTECTED'],
  ]) {
    await t.test(label, async (sub) => {
      const fake = windowFake(temp.env, observed);
      sub.after(fake.cleanup);
      store.writeSnapshot(workflowId, { ...windowRun, steps: { scan: { ...windowStep, ...recorded } } });
      for (const action of ['--release', '--keep-open']) {
        const response = await runCli(['inspect', workflowId, 'scan', action, '--yes'], { cwd: temp.home, env: fake.env });
        const envelope = parseEnvelope(response);
        assert.equal(envelope.ok, false);
        assert.ok(['IDENTITY_UNPROVEN', 'ORCA_INVALID_OUTPUT', 'WINDOW_PROTECTED'].includes(envelope.error.code));
      }
      assert.equal(fake.readCalls().some(({ argv }) => ['worker-release', 'worker-keep-open'].includes(argv[1])), false);
    });
  }
});

test('inspect window confirmation binds the observed attempt and refuses stale --yes before Orca', async (t) => {
  const temp = makeTempHome();
  const fake = windowFake(temp.env, { owned: true }, undefined, true);
  t.after(temp.cleanup);
  t.after(fake.cleanup);
  const store = createStore(temp.home);
  const workflowId = 'wf-window';
  seedDagWorkflow(store, workflowId, { ...windowRun, steps: { scan: windowStep } });
  const options = { cwd: temp.home, env: fake.env };
  for (const action of ['--release', '--keep-open']) {
    const command = ['inspect', workflowId, 'scan', action];
    const confirmation = parseEnvelope(await runCli(command, options));
    assert.equal(confirmation.data.nextAction, `${CLI} ${command.join(' ')} --attempt 2 --yes --json`);
    const stale = await runCli([...command, '--attempt', '1', '--yes'], options);
    assert.equal(stale.exitCode, 4);
    assert.equal(parseEnvelope(stale).error.code, 'STALE_ATTEMPT');
    assert.deepEqual(fake.readCalls(), []);
  }
  const release = await runCli(['inspect', workflowId, 'scan', '--release', '--attempt', '2', '--yes'], options);
  assert.equal(release.exitCode, 0);
  assert.equal(parseEnvelope(release).data.window, 'released');
  assert.ok(fake.readCalls().find(({ argv }) => argv[1] === 'worker-show').argv.includes('--full'));
});

test('inspect keep-open does not overwrite a snapshot settled while Orca was pending', async (t) => {
  const temp = makeTempHome();
  const gate = path.join(temp.home, 'coordinator-settled');
  const fake = windowFake(temp.env, {}, gate);
  t.after(temp.cleanup);
  t.after(fake.cleanup);
  const store = createStore(temp.home);
  const workflowId = 'wf-window';
  seedDagWorkflow(store, workflowId, { ...windowRun, steps: { scan: windowStep } });
  const owner = store.acquireOwnership(workflowId, { owner: 'coordinator', pid: process.pid });
  const pending = runCli(['inspect', workflowId, 'scan', '--keep-open', '--yes'], { cwd: temp.home, env: fake.env });
  const called = () => fake.readCalls().some(({ argv }) => argv[1] === 'worker-keep-open');
  const deadline = Date.now() + 4000;
  while (!called() && Date.now() < deadline) await delay(15);
  assert.equal(called(), true);
  const protectedWhilePending = store.isWindowKeptOpen?.(workflowId, windowStep.terminal);
  store.appendEvent(workflowId, { type: 'completed', payload: null }, { ownership: owner });
  store.writeSnapshot(workflowId, { ...windowRun, status: 'succeeded', steps: { scan: windowStep, build: { status: 'accepted', attempt: 1 } } }, { ownership: owner });
  const settled = store.readSnapshot(workflowId);
  store.releaseOwnership(workflowId, owner);
  fs.writeFileSync(gate, 'settled');
  const response = await pending;
  assert.equal(response.exitCode, 0);
  assert.equal(parseEnvelope(response).data.window, 'retained');
  assert.deepEqual(store.readSnapshot(workflowId), settled);
  assert.equal(protectedWhilePending, true);
  assert.equal(store.isWindowKeptOpen(workflowId, 'another-terminal'), false);
});

test('help prints supported commands and usage envelope', async () => {
  const temp = makeTempHome();
  try {
    const res = await runCli(['--help'], { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    const env = parseEnvelope(res);
    assert.equal(env.ok, true);
    for (const cmd of ['pause', 'resume', 'retry', 'skip', 'inspect', 'stop']) {
      assert.equal(env.data.commands.includes(cmd), true);
    }
    assert.equal(Array.isArray(env.data.usage), true);
    assert.ok(env.data.usage.length >= 11);
  } finally {
    temp.cleanup();
  }
});

test('executeResume takes over unknown workflow with bound run and refuses unbound unknown', async () => {
  const temp = makeTempHome();
  const store = createStore(temp.home);
  try {
    seedDagWorkflow(store, 'wf-unk-bound', {
      status: 'unknown',
      runId: 'run-unk',
      coordinatorTerminal: 'term-dead',
      paused: false,
      steps: { scan: { status: 'unknown', attempt: 1, reason: 'missing receipt' } },
    });
    store.appendEvent('wf-unk-bound', {
      type: 'run_bound',
      runId: 'run-unk',
      payload: { runId: 'run-unk', coordinatorTerminal: 'term-dead' },
    });

    const confirmRes = await runCli(['resume', 'wf-unk-bound', '--json'], { cwd: temp.home, env: temp.env });
    assert.equal(confirmRes.exitCode, 4);
    const confirmEnv = parseEnvelope(confirmRes);
    assert.equal(confirmEnv.error.code, 'CONFIRMATION_REQUIRED');
    assert.equal(confirmEnv.data.nextAction, CLI + ' resume wf-unk-bound --yes --json');

    let takeoverCalls = 0;
    const outcome = await executeResume({
      store,
      workflowId: 'wf-unk-bound',
      env: temp.env,
      takeoverFn: async ({ workflowId, home }) => {
        takeoverCalls += 1;
        assert.equal(workflowId, 'wf-unk-bound');
        assert.equal(home, store.root);
        return {
          status: 'unknown',
          runId: 'run-unk',
          coordinatorTerminal: 'term-takeover',
          previousPaused: false,
        };
      },
    });
    assert.equal(takeoverCalls, 1);
    assert.equal(outcome.takeover, true);
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.runId, 'run-unk');
    assert.equal(outcome.coordinatorTerminal, 'term-takeover');
    assert.equal(outcome.requestId, null);
    assert.deepEqual(store.readControlRequests('wf-unk-bound').requests, []);

    seedDagWorkflow(store, 'wf-unk-unbound', {
      status: 'unknown',
      runId: null,
      coordinatorTerminal: null,
      paused: false,
      steps: { scan: { status: 'unknown', attempt: 1, reason: 'no run' } },
    });
    await assert.rejects(
      () =>
        executeResume({
          store,
          workflowId: 'wf-unk-unbound',
          env: temp.env,
          takeoverFn: async () => {
            takeoverCalls += 1;
            return { status: 'unknown', runId: null, coordinatorTerminal: null, previousPaused: false };
          },
        }),
      (err) => err.code === 'TAKEOVER_UNAVAILABLE' && err.exitCode === 4,
    );
    assert.equal(takeoverCalls, 1);

    const unboundCli = await runCli(['resume', 'wf-unk-unbound', '--yes', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(unboundCli.exitCode, 4);
    assert.equal(parseEnvelope(unboundCli).error.code, 'TAKEOVER_UNAVAILABLE');
    assert.deepEqual(store.readControlRequests('wf-unk-unbound').requests, []);
  } finally {
    temp.cleanup();
  }
});

function findWorkingBash() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'bash']
    : ['bash'];
  return candidates.find((cmd) => cmd === 'bash' || fs.existsSync(cmd)) ?? null;
}

function bashRoundTrip(bashPath, quoted) {
  return new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    const child = spawn(bashPath, ['-c', `printf '%s' ${quoted}`], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`bash exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`));
      else resolve(Buffer.concat(stdout).toString('utf8'));
    });
  });
}

test('quoteCliArg values survive a bash round trip unchanged', async (t) => {
  const bashPath = findWorkingBash();
  if (!bashPath) {
    t.skip('bash not available');
    return;
  }
  const cases = [
    'plain-id_1.0/path:2@host',
    'line1\nline2',
    'col1\tcol2\tcol3',
    'say "hi" \'ok\' \\slash',
    'mix $HOME `id` !bang\nnext\tline',
    '',
  ];
  for (const input of cases) {
    const actual = await bashRoundTrip(bashPath, quoteCliArg(input));
    assert.equal(actual, input, `round-trip mismatch for ${JSON.stringify(input)}`);
  }

  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  seedDagWorkflow(store, 'wf-quote', {
    status: 'waiting',
    runId: 'run-q',
    coordinatorTerminal: 'term-q',
    paused: false,
    steps: {
      scan: {
        status: 'waiting_human',
        attempt: 1,
        dispatchId: 'ctx-q',
        taskId: 'task-q',
        question: { messageId: 'msg-q', text: 'Details?' },
      },
    },
  });
  const multiline = 'line1\nline2\tindented "quoted" \'single\'';
  const res = await runCli(['inspect', 'wf-quote', 'scan', '--reply', multiline, '--json'], {
    cwd: temp.home,
    env: temp.env,
  });
  assert.equal(res.exitCode, 4);
  const nextAction = parseEnvelope(res).data.nextAction;
  const start = nextAction.indexOf('--reply ') + '--reply '.length;
  const end = nextAction.indexOf(' --message-id ');
  assert.ok(start > '--reply '.length - 1 && end > start, `unexpected nextAction: ${nextAction}`);
  const actualReply = await bashRoundTrip(bashPath, nextAction.slice(start, end));
  assert.equal(actualReply, multiline);
});

test('control CLI warns and points nextAction to resume when coordinator is provably gone', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  seedDagWorkflow(store, 'wf-gone', {
    status: 'running',
    runId: 'run-gone',
    coordinatorTerminal: 'term-gone',
    paused: false,
    steps: {
      scan: {
        status: 'awaiting_acceptance',
        attempt: 1,
        dispatchId: 'ctx-gone',
        taskId: 'task-gone',
      },
    },
  });
  store.appendEvent('wf-gone', { type: 'run_bound', runId: 'run-gone', payload: { runId: 'run-gone' } });
  store.acquireOwnership('wf-gone', { owner: 'coordinator:999999@term-gone', pid: 999999 });

  const resumeCmd = CLI + ' resume wf-gone --yes --json';
  for (const args of [
    ['stop', 'wf-gone', '--yes', '--json'],
    ['pause', 'wf-gone', '--yes', '--json'],
    ['skip', 'wf-gone', 'scan', '--yes', '--json'],
    ['inspect', 'wf-gone', 'scan', '--accept', '--attempt', '1', '--yes', '--json'],
  ]) {
    const res = await runCli(args, { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    const body = parseEnvelope(res);
    assert.equal(body.data.status, 'pending');
    assert.equal(body.data.coordinatorLive, false);
    assert.match(body.data.message, /not running/i);
    assert.equal(body.data.nextAction, resumeCmd);
  }
  assert.equal(store.readControlRequests('wf-gone').requests.length, 4);
});

test('retry CLI reports ATTEMPT_NOT_PROVEN_ENDED with window, liveness and Orca error on terminal failed workflow', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  seedDagWorkflow(store, 'wf-retry-unproven', {
    status: 'failed',
    runId: 'run-ru',
    coordinatorTerminal: 'term-ru',
    paused: false,
    steps: {
      scan: {
        status: 'failed',
        attempt: 1,
        dispatchId: 'ctx-ru',
        taskId: 'task-ru',
        window: 'open',
      },
    },
  });

  const fakeOffline = makeFakeOrca([{
    match: ['orchestration', 'worker-show'],
    exitCode: 1,
    stdout: { ok: false, error: { code: 'daemon_offline', message: 'Orca offline' } },
  }], { env: temp.env });
  t.after(fakeOffline.cleanup);

  const offlineRes = await runCli(['retry', 'wf-retry-unproven', 'scan', '--yes', '--json'], {
    cwd: temp.home,
    env: fakeOffline.env,
  });
  assert.equal(offlineRes.exitCode, 4);
  const offlineBody = parseEnvelope(offlineRes);
  assert.equal(offlineBody.error.code, 'ATTEMPT_NOT_PROVEN_ENDED');
  assert.match(offlineBody.error.message, /Orca offline/);
  assert.equal(offlineBody.data.window, 'unknown');
  assert.equal(offlineBody.data.liveness, null);
  assert.match(offlineBody.data.error, /Orca offline/);
  assert.deepEqual(store.readControlRequests('wf-retry-unproven').requests, []);
});

function buildSettledLiveRetainedShow({
  dispatchId,
  taskId,
  runId,
  terminal,
  workspace = 'ws-window',
  followUpOf = null,
  originDispatchId = null,
  priorOwnerDispatchIds = null,
}) {
  const runtimeEpoch = 'epoch-1';
  const ptyId = `${workspace}@@pty1`;
  const incarnationId = 'inc-1';
  const incarnation = `${ptyId}:${incarnationId}`;
  const isFollowUp = followUpOf !== null;
  return {
    dispatch: {
      id: dispatchId,
      runId,
      taskId,
      task_id: taskId,
      assigneeHandle: terminal,
      processIncarnation: incarnation,
      capabilityRevokedAt: '2026-12-21T15:00:41.026Z',
      retryOfDispatchId: null,
      creatorDispatchId: null,
      ...(isFollowUp ? { followUpOf } : {}),
      status: 'completed',
      completedAt: '2026-12-21T15:00:41.026Z',
    },
    worker: {
      dispatchId,
      runtimeEpoch,
      state: 'succeeded',
      stage: 'settled',
      worktreeId: workspace,
      agentTerminalHandle: terminal,
      ...(isFollowUp ? {
        effects: [{ kind: 'terminal', role: 'agent', action: 'reused', id: terminal }],
        residualResources: [],
      } : {}),
      startOptions: { resolvedWorktreeId: workspace, terminal },
    },
    projection: {
      id: dispatchId,
      dispatchId,
      taskId,
      runId,
      stage: { worker: 'succeeded', dispatch: 'completed', detail: 'settled', activity: 'done' },
      outcome: 'succeeded',
      liveness: { verdict: 'live', observedAt: 1797865244882, source: 'agent_status' },
      resource: { state: 'owned', id: 'wtr-1', ownerDispatchId: dispatchId, releaseState: 'retained', terminalState: 'retained' },
      nextAction: { kind: 'none', argv: [] },
      attention: { categories: ['root_completion'], requiresAction: false },
    },
    handedOnTo: null,
    terminalResource: {
      id: 'wtr-1',
      ownershipState: 'owned',
      releaseState: 'retained',
      retainedReason: 'user_requested',
      terminalHandle: terminal,
      worktreeId: workspace,
      endpointId: runtimeEpoch,
      endpointIncarnation: incarnation,
      originDispatchId: isFollowUp ? originDispatchId : dispatchId,
      ownerDispatchId: dispatchId,
      priorOwnerDispatchIds: isFollowUp ? priorOwnerDispatchIds : [],
      releaseRequestedAt: null,
      releaseCompletedAt: null,
      releaseError: null,
      autoReleaseAt: null,
    },
    terminal: {
      handle: terminal,
      ptyId,
      incarnationId,
      orphaned: false,
      worktreeId: workspace,
      connected: true,
      writable: true,
      agentWait: null,
    },
    observation: { status: 'live', exactWorker: true, agentWait: null },
    autoReleaseAt: null,
    coordinatedFrom: null,
  };
}

function seedGatedRetainedWorkflow(store, workspace, workflowId, { runId, mode, cliKeep = false, eventKeep = false }) {
  const terminal = `term-${workflowId}`;
  const isFollowUp = mode === 'follow_up';
  const attempt = isFollowUp ? 2 : 1;
  const dispatchId = isFollowUp ? 'ctx-r2' : 'ctx-r1';
  const taskId = isFollowUp ? 'task-r2' : 'task-r1';
  store.initWorkflow(workflowId, {
    plan: {
      version: 1,
      title: 'Gated edit',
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
  if (isFollowUp) {
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task-r1', dispatchId: 'ctx-r1', agent: 'antigravity', payload: { dispatchId: 'ctx-r1', taskId: 'task-r1', terminal, keptOpen: true } });
    store.appendEvent(workflowId, { type: 'gate_fix_dispatched', runId, stepId: 'edit', attempt: 2, taskId, dispatchId, payload: { mode: 'follow_up', previousDispatchId: 'ctx-r1', previousTaskId: 'task-r1', terminal, keptOpen: false } });
  } else {
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, agent: 'antigravity', payload: { dispatchId, taskId, terminal, keptOpen: true } });
  }
  if (cliKeep) store.keepWindowOpen(workflowId, terminal);
  if (eventKeep) {
    store.appendEvent(workflowId, { type: 'window_kept_open', runId, stepId: 'edit', attempt: 1, taskId: 'task-r1', dispatchId: 'ctx-r1', payload: { window: 'retained', terminal } });
  }
  store.appendEvent(workflowId, { type: 'step_failed', runId, stepId: 'edit', attempt, taskId, dispatchId, payload: { verdict: 'failed', reasons: ['invalid report'] } });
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

test('inspect --release releases workflow-kept retained worker and matching write lock, leaving mismatched locks alone', async (t) => {
  for (const mode of ['follow_up', 'non_follow_up']) {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const store = createStore(temp.home);
    const locks = createWriteLockManager(temp.home);
    const workflowId = `wf-rel-${mode.replaceAll('_', '-')}`;
    const runId = `run-rel-${mode.replaceAll('_', '-')}`;
    const { terminal, attempt, dispatchId, taskId } = seedGatedRetainedWorkflow(store, workspace, workflowId, { runId, mode });
    locks.acquire({ workflowId, stepId: 'edit', attempt, dispatchId, workspaceRoot: workspace, paths: ['src/app.js'], owner: 'coord' });
    locks.updateDispatch({ workflowId, stepId: 'edit', attempt, workspaceRoot: workspace, dispatchId, owner: 'coord' });

    const showPayload = buildSettledLiveRetainedShow({
      dispatchId,
      taskId,
      runId,
      terminal,
      followUpOf: mode === 'follow_up' ? 'ctx-r1' : null,
      originDispatchId: mode === 'follow_up' ? 'ctx-r1' : null,
      priorOwnerDispatchIds: mode === 'follow_up' ? ['ctx-r1'] : null,
    });
    const fake = makeFakeOrca([
      { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: showPayload } },
      { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } } },
    ], { env: temp.env });
    t.after(fake.cleanup);

    const res = await runCli(['inspect', workflowId, 'edit', '--release', '--attempt', String(attempt), '--yes'], { cwd: temp.home, env: fake.env });
    assert.equal(res.exitCode, 0, mode);
    assert.equal(parseEnvelope(res).data.window, 'released', mode);
    assert.equal(locks.list({ workspaceRoot: workspace }).length, 0, mode);
  }

  const tempMismatch = makeTempHome();
  t.after(tempMismatch.cleanup);
  const wsMismatch = fs.mkdtempSync(path.join(tempMismatch.home, 'ws-'));
  const storeMismatch = createStore(tempMismatch.home);
  const locksMismatch = createWriteLockManager(tempMismatch.home);
  const { terminal, attempt, dispatchId, taskId } = seedGatedRetainedWorkflow(storeMismatch, wsMismatch, 'wf-rel-mismatch', { runId: 'run-rel-mismatch', mode: 'non_follow_up' });
  locksMismatch.acquire({ workflowId: 'wf-rel-mismatch', stepId: 'edit', attempt: attempt + 1, dispatchId: 'ctx-other', workspaceRoot: wsMismatch, paths: ['src/app.js'], owner: 'coord' });
  const fakeMismatch = makeFakeOrca([
    { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: buildSettledLiveRetainedShow({ dispatchId, taskId, runId: 'run-rel-mismatch', terminal }) } },
    { match: ['orchestration', 'worker-release'], matchContains: [dispatchId], stdout: { ok: true, result: { dispatchId, state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } } },
  ], { env: tempMismatch.env });
  t.after(fakeMismatch.cleanup);
  const mismatchRes = await runCli(['inspect', 'wf-rel-mismatch', 'edit', '--release', '--attempt', String(attempt), '--yes'], { cwd: tempMismatch.home, env: fakeMismatch.env });
  assert.equal(mismatchRes.exitCode, 0);
  assert.equal(locksMismatch.list({ workspaceRoot: wsMismatch }).length, 1);
});

test('inspect --release refuses user-kept, working, human-waiting, unverifiable, and mismatched-chain retained workers', async (t) => {
  const cases = [
    { name: 'user-kept file', cliKeep: true },
    { name: 'user-kept event', eventKeep: true },
    { name: 'still working', mutate: (s) => { s.projection.stage.activity = 'working'; } },
    { name: 'human waiting', mutate: (s) => { s.observation.agentWait = 'approval'; s.terminal.agentWait = 'approval'; } },
    { name: 'unverifiable', mutate: (s) => { s.projection.liveness.verdict = 'unverifiable'; s.observation.status = 'unverifiable'; } },
    { name: 'mismatched chain', mutate: (s) => { s.dispatch.followUpOf = 'ctx-wrong'; s.terminalResource.originDispatchId = 'ctx-wrong'; s.terminalResource.priorOwnerDispatchIds = ['ctx-wrong']; } },
  ];
  for (const tc of cases) {
    const temp = makeTempHome();
    t.after(temp.cleanup);
    const workspace = fs.mkdtempSync(path.join(temp.home, 'ws-'));
    const store = createStore(temp.home);
    const locks = createWriteLockManager(temp.home);
    const workflowId = 'wf-rel-refuse';
    const runId = 'run-rel-refuse';
    const { terminal, attempt, dispatchId, taskId } = seedGatedRetainedWorkflow(store, workspace, workflowId, { runId, mode: 'follow_up', cliKeep: tc.cliKeep, eventKeep: tc.eventKeep });
    locks.acquire({ workflowId, stepId: 'edit', attempt, dispatchId, workspaceRoot: workspace, paths: ['src/app.js'], owner: 'coord' });
    const showPayload = buildSettledLiveRetainedShow({
      dispatchId,
      taskId,
      runId,
      terminal,
      followUpOf: 'ctx-r1',
      originDispatchId: 'ctx-r1',
      priorOwnerDispatchIds: ['ctx-r1'],
    });
    if (tc.mutate) tc.mutate(showPayload);
    const fake = makeFakeOrca([
      { match: ['orchestration', 'worker-show'], matchContains: [dispatchId, '--full'], stdout: { ok: true, result: showPayload } },
    ], { env: temp.env });
    t.after(fake.cleanup);
    const res = await runCli(['inspect', workflowId, 'edit', '--release', '--attempt', String(attempt), '--yes'], { cwd: temp.home, env: fake.env });
    assert.equal(res.exitCode, 4, tc.name);
    assert.equal(parseEnvelope(res).error.code, 'WINDOW_PROTECTED', tc.name);
    assert.equal(fake.readCalls().some((c) => c.argv[1] === 'worker-release'), false, tc.name);
    assert.equal(locks.list({ workspaceRoot: workspace }).length, 1, tc.name);
  }
});
