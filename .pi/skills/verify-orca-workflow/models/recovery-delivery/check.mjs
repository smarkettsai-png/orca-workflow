import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.cwd();
const SYNC_COMMIT = '2ff85bcc0deb9eea36e2c9e1086a97abd0b38eb1';
const GROUP = 'recovery-delivery';
const PROOF_MODE = process.argv.includes('--proof');
const EXPECTED_PROPERTIES = [
  'V07.1',
  'V07.2',
  'V07.3',
  'V07.4',
  'V08.1',
  'V08.2',
  'V08.3',
];

class PropertyViolationError extends Error {
  constructor(property, detail) {
    super(`[${property}] ${detail}`);
    this.name = 'PropertyViolationError';
    this.property = property;
    this.detail = detail;
  }
}

function assertProp(property, condition, detail) {
  if (!condition) {
    throw new PropertyViolationError(property, detail);
  }
}

function assertPropEqual(property, actual, expected, label) {
  if (actual !== expected) {
    throw new PropertyViolationError(
      property,
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function createScratchDir(prefix = 'verify-rd') {
  const base = path.join(os.homedir(), '.pi', 'tmp');
  fs.mkdirSync(base, { recursive: true });
  const id = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(base, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeScratchDir(dir) {
  if (!dir) {
    return;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    return;
  }
}

function runCommand(cmd, args, { cwd = REPO_ROOT, env = process.env } = {}) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.once('error', (error) => {
      resolve({
        exitCode: -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8') + String(error.message),
      });
    });
    child.once('close', (code) => {
      resolve({
        exitCode: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function resolveTlaJar() {
  const envJar = process.env.TLA2TOOLS_JAR;
  if (typeof envJar === 'string' && envJar.trim().length > 0) {
    const resolved = path.resolve(envJar);
    if (!fs.existsSync(resolved)) {
      throw new Error(`TLA2TOOLS_JAR does not exist: ${resolved}`);
    }
    return resolved;
  }
  const fallback = path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar');
  if (!fs.existsSync(fallback)) {
    throw new Error(`tla2tools.jar not found at ${fallback} (set TLA2TOOLS_JAR to override).`);
  }
  return fallback;
}

function parseTlcOutput(text) {
  const versionMatch = /TLC2 Version ([^\r\n]+)/.exec(text);
  const statsMatch =
    /(\d+) states generated,\s*(\d+) distinct states found,\s*(\d+) states left on queue\./.exec(text);
  const depthMatch = /The depth of the complete state graph search is (\d+)\./.exec(text);
  const finishedMatch = /Finished in ([^\s]+) at/.exec(text);
  const violatedMatch = /Error: Invariant (\S+) is violated\./.exec(text);
  const deadlock = /Error: Deadlock reached\./.test(text);
  const passed = /Model checking completed\. No error has been found\./.test(text);
  const traceStates = [...text.matchAll(/^State (\d+): <([^>]+)>/gm)].map((m) => `S${m[1]}:${m[2].split(' ')[0]}`);
  return {
    passed,
    violatedInvariant: violatedMatch ? violatedMatch[1] : null,
    deadlock,
    shortestTrace: traceStates,
    tlcVersion: versionMatch ? versionMatch[1].trim() : 'unknown',
    generated: statsMatch ? Number(statsMatch[1]) : null,
    distinct: statsMatch ? Number(statsMatch[2]) : null,
    queued: statsMatch ? Number(statsMatch[3]) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
    duration: finishedMatch ? finishedMatch[1] : null,
  };
}

async function runTlcModel(jarPath, scratchRoot, name, { workers = 'auto' } = {}) {
  const resolvedCfg = path.join(MODEL_DIR, `${name}.cfg`);
  const tlaPath = path.join(MODEL_DIR, `${name}.tla`);
  if (!fs.existsSync(resolvedCfg) || !fs.existsSync(tlaPath)) {
    throw new Error(`Missing TLA+ model or config for ${name}: ${tlaPath}`);
  }
  const runDir = path.join(scratchRoot, `tlc-run-${name}-${crypto.randomBytes(3).toString('hex')}`);
  const metadir = path.join(runDir, 'meta');
  fs.mkdirSync(metadir, { recursive: true });
  const localTla = path.join(runDir, `${name}.tla`);
  const localCfg = path.join(runDir, `${name}.cfg`);
  fs.copyFileSync(tlaPath, localTla);
  fs.copyFileSync(resolvedCfg, localCfg);
  const args = [
    '-XX:+UseParallelGC',
    '-cp',
    jarPath,
    'tlc2.TLC',
    '-workers',
    String(workers),
    '-metadir',
    metadir,
    '-config',
    localCfg,
    localTla,
  ];
  const res = await runCommand('java', args, { cwd: runDir });
  const combined = `${res.stdout}\n${res.stderr}`;
  const parsed = parseTlcOutput(combined);
  if (!parsed.passed) {
    throw new Error(
      `TLC failed on ${name} (exit=${res.exitCode}, violated=${parsed.violatedInvariant}, deadlock=${parsed.deadlock}):\n${combined.slice(0, 2000)}`,
    );
  }
  return { name, exitCode: res.exitCode, ...parsed };
}

function makeFakeOrcaHarness(scratchDir, rules, extraEnv = {}) {
  const dir = path.join(scratchDir, `orca-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  const scriptPath = path.join(dir, 'fake-orca.mjs');
  fs.writeFileSync(
    statePath,
    JSON.stringify({ rules, calls: [], usedOnce: [] }, null, 2),
    'utf8',
  );
  const script = `
import fs from 'node:fs';
const statePath = process.argv[2];
const argv = process.argv.slice(3);
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.calls.push(argv);
let matched = null;
for (let i = 0; i < state.rules.length; i += 1) {
  const r = state.rules[i];
  if (r.once && state.usedOnce.includes(i)) continue;
  const prefixOk = r.match.every((tok, idx) => argv[idx] === tok);
  const containsOk = !r.matchContains || r.matchContains.every((tok) => argv.includes(tok));
  if (prefixOk && containsOk) {
    matched = r;
    if (r.once) state.usedOnce.push(i);
    break;
  }
}
fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
if (!matched) {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'no_rule', message: 'No fake rule for ' + argv.join(' ') } }) + '\\n');
  process.exit(1);
}
if (matched.stdout !== undefined) {
  process.stdout.write((typeof matched.stdout === 'string' ? matched.stdout : JSON.stringify(matched.stdout)) + '\\n');
}
if (matched.stderr !== undefined) {
  process.stderr.write(String(matched.stderr) + '\\n');
}
process.exit(matched.exitCode ?? 0);
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return {
    env: {
      ...process.env,
      ...extraEnv,
      ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, scriptPath, statePath]),
    },
    readCalls() {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return s.calls;
    },
  };
}

function makeIsolatedHome(scratchDir, label) {
  const home = path.join(scratchDir, `home-${label}-${crypto.randomBytes(3).toString('hex')}`);
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return {
    home,
    workspace,
    env: {
      ...process.env,
      ORCA_WORKFLOW_HOME: home,
    },
  };
}

function initSeededWorkflow(mod, { home, workspace, planInput, host = 'cli', origin = null, submitterTerminal = 'term_sub' }) {
  const withTitles = {
    title: 'Recovery delivery check',
    ...planInput,
    steps: planInput.steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  };
  const validated = mod.validatePlan(withTitles);
  if (!validated.ok) {
    throw new Error(`Invalid test plan: ${JSON.stringify(validated.diagnostics)}`);
  }
  const store = mod.createStore(home);
  const workflowId = mod.newWorkflowId();
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: workspace,
      submitterTerminal,
      host,
      origin,
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host } });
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
      specFile: null,
      startedAt: null,
      endedAt: null,
      lastActivityAt: null,
      stalled: false,
      question: null,
      window: 'unknown',
      attempts: [],
      terminal: null,
      gate: null,
      gateFixes: 0,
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
  return { store, workflowId, plan: validated.plan };
}

function doneMsg({ id, runId, dispatchId, taskId, from = null, to = null, specFile = undefined, report }) {
  const payload = {
    taskId,
    dispatchId,
    outcome: 'succeeded',
    filesModified: [],
    ...(specFile ? { specFile } : {}),
  };
  return {
    id,
    type: 'worker_done',
    runId,
    from: from ?? `dispatch:${dispatchId}`,
    to: to ?? `run:${runId}`,
    subject: 'Done',
    body: JSON.stringify(report),
    payload,
  };
}

function takeoverBindRules(runId, handle, inboxMessages = [], extra = []) {
  return [
    ...extra,
    {
      match: ['orchestration', 'run-use'],
      stdout: { ok: true, result: { runId, coordinatorHandle: handle } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-current'],
      stdout: { ok: true, result: { runId } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'inbox'],
      stdout: { ok: true, result: { messages: inboxMessages } },
      exitCode: 0,
    },
  ];
}

function createFakePi() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const sent = [];
  return {
    tools,
    commands,
    handlers,
    sent,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd);
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    sendMessage(message, options) {
      sent.push({ message, options });
    },
  };
}

function createFakeCtx({ sessionId, cwd }) {
  const statuses = [];
  const notices = [];
  return {
    cwd,
    statuses,
    notices,
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      notify(text, level) {
        notices.push({ text, level });
      },
    },
    sessionManager: {
      getSessionId() {
        return sessionId;
      },
      getSessionFile() {
        return null;
      },
    },
  };
}

function captureTimers() {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const callbacks = [];
  globalThis.setInterval = (fn) => {
    callbacks.push(fn);
    return { unref() {} };
  };
  globalThis.clearInterval = () => {};
  return {
    tickAll() {
      for (const fn of callbacks) {
        fn();
      }
    },
    restore() {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

async function loadModulesFrom(rootDir) {
  const imp = (rel) => import(pathToFileURL(path.join(rootDir, rel)).href);
  const [storeMod, planMod, coordMod, takeoverMod, deliveryMod, extMod] = await Promise.all([
    imp('src/store/index.js'),
    imp('src/plan/index.js'),
    imp('src/coordinator/run.js'),
    imp('src/coordinator/takeover.js'),
    imp('src/pi/delivery.js'),
    imp('src/pi/extension.js'),
  ]);
  return {
    createStore: storeMod.createStore,
    newWorkflowId: storeMod.newWorkflowId,
    validatePlan: planMod.validatePlan,
    runCoordinator: coordMod.runCoordinator,
    startTakeoverCoordinator: takeoverMod.startTakeoverCoordinator,
    checkOwnershipLive: takeoverMod.checkOwnershipLive,
    deliverResult: deliveryMod.deliverResult,
    getDeliveryState: deliveryMod.getDeliveryState,
    confirmDelivery: deliveryMod.confirmDelivery,
    createOrcaWorkflowExtension: extMod.createOrcaWorkflowExtension,
  };
}

// --- Property Verifiers (V07.1 - V08.3) ---

async function verifyV07_1(mod, scratchDir) {
  const { home, workspace, env } = makeIsolatedHome(scratchDir, 'v07-1');
  const { store, workflowId } = initSeededWorkflow(mod, {
    home,
    workspace,
    planInput: {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
    },
  });

  const tok1 = store.acquireOwnership(workflowId, { owner: 'coordinator:999991@term_1', pid: 999991, terminal: 'term_1' });
  let dupAcquireRejected = false;
  try {
    store.acquireOwnership(workflowId, { owner: 'coordinator:999992@term_2', pid: 999992, terminal: 'term_2' });
  } catch (err) {
    dupAcquireRejected = err?.code === 'OWNERSHIP_HELD';
  }
  assertProp('V07.1', dupAcquireRejected, 'duplicate acquireOwnership must fail with OWNERSHIP_HELD');

  let staleTakeoverRejected = false;
  try {
    store.takeoverOwnership(workflowId, {
      owner: 'takeover:stale',
      pid: process.pid,
      expectedGeneration: 'wrong-generation',
    });
  } catch (err) {
    staleTakeoverRejected = err?.code === 'OWNERSHIP_HELD' || err?.code === 'OWNERSHIP_MISMATCH';
  }
  assertProp('V07.1', staleTakeoverRejected, 'takeoverOwnership with wrong expectedGeneration must fail');

  let liveRefused = false;
  const liveOwner = mod.checkOwnershipLive({ owner: `coordinator:${process.pid}@term_live`, pid: process.pid });
  assertPropEqual('V07.1', liveOwner.live, true, 'live pid ownership check');
  const noPidOwner = mod.checkOwnershipLive({ owner: 'custom-owner-no-pid' });
  assertPropEqual('V07.1', noPidOwner.live, true, 'owner without provably stopped pid must be treated live');

  const tok2 = store.takeoverOwnership(workflowId, {
    owner: 'takeover:2',
    pid: 999992,
    expectedGeneration: tok1.generation,
  });
  assertProp('V07.1', tok2.generation !== tok1.generation, 'takeover must rotate ownership generation');

  let staleUpdateRejected = false;
  try {
    store.updateOwnershipTerminal(workflowId, tok1, 'term_stale');
  } catch (err) {
    staleUpdateRejected = err?.code === 'OWNERSHIP_MISMATCH';
  }
  assertProp('V07.1', staleUpdateRejected, 'stale token updateOwnershipTerminal must be fenced out');

  let staleReleaseRejected = false;
  try {
    store.releaseOwnership(workflowId, tok1);
  } catch (err) {
    staleReleaseRejected = err?.code === 'OWNERSHIP_MISMATCH';
  }
  assertProp('V07.1', staleReleaseRejected, 'stale token releaseOwnership must be fenced out');

  // Second challenger reading tok1 generation fails against tok2
  let racerRejected = false;
  try {
    store.takeoverOwnership(workflowId, {
      owner: 'takeover:racer',
      pid: 999993,
      expectedGeneration: tok1.generation,
    });
  } catch (err) {
    racerRejected = err?.code === 'OWNERSHIP_HELD';
  }
  assertProp('V07.1', racerRejected, 'concurrent takeover challenger with stale generation must be rejected');

  // startTakeoverCoordinator refuses while terminal is still alive
  const fake = makeFakeOrcaHarness(scratchDir, [
    {
      match: ['terminal', 'show'],
      stdout: { ok: true, result: { terminal: { handle: 'term_2', state: 'running', alive: true } } },
      exitCode: 0,
    },
  ], env);
  store.updateOwnershipTerminal(workflowId, tok2, 'term_2');
  try {
    await mod.startTakeoverCoordinator({ workflowId, home, env: fake.env, readyTimeoutMs: 500 });
  } catch (err) {
    liveRefused = err?.code === 'TAKEOVER_REFUSED';
  }
  assertProp('V07.1', liveRefused, 'startTakeoverCoordinator must refuse when previous terminal is alive');

  const released = store.releaseOwnership(workflowId, tok2);
  assertPropEqual('V07.1', released.released, true, 'current owner releaseOwnership');

  return { passed: true, checks: 9 };
}

async function verifyGatePassBeforeAcceptance(mod, scratchDir) {
  const gateEnv = makeIsolatedHome(scratchDir, 'v07-2-gate');
  const gateCounter = path.join(gateEnv.home, 'gate-runs.txt');
  const gateScript = path.join(gateEnv.home, 'gate.mjs');
  fs.writeFileSync(
    gateScript,
    `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(gateCounter)}, 'run\\n'); process.exit(0);\n`,
    'utf8',
  );
  const gateWf = initSeededWorkflow(mod, {
    home: gateEnv.home,
    workspace: gateEnv.workspace,
    planInput: {
      version: 1,
      steps: [{
        id: 'edit',
        agent: 'antigravity',
        task: 'Edit file.',
        access: 'read',
        accept: 'report',
        gate: { command: `node "${gateScript}"` },
      }],
    },
  });
  const gRunId = 'run_gate_crash';
  const gMsg = doneMsg({
    id: 'msg_gate_1',
    runId: gRunId,
    dispatchId: 'ctx_gate_1',
    taskId: 'task_gate_1',
    report: { summary: 'Gate ok.', evidence: ['a.js:1'], checks: [], blockers: [] },
  });
  gateWf.store.appendEvent(gateWf.workflowId, { type: 'run_bound', runId: gRunId, payload: { runId: gRunId, coordinatorTerminal: 'term_old' } });
  gateWf.store.appendEvent(gateWf.workflowId, { type: 'dispatched', runId: gRunId, stepId: 'edit', attempt: 1, taskId: 'task_gate_1', dispatchId: 'ctx_gate_1', payload: { terminal: 'term_ctx_gate_1' } });
  gateWf.store.appendEvent(gateWf.workflowId, { type: 'message', runId: gRunId, stepId: 'edit', attempt: 1, taskId: 'task_gate_1', dispatchId: 'ctx_gate_1', messageId: 'msg_gate_1', payload: gMsg });
  gateWf.store.appendEvent(gateWf.workflowId, { type: 'gate_passed', runId: gRunId, stepId: 'edit', attempt: 1, taskId: 'task_gate_1', dispatchId: 'ctx_gate_1', messageId: 'msg_gate_1', payload: { command: 'gate.mjs', passed: true, exitCode: 0 } });
  // Simulate crash right after gate_passed before step_accepted & before snapshot update
  const gateFake = makeFakeOrcaHarness(
    scratchDir,
    takeoverBindRules(gRunId, 'term_gate_new', [], [
      { match: ['orchestration', 'check'], stdout: { ok: false, error: { code: 'check_failed', message: 'simulated check failure' } }, exitCode: 1 },
    ]),
    { ...gateEnv.env, ORCA_TERMINAL_HANDLE: 'term_gate_new' },
  );
  const gateOut = await mod.runCoordinator({
    workflowId: gateWf.workflowId,
    home: gateEnv.home,
    env: gateFake.env,
    takeover: true,
  });
  const gateSnap = gateWf.store.readSnapshot(gateWf.workflowId);
  const gateEvents = gateWf.store.readEvents(gateWf.workflowId).events;
  const gateRunsAfterTakeover = fs.existsSync(gateCounter)
    ? fs.readFileSync(gateCounter, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  assertPropEqual('V07.2', gateOut.status, 'succeeded', 'gate replay must settle succeeded');
  assertPropEqual('V07.2', gateSnap.steps.edit.status, 'accepted', 'gate replay must restore acceptance');
  assertPropEqual('V07.2', gateEvents.filter((e) => e.type === 'step_accepted').length, 1, 'accept once');
  assertPropEqual('V07.2', gateRunsAfterTakeover, 0, 'do not run a successful gate again');
}

async function verifyV07_2(mod, scratchDir) {
  await verifyGatePassBeforeAcceptance(mod, scratchDir);
  const ctrlEnv = makeIsolatedHome(scratchDir, 'v07-2-ctrl');
  const ctrlWf = initSeededWorkflow(mod, {
    home: ctrlEnv.home,
    workspace: ctrlEnv.workspace,
    planInput: {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Review.', access: 'read', accept: 'report' }],
    },
  });
  const cRunId = 'run_ctrl_replay';
  const cMsg = doneMsg({
    id: 'msg_ctrl_1',
    runId: cRunId,
    dispatchId: 'ctx_ctrl_1',
    taskId: 'task_ctrl_1',
    report: { summary: 'Accepted work.', evidence: ['b.js:2'], checks: [], blockers: [] },
  });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'run_bound', runId: cRunId, payload: { runId: cRunId, coordinatorTerminal: 'term_c_old' } });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'dispatched', runId: cRunId, stepId: 's1', attempt: 1, taskId: 'task_ctrl_1', dispatchId: 'ctx_ctrl_1', payload: { terminal: 'term_ctx_c1' } });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'message', runId: cRunId, stepId: 's1', attempt: 1, taskId: 'task_ctrl_1', dispatchId: 'ctx_ctrl_1', messageId: 'msg_ctrl_1', payload: cMsg });
  ctrlWf.store.appendControlRequest(ctrlWf.workflowId, { requestId: 'req_pause_1', action: 'pause', snapshotSeq: 2, params: {} });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'paused', runId: cRunId, requestId: 'req_pause_1', payload: {} });
  ctrlWf.store.appendControlRequest(ctrlWf.workflowId, { requestId: 'req_acc_1', action: 'accept', stepId: 's1', expectedAttempt: 1, snapshotSeq: 2, params: {} });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'step_awaiting_acceptance', runId: cRunId, stepId: 's1', attempt: 1, taskId: 'task_ctrl_1', dispatchId: 'ctx_ctrl_1', messageId: 'msg_ctrl_1', payload: { verdict: 'needs_review' } });
  ctrlWf.store.appendEvent(ctrlWf.workflowId, { type: 'step_accepted', runId: cRunId, stepId: 's1', attempt: 1, taskId: 'task_ctrl_1', dispatchId: 'ctx_ctrl_1', requestId: 'req_acc_1', payload: { verdict: 'needs_review' } });
  // Append truncated corrupt tail line to events.jsonl
  const eventsPath = path.join(ctrlEnv.home, 'workflows', ctrlWf.workflowId, 'events.jsonl');
  fs.appendFileSync(eventsPath, '{"seq":99,"type":"truncated', 'utf8');

  const ctrlFake = makeFakeOrcaHarness(
    scratchDir,
    takeoverBindRules(cRunId, 'term_c_new', []),
    { ...ctrlEnv.env, ORCA_TERMINAL_HANDLE: 'term_c_new' },
  );
  const ctrlOut = await mod.runCoordinator({
    workflowId: ctrlWf.workflowId,
    home: ctrlEnv.home,
    env: ctrlFake.env,
    takeover: true,
  });
  assertPropEqual('V07.2', ctrlOut.status, 'succeeded', 'replay after control effect before receipt must settle succeeded');
  const ctrlEvents = ctrlWf.store.readEvents(ctrlWf.workflowId).events;
  assertProp('V07.2', ctrlEvents.some((e) => e.type === 'tail_quarantined'), 'corrupt trailing event line must be quarantined');
  assertPropEqual('V07.2', ctrlEvents.filter((e) => e.type === 'paused').length, 1, 'paused control effect must not be re-applied');
  const ctrlReceipts = ctrlWf.store.readControlReceipts(ctrlWf.workflowId).receipts;
  const pauseReceipt = ctrlReceipts.find((r) => r.requestId === 'req_pause_1');
  const accReceipt = ctrlReceipts.find((r) => r.requestId === 'req_acc_1');
  assertPropEqual('V07.2', pauseReceipt?.outcome, 'applied', 'pause control receipt must be restored on replay');
  assertPropEqual('V07.2', accReceipt?.outcome, 'applied', 'accept control receipt must be restored on replay');
  const ctrlSnap = ctrlWf.store.readSnapshot(ctrlWf.workflowId);
  assertPropEqual('V07.2', ctrlSnap.paused, true, 'paused flag must survive replay');
  assertPropEqual('V07.2', ctrlSnap.steps.s1.summary, 'Accepted work.', 'replayed accepted step summary');

  // Part C: replay gap fails closed to unknown
  const gapEnv = makeIsolatedHome(scratchDir, 'v07-2-gap');
  const gapWf = initSeededWorkflow(mod, {
    home: gapEnv.home,
    workspace: gapEnv.workspace,
    planInput: {
      version: 1,
      steps: [{ id: 's1', agent: 'antigravity', task: 'Gap.', access: 'read', accept: 'report' }],
    },
  });
  gapWf.store.appendEvent(gapWf.workflowId, { type: 'run_bound', runId: 'run_gap', payload: { runId: 'run_gap' } });
  const gapEventsPath = path.join(gapEnv.home, 'workflows', gapWf.workflowId, 'events.jsonl');
  fs.appendFileSync(gapEventsPath, JSON.stringify({ schemaVersion: 1, workflowId: gapWf.workflowId, seq: 9, time: new Date().toISOString(), type: 'paused', payload: {} }) + '\n', 'utf8');
  const gapFake = makeFakeOrcaHarness(scratchDir, [], { ...gapEnv.env, ORCA_TERMINAL_HANDLE: 'term_gap' });
  const gapOut = await mod.runCoordinator({
    workflowId: gapWf.workflowId,
    home: gapEnv.home,
    env: gapFake.env,
    takeover: true,
  });
  assertPropEqual('V07.2', gapOut.status, 'unknown', 'replay sequence gap must settle unknown');
  assertProp('V07.2', gapWf.store.readEvents(gapWf.workflowId).events.some((e) => e.type === 'replay_gap'), 'replay_gap event must be appended');

  return { passed: true, status: 'passed', checks: 13 };
}

async function verifyV07_3(mod, scratchDir) {
  const cases = [
    { name: 'zero-match', matchCount: 0, expectStatus: 'unknown', expectEvent: 'intent_unresolved' },
    { name: 'one-match', matchCount: 1, expectStatus: 'succeeded', expectEvent: 'intent_adopted' },
    { name: 'two-match', matchCount: 2, expectStatus: 'unknown', expectEvent: 'intent_unresolved' },
  ];
  for (const tc of cases) {
    const { home, workspace, env } = makeIsolatedHome(scratchDir, `v07-3-${tc.name}`);
    const { store, workflowId } = initSeededWorkflow(mod, {
      home,
      workspace,
      planInput: {
        version: 1,
        steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }],
      },
    });
    const runId = `run_intent_${tc.name}`;
    const specFile = path.join(home, 'specs', workflowId, 's1-1.md');
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_old' } });
    store.appendEvent(workflowId, {
      type: 'dispatch_intent',
      runId,
      stepId: 's1',
      attempt: 1,
      agent: 'antigravity',
      payload: { specFile },
    });

    const inbox = [];
    const extra = [];
    for (let i = 1; i <= tc.matchCount; i += 1) {
      const taskId = `task_m_${i}`;
      const dispatchId = `ctx_m_${i}`;
      const terminal = `term_m_${i}`;
      inbox.push(
        doneMsg({
          id: `msg_m_${i}`,
          runId,
          dispatchId,
          taskId,
          from: terminal,
          to: `run:${runId}`,
          specFile,
          report: { summary: `Done ${i}`, evidence: ['f.js:1'], checks: [], blockers: [] },
        }),
      );
      extra.push({
        match: ['orchestration', 'dispatch-show'],
        matchContains: [taskId],
        stdout: { ok: true, result: { taskId, dispatchId, runId, terminal, state: 'ready', retryOfDispatchId: null } },
        exitCode: 0,
      });
    }
    const fake = makeFakeOrcaHarness(
      scratchDir,
      takeoverBindRules(runId, `term_rec_${tc.name}`, inbox, [
        ...extra,
        {
          match: ['orchestration', 'worker-start'],
          stdout: {
            ok: true,
            result: {
              dispatchId: `ctx_dup_${tc.name}`,
              taskId: `task_dup_${tc.name}`,
              runId,
              terminal: `term_dup_${tc.name}`,
              state: 'ready',
              agent: 'antigravity',
              mode: 'terminal',
              workspace: 'ws_1::ws',
            },
          },
          exitCode: 0,
        },
      ]),
      { ...env, ORCA_TERMINAL_HANDLE: `term_rec_${tc.name}` },
    );
    const out = await mod.runCoordinator({
      workflowId,
      home,
      env: fake.env,
      takeover: true,
    });
    const workerStartCalls = fake.readCalls().filter((argv) => argv[0] === 'orchestration' && argv[1] === 'worker-start');
    assertPropEqual('V07.3', workerStartCalls.length, 0, `${tc.name}: takeover must not duplicate worker-start`);
    assertPropEqual('V07.3', out.status, tc.expectStatus, `${tc.name}: expected status`);
    const events = store.readEvents(workflowId).events;
    assertProp('V07.3', events.some((e) => e.type === tc.expectEvent), `${tc.name}: expected ${tc.expectEvent} event`);
  }
  return { passed: true, checks: 9 };
}

async function verifyV07_4(mod, scratchDir, findings) {
  const boundaries = [
    { name: 'after-writeResult', targetFile: 'events.jsonl', checkType: 'settled' },
    { name: 'after-settled-event', targetFile: 'control-receipts.jsonl', checkType: 'receipt' },
    { name: 'after-receipts', targetFile: 'snapshot.json', checkType: 'snapshot' },
  ];

  for (const b of boundaries) {
    const { home, workspace, env } = makeIsolatedHome(scratchDir, `v07-4-${b.name}`);
    const { store, workflowId } = initSeededWorkflow(mod, {
      home,
      workspace,
      planInput: {
        version: 1,
        steps: [
          { id: 'a', agent: 'antigravity', task: 'Run.', access: 'read', accept: 'report' },
          { id: 'b', agent: 'antigravity', task: 'Wait.', access: 'read', accept: 'report', dependsOn: ['a'] },
        ],
      },
    });
    const runId = `run_settle_${b.name}`;
    store.appendEvent(workflowId, { type: 'run_bound', runId, payload: { runId, coordinatorTerminal: 'term_s_old' } });
    store.appendEvent(workflowId, { type: 'dispatched', runId, stepId: 'a', attempt: 1, taskId: 'task_a', dispatchId: 'ctx_a', payload: { terminal: 'term_ctx_a' } });
    store.appendControlRequest(workflowId, { requestId: 'req_stop_1', action: 'stop', snapshotSeq: 2, params: {} });
    store.writeSnapshot(workflowId, {
      status: 'running',
      startedAt: new Date().toISOString(),
      runId,
      coordinatorTerminal: 'term_s_old',
      paused: false,
      steps: {
        a: { status: 'running', attempt: 1, dispatchId: 'ctx_a', taskId: 'task_a', terminal: 'term_ctx_a', window: 'open', attempts: [], reason: null, verdict: null, summary: null, evidence: [], checks: [], specFile: null, startedAt: null, endedAt: null, lastActivityAt: null, stalled: false, question: null, gate: null, gateFixes: 0 },
        b: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, window: 'unknown', attempts: [], reason: null, verdict: null, summary: null, evidence: [], checks: [], specFile: null, startedAt: null, endedAt: null, lastActivityAt: null, stalled: false, question: null, gate: null, gateFixes: 0 },
      },
    });

    const firstFake = makeFakeOrcaHarness(
      scratchDir,
      takeoverBindRules(runId, 'term_s_crash', [], [
        {
          match: ['orchestration', 'worker-show'],
          matchContains: ['ctx_a', '--full'],
          stdout: {
            ok: true,
            result: {
              runId,
              dispatchId: 'ctx_a',
              taskId: 'task_a',
              terminal: 'term_ctx_a',
              state: 'running',
              liveness: 'alive',
              terminalState: 'active',
              workspace: 'ws_1::ws',
              observation: { exactWorker: true },
            },
          },
          exitCode: 0,
        },
        {
          match: ['orchestration', 'worker-stop'],
          stdout: { ok: true, result: { dispatchId: 'ctx_a', state: 'stopped', processAction: 'closed_agent_terminal' } },
          exitCode: 0,
        },
      ]),
      { ...env, ORCA_TERMINAL_HANDLE: 'term_s_crash' },
    );

    const origOpen = fs.openSync;
    const origRename = fs.renameSync;
    let crashed = false;
    const wfDir = path.join(home, 'workflows', workflowId);
    const shouldCrash = (file) => {
      if (crashed || !store.readLatestResult(workflowId)) {
        return false;
      }
      const norm = path.resolve(String(file));
      if (!norm.startsWith(path.resolve(wfDir))) {
        return false;
      }
      return path.basename(norm) === b.targetFile;
    };
    if (b.checkType === 'snapshot') {
      fs.renameSync = (src, dst) => {
        if (shouldCrash(dst)) {
          crashed = true;
          throw new Error('simulated_settlement_crash');
        }
        return origRename(src, dst);
      };
    } else {
      fs.openSync = (file, flags, ...rest) => {
        if ((flags === 'a' || flags === 'ax') && shouldCrash(file)) {
          crashed = true;
          throw new Error('simulated_settlement_crash');
        }
        return origOpen(file, flags, ...rest);
      };
    }
    try {
      let threw = false;
      try {
        await mod.runCoordinator({ workflowId, home, env: firstFake.env, takeover: true });
      } catch (err) {
        threw = String(err.message).includes('simulated_settlement_crash');
      }
      if (!threw) {
        throw new Error(`Expected simulated settlement crash at ${b.name}`);
      }
    } finally {
      fs.openSync = origOpen;
      fs.renameSync = origRename;
    }

    const r1Before = store.readResult(workflowId, 1);
    assertProp('V07.4', r1Before !== null && r1Before.status === 'cancelled', `${b.name}: result-1.json must persist cancelled`);

    // Recover twice and verify zero loss and zero duplicate version
    const recFake = makeFakeOrcaHarness(
      scratchDir,
      takeoverBindRules(runId, 'term_s_rec', []),
      { ...env, ORCA_TERMINAL_HANDLE: 'term_s_rec' },
    );
    for (let i = 0; i < 2; i += 1) {
      const rec = await mod.runCoordinator({ workflowId, home, env: recFake.env, takeover: true });
      assertPropEqual('V07.4', rec.status, 'cancelled', `${b.name}: recovered status attempt ${i + 1}`);
      assertPropEqual('V07.4', rec.result?.version, 1, `${b.name}: recovered version must stay 1 on attempt ${i + 1}`);
    }
    assertPropEqual('V07.4', store.readResult(workflowId, 2), null, `${b.name}: result-2.json must not be created`);
    const settledCount = store.readEvents(workflowId).events.filter((e) => e.type === 'settled').length;
    assertPropEqual('V07.4', settledCount, 1, `${b.name}: settled event count must be 1`);
    const snapAfter = store.readSnapshot(workflowId);
    assertPropEqual('V07.4', snapAfter.status, 'cancelled', `${b.name}: snapshot must reflect cancelled`);
    const receipts = store.readControlReceipts(workflowId).receipts;
    assertPropEqual('V07.4', receipts.find((r) => r.requestId === 'req_stop_1')?.outcome, 'applied', `${b.name}: stop receipt must be restored`);
  }

  // Probe immutable result version guard
  const immEnv = makeIsolatedHome(scratchDir, 'v07-4-imm');
  const immWf = initSeededWorkflow(mod, {
    home: immEnv.home,
    workspace: immEnv.workspace,
    planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Imm.', access: 'read', accept: 'report' }] },
  });
  immWf.store.writeResult(immWf.workflowId, { status: 'succeeded', steps: {}, reasons: [], pendingCleanup: [], deliveries: [] });
  let dupRejected = false;
  try {
    immWf.store.writeResult(immWf.workflowId, { version: 1, status: 'failed', steps: {}, reasons: [], pendingCleanup: [], deliveries: [] });
  } catch (err) {
    dupRejected = err?.code === 'IMMUTABLE_FILE_EXISTS';
  }
  assertProp('V07.4', dupRejected, 'store.writeResult must reject duplicate version 1');

  // Probe genuine baseline observation: finalized non-stop unknown takeover
  if (findings) {
    const unkEnv = makeIsolatedHome(scratchDir, 'v07-4-unk-probe');
    const unkWf = initSeededWorkflow(mod, {
      home: unkEnv.home,
      workspace: unkEnv.workspace,
      planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Unk.', access: 'read', accept: 'report' }] },
    });
    const uRunId = 'run_unk_probe';
    unkWf.store.appendEvent(unkWf.workflowId, { type: 'run_bound', runId: uRunId, payload: { runId: uRunId, coordinatorTerminal: 'term_u1' } });
    unkWf.store.appendEvent(unkWf.workflowId, { type: 'dispatch_intent', runId: uRunId, stepId: 's1', attempt: 1, payload: { specFile: 's1-1.md' } });
    unkWf.store.appendEvent(unkWf.workflowId, { type: 'dispatch_failed', runId: uRunId, stepId: 's1', attempt: 1, payload: { message: 'ambiguous' } });
    const r1 = unkWf.store.writeResult(unkWf.workflowId, {
      status: 'unknown',
      steps: { s1: { status: 'unknown', attempt: 1, dispatchId: null, taskId: null, reasons: ['ambiguous'], evidence: [] } },
      reasons: ['ambiguous'],
      pendingCleanup: [],
      deliveries: [],
      settlement: { runId: uRunId, afterSeq: 4, receipts: [] },
    });
    unkWf.store.appendEvent(unkWf.workflowId, { type: 'settled', runId: uRunId, payload: { status: 'unknown', version: r1.version, reasons: ['ambiguous'], pendingCleanup: [] } });
    unkWf.store.writeSnapshot(unkWf.workflowId, {
      status: 'unknown',
      startedAt: new Date().toISOString(),
      runId: uRunId,
      coordinatorTerminal: 'term_u1',
      paused: false,
      steps: { s1: { status: 'unknown', attempt: 1, dispatchId: null, taskId: null, reason: 'ambiguous', verdict: null, summary: null, evidence: [], checks: [], specFile: 's1-1.md', startedAt: null, endedAt: null, lastActivityAt: null, stalled: false, question: null, window: 'unknown', attempts: [], terminal: null, gate: null, gateFixes: 0 } },
    });
    const unkFake = makeFakeOrcaHarness(
      scratchDir,
      takeoverBindRules(uRunId, 'term_u2', []),
      { ...unkEnv.env, ORCA_TERMINAL_HANDLE: 'term_u2' },
    );
    const unkOut = await mod.runCoordinator({
      workflowId: unkWf.workflowId,
      home: unkEnv.home,
      env: unkFake.env,
      takeover: true,
    });
    if (unkWf.store.readResult(unkWf.workflowId, 2) !== null) {
      findings.push({
        id: 'FINDING-UNKNOWN-TAKEOVER-NEW-VERSION',
        property: 'V07.4',
        severity: 'medium',
        location: 'src/coordinator/run.js:2813-2817',
        summary: 'Takeover on an already-finalized non-stop unknown workflow returns null from recoverSettlement and re-settles a new identical result-2.json (same-version result-1.json stays immutable, but version number increments).',
        evidence: `result1Status=${r1.status}, result2Status=${unkWf.store.readResult(unkWf.workflowId, 2)?.status}, outVersion=${unkOut.result?.version}`,
      });
    }
  }

  return { passed: true, checks: 16 };
}

async function verifyV08_1(mod, scratchDir) {
  const { home, workspace, env } = makeIsolatedHome(scratchDir, 'v08-1');
  const sessionId = 'sess_v08_1';
  const { store, workflowId } = initSeededWorkflow(mod, {
    home,
    workspace,
    host: 'pi',
    origin: { sessionId, sessionFile: null },
    planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }] },
  });

  // Case 1: deliverResult before any result exists
  const directSent = [];
  const noneRes = mod.deliverResult({ store, workflowId, sessionId, send: (m) => directSent.push(m) });
  assertPropEqual('V08.1', noneRes, 'none', 'deliverResult without result file must return none');
  assertPropEqual('V08.1', directSent.length, 0, 'no message may be sent without result file');

  // Case 2: extension.js recovery vs delivery & stop vs delivery
  // Seed as live workflow in session_start? Use /orca-workflow or watch via onControlSubmitted + running snapshot!
  const fakePi = createFakePi();
  const fakeCtx = createFakeCtx({ sessionId, cwd: workspace });
  const timers = captureTimers();
  try {
    const ext = mod.createOrcaWorkflowExtension({ env, home, pollMs: 1000 });
    ext(fakePi);
    fakePi.handlers.get('session_start')({}, fakeCtx);

    // Put workflow into watched(seenLive=true) via command handler's resume path?
    // Even simpler: use a fresh workflow created while live via registerCommand? No, OrcaAgent calls submitWorkflow.
    // Call session_start with non-settled snapshot so watched.set(wf, seenLive=false), then tick sets seenLive=true!
    store.writeSnapshot(workflowId, {
      status: 'running',
      startedAt: new Date().toISOString(),
      runId: 'run_v08_1',
      coordinatorTerminal: 'term_1',
      paused: false,
      lastSeq: 1,
      steps: { s1: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', reason: null } },
    });
    fakePi.handlers.get('session_start')({}, fakeCtx);
    timers.tickAll(); // observes running -> sets seenLive = true

    // Simulate crash after writeResult before writeSnapshot (result exists, snapshot still 'stopping'!)
    store.writeResult(workflowId, {
      status: 'cancelled',
      steps: { s1: { status: 'cancelled', attempt: 1, reasons: ['Stopped.'], evidence: [] } },
      reasons: ['Stopped.'],
      pendingCleanup: [],
      deliveries: [],
    });
    store.writeSnapshot(workflowId, {
      status: 'stopping',
      startedAt: new Date().toISOString(),
      runId: 'run_v08_1',
      coordinatorTerminal: 'term_1',
      paused: false,
      lastSeq: 2,
      steps: { s1: { status: 'running', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', reason: null } },
    });
    timers.tickAll();
    assertPropEqual('V08.1', fakePi.sent.length, 0, 'extension must not deliver while snapshot is stopping even if result-1.json exists');

    // Now simulate recovery finalizing snapshot to 'cancelled'
    store.writeSnapshot(workflowId, {
      status: 'cancelled',
      startedAt: new Date().toISOString(),
      runId: 'run_v08_1',
      coordinatorTerminal: 'term_1',
      paused: false,
      lastSeq: 3,
      steps: { s1: { status: 'cancelled', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', reason: 'Stopped.' } },
    });
    timers.tickAll();
    assertPropEqual('V08.1', fakePi.sent.length, 1, 'extension must deliver once snapshot reaches settled cancelled');
  } finally {
    timers.restore();
  }

  return { passed: true, checks: 4 };
}

async function verifyV08_2(mod, scratchDir) {
  const { home, workspace, env } = makeIsolatedHome(scratchDir, 'v08-2');
  const sessionId = 'sess_v08_2';
  const { store, workflowId } = initSeededWorkflow(mod, {
    home,
    workspace,
    host: 'pi',
    origin: { sessionId, sessionFile: null },
    planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }] },
  });
  store.writeResult(workflowId, {
    status: 'failed',
    steps: { s1: { status: 'failed', attempt: 1, reasons: ['boom'], evidence: [] } },
    reasons: ['boom'],
    pendingCleanup: [],
    deliveries: [],
  });
  store.writeSnapshot(workflowId, {
    status: 'failed',
    startedAt: new Date().toISOString(),
    runId: 'run_v08_2',
    coordinatorTerminal: 'term_1',
    paused: false,
    lastSeq: 2,
    steps: { s1: { status: 'failed', attempt: 1, dispatchId: 'ctx_1', taskId: 'task_1', reason: 'boom' } },
  });

  const sent = [];
  assertPropEqual('V08.2', mod.deliverResult({ store, workflowId, sessionId, send: (m) => sent.push(m) }), 'queued', 'initial v1 delivery');
  assertPropEqual('V08.2', mod.getDeliveryState(store, workflowId, 1), 'unconfirmed', 'queued v1 must not count as delivered');
  assertPropEqual('V08.2', mod.confirmDelivery({ store, workflowId, version: 1, sessionId }), 'delivered', 'v1 confirmed on message_end');
  assertPropEqual('V08.2', mod.deliverResult({ store, workflowId, sessionId, send: (m) => sent.push(m) }), 'already', 'second v1 call must return already');
  assertPropEqual('V08.2', mod.deliverResult({ store, workflowId, sessionId, send: (m) => sent.push(m) }), 'already', 'third v1 call must return already');
  assertPropEqual('V08.2', sent.length, 1, 'confirmed v1 must never be redelivered');

  // Reload extension -> must stay silent and not redeliver v1
  const fakePi = createFakePi();
  const fakeCtx = createFakeCtx({ sessionId, cwd: workspace });
  const timers = captureTimers();
  try {
    const ext = mod.createOrcaWorkflowExtension({ env, home, pollMs: 1000 });
    ext(fakePi);
    fakePi.handlers.get('session_start')({}, fakeCtx);
    timers.tickAll();
    assertPropEqual('V08.2', fakePi.sent.length, 0, 'reload must not redeliver confirmed v1');
    assertPropEqual('V08.2', fakeCtx.notices.length, 0, 'reload must not emit notice for already-delivered v1');
  } finally {
    timers.restore();
  }

  // New version v2 can still be delivered once and then locked
  store.writeResult(workflowId, {
    status: 'succeeded',
    steps: { s1: { status: 'accepted', attempt: 2, reasons: [], summary: 'Fixed.', evidence: ['x.js:1'] } },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
  });
  const sentV2 = [];
  assertPropEqual('V08.2', mod.deliverResult({ store, workflowId, sessionId, send: (m) => sentV2.push(m) }), 'queued', 'v2 first delivery');
  assertPropEqual('V08.2', mod.confirmDelivery({ store, workflowId, version: 2, sessionId }), 'delivered', 'v2 confirmed on message_end');
  assertPropEqual('V08.2', mod.deliverResult({ store, workflowId, sessionId, send: (m) => sentV2.push(m) }), 'already', 'v2 second call must return already');
  assertPropEqual('V08.2', sentV2.length, 1, 'confirmed v2 must never be redelivered');

  return { passed: true, checks: 12 };
}

async function verifyV08_3(mod, scratchDir) {
  const sessionId = 'sess_v08_3';

  // Case 1: send throws before/after effect
  const env1 = makeIsolatedHome(scratchDir, 'v08-3-throw');
  const wf1 = initSeededWorkflow(mod, {
    home: env1.home,
    workspace: env1.workspace,
    host: 'pi',
    origin: { sessionId, sessionFile: null },
    planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }] },
  });
  wf1.store.writeResult(wf1.workflowId, {
    status: 'succeeded',
    steps: { s1: { status: 'accepted', attempt: 1, reasons: [], summary: 'Ok.', evidence: [] } },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
  });
  let throwSendCalls = 0;
  const rThrow = mod.deliverResult({
    store: wf1.store,
    workflowId: wf1.workflowId,
    sessionId,
    send() {
      throwSendCalls += 1;
      throw new Error('pi_send_failed');
    },
  });
  assertPropEqual('V08.3', rThrow, 'unconfirmed', 'throwing send must return unconfirmed');
  const receipts1 = wf1.store.readDeliveryReceipts(wf1.workflowId).receipts;
  assertPropEqual('V08.3', receipts1.some((r) => r.state === 'delivered'), false, 'throwing send must never write delivered receipt');
  assertPropEqual('V08.3', mod.getDeliveryState(wf1.store, wf1.workflowId, 1), 'unconfirmed', 'getDeliveryState after throw must be unconfirmed');
  const rRetry = mod.deliverResult({
    store: wf1.store,
    workflowId: wf1.workflowId,
    sessionId,
    send() {
      throwSendCalls += 1;
    },
  });
  assertPropEqual('V08.3', rRetry, 'unconfirmed', 're-calling after interrupted delivery must remain unconfirmed');
  assertPropEqual('V08.3', throwSendCalls, 1, 'interrupted delivery must not be re-sent');

  // Case 2: crash truncated trailing 'delivered' line in delivery-receipts.jsonl
  const env2 = makeIsolatedHome(scratchDir, 'v08-3-trunc');
  const wf2 = initSeededWorkflow(mod, {
    home: env2.home,
    workspace: env2.workspace,
    host: 'pi',
    origin: { sessionId, sessionFile: null },
    planInput: { version: 1, steps: [{ id: 's1', agent: 'antigravity', task: 'Work.', access: 'read', accept: 'report' }] },
  });
  wf2.store.writeResult(wf2.workflowId, {
    status: 'succeeded',
    steps: { s1: { status: 'accepted', attempt: 1, reasons: [], summary: 'Ok.', evidence: [] } },
    reasons: [],
    pendingCleanup: [],
    deliveries: [],
  });
  wf2.store.appendDeliveryReceipt(wf2.workflowId, {
    workflowId: wf2.workflowId,
    version: 1,
    sessionId,
    at: new Date().toISOString(),
    state: 'intent',
  });
  const receiptPath = path.join(env2.home, 'workflows', wf2.workflowId, 'delivery-receipts.jsonl');
  fs.appendFileSync(receiptPath, '{"workflowId":"' + wf2.workflowId + '","version":1,"state":"deliv', 'utf8');
  assertPropEqual('V08.3', mod.getDeliveryState(wf2.store, wf2.workflowId, 1), 'unconfirmed', 'truncated delivered receipt must read as unconfirmed');
  let truncSendCalls = 0;
  const rTrunc = mod.deliverResult({
    store: wf2.store,
    workflowId: wf2.workflowId,
    sessionId,
    send() {
      truncSendCalls += 1;
    },
  });
  assertPropEqual('V08.3', rTrunc, 'unconfirmed', 'truncated delivered receipt must not falsely confirm or redeliver');
  assertPropEqual('V08.3', truncSendCalls, 0, 'truncated delivered receipt must trigger 0 sends');

  return { passed: true, checks: 8 };
}

const PROPERTY_VERIFIERS = {
  'V07.1': verifyV07_1,
  'V07.2': verifyV07_2,
  'V07.3': verifyV07_3,
  'V07.4': verifyV07_4,
  'V08.1': verifyV08_1,
  'V08.2': verifyV08_2,
  'V08.3': verifyV08_3,
};

const MUTATIONS = [
  {
    property: 'V07.1',
    id: 'M_V07_1_ignore_generation',
    file: 'src/store/store.js',
    target: 'if (expected === undefined || expected === null || current.generation !== expected) {',
    replacement: 'if (false && (expected === undefined || expected === null || current.generation !== expected)) {',
    description: 'Disable generation mismatch check in takeoverOwnership',
  },
  {
    property: 'V07.2',
    id: 'M_V07_2_skip_restore_control_receipts',
    file: 'src/coordinator/run.js',
    target: 'function restoreControlReceipts(events) {',
    replacement: 'function restoreControlReceipts(events) { return;',
    description: 'Skip restoring control receipts during takeover replay',
  },
  {
    property: 'V07.3',
    id: 'M_V07_3_redispatch_zero_match',
    file: 'src/coordinator/run.js',
    target: "const missingDesc =\n          candidates.size === 0\n            ? 'missing worker-start receipt (0 matching Orca dispatches)'",
    replacement: "if (candidates.size === 0) { await orca.workerStart({ worktree: 'current', agent: intent.agent ?? stepById.get(intent.stepId).agent, run: runId, specFile: intent.specFile }); }\n        const missingDesc =\n          candidates.size === 0\n            ? 'missing worker-start receipt (0 matching Orca dispatches)'",
    description: 'Re-dispatch worker-start when pending dispatch_intent has 0 matching Orca dispatches',
  },
  {
    property: 'V07.4',
    id: 'M_V07_4_drop_current_result_recovery',
    file: 'src/coordinator/run.js',
    target: 'if (!settled && !currentResult) {',
    replacement: 'if (!settled) {',
    description: 'Ignore persisted result-N.json when settled event was interrupted before write',
  },
  {
    property: 'V08.1',
    id: 'M_V08_1_deliver_before_settled_snapshot',
    file: 'src/pi/extension.js',
    target: 'const settled = SETTLED_STATUSES.has(snapshot.status) && latestResult !== null;',
    replacement: 'const settled = latestResult !== null;',
    description: 'Allow extension delivery when result file exists even while snapshot is non-settled',
  },
  {
    property: 'V08.2',
    id: 'M_V08_2_ignore_delivered_receipt',
    file: 'src/pi/delivery.js',
    target: "if (receipt.state === 'delivered') {\n      return 'already';\n    }",
    replacement: "if (receipt.state === 'delivered') {\n      return 'pending';\n    }",
    description: 'Treat already-delivered receipt as pending so confirmed version is redelivered',
  },
  {
    property: 'V08.3',
    id: 'M_V08_3_confirm_after_send_error',
    file: 'src/pi/delivery.js',
    target: "try {\n    send(message, { result, plan: resolvedPlan });\n  } catch {\n    return 'unconfirmed';\n  }",
    replacement: "try {\n    send(message, { result, plan: resolvedPlan });\n  } catch {\n    // mutated: falsely fall through and confirm delivered\n  }",
    description: 'Fall through and append delivered receipt even when send() throws',
  },
];

function copyRepoForMutation(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of ['src', 'bin', 'package.json']) {
    const srcPath = path.join(REPO_ROOT, name);
    if (fs.existsSync(srcPath)) {
      fs.cpSync(srcPath, path.join(targetDir, name), { recursive: true });
    }
  }
}

function applySingleMutation(copyDir, mutation) {
  const filePath = path.join(copyDir, mutation.file);
  const raw = fs.readFileSync(filePath, 'utf8');
  const normalized = raw.replace(/\r\n/g, '\n');
  const firstIdx = normalized.indexOf(mutation.target);
  if (firstIdx === -1) {
    throw new Error(`Mutation target not found in ${mutation.file} for ${mutation.id}`);
  }
  const secondIdx = normalized.indexOf(mutation.target, firstIdx + 1);
  if (secondIdx !== -1) {
    throw new Error(`Mutation target is not unique in ${mutation.file} for ${mutation.id}`);
  }
  const updated = normalized.slice(0, firstIdx) + mutation.replacement + normalized.slice(firstIdx + mutation.target.length);
  fs.writeFileSync(filePath, updated, 'utf8');
}

function checkEvidenceDoc() {
  const evPath = path.join(MODEL_DIR, 'evidence.md');
  if (!fs.existsSync(evPath)) {
    return { ok: false, reason: 'evidence.md missing' };
  }
  const text = fs.readFileSync(evPath, 'utf8');
  const required = [...EXPECTED_PROPERTIES, SYNC_COMMIT, 'Recovery.tla', 'Delivery.tla'];
  const missing = required.filter((tok) => !text.includes(tok));
  if (missing.length > 0) {
    return { ok: false, reason: `evidence.md missing tokens: ${missing.join(', ')}` };
  }
  return { ok: true, path: evPath, bytes: Buffer.byteLength(text, 'utf8') };
}

async function runBaselineProperties(scratchDir, findings) {
  const mod = await loadModulesFrom(REPO_ROOT);
  const results = {};
  for (const prop of EXPECTED_PROPERTIES) {
    const res = await PROPERTY_VERIFIERS[prop](mod, scratchDir, findings);
    results[prop] = { status: res.status ?? 'passed', checks: res.checks };
  }
  return results;
}

async function runProofMutations(scratchDir) {
  const results = [];
  for (const m of MUTATIONS) {
    const copyDir = path.join(scratchDir, `mut-${m.id}-${crypto.randomBytes(3).toString('hex')}`);
    try {
      copyRepoForMutation(copyDir);
      applySingleMutation(copyDir, m);
      const mutMod = await loadModulesFrom(copyDir);
      let caught = false;
      let caughtError = null;
      try {
        await PROPERTY_VERIFIERS[m.property](mutMod, scratchDir, null);
      } catch (err) {
        if (err instanceof PropertyViolationError && err.property === m.property) {
          caught = true;
          caughtError = err.message;
        } else {
          throw new Error(
            `Mutation ${m.id} threw unexpected non-property error (${err?.name ?? 'Error'}): ${err?.message ?? err}`,
          );
        }
      }
      if (!caught) {
        throw new Error(`Mutation ${m.id} was NOT caught by ${m.property}`);
      }
      results.push({
        id: m.id,
        property: m.property,
        file: m.file,
        status: 'killed',
        error: caughtError,
      });
    } finally {
      removeScratchDir(copyDir);
    }
  }
  return results;
}

async function main() {
  const scratchDir = createScratchDir('recovery-delivery');
  const findings = [];
  try {
    const jarPath = resolveTlaJar();
    const javaVer = await runCommand('java', ['-version']);
    const javaLine = (`${javaVer.stdout}\n${javaVer.stderr}`).trim().split(/\r?\n/)[0] ?? 'unknown';

    const tlcRecovery = await runTlcModel(jarPath, scratchDir, 'Recovery', { workers: 1 });
    const tlcDelivery = await runTlcModel(jarPath, scratchDir, 'Delivery');

    const properties = await runBaselineProperties(scratchDir, findings);
    let mutations = [];
    if (PROOF_MODE) {
      mutations = await runProofMutations(scratchDir);
      // Re-verify baseline after all mutations
      await runBaselineProperties(scratchDir, null);
    }

    const evidenceCheck = checkEvidenceDoc();
    if (!evidenceCheck.ok) {
      throw new Error(evidenceCheck.reason);
    }

    const finalStatus = findings.length > 0 ? 'passed_with_findings' : 'passed';
    process.stderr.write(
      `[check] java=${javaLine} tlc=${tlcRecovery.tlcVersion} ` +
      `Recovery=${tlcRecovery.generated}/${tlcRecovery.distinct}(d=${tlcRecovery.depth},violated=${tlcRecovery.violatedInvariant ?? 'none'}) ` +
      `Delivery=${tlcDelivery.generated}/${tlcDelivery.distinct}(d=${tlcDelivery.depth}) ` +
      `proof=${PROOF_MODE} mutations=${mutations.length} findings=${findings.length}\n`,
    );

    const output = {
      group: GROUP,
      syncCommit: SYNC_COMMIT,
      java: javaLine,
      node: process.version,
      tlc: {
        version: tlcRecovery.tlcVersion,
        Recovery: {
          generated: tlcRecovery.generated,
          distinct: tlcRecovery.distinct,
          depth: tlcRecovery.depth,
          duration: tlcRecovery.duration,
          exitCode: tlcRecovery.exitCode,
          violatedInvariant: tlcRecovery.violatedInvariant,
          shortestTrace: tlcRecovery.shortestTrace,
        },
        Delivery: {
          generated: tlcDelivery.generated,
          distinct: tlcDelivery.distinct,
          depth: tlcDelivery.depth,
          duration: tlcDelivery.duration,
          exitCode: tlcDelivery.exitCode,
        },
      },
      properties,
      mutations,
      findings,
      status: finalStatus,
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`[check] FAILED: ${err?.stack ?? err}\n`);
    const output = {
      group: GROUP,
      syncCommit: SYNC_COMMIT,
      properties: {},
      mutations: [],
      findings,
      status: 'failed',
      error: String(err?.message ?? err),
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    process.exitCode = 1;
  } finally {
    removeScratchDir(scratchDir);
  }
}

await main();
