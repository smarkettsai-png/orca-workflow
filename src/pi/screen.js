import { formatCliCommand, statusFromSnapshot } from '../cli/args.js';
import {
  affectedDownstream,
  availableActions,
  controlOutcome,
  describeStep,
  submitControl,
} from '../control/index.js';
import { summarizeSnapshot } from './format.js';

const DEFAULT_OUTPUT_MAX_BYTES = 4096;
const ESC_CODE = 27;
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;
const MISSING = '-';
const TERMINAL_BLOCKING_STATUSES = new Set(['failed', 'skipped', 'cancelled']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeRead(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function matchesSession(source, sessionId) {
  return (
    sessionId !== null &&
    sessionId !== undefined &&
    source?.host === 'pi' &&
    source?.origin?.sessionId === sessionId
  );
}

function charDisplayWidth(codePoint) {
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_PATTERN, '');
}

export function visibleWidth(text) {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    if (code !== undefined) {
      width += charDisplayWidth(code);
    }
  }
  return width;
}

export function truncateLine(text, maxWidth) {
  const limit = Math.max(1, Math.floor(maxWidth));
  const plain = stripAnsi(text).replace(/[\r\n]/g, ' ');
  let width = 0;
  let out = '';
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    const chWidth = code !== undefined ? charDisplayWidth(code) : 1;
    if (width + chWidth > limit) {
      if (limit >= 1 && out.length > 0 && width >= limit) {
        return out;
      }
      if (limit > 1 && width + 1 <= limit) {
        return out + '…';
      }
      return out;
    }
    out += ch;
    width += chWidth;
  }
  return out;
}

export function wrapLine(text, maxWidth) {
  const limit = Math.max(1, Math.floor(maxWidth));
  const rawLines = stripAnsi(text).split(/\r?\n/);
  const result = [];
  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      result.push('');
      continue;
    }
    let current = '';
    let currentWidth = 0;
    for (const ch of rawLine) {
      const code = ch.codePointAt(0);
      const chWidth = code !== undefined ? charDisplayWidth(code) : 1;
      if (current.length > 0 && currentWidth + chWidth > limit) {
        result.push(current);
        current = ch;
        currentWidth = chWidth;
      } else {
        current += ch;
        currentWidth += chWidth;
      }
    }
    if (current.length > 0) {
      result.push(current);
    }
  }
  return result.length > 0 ? result : [''];
}

export function formatElapsed(startedAt, endedAt = null, nowMs = Date.now()) {
  if (!isNonEmptyString(startedAt)) {
    return MISSING;
  }
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) {
    return MISSING;
  }
  const hasEnd = isNonEmptyString(endedAt);
  const endMs = hasEnd ? Date.parse(endedAt) : nowMs;
  if (Number.isNaN(endMs)) {
    return MISSING;
  }
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  let formatted;
  if (hours > 0) {
    formatted = `${hours}h${String(minutes).padStart(2, '0')}m`;
  } else if (minutes > 0) {
    formatted = `${minutes}m${String(seconds).padStart(2, '0')}s`;
  } else {
    formatted = `${seconds}s`;
  }
  return hasEnd ? formatted : `${formatted}+`;
}

export function formatTimestamp(value) {
  if (!isNonEmptyString(value)) {
    return MISSING;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return MISSING;
  }
  return new Date(parsed).toISOString().replace('T', ' ').slice(0, 19);
}

export function formatAttempt(step) {
  if (typeof step?.attempt === 'number' && Number.isInteger(step.attempt) && step.attempt >= 0) {
    return String(step.attempt);
  }
  return MISSING;
}

export function formatStalled(step) {
  if (step?.stalled === true) {
    return 'STALLED';
  }
  return MISSING;
}

export function formatWindow(step) {
  return isNonEmptyString(step?.window) ? step.window : MISSING;
}

export function formatTabName({ workflowId, stepId, step }) {
  if (isNonEmptyString(step?.terminal)) {
    return step.terminal;
  }
  if (isNonEmptyString(step?.dispatchId)) {
    return `${step.dispatchId} (step ${stepId})`;
  }
  return `orca-workflow ${workflowId}`;
}

export function orderSteps(plan, snapshot) {
  const planSteps = Array.isArray(plan?.steps) ? plan.steps : [];
  const stepById = new Map();
  for (const step of planSteps) {
    if (isPlainObject(step) && isNonEmptyString(step.id)) {
      stepById.set(step.id, step);
    }
  }
  const snapshotSteps = isPlainObject(snapshot?.steps) ? snapshot.steps : {};
  const orderedIds = [];
  const seen = new Set();

  if (Array.isArray(plan?.order)) {
    for (const id of plan.order) {
      if (isNonEmptyString(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
  }

  for (const step of planSteps) {
    if (isPlainObject(step) && isNonEmptyString(step.id) && !seen.has(step.id)) {
      seen.add(step.id);
      orderedIds.push(step.id);
    }
  }

  for (const id of Object.keys(snapshotSteps)) {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  return orderedIds.map((id) => {
    const def = stepById.get(id) ?? null;
    const snap = Object.hasOwn(snapshotSteps, id) && isPlainObject(snapshotSteps[id])
      ? snapshotSteps[id]
      : null;
    return {
      id,
      def,
      snapshot: snap,
      status: isNonEmptyString(snap?.status) ? snap.status : 'pending',
      agent: isNonEmptyString(def?.agent) ? def.agent : MISSING,
    };
  });
}

function deriveBlockReason(stepEntry, plan, snapshot) {
  if (isNonEmptyString(stepEntry?.snapshot?.reason)) {
    return stepEntry.snapshot.reason;
  }
  const deps = Array.isArray(stepEntry?.def?.dependsOn) ? stepEntry.def.dependsOn : [];
  const snapshotSteps = isPlainObject(snapshot?.steps) ? snapshot.steps : {};
  const blockers = [];
  for (const depId of deps) {
    const depStatus = snapshotSteps[depId]?.status;
    if (TERMINAL_BLOCKING_STATUSES.has(depStatus)) {
      blockers.push(`${depId} (${depStatus})`);
    }
  }
  if (blockers.length > 0) {
    return `blocked by ${blockers.join(', ')}`;
  }
  if (stepEntry?.status === 'pending' && snapshot?.paused === true) {
    return 'paused';
  }
  if (Array.isArray(plan?.steps) && stepEntry?.status === 'pending' && deps.length > 0) {
    const waiting = deps.filter((depId) => snapshotSteps[depId]?.status !== 'accepted');
    if (waiting.length > 0) {
      return `waiting on ${waiting.join(', ')}`;
    }
  }
  return MISSING;
}

export function loadListRows(store, sessionId = null) {
  const entries = safeRead(() => store.listWorkflows(), []);
  return entries.map((entry) => {
    const workflowId = entry.workflowId;
    const plan = safeRead(() => store.readPlan(workflowId), null);
    const snapshot = safeRead(() => store.readSnapshot(workflowId), null);
    const source = safeRead(() => store.readSource(workflowId), null);
    const summary = summarizeSnapshot(snapshot);
    const planStepsCount = Array.isArray(plan?.steps) ? plan.steps.length : 0;
    const total = Math.max(summary.total, planStepsCount);
    const name = isNonEmptyString(plan?.name) ? plan.name : workflowId;
    const status = statusFromSnapshot(snapshot);
    return {
      workflowId,
      name,
      createdAt: entry.createdAt ?? MISSING,
      status,
      accepted: summary.accepted,
      total,
      pendingHuman: summary.pendingHuman,
      fromThisSession: matchesSession(source, sessionId),
    };
  });
}

export function createScreenState({
  sessionId = null,
  workflows = [],
  nowMs = Date.now(),
} = {}) {
  return {
    view: 'list',
    previousView: null,
    sessionId,
    nowMs,
    workflows: [...workflows],
    listIndex: 0,
    workflowId: null,
    plan: null,
    snapshot: null,
    steps: [],
    stepIndex: 0,
    shownAttemptByStep: {},
    details: null,
    events: [],
    latestResult: null,
    outputText: null,
    outputError: null,
    outputTabName: null,
    focusInfo: null,
    confirm: null,
    input: null,
    pendingControl: null,
    notice: null,
    scrollOffset: 0,
  };
}

function getSelectedWorkflowRow(state) {
  if (state.workflows.length === 0) {
    return null;
  }
  const index = Math.min(Math.max(0, state.listIndex), state.workflows.length - 1);
  return state.workflows[index] ?? null;
}

function getSelectedStepEntry(state) {
  if (state.steps.length === 0) {
    return null;
  }
  const index = Math.min(Math.max(0, state.stepIndex), state.steps.length - 1);
  return state.steps[index] ?? null;
}

function getShownAttempt(state, stepEntry) {
  if (!stepEntry) {
    return 0;
  }
  if (Object.hasOwn(state.shownAttemptByStep, stepEntry.id)) {
    return state.shownAttemptByStep[stepEntry.id];
  }
  const attempt = stepEntry.snapshot?.attempt;
  return typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
}

export function formatControlStatus(pendingControl) {
  if (!pendingControl) {
    return null;
  }
  const target = pendingControl.stepId ? `${pendingControl.action} ${pendingControl.stepId}` : pendingControl.action;
  if (pendingControl.state === 'sent') {
    return `${target}: request sent (${pendingControl.requestId})`;
  }
  if (pendingControl.state === 'applied') {
    return `${target}: applied`;
  }
  if (pendingControl.state === 'rejected') {
    const reason = isNonEmptyString(pendingControl.reason) ? pendingControl.reason : 'rejected';
    return `${target}: rejected: ${reason}`;
  }
  return `${target}: request sent`;
}

function collectWritePaths(plan, stepId, affected) {
  const stepById = new Map();
  for (const step of Array.isArray(plan?.steps) ? plan.steps : []) {
    if (isPlainObject(step) && isNonEmptyString(step.id)) {
      stepById.set(step.id, step);
    }
  }
  const paths = [];
  const seen = new Set();
  for (const id of [stepId, ...affected]) {
    const step = stepById.get(id);
    if (step?.access === 'write' && Array.isArray(step.paths)) {
      for (const p of step.paths) {
        if (isNonEmptyString(p) && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
        }
      }
    }
  }
  return paths;
}

function buildRetryConfirm(state, stepEntry) {
  const downstream = affectedDownstream(state.plan, stepEntry.id);
  const writePaths = collectWritePaths(state.plan, stepEntry.id, downstream);
  const attempts = Array.isArray(stepEntry.snapshot?.attempts) ? stepEntry.snapshot.attempts : [];
  const oldFailure = isNonEmptyString(stepEntry.snapshot?.reason)
    ? stepEntry.snapshot.reason
    : attempts.length > 0 && isNonEmptyString(attempts[attempts.length - 1]?.reason)
      ? attempts[attempts.length - 1].reason
      : MISSING;
  return {
    kind: 'retry',
    stepId: stepEntry.id,
    expectedAttempt: getShownAttempt(state, stepEntry),
    oldFailure,
    downstream,
    writePaths,
  };
}

function buildSkipConfirm(state, stepEntry) {
  const downstream = affectedDownstream(state.plan, stepEntry.id);
  return {
    kind: 'skip',
    stepId: stepEntry.id,
    expectedAttempt: getShownAttempt(state, stepEntry),
    downstream,
    stepStatus: stepEntry.status,
  };
}

function buildStopScope(state) {
  const activeIds = state.steps
    .filter((entry) =>
      entry.status === 'dispatching' ||
      entry.status === 'running' ||
      entry.status === 'waiting_human' ||
      entry.status === 'awaiting_acceptance',
    )
    .map((entry) => entry.id);
  return {
    workflowId: state.workflowId,
    activeIds,
    allCount: state.steps.length,
  };
}

function getCurrentWorkflowActions(state) {
  return availableActions(state.snapshot, null);
}

function getCurrentStepActions(state, stepEntry) {
  if (!stepEntry) {
    return [];
  }
  return availableActions(state.snapshot, stepEntry.id);
}

function openDetailsState(state, stepEntry) {
  const shownAttempt = getShownAttempt(state, stepEntry);
  return {
    state: {
      ...state,
      view: 'details',
      previousView: 'workflow',
      shownAttemptByStep: {
        ...state.shownAttemptByStep,
        [stepEntry.id]: shownAttempt,
      },
      details: null,
      events: [],
      scrollOffset: 0,
      notice: null,
    },
    effects: [
      {
        type: 'loadDetails',
        workflowId: state.workflowId,
        stepId: stepEntry.id,
      },
    ],
  };
}

export function handleScreenKey(state, key) {
  if (!key) {
    return { state, effects: [] };
  }

  if (state.view === 'input') {
    const input = state.input;
    if (key === 'escape') {
      return {
        state: {
          ...state,
          view: state.previousView ?? 'details',
          input: null,
          notice: null,
        },
        effects: [],
      };
    }
    if (key === 'backspace') {
      return {
        state: {
          ...state,
          input: { ...input, value: input.value.slice(0, -1), error: null },
        },
        effects: [],
      };
    }
    if (key === 'enter') {
      const trimmed = input.value.trim();
      if (trimmed.length === 0) {
        return {
          state: {
            ...state,
            input: { ...input, error: 'Value must not be empty.' },
          },
          effects: [],
        };
      }
      const params =
        input.action === 'reject'
          ? { reason: trimmed }
          : isNonEmptyString(input.messageId)
            ? { messageId: input.messageId, text: trimmed }
            : { text: trimmed };
      return {
        state: {
          ...state,
          view: state.previousView ?? 'details',
          input: null,
          notice: null,
        },
        effects: [
          {
            type: 'submitControl',
            workflowId: state.workflowId,
            action: input.action,
            stepId: input.stepId,
            expectedAttempt: input.expectedAttempt,
            params,
          },
        ],
      };
    }
    if (key.startsWith('char:')) {
      const ch = key.slice(5);
      return {
        state: {
          ...state,
          input: { ...input, value: input.value + ch, error: null },
        },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  if (state.view === 'confirm') {
    const confirm = state.confirm;
    if (key === 'escape' || key === 'char:n' || key === 'char:N') {
      return {
        state: {
          ...state,
          view: state.previousView ?? 'workflow',
          confirm: null,
          notice: 'Cancelled.',
        },
        effects: [],
      };
    }
    if (key === 'char:y' || key === 'char:Y') {
      if (confirm.kind === 'stop-1') {
        return {
          state: {
            ...state,
            confirm: { ...confirm, kind: 'stop-2' },
            notice: null,
          },
          effects: [],
        };
      }
      if (confirm.kind === 'stop-2') {
        return {
          state: {
            ...state,
            view: state.previousView ?? 'workflow',
            confirm: null,
            notice: null,
          },
          effects: [
            {
              type: 'submitControl',
              workflowId: state.workflowId,
              action: 'stop',
              stepId: null,
              expectedAttempt: null,
              params: {},
            },
          ],
        };
      }
      if (confirm.kind === 'retry' || confirm.kind === 'skip') {
        return {
          state: {
            ...state,
            view: state.previousView ?? 'workflow',
            confirm: null,
            notice: null,
          },
          effects: [
            {
              type: 'submitControl',
              workflowId: state.workflowId,
              action: confirm.kind,
              stepId: confirm.stepId,
              expectedAttempt: confirm.expectedAttempt,
              params: {},
            },
          ],
        };
      }
    }
    return { state, effects: [] };
  }

  if (state.view === 'output' || state.view === 'focus') {
    if (key === 'escape') {
      return {
        state: {
          ...state,
          view: state.previousView ?? 'workflow',
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    if (key === 'up' || key === 'char:k') {
      return {
        state: { ...state, scrollOffset: Math.max(0, state.scrollOffset - 1) },
        effects: [],
      };
    }
    if (key === 'down' || key === 'char:j') {
      return {
        state: { ...state, scrollOffset: state.scrollOffset + 1 },
        effects: [],
      };
    }
    const stepEntry = getSelectedStepEntry(state);
    if (key === 'char:r' && state.view === 'output' && stepEntry) {
      return {
        state: { ...state, outputText: null, outputError: null, scrollOffset: 0 },
        effects: [{ type: 'workerRead', workflowId: state.workflowId, stepEntry }],
      };
    }
    if (key === 'char:o' && state.view === 'output' && stepEntry) {
      return {
        state: {
          ...state,
          view: 'focus',
          focusInfo: null,
          scrollOffset: 0,
        },
        effects: [{ type: 'terminalSwitch', workflowId: state.workflowId, stepEntry }],
      };
    }
    return { state, effects: [] };
  }

  if (state.view === 'list') {
    if (key === 'escape') {
      return { state, effects: [{ type: 'close' }] };
    }
    if (key === 'up' || key === 'char:k') {
      if (state.workflows.length === 0) {
        return { state, effects: [] };
      }
      const nextIndex = (state.listIndex - 1 + state.workflows.length) % state.workflows.length;
      return {
        state: { ...state, listIndex: nextIndex },
        effects: [],
      };
    }
    if (key === 'down' || key === 'char:j') {
      if (state.workflows.length === 0) {
        return { state, effects: [] };
      }
      const nextIndex = (state.listIndex + 1) % state.workflows.length;
      return {
        state: { ...state, listIndex: nextIndex },
        effects: [],
      };
    }
    if (key === 'enter') {
      const row = getSelectedWorkflowRow(state);
      if (!row) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          view: 'workflow',
          previousView: 'list',
          workflowId: row.workflowId,
          stepIndex: 0,
          shownAttemptByStep: {},
          pendingControl: null,
          notice: null,
          scrollOffset: 0,
        },
        effects: [{ type: 'loadWorkflow', workflowId: row.workflowId }],
      };
    }
    if (key === 'char:R') {
      return { state, effects: [{ type: 'refreshList' }] };
    }
    return { state, effects: [] };
  }

  if (state.view === 'workflow') {
    if (key === 'escape') {
      return {
        state: {
          ...state,
          view: 'list',
          previousView: null,
          scrollOffset: 0,
          notice: null,
        },
        effects: [{ type: 'refreshList' }],
      };
    }
    if (key === 'up' || key === 'char:k') {
      if (state.steps.length === 0) {
        return { state, effects: [] };
      }
      const nextIndex = (state.stepIndex - 1 + state.steps.length) % state.steps.length;
      return { state: { ...state, stepIndex: nextIndex }, effects: [] };
    }
    if (key === 'down' || key === 'char:j') {
      if (state.steps.length === 0) {
        return { state, effects: [] };
      }
      const nextIndex = (state.stepIndex + 1) % state.steps.length;
      return { state: { ...state, stepIndex: nextIndex }, effects: [] };
    }

    const stepEntry = getSelectedStepEntry(state);
    const wfActions = getCurrentWorkflowActions(state);
    const stepActions = getCurrentStepActions(state, stepEntry);

    if (key === 'enter' && stepEntry) {
      return openDetailsState(state, stepEntry);
    }
    if (key === 'char:c' && stepEntry) {
      return {
        state: {
          ...state,
          view: 'output',
          previousView: 'workflow',
          outputText: null,
          outputError: null,
          outputTabName: formatTabName({
            workflowId: state.workflowId,
            stepId: stepEntry.id,
            step: stepEntry.snapshot,
          }),
          scrollOffset: 0,
        },
        effects: [{ type: 'workerRead', workflowId: state.workflowId, stepEntry }],
      };
    }
    if (key === 'char:o' && stepEntry) {
      return {
        state: {
          ...state,
          view: 'focus',
          previousView: 'workflow',
          focusInfo: null,
          scrollOffset: 0,
        },
        effects: [{ type: 'terminalSwitch', workflowId: state.workflowId, stepEntry }],
      };
    }
    if (key === 'char:p') {
      if (wfActions.includes('pause')) {
        return {
          state,
          effects: [
            {
              type: 'submitControl',
              workflowId: state.workflowId,
              action: 'pause',
              stepId: null,
              expectedAttempt: null,
              params: {},
            },
          ],
        };
      }
      if (wfActions.includes('resume')) {
        return {
          state,
          effects: [
            {
              type: 'submitControl',
              workflowId: state.workflowId,
              action: 'resume',
              stepId: null,
              expectedAttempt: null,
              params: {},
            },
          ],
        };
      }
      return { state, effects: [] };
    }
    if (key === 'char:r' && stepEntry && stepActions.includes('retry')) {
      return {
        state: {
          ...state,
          view: 'confirm',
          previousView: 'workflow',
          confirm: buildRetryConfirm(state, stepEntry),
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    if (key === 'char:s' && stepEntry && stepActions.includes('skip')) {
      return {
        state: {
          ...state,
          view: 'confirm',
          previousView: 'workflow',
          confirm: buildSkipConfirm(state, stepEntry),
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    if (key === 'char:x' && wfActions.includes('stop')) {
      return {
        state: {
          ...state,
          view: 'confirm',
          previousView: 'workflow',
          confirm: {
            kind: 'stop-1',
            ...buildStopScope(state),
          },
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  if (state.view === 'details') {
    if (key === 'escape') {
      return {
        state: {
          ...state,
          view: 'workflow',
          previousView: 'list',
          scrollOffset: 0,
          notice: null,
        },
        effects: [{ type: 'loadWorkflow', workflowId: state.workflowId }],
      };
    }
    if (key === 'up' || key === 'char:k') {
      return {
        state: { ...state, scrollOffset: Math.max(0, state.scrollOffset - 1) },
        effects: [],
      };
    }
    if (key === 'down' || key === 'char:j') {
      return {
        state: { ...state, scrollOffset: state.scrollOffset + 1 },
        effects: [],
      };
    }

    const stepEntry = getSelectedStepEntry(state);
    if (!stepEntry) {
      return { state, effects: [] };
    }
    const stepActions = getCurrentStepActions(state, stepEntry);
    const shownAttempt = getShownAttempt(state, stepEntry);

    if (key === 'char:a' && stepActions.includes('accept')) {
      return {
        state,
        effects: [
          {
            type: 'submitControl',
            workflowId: state.workflowId,
            action: 'accept',
            stepId: stepEntry.id,
            expectedAttempt: shownAttempt,
            params: {},
          },
        ],
      };
    }
    if (key === 'char:e' && stepActions.includes('reject')) {
      return {
        state: {
          ...state,
          view: 'input',
          previousView: 'details',
          input: {
            action: 'reject',
            stepId: stepEntry.id,
            expectedAttempt: shownAttempt,
            prompt: `Reject reason for ${stepEntry.id}: `,
            value: '',
            error: null,
          },
        },
        effects: [],
      };
    }
    if (key === 'char:q' && stepActions.includes('reply')) {
      const shownMessageId = isNonEmptyString(state.details?.snapshot?.question?.messageId)
        ? state.details.snapshot.question.messageId
        : isNonEmptyString(stepEntry.snapshot?.question?.messageId)
          ? stepEntry.snapshot.question.messageId
          : null;
      return {
        state: {
          ...state,
          view: 'input',
          previousView: 'details',
          input: {
            action: 'reply',
            stepId: stepEntry.id,
            expectedAttempt: shownAttempt,
            messageId: shownMessageId,
            prompt: `Reply to ${stepEntry.id}: `,
            value: '',
            error: null,
          },
        },
        effects: [],
      };
    }
    if (key === 'char:r' && stepActions.includes('retry')) {
      return {
        state: {
          ...state,
          view: 'confirm',
          previousView: 'details',
          confirm: buildRetryConfirm(state, stepEntry),
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    if (key === 'char:s' && stepActions.includes('skip')) {
      return {
        state: {
          ...state,
          view: 'confirm',
          previousView: 'details',
          confirm: buildSkipConfirm(state, stepEntry),
          scrollOffset: 0,
        },
        effects: [],
      };
    }
    if (key === 'char:c') {
      return {
        state: {
          ...state,
          view: 'output',
          previousView: 'details',
          outputText: null,
          outputError: null,
          outputTabName: formatTabName({
            workflowId: state.workflowId,
            stepId: stepEntry.id,
            step: stepEntry.snapshot,
          }),
          scrollOffset: 0,
        },
        effects: [{ type: 'workerRead', workflowId: state.workflowId, stepEntry }],
      };
    }
    if (key === 'char:o') {
      return {
        state: {
          ...state,
          view: 'focus',
          previousView: 'details',
          focusInfo: null,
          scrollOffset: 0,
        },
        effects: [{ type: 'terminalSwitch', workflowId: state.workflowId, stepEntry }],
      };
    }
  }

  return { state, effects: [] };
}

function buildListBody(state) {
  if (state.workflows.length === 0) {
    return ['No local workflows found.'];
  }
  const lines = [];
  for (let i = 0; i < state.workflows.length; i += 1) {
    const row = state.workflows[i];
    const cursor = i === state.listIndex ? '> ' : '  ';
    const marker = row.fromThisSession ? '[*]' : '[ ]';
    lines.push(
      `${cursor}${marker} ${row.name} | ${row.status} | ${row.accepted}/${row.total} | pending:${row.pendingHuman}`,
    );
  }
  return lines;
}

function buildWorkflowBody(state) {
  const status = statusFromSnapshot(state.snapshot);
  const summary = summarizeSnapshot(state.snapshot);
  const startedAt = formatTimestamp(state.snapshot?.startedAt);
  const pausedLabel = state.snapshot?.paused === true ? ' | paused' : '';
  const lines = [
    `Status: ${status}${pausedLabel} | Progress: ${summary.accepted}/${Math.max(summary.total, state.steps.length)} | Pending human: ${summary.pendingHuman} | Started: ${startedAt}`,
  ];
  if (state.steps.length === 0) {
    lines.push('No steps found.');
    return lines;
  }
  for (let i = 0; i < state.steps.length; i += 1) {
    const entry = state.steps[i];
    const cursor = i === state.stepIndex ? '> ' : '  ';
    const snap = entry.snapshot;
    const attempt = formatAttempt(snap);
    const elapsed = formatElapsed(snap?.startedAt, snap?.endedAt, state.nowMs);
    const activity = formatTimestamp(snap?.lastActivityAt);
    const stalled = formatStalled(snap);
    const reason = deriveBlockReason(entry, state.plan, state.snapshot);
    const questionTag = snap?.question && isNonEmptyString(snap.question.text) ? ' | [QUESTION]' : '';
    lines.push(
      `${cursor}${entry.id} | ${entry.status} | agent:${entry.agent} | att:${attempt} | elapsed:${elapsed} | act:${activity} | stalled:${stalled} | block:${reason}${questionTag}`,
    );
  }
  return lines;
}

function buildDetailsBody(state) {
  const stepEntry = getSelectedStepEntry(state);
  if (!stepEntry) {
    return ['No step selected.'];
  }
  const desc = state.details;
  const snap = desc?.snapshot ?? stepEntry.snapshot ?? {};
  const result = desc?.result ?? null;
  const lines = [
    `Step: ${stepEntry.id} | Status: ${isNonEmptyString(snap?.status) ? snap.status : stepEntry.status}`,
    `Agent: ${desc?.agent ?? stepEntry.agent} | Access: ${desc?.access ?? stepEntry.def?.access ?? MISSING} | Accept: ${desc?.accept ?? stepEntry.def?.accept ?? MISSING}`,
    `Attempt: ${formatAttempt(snap)} | Dispatch: ${snap?.dispatchId ?? MISSING} | Task: ${snap?.taskId ?? MISSING} | Window: ${formatWindow(snap)}`,
    `Started: ${formatTimestamp(snap?.startedAt)} | Ended: ${formatTimestamp(snap?.endedAt)} | Last activity: ${formatTimestamp(snap?.lastActivityAt)} | Stalled: ${formatStalled(snap)}`,
    `Spec file: ${desc?.specFile ?? snap?.specFile ?? MISSING}`,
    `Depends on: ${Array.isArray(desc?.dependsOn) && desc.dependsOn.length > 0 ? desc.dependsOn.join(', ') : MISSING}`,
    `Paths: ${Array.isArray(desc?.paths) && desc.paths.length > 0 ? desc.paths.join(', ') : MISSING}`,
  ];

  const reason = deriveBlockReason(stepEntry, state.plan, state.snapshot);
  lines.push(`Reason: ${reason}`);

  if (snap?.question && isNonEmptyString(snap.question.text)) {
    lines.push(`Question (${snap.question.messageId ?? MISSING}): ${snap.question.text}`);
  } else {
    lines.push(`Question: ${MISSING}`);
  }

  const attempts = Array.isArray(snap?.attempts) ? snap.attempts : [];
  if (attempts.length > 0) {
    lines.push('Previous attempts:');
    for (const prev of attempts) {
      lines.push(
        `  #${prev?.attempt ?? MISSING} | ${prev?.status ?? MISSING} | ${prev?.dispatchId ?? MISSING} | ${prev?.reason ?? MISSING}`,
      );
    }
  } else {
    lines.push(`Previous attempts: ${MISSING}`);
  }

  const summaryText = result?.summary ?? snap?.summary;
  lines.push(`Summary: ${isNonEmptyString(summaryText) ? summaryText : MISSING}`);

  const evidence = Array.isArray(result?.evidence) && result.evidence.length > 0
    ? result.evidence
    : Array.isArray(snap?.evidence) && snap.evidence.length > 0
      ? snap.evidence
      : [];
  if (evidence.length > 0) {
    lines.push('Evidence:');
    for (const item of evidence) {
      lines.push(`  - ${typeof item === 'string' ? item : JSON.stringify(item)}`);
    }
  } else {
    lines.push(`Evidence: ${MISSING}`);
  }

  const checks = Array.isArray(result?.checks) && result.checks.length > 0
    ? result.checks
    : Array.isArray(snap?.checks) && snap.checks.length > 0
      ? snap.checks
      : [];
  if (checks.length > 0) {
    lines.push('Checks:');
    for (const check of checks) {
      lines.push(
        `  - ${check?.name ?? MISSING}: ${check?.status ?? MISSING} (${check?.evidence ?? MISSING})`,
      );
    }
  } else {
    lines.push(`Checks: ${MISSING}`);
  }

  lines.push('Timeline:');
  if (Array.isArray(state.events) && state.events.length > 0) {
    for (const evt of state.events) {
      lines.push(
        `  #${evt.seq ?? MISSING} ${formatTimestamp(evt.time)} ${evt.type ?? MISSING} att:${evt.attempt ?? MISSING}`,
      );
    }
  } else {
    lines.push(`  ${MISSING}`);
  }
  return lines;
}

function buildOutputBody(state) {
  const lines = [`Recent output (${state.outputTabName ?? MISSING}):`];
  if (state.outputError) {
    lines.push(state.outputError);
    return lines;
  }
  if (state.outputText === null) {
    lines.push('Loading...');
    return lines;
  }
  if (state.outputText.length === 0) {
    lines.push('(empty output)');
    return lines;
  }
  for (const line of state.outputText.split(/\r?\n/)) {
    lines.push(line);
  }
  return lines;
}

function buildFocusBody(state) {
  const info = state.focusInfo;
  if (!info) {
    return ['Switching to worker tab...'];
  }
  return info.lines;
}

function buildConfirmBody(state) {
  const confirm = state.confirm;
  if (!confirm) {
    return [];
  }
  if (confirm.kind === 'retry') {
    return [
      `Retry step: ${confirm.stepId} (attempt ${confirm.expectedAttempt})`,
      `Old failure: ${confirm.oldFailure}`,
      `Affected downstream: ${confirm.downstream.length > 0 ? confirm.downstream.join(', ') : MISSING}`,
      `Write paths: ${confirm.writePaths.length > 0 ? confirm.writePaths.join(', ') : MISSING}`,
      'Confirm retry? Press y to submit retry, n or Esc to cancel.',
    ];
  }
  if (confirm.kind === 'skip') {
    return [
      `Skip step: ${confirm.stepId} (status: ${confirm.stepStatus}, attempt ${confirm.expectedAttempt})`,
      `Affected downstream: ${confirm.downstream.length > 0 ? confirm.downstream.join(', ') : MISSING}`,
      'Confirm skip? Press y to submit skip, n or Esc to cancel.',
    ];
  }
  if (confirm.kind === 'stop-1') {
    return [
      `Stop workflow: ${confirm.workflowId} (step 1 of 2)`,
      `Scope: ${confirm.activeIds.length} active step(s) [${confirm.activeIds.length > 0 ? confirm.activeIds.join(', ') : 'none'}] of ${confirm.allCount} total.`,
      'Press y to continue to final confirmation, n or Esc to cancel.',
    ];
  }
  if (confirm.kind === 'stop-2') {
    const scopeText =
      confirm.activeIds.length > 0 ? confirm.activeIds.join(', ') : `workflow ${confirm.workflowId}`;
    return [
      `FINAL CONFIRMATION - STOP ${confirm.workflowId} (step 2 of 2)`,
      `This will request stopping scope: ${confirm.workflowId} (${scopeText}).`,
      'Press y to STOP now, n or Esc to cancel.',
    ];
  }
  return [];
}

function buildKeyHints(state) {
  if (state.view === 'list') {
    return 'Up/Down move | Enter open | [*] = this session | Esc close (never cancels)';
  }
  if (state.view === 'workflow') {
    const stepEntry = getSelectedStepEntry(state);
    const wfActions = getCurrentWorkflowActions(state);
    const stepActions = getCurrentStepActions(state, stepEntry);
    const parts = ['Up/Down move', 'Enter details', 'c output', 'o focus'];
    if (wfActions.includes('pause')) {
      parts.push('p pause');
    } else if (wfActions.includes('resume')) {
      parts.push('p resume');
    }
    if (stepActions.includes('retry')) {
      parts.push('r retry');
    }
    if (stepActions.includes('skip')) {
      parts.push('s skip');
    }
    if (wfActions.includes('stop')) {
      parts.push('x stop');
    }
    parts.push('Esc back');
    return parts.join(' | ');
  }
  if (state.view === 'details') {
    const stepEntry = getSelectedStepEntry(state);
    const stepActions = getCurrentStepActions(state, stepEntry);
    const parts = ['Up/Down scroll', 'c output', 'o focus'];
    if (stepActions.includes('accept')) {
      parts.push('a accept');
    }
    if (stepActions.includes('reject')) {
      parts.push('e reject');
    }
    if (stepActions.includes('reply')) {
      parts.push('q reply');
    }
    if (stepActions.includes('retry')) {
      parts.push('r retry');
    }
    if (stepActions.includes('skip')) {
      parts.push('s skip');
    }
    parts.push('Esc back');
    return parts.join(' | ');
  }
  if (state.view === 'output') {
    return 'Up/Down scroll | r refresh | o focus | Esc back';
  }
  if (state.view === 'focus') {
    return 'Up/Down scroll | Esc back';
  }
  if (state.view === 'confirm') {
    return 'y confirm | n/Esc cancel';
  }
  if (state.view === 'input') {
    return 'Enter submit | Backspace delete | Esc cancel';
  }
  return 'Esc back';
}

export function renderScreenLines(state, { width = 80, height = 24 } = {}) {
  const safeWidth = Math.max(10, Math.floor(width));
  const safeHeight = Math.max(6, Math.floor(height));

  let title = 'orca-workflow';
  let bodyLines = [];
  if (state.view === 'list') {
    title = 'orca-workflow - Local workflows';
    bodyLines = buildListBody(state);
  } else if (state.view === 'workflow') {
    title = `orca-workflow - ${state.workflowId ?? MISSING}`;
    bodyLines = buildWorkflowBody(state);
  } else if (state.view === 'details') {
    const stepEntry = getSelectedStepEntry(state);
    title = `orca-workflow - ${state.workflowId ?? MISSING} / ${stepEntry?.id ?? MISSING}`;
    bodyLines = buildDetailsBody(state);
  } else if (state.view === 'output') {
    const stepEntry = getSelectedStepEntry(state);
    title = `orca-workflow - Output ${stepEntry?.id ?? MISSING}`;
    bodyLines = buildOutputBody(state);
  } else if (state.view === 'focus') {
    const stepEntry = getSelectedStepEntry(state);
    title = `orca-workflow - Focus ${stepEntry?.id ?? MISSING}`;
    bodyLines = buildFocusBody(state);
  } else if (state.view === 'confirm') {
    title = `orca-workflow - Confirm ${state.confirm?.kind ?? ''}`;
    bodyLines = buildConfirmBody(state);
  } else if (state.view === 'input') {
    const stepEntry = getSelectedStepEntry(state);
    title = `orca-workflow - ${state.input?.action ?? 'input'} ${stepEntry?.id ?? MISSING}`;
    bodyLines = buildDetailsBody(state);
  }

  const headerLines = [truncateLine(title, safeWidth), truncateLine('-'.repeat(Math.min(safeWidth, 80)), safeWidth)];

  const footerLines = [];
  const controlLine = formatControlStatus(state.pendingControl);
  if (controlLine) {
    footerLines.push(truncateLine(controlLine, safeWidth));
  }
  if (isNonEmptyString(state.notice)) {
    footerLines.push(truncateLine(state.notice, safeWidth));
  }
  if (state.view === 'input' && state.input) {
    if (isNonEmptyString(state.input.error)) {
      footerLines.push(truncateLine(`Error: ${state.input.error}`, safeWidth));
    }
    footerLines.push(truncateLine(`${state.input.prompt}${state.input.value}_`, safeWidth));
  }
  footerLines.push(truncateLine(buildKeyHints(state), safeWidth));

  const bodyBudget = Math.max(1, safeHeight - headerLines.length - footerLines.length);
  const wrappedBody = [];
  let selectedStart = -1;
  let selectedEnd = -1;
  const selectedRowIndex =
    state.view === 'list' && state.workflows.length > 0
      ? state.listIndex
      : state.view === 'workflow' && state.steps.length > 0
        ? state.stepIndex + 1
        : -1;

  for (let i = 0; i < bodyLines.length; i += 1) {
    const start = wrappedBody.length;
    for (const part of wrapLine(bodyLines[i], safeWidth)) {
      wrappedBody.push(part);
    }
    if (i === selectedRowIndex) {
      selectedStart = start;
      selectedEnd = wrappedBody.length - 1;
    }
  }

  const maxOffset = Math.max(0, wrappedBody.length - bodyBudget);
  let offset = Math.min(Math.max(0, state.scrollOffset), maxOffset);
  if (selectedStart >= 0 && wrappedBody.length > bodyBudget) {
    if (selectedStart < offset) {
      offset = selectedStart;
    } else if (selectedEnd >= offset + bodyBudget) {
      offset = Math.min(maxOffset, selectedEnd - bodyBudget + 1);
    }
  }
  const visibleBody = wrappedBody.slice(offset, offset + bodyBudget);
  if (wrappedBody.length > bodyBudget) {
    const endLine = Math.min(wrappedBody.length, offset + bodyBudget);
    headerLines[0] = truncateLine(`${title} [${offset + 1}-${endLine}/${wrappedBody.length}]`, safeWidth);
  }

  return [...headerLines, ...visibleBody, ...footerLines].map((line) => truncateLine(line, safeWidth));
}

export function parseTerminalKey(data, keybindings = null) {
  if (typeof data !== 'string' || data.length === 0) {
    return null;
  }
  if (data === '\x1b[A' || data === '\x1bOA' || keybindings?.matches?.(data, 'tui.select.up')) {
    return 'up';
  }
  if (data === '\x1b[B' || data === '\x1bOB' || keybindings?.matches?.(data, 'tui.select.down')) {
    return 'down';
  }
  if (data === '\r' || data === '\n') {
    return 'enter';
  }
  if (data === '\x1b') {
    return 'escape';
  }
  if (data === '\x7f' || data === '\b') {
    return 'backspace';
  }
  if (data.length === 1 && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127) {
    return `char:${data}`;
  }
  if (data.charCodeAt(0) !== ESC_CODE && !/[\x00-\x1f\x7f]/.test(data)) {
    return `char:${data}`;
  }
  return null;
}

function formatSavedResultLines(result, workflowId) {
  const lines = [];
  if (result === null) {
    lines.push(`Saved result: ${MISSING}`);
    lines.push(`Query: ${formatCliCommand(`result ${workflowId} --json`)}`);
    return lines;
  }
  lines.push(`Saved result v${result.version ?? 1}: ${result.status ?? 'unknown'}`);
  if (isPlainObject(result.steps)) {
    for (const [id, entry] of Object.entries(result.steps)) {
      lines.push(`  ${id}: ${entry?.verdict ?? entry?.status ?? 'unknown'}`);
      if (isNonEmptyString(entry?.summary)) {
        lines.push(`    summary: ${entry.summary}`);
      }
    }
  }
  lines.push(`Full result: ${formatCliCommand(`result ${workflowId} --json`)}`);
  return lines;
}

export function createWorkflowScreenController({
  store,
  sessionId = null,
  getOrca = () => null,
  env = process.env,
  home = undefined,
  submitControlFn = submitControl,
  onControlSubmitted = null,
  onChange = () => {},
  onClose = () => {},
  now = () => Date.now(),
} = {}) {
  let state = createScreenState({
    sessionId,
    workflows: loadListRows(store, sessionId),
    nowMs: now(),
  });
  let closed = false;
  let lastSnapshotKey = null;
  let lastDetailsKey = null;

  function emit() {
    if (!closed) {
      onChange();
    }
  }

  function refreshPendingControl() {
    if (!state.pendingControl || !state.workflowId || state.pendingControl.state !== 'sent') {
      return false;
    }
    try {
      const outcome = controlOutcome({
        store,
        workflowId: state.workflowId,
        requestId: state.pendingControl.requestId,
      });
      if (outcome.state === 'applied' || outcome.state === 'rejected') {
        state = {
          ...state,
          pendingControl: {
            ...state.pendingControl,
            state: outcome.state,
            reason: outcome.reason ?? null,
          },
        };
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  function refreshWorkflowData(workflowId, { force = false } = {}) {
    const snapshot = safeRead(() => store.readSnapshot(workflowId), null);
    const seq = typeof snapshot?.lastSeq === 'number' ? snapshot.lastSeq : null;
    const key = seq === null ? null : `${workflowId}:${seq}`;
    if (!force && state.workflowId === workflowId && key !== null && key === lastSnapshotKey) {
      const pendingChanged = refreshPendingControl();
      return { changed: false, pendingChanged };
    }
    const plan = safeRead(() => store.readPlan(workflowId), null);
    const latestResult = safeRead(() => store.readLatestResult(workflowId), null);
    const steps = orderSteps(plan, snapshot);
    const shownAttemptByStep = state.workflowId === workflowId ? { ...state.shownAttemptByStep } : {};
    if (state.view === 'workflow' || state.view === 'list' || state.workflowId !== workflowId) {
      for (const entry of steps) {
        const attempt = entry.snapshot?.attempt;
        if (typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0) {
          shownAttemptByStep[entry.id] = attempt;
        }
      }
    }
    lastSnapshotKey = key;
    state = {
      ...state,
      workflowId,
      plan,
      snapshot,
      latestResult,
      steps,
      stepIndex: steps.length === 0 ? 0 : Math.min(state.stepIndex, steps.length - 1),
      shownAttemptByStep,
      nowMs: now(),
    };
    const pendingChanged = refreshPendingControl();
    return { changed: true, pendingChanged };
  }

  function refreshDetailsData(workflowId, stepId, { force = false } = {}) {
    const seq = typeof state.snapshot?.lastSeq === 'number' ? state.snapshot.lastSeq : null;
    const key = seq === null ? null : `${workflowId}:${stepId}:${seq}`;
    if (!force && key !== null && key === lastDetailsKey) {
      return false;
    }
    const details = safeRead(() => describeStep({ store, workflowId, stepId }), null);
    const eventsResult = safeRead(() => store.readEvents(workflowId), { events: [] });
    const events = Array.isArray(eventsResult?.events)
      ? eventsResult.events.filter((evt) => evt?.stepId === stepId)
      : [];
    lastDetailsKey = key;
    state = {
      ...state,
      details,
      events,
      nowMs: now(),
    };
    return true;
  }

  async function runEffect(effect) {
    if (effect.type === 'close') {
      closed = true;
      onClose();
      return;
    }
    if (effect.type === 'refreshList') {
      const workflows = loadListRows(store, sessionId);
      state = {
        ...state,
        workflows,
        listIndex: workflows.length === 0 ? 0 : Math.min(state.listIndex, workflows.length - 1),
        nowMs: now(),
      };
      emit();
      return;
    }
    if (effect.type === 'loadWorkflow') {
      refreshWorkflowData(effect.workflowId, { force: true });
      emit();
      return;
    }
    if (effect.type === 'loadDetails') {
      refreshWorkflowData(effect.workflowId, { force: true });
      refreshDetailsData(effect.workflowId, effect.stepId, { force: true });
      emit();
      return;
    }
    if (effect.type === 'submitControl') {
      const currentStatus = statusFromSnapshot(state.snapshot);
      const isSettledRetry =
        effect.action === 'retry' &&
        (currentStatus === 'succeeded' || currentStatus === 'failed' || currentStatus === 'cancelled');
      state = {
        ...state,
        notice: isSettledRetry ? 'retry: starting coordinator...' : `${effect.action}: sending request...`,
      };
      emit();
      try {
        const res = await submitControlFn({
          store,
          workflowId: effect.workflowId,
          action: effect.action,
          stepId: effect.stepId,
          expectedAttempt: effect.stepId === null ? undefined : effect.expectedAttempt,
          params: effect.params ?? {},
          env,
          home,
        });
        state = {
          ...state,
          pendingControl: {
            requestId: res.requestId,
            action: effect.action,
            stepId: effect.stepId,
            expectedAttempt: res.expectedAttempt,
            state: 'sent',
            reason: null,
          },
          notice: null,
        };
        refreshPendingControl();
        if (typeof onControlSubmitted === 'function') {
          onControlSubmitted({
            workflowId: effect.workflowId,
            action: effect.action,
            stepId: effect.stepId,
            res,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state = {
          ...state,
          notice: `${effect.action} rejected: ${message}`,
        };
      }
      refreshWorkflowData(effect.workflowId, { force: true });
      emit();
      return;
    }
    if (effect.type === 'workerRead') {
      const step = effect.stepEntry?.snapshot ?? null;
      const tabName = formatTabName({
        workflowId: effect.workflowId,
        stepId: effect.stepEntry?.id ?? MISSING,
        step,
      });
      const dispatchId = step?.dispatchId;
      const cliFallback = isNonEmptyString(dispatchId)
        ? `CLI: orca orchestration worker-read --dispatch ${dispatchId} --json | ${formatCliCommand(`inspect ${effect.workflowId} ${effect.stepEntry.id} --json`)}`
        : `CLI: ${formatCliCommand(`inspect ${effect.workflowId} ${effect.stepEntry.id} --json`)}`;
      const orca = getOrca();
      if (!isNonEmptyString(dispatchId)) {
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `No dispatchId yet for tab ${tabName}.\n${cliFallback}`,
          outputText: null,
        };
        emit();
        return;
      }
      if (!orca || typeof orca.workerRead !== 'function') {
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `workerRead is unavailable. Tab: ${tabName}\n${cliFallback}`,
          outputText: null,
        };
        emit();
        return;
      }
      try {
        const res = await orca.workerRead({ dispatchId, maxBytes: DEFAULT_OUTPUT_MAX_BYTES });
        state = {
          ...state,
          outputTabName: tabName,
          outputText: typeof res?.text === 'string' ? res.text : '',
          outputError: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `Failed to read output (${message}). Tab: ${tabName}\n${cliFallback}`,
          outputText: null,
        };
      }
      emit();
      return;
    }
    if (effect.type === 'terminalSwitch') {
      const step = effect.stepEntry?.snapshot ?? null;
      const stepId = effect.stepEntry?.id ?? MISSING;
      const terminal = isNonEmptyString(step?.terminal)
        ? step.terminal
        : isNonEmptyString(state.details?.snapshot?.terminal) && state.details?.id === stepId
          ? state.details.snapshot.terminal
          : null;
      const effectiveStep = terminal && !isNonEmptyString(step?.terminal)
        ? { ...(step ?? {}), terminal }
        : step;
      const tabName = formatTabName({
        workflowId: effect.workflowId,
        stepId,
        step: effectiveStep,
      });
      if (effectiveStep?.window === 'recycled') {
        const result = safeRead(() => store.readLatestResult(effect.workflowId), null);
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              `Window recycled for tab: ${tabName}`,
              ...formatSavedResultLines(result, effect.workflowId),
            ],
          },
        };
        emit();
        return;
      }
      const cliFallback = isNonEmptyString(terminal)
        ? `CLI: orca terminal switch --terminal ${terminal}`
        : `CLI: ${formatCliCommand(`inspect ${effect.workflowId} ${stepId} --json`)}`;
      const orca = getOrca();
      if (!isNonEmptyString(terminal) || !orca || typeof orca.terminalSwitch !== 'function') {
        const reason = !isNonEmptyString(terminal)
          ? 'Terminal handle is not available for this step.'
          : 'terminalSwitch is unavailable in this Orca client.';
        const result = safeRead(() => store.readLatestResult(effect.workflowId), null);
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              `${reason}`,
              `Tab: ${tabName}`,
              `Alternatives: press c for recent output, or check saved result below.`,
              cliFallback,
              ...formatSavedResultLines(result, effect.workflowId),
            ],
          },
        };
        emit();
        return;
      }
      try {
        await orca.terminalSwitch({ terminal });
        state = {
          ...state,
          focusInfo: {
            switched: true,
            tabName,
            lines: [`Focused tab: ${tabName}`],
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const result = safeRead(() => store.readLatestResult(effect.workflowId), null);
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              `Could not focus tab (${message}).`,
              `Tab: ${tabName}`,
              `Alternatives: press c for recent output, or check saved result below.`,
              cliFallback,
              ...formatSavedResultLines(result, effect.workflowId),
            ],
          },
        };
      }
      emit();
    }
  }

  return {
    getState() {
      return state;
    },
    render(width, height = 24) {
      return renderScreenLines(state, { width, height });
    },
    async handleKey(key) {
      const next = handleScreenKey(state, key);
      state = next.state;
      emit();
      for (const effect of next.effects) {
        await runEffect(effect);
      }
    },
    refresh() {
      if (closed) {
        return;
      }
      let shouldEmit = false;
      if (state.view === 'list') {
        const workflows = loadListRows(store, sessionId);
        state = {
          ...state,
          workflows,
          listIndex: workflows.length === 0 ? 0 : Math.min(state.listIndex, workflows.length - 1),
          nowMs: now(),
        };
        shouldEmit = true;
      } else if (state.workflowId) {
        const { changed, pendingChanged } = refreshWorkflowData(state.workflowId);
        let detailsChanged = false;
        if (state.view === 'details' && changed) {
          const stepEntry = getSelectedStepEntry(state);
          if (stepEntry) {
            detailsChanged = refreshDetailsData(state.workflowId, stepEntry.id);
          }
        }
        shouldEmit = changed || pendingChanged || detailsChanged;
      }
      if (shouldEmit) {
        emit();
      }
    },
    dispose() {
      closed = true;
    },
  };
}

export async function openWorkflowScreen({
  ctx,
  store,
  sessionId = null,
  getOrca = () => null,
  env = process.env,
  home = undefined,
  submitControlFn = submitControl,
  onControlSubmitted = null,
  refreshMs = 500,
}) {
  if (ctx?.mode !== 'tui' || typeof ctx?.ui?.custom !== 'function') {
    ctx?.ui?.notify?.(
      `/orca-workflow requires interactive TUI mode; use: ${formatCliCommand('list --json')}`,
      'warning',
    );
    return;
  }

  await ctx.ui.custom((tui, _theme, keybindings, done) => {
    let focused = true;
    let finished = false;
    let refreshTimer = null;

    function finish(invokeDone) {
      if (finished) {
        return;
      }
      finished = true;
      focused = false;
      if (refreshTimer !== null) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      controller.dispose();
      if (invokeDone) {
        done(undefined);
      }
    }

    const controller = createWorkflowScreenController({
      store,
      sessionId,
      getOrca,
      env,
      home,
      submitControlFn,
      onControlSubmitted,
      onChange() {
        tui?.requestRender?.();
      },
      onClose() {
        finish(true);
      },
    });

    refreshTimer = setInterval(() => {
      if (!finished) {
        controller.refresh();
      }
    }, refreshMs);
    if (typeof refreshTimer.unref === 'function') {
      refreshTimer.unref();
    }

    return {
      get focused() {
        return focused;
      },
      set focused(value) {
        focused = Boolean(value);
      },
      render(width) {
        const rows = typeof tui?.terminal?.rows === 'number' && tui.terminal.rows > 0
          ? Math.max(8, tui.terminal.rows - 2)
          : 24;
        return controller.render(width, rows);
      },
      handleInput(data) {
        const key = parseTerminalKey(data, keybindings);
        if (key !== null) {
          void controller.handleKey(key);
        }
      },
      invalidate() {},
      dispose() {
        finish(false);
      },
    };
  });
}
