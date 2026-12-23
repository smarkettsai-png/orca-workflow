import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

const FAKE_ORCA_SOURCE = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const statePath = process.env.XG_ORCA_STATE;
const logPath = process.env.XG_ORCA_LOG;

function readState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; }
}
function writeState(next) {
  fs.writeFileSync(statePath, JSON.stringify(next, null, 2), 'utf8');
}
function log(entry) {
  if (!logPath) return;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\\n', 'utf8');
}
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}
function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(code);
}

const [ns, cmd] = argv;
const st = readState();
log({ argv });

if (ns === 'orchestration' && cmd === 'run-create') {
  const runId = st.runId || 'run_xg_1';
  st.runId = runId;
  writeState(st);
  out({ ok: true, result: { runId } });
}

if (ns === 'orchestration' && cmd === 'run-current') {
  out({ ok: true, result: { runId: st.runId || 'run_xg_1' } });
}

if (ns === 'orchestration' && cmd === 'run-use') {
  const runId = flag('--id') || st.runId || 'run_xg_1';
  st.runId = runId;
  writeState(st);
  out({ ok: true, result: { runId } });
}

if (ns === 'orchestration' && cmd === 'worker-start') {
  st.workerStarts = (st.workerStarts || 0) + 1;
  const idx = st.workerStarts;
  const specFile = flag('--spec-file') || flag('--spec') || '';
  const agent = flag('--agent') || 'antigravity';
  const dispatchId = (st.dispatchIds && st.dispatchIds[idx - 1]) || ('ctx_xg_' + idx);
  const taskId = flag('--task') || (st.taskIds && st.taskIds[idx - 1]) || ('task_xg_' + idx);
  const terminal = (st.terminals && st.terminals[idx - 1]) || ('term_xg_' + idx);
  const keepOpen = argv.includes('--keep-open') || Boolean(st.defaultKeepOpen);
  st.dispatches = st.dispatches || [];
  st.dispatches.push({ idx, dispatchId, taskId, terminal, specFile, keepOpen });
  if (st.injectOnWorkerStart && st.injectOnWorkerStart[String(idx)]) {
    const inj = st.injectOnWorkerStart[String(idx)];
    if (inj.appendJsonl) {
      fs.mkdirSync(path.dirname(inj.appendJsonl.file), { recursive: true });
      fs.appendFileSync(inj.appendJsonl.file, JSON.stringify(inj.appendJsonl.record) + '\\n', 'utf8');
    }
    if (inj.messages) {
      st.inbox = st.inbox || [];
      for (const m of inj.messages) {
        st.inbox.push(typeof m === 'string' ? JSON.parse(m.replaceAll('__DISPATCH__', dispatchId).replaceAll('__TASK__', taskId)) : m);
      }
    }
    if (inj.crashExit) {
      writeState(st);
      process.exit(inj.crashExit);
    }
  }
  if (st.autoMessages && st.autoMessages[String(idx)]) {
    st.inbox = st.inbox || [];
    for (const raw of st.autoMessages[String(idx)]) {
      const m = structuredClone(raw);
      if (m.payload && m.payload.dispatchId === '__DISPATCH__') m.payload.dispatchId = dispatchId;
      if (m.payload && m.payload.taskId === '__TASK__') m.payload.taskId = taskId;
      st.inbox.push(m);
    }
  }
  writeState(st);
  if (st.delayMs && st.delayMs[String(idx)]) {
    await new Promise((r) => setTimeout(r, st.delayMs[String(idx)]));
  }
  out({
    ok: true,
    result: {
      runId: st.runId || 'run_xg_1',
      dispatchId,
      taskId,
      terminal,
      agent,
      mode: 'terminal',
      workspace: 'current',
      keptOpen: keepOpen,
      state: 'running',
    },
  });
}

if (ns === 'orchestration' && cmd === 'send') {
  st.sends = (st.sends || 0) + 1;
  if (st.sendFail) {
    writeState(st);
    out({ ok: false, error: { code: 'send_failed', message: 'simulated send failure' } }, 1);
  }
  const toVal = flag('--to') || '';
  const prevDispatchId = toVal.startsWith('dispatch:') ? toVal.slice('dispatch:'.length) : (flag('--dispatch') || st.lastDispatchId || 'ctx_xg_1');
  const prev = (st.dispatches || []).find((d) => d.dispatchId === prevDispatchId);
  const newDispatchId = (st.sendDispatchIds && st.sendDispatchIds[st.sends - 1]) || ('ctx_fix_' + st.sends);
  const newTaskId = (st.sendTaskIds && st.sendTaskIds[st.sends - 1]) || ('task_fix_' + st.sends);
  st.dispatches = st.dispatches || [];
  st.dispatches.push({ idx: 's' + st.sends, dispatchId: newDispatchId, taskId: newTaskId, terminal: prev?.terminal || 'term_xg_1', keepOpen: Boolean(prev?.keepOpen) });
  if (st.autoMessagesOnSend && st.autoMessagesOnSend[String(st.sends)]) {
    st.inbox = st.inbox || [];
    for (const raw of st.autoMessagesOnSend[String(st.sends)]) {
      const m = structuredClone(raw);
      if (m.payload && m.payload.dispatchId === '__DISPATCH__') m.payload.dispatchId = newDispatchId;
      if (m.payload && m.payload.taskId === '__TASK__') m.payload.taskId = newTaskId;
      st.inbox.push(m);
    }
  }
  writeState(st);
  out({
    ok: true,
    result: {
      delivery: 'follow_up',
      followUpOf: prevDispatchId,
      runId: st.runId || 'run_xg_1',
      dispatchId: newDispatchId,
      taskId: newTaskId,
      terminal: prev?.terminal || 'term_xg_1',
      keptOpen: Boolean(prev?.keepOpen),
    },
  });
}

if (ns === 'orchestration' && cmd === 'inbox') {
  out({ ok: true, result: { messages: st.inbox || [] } });
}

if (ns === 'orchestration' && cmd === 'check') {
  const drained = st.inbox || [];
  if (st.keepInbox !== true) {
    st.inbox = [];
  }
  if (st.checkErrorsLeft > 0) {
    st.checkErrorsLeft -= 1;
    writeState(st);
    out({ ok: false, error: { code: 'check_error', message: 'simulated check failure' } }, 1);
  }
  writeState(st);
  out({ ok: true, result: { messages: drained } });
}

if (ns === 'orchestration' && cmd === 'worker-show') {
  const dispatchId = flag('--dispatch');
  const map = st.workerShow || {};
  const override = map[dispatchId] || st.defaultWorkerShow;
  if (override && override.error) {
    out({ ok: false, error: override.error }, 1);
  }
  const disp = (st.dispatches || []).find((d) => d.dispatchId === dispatchId);
  const runId = override?.runId ?? st.runId ?? 'run_xg_1';
  const taskId = override?.taskId ?? disp?.taskId ?? 'task_xg_1';
  const terminal = override?.terminal ?? disp?.terminal ?? 'term_xg_1';
  const ended = override?.ended ?? true;
  const workerState = override?.workerState ?? (ended ? 'completed' : 'running');
  const keptOpen = override?.keptOpen ?? false;
  const owned = override?.owned ?? true;
  const borrowed = override?.borrowed ?? false;
  const liveness = override?.liveness ?? (ended ? 'exited' : 'running');
  const terminalState = override?.terminalState ?? (ended ? 'released' : (keptOpen ? 'retained' : 'open'));
  out({
    ok: true,
    result: {
      runId,
      dispatchId,
      taskId,
      terminal,
      workspace: 'current',
      state: workerState,
      liveness,
      terminalState,
      owned,
      borrowed,
      retained: keptOpen,
      keptOpen,
      observation: { exactWorker: true },
      worker: { dispatchId, agentTerminalHandle: terminal, worktreeId: 'current', state: workerState },
      dispatch: { id: dispatchId, assigneeHandle: terminal, taskId, runId },
      projection: { liveness: { verdict: liveness } },
      terminalResource: {
        handle: terminal,
        ownerDispatchId: dispatchId,
        releaseState: terminalState,
        ownershipState: owned ? (borrowed ? 'borrowed' : 'owned') : 'unowned',
      },
    },
  });
}

if (ns === 'orchestration' && cmd === 'worker-stop') {
  const dispatchId = flag('--dispatch');
  st.workerStops = st.workerStops || [];
  st.workerStops.push(dispatchId);
  writeState(st);
  const spec = (st.workerStop && st.workerStop[dispatchId]) || st.defaultWorkerStop || { ok: true, state: 'stopped' };
  if (spec.ok === false) {
    out({ ok: false, error: { code: spec.code || 'stop_failed', message: spec.message || 'stop refused' } }, 1);
  }
  out({ ok: true, result: { dispatchId, state: spec.state || 'stopped', processAction: 'terminated' } });
}

if (ns === 'orchestration' && cmd === 'worker-release') {
  const dispatchId = flag('--dispatch');
  st.workerReleases = st.workerReleases || [];
  st.workerReleases.push(dispatchId);
  writeState(st);
  const spec = (st.workerRelease && st.workerRelease[dispatchId]) || st.defaultWorkerRelease || { state: 'released' };
  if (spec.ok === false) {
    out({ ok: false, error: { code: spec.code || 'release_failed', message: spec.message || 'release refused' } }, 1);
  }
  const relState = spec.state || 'released';
  out({
    ok: true,
    result: {
      dispatchId,
      state: relState,
      processAction: relState === 'released' ? 'terminated' : 'none',
      archive: relState === 'released' ? 'archived' : 'none',
      ...(relState === 'retained' ? { reason: 'operator_kept_open' } : {}),
    },
  });
}

if (ns === 'orchestration' && cmd === 'worker-list') {
  const list = st.workerList || (st.dispatches || []).map((d) => ({
    runId: st.runId || 'run_xg_1',
    dispatchId: d.dispatchId,
    taskId: d.taskId,
    terminal: d.terminal,
    specFile: d.specFile,
  }));
  out({ ok: true, result: { workers: list } });
}

if (ns === 'terminal' && cmd === 'show') {
  const terminal = flag('--terminal');
  const spec = (st.terminalShow && st.terminalShow[terminal]) || { handle: terminal, alive: false, state: 'closed' };
  if (spec.ok === false) {
    out({ ok: false, error: spec.error }, 1);
  }
  out({ ok: true, result: { terminal: spec } });
}

if (ns === 'terminal' && cmd === 'send') {
  out({ ok: true, result: { sent: true } });
}

if (ns === 'orchestration' && cmd === 'reply') {
  out({ ok: true, result: { replied: true } });
}

out({ ok: false, error: { code: 'unhandled', message: argv.join(' ') } }, 1);
`;

async function loadModules() {
  const importSrc = (rel) => import(pathToFileURL(path.join(SRC_ROOT, rel)).href);
  const [coordinator, storeMod, writeLockMod, planMod, controlMod, extensionMod, deliveryMod] = await Promise.all([
    importSrc('coordinator/run.js'),
    importSrc('store/store.js'),
    importSrc('store/write-lock.js'),
    importSrc('plan/validate.js'),
    importSrc('control/index.js'),
    importSrc('pi/extension.js'),
    importSrc('pi/delivery.js'),
  ]);
  return {
    runCoordinator: coordinator.runCoordinator,
    createStore: storeMod.createStore,
    createWriteLockManager: writeLockMod.createWriteLockManager,
    validatePlan: planMod.validatePlan,
    submitControl: controlMod.submitControl,
    createOrcaWorkflowExtension: extensionMod.createOrcaWorkflowExtension,
    deliverResult: deliveryMod.deliverResult,
    getDeliveryState: deliveryMod.getDeliveryState,
  };
}

function makeWfId(tag) {
  const ts = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const rnd = crypto.randomBytes(4).toString('hex');
  return `${ts}-${tag}-${rnd}`;
}

function nodeGateCommand(script) {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function reportJson(summary, checks = []) {
  return JSON.stringify({
    summary,
    evidence: ['cross-group-probe'],
    checks,
    blockers: [],
  });
}

function doneMsg(id, dispatchId, taskId, summary = 'ok', checks = [], extraPayload = {}) {
  return {
    id,
    type: 'worker_done',
    subject: 'Done',
    body: reportJson(summary, checks),
    payload: {
      dispatchId,
      taskId,
      outcome: 'succeeded',
      filesModified: [],
      ...extraPayload,
    },
  };
}

function createSandbox(scratchRoot, name) {
  const dir = path.join(scratchRoot, name);
  const home = path.join(dir, 'home');
  const ws = path.join(dir, 'ws');
  const fakeOrca = path.join(dir, 'fake-orca.mjs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'shared.txt'), 'base\n', 'utf8');
  fs.writeFileSync(fakeOrca, FAKE_ORCA_SOURCE, 'utf8');
  return {
    dir,
    home,
    ws,
    makeOrcaEnv(label, initialState, terminal = 'term_coord_xg') {
      const statePath = path.join(dir, `orca-${label}.state.json`);
      const logPath = path.join(dir, `orca-${label}.log.jsonl`);
      fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2), 'utf8');
      fs.writeFileSync(logPath, '', 'utf8');
      return {
        env: {
          ...process.env,
          ORCA_TERMINAL_HANDLE: terminal,
          ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, fakeOrca]),
          XG_ORCA_STATE: statePath,
          XG_ORCA_LOG: logPath,
        },
        readState: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
        writeState: (next) => fs.writeFileSync(statePath, JSON.stringify(next, null, 2), 'utf8'),
        readLog: () => {
          const raw = fs.readFileSync(logPath, 'utf8').trim();
          return raw ? raw.split(/\r?\n/).map((line) => JSON.parse(line)) : [];
        },
      };
    },
  };
}

function initWorkflow(mods, home, ws, planInput, tag, origin = { host: 'cli' }) {
  const withTitles = {
    title: `Interaction ${tag}`,
    ...planInput,
    steps: planInput.steps.map((step) => ({ title: step.task, ...step })),
  };
  const validated = mods.validatePlan(withTitles);
  assert.equal(validated.ok, true, `Invalid plan for ${tag}: ${JSON.stringify(validated.diagnostics)}`);
  const store = mods.createStore(home);
  const workflowId = makeWfId(tag);
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: ws,
      submitterTerminal: 'term_sub_xg',
      ...origin,
    },
  });
  return { store, workflowId, plan: validated.plan };
}

function makeFakePiHarness(extensionFn, sessionId = 'sess_xg_1') {
  const handlers = new Map();
  const sent = [];
  const notifications = [];
  const statuses = new Map();
  const pi = {
    registerTool() {},
    registerCommand() {},
    on(event, fn) { handlers.set(event, fn); },
    sendMessage(msg, opts) {
      sent.push({ msg, opts });
      handlers.get('message_end')?.({ message: { role: 'custom', ...msg } });
    },
  };
  extensionFn(pi);
  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => null,
    },
    ui: {
      setStatus(key, val) { statuses.set(key, val); },
      notify(msg, level) { notifications.push({ msg, level }); },
    },
  };
  return { handlers, sent, notifications, statuses, ctx };
}

export const CROSS_GROUP_IDS = [
  'pause-dispatch',
  'stop-done',
  'ready-lock-loss',
  'retained-next-writer',
  'takeover-reclaim',
  'release-repair',
  'stale-message-retry',
  'gate-failure-manual-retry',
  'gate-pass-crash-before-accepted',
  'control-effect-crash-before-receipt',
  'settlement-recovery-delivery',
  'stop-delivery',
];

async function checkPauseDispatch(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'pause-dispatch');
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    maxParallel: 2,
    steps: [
      { id: 'p1', agent: 'antigravity', task: 'step p1', access: 'read', accept: 'report' },
      { id: 'p2', agent: 'antigravity', task: 'step p2', access: 'read', accept: 'report' },
    ],
  }, 'pd');

  const reqFile = path.join(sb.home, 'workflows', workflowId, 'control-requests.jsonl');
  const orca = sb.makeOrcaEnv('pd', {
    runId: 'run_pd',
    dispatchIds: ['ctx_pd_1', 'ctx_pd_2'],
    taskIds: ['task_pd_1', 'task_pd_2'],
    injectOnWorkerStart: {
      1: {
        appendJsonl: {
          file: reqFile,
          record: {
            requestId: 'req_pause_pd',
            action: 'pause',
            requestedAt: new Date().toISOString(),
            params: {},
          },
        },
      },
    },
  });

  const runPromise = mods.runCoordinator({
    workflowId,
    home: sb.home,
    env: orca.env,
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const snap = store.readSnapshot(workflowId);
    if (snap?.paused === true) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  store.appendControlRequest(workflowId, {
    requestId: 'req_stop_after_pause_pd',
    action: 'stop',
    requestedAt: new Date().toISOString(),
    params: {},
  });
  await runPromise;

  const { events } = store.readEvents(workflowId);
  const pausedEv = events.find((e) => e.type === 'paused');
  assert.ok(pausedEv, 'pause-dispatch: paused event must be recorded');
  const dispatchesAfterPaused = events.filter((e) => e.type === 'dispatch_intent' && e.seq > pausedEv.seq);
  assert.equal(dispatchesAfterPaused.length, 0, 'pause-dispatch: 0 dispatch_intent allowed after paused takes effect');

  const p2BeforePaused = events.find((e) => e.type === 'dispatch_intent' && e.stepId === 'p2' && e.seq < pausedEv.seq);
  if (p2BeforePaused) {
    return {
      id: 'pause-dispatch',
      label: 'pause / dispatch',
      groups: ['V01', 'V02'],
      status: 'finding',
      detail: `0 dispatches after paused (seq=${pausedEv.seq}); same-batch p2 dispatch_intent occurred at seq=${p2BeforePaused.seq} before paused took effect.`,
      finding: {
        id: 'F-V01.2-PAUSE-DISPATCH-RACE',
        property: 'V01.2',
        severity: 'warning',
        location: 'src/coordinator/run.js:1584',
        summary: 'Pause request queued during worker-start of p1 does not prevent same-batch p2 dispatch_intent before paused event takes effect.',
        evidence: `p2 dispatch_intent seq=${p2BeforePaused.seq} < paused seq=${pausedEv.seq}; dispatchesAfterPaused=0`,
      },
    };
  }
  return {
    id: 'pause-dispatch',
    label: 'pause / dispatch',
    groups: ['V01', 'V02'],
    status: 'passed',
    detail: `paused at seq=${pausedEv.seq}; no p2 dispatch before or after paused.`,
  };
}

async function checkStopDone(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'stop-done');
  // Case A: stop wins with unprovable worker stop -> unknown, lock stays held, 0 restart
  const wfA = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'write task', access: 'write', paths: ['shared.txt'], accept: 'review' }],
  }, 'sda');
  const reqFileA = path.join(sb.home, 'workflows', wfA.workflowId, 'control-requests.jsonl');
  const orcaA = sb.makeOrcaEnv('sda', {
    runId: 'run_sda',
    dispatchIds: ['ctx_sda_1'],
    taskIds: ['task_sda_1'],
    defaultWorkerStop: { ok: false, code: 'cannot_stop', message: 'worker still alive' },
    defaultWorkerShow: { ended: false, liveness: 'alive', terminalState: 'open', owned: true },
    injectOnWorkerStart: {
      1: {
        appendJsonl: {
          file: reqFileA,
          record: {
            requestId: 'req_stop_sda',
            action: 'stop',
            requestedAt: new Date().toISOString(),
            params: {},
          },
        },
      },
    },
  });
  const resA = await mods.runCoordinator({ workflowId: wfA.workflowId, home: sb.home, env: orcaA.env });
  assert.equal(resA.status, 'unknown', `stop-done (A): unprovable stop must settle unknown (got ${resA.status})`);
  const locks = mods.createWriteLockManager(sb.home);
  const lockCheck = locks.acquire({ workflowId: 'other', stepId: 'probe', workspaceRoot: sb.ws, paths: ['shared.txt'], owner: 'probe' });
  assert.equal(lockCheck.ok, false, 'stop-done (A): write lock must stay held when stop is unprovable');

  // Case B: worker_done arrives before stop on s1 while s2 is pending -> s1 accepted, s2 cancelled, 0 restart
  const wfB = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [
      { id: 's1', agent: 'antigravity', task: 'step 1', access: 'read', accept: 'report' },
      { id: 's2', agent: 'antigravity', task: 'step 2', dependsOn: ['s1'], access: 'read', accept: 'report' },
    ],
  }, 'sdb');
  const reqFileB = path.join(sb.home, 'workflows', wfB.workflowId, 'control-requests.jsonl');
  const orcaB = sb.makeOrcaEnv('sdb', {
    runId: 'run_sdb',
    dispatchIds: ['ctx_sdb_1'],
    taskIds: ['task_sdb_1'],
    autoMessages: { 1: [doneMsg('m_sdb_1', '__DISPATCH__', '__TASK__', 's1 finished')] },
    injectOnWorkerStart: {
      1: {
        appendJsonl: {
          file: reqFileB,
          record: {
            requestId: 'req_stop_sdb',
            action: 'stop',
            requestedAt: new Date().toISOString(),
            params: {},
          },
        },
      },
    },
  });
  const resB = await mods.runCoordinator({ workflowId: wfB.workflowId, home: sb.home, env: orcaB.env });
  assert.equal(resB.status, 'cancelled', 'stop-done (B): stop after s1 completes must settle cancelled');
  const snapB = wfB.store.readSnapshot(wfB.workflowId);
  assert.equal(snapB.steps.s2.status, 'cancelled', 'stop-done (B): s2 must be cancelled');
  assert.equal(orcaB.readState().workerStarts, 1, 'stop-done (B): s2 must not start after stop');

  return {
    id: 'stop-done',
    label: 'stop / done',
    groups: ['V01', 'V04', 'V06'],
    status: 'passed',
    detail: `Case A unprovable stop -> unknown (lock retained); Case B stop/done -> cancelled (s2 cancelled, workerStarts=1).`,
  };
}

async function checkReadyLockLoss(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'ready-lock-loss');
  const locks = mods.createWriteLockManager(sb.home);
  const wfA = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 'a1', agent: 'antigravity', task: 'hold lock', access: 'write', paths: ['shared.txt'], accept: 'review' }],
  }, 'rla');
  const wfB = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'b1',
      agent: 'antigravity',
      task: 'wait lock',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'rlb');

  // Workflow A currently owns the lock and is running
  const acqA = locks.acquire({
    workflowId: wfA.workflowId,
    stepId: 'a1',
    attempt: 1,
    workspaceRoot: sb.ws,
    paths: ['shared.txt'],
    owner: 'owner_a',
  });
  assert.equal(acqA.ok, true);
  wfA.store.writeSnapshot(wfA.workflowId, {
    workflowId: wfA.workflowId,
    status: 'running',
    lastSeq: 0,
    runId: 'run_rla',
    steps: { a1: { status: 'running', attempt: 1, dispatchId: 'ctx_rla_1', lockHeld: true } },
  });

  const orcaB = sb.makeOrcaEnv('rlb', {
    runId: 'run_rlb',
    dispatchIds: ['ctx_rlb_1'],
    taskIds: ['task_rlb_1'],
    autoMessages: { 1: [doneMsg('m_rlb_1', '__DISPATCH__', '__TASK__', 'b1 done')] },
  });
  const runB = mods.runCoordinator({
    workflowId: wfB.workflowId,
    home: sb.home,
    env: orcaB.env,
  });

  // Wait until B observes the lock contention while A holds it
  const deadline = Date.now() + 6000;
  let sawBlocked = false;
  while (Date.now() < deadline) {
    const snapB = wfB.store.readSnapshot(wfB.workflowId);
    if (snapB?.steps?.b1?.reason?.includes('Waiting for write lock')) {
      sawBlocked = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(sawBlocked, true, `ready-lock-loss: ready step b1 must defer on write lock conflict (snap=${JSON.stringify(wfB.store.readSnapshot(wfB.workflowId)?.steps?.b1)})`);
  assert.equal(orcaB.readState().workerStarts ?? 0, 0, 'ready-lock-loss: b1 must not dispatch while lock held');
  assert.equal(wfB.store.readSnapshot(wfB.workflowId).steps.b1.attempt, 0, 'ready-lock-loss: attempt must not advance on lock loss');

  // Release A's lock; B should acquire on next backoff tick and succeed with exactly 1 worker-start
  locks.release({ workflowId: wfA.workflowId, stepId: 'a1', workspaceRoot: sb.ws });
  const resB = await runB;
  assert.equal(resB.status, 'succeeded', `ready-lock-loss: b1 should succeed after lock released (got ${resB.status})`);
  assert.equal(orcaB.readState().workerStarts, 1, 'ready-lock-loss: b1 must dispatch once after lock released');

  return {
    id: 'ready-lock-loss',
    label: 'ready / lock loss',
    groups: ['V02', 'V03'],
    status: 'passed',
    detail: 'b1 deferred with attempt=0 and 0 worker-starts while A held lock, then dispatched exactly once after release.',
  };
}

async function checkRetainedNextWriter(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'retained-next-writer');
  const locks = mods.createWriteLockManager(sb.home);
  const wfA = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'a1',
      agent: 'antigravity',
      task: 'gated write',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(1)') },
    }],
  }, 'rnwa');
  const wfB = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'b1',
      agent: 'antigravity',
      task: 'next writer',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'rnwb');

  locks.acquire({ workflowId: wfA.workflowId, stepId: 'a1', attempt: 1, workspaceRoot: sb.ws, paths: ['shared.txt'], owner: 'owner_a' });
  locks.updateDispatch({ workflowId: wfA.workflowId, stepId: 'a1', workspaceRoot: sb.ws, dispatchId: 'ctx_rnw_a1', attempt: 1 });
  wfA.store.appendEvent(wfA.workflowId, {
    type: 'dispatched', runId: 'run_rnwa', stepId: 'a1', attempt: 1, taskId: 'task_rnw_a1', dispatchId: 'ctx_rnw_a1', payload: { keptOpen: true },
  });
  wfA.store.writeSnapshot(wfA.workflowId, {
    workflowId: wfA.workflowId,
    status: 'failed',
    lastSeq: 1,
    runId: 'run_rnwa',
    steps: {
      a1: { status: 'failed', attempt: 1, dispatchId: 'ctx_rnw_a1', taskId: 'task_rnw_a1', terminal: 'term_rnw_a1', window: 'retained', lockHeld: true },
    },
  });

  // Phase 1: worker-release returns state=retained -> B must NOT unlock or dispatch
  const orcaHold = sb.makeOrcaEnv('rnw-hold', {
    runId: 'run_rnwb',
    workerShow: {
      ctx_rnw_a1: { runId: 'run_rnwa', taskId: 'task_rnw_a1', terminal: 'term_rnw_a1', ended: false, workerState: 'failed', keptOpen: true, owned: true, liveness: 'exited', terminalState: 'retained' },
    },
    workerRelease: { ctx_rnw_a1: { state: 'retained' } },
  });
  const p1 = mods.runCoordinator({ workflowId: wfB.workflowId, home: sb.home, env: orcaHold.env });
  await new Promise((r) => setTimeout(r, 400));
  wfB.store.appendControlRequest(wfB.workflowId, {
    requestId: 'req_stop_rnw_1',
    action: 'stop',
    requestedAt: new Date().toISOString(),
    params: {},
  });
  await p1;
  assert.ok((orcaHold.readState().workerReleases ?? []).includes('ctx_rnw_a1'), 'retained-next-writer: Phase 1 must attempt worker-release on eligible retained worker');
  assert.equal(orcaHold.readState().workerStarts ?? 0, 0, 'retained-next-writer: B must not dispatch while release returns retained');

  // Phase 2: worker-release returns state=released -> B reclaims, emits worker_released, dispatches and succeeds
  const wfB2 = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'b1',
      agent: 'antigravity',
      task: 'next writer 2',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'rnwb2');
  const orcaRel = sb.makeOrcaEnv('rnw-rel', {
    runId: 'run_rnwb2',
    dispatchIds: ['ctx_rnw_b1'],
    taskIds: ['task_rnw_b1'],
    autoMessages: { 1: [doneMsg('m_rnw_b1', '__DISPATCH__', '__TASK__', 'b1 ok')] },
    workerShow: {
      ctx_rnw_a1: { runId: 'run_rnwa', taskId: 'task_rnw_a1', terminal: 'term_rnw_a1', ended: false, workerState: 'failed', keptOpen: true, owned: true, liveness: 'exited', terminalState: 'retained' },
    },
    workerRelease: { ctx_rnw_a1: { state: 'released' } },
  });
  const res2 = await mods.runCoordinator({ workflowId: wfB2.workflowId, home: sb.home, env: orcaRel.env });
  assert.equal(res2.status, 'succeeded', `retained-next-writer: B2 must reclaim and succeed (got ${res2.status})`);
  assert.equal(orcaRel.readState().workerStarts, 1, 'retained-next-writer: B2 must reclaim and dispatch once retained worker releases');
  const { events: aEvents } = wfA.store.readEvents(wfA.workflowId);
  assert.ok(aEvents.some((e) => e.type === 'worker_released' && e.dispatchId === 'ctx_rnw_a1'), 'retained-next-writer: worker_released event must be logged on A');

  return {
    id: 'retained-next-writer',
    label: 'retained / next writer',
    groups: ['V03', 'V04'],
    status: 'passed',
    detail: 'Blocked while worker-release returned retained; reclaimed with worker_released event and dispatched once released.',
  };
}

async function checkTakeoverReclaim(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'takeover-reclaim');
  const locks = mods.createWriteLockManager(sb.home);
  const wfA = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 'a1', agent: 'antigravity', task: 'stopped writer', access: 'write', paths: ['shared.txt'], accept: 'review' }],
  }, 'tra');
  const wfB = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'b1',
      agent: 'antigravity',
      task: 'next writer',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'trb');

  locks.acquire({ workflowId: wfA.workflowId, stepId: 'a1', attempt: 1, workspaceRoot: sb.ws, paths: ['shared.txt'], owner: 'owner_a' });
  locks.updateDispatch({ workflowId: wfA.workflowId, stepId: 'a1', workspaceRoot: sb.ws, dispatchId: 'ctx_tr_a1', attempt: 1 });
  wfA.store.writeSnapshot(wfA.workflowId, {
    workflowId: wfA.workflowId,
    status: 'failed',
    lastSeq: 0,
    runId: 'run_tra',
    steps: { a1: { status: 'failed', attempt: 1, dispatchId: 'ctx_tr_a1', taskId: 'task_tr_a1', window: 'released', lockHeld: true } },
  });

  // Active takeover owner holds workflow A
  const tokA = wfA.store.acquireOwnership(wfA.workflowId, { owner: 'takeover_a', pid: process.pid });

  const orcaB = sb.makeOrcaEnv('trb', {
    runId: 'run_trb',
    dispatchIds: ['ctx_tr_b1'],
    taskIds: ['task_tr_b1'],
    autoMessages: { 1: [doneMsg('m_tr_b1', '__DISPATCH__', '__TASK__', 'b1 ok')] },
    workerShow: {
      ctx_tr_a1: { runId: 'run_tra', taskId: 'task_tr_a1', ended: true, liveness: 'exited', terminalState: 'released' },
    },
  });
  const p1 = mods.runCoordinator({ workflowId: wfB.workflowId, home: sb.home, env: orcaB.env });
  await new Promise((r) => setTimeout(r, 250));
  wfB.store.appendControlRequest(wfB.workflowId, {
    requestId: 'req_stop_tr_1',
    action: 'stop',
    requestedAt: new Date().toISOString(),
    params: {},
  });
  await p1;
  assert.equal(orcaB.readState().workerStarts ?? 0, 0, 'takeover-reclaim: B must not reclaim while takeover owner holds A');

  // Release A's takeover ownership; B2 can now reclaim safely
  wfA.store.releaseOwnership(wfA.workflowId, tokA);
  const wfB2 = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'b1',
      agent: 'antigravity',
      task: 'next writer 2',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'trb2');
  const res2 = await mods.runCoordinator({ workflowId: wfB2.workflowId, home: sb.home, env: orcaB.env });
  assert.equal(res2.status, 'succeeded', `takeover-reclaim: B2 must reclaim and succeed (got ${res2.status})`);
  assert.equal(orcaB.readState().workerStarts, 1, 'takeover-reclaim: B2 must reclaim and dispatch after A ownership is released');

  return {
    id: 'takeover-reclaim',
    label: 'takeover / reclaim',
    groups: ['V03', 'V07'],
    status: 'passed',
    detail: 'Refused reclaim while live takeover owner held A (0 starts); reclaimed and dispatched once ownership released.',
  };
}

async function checkReleaseRepair(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'release-repair');
  const marker = path.join(sb.dir, 'gate-pass.flag');
  const gateCmd = nodeGateCommand(`const fs=require('fs');if(fs.existsSync(${JSON.stringify(marker)}))process.exit(0);fs.writeFileSync(${JSON.stringify(marker)},'1');process.exit(3);`);
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'gated repair',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: gateCmd },
    }],
  }, 'rr');

  const orca = sb.makeOrcaEnv('rr', {
    runId: 'run_rr',
    dispatchIds: ['ctx_rr_1'],
    taskIds: ['task_rr_1'],
    defaultKeepOpen: true,
    autoMessages: {
      1: [doneMsg('m_rr_1', '__DISPATCH__', '__TASK__', 'attempt 1')],
    },
    autoMessagesOnSend: {
      1: [doneMsg('m_rr_2', '__DISPATCH__', '__TASK__', 'attempt 2')],
    },
  });

  const res = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25 });
  assert.equal(res.status, 'succeeded', 'release-repair: repair attempt should pass gate and succeed');
  const releases = orca.readState().workerReleases ?? [];
  assert.equal(releases.length, 0, 'release-repair: must NOT call worker-release during active gate repair handoff');
  const { events } = store.readEvents(workflowId);
  assert.ok(events.some((e) => e.type === 'gate_fix_dispatched'), 'release-repair: gate_fix_dispatched event expected');
  assert.ok(events.some((e) => e.type === 'gate_passed'), 'release-repair: gate_passed event expected');

  return {
    id: 'release-repair',
    label: 'release / repair',
    groups: ['V04', 'V05'],
    status: 'passed',
    detail: 'gate_fix_dispatched ran and succeeded on attempt 2 with 0 worker-release calls during repair.',
  };
}

async function checkStaleMessageRetry(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'stale-message-retry');
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'gated write',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'smr');

  const orca = sb.makeOrcaEnv('smr', {
    runId: 'run_smr',
    dispatchIds: ['ctx_smr_1', 'ctx_smr_2'],
    taskIds: ['task_smr_1', 'task_smr_2'],
    defaultKeepOpen: true,
    workerShow: {
      ctx_smr_1: { runId: 'run_smr', taskId: 'task_smr_1', ended: true, liveness: 'exited', terminalState: 'released' },
    },
    autoMessages: {
      // Attempt 1 reports a blocker -> fails
      1: [{
        id: 'm_smr_fail_1',
        type: 'worker_done',
        subject: 'Fail',
        body: JSON.stringify({ summary: 'blocked', evidence: ['exit 1'], checks: [], blockers: ['build broken'] }),
        payload: { dispatchId: '__DISPATCH__', taskId: '__TASK__', outcome: 'succeeded', filesModified: [] },
      }],
      // Attempt 2 receives TWO stale messages from attempt 1 / old dispatch, then valid attempt 2 done
      2: [
        doneMsg('m_smr_stale_disp', 'ctx_smr_1', 'task_smr_1', 'stale dispatch'),
        doneMsg('m_smr_stale_att', '__DISPATCH__', '__TASK__', 'stale attempt', [], { attempt: 1 }),
        doneMsg('m_smr_valid_2', '__DISPATCH__', '__TASK__', 'valid attempt 2'),
      ],
    },
  });

  const res1 = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25 });
  assert.equal(res1.status, 'failed', 'stale-message-retry: attempt 1 must fail');

  store.appendControlRequest(workflowId, {
    requestId: 'req_retry_smr',
    action: 'retry',
    stepId: 'edit',
    expectedAttempt: 1,
    snapshotSeq: store.readSnapshot(workflowId).lastSeq,
    params: {},
  });

  const res2 = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25, takeover: true, awaitControl: true });
  assert.equal(res2.status, 'succeeded', `stale-message-retry: attempt 2 must succeed only on valid message (got ${res2.status}, reasons=${JSON.stringify(res2.result?.reasons)})`);
  const { events } = store.readEvents(workflowId);
  const ignored = events.filter((e) => e.type === 'message_ignored').map((e) => e.messageId);
  assert.ok(ignored.includes('m_smr_stale_disp'), 'stale-message-retry: old dispatch message must be ignored');
  assert.ok(ignored.includes('m_smr_stale_att'), 'stale-message-retry: stale attempt message must be ignored');
  const acceptedEv = events.find((e) => e.type === 'step_accepted');
  assert.equal(acceptedEv?.messageId, 'm_smr_valid_2', 'stale-message-retry: only m_smr_valid_2 may accept step');

  return {
    id: 'stale-message-retry',
    label: 'stale message / retry',
    groups: ['V02', 'V05', 'V06'],
    status: 'passed',
    detail: `ignored=[${ignored.join(',')}], acceptedBy=${acceptedEv.messageId}.`,
  };
}

async function checkGateFailureManualRetry(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'gate-failure-manual-retry');
  const gateCountFile = path.join(sb.dir, 'gate-runs.txt');
  const gateCmd = nodeGateCommand(`const fs=require('fs');fs.appendFileSync(${JSON.stringify(gateCountFile)},'1'+String.fromCharCode(10));process.exit(4);`);
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'always fail gate',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: gateCmd },
    }],
  }, 'gfmr');

  const orca = sb.makeOrcaEnv('gfmr', {
    runId: 'run_gfmr',
    dispatchIds: ['ctx_gfmr_1', 'ctx_gfmr_2'],
    taskIds: ['task_gfmr_1', 'task_gfmr_2'],
    defaultKeepOpen: true,
    workerShow: {
      ctx_gfmr_1: { runId: 'run_gfmr', taskId: 'task_gfmr_1', ended: true, liveness: 'exited', terminalState: 'released' },
    },
    autoMessages: {
      1: [doneMsg('m_gfmr_1', '__DISPATCH__', '__TASK__', 'att 1')],
      2: [doneMsg('m_gfmr_3', '__DISPATCH__', '__TASK__', 'att 3')],
    },
    autoMessagesOnSend: {
      1: [doneMsg('m_gfmr_2', '__DISPATCH__', '__TASK__', 'att 2')],
    },
  });

  const res1 = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25 });
  assert.equal(res1.status, 'failed');
  assert.equal(res1.result.version, 1);

  // Manual retry via control-requests.jsonl + takeover coordinator (avoids spawning external terminal)
  store.appendControlRequest(workflowId, {
    requestId: 'req_retry_gfmr',
    action: 'retry',
    stepId: 'edit',
    expectedAttempt: 2,
    snapshotSeq: store.readSnapshot(workflowId).lastSeq,
    params: {},
  });

  const res2 = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25, takeover: true, awaitControl: true });
  assert.equal(res2.status, 'failed');
  assert.equal(res2.result.version, 2);

  const { events } = store.readEvents(workflowId);
  const fixes = events.filter((e) => e.type === 'gate_fix_dispatched');
  assert.equal(fixes.length, 1, 'gate-failure-manual-retry: manual retry must NOT reset auto-repair budget');
  const gateRuns = fs.readFileSync(gateCountFile, 'utf8').trim().split(/\r?\n/).length;
  assert.equal(gateRuns, 3, 'gate-failure-manual-retry: expected 3 gate runs (att1, auto-fix att2, manual retry att3)');
  const r1 = store.readResult(workflowId, 1);
  assert.equal(r1.status, 'failed', 'gate-failure-manual-retry: result-1.json must remain immutable');

  return {
    id: 'gate-failure-manual-retry',
    label: 'gate failure / manual retry',
    groups: ['V01', 'V05', 'V06'],
    status: 'passed',
    detail: `gate_fix_dispatched=1 (budget preserved across retry), gateRuns=${gateRuns}, versions=[1,2].`,
  };
}

async function checkGatePassCrashBeforeAccepted(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'gate-pass-crash-before-accepted');
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'gated write',
      access: 'write',
      paths: ['shared.txt'],
      accept: 'report',
      gate: { command: nodeGateCommand('process.exit(0)') },
    }],
  }, 'gpc');

  const runId = 'run_gpc';
  const dispatchId = 'ctx_gpc_1';
  const taskId = 'task_gpc_1';
  const msg = doneMsg('m_gpc_1', dispatchId, taskId, 'gate pass before crash');

  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'dispatch_intent', runId, stepId: 'edit', attempt: 1, agent: 'antigravity', payload: { specFile: 'spec.md' } });
  store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, payload: { terminal: 'term_gpc_1', keptOpen: true } });
  store.appendEvent(workflowId, { type: 'message', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, messageId: msg.id, payload: msg });
  store.appendEvent(workflowId, {
    type: 'gate_passed', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, messageId: msg.id,
    payload: { command: 'node', passed: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, error: null },
  });
  store.writeSnapshot(workflowId, {
    workflowId,
    status: 'running',
    lastSeq: 5,
    runId,
    coordinatorTerminal: 'term_old',
    steps: {
      edit: {
        status: 'running',
        attempt: 1,
        dispatchId,
        taskId,
        terminal: 'term_gpc_1',
        window: 'retained',
        lockHeld: true,
      },
    },
  });

  const orca = sb.makeOrcaEnv('gpc', {
    runId,
    checkErrorsLeft: 3,
    workerShow: {
      [dispatchId]: { runId, taskId, terminal: 'term_gpc_1', ended: true, liveness: 'exited', terminalState: 'released' },
    },
  });

  const res = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 20, takeover: true });
  const snap = store.readSnapshot(workflowId);
  const { events } = store.readEvents(workflowId);
  const accepted = events.some((e) => e.type === 'step_accepted' && e.stepId === 'edit');

  assert.equal(res.status, 'succeeded', `gate-pass-crash-before-accepted: ${events.map(e => e.type + ':' + (e.payload?.reason ?? '')).join(', ')}`);
  assert.equal(snap.steps.edit.status, 'accepted', 'gate-pass-crash-before-accepted: step must be accepted');
  assert.equal(accepted, true, 'gate-pass-crash-before-accepted: expected step_accepted after takeover');
  return {
    id: 'gate-pass-crash-before-accepted',
    label: 'gate pass / crash before accepted',
    groups: ['V05', 'V07'],
    status: 'passed',
    detail: `step_accepted=${accepted}, status=${res.status}.`,
  };
}

async function checkControlEffectCrashBeforeReceipt(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'control-effect-crash-before-receipt');
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'read task', access: 'read', accept: 'report' }],
  }, 'cec');

  const reqId = 'req_pause_cec';
  store.appendControlRequest(workflowId, {
    requestId: reqId,
    action: 'pause',
    requestedAt: new Date().toISOString(),
    params: {},
  });
  store.appendEvent(workflowId, { type: 'run_bound', runId: 'run_cec', payload: { runId: 'run_cec', coordinatorTerminal: 'term_old' } });
  store.appendEvent(workflowId, { type: 'paused', runId: 'run_cec', requestId: reqId, payload: {} });
  store.writeSnapshot(workflowId, {
    workflowId,
    status: 'paused',
    paused: true,
    lastSeq: 2,
    runId: 'run_cec',
    coordinatorTerminal: 'term_old',
    steps: { s1: { status: 'pending', attempt: 0 } },
  });

  const orca = sb.makeOrcaEnv('cec', { runId: 'run_cec' });
  const runPromise = mods.runCoordinator({
    workflowId,
    home: sb.home,
    env: orca.env,
    takeover: true,
  });
  await new Promise((r) => setTimeout(r, 250));
  store.appendControlRequest(workflowId, {
    requestId: 'req_stop_cec',
    action: 'stop',
    requestedAt: new Date().toISOString(),
    params: {},
  });
  await runPromise;

  const { events } = store.readEvents(workflowId);
  const pausedCount = events.filter((e) => e.type === 'paused').length;
  const { receipts } = store.readControlReceipts(workflowId);
  const matching = receipts.filter((r) => r.requestId === reqId);
  assert.equal(pausedCount, 1, 'control-effect-crash-before-receipt: paused effect must not be re-applied');
  assert.equal(matching.length, 1, 'control-effect-crash-before-receipt: missing control receipt must be restored once');
  assert.equal(matching[0].outcome, 'applied', 'control-effect-crash-before-receipt: restored receipt must be applied');

  return {
    id: 'control-effect-crash-before-receipt',
    label: 'control effect / crash before receipt',
    groups: ['V06', 'V07'],
    status: 'passed',
    detail: `pausedEvents=${pausedCount}, restoredReceipts=${matching.length} (outcome=${matching[0].outcome}).`,
  };
}

async function checkSettlementRecoveryDelivery(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'settlement-recovery-delivery');
  const sessionId = 'sess_srd';
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'read task', access: 'read', accept: 'report' }],
  }, 'srd', { host: 'pi', origin: { sessionId } });

  const runId = 'run_srd';
  store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
  const resultObj = {
    workflowId,
    version: 1,
    status: 'succeeded',
    settledAt: new Date().toISOString(),
    steps: { s1: { status: 'accepted', attempt: 1, summary: 'done', evidence: ['ok'], reasons: [] } },
    settlement: { runId, afterSeq: 1, receipts: [] },
  };
  store.writeResult(workflowId, resultObj);
  store.appendEvent(workflowId, {
    type: 'settled', runId, payload: { status: 'succeeded', version: 1 },
  });
  store.writeSnapshot(workflowId, {
    workflowId,
    status: 'running',
    lastSeq: 1,
    runId,
    coordinatorTerminal: 'term_old',
    steps: { s1: { status: 'accepted', attempt: 1 } },
  });

  // Before recovery finalizes snapshot, tick() MUST NOT deliver
  const liveExt = mods.createOrcaWorkflowExtension({ home: sb.home, pollMs: 60000 });
  const fakeTimers = { fired: 0 };
  const origSetInterval = globalThis.setInterval;
  let capturedTick = null;
  globalThis.setInterval = (fn) => { capturedTick = fn; return { unref() {} }; };
  const origClearInterval = globalThis.clearInterval;
  globalThis.clearInterval = () => {};
  try {
    const h2 = makeFakePiHarness(liveExt, sessionId);
    h2.handlers.get('session_start')({}, h2.ctx);
    capturedTick();
    assert.equal(h2.sent.length, 0, 'settlement-recovery-delivery: must NOT deliver while snapshot is still running');

    // Recover settlement via real takeover coordinator
    const orca = sb.makeOrcaEnv('srd', { runId });
    const rec = await mods.runCoordinator({ workflowId, home: sb.home, env: orca.env, pollMs: 25, takeover: true });
    assert.equal(rec.status, 'succeeded');
    assert.equal(store.readLatestResult(workflowId).version, 1, 'settlement-recovery-delivery: must not create duplicate result version');
    const { events } = store.readEvents(workflowId);
    assert.equal(events.filter((e) => e.type === 'settled').length, 1, 'settlement-recovery-delivery: settled event must not duplicate');

    // After recovery, tick() delivers exactly once; second tick and deliverResult return already
    capturedTick();
    capturedTick();
    assert.equal(h2.sent.length, 1, 'settlement-recovery-delivery: must deliver exactly once after snapshot finalizes');
    const second = mods.deliverResult({ store, workflowId, sessionId, send: () => { fakeTimers.fired += 1; } });
    assert.equal(second, 'already', 'settlement-recovery-delivery: confirmed version must return already');
    assert.equal(fakeTimers.fired, 0, 'settlement-recovery-delivery: must never re-invoke send');
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  return {
    id: 'settlement-recovery-delivery',
    label: 'settlement recovery / delivery',
    groups: ['V07', 'V08'],
    status: 'passed',
    detail: '0 deliveries before takeover finalization; 1 settled event; version=1 preserved; delivered exactly once then already.',
  };
}

async function checkStopDelivery(mods, scratchRoot) {
  const sb = createSandbox(scratchRoot, 'stop-delivery');
  const sessionId = 'sess_sd';
  const { store, workflowId } = initWorkflow(mods, sb.home, sb.ws, {
    version: 1,
    steps: [{ id: 's1', agent: 'antigravity', task: 'stop task', access: 'read', accept: 'report' }],
  }, 'sd', { host: 'pi', origin: { sessionId } });

  store.writeResult(workflowId, {
    workflowId,
    version: 1,
    status: 'cancelled',
    settledAt: new Date().toISOString(),
    steps: { s1: { status: 'cancelled', attempt: 1, reasons: ['stopped'] } },
  });
  store.writeSnapshot(workflowId, {
    workflowId,
    status: 'stopping',
    lastSeq: 1,
    runId: 'run_sd',
    steps: { s1: { status: 'running', attempt: 1 } },
  });

  const ext = mods.createOrcaWorkflowExtension({ home: sb.home, pollMs: 60000 });
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let capturedTick = null;
  globalThis.setInterval = (fn) => { capturedTick = fn; return { unref() {} }; };
  globalThis.clearInterval = () => {};
  try {
    const h = makeFakePiHarness(ext, sessionId);
    h.handlers.get('session_start')({}, h.ctx);
    capturedTick();
    assert.equal(h.sent.length, 0, 'stop-delivery: must NOT deliver while snapshot is stopping');

    // Transition snapshot to cancelled
    store.writeSnapshot(workflowId, {
      workflowId,
      status: 'cancelled',
      lastSeq: 2,
      runId: 'run_sd',
      steps: { s1: { status: 'cancelled', attempt: 1 } },
    });
    capturedTick();
    capturedTick();
    assert.equal(h.sent.length, 1, 'stop-delivery: must deliver exactly once after snapshot becomes cancelled');
    assert.equal(h.sent[0].msg.details.version, 1);

    // Reload session_start and tick again: must NOT redeliver
    h.handlers.get('session_start')({}, h.ctx);
    capturedTick();
    assert.equal(h.sent.length, 1, 'stop-delivery: reload must never redeliver confirmed cancelled result');
    assert.equal(mods.getDeliveryState(store, workflowId, 1), 'already');
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  return {
    id: 'stop-delivery',
    label: 'stop / delivery',
    groups: ['V01', 'V08'],
    status: 'passed',
    detail: '0 deliveries during stopping; exactly 1 delivery after cancelled; reload confirmed state=already.',
  };
}

export async function runCrossGroupInteractions() {
  const scratchBase = path.join(os.homedir(), '.pi', 'tmp');
  fs.mkdirSync(scratchBase, { recursive: true });
  const scratchRoot = path.join(scratchBase, `verify-orca-workflow-cross-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(scratchRoot, { recursive: true });

  try {
    const mods = await loadModules();
    const runners = [
      checkPauseDispatch,
      checkStopDone,
      checkReadyLockLoss,
      checkRetainedNextWriter,
      checkTakeoverReclaim,
      checkReleaseRepair,
      checkStaleMessageRetry,
      checkGateFailureManualRetry,
      checkGatePassCrashBeforeAccepted,
      checkControlEffectCrashBeforeReceipt,
      checkSettlementRecoveryDelivery,
      checkStopDelivery,
    ];
    const results = [];
    const findings = [];
    let failed = false;
    for (const fn of runners) {
      try {
        process.stderr.write(`[cross] ${fn.name}...\n`);
        const res = await Promise.race([
          fn(mods, scratchRoot),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`${fn.name} timed out after 15000ms`)), 15000).unref()),
        ]);
        results.push(res);
        if (res.finding) findings.push(res.finding);
      } catch (error) {
        failed = true;
        results.push({
          id: fn.name,
          status: 'failed',
          error: error?.message ?? String(error),
        });
      }
    }
    return {
      total: CROSS_GROUP_IDS.length,
      passed: results.filter((r) => r.status === 'passed').length,
      findingsCount: findings.length,
      failedCount: results.filter((r) => r.status === 'failed').length,
      ok: !failed && results.length === CROSS_GROUP_IDS.length,
      results,
      findings,
    };
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const out = await runCrossGroupInteractions();
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exit(out.ok ? 0 : 1);
}
