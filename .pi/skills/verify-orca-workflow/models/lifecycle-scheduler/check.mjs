#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.cwd();
const DEFAULT_SRC_ROOT = path.join(REPO_ROOT, 'src');
const PROOF_MODE = process.argv.includes('--proof');
const GROUP = 'lifecycle-scheduler';
const SYNC_COMMIT = '718679354aafd0061e1112599ebe567482c7fc4a';
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

class PropertyError extends Error {
  constructor(propertyId, code, message) {
    super(`[${propertyId}] ${code}: ${message}`);
    this.name = 'PropertyError';
    this.propertyId = propertyId;
    this.code = code;
  }
}

function propAssert(condition, propertyId, code, message) {
  if (!condition) {
    throw new PropertyError(propertyId, code, message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveTlaJar() {
  const envJar = process.env.TLA2TOOLS_JAR?.trim();
  const candidates = envJar
    ? [envJar]
    : [path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return path.resolve(candidate);
    }
  }
  throw new Error(`tla2tools.jar not found. Checked: ${candidates.join(', ')}`);
}

function getToolVersions(jarPath) {
  const javaRes = spawnSync('java', ['-version'], { encoding: 'utf8' });
  const javaLine = `${javaRes.stderr ?? ''}\n${javaRes.stdout ?? ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? 'unknown';
  const tlcHelp = spawnSync('java', ['-cp', jarPath, 'tlc2.TLC', '-h'], { encoding: 'utf8' });
  const tlcLine = `${tlcHelp.stdout ?? ''}\n${tlcHelp.stderr ?? ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.includes('Version')) ?? 'unknown';
  return {
    node: process.version,
    java: javaLine,
    tlc: tlcLine,
    jarPath,
  };
}

function runTlcModel({ jarPath, tlaFile, cfgFile, metadir }) {
  fs.mkdirSync(metadir, { recursive: true });
  const res = spawnSync(
    'java',
    ['-cp', jarPath, 'tlc2.TLC', '-workers', 'auto', '-metadir', metadir, '-config', cfgFile, tlaFile],
    {
      cwd: SCRIPT_DIR,
      encoding: 'utf8',
      timeout: 120000,
    },
  );
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found,\s+(\d+)\s+states left on queue/);
  const depthMatch = output.match(/The depth of the complete state graph search is (\d+)\./);
  const deadlock = /Deadlock reached/i.test(output);
  const noError = /Model checking completed\.\s+No error has been found\./i.test(output);
  const errorLine = output
    .split(/\r?\n/)
    .find((l) => /Error:|Invariant .* is violated|Deadlock reached/i.test(l)) ?? null;
  return {
    model: path.basename(tlaFile),
    config: path.basename(cfgFile),
    exitCode: res.status,
    ok: res.status === 0 && noError && !deadlock,
    statesGenerated: statesMatch ? Number(statesMatch[1]) : null,
    distinctStates: statesMatch ? Number(statesMatch[2]) : null,
    leftOnQueue: statesMatch ? Number(statesMatch[3]) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
    deadlock,
    error: errorLine,
    rawError: res.error ? res.error.message : null,
  };
}

const FAKE_ORCA_SOURCE = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const stateFile = process.env.LS_FAKE_ORCA_STATE;
const logFile = process.env.LS_FAKE_ORCA_LOG;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function appendLog(entry) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
}

function argValue(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ok(result) {
  process.stdout.write(JSON.stringify({ ok: true, result }));
}

function fail(code, message, data = {}) {
  process.stdout.write(JSON.stringify({ ok: false, error: { code, message, data } }));
  process.exitCode = 1;
}

function appendControl(req) {
  const wfDir = req.wfDir;
  if (!wfDir) return;
  const reqPath = path.join(wfDir, 'control-requests.jsonl');
  const existing = fs.existsSync(reqPath)
    ? fs.readFileSync(reqPath, 'utf8').trim().split(/\\r?\\n/).filter(Boolean).length
    : 0;
  const record = {
    requestId: req.requestId,
    action: req.action,
    ...(req.stepId ? { stepId: req.stepId } : {}),
    expectedAttempt: req.expectedAttempt ?? null,
    snapshotSeq: req.snapshotSeq ?? 0,
    params: req.params ?? {},
    schemaVersion: 1,
    workflowId: req.workflowId,
    seq: existing + 1,
    time: new Date().toISOString(),
  };
  fs.appendFileSync(reqPath, JSON.stringify(record) + '\\n', 'utf8');
}

function makeWorkerDone(spec, runId, idx) {
  const report = {
    summary: 'Completed ' + spec.stepId + ' attempt ' + spec.attempt,
    evidence: ['fake-orca verified ' + spec.dispatchId],
    checks: [{ name: 'unit', status: 'passed', evidence: 'ok' }],
    blockers: [],
  };
  const outcome = spec.outcome ?? 'succeeded';
  if (outcome === 'failed') {
    report.blockers = ['forced failure'];
  }
  return {
    id: 'msg_' + spec.dispatchId + '_' + idx,
    type: 'worker_done',
    runId,
    from: 'dispatch:' + spec.dispatchId,
    to: 'run:' + runId,
    subject: 'done ' + spec.stepId,
    body: JSON.stringify(report),
    payload: {
      dispatchId: spec.dispatchId,
      taskId: spec.taskId,
      runId,
      ...(spec.retryOf ? {} : { attempt: spec.attempt }),
      stepId: spec.stepId,
      outcome,
    },
  };
}

async function main() {
  const state = readJson(stateFile, { runId: 'run_1' });
  const cmd = argv.slice(0, 2).join(' ');
  const sub = argv[0];
  appendLog({ argv, time: new Date().toISOString() });

  if (cmd === 'orchestration run-create') {
    ok({ runId: state.runId, coordinatorHandle: state.coordinatorHandle ?? 'term_coord' });
    return;
  }
  if (cmd === 'orchestration run-current') {
    ok({ runId: state.runId, coordinatorHandle: state.coordinatorHandle ?? 'term_coord' });
    return;
  }
  if (cmd === 'orchestration run-use') {
    ok({ runId: argValue('--run') ?? state.runId, coordinatorHandle: state.coordinatorHandle ?? 'term_coord' });
    return;
  }
  if (cmd === 'terminal show') {
    const terminal = argValue('--terminal');
    const info = state.terminals?.[terminal];
    if (!info) {
      fail('terminal_not_found', 'terminal not found', { terminalHandle: terminal });
      return;
    }
    ok({ terminal: { handle: terminal, ...info } });
    return;
  }
  if (cmd === 'orchestration worker-start') {
    const counterFile = stateFile + '.starts.json';
    const starts = readJson(counterFile, []);
    const specFile = argValue('--spec-file');
    const taskArg = argValue('--task');
    const retryOf = argValue('--retry-of');
    const specName = specFile ? path.basename(specFile) : (taskArg ?? 'retry');
    const match = specFile ? /^(.+)-([0-9]+)\\.md$/.exec(specName) : null;
    const stepId = match ? match[1] : (state.taskToStep?.[taskArg] ?? specName);
    const seenCount = starts.filter((s) => s.stepId === stepId).length + 1;
    const attempt = match ? Number(match[2]) : (seenCount + (state.attemptOffsetByStep?.[stepId] ?? 0));
    const seq = starts.length + 1;
    if (typeof state.maxStartsPerStep === 'number' && seenCount > state.maxStartsPerStep) {
      fail('max_starts_exceeded', 'fake-orca capped repeated worker-start for ' + stepId, { stepId, attempt });
      return;
    }
    const dispatchId = 'ctx_' + stepId + '_' + seq;
    const taskId = retryOf && taskArg ? taskArg : ('task_' + stepId + '_' + seq);
    const terminal = 'term_w_' + stepId + '_' + seq;
    const entry = {
      stepId,
      attempt,
      dispatchId,
      taskId,
      terminal,
      specFile,
      taskArg,
      retryOf,
      time: new Date().toISOString(),
    };
    starts.push(entry);
    fs.writeFileSync(counterFile, JSON.stringify(starts, null, 2), 'utf8');

    const hook = (state.onStartHooks ?? []).find((h) => h.stepId === stepId && (h.attempt === undefined || h.attempt === attempt));
    if (hook?.delayMs) {
      await sleep(hook.delayMs);
    }
    if (hook?.appendControl) {
      appendControl({ ...hook.appendControl, workflowId: state.workflowId, wfDir: state.wfDir });
    }
    if (hook?.waitForFile) {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(hook.waitForFile) && Date.now() < deadline) {
        await sleep(10);
      }
    }
    ok({
      dispatchId,
      taskId,
      runId: state.runId,
      state: 'running',
      agent: argValue('--agent') ?? 'antigravity',
      mode: 'background',
      terminal,
      workspace: state.workspaceRoot ?? process.cwd(),
    });
    return;
  }
  if (cmd === 'orchestration check') {
    const starts = readJson(stateFile + '.starts.json', []);
    const deliveredFile = stateFile + '.delivered.json';
    const delivered = readJson(deliveredFile, []);
    const deliveredSet = new Set(delivered);
    const messages = [];

    for (const s of starts) {
      if (deliveredSet.has(s.dispatchId)) continue;
      const hook = (state.onCheckHooks ?? []).find((h) => h.stepId === s.stepId && (h.attempt === undefined || h.attempt === s.attempt));
      if (hook?.skipDeliver) continue;
      if (hook?.waitForFile && !fs.existsSync(hook.waitForFile)) continue;
      if (hook?.appendControlBeforeDeliver && !deliveredSet.has('ctrl_' + s.dispatchId)) {
        appendControl({ ...hook.appendControlBeforeDeliver, workflowId: state.workflowId, wfDir: state.wfDir });
        delivered.push('ctrl_' + s.dispatchId);
        deliveredSet.add('ctrl_' + s.dispatchId);
        fs.writeFileSync(deliveredFile, JSON.stringify(delivered), 'utf8');
        if (hook.delayDeliverAfterControl) {
          continue;
        }
      }
      const outcome = hook?.outcome ?? 'succeeded';
      messages.push(makeWorkerDone({ ...s, outcome }, state.runId, messages.length + 1));
      delivered.push(s.dispatchId);
      deliveredSet.add(s.dispatchId);
    }
    fs.writeFileSync(deliveredFile, JSON.stringify(delivered), 'utf8');
    if (messages.length === 0) {
      await sleep(30);
    }
    ok({ messages });
    return;
  }
  if (cmd === 'orchestration worker-show') {
    const dispatchId = argValue('--dispatch');
    const starts = readJson(stateFile + '.starts.json', []);
    const s = starts.find((entry) => entry.dispatchId === dispatchId) ?? state.extraWorkers?.[dispatchId];
    if (!s) {
      fail('worker_not_found', 'worker not found', { dispatchId });
      return;
    }
    const ended = state.endedDispatches?.includes(dispatchId) || s.ended === true;
    ok({
      dispatchId: s.dispatchId,
      taskId: s.taskId,
      runId: state.runId,
      terminal: s.terminal,
      workspace: state.workspaceRoot ?? process.cwd(),
      state: ended ? 'completed' : 'running',
      liveness: ended ? 'exited' : 'running',
      terminalState: ended ? 'released' : 'open',
      owned: true,
      retained: false,
      keptOpen: false,
      observation: { exactWorker: true },
    });
    return;
  }
  if (cmd === 'orchestration worker-stop') {
    const dispatchId = argValue('--dispatch');
    const ended = new Set(state.endedDispatches ?? []);
    ended.add(dispatchId);
    state.endedDispatches = [...ended];
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    ok({
      dispatchId,
      state: 'stopped',
      processAction: 'closed_agent_terminal',
    });
    return;
  }
  if (cmd === 'orchestration inbox') {
    ok({ messages: state.inboxMessages ?? [] });
    return;
  }
  if (cmd === 'orchestration dispatch-show') {
    const taskId = argValue('--task');
    const entry = state.dispatchShowByTask?.[taskId];
    if (!entry) {
      fail('dispatch_not_found', 'dispatch not found', { taskId });
      return;
    }
    ok(entry);
    return;
  }
  if (sub === 'orchestration') {
    fail('unsupported', 'Unsupported orchestration command: ' + argv.join(' '));
    return;
  }
  fail('unsupported', 'Unsupported command: ' + argv.join(' '));
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\\n');
  process.exitCode = 64;
});
`;

function createFakeOrcaEnv(baseDir, scenario) {
  const scriptPath = path.join(baseDir, 'fake-orca.mjs');
  if (!fs.existsSync(scriptPath)) {
    fs.writeFileSync(scriptPath, FAKE_ORCA_SOURCE, { encoding: 'utf8', mode: 0o755 });
  }
  const stateFile = path.join(baseDir, `orca-state-${crypto.randomBytes(4).toString('hex')}.json`);
  const logFile = path.join(baseDir, `orca-log-${crypto.randomBytes(4).toString('hex')}.jsonl`);
  fs.writeFileSync(stateFile, JSON.stringify(scenario, null, 2), 'utf8');
  return {
    stateFile,
    logFile,
    startsFile: `${stateFile}.starts.json`,
    env: {
      ...process.env,
      ORCA_TERMINAL_HANDLE: scenario.coordinatorHandle ?? 'term_coord',
      ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, scriptPath]),
      LS_FAKE_ORCA_STATE: stateFile,
      LS_FAKE_ORCA_LOG: logFile,
    },
    readStarts() {
      try {
        return JSON.parse(fs.readFileSync(this.startsFile, 'utf8'));
      } catch {
        return [];
      }
    },
    readLog() {
      try {
        return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
  };
}

async function loadModules(srcRoot) {
  const imp = (rel) => import(pathToFileURL(path.join(srcRoot, rel)).href);
  const [runMod, takeoverMod, controlMod, scheduleMod, storeMod, planMod] = await Promise.all([
    imp('coordinator/run.js'),
    imp('coordinator/takeover.js'),
    imp('control/index.js'),
    imp('scheduler/schedule.js'),
    imp('store/index.js'),
    imp('plan/index.js'),
  ]);
  return {
    runCoordinator: runMod.runCoordinator,
    startTakeoverCoordinator: takeoverMod.startTakeoverCoordinator,
    checkOwnershipLive: takeoverMod.checkOwnershipLive,
    submitControl: controlMod.submitControl,
    availableActions: controlMod.availableActions,
    affectedDownstream: controlMod.affectedDownstream,
    executeResume: controlMod.executeResume,
    nextDispatchable: scheduleMod.nextDispatchable,
    buildUpstreamInput: scheduleMod.buildUpstreamInput,
    createStore: storeMod.createStore,
    newWorkflowId: storeMod.newWorkflowId,
    validatePlan: planMod.validatePlan,
  };
}

function makeWorkspace(baseDir) {
  const ws = path.join(baseDir, `ws-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function initWorkflow(mods, home, workspaceRoot, planInput, { submitterTerminal = 'term_sub' } = {}) {
  const withTitles = {
    title: 'Lifecycle scheduler check',
    ...planInput,
    steps: planInput.steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  };
  const validated = mods.validatePlan(withTitles);
  assert.equal(validated.ok, true, `Plan validation failed: ${JSON.stringify(validated.diagnostics)}`);
  const store = mods.createStore(home);
  const workflowId = mods.newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot,
      submitterTerminal,
      host: 'cli',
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
      checks: [],
      window: 'unknown',
      attempts: [],
      terminal: null,
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting',
    startedAt: new Date().toISOString(),
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps,
  });
  return {
    store,
    workflowId,
    plan: validated.plan,
    wfDir: path.join(home, 'workflows', workflowId),
  };
}

async function waitFor(fn, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeoutMs);
    }),
  ]);
}

function readControlEvents(store, workflowId) {
  return store.readEvents(workflowId).events;
}

// =========================================================================
// Property Verifiers (V01.1 - V01.5, V02.1 - V02.5)
// =========================================================================

async function verifyV01_1(mods, scratch, findings) {
  const home = path.join(scratch, `v01_1-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId } = initWorkflow(mods, home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 't', access: 'read', accept: 'report' }],
  });

  // 1) Exclusive acquire
  const tok1 = store.acquireOwnership(workflowId, { owner: 'coordinator:111@t1', pid: process.pid, terminal: 't1' });
  let dupAcquireRejected = false;
  try {
    store.acquireOwnership(workflowId, { owner: 'coordinator:222@t2', pid: process.pid, terminal: 't2' });
  } catch (err) {
    dupAcquireRejected = err?.code === 'OWNERSHIP_HELD';
  }
  propAssert(dupAcquireRejected, 'V01.1', 'ASSERTION_V01_1', 'Second concurrent acquireOwnership must fail with OWNERSHIP_HELD.');

  // 2) Live owner blocks takeover
  propAssert(mods.checkOwnershipLive(store.readOwnership(workflowId)).live === true, 'V01.1', 'ASSERTION_V01_1', 'Live owner PID must be reported live.');

  // 3) Stale generation takeover must be rejected even if caller passes wrong generation
  let staleTakeoverRejected = false;
  try {
    store.takeoverOwnership(workflowId, {
      owner: 'coordinator:333@t3',
      pid: process.pid,
      expectedGeneration: 'wrong-stale-generation',
    });
  } catch (err) {
    staleTakeoverRejected = err?.code === 'OWNERSHIP_HELD';
  }
  propAssert(staleTakeoverRejected, 'V01.1', 'ASSERTION_V01_1', 'takeoverOwnership with stale expectedGeneration must throw OWNERSHIP_HELD.');

  // 4) Matching generation takeover succeeds and invalidates old token on release
  const tok2 = store.takeoverOwnership(workflowId, {
    owner: 'coordinator:444@t4',
    pid: process.pid,
    expectedGeneration: tok1.generation,
  });
  propAssert(tok2.generation !== tok1.generation, 'V01.1', 'ASSERTION_V01_1', 'Takeover must mint a new ownership generation.');
  let staleReleaseRejected = false;
  try {
    store.releaseOwnership(workflowId, tok1);
  } catch (err) {
    staleReleaseRejected = err?.code === 'OWNERSHIP_MISMATCH';
  }
  propAssert(staleReleaseRejected, 'V01.1', 'ASSERTION_V01_1', 'Stale token releaseOwnership must fail with OWNERSHIP_MISMATCH.');

  // 5) Architectural fencing probe (baseline only, does not mutate failure expectations)
  if (findings) {
    let ev;
    try {
      ev = store.appendEvent(workflowId, { type: 'fencing_probe', payload: { from: 'stale-owner' } });
    } catch (error) {
      if (error.code !== 'OWNERSHIP_MISMATCH') throw error;
    }
    if (ev?.seq > 0) {
      findings.push({
        id: 'F-V01.1-NO-STORE-FENCING',
        property: 'V01.1',
        severity: 'low',
        kind: 'architectural_assumption',
        summary: 'store.appendEvent / writeSnapshot / writeResult 不驗證 ownership generation token，單一有效協調器依賴 PID/terminal fail-stop 假設。',
        location: 'src/store/store.js (appendEvent, writeSnapshot, writeResult)',
        counterexample: 'tok1 已被 tok2 takeover 取代後，未持有 tok2 的呼叫端仍成功寫入 event seq=' + ev.seq + '。',
        harm: '若舊協調器行程在 PID/terminal 被誤判死亡後仍存活或恢復執行，可能寫入過期事件、快照或結果。',
      });
    }
  }

  store.releaseOwnership(workflowId, tok2);
  propAssert(store.readOwnership(workflowId) === null, 'V01.1', 'ASSERTION_V01_1', 'Ownership must be null after matching release.');
  return { checked: 'acquire exclusivity, live check, generation CAS, stale release rejection' };
}

async function verifyV01_2(mods, scratch, findings) {
  const home = path.join(scratch, `v01_2-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId, wfDir } = initWorkflow(mods, home, ws, {
    version: 1,
    maxParallel: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'step 2', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ],
  });

  // Pause is submitted right before s1's worker_done is delivered; s1 completes after pause takes effect.
  const orca = createFakeOrcaEnv(home, {
    runId: 'run_v012',
    workflowId,
    wfDir,
    workspaceRoot: ws,
    onCheckHooks: [
      {
        stepId: 's1',
        appendControlBeforeDeliver: { requestId: 'req_pause_1', action: 'pause' },
        delayDeliverAfterControl: true,
      },
    ],
  });

  const runPromise = mods.runCoordinator({ workflowId, home, env: orca.env, checkTimeoutMs: 100 });
  try {
    await waitFor(() => store.readSnapshot(workflowId)?.paused === true, 5000, 'pause snapshot');
    await sleep(120);
    const eventsAfterPause = readControlEvents(store, workflowId);
    const pauseSeq = eventsAfterPause.find((e) => e.type === 'paused')?.seq ?? null;
    propAssert(pauseSeq !== null, 'V01.2', 'ASSERTION_V01_2', 'paused event must be persisted after pause request.');

    const dispatchedAfterPause = eventsAfterPause.filter((e) => e.type === 'dispatch_intent' && e.seq > pauseSeq);
    propAssert(dispatchedAfterPause.length === 0, 'V01.2', 'ASSERTION_V01_2', `No dispatch_intent allowed after pause takes effect (found ${dispatchedAfterPause.length}).`);

    // s1 completes after pause takes effect; s2 must still not dispatch while paused!
    await waitFor(() => store.readSnapshot(workflowId)?.steps?.s1?.status === 'accepted', 5000, 's1 accepted while paused');
    await sleep(100);
    const eventsWhileStillPaused = readControlEvents(store, workflowId);
    const s2DispatchWhilePaused = eventsWhileStillPaused.filter((e) => e.type === 'dispatch_intent' && e.stepId === 's2' && e.seq > pauseSeq);
    propAssert(s2DispatchWhilePaused.length === 0, 'V01.2', 'ASSERTION_V01_2', 'Step s2 was dispatched while workflow remained paused after s1 finished.');
  } finally {
    try {
      await mods.submitControl({ store, workflowId, action: 'stop', env: orca.env, home });
    } catch {
      // Workflow may already be settled.
    }
    await withTimeout(runPromise, 5000, 'v01_2 run finish').catch(() => {});
  }

  // Pause/dispatch race probe (baseline only): queue pause during p1 worker-start with p2 ready in same dispatchReadySteps() loop
  if (findings) {
    const rHome = path.join(scratch, `v01_2_race-${crypto.randomBytes(3).toString('hex')}`);
    const rWs = makeWorkspace(rHome);
    const rHold = path.join(rHome, 'hold-race.flag');
    const race = initWorkflow(mods, rHome, rWs, {
      version: 1,
      maxParallel: 2,
      steps: [
        { id: 'p1', agent: 'antigravity', task: 'parallel 1', access: 'read', accept: 'report' },
        { id: 'p2', agent: 'antigravity', task: 'parallel 2', access: 'read', accept: 'report' },
      ],
    });
    const rOrca = createFakeOrcaEnv(rHome, {
      runId: 'run_v012_race',
      workflowId: race.workflowId,
      wfDir: race.wfDir,
      workspaceRoot: rWs,
      onStartHooks: [
        {
          stepId: 'p1',
          attempt: 1,
          appendControl: { requestId: 'req_pause_race', action: 'pause' },
        },
      ],
      onCheckHooks: [
        { stepId: 'p1', waitForFile: rHold },
        { stepId: 'p2', waitForFile: rHold },
      ],
    });
    const rRun = mods.runCoordinator({ workflowId: race.workflowId, home: rHome, env: rOrca.env, checkTimeoutMs: 80 });
    try {
      await waitFor(() => {
        const evs = readControlEvents(race.store, race.workflowId);
        return evs.some((e) => e.type === 'paused');
      }, 5000, 'race pause applied');
    } finally {
      try {
        await mods.submitControl({ store: race.store, workflowId: race.workflowId, action: 'stop', env: rOrca.env, home: rHome });
      } catch {
        // Workflow may already be settled.
      }
      await withTimeout(rRun, 5000, 'v01_2 race run finish').catch(() => {});
    }

    const rEvents = readControlEvents(race.store, race.workflowId);
    const rPauseSeq = rEvents.find((e) => e.type === 'paused')?.seq ?? Number.MAX_SAFE_INTEGER;
    const p2Intent = rEvents.find((e) => e.type === 'dispatch_intent' && e.stepId === 'p2');
    const afterApplied = rEvents.filter((e) => e.type === 'dispatch_intent' && e.seq > rPauseSeq);
    propAssert(afterApplied.length === 0, 'V01.2', 'ASSERTION_V01_2', 'In pause/dispatch race, no dispatch may occur after paused event.');
    if (p2Intent && p2Intent.seq < rPauseSeq) {
      findings.push({
        id: 'F-V01.2-PAUSE-DISPATCH-RACE',
        property: 'V01.2',
        severity: 'warning',
        kind: 'async_race_window',
        summary: 'pause 請求在 dispatchReadySteps() 非同步等待 p1 worker-start 期間寫入 control-requests.jsonl 後，p2 仍會在同一迴圈被派發；待 paused 事件生效後才停止後續派發。',
        location: 'src/coordinator/run.js (dispatchReadySteps, main loop if (!paused))',
        counterexample: `control-requests.jsonl 於 p1 worker-start 期間寫入 req_pause_race → p2 dispatch_intent 於 seq=${p2Intent.seq} 寫入 → paused 事件於 seq=${rPauseSeq} 才生效（paused 之後派發數=${afterApplied.length}）。`,
        harm: '使用者發出 pause 後，已在同批 dispatchReadySteps() 就緒的步驟仍可能多派發一個或多個 worker，增加額外成本與副作用；但 pause 生效後不會再派發。',
      });
    }
  }
  return { checked: 'no dispatch after pause takes effect + pause/dispatch race probe' };
}

async function verifyV01_3(mods, scratch) {
  const home = path.join(scratch, `v01_3-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId, wfDir } = initWorkflow(mods, home, ws, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'step 2', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ],
  });

  const gateFile = path.join(home, 'allow-s1-done.flag');
  const orca = createFakeOrcaEnv(home, {
    runId: 'run_v013',
    workflowId,
    wfDir,
    workspaceRoot: ws,
    maxStartsPerStep: 2,
    onCheckHooks: [{ stepId: 's1', waitForFile: gateFile }],
  });

  const runPromise = mods.runCoordinator({ workflowId, home, env: orca.env, checkTimeoutMs: 80 });
  let settled;
  try {
    await waitFor(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.steps?.s1?.status === 'running' || (snap && TERMINAL_STATUSES.has(snap.status));
    }, 5000, 's1 running');
    const s1AfterStart = orca.readStarts().filter((s) => s.stepId === 's1');
    propAssert(s1AfterStart.length === 1, 'V01.3', 'ASSERTION_V01_3', `Active step s1 was re-dispatched before resume (worker-start count=${s1AfterStart.length}).`);
    await mods.submitControl({ store, workflowId, action: 'pause', env: orca.env, home });
    await waitFor(() => {
      const snap = store.readSnapshot(workflowId);
      return snap?.paused === true || (snap && TERMINAL_STATUSES.has(snap.status));
    }, 5000, 'workflow paused');
    const s1AfterPause = orca.readStarts().filter((s) => s.stepId === 's1');
    propAssert(s1AfterPause.length === 1, 'V01.3', 'ASSERTION_V01_3', `Active step s1 was re-dispatched around pause/resume (worker-start count=${s1AfterPause.length}).`);
    await mods.submitControl({ store, workflowId, action: 'resume', env: orca.env, home });
    await waitFor(() => store.readSnapshot(workflowId)?.paused === false, 5000, 'workflow resumed');
    await sleep(100);

    const s1StartsBeforeDone = orca.readStarts().filter((s) => s.stepId === 's1');
    propAssert(s1StartsBeforeDone.length === 1, 'V01.3', 'ASSERTION_V01_3', `Active step s1 must not be re-dispatched after resume (worker-start count=${s1StartsBeforeDone.length}).`);

    fs.writeFileSync(gateFile, 'go', 'utf8');
    settled = await withTimeout(runPromise, 6000, 'v01_3 settle');
    propAssert(settled.status === 'succeeded', 'V01.3', 'ASSERTION_V01_3', `Expected succeeded after resume, got ${settled.status}.`);
    const s1StartsTotal = orca.readStarts().filter((s) => s.stepId === 's1');
    propAssert(s1StartsTotal.length === 1, 'V01.3', 'ASSERTION_V01_3', `Step s1 must have exactly 1 dispatch total (got ${s1StartsTotal.length}).`);
  } finally {
    if (!settled) {
      try {
        fs.writeFileSync(gateFile, 'go', 'utf8');
        await mods.submitControl({ store, workflowId, action: 'stop', env: orca.env, home });
      } catch {
        // Workflow may already be settled.
      }
      await withTimeout(runPromise, 5000, 'v01_3 cleanup').catch(() => {});
    }
  }
  return { checked: 'pause/resume keeps active step running without duplicate dispatch' };
}

async function verifyV01_4(mods, scratch) {
  const home = path.join(scratch, `v01_4-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId, wfDir } = initWorkflow(mods, home, ws, {
    version: 1,
    maxParallel: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'step 2', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ],
  });

  const gateFile = path.join(home, 'never-done.flag');
  const orca = createFakeOrcaEnv(home, {
    runId: 'run_v014',
    workflowId,
    wfDir,
    workspaceRoot: ws,
    onCheckHooks: [{ stepId: 's1', waitForFile: gateFile }],
  });

  const runPromise = mods.runCoordinator({ workflowId, home, env: orca.env, checkTimeoutMs: 80 });
  let settled;
  try {
    await waitFor(() => store.readSnapshot(workflowId)?.steps?.s1?.status === 'running', 5000, 's1 running');
    await mods.submitControl({ store, workflowId, action: 'stop', env: orca.env, home });
    settled = await withTimeout(runPromise, 5000, 'v01_4 stop settle');
  } finally {
    if (!settled) {
      try {
        await mods.submitControl({ store, workflowId, action: 'stop', env: orca.env, home });
      } catch {
        // Workflow may already be settled.
      }
      await withTimeout(runPromise, 5000, 'v01_4 cleanup').catch(() => {});
    }
  }

  propAssert(settled.status === 'cancelled', 'V01.4', 'ASSERTION_V01_4', `Expected cancelled workflow, got ${settled.status}.`);
  const snap = store.readSnapshot(workflowId);
  propAssert(snap.steps.s1.status === 'cancelled' && snap.steps.s2.status === 'cancelled', 'V01.4', 'ASSERTION_V01_4', 'Both steps must be cancelled after stop.');

  // Verify resume and retry on cancelled step are rejected
  const resumeActions = mods.availableActions(snap, null);
  propAssert(!resumeActions.includes('resume'), 'V01.4', 'ASSERTION_V01_4', 'Cancelled workflow must not allow resume.');
  const stepActions = mods.availableActions(snap, 's1');
  propAssert(!stepActions.includes('retry'), 'V01.4', 'ASSERTION_V01_4', 'Cancelled step must not allow retry.');

  // Also test coordinator-level retry rejection on a cancelled step (directly catches handleRetry mutations)
  const h2 = path.join(scratch, `v01_4_retry-${crypto.randomBytes(3).toString('hex')}`);
  const ws2 = makeWorkspace(h2);
  const w2 = initWorkflow(mods, h2, ws2, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' }],
  });
  const o2 = createFakeOrcaEnv(h2, { runId: 'run_v014_r', workflowId: w2.workflowId, wfDir: w2.wfDir, workspaceRoot: ws2 });
  w2.store.appendEvent(w2.workflowId, { type: 'run_bound', runId: 'run_v014_r', payload: { runId: 'run_v014_r', coordinatorTerminal: 'term_prev' } });
  w2.store.writeSnapshot(w2.workflowId, {
    status: 'waiting',
    runId: 'run_v014_r',
    coordinatorTerminal: 'term_prev',
    paused: false,
    steps: {
      s1: {
        status: 'cancelled',
        attempt: 1,
        dispatchId: null,
        taskId: null,
        reason: 'Stopped',
        verdict: null,
        summary: null,
        evidence: [],
        checks: [],
        window: 'unknown',
        attempts: [],
        terminal: null,
      },
    },
  });
  w2.store.appendControlRequest(w2.workflowId, {
    requestId: 'req_retry_cancelled',
    action: 'retry',
    stepId: 's1',
    expectedAttempt: 1,
    snapshotSeq: 2,
    params: {},
  });
  const tkPromise = mods.runCoordinator({
    workflowId: w2.workflowId,
    home: h2,
    env: o2.env,
    takeover: true,
    awaitControl: true,
    awaitControlTimeoutMs: 250,
    checkTimeoutMs: 80,
  });
  let tkRes;
  try {
    tkRes = await withTimeout(tkPromise, 5000, 'v01_4 takeover retry-cancelled');
  } finally {
    if (!tkRes) {
      try {
        await mods.submitControl({ store: w2.store, workflowId: w2.workflowId, action: 'stop', env: o2.env, home: h2 });
      } catch {
        // Workflow may already be settled.
      }
      await withTimeout(tkPromise, 3000, 'v01_4 takeover cleanup').catch(() => {});
    }
  }
  const receipts = w2.store.readControlReceipts(w2.workflowId).receipts;
  const retryReceipt = receipts.find((r) => r.requestId === 'req_retry_cancelled');
  propAssert(retryReceipt?.outcome === 'rejected', 'V01.4', 'ASSERTION_V01_4', `Coordinator must reject retry on cancelled step (got ${retryReceipt?.outcome}, status=${tkRes.status}).`);
  propAssert(o2.readStarts().length === 0, 'V01.4', 'ASSERTION_V01_4', 'Cancelled step must never be restarted by worker-start.');

  return { checked: 'stop cancels workflow, resume disallowed, retry on cancelled step rejected' };
}

async function verifyV01_5(mods, scratch) {
  const home = path.join(scratch, `v01_5-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId } = initWorkflow(mods, home, ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' }],
  });

  // 1) Result file immutability per version
  const r1 = store.writeResult(workflowId, {
    status: 'failed',
    steps: { s1: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', verdict: 'failed', reasons: ['err'], summary: null, evidence: [], checks: [], window: 'released', attempts: [] } },
    reasons: ['err'],
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId: 'run_v015', afterSeq: 2, receipts: [] },
  });
  propAssert(r1.version === 1, 'V01.5', 'ASSERTION_V01_5', `First result must be version 1 (got ${r1.version}).`);

  let dupRejected = false;
  try {
    store.writeResult(workflowId, { version: 1, status: 'succeeded', steps: {}, reasons: [] });
  } catch (err) {
    dupRejected = err?.code === 'IMMUTABLE_FILE_EXISTS';
  }
  propAssert(dupRejected, 'V01.5', 'ASSERTION_V01_5', 'Overwriting existing result-1.json must throw IMMUTABLE_FILE_EXISTS.');

  // 2) Crash between settled event and finalized snapshot must NOT emit duplicate settled event for version 1
  const h2 = path.join(scratch, `v01_5_rec-${crypto.randomBytes(3).toString('hex')}`);
  const ws2 = makeWorkspace(h2);
  const w2 = initWorkflow(mods, h2, ws2, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' }],
  });
  const o2 = createFakeOrcaEnv(h2, { runId: 'run_v015_r', workflowId: w2.workflowId, wfDir: w2.wfDir, workspaceRoot: ws2 });
  w2.store.appendEvent(w2.workflowId, { type: 'run_bound', runId: 'run_v015_r', payload: { runId: 'run_v015_r', coordinatorTerminal: 'term_prev' } });
  const preSnap = w2.store.writeSnapshot(w2.workflowId, {
    status: 'running',
    runId: 'run_v015_r',
    coordinatorTerminal: 'term_prev',
    paused: false,
    steps: {
      s1: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', verdict: 'failed', reason: 'err', evidence: [], checks: [], window: 'released', attempts: [], terminal: 'term_w' },
    },
  });
  const res1 = w2.store.writeResult(w2.workflowId, {
    status: 'failed',
    steps: { s1: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', verdict: 'failed', reasons: ['err'], summary: null, evidence: [], checks: [], window: 'released', attempts: [] } },
    reasons: ['err'],
    pendingCleanup: [],
    deliveries: [],
    settlement: { runId: 'run_v015_r', afterSeq: preSnap.lastSeq, receipts: [] },
  });
  w2.store.appendEvent(w2.workflowId, {
    type: 'settled',
    runId: 'run_v015_r',
    stepId: 's1',
    attempt: 1,
    payload: { status: 'failed', version: res1.version, reasons: ['err'], pendingCleanup: [] },
  });
  // Snapshot lastSeq intentionally stays at preSnap.lastSeq (< settled.seq) to simulate crash before finalizing snapshot.
  const rec = await withTimeout(
    mods.runCoordinator({ workflowId: w2.workflowId, home: h2, env: o2.env, takeover: true, checkTimeoutMs: 80 }),
    5000,
    'v01_5 recoverSettlement',
  );
  propAssert(rec.status === 'failed' && rec.result?.version === 1, 'V01.5', 'ASSERTION_V01_5', 'Takeover recovery must recover version 1.');
  const settledV1 = w2.store.readEvents(w2.workflowId).events.filter((e) => e.type === 'settled' && e.payload?.version === 1);
  propAssert(settledV1.length === 1, 'V01.5', 'ASSERTION_V01_5', `Expected exactly 1 settled event for version 1, found ${settledV1.length}.`);
  propAssert(w2.store.readResult(w2.workflowId, 2) === null, 'V01.5', 'ASSERTION_V01_5', 'Takeover recovery must not create result-2.json.');

  return { checked: 'immutable result-v.json + idempotent settled recovery per version' };
}

function generate3StepPlans() {
  return [
    {
      name: 'chain',
      order: ['s1', 's2', 's3'],
      maxParallel: 2,
      steps: [
        { id: 's1', dependsOn: [] },
        { id: 's2', dependsOn: ['s1'] },
        { id: 's3', dependsOn: ['s2'] },
      ],
    },
    {
      name: 'fan',
      order: ['s1', 's2', 's3'],
      maxParallel: 2,
      steps: [
        { id: 's1', dependsOn: [] },
        { id: 's2', dependsOn: ['s1'] },
        { id: 's3', dependsOn: [] },
      ],
    },
    {
      name: 'diamond',
      order: ['s1', 's2', 's3'],
      maxParallel: 3,
      steps: [
        { id: 's1', dependsOn: [] },
        { id: 's2', dependsOn: ['s1'] },
        { id: 's3', dependsOn: ['s1', 's2'] },
      ],
    },
  ];
}

const SAMPLE_STATUSES = ['pending', 'dispatching', 'running', 'waiting_human', 'awaiting_acceptance', 'accepted', 'failed', 'skipped', 'cancelled'];
const TERMINAL_BLOCKING = new Set(['failed', 'skipped', 'cancelled']);

async function verifyV02_1(mods) {
  let cases = 0;
  for (const plan of generate3StepPlans()) {
    const stepById = new Map(plan.steps.map((s) => [s.id, s]));
    for (const a of SAMPLE_STATUSES) {
      for (const b of SAMPLE_STATUSES) {
        for (const c of SAMPLE_STATUSES) {
          const state = { steps: { s1: { status: a }, s2: { status: b }, s3: { status: c } } };
          const { ready } = mods.nextDispatchable(plan, state, 3);
          cases += 1;
          for (const id of ready) {
            for (const dep of stepById.get(id).dependsOn) {
              propAssert(
                state.steps[dep].status === 'accepted',
                'V02.1',
                'ASSERTION_V02_1',
                `Plan ${plan.name}: step ${id} ready while dependency ${dep} is ${state.steps[dep].status}.`,
              );
            }
          }
        }
      }
    }
  }
  return { checked: `${cases} exhaustive 3-step DAG status combinations` };
}

async function verifyV02_2(mods) {
  let cases = 0;
  const plan = {
    order: ['s1', 's2', 's3'],
    maxParallel: 2,
    steps: [
      { id: 's1', dependsOn: [] },
      { id: 's2', dependsOn: [] },
      { id: 's3', dependsOn: [] },
    ],
  };
  for (const maxParallel of [1, 2, 3]) {
    const p = { ...plan, maxParallel };
    for (const capacity of [0, 1, 2, 3]) {
      const limit = Math.min(capacity, maxParallel);
      for (const a of SAMPLE_STATUSES) {
        for (const b of SAMPLE_STATUSES) {
          for (const c of SAMPLE_STATUSES) {
            const state = { steps: { s1: { status: a }, s2: { status: b }, s3: { status: c } } };
            const used = [a, b, c].filter((s) => s === 'dispatching' || s === 'running' || s === 'waiting_human').length;
            const { ready } = mods.nextDispatchable(p, state, capacity);
            cases += 1;
            const expectedMaxReady = Math.max(0, limit - used);
            propAssert(
              ready.length <= expectedMaxReady,
              'V02.2',
              'ASSERTION_V02_2',
              `Capacity exceeded: maxParallel=${maxParallel} cap=${capacity} used=${used} ready=${JSON.stringify(ready)} states=[${a},${b},${c}].`,
            );
          }
        }
      }
    }
  }
  return { checked: `${cases} capacity/maxParallel combinations` };
}

async function verifyV02_3(mods, scratch) {
  const home = path.join(scratch, `v02_3-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const { store, workflowId, wfDir } = initWorkflow(mods, home, ws, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'step 2', access: 'read', accept: 'report', dependsOn: ['s1'] },
    ],
  });
  const orca = createFakeOrcaEnv(home, {
    runId: 'run_v023',
    workflowId,
    wfDir,
    workspaceRoot: ws,
    onCheckHooks: [
      { stepId: 's1', attempt: 1, outcome: 'failed' },
      { stepId: 's1', attempt: 2, outcome: 'succeeded' },
    ],
  });
  const r1 = await withTimeout(mods.runCoordinator({ workflowId, home, env: orca.env, checkTimeoutMs: 80 }), 5000, 'v02_3 first run');
  propAssert(r1.status === 'failed', 'V02.3', 'ASSERTION_V02_3', `Expected initial failure, got ${r1.status}.`);

  const s1Snap = store.readSnapshot(workflowId).steps.s1;
  const orcaState = JSON.parse(fs.readFileSync(orca.stateFile, 'utf8'));
  orcaState.endedDispatches = [s1Snap.dispatchId];
  orcaState.taskToStep = { [s1Snap.taskId]: 's1' };
  fs.writeFileSync(orca.stateFile, JSON.stringify(orcaState, null, 2), 'utf8');

  store.appendControlRequest(workflowId, {
    requestId: 'req_retry_s1',
    action: 'retry',
    stepId: 's1',
    expectedAttempt: s1Snap.attempt,
    snapshotSeq: store.readSnapshot(workflowId).lastSeq,
    params: {},
  });
  // Retry also keeps attempt 1 on MUT V02.3; fake-orca must match the spec/retry attempt.
  const r2Promise = mods.runCoordinator({
    workflowId,
    home,
    env: orca.env,
    takeover: true,
    awaitControl: true,
    awaitControlTimeoutMs: 500,
    checkTimeoutMs: 80,
  });
  let r2;
  try {
    r2 = await withTimeout(r2Promise, 6000, 'v02_3 retry run');
  } finally {
    if (!r2) {
      try {
        await mods.submitControl({ store, workflowId, action: 'stop', env: orca.env, home });
      } catch {
        // Workflow may already be settled.
      }
      await withTimeout(r2Promise, 3000, 'v02_3 retry cleanup').catch(() => {});
    }
  }
  const intents = store.readEvents(workflowId).events.filter((e) => e.type === 'dispatch_intent');
  const seen = new Set();
  for (const ev of intents) {
    const key = `${ev.stepId}:${ev.attempt}`;
    propAssert(!seen.has(key), 'V02.3', 'ASSERTION_V02_3', `Duplicate dispatch_intent for (${key}).`);
    seen.add(key);
  }
  propAssert(r2.status === 'succeeded', 'V02.3', 'ASSERTION_V02_3', `Expected succeeded after retry, got ${r2.status}.`);
  propAssert(seen.has('s1:1') && seen.has('s1:2') && seen.has('s2:1'), 'V02.3', 'ASSERTION_V02_3', `Expected s1:1, s1:2, s2:1 intents; got ${JSON.stringify([...seen])}.`);
  return { checked: 'unique (stepId, attempt) dispatch_intent across failure + takeover retry' };
}

function transitiveBlocked(plan, steps) {
  const blocked = new Set();
  for (const stepId of plan.order) {
    const def = plan.steps.find((s) => s.id === stepId);
    if (steps[stepId].status !== 'pending') continue;
    if (def.dependsOn.some((d) => TERMINAL_BLOCKING.has(steps[d].status) || blocked.has(d))) {
      blocked.add(stepId);
    }
  }
  return blocked;
}

async function verifyV02_4(mods) {
  let cases = 0;
  for (const plan of generate3StepPlans()) {
    for (const a of SAMPLE_STATUSES) {
      for (const b of SAMPLE_STATUSES) {
        for (const c of SAMPLE_STATUSES) {
          const state = { steps: { s1: { status: a }, s2: { status: b }, s3: { status: c } } };
          const expectedBlocked = transitiveBlocked(plan, state.steps);
          const { ready, blocked } = mods.nextDispatchable(plan, state, 3);
          const actualBlocked = new Set(blocked.map((x) => x.stepId));
          cases += 1;
          for (const id of expectedBlocked) {
            propAssert(actualBlocked.has(id), 'V02.4', 'ASSERTION_V02_4', `Plan ${plan.name}: step ${id} should be blocked for states [${a},${b},${c}].`);
            propAssert(!ready.includes(id), 'V02.4', 'ASSERTION_V02_4', `Plan ${plan.name}: blocked step ${id} must not be ready.`);
          }
          for (const id of actualBlocked) {
            propAssert(expectedBlocked.has(id), 'V02.4', 'ASSERTION_V02_4', `Plan ${plan.name}: unrelated step ${id} wrongly blocked for states [${a},${b},${c}].`);
          }
        }
      }
    }
  }
  return { checked: `${cases} direct/transitive failure propagation combinations` };
}

async function verifyV02_5(mods, scratch) {
  const chainPlan = {
    version: 1,
    order: ['s1', 's2', 's3'],
    maxParallel: 2,
    steps: [
      { id: 's1', agent: 'antigravity', task: 't1', access: 'read', accept: 'report', dependsOn: [] },
      { id: 's2', agent: 'antigravity', task: 't2', access: 'read', accept: 'report', dependsOn: ['s1'] },
      { id: 's3', agent: 'antigravity', task: 't3', access: 'read', accept: 'report', dependsOn: ['s2'] },
    ],
  };

  // 1) affectedDownstream must return full transitive downstream closure
  const affectedS1 = mods.affectedDownstream(chainPlan, 's1');
  propAssert(
    affectedS1.length === 2 && affectedS1.includes('s2') && affectedS1.includes('s3'),
    'V02.5',
    'ASSERTION_V02_5',
    `affectedDownstream(s1) expected [s2,s3], got ${JSON.stringify(affectedS1)}.`,
  );
  const affectedS2 = mods.affectedDownstream(chainPlan, 's2');
  propAssert(
    affectedS2.length === 1 && affectedS2[0] === 's3',
    'V02.5',
    'ASSERTION_V02_5',
    `affectedDownstream(s2) expected [s3], got ${JSON.stringify(affectedS2)}.`,
  );

  // 2) Skip blocks downstream in real runCoordinator
  const home = path.join(scratch, `v02_5-${crypto.randomBytes(3).toString('hex')}`);
  const ws = makeWorkspace(home);
  const wf = initWorkflow(mods, home, ws, {
    version: 1,
    maxParallel: 2,
    steps: chainPlan.steps,
  });
  const orca = createFakeOrcaEnv(home, { runId: 'run_v025', workflowId: wf.workflowId, wfDir: wf.wfDir, workspaceRoot: ws });
  wf.store.appendControlRequest(wf.workflowId, {
    requestId: 'req_skip_s1',
    action: 'skip',
    stepId: 's1',
    expectedAttempt: 0,
    snapshotSeq: 0,
    params: {},
  });
  const res = await withTimeout(mods.runCoordinator({ workflowId: wf.workflowId, home, env: orca.env, checkTimeoutMs: 80 }), 5000, 'v02_5 skip');
  propAssert(res.status === 'failed', 'V02.5', 'ASSERTION_V02_5', `Expected failed after skipping root step, got ${res.status}.`);
  propAssert(orca.readStarts().length === 0, 'V02.5', 'ASSERTION_V02_5', 'Downstream s2/s3 must not dispatch after s1 skipped.');
  const blockedIds = mods.nextDispatchable(chainPlan, { steps: { s1: { status: 'skipped' }, s2: { status: 'pending' }, s3: { status: 'pending' } } }, 2).blocked.map((b) => b.stepId);
  propAssert(blockedIds.includes('s2') && blockedIds.includes('s3'), 'V02.5', 'ASSERTION_V02_5', `s2/s3 must be blocked after s1 skipped (got ${JSON.stringify(blockedIds)}).`);

  // 3) Retry state keeps downstream unready until root re-accepted
  const retrySched = mods.nextDispatchable(chainPlan, { steps: { s1: { status: 'pending' }, s2: { status: 'pending' }, s3: { status: 'pending' } } }, 2);
  propAssert(retrySched.ready.length === 1 && retrySched.ready[0] === 's1' && retrySched.blocked.length === 0, 'V02.5', 'ASSERTION_V02_5', `After retry reset, only s1 should be ready (got ${JSON.stringify(retrySched)}).`);

  return { checked: 'affectedDownstream closure + real skip blocking + retry unblocking consistency' };
}

const PROPERTY_SPECS = [
  { id: 'V01.1', name: 'one-effective-coordinator', fn: verifyV01_1 },
  { id: 'V01.2', name: 'no-dispatch-after-pause', fn: verifyV01_2 },
  { id: 'V01.3', name: 'resume-no-duplicate-active', fn: verifyV01_3 },
  { id: 'V01.4', name: 'stop-never-restarts-cancelled', fn: verifyV01_4 },
  { id: 'V01.5', name: 'unique-settlement-per-version', fn: verifyV01_5 },
  { id: 'V02.1', name: 'dependencies-satisfied-before-dispatch', fn: verifyV02_1 },
  { id: 'V02.2', name: 'capacity-respected', fn: verifyV02_2 },
  { id: 'V02.3', name: 'no-duplicate-dispatch-per-attempt', fn: verifyV02_3 },
  { id: 'V02.4', name: 'failure-propagation-respects-dependencies', fn: verifyV02_4 },
  { id: 'V02.5', name: 'skip-retry-downstream-consistency', fn: verifyV02_5 },
];

const MUTATIONS = [
  {
    propertyId: 'V01.1',
    file: 'store/store.js',
    expectedCode: 'ASSERTION_V01_1',
    description: 'Disable expectedGeneration check in takeoverOwnership',
    target: "if (expected === undefined || expected === null || current.generation !== expected) {",
    replacement: "if (false) {",
  },
  {
    propertyId: 'V01.2',
    file: 'coordinator/run.js',
    expectedCode: 'ASSERTION_V01_2',
    description: 'Dispatch as unpaused despite a persisted pause, bypassing both loop and batch guards',
    target: "      if (!paused && !orcaOutage && unconfirmed === null && evaluation.settleStatus !== 'unknown') {\n        const dispatchResult = await dispatchReadySteps();",
    replacement: "      if (!orcaOutage && unconfirmed === null && evaluation.settleStatus !== 'unknown') {\n        const savedPause = paused;\n        paused = false;\n        const dispatchResult = await dispatchReadySteps();\n        paused = savedPause;",
  },
  {
    propertyId: 'V01.3',
    file: 'scheduler/schedule.js',
    expectedCode: 'ASSERTION_V01_3',
    description: 'Allow already-running steps to be selected again as ready',
    target: "    if (stepState.status !== 'pending') {\n      continue;\n    }",
    replacement: "    if (stepState.status !== 'pending' && stepState.status !== 'running') {\n      continue;\n    }",
  },
  {
    propertyId: 'V01.4',
    file: 'coordinator/run.js',
    expectedCode: 'ASSERTION_V01_4',
    description: 'Allow handleRetry on cancelled steps',
    target: "      if (st.status !== 'failed') {",
    replacement: "      if (st.status !== 'failed' && st.status !== 'cancelled') {",
  },
  {
    propertyId: 'V01.5',
    file: 'coordinator/run.js',
    expectedCode: 'ASSERTION_V01_5',
    description: 'Ignore existing settled event during recoverSettlement',
    target: "      let settled = events.findLast((ev) => ev.type === 'settled' && ev.seq > afterSeq);",
    replacement: "      let settled = null;",
  },
  {
    propertyId: 'V02.1',
    file: 'scheduler/schedule.js',
    expectedCode: 'ASSERTION_V02_1',
    description: 'Treat running dependency as satisfied in nextDispatchable',
    target: "      if (depState.status === 'accepted') {",
    replacement: "      if (depState.status === 'accepted' || depState.status === 'running') {",
  },
  {
    propertyId: 'V02.2',
    file: 'scheduler/schedule.js',
    expectedCode: 'ASSERTION_V02_2',
    description: 'Ignore currently used capacity when computing free slots',
    target: "  let free = Math.max(0, limit - used);",
    replacement: "  let free = limit;",
  },
  {
    propertyId: 'V02.3',
    file: 'coordinator/run.js',
    expectedCode: 'ASSERTION_V02_3',
    description: 'Reuse prior attempt number on retry dispatch instead of incrementing',
    target: "        const nextAttempt = st.attempt + 1;",
    replacement: "        const nextAttempt = Math.max(1, st.attempt);",
  },
  {
    propertyId: 'V02.4',
    file: 'scheduler/schedule.js',
    expectedCode: 'ASSERTION_V02_4',
    description: 'Disable terminal dependency blocking propagation',
    target: "      if (TERMINAL_BLOCKING_STATUSES.has(depState.status)) {",
    replacement: "      if (false) {",
  },
  {
    propertyId: 'V02.5',
    file: 'control/index.js',
    expectedCode: 'ASSERTION_V02_5',
    description: 'Stop transitive traversal in affectedDownstream',
    target: "    for (const nextId of dependents.get(current) ?? []) {",
    replacement: "    for (const nextId of []) {",
  },
];

function copySrcTo(destSrc) {
  fs.cpSync(DEFAULT_SRC_ROOT, destSrc, { recursive: true });
}

async function runBaseline(srcRoot, scratch, collectFindings) {
  const mods = await loadModules(srcRoot);
  const findings = collectFindings ? [] : null;
  const results = [];
  for (const spec of PROPERTY_SPECS) {
    try {
      const detail = await spec.fn(mods, scratch, findings);
      results.push({ id: spec.id, name: spec.name, status: 'passed', detail });
    } catch (err) {
      results.push({
        id: spec.id,
        name: spec.name,
        status: 'failed',
        errorCode: err instanceof PropertyError ? err.code : 'VERIFIER_ERROR',
        error: err.message,
      });
    }
  }
  return { results, findings: findings ?? [] };
}

function removeDirSafe(dir) {
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function runMutationProof(scratch) {
  const mutationResults = [];
  for (const mut of MUTATIONS) {
    const mutRoot = path.join(scratch, `mut-${mut.propertyId.replace('.', '_')}-${crypto.randomBytes(2).toString('hex')}`);
    const mutSrc = path.join(mutRoot, 'src');
    copySrcTo(mutSrc);
    try {
      const targetPath = path.join(mutSrc, mut.file);
      const original = fs.readFileSync(targetPath, 'utf8');
      const count = original.split(mut.target).length - 1;
      if (count !== 1) {
        mutationResults.push({
          propertyId: mut.propertyId,
          file: `src/${mut.file}`,
          status: 'broken',
          reason: `Expected target to match exactly once, matched ${count}.`,
        });
        continue;
      }
      const mutated = original.replace(mut.target, mut.replacement);
      fs.writeFileSync(targetPath, mutated, 'utf8');

      // Syntax check ensures we never pass mutation proof via a syntax error.
      const syntaxCheck = spawnSync(process.execPath, ['--check', targetPath], { encoding: 'utf8' });
      if (syntaxCheck.status !== 0) {
        mutationResults.push({
          propertyId: mut.propertyId,
          file: `src/${mut.file}`,
          status: 'broken',
          reason: `Mutated file failed syntax check: ${syntaxCheck.stderr}`,
        });
        continue;
      }

      const spec = PROPERTY_SPECS.find((s) => s.id === mut.propertyId);
      const mods = await loadModules(mutSrc);
      let caught = false;
      let actualCode = null;
      let actualMessage = null;
      try {
        await spec.fn(mods, mutRoot, null);
      } catch (err) {
        actualCode = err instanceof PropertyError ? err.code : 'UNEXPECTED_ERROR';
        actualMessage = err.message;
        caught = err instanceof PropertyError && err.propertyId === mut.propertyId && err.code === mut.expectedCode;
      }
      mutationResults.push({
        propertyId: mut.propertyId,
        file: `src/${mut.file}`,
        description: mut.description,
        status: caught ? 'caught' : 'missed',
        expectedCode: mut.expectedCode,
        actualCode,
        detail: actualMessage,
      });
    } finally {
      removeDirSafe(mutRoot);
    }
  }
  return mutationResults;
}

async function main() {
  const scratchBase = path.join(os.homedir(), '.pi', 'tmp');
  fs.mkdirSync(scratchBase, { recursive: true });
  const scratch = path.join(scratchBase, `verify-lifecycle-scheduler-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(scratch, { recursive: true });

  let exitCode = 1;
  try {
    const jarPath = resolveTlaJar();
    const versions = getToolVersions(jarPath);
    const tlcResults = [
      runTlcModel({
        jarPath,
        tlaFile: 'LifecycleControl.tla',
        cfgFile: 'LifecycleControl.cfg',
        metadir: path.join(scratch, 'tlc-meta-lc'),
      }),
      runTlcModel({
        jarPath,
        tlaFile: 'SchedulerDag.tla',
        cfgFile: 'SchedulerDag.cfg',
        metadir: path.join(scratch, 'tlc-meta-sd'),
      }),
    ];

    const baseline = await runBaseline(DEFAULT_SRC_ROOT, scratch, true);
    let mutations = [];
    let recheck = null;
    if (PROOF_MODE) {
      mutations = await runMutationProof(scratch);
      recheck = await runBaseline(DEFAULT_SRC_ROOT, scratch, false);
    }

    const tlcOk = tlcResults.every((r) => r.ok);
    const baselineOk = baseline.results.every((r) => r.status === 'passed');
    const mutationsOk = !PROOF_MODE || (mutations.length === 10 && mutations.every((m) => m.status === 'caught'));
    const recheckOk = !PROOF_MODE || recheck.results.every((r) => r.status === 'passed');
    const overallOk = tlcOk && baselineOk && mutationsOk && recheckOk;

    process.stdout.write(`=== lifecycle-scheduler verification (${PROOF_MODE ? '--proof' : 'baseline'}) ===\n`);
    process.stdout.write(`Sync commit: ${SYNC_COMMIT}\n`);
    process.stdout.write(`Versions: node=${versions.node} | java=${versions.java} | tlc=${versions.tlc}\n`);
    for (const r of tlcResults) {
      process.stdout.write(`TLC ${r.model}: ok=${r.ok} generated=${r.statesGenerated} distinct=${r.distinctStates} depth=${r.depth} deadlock=${r.deadlock}\n`);
    }
    for (const p of baseline.results) {
      process.stdout.write(`PROP ${p.id} (${p.name}): ${p.status}${p.error ? ` — ${p.error}` : ''}\n`);
    }
    if (PROOF_MODE) {
      for (const m of mutations) {
        process.stdout.write(`MUT ${m.propertyId} (${m.file}): ${m.status} [${m.actualCode ?? 'none'}]\n`);
      }
      process.stdout.write(`RECHECK baseline: ${recheckOk ? 'passed' : 'failed'}\n`);
    }
    for (const f of baseline.findings) {
      process.stdout.write(`FINDING ${f.id} (${f.property}, ${f.severity}): ${f.summary}\n`);
    }

    const summaryJson = {
      group: GROUP,
      syncCommit: SYNC_COMMIT,
      mode: PROOF_MODE ? 'proof' : 'baseline',
      versions,
      tlc: tlcResults,
      properties: baseline.results,
      mutations: PROOF_MODE ? mutations : [],
      recheck: PROOF_MODE ? recheck.results : null,
      findings: baseline.findings,
      status: overallOk ? 'passed' : 'failed',
    };
    process.stdout.write(`${JSON.stringify(summaryJson)}\n`);
    exitCode = overallOk ? 0 : 1;
  } catch (error) {
    process.stderr.write(`Verifier fatal error: ${error?.stack ?? error}\n`);
    const summaryJson = {
      group: GROUP,
      syncCommit: SYNC_COMMIT,
      mode: PROOF_MODE ? 'proof' : 'baseline',
      properties: [],
      mutations: [],
      findings: [],
      status: 'error',
      error: String(error?.message ?? error),
    };
    process.stdout.write(`${JSON.stringify(summaryJson)}\n`);
    exitCode = 1;
  } finally {
    removeDirSafe(scratch);
  }
  process.exitCode = exitCode;
}

main();
