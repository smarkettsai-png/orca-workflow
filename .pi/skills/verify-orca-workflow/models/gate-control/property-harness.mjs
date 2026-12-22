import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
function getArg(name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) {
    throw new Error(`Missing required argument: ${name}`);
  }
  return args[idx + 1];
}

const srcRoot = path.resolve(getArg('--src-root'));
const target = getArg('--target');
const scratchRoot = path.resolve(getArg('--scratch'));
const fakeOrcaScript = path.resolve(getArg('--fake-orca'));

async function loadSrc(relPath) {
  return import(pathToFileURL(path.join(srcRoot, relPath)).href);
}

const { runCoordinator } = await loadSrc('coordinator/index.js');
const { validatePlan } = await loadSrc('plan/validate.js');
const { validateReport } = await loadSrc('accept/validate.js');
const { runGate } = await loadSrc('gate/runner.js');
const { resultMatchesCurrentAttempt, submitControl } = await loadSrc('control/index.js');
const { createStore, createWriteLockManager, newWorkflowId } = await loadSrc('store/index.js');
const { realWorkerShow } = await (async () => {
  const fixturePath = path.resolve(process.cwd(), 'test/fixtures/orca-worker-show-real.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  function replaceIdentity(value, identities, parentKey) {
    if (Array.isArray(value)) return value.map((item) => replaceIdentity(item, identities));
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'dispatchId' || key === 'dispatch_id' || key === 'ownerDispatchId') {
        result[key] = identities.dispatchId;
      } else if (key === 'taskId' || key === 'task_id') {
        result[key] = identities.taskId;
      } else if (key === 'runId' || key === 'run_id') {
        result[key] = identities.runId;
      } else if (
        key === 'terminal' ||
        key === 'assigneeHandle' ||
        key === 'assignee_handle' ||
        key === 'agentTerminalHandle' ||
        key === 'terminalHandle' ||
        (key === 'handle' && parentKey === 'terminalResource')
      ) {
        result[key] = identities.terminal;
      } else if (key === 'id' && parentKey === 'dispatch') {
        result[key] = identities.dispatchId;
      } else {
        result[key] = replaceIdentity(child, identities, key);
      }
    }
    return result;
  }
  return {
    realWorkerShow({ dispatchId, runId, taskId, terminal, ended, keptOpen = false, liveness }) {
      const result = replaceIdentity(structuredClone(fixture.result), {
        dispatchId,
        runId,
        taskId,
        terminal,
      });
      const resolvedLiveness = liveness ?? (ended ? 'exited' : 'running');
      Object.assign(result, ended ? {
        state: 'completed',
        liveness: resolvedLiveness,
        terminalState: 'released',
        owned: true,
        retained: false,
        keptOpen: false,
        observation: { exactWorker: true },
      } : {
        state: 'running',
        liveness: resolvedLiveness,
        terminalState: keptOpen ? 'retained' : 'open',
        owned: true,
        retained: keptOpen,
        keptOpen,
        observation: { exactWorker: true },
      });
      result.worker.state = ended ? 'completed' : 'running';
      result.projection.liveness.verdict = resolvedLiveness;
      result.terminalResource.releaseState = ended ? 'released' : (keptOpen ? 'retained' : 'open');
      result.terminalResource.ownershipState = 'owned';
      return result;
    },
  };
})();

function failProperty(id, message) {
  const err = new Error(`PROPERTY_VIOLATION:${id}: ${message}`);
  err.propertyId = id;
  throw err;
}

function checkAssert(id, cond, message) {
  if (!cond) failProperty(id, message);
}

function nodeCommand(script) {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function doneMessage({ id, dispatchId, taskId, checks = [], bodyOverride = null, attempt = undefined }) {
  const payload = { taskId, dispatchId, outcome: 'succeeded', filesModified: [] };
  if (attempt !== undefined) payload.attempt = attempt;
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: bodyOverride ?? JSON.stringify({ summary: 'Done', evidence: ['unit-test'], checks, blockers: [] }),
    payload,
  };
}

function makeSandbox(label) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, `${label}-`));
  const home = path.join(dir, 'home');
  const workspace = path.join(dir, 'ws');
  const fakeDir = path.join(dir, 'fake');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(fakeDir, { recursive: true });
  const env = {
    ...process.env,
    ORCA_WORKFLOW_HOME: home,
    ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, fakeOrcaScript]),
    ORCA_FAKE_SCENARIO: path.join(fakeDir, 'scenario.json'),
    ORCA_FAKE_LOG: path.join(fakeDir, 'calls.jsonl'),
  };
  return {
    dir,
    home,
    workspace,
    env,
    setRules(rules) {
      fs.writeFileSync(env.ORCA_FAKE_SCENARIO, JSON.stringify(rules, null, 2), 'utf8');
      const consumedPath = `${env.ORCA_FAKE_SCENARIO}.consumed.json`;
      if (fs.existsSync(consumedPath)) fs.rmSync(consumedPath, { force: true });
    },
    readCalls() {
      try {
        return fs.readFileSync(env.ORCA_FAKE_LOG, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch (e) {
        if (e.code === 'ENOENT') return [];
        throw e;
      }
    },
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Parent cleans scratchRoot.
      }
    },
  };
}

function initWorkflow(home, workspace, steps) {
  const validated = validatePlan({
    version: 1,
    title: 'Gate control check',
    steps: steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  });
  assert.equal(validated.ok, true, JSON.stringify(validated.diagnostics));
  const store = createStore(home);
  const workflowId = newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: workspace,
      submitterTerminal: 'term_submit',
      host: 'cli',
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const initSteps = {};
  for (const step of validated.plan.steps) {
    initSteps[step.id] = { status: 'pending', attempt: 0, dispatchId: null, taskId: null, reason: null };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    runId: null,
    coordinatorTerminal: null,
    steps: initSteps,
  });
  return { store, workflowId };
}

function startRule(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function workerStartRule({ runId, dispatchId, taskId, terminal, agent = 'antigravity', once = true }) {
  return {
    match: ['orchestration', 'worker-start'],
    stdout: {
      ok: true,
      result: { dispatchId, taskId, runId, state: 'ready', agent, mode: 'terminal', terminal, workspace: 'ws::current', keptOpen: true },
    },
    exitCode: 0,
    once,
  };
}

function followUpRule({ runId, followUpOf, dispatchId, taskId, terminal, once = true }) {
  return {
    match: ['orchestration', 'send'],
    stdout: {
      ok: true,
      result: { delivery: 'follow_up', followUpOf, dispatchId, taskId, runId, state: 'ready', terminal, workspace: 'ws::current', keptOpen: true },
    },
    exitCode: 0,
    once,
  };
}

function checkRule(messages, once = true) {
  return { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages } }, exitCode: 0, once };
}

async function runV05_1() {
  const sb = makeSandbox('v05-1');
  try {
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Edit with failing gate.',
      access: 'write',
      paths: ['a.js'],
      accept: 'review',
      gate: { command: nodeCommand('process.stderr.write("gate-fail"); process.exit(5)') },
    }]);
    const runId = 'run_v05_1';
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    const { events } = store.readEvents(workflowId);
    checkAssert('V05.1', out.status === 'failed', `expected failed workflow when gate exits 5, got ${out.status}`);
    checkAssert('V05.1', out.result.steps.edit.status === 'failed', `expected step failed, got ${out.result.steps.edit.status}`);
    checkAssert('V05.1', events.filter((e) => e.type === 'gate_passed').length === 0, 'expected zero gate_passed events');
    checkAssert('V05.1', events.filter((e) => e.type === 'step_accepted').length === 0, 'expected zero step_accepted events');
    return { ok: true, detail: `status=${out.status}, gate_failed=${events.filter((e) => e.type === 'gate_failed').length}` };
  } finally {
    sb.cleanup();
  }
}

async function runV05_2() {
  const sb = makeSandbox('v05-2');
  try {
    const marker = path.join(sb.workspace, 'real-gate-ran.txt');
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Forged gate check.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(7);`),
      },
    }]);
    const forgedChecks = [{ name: 'node-gate', status: 'passed', evidence: 'forged by worker' }];
    const runId = 'run_v05_2';
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1', checks: forgedChecks })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2', checks: forgedChecks })]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    checkAssert('V05.2', fs.existsSync(marker), 'real Node gate was bypassed and never executed');
    checkAssert('V05.2', out.status === 'failed', `expected failed despite forged node-gate check, got ${out.status}`);
    checkAssert('V05.2', out.result.steps.edit.status !== 'accepted', 'step was accepted via forged worker check');
    return { ok: true, detail: `markerExists=${fs.existsSync(marker)}, status=${out.status}` };
  } finally {
    sb.cleanup();
  }
}

async function runV05_3() {
  const sb = makeSandbox('v05-3');
  try {
    const countFile = path.join(sb.workspace, 'gate-runs.txt');
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Always-failing gate for repair bound.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs=require('node:fs'); const f=${JSON.stringify(countFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1; fs.writeFileSync(f,String(n)); process.exit(4);`),
      },
    }]);
    const runId = 'run_v05_3';
    const writeLocks = createWriteLockManager(sb.home);
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
      followUpRule({ runId, followUpOf: 'ctx_2', dispatchId: 'ctx_3', taskId: 'task_3', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm3', dispatchId: 'ctx_3', taskId: 'task_3' })]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    const { events } = store.readEvents(workflowId);
    const fixEvents = events.filter((e) => e.type === 'gate_fix_dispatched');
    checkAssert('V05.3', fixEvents.length === 1, `expected exactly 1 gate_fix_dispatched, got ${fixEvents.length}`);
    checkAssert('V05.3', out.result.steps.edit.gateFixes === 1, `expected gateFixes=1, got ${out.result.steps.edit.gateFixes}`);
    checkAssert('V05.3', Number(fs.readFileSync(countFile, 'utf8')) === 2, 'expected 2 gate runs in initial+repair cycle');
    checkAssert('V05.3', writeLocks.list({ workspaceRoot: sb.workspace }).length === 0, 'lock should release after proven ended post-exhaustion');

    // Also verify manual retry after exhaustion preserves gateFixes=1 and grants 0 extra auto repairs
    store.appendControlRequest(workflowId, {
      requestId: 'req_retry_after_fix',
      action: 'retry',
      stepId: 'edit',
      expectedAttempt: 2,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    sb.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_c2' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0, once: true },
      workerStartRule({ runId, dispatchId: 'ctx_3', taskId: 'task_2', terminal: 'term_3' }),
      checkRule([doneMessage({ id: 'm3', dispatchId: 'ctx_3', taskId: 'task_2' })]),
      followUpRule({ runId, followUpOf: 'ctx_3', dispatchId: 'ctx_4', taskId: 'task_4', terminal: 'term_3' }),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_3', runId, taskId: 'task_2', terminal: 'term_3', ended: true }) }, exitCode: 0 },
    ]);
    const out2 = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c2' }, takeover: true });
    const events2 = store.readEvents(workflowId).events;
    checkAssert('V05.3', events2.filter((e) => e.type === 'gate_fix_dispatched').length === 1, 'manual retry reset repair quota and dispatched a second auto-repair');
    checkAssert('V05.3', out2.result.steps.edit.gateFixes === 1, `expected gateFixes=1 after retry, got ${out2.result.steps.edit.gateFixes}`);
    return { ok: true, detail: `gateFixes=${out2.result.steps.edit.gateFixes}, totalGateRuns=${fs.readFileSync(countFile, 'utf8')}` };
  } finally {
    sb.cleanup();
  }
}

async function runV05_4() {
  const sb = makeSandbox('v05-4');
  try {
    const staleResult = { attempt: 1, dispatchId: 'ctx_1', status: 'accepted', summary: 'old success', evidence: ['old'] };
    const retriedStep = { attempt: 2, dispatchId: 'ctx_2', status: 'running' };
    checkAssert('V05.4', resultMatchesCurrentAttempt(staleResult, retriedStep) === false, 'old attempt accepted result matched retried step');
    checkAssert('V05.4', resultMatchesCurrentAttempt({ attempt: 1, dispatchId: 'ctx_1', status: 'failed' }, { attempt: 1, dispatchId: null, status: 'pending' }) === false, 'old failed result matched pending retried step');

    // Full retry flow: attempt 1 fails gate, attempt 2 passes only after fresh gate runs
    const marker = path.join(sb.workspace, 'attempt2-ok.txt');
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Retry must not reuse old success.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: {
        command: nodeCommand(`const fs=require('node:fs'); if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0); process.exit(3);`),
      },
    }]);
    const runId = 'run_v05_4';
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
    ]);
    const out1 = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    checkAssert('V05.4', out1.status === 'failed', `expected failed before marker exists, got ${out1.status}`);

    // Now settled takeover manual retry with fresh failure on invalid report:
    // - Orca precondition: completed worker_done + gate_failed MUST dispatch a fresh task (no --retry-of / --task, new --spec-file)
    // - Old summary/evidence/checks/verdict must NOT linger
    const beforeRetryStarts = sb.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length;
    store.appendControlRequest(workflowId, {
      requestId: 'req_retry_v05_4',
      action: 'retry',
      stepId: 'edit',
      expectedAttempt: 2,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: {},
    });
    sb.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_c2' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0, once: true },
      {
        match: ['orchestration', 'worker-start'],
        matchContains: ['--retry-of', 'ctx_2'],
        stdout: { ok: false, error: { code: 'dispatch_completed', message: 'Cannot retry completed dispatch ctx_2.' } },
        exitCode: 1,
      },
      {
        match: ['orchestration', 'worker-start'],
        matchContains: ['--spec-file'],
        stdout: {
          ok: true,
          result: { dispatchId: 'ctx_3', taskId: 'task_3', runId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_3', workspace: 'ws::current', keptOpen: true },
        },
        exitCode: 0,
        once: true,
      },
      checkRule([doneMessage({ id: 'm3', dispatchId: 'ctx_3', taskId: 'task_3', bodyOverride: 'not-json' })]),
      { match: ['orchestration', 'worker-show'], matchContains: ['ctx_3'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_3', runId, taskId: 'task_3', terminal: 'term_3', ended: true }) }, exitCode: 0 },
    ]);
    const out2 = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c2' }, takeover: true });
    const retryStartCalls = sb.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').slice(beforeRetryStarts);
    const retryArgv = retryStartCalls[0]?.argv ?? [];
    checkAssert(
      'V05.4',
      retryStartCalls.length === 1 && !retryArgv.includes('--retry-of') && !retryArgv.includes('--task') && retryArgv.includes('--spec-file'),
      `FRESH_RETRY_PRECONDITION: expected fresh task worker-start without --retry-of/--task after completed worker_done + gate_failed, got ${JSON.stringify(retryStartCalls.map((c) => c.argv))}`,
    );
    const retryEvents = store.readEvents(workflowId).events;
    const retriedEv = retryEvents.find((e) => e.type === 'step_retried' && e.requestId === 'req_retry_v05_4');
    const retryIntent = retryEvents.find((e) => e.type === 'dispatch_intent' && e.attempt === 3);
    checkAssert(
      'V05.4',
      retriedEv?.payload?.retryMode === 'fresh_task' && retryIntent?.payload?.retryMode === 'fresh_task' && retryIntent?.payload?.retryOf === undefined,
      `FRESH_RETRY_PRECONDITION: expected retryMode=fresh_task persisted on step_retried and dispatch_intent without retryOf, got retried=${JSON.stringify(retriedEv?.payload)} intent=${JSON.stringify(retryIntent?.payload)}`,
    );
    checkAssert('V05.4', out2.result.steps.edit.status === 'failed', `expected failed after bad report on retry, got ${out2.result.steps.edit.status}`);
    checkAssert('V05.4', out2.result.steps.edit.summary === null, 'stale summary survived retry');
    checkAssert('V05.4', out2.result.steps.edit.evidence.length === 0, 'stale evidence survived retry');
    checkAssert('V05.4', out2.result.steps.edit.dispatchId === 'ctx_3' && out2.result.steps.edit.taskId === 'task_3', `expected fresh dispatchId/taskId ctx_3/task_3, got ${out2.result.steps.edit.dispatchId}/${out2.result.steps.edit.taskId}`);

    // Contrast: genuine failed dispatch (worker_done invalid JSON before gate) keeps --retry-of/--task on settled takeover retry
    const sbFail = makeSandbox('v05-4-genuine');
    try {
      const failWf = initWorkflow(sbFail.home, sbFail.workspace, [{
        id: 'edit',
        agent: 'antigravity',
        task: 'Genuine dispatch failure keeps --retry-of.',
        access: 'read',
        accept: 'report',
        gate: { command: nodeCommand('process.exit(0)') },
      }]);
      const failRunId = 'run_v05_4_genuine';
      sbFail.setRules([
        ...startRule(failRunId),
        workerStartRule({ runId: failRunId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
        checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1', bodyOverride: 'invalid-json' })]),
        { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId: failRunId, taskId: 'task_1', terminal: 'term_1', ended: true }) }, exitCode: 0 },
      ]);
      const failOut1 = await runCoordinator({ workflowId: failWf.workflowId, home: sbFail.home, env: { ...sbFail.env, ORCA_TERMINAL_HANDLE: 'term_c1' } });
      checkAssert('V05.4', failOut1.status === 'failed', `expected failed workflow for invalid JSON worker_done, got ${failOut1.status}`);
      checkAssert('V05.4', failWf.store.readEvents(failWf.workflowId).events.filter((e) => e.type === 'gate_failed').length === 0, 'unexpected gate_failed on genuine dispatch failure');
      const beforeGenuineRetry = sbFail.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').length;
      failWf.store.appendControlRequest(failWf.workflowId, {
        requestId: 'req_retry_genuine_v05_4',
        action: 'retry',
        stepId: 'edit',
        expectedAttempt: 1,
        snapshotSeq: failWf.store.readSnapshot(failWf.workflowId).lastSeq,
        params: {},
      });
      sbFail.setRules([
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId: failRunId, coordinatorHandle: 'term_c2' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId: failRunId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
        { match: ['orchestration', 'worker-show'], matchContains: ['ctx_1'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId: failRunId, taskId: 'task_1', terminal: 'term_1', ended: true }) }, exitCode: 0, once: true },
        {
          match: ['orchestration', 'worker-start'],
          matchContains: ['--retry-of', 'ctx_1', '--task', 'task_1'],
          stdout: {
            ok: true,
            result: { dispatchId: 'ctx_2', taskId: 'task_1', runId: failRunId, state: 'ready', agent: 'antigravity', mode: 'terminal', terminal: 'term_2', workspace: 'ws::current', keptOpen: true },
          },
          exitCode: 0,
          once: true,
        },
        checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_1' })]),
        { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
        { match: ['orchestration', 'worker-show'], matchContains: ['ctx_2'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId: failRunId, taskId: 'task_1', terminal: 'term_2', ended: true }) }, exitCode: 0 },
      ]);
      const failOut2 = await runCoordinator({ workflowId: failWf.workflowId, home: sbFail.home, env: { ...sbFail.env, ORCA_TERMINAL_HANDLE: 'term_c2' }, takeover: true });
      const genuineStartCalls = sbFail.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start').slice(beforeGenuineRetry);
      const genuineArgv = genuineStartCalls[0]?.argv ?? [];
      checkAssert(
        'V05.4',
        genuineStartCalls.length === 1 && genuineArgv.includes('--retry-of') && genuineArgv.includes('ctx_1') && genuineArgv.includes('--task') && genuineArgv.includes('task_1') && !genuineArgv.includes('--spec-file'),
        `GENUINE_RETRY_PRECONDITION: expected --retry-of ctx_1 --task task_1 without --spec-file for genuine failed dispatch, got ${JSON.stringify(genuineArgv)}`,
      );
      checkAssert('V05.4', failOut2.status === 'succeeded', `expected succeeded after genuine retry, got ${failOut2.status}`);
    } finally {
      sbFail.cleanup();
    }

    return { ok: true, detail: `retryAttempt=${out2.result.steps.edit.attempt}, summaryCleared=${out2.result.steps.edit.summary === null}, freshRetryNoRetryOf=true, genuineRetryUsesRetryOf=true` };
  } finally {
    sb.cleanup();
  }
}

async function runV05_5() {
  const sb = makeSandbox('v05-5');
  try {
    const otherKey = process.platform === 'win32' ? 'unix' : 'windows';
    const currentKey = process.platform === 'win32' ? 'windows' : 'unix';
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Unsupported host command.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: { command: { [otherKey]: 'other-host-only-cmd' } },
    }]);
    const writeLocks = createWriteLockManager(sb.home);
    const runId = 'run_v05_5';
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_unexpected', taskId: 'task_unexpected', terminal: 'term_x' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_unexpected', taskId: 'task_unexpected' })]),
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    const workerStarts = sb.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'worker-start');
    checkAssert('V05.5', workerStarts.length === 0, `worker-start was called ${workerStarts.length} time(s) on unsupported host`);
    checkAssert('V05.5', out.status === 'failed', `expected failed workflow, got ${out.status}`);
    checkAssert('V05.5', out.result.steps.edit.attempt === 0, `expected attempt=0 before dispatch, got ${out.result.steps.edit.attempt}`);
    checkAssert('V05.5', writeLocks.list({ workspaceRoot: sb.workspace }).length === 0, 'write lock acquired on unsupported host');
    checkAssert('V05.5', new RegExp(`no command for ${currentKey}`).test(out.result.steps.edit.gate?.error ?? ''), 'missing host error reason');
    return { ok: true, detail: `workerStarts=${workerStarts.length}, attempt=${out.result.steps.edit.attempt}` };
  } finally {
    sb.cleanup();
  }
}

async function runV05_6() {
  const sb = makeSandbox('v05-6');
  try {
    // (a) Direct runGate timeout + late output/close cannot turn into passed
    const timed = await runGate({
      command: nodeCommand('setTimeout(() => { process.stdout.write("late-ok"); process.exit(0); }, 250)'),
      timeoutMs: 40,
    }, sb.workspace);
    checkAssert('V05.6', timed.passed === false, `timed out gate returned passed=${timed.passed}`);
    checkAssert('V05.6', timed.timedOut === true, 'timed out gate missing timedOut=true');
    checkAssert('V05.6', timed.error?.code === 'ETIMEDOUT', `expected ETIMEDOUT, got ${timed.error?.code}`);

    // (b) Timeout + stop interleaving in coordinator: stop during active repair on retained worker settles unknown, never accepted/succeeded
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Timeout and stop interleaving.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: {
        command: nodeCommand('setTimeout(() => process.exit(0), 500)'),
        timeoutMs: 40,
      },
    }]);
    const runId = 'run_v05_6';
    sb.setRules([
      ...startRule(runId),
      workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
      checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
      { match: ['orchestration', 'check'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0, delayMs: 80 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: false, keptOpen: true }) }, exitCode: 0 },
    ]);
    const coordPromise = runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' }, checkTimeoutMs: 50 });
    // Wait until gate_fix_dispatched appears, then send stop (tests worker release vs gate repair + stop on retained repair worker)
    let sawFix = false;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      const { events } = store.readEvents(workflowId);
      if (events.some((e) => e.type === 'gate_fix_dispatched')) {
        sawFix = true;
        break;
      }
    }
    if (sawFix) {
      store.appendControlRequest(workflowId, {
        requestId: 'req_stop_during_repair',
        action: 'stop',
        stepId: null,
        expectedAttempt: null,
        snapshotSeq: store.readSnapshot(workflowId).lastSeq,
        params: {},
      });
    }
    const out = await coordPromise;
    const { events } = store.readEvents(workflowId);
    checkAssert('V05.6', out.status !== 'succeeded', `timeout/stop/repair interleaving falsely succeeded: ${out.status}`);
    checkAssert('V05.6', out.result.steps.edit.status !== 'accepted', 'step falsely accepted after timeout/stop');
    checkAssert('V05.6', events.filter((e) => e.type === 'worker_released').length === 0, 'worker released during active gate repair');
    return { ok: true, detail: `timedPassed=${timed.passed}, sawFix=${sawFix}, status=${out.status}` };
  } finally {
    sb.cleanup();
  }
}

async function runV06_1() {
  const sb = makeSandbox('v06-1');
  try {
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'read1',
      agent: 'copilot',
      task: 'Control dedup check.',
      access: 'read',
      accept: 'report',
    }]);
    const runId = 'run_v06_1';
    // Seed a request and pre-existing receipt for the same requestId: coordinator must NOT re-apply it!
    store.appendControlRequest(workflowId, {
      requestId: 'req_dup_pause',
      action: 'pause',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 0,
      params: {},
    });
    store.appendControlReceipt(workflowId, {
      requestId: 'req_dup_pause',
      action: 'pause',
      outcome: 'applied',
      reason: null,
    });
    // Also enqueue stop so coordinator exits cleanly
    store.appendControlRequest(workflowId, {
      requestId: 'req_stop_v06_1',
      action: 'stop',
      stepId: null,
      expectedAttempt: null,
      snapshotSeq: 0,
      params: {},
    });
    sb.setRules(startRule(runId));
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
    const { events } = store.readEvents(workflowId);
    const { receipts } = store.readControlReceipts(workflowId);
    const pausedEvents = events.filter((e) => e.type === 'paused' && e.requestId === 'req_dup_pause');
    const dupReceipts = receipts.filter((r) => r.requestId === 'req_dup_pause');
    checkAssert('V06.1', pausedEvents.length === 0, `already-receipted requestId was re-applied (${pausedEvents.length} paused events)`);
    checkAssert('V06.1', dupReceipts.length === 1, `expected 1 receipt for req_dup_pause, got ${dupReceipts.length}`);
    checkAssert('V06.1', out.status === 'cancelled', `expected cancelled, got ${out.status}`);
    return { ok: true, detail: `pausedReapplied=${pausedEvents.length}, receipts=${dupReceipts.length}` };
  } finally {
    sb.cleanup();
  }
}

async function runV06_2() {
  const sb = makeSandbox('v06-2');
  try {
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Old messages vs new attempt.',
      access: 'write',
      paths: ['a.js'],
      accept: 'report',
      gate: { command: nodeCommand('process.exit(0)') },
    }]);
    const runId = 'run_v06_2';
    // Step already on attempt 2 (ctx_new_2), old dispatch ctx_old_1 recorded in attempts
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_old_1', payload: { dispatchId: 'ctx_old_1', taskId: 'task_1', terminal: 'term_1' } });
    store.appendEvent(workflowId, { type: 'step_retried', runId, stepId: 'edit', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_old_1', payload: { previousAttempt: 1, previousDispatchId: 'ctx_old_1', previousTaskId: 'task_1', previousReason: 'failed' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 2, taskId: 'task_1', dispatchId: 'ctx_new_2', payload: { dispatchId: 'ctx_new_2', taskId: 'task_1', terminal: 'term_2' } });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        edit: {
          status: 'running',
          attempt: 2,
          dispatchId: 'ctx_new_2',
          taskId: 'task_1',
          terminal: 'term_2',
          window: 'open',
          attempts: [{ attempt: 1, dispatchId: 'ctx_old_1', status: 'failed', reason: 'failed' }],
        },
      },
    });
    const oldDispatchMsg = doneMessage({ id: 'm_old_disp', dispatchId: 'ctx_old_1', taskId: 'task_1', attempt: 1 });
    const staleAttemptOnNewDispatch = doneMessage({ id: 'm_stale_att', dispatchId: 'ctx_new_2', taskId: 'task_1', attempt: 1 });
    const validMsg = doneMessage({ id: 'm_valid_2', dispatchId: 'ctx_new_2', taskId: 'task_1', attempt: 2 });
    sb.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      checkRule([oldDispatchMsg, staleAttemptOnNewDispatch], true),
      checkRule([validMsg], true),
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
    const { events } = store.readEvents(workflowId);
    const ignored = events.filter((e) => e.type === 'message_ignored');
    const acceptedEvent = events.find((e) => e.type === 'step_accepted');
    checkAssert('V06.2', ignored.some((e) => e.messageId === 'm_old_disp'), 'old dispatchId message was not ignored');
    checkAssert('V06.2', ignored.some((e) => e.messageId === 'm_stale_att'), 'stale attempt message on current dispatch was not ignored');
    checkAssert('V06.2', acceptedEvent?.messageId === 'm_valid_2', `expected m_valid_2 to accept step, got ${acceptedEvent?.messageId}`);
    checkAssert('V06.2', out.status === 'succeeded', `expected succeeded after valid attempt 2, got ${out.status}`);
    return { ok: true, detail: `ignored=${ignored.map((e) => e.messageId).join(',')}, acceptedBy=${acceptedEvent?.messageId}` };
  } finally {
    sb.cleanup();
  }
}

async function runV06_3() {
  const sb = makeSandbox('v06-3');
  try {
    const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
      id: 'ask',
      agent: 'copilot',
      task: 'Reply matches pending question.',
      access: 'read',
      accept: 'report',
    }]);
    const runId = 'run_v06_3';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
    store.appendEvent(workflowId, { type: 'question_received', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'q2', payload: { kind: 'question', messageId: 'q2', text: 'Second question?' } });
    store.writeSnapshot(workflowId, {
      status: 'waiting',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        ask: {
          status: 'waiting_human',
          attempt: 1,
          dispatchId: 'ctx_1',
          taskId: 'task_1',
          terminal: 'term_1',
          window: 'open',
          question: { messageId: 'q2', text: 'Second question?' },
        },
      },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_stale_q1',
      action: 'reply',
      stepId: 'ask',
      expectedAttempt: 1,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: { messageId: 'q1', text: 'stale answer' },
    });
    store.appendControlRequest(workflowId, {
      requestId: 'req_valid_q2',
      action: 'reply',
      stepId: 'ask',
      expectedAttempt: 1,
      snapshotSeq: store.readSnapshot(workflowId).lastSeq,
      params: { messageId: 'q2', text: 'fresh answer' },
    });
    sb.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'reply'], stdout: { ok: true, result: { ok: true } }, exitCode: 0 },
      checkRule([doneMessage({ id: 'm_done', dispatchId: 'ctx_1', taskId: 'task_1' })]),
    ]);
    const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
    const { receipts } = store.readControlReceipts(workflowId);
    const staleReceipt = receipts.find((r) => r.requestId === 'req_stale_q1');
    const validReceipt = receipts.find((r) => r.requestId === 'req_valid_q2');
    const replyCalls = sb.readCalls().filter((c) => c.argv[0] === 'orchestration' && c.argv[1] === 'reply');
    checkAssert('V06.3', staleReceipt?.outcome === 'rejected', `stale reply q1 was not rejected (got ${staleReceipt?.outcome})`);
    checkAssert('V06.3', validReceipt?.outcome === 'applied', `matching reply q2 was not applied (got ${validReceipt?.outcome})`);
    checkAssert('V06.3', replyCalls.length === 1, `expected exactly 1 orca reply call, got ${replyCalls.length}`);
    checkAssert('V06.3', out.status === 'succeeded', `expected succeeded, got ${out.status}`);
    return { ok: true, detail: `stale=${staleReceipt?.outcome}, valid=${validReceipt?.outcome}, replyCalls=${replyCalls.length}` };
  } finally {
    sb.cleanup();
  }
}

async function runV06_4() {
  for (const order of [['accept', 'reject'], ['reject', 'accept']]) {
    const sb = makeSandbox(`v06-4-${order[0]}`);
    try {
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'rev',
        agent: 'copilot',
        task: 'Review step.',
        access: 'read',
        accept: 'review',
      }]);
      const runId = `run_v06_4_${order[0]}`;
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
      store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'needs_review' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting',
        runId,
        coordinatorTerminal: 'term_old',
        steps: {
          rev: {
            status: 'awaiting_acceptance',
            attempt: 1,
            dispatchId: 'ctx_1',
            taskId: 'task_1',
            terminal: 'term_1',
            window: 'released',
            verdict: 'needs_review',
          },
        },
      });
      const r1 = await submitControl({
        store,
        workflowId,
        action: order[0],
        stepId: 'rev',
        params: order[0] === 'reject' ? { reason: 'nope' } : {},
      });
      const r2 = await submitControl({
        store,
        workflowId,
        action: order[1],
        stepId: 'rev',
        params: order[1] === 'reject' ? { reason: 'nope' } : {},
      });
      sb.setRules([
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: true }) }, exitCode: 0 },
      ]);
      const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
      const { receipts } = store.readControlReceipts(workflowId);
      const { events } = store.readEvents(workflowId);
      const rec1 = receipts.find((r) => r.requestId === r1.requestId);
      const rec2 = receipts.find((r) => r.requestId === r2.requestId);
      const applied = [rec1, rec2].filter((r) => r?.outcome === 'applied');
      const rejected = [rec1, rec2].filter((r) => r?.outcome === 'rejected');
      checkAssert('V06.4', applied.length === 1 && rejected.length === 1, `order ${order.join('->')} expected 1 applied & 1 rejected, got applied=${applied.length}, rejected=${rejected.length}`);
      checkAssert('V06.4', rec1?.outcome === 'applied' && rec2?.outcome === 'rejected', `order ${order.join('->')} winner mismatch`);
      const accEvents = events.filter((e) => e.type === 'step_accepted');
      const rejEvents = events.filter((e) => e.type === 'step_rejected');
      checkAssert('V06.4', accEvents.length + rejEvents.length === 1, `expected exactly 1 outcome event, got acc=${accEvents.length}, rej=${rejEvents.length}`);
      const expectedWf = order[0] === 'accept' ? 'succeeded' : 'failed';
      checkAssert('V06.4', out.status === expectedWf, `expected ${expectedWf}, got ${out.status}`);
    } finally {
      sb.cleanup();
    }
  }
  return { ok: true, detail: 'both accept->reject and reject->accept yielded exactly 1 outcome' };
}

async function runV06_5() {
  // (a) skip on running worker with unproven stop MUST reject and keep step running
  const sb1 = makeSandbox('v06-5-skip-unproven');
  try {
    const { store, workflowId } = initWorkflow(sb1.home, sb1.workspace, [{
      id: 'work',
      agent: 'copilot',
      task: 'Running step.',
      access: 'read',
      accept: 'report',
    }]);
    const runId = 'run_v06_5_skip';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'work', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        work: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'open' },
      },
    });
    const reqSkip = await submitControl({ store, workflowId, action: 'skip', stepId: 'work' });
    const reqStop = await submitControl({ store, workflowId, action: 'stop' });
    sb1.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: false }) }, exitCode: 0 },
      { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'stopped', processAction: 'not_closed' } }, exitCode: 0 },
    ]);
    const out = await runCoordinator({ workflowId, home: sb1.home, env: { ...sb1.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
    const { receipts } = store.readControlReceipts(workflowId);
    const skipRec = receipts.find((r) => r.requestId === reqSkip.requestId);
    const stopRec = receipts.find((r) => r.requestId === reqStop.requestId);
    checkAssert('V06.5', skipRec?.outcome === 'rejected', `skip with unproven stop was applied (got ${skipRec?.outcome})`);
    checkAssert('V06.5', out.status === 'unknown', `stop with unproven close should settle unknown, got ${out.status}`);
    checkAssert('V06.5', out.result.steps.work.status === 'running', `unproven skip/stop changed step status to ${out.result.steps.work.status}`);
    checkAssert('V06.5', stopRec?.outcome === 'applied', `expected stop receipt applied, got ${stopRec?.outcome}`);
  } finally {
    sb1.cleanup();
  }

  // (b) stop vs retry race on failed step: stop wins -> cancelled, retry rejected
  const sb2 = makeSandbox('v06-5-stop-retry');
  try {
    const { store, workflowId } = initWorkflow(sb2.home, sb2.workspace, [{
      id: 'work',
      agent: 'copilot',
      task: 'Failed step.',
      access: 'read',
      accept: 'report',
    }]);
    const runId = 'run_v06_5_sr';
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'work', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
    store.appendEvent(workflowId, { type: 'step_failed', runId, stepId: 'work', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'failed', reasons: ['err'] } });
    store.writeSnapshot(workflowId, {
      status: 'running',
      runId,
      coordinatorTerminal: 'term_old',
      steps: {
        work: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released', ended: true },
      },
    });
    const reqStop = await submitControl({ store, workflowId, action: 'stop', env: sb2.env });
    sb2.setRules([
      { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
      { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
      { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_1', runId, taskId: 'task_1', terminal: 'term_1', ended: true }) }, exitCode: 0 },
    ]);
    const reqRetry = await submitControl({ store, workflowId, action: 'retry', stepId: 'work', env: sb2.env });
    const out = await runCoordinator({ workflowId, home: sb2.home, env: { ...sb2.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
    const { receipts } = store.readControlReceipts(workflowId);
    checkAssert('V06.5', out.status === 'cancelled', `expected cancelled, got ${out.status}`);
    checkAssert('V06.5', receipts.find((r) => r.requestId === reqStop.requestId)?.outcome === 'applied', 'stop should apply');
    checkAssert('V06.5', receipts.find((r) => r.requestId === reqRetry.requestId)?.outcome === 'rejected', 'retry after stop should reject');
  } finally {
    sb2.cleanup();
  }
  return { ok: true, detail: 'skip/stop unproven fail-closed and stop->retry race legal' };
}

async function runFindingsProbes() {
  const findings = [];

  // FINDING-01: ETIMEDOUT gate error is treated as repairable (triggers dispatchGateFix)
  {
    const sb = makeSandbox('find-01');
    try {
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'edit',
        agent: 'antigravity',
        task: 'Gate timeout repair probe.',
        access: 'write',
        paths: ['a.js'],
        accept: 'report',
        gate: { command: nodeCommand('setTimeout(() => {}, 500)'), timeoutMs: 40 },
      }]);
      const runId = 'run_find_01';
      sb.setRules([
        ...startRule(runId),
        workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
        checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
        { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
        followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
        checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
      ]);
      const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
      const { events } = store.readEvents(workflowId);
      const fixCount = events.filter((e) => e.type === 'gate_fix_dispatched').length;
      if (fixCount > 0) {
        findings.push({
          id: 'FINDING-01',
          property: 'V05.6',
          severity: 'medium',
          kind: 'baseline_finding',
          location: 'src/coordinator/run.js:59-61,2124-2130',
          summary: 'ETIMEDOUT gate timeout is not classified as non-repairable by isNonRepairableGateError(), so coordinator dispatches an automatic repair worker on timeout.',
          counterexample: `gate timeoutMs=40 -> gate_failed(timedOut=true) -> gate_fix_dispatched count=${fixCount}, finalStatus=${out.status}`,
          harm: 'Slow/hung gates trigger unnecessary AGY repair dispatches instead of failing fast; does not cause false success.',
        });
      }
    } finally {
      sb.cleanup();
    }
  }

  // FINDING-02: copilot + accept: 'review' + gate manual accept bypasses gate
  {
    const sb = makeSandbox('find-02');
    try {
      const marker = path.join(sb.workspace, 'copilot-gate-ran.txt');
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'rev',
        agent: 'copilot',
        task: 'Copilot review step with gate.',
        access: 'read',
        accept: 'review',
        gate: { command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(9);`) },
      }]);
      const runId = 'run_find_02';
      const step = store.readPlan(workflowId).steps[0];
      const v = validateReport(step, { type: 'worker_done', outcome: 'succeeded', dispatchId: 'ctx_1' }, { summary: 'ok', evidence: ['e'], checks: [], blockers: [] }, { dispatchId: 'ctx_1' });
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
      store.appendEvent(workflowId, { type: 'step_awaiting_acceptance', runId, stepId: 'rev', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { verdict: 'needs_review' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting',
        runId,
        coordinatorTerminal: 'term_old',
        steps: {
          rev: { status: 'awaiting_acceptance', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'released', verdict: 'needs_review' },
        },
      });
      await submitControl({ store, workflowId, action: 'accept', stepId: 'rev' });
      sb.setRules([
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
      ]);
      const out = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
      if (v.verdict === 'needs_review' && out.status === 'succeeded' && !fs.existsSync(marker)) {
        findings.push({
          id: 'FINDING-02',
          property: 'V05.1',
          severity: 'medium',
          kind: 'baseline_finding',
          location: 'src/plan/validate.js:559-574; src/accept/validate.js:187; src/coordinator/run.js:1463-1492',
          summary: 'Non-AGY step (agent="copilot", accept="review") with gate is accepted by validatePlan, enters awaiting_acceptance, and manual accept succeeds without running step.gate.',
          counterexample: `verdict=${v.verdict} -> manual accept -> status=${out.status}, gateExecuted=${fs.existsSync(marker)}`,
          harm: 'A copilot review step that explicitly declares a gate can be manually accepted even though the gate exits 9 and never ran. AGY gated steps are unaffected.',
        });
      }
    } finally {
      sb.cleanup();
    }
  }

  // FINDING-03: duplicate requestId for pause within same readUnhandledRequests batch appends duplicate paused events
  {
    const sb = makeSandbox('find-03');
    try {
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'read1',
        agent: 'copilot',
        task: 'Batch dup pause probe.',
        access: 'read',
        accept: 'report',
      }]);
      const runId = 'run_find_03';
      store.appendControlRequest(workflowId, { requestId: 'req_same', action: 'pause', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
      store.appendControlRequest(workflowId, { requestId: 'req_same', action: 'pause', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
      store.appendControlRequest(workflowId, { requestId: 'req_stop', action: 'stop', stepId: null, expectedAttempt: null, snapshotSeq: 0, params: {} });
      sb.setRules(startRule(runId));
      await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
      const { events } = store.readEvents(workflowId);
      const { receipts } = store.readControlReceipts(workflowId);
      const pausedCount = events.filter((e) => e.type === 'paused' && e.requestId === 'req_same').length;
      const receiptCount = receipts.filter((r) => r.requestId === 'req_same').length;
      if (pausedCount > 1) {
        findings.push({
          id: 'FINDING-03',
          property: 'V06.1',
          severity: 'low',
          kind: 'baseline_finding',
          location: 'src/coordinator/run.js:297-303,1420-1458',
          summary: 'Duplicate requestId entries for "pause" in the same control-requests.jsonl poll batch emit duplicate "paused" events because readUnhandledRequests does not deduplicate within the batch and pause lacks a handledRequestIds/paused guard.',
          counterexample: `2 lines with requestId=req_same -> paused events=${pausedCount}, control-receipts=${receiptCount}`,
          harm: 'Journal audit log records duplicate paused events for one requestId; receipt log stays deduplicated and paused state is idempotent.',
        });
      }
    } finally {
      sb.cleanup();
    }
  }

  // FINDING-04: handleRetry does not clear st.gate when next attempt fails before runGate
  {
    const sb = makeSandbox('find-04');
    try {
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'edit',
        agent: 'antigravity',
        task: 'Retry stale gate field probe.',
        access: 'write',
        paths: ['a.js'],
        accept: 'report',
        gate: { command: nodeCommand('process.exit(3)') },
      }]);
      const runId = 'run_find_04';
      sb.setRules([
        ...startRule(runId),
        workerStartRule({ runId, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' }),
        checkRule([doneMessage({ id: 'm1', dispatchId: 'ctx_1', taskId: 'task_1' })]),
        { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
        followUpRule({ runId, followUpOf: 'ctx_1', dispatchId: 'ctx_2', taskId: 'task_2', terminal: 'term_1' }),
        checkRule([doneMessage({ id: 'm2', dispatchId: 'ctx_2', taskId: 'task_2' })]),
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0 },
      ]);
      await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c' } });
      store.appendControlRequest(workflowId, { requestId: 'req_r', action: 'retry', stepId: 'edit', expectedAttempt: 2, snapshotSeq: store.readSnapshot(workflowId).lastSeq, params: {} });
      sb.setRules([
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_c2' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_2', runId, taskId: 'task_2', terminal: 'term_1', ended: true }) }, exitCode: 0, once: true },
        workerStartRule({ runId, dispatchId: 'ctx_3', taskId: 'task_2', terminal: 'term_3' }),
        checkRule([doneMessage({ id: 'm3', dispatchId: 'ctx_3', taskId: 'task_2', bodyOverride: 'invalid-json' })]),
        { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: realWorkerShow({ dispatchId: 'ctx_3', runId, taskId: 'task_2', terminal: 'term_3', ended: true }) }, exitCode: 0 },
      ]);
      const out2 = await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_c2' }, takeover: true });
      if (out2.result.steps.edit.gate !== null) {
        findings.push({
          id: 'FINDING-04',
          property: 'V05.4',
          severity: 'low',
          kind: 'baseline_finding',
          location: 'src/coordinator/run.js:1327-1350,2576-2607',
          summary: 'handleRetry and applyEventToState(step_retried) do not reset st.gate to null; if the retried attempt fails before runGate executes, result.steps[id].gate retains the previous attempt gate record.',
          counterexample: `attempt=${out2.result.steps.edit.attempt} failed on invalid JSON report -> retained gate.exitCode=${out2.result.steps.edit.gate.exitCode}`,
          harm: 'Stale gate metadata can mislead operators inspecting the retried attempt result; does not cause acceptance.',
        });
      }
    } finally {
      sb.cleanup();
    }
  }

  // FINDING-05: direct control-requests.jsonl reply omitting params.messageId answers whichever question is currently pending
  {
    const sb = makeSandbox('find-05');
    try {
      const { store, workflowId } = initWorkflow(sb.home, sb.workspace, [{
        id: 'ask',
        agent: 'copilot',
        task: 'Direct reply without messageId probe.',
        access: 'read',
        accept: 'report',
      }]);
      const runId = 'run_find_05';
      store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
      store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', payload: { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' } });
      store.appendEvent(workflowId, { type: 'question_received', runId, stepId: 'ask', attempt: 1, taskId: 'task_1', dispatchId: 'ctx_1', messageId: 'q2', payload: { kind: 'question', messageId: 'q2', text: 'Rotated question?' } });
      store.writeSnapshot(workflowId, {
        status: 'waiting',
        runId,
        coordinatorTerminal: 'term_old',
        steps: {
          ask: { status: 'waiting_human', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1', window: 'open', question: { messageId: 'q2', text: 'Rotated question?' } },
        },
      });
      store.appendControlRequest(workflowId, { requestId: 'req_no_mid', action: 'reply', stepId: 'ask', expectedAttempt: 1, snapshotSeq: store.readSnapshot(workflowId).lastSeq, params: { text: 'answer without messageId' } });
      sb.setRules([
        { match: ['orchestration', 'run-use'], stdout: { ok: true, result: { runId, coordinatorHandle: 'term_new' } }, exitCode: 0 },
        { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
        { match: ['orchestration', 'inbox'], stdout: { ok: true, result: { messages: [] } }, exitCode: 0 },
        { match: ['orchestration', 'reply'], stdout: { ok: true, result: { ok: true } }, exitCode: 0 },
        checkRule([doneMessage({ id: 'm_done', dispatchId: 'ctx_1', taskId: 'task_1' })]),
      ]);
      await runCoordinator({ workflowId, home: sb.home, env: { ...sb.env, ORCA_TERMINAL_HANDLE: 'term_new' }, takeover: true });
      const rec = store.readControlReceipts(workflowId).receipts.find((r) => r.requestId === 'req_no_mid');
      if (rec?.outcome === 'applied') {
        findings.push({
          id: 'FINDING-05',
          property: 'V06.3',
          severity: 'low',
          kind: 'baseline_finding',
          location: 'src/coordinator/run.js:1388-1394',
          summary: 'handleReply skips the messageId match check when a raw control-requests.jsonl entry omits params.messageId. submitControl always stamps params.messageId, protecting standard CLI/API callers.',
          counterexample: `raw reply without params.messageId while pending=q2 -> receipt=${rec.outcome}`,
          harm: 'A direct journal writer omitting messageId could answer a rotated newer question instead of being rejected as stale.',
        });
      }
    } finally {
      sb.cleanup();
    }
  }

  return findings;
}

const RUNNERS = {
  'V05.1': runV05_1,
  'V05.2': runV05_2,
  'V05.3': runV05_3,
  'V05.4': runV05_4,
  'V05.5': runV05_5,
  'V05.6': runV05_6,
  'V06.1': runV06_1,
  'V06.2': runV06_2,
  'V06.3': runV06_3,
  'V06.4': runV06_4,
  'V06.5': runV06_5,
};

async function main() {
  if (target === 'findings') {
    const findings = await runFindingsProbes();
    console.log(JSON.stringify({ ok: true, findings }));
    return;
  }
  if (target === 'all') {
    const results = {};
    for (const [id, fn] of Object.entries(RUNNERS)) {
      results[id] = await fn();
    }
    console.log(JSON.stringify({ ok: true, results }));
    return;
  }
  const fn = RUNNERS[target];
  if (!fn) {
    throw new Error(`Unknown target property: ${target}`);
  }
  const result = await fn();
  console.log(JSON.stringify({ ok: true, property: target, result }));
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
