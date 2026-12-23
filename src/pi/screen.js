import fs from 'node:fs';
import path from 'node:path';
import { statusFromSnapshot } from '../cli/args.js';
import {
  affectedDownstream,
  availableActions,
  computeStopScope,
  controlOutcome,
  describeStep,
  executeResume,
  planResumeAction,
  refreshStepForControl,
  resultMatchesCurrentAttempt,
  submitControl,
} from '../control/index.js';
import { isValidWorkflowId } from '../store/workflow-id.js';
import { getStepTitle, getWorkflowTitle, summarizeSnapshot } from './format.js';

const DEFAULT_OUTPUT_MAX_BYTES = 4096;
const RETRY_PROBE_INTERVAL_MS = 5000;
const ESC_CODE = 27;
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const CONTROL_STRING = new RegExp('(?:\\x1b[PX\\]^_]|[\\x90\\x98\\x9d-\\x9f])[\\s\\S]*?(?:\\x07|\\x1b\\\\|\\x9c|$)', 'g');
const CSI_PATTERN = new RegExp('(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]', 'g');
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
    (codePoint >= 0x1100 &&
      (codePoint <= 0x115f ||
        codePoint === 0x2329 ||
        codePoint === 0x232a ||
        (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
        (codePoint >= 0x2630 && codePoint <= 0x2637) ||
        (codePoint >= 0x268a && codePoint <= 0x268f) ||
        (codePoint >= 0xa960 && codePoint <= 0xa97c) ||
        (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
        (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
        (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
        (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
        (codePoint >= 0xff00 && codePoint <= 0xff60) ||
        (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
        (codePoint >= 0x16fe0 && codePoint <= 0x18df2) ||
        (codePoint >= 0x1aff0 && codePoint <= 0x1b2fb) ||
        (codePoint >= 0x1d300 && codePoint <= 0x1d376) ||
        (codePoint >= 0x1f200 && codePoint <= 0x1f265) ||
        (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
        (codePoint >= 0x20000 && codePoint <= 0x3fffd))) ||
    EMOJI_PRESENTATION.test(String.fromCodePoint(codePoint))
  ) {
    return 2;
  }
  return 1;
}

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(CONTROL_STRING, '')
    .replace(CSI_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[^\P{Cc}\n]/gu, '');
}

function formatAgentWait(step) {
  if (isPlainObject(step?.agentWait)) {
    const label = step.agentWait.kind ?? step.agentWait.reason ?? step.agentWait.source ?? 'native prompt';
    return `WAITING (${stripAnsi(label)}) — open the worker tab to respond`;
  }
  if (step && Object.hasOwn(step, 'agentWait') && step.agentWait === null) {
    return 'none (observed)';
  }
  return 'unobserved';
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

function formatInputLine(prompt, value, maxWidth) {
  const limit = Math.max(1, Math.floor(maxWidth));
  const plainPrompt = stripAnsi(prompt).replace(/[\r\n]/g, ' ');
  const plainValue = stripAnsi(value).replace(/[\r\n]/g, ' ');
  const full = `${plainPrompt}${plainValue}_`;
  if (visibleWidth(full) <= limit) {
    return full;
  }
  const promptWidth = visibleWidth(plainPrompt);
  const minTailBudget = Math.min(limit, 4);
  const shownPrompt = promptWidth <= limit - minTailBudget
    ? plainPrompt
    : limit > minTailBudget
      ? truncateLine(plainPrompt, limit - minTailBudget)
      : '';
  const shownPromptWidth = visibleWidth(shownPrompt);
  const available = Math.max(1, limit - shownPromptWidth);
  const tailChars = [...`${plainValue}_`];
  const tailWidth = tailChars.reduce((sum, ch) => sum + charDisplayWidth(ch.codePointAt(0)), 0);
  if (tailWidth <= available) {
    return `${shownPrompt}${plainValue}_`;
  }
  const marker = available > 1 ? '…' : '';
  const tailBudget = Math.max(1, available - marker.length);
  let width = 0;
  let start = tailChars.length;
  while (start > 0) {
    const ch = tailChars[start - 1];
    const chWidth = charDisplayWidth(ch.codePointAt(0));
    if (width + chWidth > tailBudget) {
      break;
    }
    width += chWidth;
    start -= 1;
  }
  return `${shownPrompt}${marker}${tailChars.slice(start).join('')}`;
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

export function formatTabName({ title, stepId, step, plan } = {}) {
  if (isNonEmptyString(title)) {
    return stripAnsi(title).replace(/\n/g, ' ').trim();
  }
  if (isNonEmptyString(step?.title)) {
    return stripAnsi(step.title).replace(/\n/g, ' ').trim();
  }
  if (isNonEmptyString(stepId)) {
    return stripAnsi(getStepTitle(plan, stepId)).replace(/\n/g, ' ').trim();
  }
  return 'step';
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
      blockers.push(`${getStepTitle(plan, depId)} (${depStatus})`);
    }
  }
  if (blockers.length > 0) {
    return `blocked by ${blockers.join(', ')}`;
  }
  if (stepEntry?.status === 'pending' && snapshot?.paused === true) {
    return 'paused';
  }
  if (Array.isArray(plan?.steps) && stepEntry?.status === 'pending' && deps.length > 0) {
    const waiting = deps
      .filter((depId) => snapshotSteps[depId]?.status !== 'accepted')
      .map((depId) => getStepTitle(plan, depId));
    if (waiting.length > 0) {
      return `waiting on ${waiting.join(', ')}`;
    }
  }
  return MISSING;
}

function readSnapshotStamp(store, workflowId) {
  if (!isNonEmptyString(store?.root) || !isValidWorkflowId(workflowId)) {
    return null;
  }
  const snapshotPath = path.join(store.root, 'workflows', workflowId, 'snapshot.json');
  try {
    const stat = fs.statSync(snapshotPath, { bigint: true });
    return `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return 'missing';
    }
    return null;
  }
}

function formatLocalTimestamp(value) {
  if (!isNonEmptyString(value)) {
    return '';
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return '';
  }
  const date = new Date(parsed);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatListTitle(plan, createdAt) {
  if (isNonEmptyString(plan?.title)) {
    return stripAnsi(plan.title).replace(/\n/g, ' ').trim();
  }
  const localTime = formatLocalTimestamp(createdAt);
  return localTime ? `Untitled ${localTime}` : 'Untitled';
}

function listRowsEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a !== b &&
      (a.workflowId !== b.workflowId ||
        a.title !== b.title ||
        a.createdAt !== b.createdAt ||
        a.status !== b.status ||
        a.accepted !== b.accepted ||
        a.total !== b.total ||
        a.pendingHuman !== b.pendingHuman ||
        a.fromThisSession !== b.fromThisSession)
    ) {
      return false;
    }
  }
  return true;
}

function resolveListIndex(workflows, selectedWorkflowId, previousIndex) {
  if (workflows.length === 0) {
    return 0;
  }
  if (selectedWorkflowId !== null) {
    const nextIndex = workflows.findIndex((row) => row.workflowId === selectedWorkflowId);
    if (nextIndex >= 0) {
      return nextIndex;
    }
  }
  return Math.min(Math.max(0, previousIndex), workflows.length - 1);
}

function elapsedDisplayChanged(steps, previousNowMs, nextNowMs) {
  for (const entry of steps) {
    const snap = entry.snapshot;
    if (isNonEmptyString(snap?.startedAt) && !isNonEmptyString(snap?.endedAt)) {
      if (formatElapsed(snap.startedAt, null, previousNowMs) !== formatElapsed(snap.startedAt, null, nextNowMs)) {
        return true;
      }
    }
  }
  return false;
}

export function loadListRows(store, sessionId = null, cache = null) {
  const entries = safeRead(() => store.listWorkflows(), []);
  const liveIds = cache ? new Set() : null;
  const rows = entries.map((entry) => {
    const workflowId = entry.workflowId;
    if (liveIds) {
      liveIds.add(workflowId);
    }
    const createdAt = entry.createdAt ?? MISSING;
    const cached = cache?.get(workflowId) ?? null;
    const stamp = cache ? readSnapshotStamp(store, workflowId) : null;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.createdAt === createdAt &&
      stamp !== null &&
      cached.stamp === stamp
    ) {
      return cached.row;
    }
    const plan = cached ? null : safeRead(() => store.readPlan(workflowId), null);
    const title = cached ? cached.title : formatListTitle(plan, createdAt);
    const planStepsCount = cached
      ? cached.planStepsCount
      : (Array.isArray(plan?.steps) ? plan.steps.length : 0);
    const fromThisSession = cached && cached.sessionId === sessionId
      ? cached.fromThisSession
      : matchesSession(safeRead(() => store.readSource(workflowId), null), sessionId);
    const snapshot = stamp === 'missing' ? null : safeRead(() => store.readSnapshot(workflowId), null);
    const summary = summarizeSnapshot(snapshot);
    const total = Math.max(summary.total, planStepsCount);
    const status = statusFromSnapshot(snapshot);
    const row = {
      workflowId,
      title,
      createdAt,
      status,
      accepted: summary.accepted,
      total,
      pendingHuman: summary.pendingHuman,
      fromThisSession,
    };
    if (cache) {
      cache.set(workflowId, {
        sessionId,
        createdAt,
        title,
        planStepsCount,
        fromThisSession,
        stamp,
        row,
      });
    }
    return row;
  });
  if (cache && liveIds) {
    for (const id of cache.keys()) {
      if (!liveIds.has(id)) {
        cache.delete(id);
      }
    }
  }
  return rows;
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

export function formatControlStatus(pendingControl, plan = null) {
  if (!pendingControl) {
    return null;
  }
  const label = pendingControl.stepId
    ? (isNonEmptyString(pendingControl.stepTitle) ? pendingControl.stepTitle : getStepTitle(plan, pendingControl.stepId))
    : null;
  const target = label ? `${pendingControl.action} ${label}` : pendingControl.action;
  if (pendingControl.state === 'sent') {
    return `${target}: request sent`;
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
    expectedDispatchId: stepEntry.snapshot?.dispatchId ?? null,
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
    expectedDispatchId: stepEntry.snapshot?.dispatchId ?? null,
    downstream,
    stepStatus: stepEntry.status,
  };
}

function buildStopScope(state) {
  const scope = computeStopScope(state.snapshot);
  return {
    workflowId: state.workflowId,
    stopScope: scope,
    activeIds: scope.active.map((entry) => entry.stepId),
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

function isScrollableView(view) {
  return view === 'details' || view === 'output' || view === 'focus';
}

function nextScrollOffset(currentOffset, delta, maxScrollOffset) {
  const bounded =
    typeof maxScrollOffset === 'number'
      ? Math.min(Math.max(0, currentOffset), Math.max(0, maxScrollOffset))
      : Math.max(0, currentOffset);
  const next = Math.max(0, bounded + delta);
  return typeof maxScrollOffset === 'number'
    ? Math.min(next, Math.max(0, maxScrollOffset))
    : next;
}

export function handleScreenKey(state, key, { maxScrollOffset = null } = {}) {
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
            expectedDispatchId: input.expectedDispatchId,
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
    if (key.startsWith('paste:')) {
      const text = key.slice(6);
      return {
        state: {
          ...state,
          input: { ...input, value: input.value + text, error: null },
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
              params: confirm.stopScope ? { stopScope: confirm.stopScope } : {},
            },
          ],
        };
      }
      if (confirm.kind === 'resume-takeover') {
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
              action: 'resume',
              expectedMode: 'takeover',
              stepId: null,
              workflowId: state.workflowId,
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
              expectedDispatchId: confirm.expectedDispatchId,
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
        state: { ...state, scrollOffset: nextScrollOffset(state.scrollOffset, -1, maxScrollOffset) },
        effects: [],
      };
    }
    if (key === 'down' || key === 'char:j') {
      return {
        state: { ...state, scrollOffset: nextScrollOffset(state.scrollOffset, 1, maxScrollOffset) },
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
            title: getStepTitle(state.plan, stepEntry.id),
            stepId: stepEntry.id,
            step: stepEntry.snapshot,
            plan: state.plan,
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
      if (state.resumePlan?.mode === 'takeover' || state.resumePlan?.mode === 'refuse') {
        if (state.resumePlan.mode === 'refuse') {
          return {
            state: {
              ...state,
              notice: state.resumePlan.message,
            },
            effects: [],
          };
        }
        return {
          state: {
            ...state,
            view: 'confirm',
            previousView: 'workflow',
            confirm: {
              kind: 'resume-takeover',
              workflowId: state.workflowId,
              status: state.resumePlan.status,
              wasPaused: state.resumePlan.wasPaused,
            },
            scrollOffset: 0,
          },
          effects: [],
        };
      }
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
        state: { ...state, scrollOffset: nextScrollOffset(state.scrollOffset, -1, maxScrollOffset) },
        effects: [],
      };
    }
    if (key === 'down' || key === 'char:j') {
      return {
        state: { ...state, scrollOffset: nextScrollOffset(state.scrollOffset, 1, maxScrollOffset) },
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
            expectedDispatchId: stepEntry.snapshot?.dispatchId ?? null,
            params: {},
          },
        ],
      };
    }
    if (key === 'char:e' && stepActions.includes('reject')) {
      const stepTitle = getStepTitle(state.plan, stepEntry.id);
      return {
        state: {
          ...state,
          view: 'input',
          previousView: 'details',
          input: {
            action: 'reject',
            stepId: stepEntry.id,
            expectedAttempt: shownAttempt,
            expectedDispatchId: stepEntry.snapshot?.dispatchId ?? null,
            prompt: `Reject reason for ${stepTitle}: `,
            value: '',
            error: null,
          },
        },
        effects: [],
      };
    }
    if (key === 'char:q' && stepActions.includes('reply')) {
      const stepTitle = getStepTitle(state.plan, stepEntry.id);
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
            expectedDispatchId: stepEntry.snapshot?.dispatchId ?? null,
            messageId: shownMessageId,
            prompt: `Reply to ${stepTitle}: `,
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
            title: getStepTitle(state.plan, stepEntry.id),
            stepId: stepEntry.id,
            step: stepEntry.snapshot,
            plan: state.plan,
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
      `${cursor}${marker} ${row.title} | ${row.status} | ${row.accepted}/${row.total} | pending:${row.pendingHuman}`,
    );
  }
  return lines;
}

function buildWorkflowBody(state) {
  const status = statusFromSnapshot(state.snapshot);
  const summary = summarizeSnapshot(state.snapshot);
  const startedAt = formatTimestamp(state.snapshot?.startedAt);
  const pausedLabel = state.snapshot?.paused === true ? ' | paused' : '';
  const headerParts = [
    `Status: ${status}${pausedLabel}`,
    `Progress: ${summary.accepted}/${Math.max(summary.total, state.steps.length)}`,
    `Pending human: ${summary.pendingHuman}`,
  ];
  if (startedAt !== MISSING) {
    headerParts.push(`Started: ${startedAt}`);
  }
  const lines = [headerParts.join(' | ')];
  if (state.steps.length === 0) {
    lines.push('No steps found.');
    return lines;
  }
  for (let i = 0; i < state.steps.length; i += 1) {
    const entry = state.steps[i];
    const cursor = i === state.stepIndex ? '> ' : '  ';
    const snap = entry.snapshot;
    const parts = [getStepTitle(state.plan, entry.id), entry.status];
    const elapsed = formatElapsed(snap?.startedAt, snap?.endedAt, state.nowMs);
    if (elapsed !== MISSING) {
      parts.push(`elapsed:${elapsed}`);
    }
    if (typeof snap?.attempt === 'number' && Number.isInteger(snap.attempt) && snap.attempt > 1) {
      parts.push(`att:${snap.attempt}`);
    }
    if (snap?.stalled === true) {
      parts.push('STALLED');
    }
    const reason = deriveBlockReason(entry, state.plan, state.snapshot);
    if (reason !== MISSING) {
      parts.push(reason);
    }
    if (snap?.question && isNonEmptyString(snap.question.text)) {
      parts.push('[QUESTION]');
    }
    if (isPlainObject(snap?.agentWait)) {
      parts.push(`[${formatAgentWait(snap)}]`);
    }
    lines.push(`${cursor}${parts.join(' | ')}`);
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
  const taskText = desc?.task ?? stepEntry.def?.task;
  const stepTitle = getStepTitle(state.plan, stepEntry.id);
  const lines = [
    `Step: ${stepTitle} | Status: ${isNonEmptyString(snap?.status) ? snap.status : stepEntry.status}`,
  ];
  if (isNonEmptyString(taskText)) {
    lines.push(`Task: ${taskText}`);
  }

  const metaParts = [];
  const agent = desc?.agent ?? stepEntry.agent;
  if (isNonEmptyString(agent) && agent !== MISSING) {
    metaParts.push(`Agent: ${agent}`);
  }
  const access = desc?.access ?? stepEntry.def?.access;
  if (isNonEmptyString(access)) {
    metaParts.push(`Access: ${access}`);
  }
  const accept = desc?.accept ?? stepEntry.def?.accept;
  if (isNonEmptyString(accept)) {
    metaParts.push(`Accept: ${accept}`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' | '));
  }

  const runtimeParts = [];
  const attempt = formatAttempt(snap);
  if (attempt !== MISSING) {
    runtimeParts.push(`Attempt: ${attempt}`);
  }
  const win = formatWindow(snap);
  if (win !== MISSING) {
    runtimeParts.push(`Window: ${win}`);
  }
  if (runtimeParts.length > 0) {
    lines.push(runtimeParts.join(' | '));
  }

  if (isPlainObject(snap?.agentWait)) {
    lines.push(`Agent wait: ${formatAgentWait(snap)}`);
  }

  const timeParts = [];
  const started = formatTimestamp(snap?.startedAt);
  if (started !== MISSING) {
    timeParts.push(`Started: ${started}`);
  }
  const ended = formatTimestamp(snap?.endedAt);
  if (ended !== MISSING) {
    timeParts.push(`Ended: ${ended}`);
  }
  const lastActivity = formatTimestamp(snap?.lastActivityAt);
  if (lastActivity !== MISSING) {
    timeParts.push(`Last activity: ${lastActivity}`);
  }
  const stalled = formatStalled(snap);
  if (stalled !== MISSING) {
    timeParts.push(`Stalled: ${stalled}`);
  }
  if (timeParts.length > 0) {
    lines.push(timeParts.join(' | '));
  }

  const dependsOn = Array.isArray(desc?.dependsOn) ? desc.dependsOn : [];
  if (dependsOn.length > 0) {
    lines.push(`Depends on: ${dependsOn.map((depId) => getStepTitle(state.plan, depId)).join(', ')}`);
  }

  const paths = Array.isArray(desc?.paths) ? desc.paths : [];
  if (paths.length > 0) {
    lines.push(`Paths: ${paths.join(', ')}`);
  }

  const reason = deriveBlockReason(stepEntry, state.plan, state.snapshot);
  if (reason !== MISSING) {
    lines.push(`Reason: ${reason}`);
  }

  if (snap?.question && isNonEmptyString(snap.question.text)) {
    lines.push(`Question: ${snap.question.text}`);
  }

  const attempts = Array.isArray(snap?.attempts) ? snap.attempts : [];
  if (attempts.length > 0) {
    lines.push('Previous attempts:');
    for (const prev of attempts) {
      const parts = [];
      if (typeof prev?.attempt === 'number' && Number.isInteger(prev.attempt) && prev.attempt >= 0) {
        parts.push(`#${prev.attempt}`);
      }
      if (isNonEmptyString(prev?.status)) {
        parts.push(prev.status);
      }
      if (isNonEmptyString(prev?.reason)) {
        parts.push(prev.reason);
      }
      if (parts.length > 0) {
        lines.push(`  ${parts.join(' | ')}`);
      }
    }
  }

  const summaryText = snap?.summary ?? result?.summary;
  if (isNonEmptyString(summaryText)) {
    lines.push(`Summary: ${summaryText}`);
  }

  const evidence = Array.isArray(snap?.evidence) && snap.evidence.length > 0
    ? snap.evidence
    : Array.isArray(result?.evidence) && result.evidence.length > 0
      ? result.evidence
      : [];
  if (evidence.length > 0) {
    lines.push('Evidence:');
    for (const item of evidence) {
      lines.push(`  - ${typeof item === 'string' ? item : JSON.stringify(item)}`);
    }
  }

  const checks = Array.isArray(snap?.checks) && snap.checks.length > 0
    ? snap.checks
    : Array.isArray(result?.checks) && result.checks.length > 0
      ? result.checks
      : [];
  if (checks.length > 0) {
    lines.push('Checks:');
    for (const check of checks) {
      const name = isNonEmptyString(check?.name) ? check.name : 'check';
      const status = isNonEmptyString(check?.status) ? check.status : 'unknown';
      const evidenceText = isNonEmptyString(check?.evidence) ? ` (${check.evidence})` : '';
      lines.push(`  - ${name}: ${status}${evidenceText}`);
    }
  }

  const attachments = Array.isArray(snap?.attachments) && snap.attachments.length > 0
    ? snap.attachments
    : Array.isArray(result?.attachments) && result.attachments.length > 0
      ? result.attachments
      : [];
  if (attachments.length > 0) {
    lines.push('Attachments:');
    for (const att of attachments) {
      lines.push(`  - ${typeof att === 'string' ? att : JSON.stringify(att)}`);
    }
  }

  if (Array.isArray(state.events) && state.events.length > 0) {
    lines.push('Timeline:');
    for (const evt of state.events) {
      const parts = [];
      if (evt?.seq !== undefined && evt?.seq !== null) {
        parts.push(`#${evt.seq}`);
      }
      const ts = formatTimestamp(evt?.time);
      if (ts !== MISSING) {
        parts.push(ts);
      }
      if (isNonEmptyString(evt?.type)) {
        parts.push(evt.type);
      }
      if (typeof evt?.attempt === 'number' && Number.isInteger(evt.attempt) && evt.attempt >= 0) {
        parts.push(`att:${evt.attempt}`);
      }
      if (parts.length > 0) {
        lines.push(`  ${parts.join(' ')}`);
      }
    }
  }
  return lines;
}

function buildOutputBody(state) {
  const stepEntry = getSelectedStepEntry(state);
  const label = isNonEmptyString(state.outputTabName)
    ? state.outputTabName
    : stepEntry
      ? getStepTitle(state.plan, stepEntry.id)
      : 'step';
  const lines = [`Recent output (${label}):`];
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
  for (const line of stripAnsi(state.outputText).split('\n')) {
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
    const stepTitle = getStepTitle(state.plan, confirm.stepId);
    const lines = [`Retry step: ${stepTitle} (attempt ${confirm.expectedAttempt})`];
    if (isNonEmptyString(confirm.oldFailure) && confirm.oldFailure !== MISSING) {
      lines.push(`Old failure: ${confirm.oldFailure}`);
    }
    if (confirm.downstream.length > 0) {
      lines.push(`Affected downstream: ${confirm.downstream.map((id) => getStepTitle(state.plan, id)).join(', ')}`);
    }
    if (confirm.writePaths.length > 0) {
      lines.push(`Write paths: ${confirm.writePaths.join(', ')}`);
    }
    lines.push('Confirm retry? Press y to submit retry, n or Esc to cancel.');
    return lines;
  }
  if (confirm.kind === 'skip') {
    const stepTitle = getStepTitle(state.plan, confirm.stepId);
    const lines = [`Skip step: ${stepTitle} (status: ${confirm.stepStatus}, attempt ${confirm.expectedAttempt})`];
    if (confirm.downstream.length > 0) {
      lines.push(`Affected downstream: ${confirm.downstream.map((id) => getStepTitle(state.plan, id)).join(', ')}`);
    }
    lines.push('Confirm skip? Press y to submit skip, n or Esc to cancel.');
    return lines;
  }
  if (confirm.kind === 'stop-1') {
    const wfTitle = getWorkflowTitle(state.plan);
    const activeTitles = confirm.activeIds.map((id) => getStepTitle(state.plan, id));
    return [
      `Stop workflow: ${wfTitle} (step 1 of 2)`,
      `Scope: ${activeTitles.length} active step(s) [${activeTitles.length > 0 ? activeTitles.join(', ') : 'none'}] of ${confirm.allCount} total.`,
      'Press y to continue to final confirmation, n or Esc to cancel.',
    ];
  }
  if (confirm.kind === 'stop-2') {
    const wfTitle = getWorkflowTitle(state.plan);
    const activeTitles = confirm.activeIds.map((id) => getStepTitle(state.plan, id));
    const scopeText = activeTitles.length > 0 ? activeTitles.join(', ') : wfTitle;
    return [
      `FINAL CONFIRMATION - STOP ${wfTitle} (step 2 of 2)`,
      `This will request stopping scope: ${scopeText}.`,
      'Press y to STOP now, n or Esc to cancel.',
    ];
  }
  if (confirm.kind === 'resume-takeover') {
    const wfTitle = getWorkflowTitle(state.plan);
    return [
      `Resume workflow via takeover: ${wfTitle}`,
      `Previous status: ${confirm.status ?? 'unknown'}${confirm.wasPaused ? ' (paused)' : ''}`,
      'The previous coordinator is stopped; confirming will start a takeover coordinator.',
      'Press y to start takeover, n or Esc to cancel.',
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
    if (state.resumePlan?.mode === 'takeover') {
      parts.push('p resume (takeover)');
    } else if (wfActions.includes('pause')) {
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

function layoutScreen(state, { width = 80, height = 24 } = {}) {
  const safeWidth = Math.max(10, Math.floor(width));
  const safeHeight = Math.max(6, Math.floor(height));

  let title = 'orca-workflow';
  let bodyLines = [];
  const workflowTitle = getWorkflowTitle(state.plan);
  if (state.view === 'list') {
    title = 'orca-workflow - Local workflows';
    bodyLines = buildListBody(state);
  } else if (state.view === 'workflow') {
    title = `orca-workflow - ${workflowTitle}`;
    bodyLines = buildWorkflowBody(state);
  } else if (state.view === 'details') {
    const stepEntry = getSelectedStepEntry(state);
    const stepTitle = stepEntry ? getStepTitle(state.plan, stepEntry.id) : 'step';
    title = `orca-workflow - ${workflowTitle} / ${stepTitle}`;
    bodyLines = buildDetailsBody(state);
  } else if (state.view === 'output') {
    const stepEntry = getSelectedStepEntry(state);
    const stepTitle = stepEntry ? getStepTitle(state.plan, stepEntry.id) : 'step';
    title = `orca-workflow - Output ${stepTitle}`;
    bodyLines = buildOutputBody(state);
  } else if (state.view === 'focus') {
    const stepEntry = getSelectedStepEntry(state);
    const stepTitle = stepEntry ? getStepTitle(state.plan, stepEntry.id) : 'step';
    title = `orca-workflow - Focus ${stepTitle}`;
    bodyLines = buildFocusBody(state);
  } else if (state.view === 'confirm') {
    title = `orca-workflow - Confirm ${state.confirm?.kind ?? ''}`;
    bodyLines = buildConfirmBody(state);
  } else if (state.view === 'input') {
    const stepEntry = getSelectedStepEntry(state);
    const stepTitle = stepEntry ? getStepTitle(state.plan, stepEntry.id) : 'step';
    title = `orca-workflow - ${state.input?.action ?? 'input'} ${stepTitle}`;
    bodyLines = buildDetailsBody(state);
  }

  const headerLines = [truncateLine(title, safeWidth), truncateLine('-'.repeat(Math.min(safeWidth, 80)), safeWidth)];

  const footerLines = [];
  const controlLine = formatControlStatus(state.pendingControl, state.plan);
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
    footerLines.push(formatInputLine(state.input.prompt, state.input.value, safeWidth));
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

  return {
    lines: [...headerLines, ...visibleBody, ...footerLines].map((line) => truncateLine(line, safeWidth)),
    maxOffset,
  };
}

export function renderScreenLines(state, options = {}) {
  return layoutScreen(state, options).lines;
}

export function parseTerminalKey(data, keybindings = null) {
  if (typeof data !== 'string' || data.length === 0) {
    return null;
  }
  if (
    data.length >= BRACKETED_PASTE_START.length + BRACKETED_PASTE_END.length &&
    data.startsWith(BRACKETED_PASTE_START) &&
    data.endsWith(BRACKETED_PASTE_END)
  ) {
    const raw = data.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
    const text = raw
      .replace(CONTROL_STRING, '')
      .replace(CSI_PATTERN, '')
      .replace(/\r\n?|\n|\t/g, ' ')
      .replace(/\p{Cc}/gu, ' ');
    return text.length > 0 ? `paste:${text}` : null;
  }
  if (data === '\x1b[A' || data === '\x1bOA' || keybindings?.matches?.(data, 'tui.select.up')) {
    return 'up';
  }
  if (data === '\x1b[B' || data === '\x1bOB' || keybindings?.matches?.(data, 'tui.select.down')) {
    return 'down';
  }
  if (data === '\x1b[D' || data === '\x1bOD') return 'left';
  if (data === '\x1b[C' || data === '\x1bOC') return 'right';
  const isPrintable = data.charCodeAt(0) !== ESC_CODE && !/[\x00-\x1f\x7f]/.test(data);
  if (data === '\r' || data === '\n' || (!isPrintable && keybindings?.matches?.(data, 'tui.select.confirm'))) {
    return 'enter';
  }
  if (data === '\x1b' || (!isPrintable && keybindings?.matches?.(data, 'tui.select.cancel'))) {
    return 'escape';
  }
  if (data === '\x7f' || data === '\b') {
    return 'backspace';
  }
  if (data.length === 1 && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127) {
    return `char:${data}`;
  }
  if (isPrintable) {
    return `char:${data}`;
  }
  return null;
}

function formatSavedResultLines({ latestResult: result, plan, snapshot }) {
  const lines = [];
  if (!result || !Object.entries(result.steps ?? {}).every(([id, entry]) =>
    resultMatchesCurrentAttempt(entry, snapshot?.steps?.[id]))) {
    lines.push('No saved result yet for the current attempt.');
    return lines;
  }
  lines.push(`Saved result v${result.version ?? 1}: ${result.status ?? 'unknown'}`);
  if (isPlainObject(result.steps)) {
    for (const [id, entry] of Object.entries(result.steps)) {
      lines.push(`  ${getStepTitle(plan, id)}: ${entry?.verdict ?? entry?.status ?? 'unknown'}`);
      if (isNonEmptyString(entry?.summary)) {
        lines.push(`    summary: ${stripAnsi(entry.summary)}`);
      }
    }
  }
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
  takeoverFn,
  onClose = () => {},
  now = () => Date.now(),
  initialWorkflowId = null,
} = {}) {
  const listCache = new Map();
  let state = createScreenState({
    sessionId,
    workflows: loadListRows(store, sessionId, listCache),
    nowMs: now(),
  });
  let closed = false;
  let lastSnapshotKey = null;
  let viewVersion = 0;
  let operation = 0;
  let controlOperation = 0;
  let probing = null;
  let lastRenderSize = { width: 80, height: 24 };
  const retryProbeCache = new Map();

  function stepIdentity(workflowId, id, step) {
    return JSON.stringify([workflowId, id, step?.attempt, step?.dispatchId]);
  }

  function selectedIdentity(snapshot = state.snapshot) {
    const id = getSelectedStepEntry(state)?.id;
    return stepIdentity(state.workflowId, id, snapshot?.steps?.[id]);
  }

  function reloadList() {
    const selectedWorkflowId = getSelectedWorkflowRow(state)?.workflowId ?? state.workflowId ?? null;
    const workflows = loadListRows(store, sessionId, listCache);
    const listIndex = resolveListIndex(workflows, selectedWorkflowId, state.listIndex);
    const changed = !listRowsEqual(state.workflows, workflows) || listIndex !== state.listIndex;
    if (changed) {
      state = {
        ...state,
        workflows,
        listIndex,
        nowMs: now(),
      };
    }
    return changed;
  }

  async function refreshRetry() {
    if (closed || (state.view !== 'workflow' && state.view !== 'details')) return;
    const step = getSelectedStepEntry(state);
    if (step?.status !== 'failed' || !step.snapshot?.dispatchId || step.snapshot.ended === true) return;
    const snapshot = state.snapshot;
    const identity = selectedIdentity(snapshot);
    if (probing?.identity === identity) return;
    const currentNow = now();
    const cached = retryProbeCache.get(identity);
    if (cached?.ended === true) return;
    if (cached && currentNow >= cached.lastAttemptAt && currentNow - cached.lastAttemptAt < RETRY_PROBE_INTERVAL_MS) {
      return;
    }
    const probe = { identity };
    probing = probe;
    retryProbeCache.set(identity, { ended: false, lastAttemptAt: currentNow, window: null, liveness: null });
    const version = viewVersion;
    const refreshed = await refreshStepForControl(snapshot, step.id, { env, orca: safeRead(getOrca) });
    if (probing === probe) probing = null;
    if (closed || version !== viewVersion || snapshot !== state.snapshot) return;
    const updated = refreshed.steps[step.id];
    if (updated.ended === true) {
      retryProbeCache.set(identity, {
        ended: true,
        lastAttemptAt: now(),
        window: updated.window,
        liveness: updated.liveness,
      });
    }
    if (updated.window === step.snapshot.window && updated.ended === step.snapshot.ended &&
        updated.liveness === step.snapshot.liveness) return;
    state = { ...state, snapshot: refreshed, steps: orderSteps(state.plan, refreshed) };
    if (state.view === 'details') refreshDetailsData(state.workflowId, step.id);
    emit();
  }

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
    const updatedAt = typeof snapshot?.updatedAt === 'string' ? snapshot.updatedAt : '';
    const key = seq === null ? null : `${workflowId}:${seq}:${updatedAt}`;
    const resumePlan = planResumeAction({ store, workflowId, snapshot });
    if (!force && state.workflowId === workflowId && key !== null && key === lastSnapshotKey &&
        selectedIdentity(snapshot) === selectedIdentity()) {
      const resumeChanged = state.resumePlan?.mode !== resumePlan.mode;
      const nowMs = now();
      const clockTicked =
        state.view === 'workflow' &&
        nowMs - state.nowMs >= 1000 &&
        elapsedDisplayChanged(state.steps, state.nowMs, nowMs);
      if (resumeChanged || clockTicked) {
        state = {
          ...state,
          ...(resumeChanged ? { resumePlan } : {}),
          ...(clockTicked ? { nowMs } : {}),
        };
      }
      return { changed: resumeChanged || clockTicked, pendingChanged: refreshPendingControl() };
    }
    const previousIdentity = selectedIdentity();
    const plan = safeRead(() => store.readPlan(workflowId), null);
    const latestResult = safeRead(() => store.readLatestResult(workflowId), null);
    for (const [id, step] of Object.entries(snapshot?.steps ?? {})) {
      if (step?.status === 'failed' && step.dispatchId) {
        const cached = retryProbeCache.get(stepIdentity(workflowId, id, step));
        snapshot.steps[id] = cached?.ended === true
          ? { ...step, window: cached.window, liveness: cached.liveness, ended: true }
          : { ...step, ended: false };
      }
    }
    const steps = orderSteps(plan, snapshot);
    const shownAttemptByStep = {};
    for (const entry of steps) {
      const attempt = entry.snapshot?.attempt;
      if (typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0) {
        shownAttemptByStep[entry.id] = attempt;
      }
    }
    lastSnapshotKey = key;
    state = {
      ...state,
      workflowId,
      plan,
      snapshot,
      latestResult,
      resumePlan,
      steps,
      stepIndex: steps.length === 0 ? 0 : Math.min(state.stepIndex, steps.length - 1),
      shownAttemptByStep,
      nowMs: now(),
    };
    if (previousIdentity !== selectedIdentity()) {
      viewVersion++;
      if (state.view === 'output' || state.view === 'focus') {
        state = {
          ...state,
          view: state.previousView ?? 'workflow',
          outputText: null,
          outputError: null,
          focusInfo: null,
          notice: 'Attempt changed. Open the current worker again.',
        };
      }
    }
    const selected = getSelectedStepEntry(state);
    if (state.view === 'details' && selected) refreshDetailsData(workflowId, selected.id);
    const pendingChanged = refreshPendingControl();
    return { changed: true, pendingChanged };
  }

  function refreshDetailsData(workflowId, stepId) {
    const details = safeRead(() => describeStep({ store, workflowId, stepId, snapshot: state.snapshot }), null);
    const eventsResult = safeRead(() => store.readEvents(workflowId), { events: [] });
    const events = Array.isArray(eventsResult?.events)
      ? eventsResult.events.filter((evt) => evt?.stepId === stepId)
      : [];
    state = {
      ...state,
      details,
      events,
      nowMs: now(),
    };
  }

  async function runEffect(effect) {
    if (effect.type === 'close') {
      closed = true;
      onClose();
      return;
    }
    if (effect.type === 'refreshList') {
      if (reloadList()) {
        emit();
      }
      return;
    }
    if (effect.type === 'loadWorkflow' || effect.type === 'loadDetails') {
      refreshWorkflowData(effect.workflowId, { force: true });
      emit();
      return;
    }
    if (effect.type === 'submitControl') {
      const controlTicket = ++controlOperation;
      const controlCurrent = () =>
        !closed &&
        state.view !== 'list' &&
        state.workflowId === effect.workflowId &&
        controlTicket === controlOperation;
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
        if (effect.stepId !== null) {
          const step = store.readSnapshot(effect.workflowId)?.steps?.[effect.stepId];
          if ((step?.attempt ?? 0) !== effect.expectedAttempt ||
              (effect.expectedDispatchId !== undefined && (step?.dispatchId ?? null) !== effect.expectedDispatchId)) {
            throw new Error('Attempt changed. Review the current step and try again.');
          }
          if (effect.action === 'reply' &&
              (!isNonEmptyString(effect.params?.messageId) || effect.params.messageId !== step?.question?.messageId)) {
            throw new Error('Question changed. Open the current question and try again.');
          }
        }
        const args = { store, workflowId: effect.workflowId, env, home };
        const resumeUnknown = effect.action === 'resume' &&
          statusFromSnapshot(store.readSnapshot(effect.workflowId)) === 'unknown';
        const afterVersion = effect.action === 'retry' || resumeUnknown
          ? store.readLatestResult(effect.workflowId)?.version ?? 0
          : null;
        const res = effect.action === 'resume'
          ? await executeResume({ ...args, expectedMode: effect.expectedMode ?? 'control', takeoverFn, submitControlFn })
          : await submitControlFn({
              ...args,
              action: effect.action,
              stepId: effect.stepId,
              expectedAttempt: effect.stepId === null ? undefined : effect.expectedAttempt,
              params: effect.params ?? {},
              orca: effect.action === 'retry' ? safeRead(getOrca) : null,
            });
        onControlSubmitted?.({
          workflowId: effect.workflowId,
          action: effect.action,
          stepId: effect.stepId,
          afterVersion,
          res,
        });
        if (!controlCurrent()) return;
        state = {
          ...state,
          pendingControl: res.requestId ? {
            requestId: res.requestId,
            action: effect.action,
            stepId: effect.stepId,
            expectedAttempt: res.expectedAttempt,
            state: 'sent',
            reason: null,
          } : null,
          notice: res.requestId ? null : 'Coordinator resumed.',
        };
        refreshPendingControl();
      } catch (error) {
        if (!controlCurrent()) return;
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
    const version = viewVersion;
    const ticket = ++operation;
    const current = () => !closed && version === viewVersion && ticket === operation;
    if (effect.type === 'workerRead') {
      const step = effect.stepEntry?.snapshot ?? null;
      const tabName = formatTabName({
        title: effect.stepEntry ? getStepTitle(state.plan, effect.stepEntry.id) : undefined,
        stepId: effect.stepEntry?.id,
        step,
        plan: state.plan,
      });
      const dispatchId = step?.dispatchId;
      const orca = getOrca();
      if (!isNonEmptyString(dispatchId)) {
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `No live output yet for tab ${tabName}. Try again once the step starts.`,
          outputText: null,
        };
        emit();
        return;
      }
      if (!orca || typeof orca.workerRead !== 'function') {
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `Live output is unavailable right now for tab ${tabName}. Press o to focus the worker tab, or Esc to go back.`,
          outputText: null,
        };
        emit();
        return;
      }
      try {
        const res = await orca.workerRead({ dispatchId, maxBytes: DEFAULT_OUTPUT_MAX_BYTES });
        if (!current()) return;
        state = {
          ...state,
          outputTabName: tabName,
          outputText: typeof res?.text === 'string' ? res.text : '',
          outputError: null,
        };
      } catch (error) {
        if (!current()) return;
        const message = error instanceof Error ? error.message : String(error);
        state = {
          ...state,
          outputTabName: tabName,
          outputError: `Could not read output (${message}) for tab ${tabName}. Press r to retry, or o to focus the worker tab.`,
          outputText: null,
        };
      }
      emit();
      return;
    }
    if (effect.type === 'terminalSwitch') {
      const step = effect.stepEntry?.snapshot ?? null;
      const stepId = effect.stepEntry?.id;
      const terminal = step?.terminal;
      const tabName = formatTabName({
        title: stepId ? getStepTitle(state.plan, stepId) : undefined,
        stepId,
        step,
        plan: state.plan,
      });
      if (step?.window === 'recycled') {
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              `Window recycled for tab: ${tabName}`,
              ...formatSavedResultLines(state),
            ],
          },
        };
        emit();
        return;
      }
      const orca = getOrca();
      if (!isNonEmptyString(terminal) || !orca || typeof orca.terminalSwitch !== 'function') {
        const reason = !isNonEmptyString(terminal)
          ? 'The worker tab is not available for this step.'
          : 'Switching to the worker tab is unavailable right now.';
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              reason,
              `Tab: ${tabName}`,
              'Press c for recent output, or check the saved result below.',
              ...formatSavedResultLines(state),
            ],
          },
        };
        emit();
        return;
      }
      try {
        await orca.terminalSwitch({ terminal });
        if (!current()) return;
        state = {
          ...state,
          focusInfo: {
            switched: true,
            tabName,
            lines: [`Focused tab: ${tabName}`],
          },
        };
      } catch (error) {
        if (!current()) return;
        const message = error instanceof Error ? error.message : String(error);
        state = {
          ...state,
          focusInfo: {
            switched: false,
            tabName,
            lines: [
              `Could not focus tab (${message}).`,
              `Tab: ${tabName}`,
              'Press c for recent output, or check the saved result below.',
              ...formatSavedResultLines(state),
            ],
          },
        };
      }
      emit();
    }
  }

  const initialIndex = state.workflows.findIndex((row) => row.workflowId === initialWorkflowId);
  if (initialIndex >= 0) {
    state = handleScreenKey({ ...state, listIndex: initialIndex }, 'enter').state;
    refreshWorkflowData(initialWorkflowId, { force: true });
    void refreshRetry();
  }

  return {
    getState() {
      return state;
    },
    render(width = 80, height = 24) {
      lastRenderSize = { width, height };
      return renderScreenLines(state, lastRenderSize);
    },
    async handleKey(key) {
      if (closed) return;
      if (key === 'char:p' && state.view === 'workflow') refreshWorkflowData(state.workflowId);
      const maxScrollOffset =
        isScrollableView(state.view) &&
        (key === 'up' || key === 'char:k' || key === 'down' || key === 'char:j')
          ? layoutScreen(state, lastRenderSize).maxOffset
          : null;
      const next = handleScreenKey(state, key, { maxScrollOffset });
      const navigated = next.state.view !== state.view || next.state.stepIndex !== state.stepIndex;
      const leftWorkflow = state.view !== 'list' && next.state.view === 'list';
      const switchedWorkflow = next.state.workflowId !== state.workflowId;
      if (navigated) {
        viewVersion++;
        probing = null;
      }
      if (leftWorkflow || switchedWorkflow) {
        controlOperation++;
      }
      state = next.state;
      if (navigated && state.view === 'details' && state.details) {
        const selected = getSelectedStepEntry(state);
        if (selected) refreshDetailsData(state.workflowId, selected.id);
      }
      emit();
      for (const effect of next.effects) {
        await runEffect(effect);
      }
      if (navigated) void refreshRetry();
    },
    refresh() {
      if (closed) {
        return;
      }
      let shouldEmit = false;
      if (state.view === 'list') {
        shouldEmit = reloadList();
      } else if (state.workflowId) {
        const { changed, pendingChanged } = refreshWorkflowData(state.workflowId);
        shouldEmit = changed || pendingChanged;
        void refreshRetry();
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
  takeoverFn,
  onControlSubmitted = null,
  refreshMs = 500,
  initialWorkflowId = null,
}) {
  if (ctx?.mode !== 'tui' || typeof ctx?.ui?.custom !== 'function') {
    ctx?.ui?.notify?.(
      '/orca-workflow requires interactive TUI mode. Reopen Pi in an interactive terminal to manage workflows.',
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
      takeoverFn,
      onControlSubmitted,
      initialWorkflowId,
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
