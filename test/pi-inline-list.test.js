import assert from 'node:assert/strict';
import test from 'node:test';
import { createInlineList } from '../src/pi/inline-list.js';
import { stripAnsi, visibleWidth } from '../src/pi/screen.js';
import { WORKER_ENDED_REASON } from '../src/coordinator/window.js';
import { createStore, newWorkflowId } from '../src/store/index.js';
import { makeTempHome } from './helpers/index.js';

const SESSION = 'sess_inline';
const DISPATCH = '11111111-2222-4333-8444-555555555555';

function step(id, title, dependsOn = []) {
  return {
    id, title, agent: 'antigravity', task: `${title}.`, access: 'read', accept: 'report',
    dependsOn, paths: [], requiredChecks: [],
  };
}

function samplePlan(title = 'Ship feature') {
  return {
    version: 1,
    title,
    maxParallel: 2,
    order: ['step_prep', 'step_impl', 'step_review'],
    steps: [
      step('step_review', 'Review changes', ['step_impl']),
      step('step_prep', 'Prepare context'),
      step('step_impl', 'Edit target file', ['step_prep']),
    ],
  };
}

function sampleSteps(impl = {}) {
  return {
    step_prep: { status: 'accepted', attempt: 1, dispatchId: 'ctx_prep1', taskId: 'task_prep1', terminal: 'term_prep1', window: 'recycled' },
    step_impl: { status: 'running', attempt: 1, dispatchId: DISPATCH, taskId: 'task_impl1', terminal: 'term_impl1', window: 'open', ...impl },
    step_review: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null },
  };
}

function setup(t, options = {}) {
  const temp = makeTempHome();
  t.after(() => temp.cleanup());
  const store = createStore(temp.home);
  const world = { store, clock: 1_000_000, notes: [], opened: [], switched: [], changes: 0, submitted: [] };
  world.write = (id, { status = 'running', steps = sampleSteps() } = {}) =>
    store.writeSnapshot(id, {
      status, runId: 'run_inline1', coordinatorTerminal: 'term_coord1', paused: false, steps,
      startedAt: new Date(990_000).toISOString(),
      ...(status === 'succeeded' ? { endedAt: new Date(1_000_000).toISOString() } : {}),
    });
  world.seed = ({ sessionId = SESSION, plan = samplePlan(), ...snapshot } = {}) => {
    const id = newWorkflowId();
    store.initWorkflow(id, {
      plan,
      source: {
        submittedAt: new Date().toISOString(), workspaceRoot: temp.home, submitterTerminal: null,
        host: 'pi', origin: { sessionId, sessionFile: null },
      },
    });
    world.write(id, snapshot);
    return id;
  };
  world.create = (extra = {}) => createInlineList({
    store,
    sessionId: SESSION,
    env: {},
    home: temp.home,
    getOrca: () => ({ terminalSwitch: async (params) => { world.switched.push(params); } }),
    onChange: () => { world.changes += 1; },
    notify: (message) => world.notes.push(message),
    openWorkflow: (id) => { world.opened.push(id); },
    openInspector: (id) => { world.opened.push(id); },
    now: () => world.clock,
    ...options,
    ...extra,
  });
  return world;
}

const focusedLines = (list, options = {}) => list.render(80, { focused: true, maxRows: 20, ...options });
const lineOf = (lines, title) => lines.findIndex((line) => line.includes(title));
const selectedLine = (list, options) => focusedLines(list, options).find((line) => line.startsWith('> '));

async function select(list, title) {
  for (let i = 0; i < 30 && !selectedLine(list).includes(title); i += 1) {
    await list.handleKey('down');
  }
  assert.ok(selectedLine(list).includes(title));
}

function receipt(world, id, outcome, reason = null) {
  const { requests } = world.store.readControlRequests(id);
  world.store.appendControlReceipt(id, { requestId: requests.at(-1).requestId, outcome, reason });
}

test('the strip shows one row per live workflow with dependency phase, progress and aligned elapsed time', (t) => {
  const world = setup(t);
  world.seed();
  world.seed({ sessionId: 'sess_other', plan: samplePlan('Other work') });
  world.seed({ status: 'succeeded', plan: samplePlan('Old work') });
  const list = world.create();
  assert.equal(list.hasLiveRows(), true);
  const rows = list.render(80);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^● Ship feature ▰{7}▱{13} 1\/3 agents · Stage 2 \(2\/3\) +10s\+$/);
  assert.equal(visibleWidth(rows[0]), 80);
  assert.doesNotMatch(rows[0], /step_|term_|Prepare context/);
  assert.equal(list.refresh(), false);
  world.clock += 1000;
  assert.equal(list.refresh(), true);
  assert.match(list.render(80)[0], /11s\+$/);
});

test('focused view lists other workflows once each, this session first', (t) => {
  const world = setup(t);
  world.seed({ status: 'succeeded', plan: samplePlan('Old work') });
  world.seed({ sessionId: 'sess_other', plan: samplePlan('Other work') });
  world.seed();
  const lines = focusedLines(world.create());
  assert.ok(lines[0].startsWith('> Ship feature'));
  assert.equal(lineOf(lines, 'Old work'), 4);
  assert.equal(lineOf(lines, 'Other work'), 5);
  assert.equal(lines.filter((line) => line.includes('Edit target file')).length, 1);
});

test('empty store has no passive output and a closable focused view', async (t) => {
  const list = setup(t).create();
  assert.equal(list.hasLiveRows(), false);
  assert.deepEqual(list.render(80), []);
  assert.deepEqual(focusedLines(list), ['No workflows.', 'Esc close']);
  assert.equal(await list.handleKey('enter'), undefined);
  assert.equal(await list.handleKey('escape'), 'close');
});

test('Enter jumps to the step tab and opens the management screen on a workflow row', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await list.handleKey('enter');
  assert.deepEqual(world.opened, [id]);
  await select(list, 'Edit target file');
  await list.handleKey('enter');
  assert.deepEqual(world.switched, [{ terminal: 'term_impl1' }]);
  assert.deepEqual(world.notes, []);
});

test('left click follows the latest render and ignores other mouse input', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  const y = lineOf(list.render(80), 'Ship feature');
  assert.equal(list.handleMouse({ type: 'move', y, button: 'none' }), undefined);
  assert.equal(list.handleMouse({ type: 'click', y, button: 'right' }), undefined);
  assert.equal(list.handleMouse({ type: 'click', y: 40, button: 'left' }), undefined);
  assert.deepEqual(list.handleMouse({ type: 'press', y, button: 'left' }), { handled: true });
  assert.deepEqual(world.opened, []);
  assert.deepEqual(list.handleMouse({ type: 'click', y, button: 'left' }), { handled: true });
  assert.deepEqual(world.opened, [id]);
});

test('a click opens the row that was pressed even when rows move in between', (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  const y = lineOf(list.render(80), 'Ship feature');
  list.handleMouse({ type: 'press', y, button: 'left' });
  world.seed({ plan: { ...samplePlan('Newer'), order: ['only'], steps: [step('only', 'Only step')] }, steps: {} });
  list.refresh();
  list.render(80);
  list.handleMouse({ type: 'click', y, button: 'left' });
  assert.deepEqual(world.opened, [id]);
});

test('missing, recycled and failing tabs produce plain messages', async (t) => {
  const world = setup(t);
  world.seed();
  const list = world.create({
    getOrca: () => ({ terminalSwitch: async () => { throw new Error('term_impl1 gone'); } }),
  });
  for (const title of ['Prepare context', 'Edit target file', 'Review changes']) {
    await select(list, title);
    await list.handleKey('enter');
  }
  const offline = world.create({ getOrca: () => null });
  await select(offline, 'Edit target file');
  await offline.handleKey('enter');
  assert.deepEqual(world.notes, [
    'The tab for "Prepare context" is already closed.',
    'Could not open the tab for "Edit target file".',
    '"Review changes" has no tab to open.',
    'Could not open the tab for "Edit target file".',
  ]);
});

test('step stop is confirmed, sent once, shown as stopping, and stopped only from the store', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await select(list, 'Edit target file');

  await list.handleKey('char:x');
  assert.ok(focusedLines(list).includes('Stop "Edit target file"?'));
  assert.ok(focusedLines(list).some((line) => line.includes('1 later step will not run')));
  await list.handleKey('char:n');
  await list.handleKey('char:x');
  assert.equal(await list.handleKey('escape'), undefined);
  assert.equal(world.store.readControlRequests(id).requests.length, 0);

  await list.handleKey('char:x');
  await list.handleKey('char:y');
  const { requests } = world.store.readControlRequests(id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, 'skip');
  assert.equal(requests[0].stepId, 'step_impl');
  assert.equal(requests[0].expectedAttempt, 1);
  assert.ok(selectedLine(list).endsWith('stopping'));

  await list.handleKey('char:x');
  await list.handleKey('char:y');
  assert.equal(world.store.readControlRequests(id).requests.length, 1);

  world.write(id, { steps: sampleSteps({ status: 'skipped' }) });
  receipt(world, id, 'applied');
  assert.equal(list.refresh(), true);
  assert.ok(selectedLine(list).endsWith('stopped'));
  assert.deepEqual(world.notes, []);
});

test('duplicate stop is blocked while the first submission is still in flight', async (t) => {
  let release;
  const calls = [];
  const world = setup(t, {
    submitControlFn: (args) => {
      calls.push(args);
      return new Promise((resolve) => { release = resolve; });
    },
  });
  world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  await list.handleKey('char:x');
  const sending = list.handleKey('char:y');
  assert.ok(selectedLine(list).endsWith('stopping'));
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orca, null);
  release({ requestId: 'req_1' });
  await sending;
  assert.ok(selectedLine(list).endsWith('stopping'));
});

test('a rejected stop restores the real status and explains why without ids', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  receipt(world, id, 'rejected', `Cannot skip step "step_impl" (${DISPATCH}, term_impl1) in ${id}: worker still active.`);
  list.refresh();
  assert.ok(selectedLine(list).endsWith('running'));
  assert.equal(world.notes.length, 1);
  assert.ok(world.notes[0].startsWith('Could not stop "Edit target file": Cannot skip step "Edit target file"'));
  assert.ok(world.notes[0].endsWith('worker still active.'));
  for (const hidden of ['step_impl', DISPATCH, 'term_impl1', id]) {
    assert.equal(world.notes[0].includes(hidden), false);
  }
  list.refresh();
  assert.equal(world.notes.length, 1);
});

test('a submission error clears stopping and is reported', async (t) => {
  const world = setup(t, { submitControlFn: async () => { throw new Error('store is locked'); } });
  world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  assert.ok(selectedLine(list).endsWith('running'));
  assert.deepEqual(world.notes, ['Could not stop "Edit target file": store is locked']);
});

test('stop is refused when the attempt or dispatch changed after the confirmation opened', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  for (const change of [{ attempt: 2 }, { attempt: 2, dispatchId: 'ctx_other2' }]) {
    await list.handleKey('char:x');
    world.write(id, { steps: sampleSteps(change) });
    await list.handleKey('char:y');
  }
  assert.equal(world.store.readControlRequests(id).requests.length, 0);
  assert.equal(world.notes.length, 2);
  assert.ok(world.notes.every((note) => note.includes('Edit target file') && note.includes('Nothing was stopped')));
});

test('x does nothing on steps that are not active', async (t) => {
  const world = setup(t);
  world.seed();
  const list = world.create();
  for (const title of ['Prepare context', 'Review changes']) {
    await select(list, title);
    await list.handleKey('char:x');
    assert.equal(focusedLines(list).some((line) => line.startsWith('Stop ')), false);
  }
});

test('workflow stop sends the confirmed scope', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await list.handleKey('char:x');
  assert.ok(focusedLines(list).includes('Stop "Ship feature"?'));
  await list.handleKey('char:y');
  const [request] = world.store.readControlRequests(id).requests;
  assert.equal(request.action, 'stop');
  assert.deepEqual(request.params.stopScope.active, [{ stepId: 'step_impl', attempt: 1, dispatchId: DISPATCH }]);
  assert.ok(selectedLine(list).endsWith('stopping'));
});

test('an applied stop keeps showing stopping until the snapshot changes', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  receipt(world, id, 'applied');
  list.refresh();
  assert.ok(selectedLine(list).endsWith('stopping'));
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  assert.equal(world.store.readControlRequests(id).requests.length, 1);
  world.write(id, { steps: sampleSteps({ status: 'skipped' }) });
  list.refresh();
  assert.ok(selectedLine(list).endsWith('stopped'));
  assert.deepEqual(world.notes, []);
});

test('a workflow stop that could not be proven is reported', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  receipt(world, id, 'applied', 'stop not proven');
  world.write(id, { status: 'unknown' });
  list.refresh();
  assert.ok(selectedLine(list).endsWith('unknown'));
  assert.deepEqual(world.notes, ['Could not stop "Ship feature": stop not proven']);
});

test('a coordinator that dies after the request is reported once', async (t) => {
  const world = setup(t, { submitControlFn: async () => ({ requestId: 'req_1' }) });
  const id = world.seed();
  world.store.appendEvent(id, { type: 'run_bound', runId: 'run_inline1' });
  const list = world.create();
  await select(list, 'Edit target file');
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  world.clock += 9_999;
  list.refresh();
  assert.deepEqual(world.notes, []);
  world.clock += 1;
  list.refresh();
  list.refresh();
  assert.equal(world.notes.length, 1);
  assert.match(world.notes[0], /coordinator is not running\. Open the workflow and resume it/);
  assert.ok(selectedLine(list).endsWith('stopping'));
});

test('a stop that no coordinator can process stops waiting', async (t) => {
  const world = setup(t);
  world.seed({ status: 'starting' });
  const list = world.create();
  await list.handleKey('char:x');
  await list.handleKey('char:y');
  world.clock += 10_000;
  list.refresh();
  assert.equal(world.notes.length, 1);
  assert.match(world.notes[0], /cannot be resumed/);
  assert.ok(selectedLine(list).endsWith('starting'));
});

test('workflow stop survives an unrelated event after the confirmation opened', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await list.handleKey('char:x');
  world.store.appendEvent(id, { type: 'message_ignored' });
  world.write(id);
  await list.handleKey('char:y');
  assert.equal(world.store.readControlRequests(id).requests.length, 1);
  assert.deepEqual(world.notes, []);
});

test('a worker that ended outside the workflow reads stopped in the inspector', async (t) => {
  const world = setup(t);
  const id = world.seed({ steps: sampleSteps({ status: 'failed', reason: WORKER_ENDED_REASON }) });
  const inspector = world.create().createInspector(id);
  await inspector.handleKey('up');
  const text = inspector.render(100, 30).join('\n');
  assert.match(text, /✘ Stage 2/);
  assert.match(text, /Edit target file · antigravity · stopped/);
});

test('the inspector scrolls a long list of wide agent titles and opens the selected tab', async (t) => {
  const world = setup(t);
  const ids = Array.from({ length: 10 }, (_, index) => `s${index}`);
  const id = world.seed({
    plan: { ...samplePlan('Long'), order: ids, steps: ids.map((key, index) => step(key, `審查範圍 ${index + 1}`)) },
    steps: Object.fromEntries(ids.map((key, index) => [key, {
      status: index === 9 ? 'running' : 'accepted', attempt: 1, dispatchId: `ctx_${key}`, terminal: `term_${key}`,
    }])),
  });
  const inspector = world.create().createInspector(id);
  await inspector.handleKey('right');
  assert.doesNotMatch(inspector.render(100, 10).join('\n'), /審查範圍 10/);
  for (let i = 0; i < 9; i += 1) await inspector.handleKey('down');
  assert.match(inspector.render(100, 10).join('\n'), /› ● 審查範圍 10/);
  assert.ok(inspector.render(100, 10).length <= 10);
  const narrow = inspector.render(30, 12).join('\n');
  assert.match(narrow, /› ● 審查範圍 10/);
  assert.match(narrow, /antigravity · running/);
  assert.match(narrow, /esc close/);
  for (let width = 1; width <= 100; width += 1) {
    assert.ok(inspector.render(width, 12).every((line) => visibleWidth(line) <= width), `width ${width}`);
  }
  await inspector.handleKey('enter');
  assert.deepEqual(world.switched, [{ terminal: 'term_s9' }]);
});

test('named phases follow plan order and unlabelled steps go under Other', async (t) => {
  const world = setup(t);
  const plan = samplePlan();
  plan.steps[0].phase = 'Review';
  plan.steps[1].phase = 'Build';
  plan.steps[0].agent = 'copilot';
  const id = world.seed({ plan });
  const list = world.create();
  assert.match(list.render(100)[0], /Other \(3\/3\)/);
  const inspector = list.createInspector(id);
  let lines = inspector.render(100, 24);
  assert.ok(lineOf(lines, '1 Review') < lineOf(lines, '✔ Build'));
  assert.ok(lineOf(lines, '✔ Build') < lineOf(lines, '3 Other'));
  assert.match(lines.join('\n'), /Other · 1 agent[\s\S]*Edit target file · antigravity · running/);
  await inspector.handleKey('up');
  await inspector.handleKey('up');
  lines = inspector.render(100, 24);
  assert.match(lines.join('\n'), /Review · 1 agent[\s\S]*Review changes · copilot · pending/);
});

test('inspector stops the selected agent or the workflow only after confirmation', async (t) => {
  const world = setup(t, { submitControlFn: async (args) => {
    world.submitted.push(args);
    return { requestId: `req_${world.submitted.length}`, coordinatorLive: true };
  } });
  const id = world.seed();
  const inspector = world.create().createInspector(id);
  await inspector.handleKey('right');
  await inspector.handleKey('char:x');
  assert.deepEqual(inspector.render(100, 24).slice(-2), [
    'Stop "Edit target file"?', 'y stop · n cancel · 1 later step will not run',
  ]);
  assert.deepEqual(world.submitted, []);
  await inspector.handleKey('char:y');
  assert.equal(world.submitted[0].action, 'skip');
  assert.equal(world.submitted[0].stepId, 'step_impl');
  assert.match(inspector.render(100, 24).join('\n'), /Edit target file · antigravity · stopping/);
  await inspector.handleKey('left');
  await inspector.handleKey('char:x');
  assert.match(inspector.render(100, 24).at(-2), /^Stop workflow "Ship feature"\?$/);
  await inspector.handleKey('escape');
  assert.equal(world.submitted.length, 1);
  await inspector.handleKey('char:x');
  await inspector.handleKey('char:y');
  assert.equal(world.submitted[1].action, 'stop');
  assert.equal(world.submitted[1].workflowId, id);
  assert.equal(await inspector.handleKey('escape'), 'close');
});

test('rare wide characters count as two columns', () => {
  for (const ch of ['\u2630', '\u268a', '\ua960', '\u{17000}', '\u{1b000}', '\u{1f210}']) {
    assert.equal(visibleWidth(ch), 2);
  }
  assert.equal(visibleWidth('a'), 1);
});

test('stopped label covers dispatched skips and cancelled steps only', (t) => {
  const world = setup(t);
  const steps = sampleSteps({ status: 'skipped' });
  steps.step_prep.status = 'cancelled';
  steps.step_review.status = 'skipped';
  world.seed({ steps });
  assert.deepEqual(focusedLines(world.create()).slice(1, 4), [
    '    Prepare context  stopped',
    '    Edit target file  stopped',
    '    Review changes  skipped',
  ]);
});

test('a workflow that settles while watched stays for ten seconds', (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  world.write(id, { status: 'succeeded' });
  assert.equal(list.refresh(), true);
  world.clock += 9_999;
  list.refresh();
  assert.match(list.render(80)[0], /^✔ Ship feature.*10s$/);
  world.clock += 1;
  assert.equal(list.refresh(), true);
  assert.equal(list.hasLiveRows(), false);
  assert.ok(focusedLines(list)[0].includes('Ship feature'));

  world.seed({ status: 'failed', plan: samplePlan('Quick failure') });
  list.refresh();
  assert.match(list.render(80)[0], /^✘ Quick failure/);
});

test('selection follows its row when rows are added and falls back to the workflow', async (t) => {
  const world = setup(t);
  const id = world.seed();
  const list = world.create();
  await select(list, 'Edit target file');
  world.seed({ plan: { ...samplePlan('Newer'), order: ['only'], steps: [step('only', 'Only step')] }, steps: {} });
  list.refresh();
  assert.ok(selectedLine(list).includes('Edit target file'));
  world.write(id, { status: 'succeeded' });
  list.refresh();
  world.clock += 10_000;
  list.refresh();
  assert.ok(selectedLine(list).includes('Ship feature'));
});

test('lines fit any width with wide characters and themes, and the window counts hidden rows', async (t) => {
  const world = setup(t);
  const plan = samplePlan('整理工作流程清單與狀態顯示的長標題');
  plan.steps[2].title = '修改目標檔案並且確認所有寬字元都不會超出寬度';
  world.seed({ plan });
  const list = world.create();
  const theme = { fg: (_color, text) => `\x1b[31m${text}\x1b[39m` };
  await list.handleKey('char:x');
  for (let width = 1; width <= 60; width += 1) {
    for (const focused of [true, false]) {
      for (const line of list.render(width, { focused, theme })) {
        assert.ok(visibleWidth(line) <= width, `${width}: ${stripAnsi(line)}`);
      }
    }
  }
  await list.handleKey('char:n');
  assert.equal(list.render(30).length, 1);
  assert.equal(focusedLines(list, { maxRows: 3 }).at(-2), '1 more below');

  await list.handleKey('down');
  await list.handleKey('down');
  const lines = focusedLines(list, { maxRows: 2 });
  assert.ok(lines[1].startsWith('> '));
  assert.equal(lines[2], '1 more above · 1 more below');
});

test('dispose silences a pending jump and a pending stop', async (t) => {
  const world = setup(t);
  world.seed();
  const rejects = [];
  const hang = () => new Promise((_resolve, reject) => { rejects.push(reject); });
  const jumping = world.create({ getOrca: () => ({ terminalSwitch: hang }) });
  await select(jumping, 'Edit target file');
  const jump = jumping.handleKey('enter');
  const stopping = world.create({ submitControlFn: hang });
  await select(stopping, 'Edit target file');
  await stopping.handleKey('char:x');
  const stop = stopping.handleKey('char:y');

  jumping.dispose();
  stopping.dispose();
  const { changes } = world;
  assert.equal(rejects.length, 2);
  for (const reject of rejects) reject(new Error('late'));
  await Promise.all([jump, stop]);
  assert.deepEqual(world.notes, []);
  assert.equal(world.changes, changes);
  assert.equal(jumping.refresh(), false);
  assert.equal(jumping.handleMouse({ type: 'click', y: 0, button: 'left' }), undefined);
});

test('pending steps blocked directly or transitively show blocked and the root blocker title', async (t) => {
  const world = setup(t);
  const plan = {
    version: 1,
    title: 'Blocked flow',
    maxParallel: 2,
    order: ['step_prep', 'step_impl', 'step_review', 'step_cancel', 'step_after_cancel'],
    steps: [
      step('step_prep', 'Prepare context'),
      step('step_impl', 'Edit target file', ['step_prep']),
      step('step_review', 'Review changes', ['step_impl']),
      step('step_cancel', 'Check docs'),
      step('step_after_cancel', 'Publish docs', ['step_cancel']),
    ],
  };
  const id = world.seed({
    plan,
    steps: {
      step_prep: { status: 'failed', attempt: 1, dispatchId: 'ctx_prep1', taskId: 'task_prep1', terminal: 'term_prep1', reason: WORKER_ENDED_REASON },
      step_impl: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, reason: 'Dependency "step_prep" failed.' },
      step_review: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, reason: 'Dependency "step_impl" is blocked (dependency "step_prep" failed).' },
      step_cancel: { status: 'cancelled', attempt: 1, dispatchId: 'ctx_c1', taskId: 'task_c1', terminal: 'term_c1' },
      step_after_cancel: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null },
    },
  });
  const inspector = world.create().createInspector(id);
  const stage2 = inspector.render(100, 24).join('\n');
  assert.match(stage2, /2\/5 agents/);
  assert.match(stage2, /✘ Stage 1\s+2\/2/);
  assert.match(stage2, /– Stage 2\s+0\/2/);
  assert.match(stage2, /– Stage 3\s+0\/1/);
  assert.match(stage2, /– Edit target file · antigravity · blocked by Prepare context/);
  assert.match(stage2, /– Publish docs · antigravity · blocked by Check docs/);
  assert.doesNotMatch(stage2, /step_prep|step_cancel/);

  await inspector.handleKey('down');
  const stage3 = inspector.render(100, 24).join('\n');
  assert.match(stage3, /– Review changes · antigravity · blocked by Prepare context/);
  assert.doesNotMatch(stage3, /step_impl|step_prep/);
});

test('pending steps waiting on a write lock or other reason show waiting without workflow ids', async (t) => {
  const world = setup(t);
  const otherWorkflowId = '20261223t004232334z-0000-325867d7adb6';
  const plan = {
    version: 1,
    title: 'Lock wait flow',
    maxParallel: 3,
    order: ['step_impl', 'step_cross', 'step_same', 'step_dep', 'step_custom'],
    steps: [
      step('step_impl', 'Edit target file'),
      step('step_cross', 'Update schema'),
      step('step_same', 'Patch config'),
      step('step_dep', 'Review changes', ['step_impl']),
      step('step_custom', 'Notify team'),
    ],
  };
  const makeSteps = (customReason = null) => ({
    step_impl: { status: 'running', attempt: 1, dispatchId: DISPATCH, taskId: 'task_impl1', terminal: 'term_impl1' },
    step_cross: {
      status: 'pending',
      attempt: 0,
      dispatchId: null,
      taskId: null,
      terminal: null,
      reason: `Waiting for write lock held by workflow "${otherWorkflowId}" step "other_edit".`,
    },
    step_same: {
      status: 'pending',
      attempt: 0,
      dispatchId: null,
      taskId: null,
      terminal: null,
      reason: 'Waiting for write lock held by step "step_impl" (failed).',
    },
    step_dep: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, reason: null },
    step_custom: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, reason: customReason },
  });
  const id = world.seed({ plan, steps: makeSteps(null) });
  const list = world.create();
  const inspector = list.createInspector(id);

  await inspector.handleKey('up');
  const stage1 = inspector.render(130, 24).join('\n');
  assert.match(stage1, /◌ Update schema · antigravity · waiting: write lock held by another workflow step "other_edit"/);
  assert.match(stage1, /◌ Patch config · antigravity · waiting: write lock held by step "Edit target file" \(failed\)/);
  assert.match(stage1, /· Notify team · antigravity · pending/);
  assert.equal(stage1.includes(otherWorkflowId), false);
  assert.doesNotMatch(stage1, /step_impl/);

  world.write(id, { steps: makeSteps('Paused by operator.') });
  assert.equal(list.refresh(), true);
  assert.match(inspector.render(130, 24).join('\n'), /◌ Notify team · antigravity · waiting: Paused by operator/);

  await inspector.handleKey('down');
  const stage2 = inspector.render(130, 24).join('\n');
  assert.match(stage2, /· Review changes · antigravity · pending/);

  for (let width = 1; width <= 100; width += 1) {
    assert.ok(inspector.render(width, 16).every((line) => visibleWidth(line) <= width), `width ${width}`);
  }
  await inspector.handleKey('up');
  for (let width = 1; width <= 100; width += 1) {
    assert.ok(inspector.render(width, 16).every((line) => visibleWidth(line) <= width), `width ${width}`);
  }
});

test('settled workflow does not look like it is still waiting while blocked steps still explain why', async (t) => {
  const world = setup(t);
  const otherWorkflowId = '20261223t004232334z-0000-325867d7adb6';
  const plan = {
    version: 1,
    title: 'Settled flow',
    maxParallel: 2,
    order: ['step_prep', 'step_impl', 'step_stale', 'step_review'],
    steps: [
      step('step_prep', 'Prepare context'),
      step('step_impl', 'Edit target file', ['step_prep']),
      step('step_stale', 'Sync cache'),
      step('step_review', 'Review changes', ['step_impl']),
    ],
  };
  const id = world.seed({
    status: 'failed',
    plan,
    steps: {
      step_prep: { status: 'accepted', attempt: 1, dispatchId: 'ctx_prep1', taskId: 'task_prep1', terminal: 'term_prep1' },
      step_impl: { status: 'failed', attempt: 1, dispatchId: DISPATCH, taskId: 'task_impl1', terminal: 'term_impl1' },
      step_stale: {
        status: 'pending',
        attempt: 0,
        dispatchId: null,
        taskId: null,
        terminal: null,
        reason: `Waiting for write lock held by workflow "${otherWorkflowId}" step "other_edit".`,
      },
      step_review: { status: 'pending', attempt: 0, dispatchId: null, taskId: null, terminal: null, reason: 'Dependency "step_impl" failed.' },
    },
  });
  const inspector = world.create().createInspector(id);
  const stage1 = inspector.render(120, 24).join('\n');
  assert.match(stage1, /2\/4 agents/);
  assert.match(stage1, /· Sync cache · antigravity · pending/);
  assert.doesNotMatch(stage1, /waiting|write lock|◌/);
  assert.equal(stage1.includes(otherWorkflowId), false);

  await inspector.handleKey('down');
  await inspector.handleKey('down');
  const stage3 = inspector.render(120, 24).join('\n');
  assert.match(stage3, /– Stage 3\s+0\/1/);
  assert.match(stage3, /– Review changes · antigravity · blocked by Edit target file/);
});
