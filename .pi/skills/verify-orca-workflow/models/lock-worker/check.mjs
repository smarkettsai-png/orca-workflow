import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GROUP = 'lock-worker';
const SYNC_COMMIT = 'a88ea38bd56e2e12603a437610cfd7d25d053d94';
const PROOF_MODE = process.argv.includes('--proof');
const REPO_ROOT = process.cwd();
const MODEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const TLA_JAR = process.env.TLA2TOOLS_JAR ||
  path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar');
const SCRATCH_BASE = path.join(os.homedir(), '.pi', 'tmp');

const EXPECTED_IDS = [
  'V03.1', 'V03.2', 'V03.3', 'V03.4', 'V03.5', 'V03.6',
  'V04.1', 'V04.2', 'V04.3', 'V04.4', 'V04.5', 'V04.6',
];

const FAKE_ORCA_SOURCE = `
import fs from 'node:fs';

const [, , rulesPath, callsPath, ...argv] = process.argv;
const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
fs.appendFileSync(callsPath, JSON.stringify({ argv, time: new Date().toISOString() }) + '\\n', 'utf8');

const statePath = rulesPath + '.state.json';
const used = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};

function matches(rule, index) {
  if (rule.once && used[index]) return false;
  if (Array.isArray(rule.match)) {
    if (argv.length < rule.match.length) return false;
    for (let i = 0; i < rule.match.length; i += 1) {
      if (argv[i] !== rule.match[i]) return false;
    }
  }
  if (Array.isArray(rule.matchContains)) {
    for (const token of rule.matchContains) {
      if (!argv.includes(token)) return false;
    }
  }
  return true;
}

const hitIndex = rules.findIndex((rule, i) => matches(rule, i));
if (hitIndex === -1) {
  if (argv[0] === 'orchestration' && argv[1] === 'check') {
    process.stdout.write(JSON.stringify({ ok: true, result: { messages: [] } }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unmatched', message: argv.join(' ') } }));
  process.exit(1);
}

const rule = rules[hitIndex];
if (rule.once) {
  used[hitIndex] = true;
  fs.writeFileSync(statePath, JSON.stringify(used), 'utf8');
}
if (rule.mutateFile) {
  const { target, patch } = rule.mutateFile;
  const current = JSON.parse(fs.readFileSync(target, 'utf8'));
  const next = { ...current, ...patch };
  if (patch.steps && current.steps) {
    next.steps = { ...current.steps };
    for (const [k, v] of Object.entries(patch.steps)) {
      next.steps[k] = { ...current.steps[k], ...v };
    }
  }
  fs.writeFileSync(target, JSON.stringify(next), 'utf8');
}
if (rule.delayMs > 0) {
  await new Promise((r) => setTimeout(r, rule.delayMs));
}
if (rule.stderr) process.stderr.write(rule.stderr);
if (rule.stdout !== undefined) {
  process.stdout.write(typeof rule.stdout === 'string' ? rule.stdout : JSON.stringify(rule.stdout));
}
process.exit(rule.exitCode ?? 0);
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function getToolVersions() {
  const javaOut = spawnSync('java', ['-version'], { encoding: 'utf8' });
  const javaLine = `${javaOut.stderr ?? ''}\n${javaOut.stdout ?? ''}`.trim().split(/\r?\n/)[0] ?? 'unknown';
  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return {
    node: process.version,
    java: javaLine,
    tlc: 'TLC 2.19',
    gitHead: gitHead.status === 0 ? gitHead.stdout.trim() : null,
  };
}

function runTlcModel(scratchDir, moduleName, cfgName, tlaName) {
  const metaDir = path.join(scratchDir, `tlc-meta-${moduleName}`);
  fs.mkdirSync(metaDir, { recursive: true });
  const args = [
    '-XX:+UseParallelGC',
    '-cp', TLA_JAR,
    'tlc2.TLC',
    '-workers', '1',
    '-metadir', metaDir,
    '-config', cfgName,
    tlaName,
  ];
  const res = spawnSync('java', args, { cwd: MODEL_DIR, encoding: 'utf8', timeout: 120000 });
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const tlcVersionMatch = output.match(/TLC2 Version ([^\r\n]+)/);
  const statesMatch = output.match(/(\d[\d,]*) states generated, (\d[\d,]*) distinct states found, (\d[\d,]*) states left on queue\./);
  const depthMatch = output.match(/The depth of the complete state graph search is (\d+)\./);
  const completedOk = output.includes('Model checking completed. No error has been found.');
  const deadlock = output.includes('Error: Deadlock reached.');
  const invariantErr = output.match(/Error: Invariant (\S+) is violated\./);
  const temporalErr = output.includes('Error: Temporal properties were violated.');
  return {
    module: moduleName,
    exitCode: res.status,
    tlcVersion: tlcVersionMatch ? tlcVersionMatch[1] : 'unknown',
    ok: res.status === 0 && completedOk,
    statesGenerated: statesMatch ? Number(statesMatch[1].replace(/,/g, '')) : null,
    distinctStates: statesMatch ? Number(statesMatch[2].replace(/,/g, '')) : null,
    queueLeft: statesMatch ? Number(statesMatch[3].replace(/,/g, '')) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
    deadlock,
    violatedInvariant: invariantErr ? invariantErr[1] : null,
    temporalViolated: temporalErr,
    errorSnippet: res.status === 0 && completedOk ? null : output.slice(0, 1200),
  };
}

async function loadApi(srcRoot) {
  const imp = (rel) => import(`${pathToFileURL(path.join(srcRoot, rel)).href}?v=${crypto.randomBytes(4).toString('hex')}`);
  const [writeLock, paths, windowMod, coordinator, storeMod, planMod] = await Promise.all([
    imp('store/write-lock.js'),
    imp('plan/paths.js'),
    imp('coordinator/window.js'),
    imp('coordinator/run.js'),
    imp('store/store.js'),
    imp('plan/validate.js'),
  ]);
  return {
    createWriteLockManager: writeLock.createWriteLockManager,
    absolutePathsOverlap: paths.absolutePathsOverlap,
    verifyWorkerIdentity: windowMod.verifyWorkerIdentity,
    isWorkerProvenEnded: windowMod.isWorkerProvenEnded,
    canReleaseRetainedWorker: windowMod.canReleaseRetainedWorker,
    proveWorkerEnded: windowMod.proveWorkerEnded,
    deriveWindowState: windowMod.deriveWindowState,
    runCoordinator: coordinator.runCoordinator,
    createStore: storeMod.createStore,
    validatePlan: planMod.validatePlan,
    writeLockUrl: pathToFileURL(path.join(srcRoot, 'store/write-lock.js')).href,
  };
}

function makeSandbox(baseDir, label) {
  const home = fs.mkdtempSync(path.join(baseDir, `${label}-`));
  const ws = path.join(home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const fakeOrcaPath = path.join(home, 'fake-orca.mjs');
  fs.writeFileSync(fakeOrcaPath, FAKE_ORCA_SOURCE, 'utf8');
  return {
    home,
    ws,
    fakeOrcaPath,
    makeOrca(rules, terminal = 'term_coord') {
      const id = crypto.randomBytes(4).toString('hex');
      const rulesPath = path.join(home, `rules-${id}.json`);
      const callsPath = path.join(home, `calls-${id}.jsonl`);
      fs.writeFileSync(rulesPath, JSON.stringify(rules), 'utf8');
      fs.writeFileSync(callsPath, '', 'utf8');
      return {
        env: {
          ...process.env,
          ORCA_TERMINAL_HANDLE: terminal,
          ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([process.execPath, fakeOrcaPath, rulesPath, callsPath]),
        },
        calls() {
          const raw = fs.readFileSync(callsPath, 'utf8').trim();
          return raw ? raw.split('\n').map((line) => JSON.parse(line)) : [];
        },
      };
    },
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function wfId(prefix) {
  const ts = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const rnd = crypto.randomBytes(6).toString('hex');
  return `${ts}-${prefix}-${rnd}`;
}

function initWorkflow(api, home, ws, planInput, prefix = '0000') {
  const validated = api.validatePlan(planInput);
  assert.equal(validated.ok, true, `Plan validation failed: ${JSON.stringify(validated.diagnostics)}`);
  const store = api.createStore(home);
  const workflowId = wfId(prefix);
  store.initWorkflow(workflowId, {
    plan: validated.plan,
    source: {
      submittedAt: new Date().toISOString(),
      workspaceRoot: ws,
      submitterTerminal: 'term_sub',
      host: 'cli',
      origin: null,
    },
  });
  store.appendEvent(workflowId, { type: 'submitted', payload: { host: 'cli' } });
  const steps = {};
  for (const step of validated.plan.steps) {
    steps[step.id] = {
      status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null,
      reason: null, verdict: null, summary: null, evidence: [], checks: [], specFile: null,
      startedAt: null, endedAt: null, lastActivityAt: null, stalled: false, question: null,
      window: 'unknown', attempts: [],
    };
  }
  store.writeSnapshot(workflowId, {
    status: 'starting', startedAt: new Date().toISOString(), runId: null,
    coordinatorTerminal: null, paused: false, steps,
  });
  return { store, workflowId };
}

function simpleWritePlan(paths = ['src/target.js'], extra = {}) {
  return {
    version: 1,
    steps: [{
      id: 'edit',
      agent: 'antigravity',
      task: 'Update target.',
      access: 'write',
      paths,
      accept: 'review',
      ...extra,
    }],
  };
}

function agyGatedPlan(paths = ['src/target.js']) {
  const gateCmd = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
  return simpleWritePlan(paths, { accept: 'report', gate: { command: gateCmd } });
}

function bindRules(runId) {
  return [
    { match: ['orchestration', 'run-create'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
    { match: ['orchestration', 'run-current'], stdout: { ok: true, result: { runId } }, exitCode: 0 },
  ];
}

function startRule(runId, dispatchId, taskId, extra = {}) {
  return {
    match: ['orchestration', 'worker-start'],
    once: true,
    stdout: {
      ok: true,
      result: {
        runId,
        dispatchId,
        taskId,
        state: 'running',
        agent: 'antigravity',
        mode: 'terminal',
        terminal: `term_${dispatchId}`,
        workspace: 'ws::1',
        ...extra,
      },
    },
    exitCode: 0,
  };
}

function doneMsg(id, runId, dispatchId, taskId) {
  const body = JSON.stringify({
    summary: 'Done',
    evidence: ['src/target.js:1'],
    checks: [],
    blockers: [],
  });
  return {
    id,
    type: 'worker_done',
    runId,
    from: dispatchId,
    body,
    payload: { dispatchId, taskId, runId, outcome: 'succeeded' },
  };
}

function baseWorkerShow(overrides = {}) {
  return {
    dispatchId: 'ctx_w1',
    taskId: 'task_w1',
    runId: 'run_w1',
    terminal: 'term_w1',
    workspace: 'ws::1',
    state: 'failed',
    liveness: 'exited',
    terminalState: 'retained',
    owned: true,
    retained: true,
    keptOpen: true,
    observation: { exactWorker: true },
    ...overrides,
  };
}

function seedFailedHolder(api, sandbox, plan, {
  dispatchId = 'ctx_w1',
  taskId = 'task_w1',
  runId = 'run_w1',
  terminal = 'term_w1',
  window = 'retained',
  paths = ['src/target.js'],
  attempt = 1,
  withOwner = false,
  keptOpenEvents = [],
  dispatchedKeptOpen = true,
} = {}) {
  const locks = api.createWriteLockManager(sandbox.home);
  const prev = initWorkflow(api, sandbox.home, sandbox.ws, plan, '0001');
  locks.acquire({
    workflowId: prev.workflowId,
    stepId: 'edit',
    attempt,
    dispatchId,
    workspaceRoot: sandbox.ws,
    paths,
    owner: 'old-coord',
  });
  prev.store.appendEvent(prev.workflowId, { type: 'run_bound', runId, payload: { runId } });
  if (dispatchedKeptOpen) {
    prev.store.appendEvent(prev.workflowId, {
      type: 'dispatched', runId, stepId: 'edit', attempt: 1, taskId, dispatchId, agent: 'antigravity',
      payload: { dispatchId, taskId, terminal, keptOpen: true },
    });
  }
  for (const ev of keptOpenEvents) {
    prev.store.appendEvent(prev.workflowId, ev);
  }
  prev.store.appendEvent(prev.workflowId, { type: 'settled', runId, payload: { status: 'failed', version: 1 } });
  const snap = prev.store.writeSnapshot(prev.workflowId, {
    status: 'failed',
    runId,
    coordinatorTerminal: 'term_old',
    paused: false,
    steps: {
      edit: {
        status: 'failed', attempt, dispatchId, taskId, terminal,
        window, lockHeld: true, attempts: [],
      },
    },
  });
  if (withOwner) {
    prev.store.acquireOwnership(prev.workflowId, { owner: 'live-coord', pid: process.pid });
  }
  const snapPath = path.join(sandbox.home, 'workflows', prev.workflowId, 'snapshot.json');
  return { ...prev, locks, snap, snapPath };
}

async function runConcurrentAcquireRace(writeLockUrl, home, ws) {
  const code = `
    import { createWriteLockManager } from ${JSON.stringify(writeLockUrl)};
    const [home, ws, wf] = process.argv.slice(1);
    const locks = createWriteLockManager(home, { mutexTimeoutMs: 3000 });
    const res = locks.acquire({
      workflowId: wf, stepId: 'edit', attempt: 1, workspaceRoot: ws, paths: ['src/target.js'], owner: wf,
    });
    process.stdout.write(JSON.stringify(res));
  `;
  const runChild = (wf) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, home, ws, wf], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('close', (status) => {
      if (status !== 0) return reject(new Error(`Child ${wf} exited ${status}: ${err}`));
      resolve(JSON.parse(out));
    });
  });
  return Promise.all([runChild('wf-race-a'), runChild('wf-race-b')]);
}

const PROPERTY_SPECS = [
  {
    id: 'V03.1',
    title: 'Exclusive overlapping writers',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-1');
      try {
        const locks = api.createWriteLockManager(sb.home);
        const r1 = locks.acquire({ workflowId: 'wf-1', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['src/target.js'], owner: 'c1' });
        assert.equal(r1.ok, true, 'V03.1: first writer must acquire lock');
        const r2 = locks.acquire({ workflowId: 'wf-2', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['src/target.js'], owner: 'c2' });
        assert.equal(r2.ok, false, 'V03.1: second overlapping writer must be refused');
        assert.equal(r2.holder?.workflowId, 'wf-1', 'V03.1: conflict must report wf-1 as holder');
        locks.release({ workflowId: 'wf-1', stepId: 'edit', workspaceRoot: sb.ws });

        const [a, b] = await runConcurrentAcquireRace(api.writeLockUrl, sb.home, sb.ws);
        const winners = [a, b].filter((r) => r.ok === true).length;
        assert.equal(winners, 1, `V03.1: concurrent acquire must admit exactly 1 winner, got ${winners}`);
        return { detail: 'exact overlap denied and 2-process concurrent race yielded 1 winner' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'plan/paths.js',
      target: '  if (normA === normB) {\n    return true;\n  }',
      replacement: '  if (normA === normB) {\n    return false;\n  }',
      description: 'absolutePathsOverlap returns false for identical normalized paths',
    },
  },
  {
    id: 'V03.2',
    title: 'Ancestor/descendant conflict',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-2');
      try {
        const locks = api.createWriteLockManager(sb.home);
        const win1 = locks.acquire({ workflowId: 'wf-anc', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['src'], platform: 'win32' });
        assert.equal(win1.ok, true, 'V03.2: ancestor win32 lock should acquire');
        const winDesc = locks.acquire({ workflowId: 'wf-desc', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['SRC/nested/file.js'], platform: 'win32' });
        assert.equal(winDesc.ok, false, 'V03.2: win32 descendant path must conflict with ancestor lock');
        const winOther = locks.acquire({ workflowId: 'wf-other', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['docs/readme.md'], platform: 'win32' });
        assert.equal(winOther.ok, true, 'V03.2: non-overlapping sibling path must acquire');
        locks.release({ workflowId: 'wf-anc', stepId: 'edit', workspaceRoot: sb.ws, platform: 'win32' });

        const nix1 = locks.acquire({ workflowId: 'wf-p1', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['src'], platform: 'linux' });
        assert.equal(nix1.ok, true, 'V03.2: ancestor linux lock should acquire');
        const nixDesc = locks.acquire({ workflowId: 'wf-p2', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['src/sub/a.js'], platform: 'linux' });
        assert.equal(nixDesc.ok, false, 'V03.2: linux descendant path must conflict with ancestor lock');
        const nixCase = locks.acquire({ workflowId: 'wf-p3', stepId: 'edit', attempt: 1, workspaceRoot: sb.ws, paths: ['SRC/sub/a.js'], platform: 'linux' });
        assert.equal(nixCase.ok, true, 'V03.2: linux different-case path must not conflict');
        return { detail: 'win32 case-insensitive and linux case-sensitive ancestor/descendant conflicts enforced' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'plan/paths.js',
      target: '  return normA.startsWith(bPrefix) || normB.startsWith(aPrefix);',
      replacement: '  return false;',
      description: 'absolutePathsOverlap ignores ancestor/descendant prefix containment',
    },
  },
  {
    id: 'V03.3',
    title: 'Non-owner cannot unlock',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-3');
      try {
        const holder = seedFailedHolder(api, sb, simpleWritePlan(), { window: 'released', withOwner: true, dispatchedKeptOpen: false });
        assert.throws(
          () => holder.store.acquireOwnership(holder.workflowId, { owner: 'intruder-coord', pid: process.pid }),
          'V03.3: acquireOwnership must reject non-owner while owner.json is held',
        );
        const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
        const orca = sb.makeOrca([
          ...bindRules('run_v03_3'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ terminalState: 'released', keptOpen: false, retained: false }) } },
        ]);
        const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
        await waitFor(() => next.store.readSnapshot(next.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'V03.3 waiting on live-owned holder');
        const stillHeld = holder.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === holder.workflowId);
        next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_v03_3', action: 'stop', params: {} });
        await running;
        assert.equal(stillHeld, true, 'V03.3: coordinator must not reclaim/unlock lock while holder ownership is held');
        return { detail: 'coordinator refused reclaim when holder owner.json is active' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'store/store.js',
      target: '      writeExclusiveFile(\n        ownerPath,\n        serializeJson(record, \'ownership\'),\n        \'OWNERSHIP_HELD\',\n        `Ownership for workflow "${id}" is already held.`,\n      );',
      replacement: '      writeFileAtomic(ownerPath, serializeJson(record, \'ownership\'));',
      description: 'acquireOwnership overwrites existing owner.json instead of failing closed',
    },
  },
  {
    id: 'V03.4',
    title: 'No reclaim while worker live',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-4');
      try {
        for (const liveness of ['alive', 'unverifiable']) {
          const holder = seedFailedHolder(api, sb, agyGatedPlan(), { dispatchId: `ctx_${liveness}`, taskId: `task_${liveness}`, runId: `run_${liveness}` });
          const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
          const orca = sb.makeOrca([
            ...bindRules(`run_v03_4_${liveness}`),
            { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: `ctx_${liveness}`, taskId: `task_${liveness}`, runId: `run_${liveness}`, liveness }) } },
          ]);
          const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
          await waitFor(
            () => next.store.readSnapshot(next.workflowId)?.steps?.edit?.reason?.includes('write lock') ||
              orca.calls().some((c) => c.argv[1] === 'worker-start'),
            `V03.4 decision for ${liveness}`,
          );
          const stillHeld = holder.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === holder.workflowId);
          const started = orca.calls().some((c) => c.argv[1] === 'worker-start');
          next.store.appendControlRequest(next.workflowId, { requestId: `req_stop_${liveness}`, action: 'stop', params: {} });
          await running;
          assert.equal(stillHeld, true, `V03.4: lock must stay held while worker liveness is ${liveness}`);
          assert.equal(started, false, `V03.4: waiting writer must not start while worker liveness is ${liveness}`);
          holder.locks.release({ workflowId: holder.workflowId, stepId: 'edit', workspaceRoot: sb.ws });
        }
        return { detail: 'reclaim refused for both alive and unverifiable holder workers' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: '      if (!proof.ended && !proof.releasableRetained) {\n        return false;\n      }',
      replacement: '      if (false) {\n        return false;\n      }',
      description: 'reclaimStoppedWriter ignores failed proveWorkerEnded check',
    },
  },
  {
    id: 'V03.5',
    title: 'Stale release cannot unlock new owner',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-5');
      try {
        const holder = seedFailedHolder(api, sb, simpleWritePlan(), { window: 'released', dispatchedKeptOpen: false });
        const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
        const orca = sb.makeOrca([
          ...bindRules('run_v03_5'),
          {
            match: ['orchestration', 'worker-show'],
            once: true,
            mutateFile: {
              target: holder.snapPath,
              patch: {
                lastSeq: (holder.snap.lastSeq ?? 0) + 1,
                steps: { edit: { attempt: 2, dispatchId: 'ctx_new_attempt', status: 'failed' } },
              },
            },
            stdout: { ok: true, result: baseWorkerShow({ terminalState: 'released', keptOpen: false, retained: false }) },
          },
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ terminalState: 'released', keptOpen: false, retained: false }) } },
        ]);
        const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
        await waitFor(() => orca.calls().some((c) => c.argv[1] === 'worker-show'), 'V03.5 proof called');
        await sleep(120);
        const stillHeld = holder.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === holder.workflowId);
        next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_v03_5', action: 'stop', params: {} });
        await running;
        assert.equal(stillHeld, true, 'V03.5: stale reclaim proof must not unlock after snapshot/attempt/dispatch changed');
        return { detail: 'reclaim aborted cleanly when snapshot lastSeq/attempt/dispatchId changed mid-proof' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: '            latest.lastSeq !== snapshot.lastSeq || latestWriter?.dispatchId !== holder.dispatchId ||\n            latestWriter?.attempt !== holder.attempt) {',
      replacement: '            false) {',
      description: 'reclaimStoppedWriter skips stale snapshot lastSeq/dispatchId/attempt check',
    },
  },
  {
    id: 'V03.6',
    title: 'Eventual acquisition by waiting writer',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v03-6');
      try {
        const holder = seedFailedHolder(api, sb, simpleWritePlan(), { window: 'released', dispatchedKeptOpen: false });
        const next = initWorkflow(api, sb.home, sb.ws, agyGatedPlan(), '0002');
        const orca = sb.makeOrca([
          ...bindRules('run_v03_6'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ terminalState: 'released', keptOpen: false, retained: false }) } },
          startRule('run_v03_6', 'ctx_next', 'task_next'),
          { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMsg('msg_v03_6', 'run_v03_6', 'ctx_next', 'task_next')] } } },
        ]);
        let settled = false;
        const outPromise = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env })
          .then((res) => { settled = true; return res; });
        const deadline = Date.now() + 2500;
        while (!settled && Date.now() < deadline) {
          await sleep(25);
        }
        if (!settled) {
          next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_v03_6', action: 'stop', params: {} });
        }
        const out = await outPromise;
        assert.equal(out.status, 'succeeded', 'V03.6: waiting writer must reclaim stopped holder, acquire, and succeed');
        assert.equal(holder.locks.list({ workspaceRoot: sb.ws }).length, 0, 'V03.6: no locks should remain after completion');
        return { detail: 'waiting writer reclaimed safe stopped holder and succeeded' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: '                if (await reclaimStoppedWriter(lockRes.holder)) {\n                  continue;\n                }',
      replacement: '                if (false) {\n                  continue;\n                }',
      description: 'dispatchReadySteps never invokes reclaimStoppedWriter for blocked writer',
    },
  },
  {
    id: 'V04.1',
    title: 'Identity match required',
    async check(api) {
      const step = { dispatchId: 'ctx_1', taskId: 'task_1', terminal: 'term_1' };
      const good = { dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_1', terminal: 'term_1', liveness: 'exited', terminalState: 'released', owned: true, observation: { exactWorker: true } };
      assert.equal(api.verifyWorkerIdentity(good, step, 'run_1'), true, 'V04.1: exact identity must match');
      for (const [label, override] of [
        ['runId mismatch', { runId: 'run_other' }],
        ['taskId mismatch', { taskId: 'task_other' }],
        ['dispatchId mismatch', { dispatchId: 'ctx_other' }],
        ['terminal mismatch', { terminal: 'term_other' }],
      ]) {
        assert.equal(api.verifyWorkerIdentity({ ...good, ...override }, step, 'run_1'), false, `V04.1: ${label} must fail`);
        const fakeOrca = { workerShow: async () => ({ ...good, ...override }) };
        const proof = await api.proveWorkerEnded(fakeOrca, step, 'run_1', { allowReleaseRetained: true });
        assert.equal(proof.ended, false, `V04.1: proveWorkerEnded must reject ${label}`);
        assert.equal(proof.releasableRetained, false, `V04.1: releasableRetained must be false on ${label}`);
      }
      return { detail: 'runId, taskId, dispatchId, and terminal mismatches all rejected' };
    },
    mutation: {
      file: 'coordinator/window.js',
      target: '    show.taskId === step.taskId && show.runId === runId &&',
      replacement: '    show.taskId === step.taskId && true &&',
      description: 'verifyWorkerIdentity skips runId comparison',
    },
  },
  {
    id: 'V04.2',
    title: 'Live or uncertain never proven ended',
    async check(api) {
      const base = baseWorkerShow({ keptOpen: false, retained: false, terminalState: 'released' });
      for (const liveness of ['alive', 'running', 'live', 'unverifiable', 'unknown']) {
        assert.equal(api.isWorkerProvenEnded({ ...base, liveness }), false, `V04.2: liveness=${liveness} must never be proven ended even with terminalState=released`);
      }
      for (const termState of ['open', 'active', 'running', 'ready', 'not_requested', 'retained', 'kept_open']) {
        assert.equal(api.isWorkerProvenEnded({ ...base, liveness: 'exited', terminalState: termState }), false, `V04.2: terminalState=${termState} must never be proven ended`);
      }
      assert.equal(api.isWorkerProvenEnded({ ...base, liveness: 'exited', keptOpen: true }), false, 'V04.2: keptOpen=true must never be proven ended');
      assert.equal(api.isWorkerProvenEnded({ ...base, liveness: 'exited', window: 'open' }), false, 'V04.2: window=open must never be proven ended');
      assert.equal(api.isWorkerProvenEnded({ ...base, liveness: 'exited', window: 'retained' }), false, 'V04.2: window=retained must never be proven ended');
      return { detail: 'all live, unverifiable, unknown, open, and retained combinations rejected' };
    },
    mutation: {
      file: 'coordinator/window.js',
      target: "    LIVE_LIVENESS_STATES.has(liveness) || liveness === 'unverifiable' || liveness === 'unknown' ||",
      replacement: '    false ||',
      description: 'isWorkerProvenEnded drops live/unverifiable/unknown liveness veto',
    },
  },
  {
    id: 'V04.3',
    title: 'No borrowed or unowned auto-release',
    async check(api, scratch) {
      const base = baseWorkerShow();
      for (const [label, override] of [
        ['owned:false', { owned: false }],
        ['borrowed:true', { borrowed: true }],
        ['ownership_transferred', { reason: 'ownership_transferred' }],
        ['exactWorker:false', { observation: { exactWorker: false } }],
      ]) {
        assert.equal(api.canReleaseRetainedWorker({ ...base, ...override }), false, `V04.3: ${label} must not be auto-releasable`);
      }
      const sb = makeSandbox(scratch, 'v04-3');
      try {
        const holder = seedFailedHolder(api, sb, agyGatedPlan());
        const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
        const orca = sb.makeOrca([
          ...bindRules('run_v04_3'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ borrowed: true, owned: false }) } },
        ]);
        const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
        await waitFor(() => next.store.readSnapshot(next.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'V04.3 blocked on borrowed worker');
        const releaseCalled = orca.calls().some((c) => c.argv[1] === 'worker-release');
        const stillHeld = holder.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === holder.workflowId);
        next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_v04_3', action: 'stop', params: {} });
        await running;
        assert.equal(releaseCalled, false, 'V04.3: coordinator must never call worker-release on borrowed/unowned worker');
        assert.equal(stillHeld, true, 'V04.3: lock must stay held for borrowed/unowned worker');
        return { detail: 'borrowed, unowned, ownership_transferred, and inexact workers blocked from auto-release' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/window.js',
      target: '    workerInfo.owned === false ||\n    workerInfo.borrowed === true ||',
      replacement: '    false ||',
      description: 'hasOwnershipVeto ignores owned=false and borrowed=true flags',
    },
  },
  {
    id: 'V04.4',
    title: 'Respect window_kept_open',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v04-4');
      try {
        const holder = seedFailedHolder(api, sb, agyGatedPlan(), {
          keptOpenEvents: [{ type: 'window_kept_open', runId: 'run_w1', stepId: 'edit', dispatchId: 'ctx_w1', payload: { reason: 'user' } }],
        });
        const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
        const orca = sb.makeOrca([
          ...bindRules('run_v04_4'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow() } },
        ]);
        const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
        await waitFor(() => next.store.readSnapshot(next.workflowId)?.steps?.edit?.reason?.includes('write lock'), 'V04.4 blocked on window_kept_open');
        const releaseCalled = orca.calls().some((c) => c.argv[1] === 'worker-release');
        const stillHeld = holder.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === holder.workflowId);
        next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_v04_4', action: 'stop', params: {} });
        await running;
        assert.equal(releaseCalled, false, 'V04.4: window_kept_open must prevent auto-release');
        assert.equal(stillHeld, true, 'V04.4: lock must stay held when window_kept_open is recorded');
        return { detail: 'direct window_kept_open prevented worker-release and unlock' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: "        if (ev.type === 'window_kept_open' && (ev.stepId === stepId || (!ev.stepId && evDispatch))) {",
      replacement: "        if (false && ev.type === 'window_kept_open' && (ev.stepId === stepId || (!ev.stepId && evDispatch))) {",
      description: 'isWorkflowRetainedDispatch ignores window_kept_open events',
    },
  },
  {
    id: 'V04.5',
    title: 'No unlock before required release succeeds',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v04-5');
      try {
        // Subcase A: worker-release refuses (state: 'retained') -> lock must stay held.
        const h1 = seedFailedHolder(api, sb, agyGatedPlan(), { dispatchId: 'ctx_refuse', taskId: 'task_refuse', runId: 'run_refuse' });
        const n1 = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0002');
        const o1 = sb.makeOrca([
          ...bindRules('run_v04_5a'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_refuse', taskId: 'task_refuse', runId: 'run_refuse' }) } },
          { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_refuse', state: 'retained', processAction: 'none', archive: 'none', reason: 'operator_kept_open' } } },
        ]);
        const r1 = api.runCoordinator({ workflowId: n1.workflowId, home: sb.home, env: o1.env });
        await waitFor(() => o1.calls().some((c) => c.argv[1] === 'worker-release'), 'V04.5a worker-release called');
        await sleep(80);
        const heldA = h1.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === h1.workflowId);
        n1.store.appendControlRequest(n1.workflowId, { requestId: 'req_stop_5a', action: 'stop', params: {} });
        await r1;
        assert.equal(heldA, true, 'V04.5: lock must stay held when worker-release returns state=retained');
        h1.locks.release({ workflowId: h1.workflowId, stepId: 'edit', workspaceRoot: sb.ws });

        // Subcase B: worker-release throws dispatch_gone and recheck sees alive -> lock must stay held.
        const h2 = seedFailedHolder(api, sb, agyGatedPlan(), { dispatchId: 'ctx_race_live', taskId: 'task_race_live', runId: 'run_race_live' });
        const n2 = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0003');
        const o2 = sb.makeOrca([
          ...bindRules('run_v04_5b'),
          { match: ['orchestration', 'worker-show'], once: true, stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_race_live', taskId: 'task_race_live', runId: 'run_race_live' }) } },
          { match: ['orchestration', 'worker-release'], stdout: { ok: false, error: { code: 'dispatch_gone', message: 'race' } }, exitCode: 1 },
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_race_live', taskId: 'task_race_live', runId: 'run_race_live', liveness: 'alive' }) } },
        ]);
        const r2 = api.runCoordinator({ workflowId: n2.workflowId, home: sb.home, env: o2.env });
        await waitFor(() => o2.calls().some((c) => c.argv[1] === 'worker-release'), 'V04.5b worker-release called');
        await sleep(80);
        const heldB = h2.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === h2.workflowId);
        n2.store.appendControlRequest(n2.workflowId, { requestId: 'req_stop_5b', action: 'stop', params: {} });
        await r2;
        assert.equal(heldB, true, 'V04.5: lock must stay held when release throws and recheck is alive');
        h2.locks.release({ workflowId: h2.workflowId, stepId: 'edit', workspaceRoot: sb.ws });

        // Subcase C: stop vs worker_done race with unproven stop -> lock stays held, status=unknown.
        const n3 = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0004');
        const o3 = sb.makeOrca([
          ...bindRules('run_v04_5c'),
          startRule('run_v04_5c', 'ctx_stop', 'task_stop'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_stop', taskId: 'task_stop', runId: 'run_v04_5c', terminal: 'term_ctx_stop', state: 'running', liveness: 'alive', terminalState: 'active', keptOpen: false, retained: false }) } },
          { match: ['orchestration', 'worker-stop'], stdout: { ok: true, result: { dispatchId: 'ctx_stop', state: 'running', processAction: 'none' } } },
        ]);
        const r3 = api.runCoordinator({ workflowId: n3.workflowId, home: sb.home, env: o3.env });
        await waitFor(() => o3.calls().some((c) => c.argv[1] === 'worker-start'), 'V04.5c started');
        n3.store.appendControlRequest(n3.workflowId, { requestId: 'req_stop_5c', action: 'stop', params: {} });
        const out3 = await r3;
        assert.equal(out3.status, 'unknown', 'V04.5: unproven stop must settle unknown');
        assert.equal(h2.locks.list({ workspaceRoot: sb.ws }).some((l) => l.workflowId === n3.workflowId), true, 'V04.5: unproven stop must keep lock held');
        return { detail: 'retained refusal, release-throw with live recheck, and unproven stop all kept lock held' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: '          if (!releaseResult.released) {\n            return false;\n          }',
      replacement: '          if (false) {\n            return false;\n          }',
      description: 'reclaimStoppedWriter unlocks even when releaseRetainedWorker returns released=false',
    },
  },
  {
    id: 'V04.6',
    title: 'Eventual cleanup of eligible retained workers',
    async check(api, scratch) {
      const sb = makeSandbox(scratch, 'v04-6');
      try {
        // Subcase A: normal release succeeds.
        const h1 = seedFailedHolder(api, sb, agyGatedPlan(), { dispatchId: 'ctx_rel_ok', taskId: 'task_rel_ok', runId: 'run_rel_ok' });
        const n1 = initWorkflow(api, sb.home, sb.ws, agyGatedPlan(), '0002');
        const o1 = sb.makeOrca([
          ...bindRules('run_v04_6a'),
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_rel_ok', taskId: 'task_rel_ok', runId: 'run_rel_ok' }) } },
          { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_rel_ok', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } } },
          startRule('run_v04_6a', 'ctx_n1', 'task_n1'),
          { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMsg('msg_v04_6a', 'run_v04_6a', 'ctx_n1', 'task_n1')] } } },
        ]);
        let settled1 = false;
        const p1 = api.runCoordinator({ workflowId: n1.workflowId, home: sb.home, env: o1.env })
          .then((res) => { settled1 = true; return res; });
        const d1 = Date.now() + 2500;
        while (!settled1 && Date.now() < d1) {
          await sleep(25);
        }
        if (!settled1) {
          n1.store.appendControlRequest(n1.workflowId, { requestId: 'req_stop_v04_6a', action: 'stop', params: {} });
        }
        const out1 = await p1;
        assert.equal(out1.status, 'succeeded', 'V04.6: eligible retained worker must be cleaned and next writer must succeed');
        assert.equal(h1.store.readSnapshot(h1.workflowId).steps.edit.lockHeld, false, 'V04.6: holder lockHeld must be cleared');
        assert.equal(h1.store.readSnapshot(h1.workflowId).steps.edit.window, 'released', 'V04.6: holder window must be marked released');
        assert.equal(h1.store.readEvents(h1.workflowId).events.some((e) => e.type === 'worker_released' && e.dispatchId === 'ctx_rel_ok'), true, 'V04.6: worker_released event must be persisted');

        // Subcase B: release race where worker-release throws dispatch_gone and recheck proves already released.
        const h2 = seedFailedHolder(api, sb, agyGatedPlan(), { dispatchId: 'ctx_rel_race', taskId: 'task_rel_race', runId: 'run_rel_race' });
        const n2 = initWorkflow(api, sb.home, sb.ws, agyGatedPlan(), '0003');
        const o2 = sb.makeOrca([
          ...bindRules('run_v04_6b'),
          { match: ['orchestration', 'worker-show'], once: true, stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_rel_race', taskId: 'task_rel_race', runId: 'run_rel_race' }) } },
          { match: ['orchestration', 'worker-release'], stdout: { ok: false, error: { code: 'dispatch_gone', message: 'gone' } }, exitCode: 1 },
          { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_rel_race', taskId: 'task_rel_race', runId: 'run_rel_race', terminalState: 'released', retained: false, keptOpen: false }) } },
          startRule('run_v04_6b', 'ctx_n2', 'task_n2'),
          { match: ['orchestration', 'check'], once: true, stdout: { ok: true, result: { messages: [doneMsg('msg_v04_6b', 'run_v04_6b', 'ctx_n2', 'task_n2')] } } },
        ]);
        let settled2 = false;
        const p2 = api.runCoordinator({ workflowId: n2.workflowId, home: sb.home, env: o2.env })
          .then((res) => { settled2 = true; return res; });
        const d2 = Date.now() + 2500;
        while (!settled2 && Date.now() < d2) {
          await sleep(25);
        }
        if (!settled2) {
          n2.store.appendControlRequest(n2.workflowId, { requestId: 'req_stop_v04_6b', action: 'stop', params: {} });
        }
        const out2 = await p2;
        assert.equal(out2.status, 'succeeded', 'V04.6: release race with confirmed released recheck must clean and unblock');
        assert.equal(h2.store.readSnapshot(h2.workflowId).steps.edit.lockHeld, false, 'V04.6: race-cleaned holder lockHeld must be cleared');
        return { detail: 'both direct worker-release and dispatch_gone+confirmed-released race cleaned retained worker and unblocked next writer' };
      } finally {
        sb.cleanup();
      }
    },
    mutation: {
      file: 'coordinator/run.js',
      target: '          const releaseResult = await releaseRetainedWorker(latestWriter, latest.runId);',
      replacement: "          const releaseResult = { released: false, window: 'retained' };",
      description: 'reclaimStoppedWriter skips releaseRetainedWorker for eligible retained worker',
    },
  },
];

async function probeBaselineFindings(api, scratch) {
  const findings = [];
  const sb = makeSandbox(scratch, 'findings');
  try {
    // FINDING-1 (V03.3): write-lock.js release() ignores owner
    const locks = api.createWriteLockManager(sb.home);
    locks.acquire({ workflowId: 'wf-f1', stepId: 'edit', attempt: 1, dispatchId: 'ctx_1', workspaceRoot: sb.ws, paths: ['src/a.js'], owner: 'owner-A' });
    const f1Res = locks.release({ workflowId: 'wf-f1', stepId: 'edit', workspaceRoot: sb.ws, owner: 'intruder-B' });
    if (f1Res.released === true) {
      findings.push({
        id: 'FINDING-V03.3-PRIMITIVE-OWNER',
        property: 'V03.3',
        severity: 'medium',
        location: 'src/store/write-lock.js:236-260',
        summary: 'writeLocks.release() / modifyHolder() ignores owner and unlinks a lock held by another owner.',
        counterexample: "acquire(owner='owner-A') -> release(owner='intruder-B') => { released: true }, lock deleted.",
        harm: 'Any caller knowing (workflowId, stepId, workspaceRoot) can bypass ownership and delete an active lock file.',
      });
    }

    // FINDING-2 (V03.5): write-lock.js release() ignores attempt/dispatchId fencing token
    locks.acquire({ workflowId: 'wf-f2', stepId: 'edit', attempt: 1, dispatchId: 'ctx_old', workspaceRoot: sb.ws, paths: ['src/b.js'], owner: 'owner-A' });
    locks.acquire({ workflowId: 'wf-f2', stepId: 'edit', attempt: 2, dispatchId: 'ctx_new', workspaceRoot: sb.ws, paths: ['src/b.js'], owner: 'owner-B' });
    const f2Res = locks.release({ workflowId: 'wf-f2', stepId: 'edit', workspaceRoot: sb.ws, attempt: 1, dispatchId: 'ctx_old', owner: 'owner-A' });
    if (f2Res.released === true) {
      findings.push({
        id: 'FINDING-V03.5-PRIMITIVE-FENCE',
        property: 'V03.5',
        severity: 'medium',
        location: 'src/store/write-lock.js:236-260; src/coordinator/run.js:595-599,1007-1022',
        summary: 'writeLocks.release() ignores attempt/dispatchId fencing tokens; releasePreIntentWriteLock also checks attempt/dispatchId outside the mutex.',
        counterexample: 'acquire(attempt=1,ctx_old) -> update/acquire(attempt=2,ctx_new) -> release(attempt=1,ctx_old) => { released: true }, new attempt lock deleted.',
        harm: 'A delayed/stale unlock targeting an earlier attempt on the same (workflowId, stepId) can delete the new attempt lock.',
      });
    }

    // FINDING-3 (V04.4): window_kept_open on ctx_1 does not propagate to follow_up gate_fix_dispatched ctx_2
    const holder = seedFailedHolder(api, sb, agyGatedPlan(), {
      dispatchId: 'ctx_fu_2',
      taskId: 'task_fu_2',
      runId: 'run_fu',
      attempt: 2,
      dispatchedKeptOpen: false,
      keptOpenEvents: [
        { type: 'dispatched', runId: 'run_fu', stepId: 'edit', attempt: 1, taskId: 'task_fu_1', dispatchId: 'ctx_fu_1', payload: { dispatchId: 'ctx_fu_1', taskId: 'task_fu_1', keptOpen: true } },
        { type: 'window_kept_open', runId: 'run_fu', stepId: 'edit', dispatchId: 'ctx_fu_1', payload: { reason: 'user' } },
        { type: 'gate_fix_dispatched', runId: 'run_fu', stepId: 'edit', attempt: 2, taskId: 'task_fu_2', dispatchId: 'ctx_fu_2', payload: { mode: 'follow_up', previousDispatchId: 'ctx_fu_1', keptOpen: false } },
      ],
    });
    const next = initWorkflow(api, sb.home, sb.ws, simpleWritePlan(), '0009');
    const orca = sb.makeOrca([
      ...bindRules('run_f3'),
      { match: ['orchestration', 'worker-show'], stdout: { ok: true, result: baseWorkerShow({ dispatchId: 'ctx_fu_2', taskId: 'task_fu_2', runId: 'run_fu' }) } },
      { match: ['orchestration', 'worker-release'], stdout: { ok: true, result: { dispatchId: 'ctx_fu_2', state: 'released', processAction: 'closed_agent_terminal', archive: 'none' } } },
    ]);
    const running = api.runCoordinator({ workflowId: next.workflowId, home: sb.home, env: orca.env });
    await waitFor(() => orca.calls().some((c) => c.argv[1] === 'worker-show'), 'finding-3 worker-show');
    await sleep(120);
    const releasedFollowUp = orca.calls().some((c) => c.argv[1] === 'worker-release');
    next.store.appendControlRequest(next.workflowId, { requestId: 'req_stop_f3', action: 'stop', params: {} });
    await running;
    if (releasedFollowUp) {
      findings.push({
        id: 'FINDING-V04.4-FOLLOWUP-KEPT-OPEN',
        property: 'V04.4',
        severity: 'medium',
        location: 'src/coordinator/run.js:457-484',
        summary: 'isWorkflowRetainedDispatch checks window_kept_open only against current dispatchId (or missing dispatchId), not previousDispatchId across follow_up gate_fix_dispatched.',
        counterexample: 'dispatched(ctx_fu_1, keptOpen:true) -> window_kept_open(ctx_fu_1) -> gate_fix_dispatched(follow_up, prev:ctx_fu_1, ctx_fu_2) -> fail => worker-release called on ctx_fu_2.',
        harm: 'An operator-kept-open retained window can be auto-released if a follow-up gate-fix dispatch later fails on the same window.',
      });
    }
    holder.locks.release({ workflowId: holder.workflowId, stepId: 'edit', workspaceRoot: sb.ws });
  } finally {
    sb.cleanup();
  }
  return findings;
}

async function runMutationProof(spec, scratch) {
  const copyRoot = path.join(scratch, `mut-${spec.id.replace('.', '_')}`);
  const copySrc = path.join(copyRoot, 'src');
  fs.cpSync(path.join(REPO_ROOT, 'src'), copySrc, { recursive: true });
  try {
    const targetPath = path.join(copySrc, spec.mutation.file);
    const source = fs.readFileSync(targetPath, 'utf8');
    const count = source.split(spec.mutation.target).length - 1;
    if (count !== 1) {
      return {
        id: spec.id,
        caught: false,
        reason: `Expected exactly 1 mutation anchor in ${spec.mutation.file}, found ${count}`,
      };
    }
    const mutated = source.replace(spec.mutation.target, spec.mutation.replacement);
    fs.writeFileSync(targetPath, mutated, 'utf8');

    // Verify clean syntax & ESM load (must NOT be caught by syntax/import failure)
    let api;
    try {
      api = await loadApi(copySrc);
    } catch (loadError) {
      return {
        id: spec.id,
        caught: false,
        reason: `Mutated module failed to import (syntax/load error): ${loadError.message}`,
      };
    }

    try {
      await spec.check(api, scratch);
      return {
        id: spec.id,
        caught: false,
        reason: `Mutation was NOT caught by ${spec.id} assertion`,
      };
    } catch (err) {
      const isPropertyAssertion = err instanceof assert.AssertionError &&
        String(err.message).includes(spec.id);
      if (!isPropertyAssertion) {
        return {
          id: spec.id,
          caught: false,
          reason: `Mutation threw unexpected non-property error: ${err?.name}: ${err?.message}`,
        };
      }
      return {
        id: spec.id,
        caught: true,
        file: spec.mutation.file,
        description: spec.mutation.description,
        assertionMessage: err.message,
      };
    }
  } finally {
    fs.rmSync(copyRoot, { recursive: true, force: true });
  }
}

function checkAcceptedCleanup(root, mutated = false) {
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern=releases real nested live settled retained workers',
    'test/coordinator-gate.test.js',
  ], { cwd: root, encoding: 'utf8', timeout: 60000 });
  const output = result.stdout ?? '';
  assert.equal(result.status, mutated ? 1 : 0, result.error?.message ?? (result.stderr || output.slice(-800)));
  if (mutated) {
    assert.match(output, /not ok \d+ - successful gated AGY acceptance releases real nested/);
    assert.match(output, /ERR_ASSERTION/);
    assert.match(output, /ctx_[\w-]+/);
  } else {
    assert.match(output, /# pass 1\b/);
  }
}

function proveAcceptedCleanup(scratch) {
  const root = path.join(scratch, 'accepted-cleanup');
  for (const name of ['package.json', 'src', 'test/helpers', 'test/fake-orca', 'test/fixtures', 'test/coordinator-gate.test.js']) {
    fs.cpSync(path.join(REPO_ROOT, name), path.join(root, name), { recursive: true });
  }
  checkAcceptedCleanup(root);
  const file = path.join(root, 'src', 'coordinator', 'run.js');
  const source = fs.readFileSync(file, 'utf8');
  const target = '        const options = { allowReleaseRetained: true, allowAcceptedSettledRetained };';
  assert.equal(source.split(target).length, 2);
  fs.writeFileSync(file, source.replace(target, '        const options = { allowReleaseRetained: true, allowAcceptedSettledRetained: false };'));
  checkAcceptedCleanup(root, true);
}

async function main() {
  if (!fs.existsSync(path.join(REPO_ROOT, 'src', 'store', 'write-lock.js'))) {
    throw new Error(`Must be invoked from repo root (missing src/store/write-lock.js in ${REPO_ROOT}).`);
  }
  if (!fs.existsSync(TLA_JAR)) {
    throw new Error(`tla2tools.jar not found at ${TLA_JAR} (set TLA2TOOLS_JAR or install under ~/.pi/tmp/tla-v1.7.4).`);
  }
  fs.mkdirSync(SCRATCH_BASE, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(SCRATCH_BASE, 'lock-worker-verify-'));
  const versions = getToolVersions();
  let verifierError = null;
  let tlcResults = [];
  let propertyResults = [];
  let mutationResults = [];
  let findings = [];

  try {
    // 1. Exhaustive TLC model checking (with deadlock & fairness)
    tlcResults = [
      runTlcModel(scratch, 'V03WriteLock', 'V03WriteLock.cfg', 'V03WriteLock.tla'),
      runTlcModel(scratch, 'V04WindowLifecycle', 'V04WindowLifecycle.cfg', 'V04WindowLifecycle.tla'),
    ];
    for (const r of tlcResults) {
      if (!r.ok) {
        verifierError = `TLC failed on ${r.module} (exit=${r.exitCode}, deadlock=${r.deadlock}, invariant=${r.violatedInvariant}, temporal=${r.temporalViolated})`;
      }
    }

    // 2. Real production JS verification (baseline)
    checkAcceptedCleanup(REPO_ROOT);
    if (PROOF_MODE) proveAcceptedCleanup(scratch);
    const baselineApi = await loadApi(path.join(REPO_ROOT, 'src'));
    for (const spec of PROPERTY_SPECS) {
      try {
        const res = await spec.check(baselineApi, scratch);
        propertyResults.push({ id: spec.id, title: spec.title, status: 'passed', detail: res.detail });
      } catch (err) {
        propertyResults.push({ id: spec.id, title: spec.title, status: 'failed', error: err.message });
        verifierError ??= `Baseline property ${spec.id} failed: ${err.message}`;
      }
    }

    // 3. Probe genuine baseline FINDINGS without weakening properties or modifying product
    findings = await probeBaselineFindings(baselineApi, scratch);

    // 4. --proof: single semantic mutation per property + baseline recheck
    if (PROOF_MODE) {
      for (const spec of PROPERTY_SPECS) {
        const m = await runMutationProof(spec, scratch);
        mutationResults.push(m);
        if (!m.caught) {
          verifierError ??= `Mutation proof missed for ${spec.id}: ${m.reason}`;
        }
      }
      // Recheck baseline after all mutations
      const recheckApi = await loadApi(path.join(REPO_ROOT, 'src'));
      for (const spec of PROPERTY_SPECS) {
        await spec.check(recheckApi, scratch);
      }
    }

    // 5. Evidence completeness guard
    const checkedIds = propertyResults.map((p) => p.id);
    for (const id of EXPECTED_IDS) {
      if (!checkedIds.includes(id)) {
        verifierError ??= `Missing property result for ${id}`;
      }
    }
    if (PROOF_MODE && mutationResults.length !== EXPECTED_IDS.length) {
      verifierError ??= `Expected ${EXPECTED_IDS.length} mutation proofs, got ${mutationResults.length}`;
    }
  } catch (err) {
    verifierError = err?.message ?? String(err);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  const output = {
    group: GROUP,
    syncCommit: SYNC_COMMIT,
    proofMode: PROOF_MODE,
    versions,
    tlc: tlcResults,
    properties: propertyResults,
    mutations: mutationResults,
    findings,
    status: verifierError ? 'failed' : (findings.length > 0 ? 'passed_with_findings' : 'passed'),
    ...(verifierError ? { error: verifierError } : {}),
  };

  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exit(verifierError ? 1 : 0);
}

await main();
