import { isDeepStrictEqual } from 'node:util';
import { TERMINAL_STATUSES, statusFromSnapshot } from '../cli/args.js';
import {
  affectedDownstream,
  availableActions,
  computeStopScope,
  controlOutcome,
  planResumeAction,
  submitControl,
} from '../control/index.js';
import { WORKER_ENDED_REASON } from '../coordinator/window.js';
import { getStepTitle } from './format.js';
import {
  formatTabName,
  loadListRows,
  orderSteps,
  stripAnsi,
  truncateLine,
  visibleWidth,
} from './screen.js';
import { groupWorkflowSteps, renderWorkflowOverlay, renderWorkflowStrip, workflowProgress } from './workflow-inspector.js';

const LINGER_MS = 10_000;
const COORDINATOR_GRACE_MS = 10_000;
const SETTLED_STATUSES = new Set([...TERMINAL_STATUSES, 'unknown']);
const STOPPABLE_STEP_STATUSES = new Set([
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
]);
const UUID_PATTERN = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const WORKFLOW_ID_PATTERN = /\b\d{8}t\d{9}z-[0-9a-z]{4}-[0-9a-f]{12}\b/gi;
const RUNTIME_ID_PATTERN = /\b(?:req|run|term|ctx|task|msg|wf|dispatch)_(?=[\w-]*\d)[\w-]+/gi;
const CROSS_WORKFLOW_REF_ALL = /\b(settled\s+)?workflow\s+"[^"]+"/gi;
const HIDDEN_ID = '…';

function rowKey(workflowId, stepId = null) {
  return JSON.stringify([workflowId, stepId]);
}

function stepLabel(plan, stepId) {
  const title = getStepTitle(plan, stepId);
  return formatTabName({ title: title === stepId ? null : title }) || 'step';
}

function displayStepStatus(entry) {
  if (
    entry.status === 'cancelled' ||
    (entry.status === 'skipped' && entry.snapshot?.dispatchId) ||
    (entry.status === 'failed' && entry.snapshot?.reason === WORKER_ENDED_REASON)
  ) {
    return 'stopped';
  }
  return entry.status;
}

function canStop(snapshot, stepId) {
  if (stepId === null) {
    return availableActions(snapshot).includes('stop');
  }
  return (
    STOPPABLE_STEP_STATUSES.has(snapshot?.steps?.[stepId]?.status) &&
    availableActions(snapshot, stepId).includes('skip')
  );
}

function stopTarget(snapshot, stepId) {
  if (stepId === null) {
    return computeStopScope(snapshot).active;
  }
  const step = snapshot?.steps?.[stepId];
  return { attempt: step?.attempt ?? 0, dispatchId: step?.dispatchId ?? null };
}

function escapePattern(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceToken(text, token, replacement) {
  return text.replace(new RegExp(`(?<![\\w-])${escapePattern(token)}(?![\\w-])`, 'g'), () => replacement);
}

function createLabelFormatter({ snapshot, workflowId, requestId }) {
  const steps = Object.values(snapshot?.steps ?? {});
  const runtimeIds = [
    workflowId,
    requestId,
    snapshot?.runId,
    snapshot?.coordinatorTerminal,
    ...steps.flatMap((step) => [step?.dispatchId, step?.taskId, step?.terminal]),
  ].filter((id) => typeof id === 'string' && id.length > 0);
  const ids = new Set(runtimeIds);
  const tokens = ids.size > 0 ? new RegExp(`(?<![\\w-])(?:${[...ids].map(escapePattern).join('|')})(?![\\w-])`, 'g') : null;
  return (value) => {
    const text = stripAnsi(value).replace(/\s+/g, ' ').trim();
    return (tokens ? text.replace(tokens, HIDDEN_ID) : text)
      .replace(UUID_PATTERN, HIDDEN_ID)
      .replace(WORKFLOW_ID_PATTERN, HIDDEN_ID)
      .replace(RUNTIME_ID_PATTERN, HIDDEN_ID);
  };
}

function hideIds(value, context) {
  const { plan, snapshot } = context;
  const formatLabel = createLabelFormatter(context);
  let text = formatLabel(value);
  for (const { id } of orderSteps(plan, snapshot)) {
    const label = stepLabel(plan, id);
    text = /[^a-z]/i.test(id)
      ? replaceToken(text, id, label)
      : text.replaceAll(`"${id}"`, () => `"${label}"`);
  }
  return formatLabel(text);
}

function sanitizeStepReason(value, context) {
  const raw = stripAnsi(value).replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const cleaned = raw.replace(
    CROSS_WORKFLOW_REF_ALL,
    (_match, settled) => (settled ? 'another settled workflow' : 'another workflow'),
  );
  if (cleaned !== raw) {
    return createLabelFormatter(context)(cleaned);
  }
  return hideIds(raw, context);
}

export function createInlineList({
  store,
  sessionId = null,
  getOrca = () => null,
  env = process.env,
  home = undefined,
  submitControlFn = submitControl,
  onChange = () => {},
  notify = () => {},
  openWorkflow = () => {},
  openInspector = () => {},
  now = () => Date.now(),
} = {}) {
  const listCache = new Map();
  const plans = new Map();
  const watched = new Map();
  const pending = new Map();
  let knownIds = null;
  let workflows = [];
  let liveRows = [];
  let inspectors = new Map();
  let inspectedId = null;
  let stripKey = null;
  let focusedRows = [];
  let signature = '';
  let selectedKey = null;
  let selectedIndex = 0;
  let windowTop = 0;
  let confirm = null;
  let renderedKeys = [];
  let renderedFocused = false;
  let pressed = null;
  let disposed = false;

  function readPlan(workflowId) {
    if (!plans.has(workflowId)) {
      try {
        const plan = store.readPlan(workflowId);
        if (!plan) return null;
        plans.set(workflowId, plan);
      } catch {
        return null;
      }
    }
    return plans.get(workflowId);
  }

  function readSnapshot(workflowId) {
    try {
      return store.readSnapshot(workflowId);
    } catch {
      return workflows.find((workflow) => workflow.id === workflowId)?.snapshot ?? null;
    }
  }

  function loadWorkflow(row) {
    const id = row.workflowId;
    const workflow = {
      id,
      title: row.title,
      status: row.status,
      fromThisSession: row.fromThisSession,
      live: false,
      snapshot: null,
    };
    if (!row.fromThisSession) return workflow;

    const appeared = knownIds !== null && !knownIds.has(id);
    const settledAt = watched.get(id);
    const lingerOver = typeof settledAt === 'number' && now() - settledAt >= LINGER_MS;
    if (id !== inspectedId && SETTLED_STATUSES.has(row.status) && (lingerOver || (settledAt === undefined && !appeared))) {
      return workflow;
    }
    workflow.snapshot = readSnapshot(id);
    if (workflow.snapshot) {
      workflow.status = statusFromSnapshot(workflow.snapshot);
    }
    if (!SETTLED_STATUSES.has(workflow.status)) {
      watched.set(id, null);
      workflow.live = true;
    } else {
      if (typeof settledAt !== 'number') watched.set(id, now());
      workflow.live = !lingerOver;
    }
    return workflow;
  }

  function buildRows() {
    const toRow = (workflow, stepId, title, status, stoppable) => {
      const key = rowKey(workflow.id, stepId);
      const stopping = pending.has(key);
      return {
        key,
        workflowId: workflow.id,
        stepId,
        title,
        status: stopping ? 'stopping' : stripAnsi(status),
        active: stepId !== null && stoppable,
        stoppable: stoppable && !stopping && !pending.has(rowKey(workflow.id)),
      };
    };
    const workflowRow = (workflow) =>
      toRow(workflow, null, workflow.title, workflow.status, !SETTLED_STATUSES.has(workflow.status));

    inspectors = new Map();
    const liveEntries = [];
    for (const workflow of workflows) {
      if (!workflow.live && workflow.id !== inspectedId) continue;
      const plan = readPlan(workflow.id);
      const formatLabel = createLabelFormatter({ snapshot: workflow.snapshot, workflowId: workflow.id });
      const row = { ...workflowRow(workflow), title: formatLabel(workflow.title) };
      const steps = orderSteps(plan, workflow.snapshot).map((entry) => ({
        ...toRow(
          workflow,
          entry.id,
          formatLabel(stepLabel(plan, entry.id)),
          displayStepStatus(entry),
          canStop(workflow.snapshot, entry.id),
        ),
        phase: entry.def?.phase,
        dependsOn: entry.def?.dependsOn,
        agent: entry.agent,
        rawStatus: entry.status,
        reason: entry.status === 'pending' && typeof entry.snapshot?.reason === 'string'
          ? sanitizeStepReason(entry.snapshot.reason, { plan, snapshot: workflow.snapshot, workflowId: workflow.id })
          : null,
        startedAt: entry.snapshot?.startedAt,
        endedAt: entry.snapshot?.endedAt,
      }));
      const phases = groupWorkflowSteps(plan, steps, { settled: SETTLED_STATUSES.has(workflow.status) })
        .map((phase) => ({ ...phase, name: formatLabel(phase.name) }));
      inspectors.set(workflow.id, {
        ...row,
        phases,
        progress: workflowProgress(phases),
        startedAt: workflow.snapshot?.startedAt,
        endedAt: workflow.snapshot?.endedAt,
      });
      if (workflow.live) liveEntries.push(row, ...steps);
    }
    liveRows = workflows.filter((workflow) => workflow.live).map((workflow) => inspectors.get(workflow.id));
    if (!liveRows.some((row) => row.key === stripKey)) stripKey = null;
    const others = workflows.filter((workflow) => !workflow.live);
    focusedRows = [
      ...liveEntries,
      ...others.filter((workflow) => workflow.fromThisSession).map(workflowRow),
      ...others.filter((workflow) => !workflow.fromThisSession).map(workflowRow),
    ];
    if (selectedKey !== null) selectedRow();
    const inspectorRows = [...inspectors.values()];
    const clock = inspectorRows.some((row) => row.startedAt && !row.endedAt)
      ? Math.floor(now() / 1000)
      : null;
    const nextSignature = JSON.stringify([inspectorRows, focusedRows, clock, selectedKey]);
    const changed = nextSignature !== signature;
    signature = nextSignature;
    return changed;
  }

  function selectedRow() {
    let index = focusedRows.findIndex((row) => row.key === selectedKey);
    if (index < 0 && selectedKey !== null) {
      const parentKey = rowKey(JSON.parse(selectedKey)[0]);
      index = focusedRows.findIndex((row) => row.key === parentKey);
    }
    if (index < 0) {
      index = Math.max(0, Math.min(selectedIndex, focusedRows.length - 1));
    }
    selectedIndex = index;
    selectedKey = focusedRows[index]?.key ?? null;
    return focusedRows[index] ?? null;
  }

  function stopFailed(target, reason) {
    const detail = hideIds(reason, {
      ...target,
      plan: readPlan(target.workflowId),
      snapshot: readSnapshot(target.workflowId),
    });
    notify(`Could not stop "${target.title}"${detail ? `: ${detail}` : '.'}`);
  }

  function pendingSettled({ workflowId, stepId, target }) {
    const workflow = workflows.find((entry) => entry.id === workflowId);
    if (!workflow) return false;
    if (SETTLED_STATUSES.has(workflow.status)) return true;
    if (stepId === null || !workflow.snapshot) return false;
    return (
      !STOPPABLE_STEP_STATUSES.has(workflow.snapshot.steps?.[stepId]?.status) ||
      !isDeepStrictEqual(stopTarget(workflow.snapshot, stepId), target)
    );
  }

  function checkCoordinator(key, request) {
    if (request.warned || now() - request.sentAt < COORDINATOR_GRACE_MS) return;
    const { workflowId, title } = request;
    const { mode } = planResumeAction({ store, workflowId, snapshot: readSnapshot(workflowId) });
    if (mode === 'control') return;
    request.warned = true;
    if (mode === 'takeover') {
      notifyCoordinatorGone(title);
      return;
    }
    pending.delete(key);
    notify(`Could not stop "${title}": its coordinator is not running and cannot be resumed.`);
  }

  function notifyCoordinatorGone(title) {
    notify(`The stop request for "${title}" is saved, but its coordinator is not running. Open the workflow and resume it.`);
  }

  function settlePending() {
    for (const [key, request] of pending) {
      if (!request.requestId) continue;
      let outcome = null;
      try {
        outcome = controlOutcome({ store, workflowId: request.workflowId, requestId: request.requestId });
      } catch {
        outcome = null;
      }
      if (outcome?.state === 'rejected' || (outcome?.state === 'applied' && outcome.reason)) {
        pending.delete(key);
        stopFailed(request, outcome.reason);
      } else if (pendingSettled(request)) {
        pending.delete(key);
      } else if (outcome?.state !== 'applied') {
        try {
          checkCoordinator(key, request);
        } catch {
          continue;
        }
      }
    }
  }

  function refresh() {
    if (disposed) return false;
    const rows = loadListRows(store, sessionId, listCache);
    workflows = rows.map(loadWorkflow);
    knownIds ??= new Set();
    for (const row of rows) knownIds.add(row.workflowId);
    settlePending();
    return buildRows();
  }

  async function jumpToStep(row) {
    const step = readSnapshot(row.workflowId)?.steps?.[row.stepId];
    if (step?.window === 'recycled') {
      notify(`The tab for "${row.title}" is already closed.`);
      return;
    }
    if (typeof step?.terminal !== 'string' || step.terminal.trim().length === 0) {
      notify(`"${row.title}" has no tab to open.`);
      return;
    }
    try {
      await getOrca().terminalSwitch({ terminal: step.terminal });
    } catch {
      if (!disposed) notify(`Could not open the tab for "${row.title}".`);
    }
  }

  async function activate(row) {
    if (row.stepId !== null) {
      await jumpToStep(row);
      return;
    }
    try {
      await openWorkflow(row.workflowId);
    } catch {
      if (!disposed) notify(`Could not open "${row.title}".`);
    }
  }

  function askStop(row) {
    if (!row?.stoppable) return;
    const { workflowId, stepId } = row;
    const snapshot = readSnapshot(workflowId);
    if (!canStop(snapshot, stepId)) return;
    const plan = readPlan(workflowId);
    confirm = {
      key: row.key,
      workflowId,
      stepId,
      title: row.title,
      target: stopTarget(snapshot, stepId),
      laterSteps: stepId === null ? 0 : affectedDownstream(plan, stepId).length,
    };
    onChange();
  }

  function refusal({ workflowId, stepId, title, target }) {
    let snapshot;
    try {
      snapshot = store.readSnapshot(workflowId);
    } catch {
      return `Could not read the status of "${title}". Nothing was stopped.`;
    }
    if (!isDeepStrictEqual(stopTarget(snapshot, stepId), target)) {
      return `"${title}" changed since you were asked. Nothing was stopped.`;
    }
    return canStop(snapshot, stepId) ? null : `"${title}" can no longer be stopped.`;
  }

  async function sendStop() {
    const request = { ...confirm, requestId: null, sentAt: now(), warned: false };
    const { key, workflowId, stepId } = request;
    confirm = null;
    const refused = refusal(request);
    if (refused) {
      notify(refused);
      refresh();
      onChange();
      return;
    }
    pending.set(key, request);
    buildRows();
    onChange();
    try {
      const common = { store, workflowId, env, home, orca: null };
      const response = await submitControlFn(stepId === null
        ? { ...common, action: 'stop', params: { stopScope: computeStopScope(store.readSnapshot(workflowId)) } }
        : { ...common, action: 'skip', stepId, expectedAttempt: request.target.attempt, params: {} });
      if (disposed) return;
      request.requestId = response.requestId;
      if (response.coordinatorLive === false) {
        request.warned = true;
        notifyCoordinatorGone(request.title);
      }
    } catch (error) {
      if (disposed) return;
      pending.delete(key);
      stopFailed(request, error?.message ?? error);
    }
    refresh();
    onChange();
  }

  async function handleConfirmation(key) {
    if (key === 'char:y') {
      await sendStop();
    } else if (key === 'char:n' || key === 'escape') {
      confirm = null;
      onChange();
    }
  }

  function renderRow(row, width, prefix, fg, selected) {
    const lead = `${prefix}${row.stepId === null ? '' : '  '}`;
    const titleWidth = width - visibleWidth(lead) - visibleWidth(row.status) - 2;
    if (titleWidth < 1) {
      return truncateLine(`${lead}${row.status}`, width);
    }
    const left = `${lead}${truncateLine(row.title, titleWidth)}`;
    return selected ? fg('accent', `${left}  ${row.status}`) : `${left}  ${fg('muted', row.status)}`;
  }

  function confirmationLines(workflowLabel = '') {
    const { laterSteps, stepId, title } = confirm;
    const effect = stepId === null
      ? ''
      : ` · ${laterSteps} later ${laterSteps === 1 ? 'step' : 'steps'} will not run`;
    return [`Stop ${stepId === null ? workflowLabel : ''}"${title}"?`, `y stop · n cancel${effect}`];
  }

  function footerLines(row) {
    if (confirm) return confirmationLines();
    return [[row ? 'Enter open' : null, row?.stoppable ? 'x stop' : null, 'Esc close'].filter(Boolean).join(' · ')];
  }

  function render(width, { focused = false, theme = null, maxRows = 8 } = {}) {
    renderedKeys = [];
    renderedFocused = focused;
    if (!(width >= 1)) return [];
    const limit = Math.max(1, Math.floor(maxRows));
    if (!focused) {
      const index = liveRows.findIndex((row) => row.key === stripKey);
      const top = Math.max(0, index - limit + 1);
      const shown = liveRows.slice(top, top + limit);
      renderedKeys = shown.map((row) => row.key);
      const nowMs = now();
      return shown.map((row) => renderWorkflowStrip(row, width, {
        focused: stripKey !== null,
        selected: row.key === stripKey,
        theme: typeof theme?.fg === 'function' ? theme : null,
        now: nowMs,
      }));
    }
    const rows = focusedRows;
    const fg = typeof theme?.fg === 'function' ? (color, text) => theme.fg(color, text) : (_color, text) => text;
    const selected = selectedRow();
    const top = Math.max(0, Math.min(
      Math.max(selectedIndex - limit + 1, Math.min(windowTop, selectedIndex)),
      rows.length - limit,
    ));
    windowTop = top;
    const shown = rows.slice(top, top + limit);
    const lines = shown.map((row) => {
      const isSelected = row === selected;
      return renderRow(row, width, isSelected ? '> ' : '  ', fg, isSelected);
    });
    renderedKeys = shown.map((row) => row.key);
    const below = rows.length - top - shown.length;
    const hidden = [top > 0 ? `${top} more above` : null, below > 0 ? `${below} more below` : null].filter(Boolean);
    const extra = [
      ...(rows.length === 0 ? ['No workflows.'] : []),
      ...(hidden.length > 0 ? [hidden.join(' · ')] : []),
    ].map((text) => fg('dim', truncateLine(text, width)));
    const footer = footerLines(selected).map((text) => fg(confirm ? 'warning' : 'dim', truncateLine(text, width)));
    return [...lines, ...extra, ...footer];
  }

  async function handleKey(key) {
    if (disposed) return undefined;
    if (confirm) return handleConfirmation(key);
    if (key === 'escape') {
      selectedKey = null;
      selectedIndex = 0;
      return 'close';
    }
    const row = selectedRow();
    if (!row) return undefined;
    if (key === 'up' || key === 'down') {
      const next = focusedRows[selectedIndex + (key === 'up' ? -1 : 1)];
      if (next) {
        selectedKey = next.key;
        selectedRow();
        onChange();
      }
    } else if (key === 'enter') {
      await activate(row);
    } else if (key === 'char:x') {
      askStop(row);
    }
    return undefined;
  }

  function blurStrip() {
    if (stripKey === null) return;
    stripKey = null;
    onChange();
  }

  function inspect(row) {
    Promise.resolve(openInspector(row.workflowId)).catch(() => {
      if (!disposed) notify(`Could not open "${row.title}".`);
    });
  }

  function handleStripKey(key) {
    if (disposed || liveRows.length === 0) return false;
    const index = liveRows.findIndex((row) => row.key === stripKey);
    if (index < 0) {
      if (key !== 'down') return false;
      stripKey = liveRows[0].key;
    } else if (key === 'enter') {
      inspect(liveRows[index]);
    } else if (key === 'down' || key === 'up') {
      stripKey = liveRows[index + (key === 'up' ? -1 : 1)]?.key ?? stripKey;
    } else {
      blurStrip();
      return key === 'escape';
    }
    onChange();
    return true;
  }

  function createInspector(workflowId) {
    inspectedId = workflowId;
    confirm = null;
    if (!inspectors.has(workflowId)) refresh();
    const initial = inspectors.get(workflowId);
    const selection = { pane: 'phases', phaseIndex: Math.max(0, initial.progress.current), stepIndex: 0 };
    const current = () => inspectors.get(workflowId) ?? initial;
    return {
      render(width, height) {
        return renderWorkflowOverlay(current(), selection, width, {
          height,
          now: now(),
          confirmation: confirm ? confirmationLines('workflow ') : null,
        });
      },
      async handleKey(key) {
        if (disposed) return undefined;
        if (confirm) return handleConfirmation(key);
        const workflow = current();
        const phase = workflow.phases[selection.phaseIndex];
        const inAgents = selection.pane === 'agents';
        const step = phase?.steps[selection.stepIndex];
        if (key === 'escape') return 'close';
        if (key === 'char:m') return 'manage';
        if (key === 'char:x') askStop(inAgents ? step : workflow);
        if (key === 'enter' && inAgents && step) await jumpToStep(step);
        if (key === 'left' || key === 'right') selection.pane = key === 'left' ? 'phases' : 'agents';
        if (key === 'up' || key === 'down') {
          const delta = key === 'up' ? -1 : 1;
          const field = inAgents ? 'stepIndex' : 'phaseIndex';
          const max = Math.max(0, (inAgents ? phase?.steps.length ?? 0 : workflow.phases.length) - 1);
          const next = Math.max(0, Math.min(selection[field] + delta, max));
          if (!inAgents && next !== selection.phaseIndex) selection.stepIndex = 0;
          selection[field] = next;
        }
        onChange();
        return undefined;
      },
      dispose() {
        inspectedId = null;
        confirm = null;
      },
    };
  }

  function handleMouse(event) {
    if (disposed || event?.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) {
      return undefined;
    }
    const pressedKey = event.type === 'click' && pressed?.y === event.y ? pressed.key : null;
    pressed = null;
    const key = pressedKey ?? renderedKeys[event.y];
    if (key === undefined) return undefined;
    if (event.type === 'press') pressed = { y: event.y, key };
    confirm = null;
    const row = (renderedFocused ? focusedRows : liveRows).find((entry) => entry.key === key);
    if (row && renderedFocused) {
      selectedKey = key;
      selectedRow();
    }
    onChange();
    if (row && event.type === 'click') {
      if (renderedFocused) void activate(row);
      else inspect(row);
    }
    return { handled: true };
  }

  refresh();

  return {
    refresh,
    hasLiveRows: () => liveRows.length > 0,
    render,
    handleKey,
    handleStripKey,
    blurStrip,
    createInspector,
    handleMouse,
    dispose() {
      disposed = true;
    },
  };
}
