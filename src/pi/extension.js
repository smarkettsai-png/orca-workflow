import crypto from 'node:crypto';
import path from 'node:path';
import { formatCliCommand, formatStatusCommand } from '../cli/args.js';
import { controlOutcome, submitControl } from '../control/index.js';
import { submitWorkflow } from '../coordinator/index.js';
import { STALL_AFTER_MS } from '../coordinator/window.js';
import { createOrcaClient } from '../orca/client.js';
import { resolveHome } from '../state/home.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';
import { createStore } from '../store/index.js';
import {
  RESULT_CUSTOM_TYPE,
  confirmDelivery,
  deliverResult,
  getDeliveryState,
  parseResultMessageDetails,
} from './delivery.js';
import {
  buildResultRenderDetails,
  formatStalledMessage,
  formatWaitingMessage,
  formatWorkflowStatusLine,
  getStepTitles,
  getWorkflowTitle,
} from './format.js';
import { createInlineList } from './inline-list.js';
import { buildAgentPlan } from './plan.js';
import { openWorkflowScreen, parseTerminalKey, stripAnsi, truncateLine, wrapLine } from './screen.js';

const SETTLED_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
const DORMANT_CHECK_TICKS = 5;
const LIST_WIDGET_KEY = 'orca-workflow';
const WAITING_CUSTOM_TYPE = 'orca-workflow-waiting';

const ORCA_AGENT_PARAMETERS = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: 'Agent identifier to run.',
    },
    title: {
      type: 'string',
      description: 'Short single-line title (1 to 60 characters).',
    },
    task: {
      type: 'string',
      description: 'Self-contained read-only task instructions.',
    },
    workspace: {
      type: 'string',
      description: 'Optional absolute workspace directory path.',
    },
  },
  required: ['agent', 'title', 'task'],
  additionalProperties: false,
};

const ORCA_WORKFLOW_PARAMETERS = {
  type: 'object',
  properties: {
    plan: {
      type: 'object',
      description: 'Multi-step workflow plan object (SPEC 4.1 shape: version 1, title, steps with a short title each, optional maxParallel). Set each step’s optional phase to a short single-line label (1 to 60 characters) to group related steps in Pi.',
    },
    workspace: {
      type: 'string',
      description: 'Optional absolute workspace directory path.',
    },
  },
  required: ['plan'],
  additionalProperties: false,
};

function statusKeyFor(workflowId) {
  return `orca-workflow:${workflowId}`;
}

function canOpenDialog(ctx) {
  return ctx?.mode === 'tui' && typeof ctx.ui?.custom === 'function';
}

function canShowWidget(ctx) {
  return ctx?.mode === 'tui' && typeof ctx.ui?.setWidget === 'function';
}

function editorHasFocus(tui) {
  const focused = tui?.focusedComponent;
  return !focused || (typeof focused.getText === 'function' && typeof focused.setText === 'function');
}

function cleanSingleLine(text) {
  return typeof text === 'string' ? stripAnsi(text).replace(/\n/g, ' ').trim() : '';
}

function getThemeFg(theme) {
  return typeof theme?.fg === 'function' ? (color, text) => theme.fg(color, text) : (_color, text) => text;
}

export function createResultMessageRenderer() {
  return (message, options, theme) => {
    const details = message?.details;
    if (
      !details ||
      typeof details !== 'object' ||
      Array.isArray(details) ||
      typeof details.title !== 'string' ||
      typeof details.status !== 'string' ||
      !Array.isArray(details.steps)
    ) {
      return undefined;
    }
    const expanded = Boolean(options?.expanded);
    const fg = getThemeFg(theme);
    const title = cleanSingleLine(details.title) || 'Untitled';
    const status = cleanSingleLine(details.status) || 'unknown';
    return {
      render(width) {
        const safeWidth = Math.max(1, Math.floor(width));
        const lines = [fg('toolTitle', truncateLine(`orca-workflow ${title}: ${status}`, safeWidth))];
        for (const step of details.steps) {
          if (!step || typeof step !== 'object') {
            continue;
          }
          const stepTitle = cleanSingleLine(step.title) || 'step';
          const verdict = cleanSingleLine(step.verdict) || 'unknown';
          lines.push(truncateLine(`  ${stepTitle}: ${verdict}`, safeWidth));
          if (expanded) {
            if (typeof step.summary === 'string' && step.summary.trim().length > 0) {
              for (const part of wrapLine(`    ${step.summary}`, safeWidth)) {
                lines.push(fg('dim', part));
              }
            }
            if (Array.isArray(step.reasons)) {
              for (const reason of step.reasons) {
                if (typeof reason === 'string' && reason.trim().length > 0) {
                  for (const part of wrapLine(`    reason: ${reason}`, safeWidth)) {
                    lines.push(fg('error', part));
                  }
                }
              }
            }
          }
        }
        return lines;
      },
      invalidate() {},
    };
  };
}

function createToolCallRenderer(toolName, extractTitle) {
  return (args, theme) => {
    const fg = getThemeFg(theme);
    const title = cleanSingleLine(extractTitle(args));
    const label = title.length > 0 ? `${toolName}: ${title}` : toolName;
    return {
      render(width) {
        return [fg('toolTitle', truncateLine(label, Math.max(1, Math.floor(width))))];
      },
      invalidate() {},
    };
  };
}

function extractResultErrorText(result) {
  const parts = [];
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0) {
        parts.push(item.text);
      }
    }
  }
  return parts.join('\n');
}

function createToolResultRenderer(toolName) {
  return (result, options, theme, context) => {
    const fg = getThemeFg(theme);
    const isError = Boolean(result?.isError || options?.isError || context?.isError);
    if (isError) {
      const errorText = extractResultErrorText(result) || `${toolName}: error`;
      return {
        render(width) {
          const safeWidth = Math.max(1, Math.floor(width));
          return wrapLine(errorText, safeWidth).map((line) => fg('error', line));
        },
        invalidate() {},
      };
    }
    const title = cleanSingleLine(result?.details?.title);
    const status = cleanSingleLine(result?.details?.status);
    const label = title.length > 0 && status.length > 0
      ? `${toolName}: ${title} (${status})`
      : title.length > 0
        ? `${toolName}: ${title}`
        : status.length > 0
          ? `${toolName}: ${status}`
          : `${toolName}: submitted`;
    return {
      render(width) {
        return [fg('accent', truncateLine(label, Math.max(1, Math.floor(width))))];
      },
      invalidate() {},
    };
  };
}

function settledNoticeFor(title, status) {
  return `orca-workflow ${title} settled (${status}). Open /orca-workflow to view the result.`;
}

function matchesSession(source, sessionId) {
  return (
    sessionId !== null &&
    sessionId !== undefined &&
    source?.host === 'pi' &&
    source?.origin?.sessionId === sessionId
  );
}

function isIdleAndEmpty(ctx) {
  if (typeof ctx?.isIdle !== 'function' || typeof ctx?.hasPendingMessages !== 'function') {
    return false;
  }
  return ctx.isIdle() === true && ctx.hasPendingMessages() === false;
}

function formatDiagnosticLine(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') {
    return null;
  }
  const parts = [];
  if (typeof diagnostic.code === 'string' && diagnostic.code.length > 0) {
    parts.push(diagnostic.code);
  }
  if (typeof diagnostic.stepId === 'string' && diagnostic.stepId.length > 0) {
    parts.push(`step ${diagnostic.stepId}`);
  }
  if (typeof diagnostic.field === 'string' && diagnostic.field.length > 0) {
    parts.push(`field ${diagnostic.field}`);
  }
  const message = typeof diagnostic.message === 'string' ? diagnostic.message : '';
  if (parts.length === 0 && message.length === 0) {
    return null;
  }
  const prefix = parts.length > 0 ? `${parts.join(' ')}: ` : '';
  return `- ${prefix}${message}`;
}

function formatToolError(error) {
  if (error && typeof error.code === 'string' && error.code.length > 0) {
    const lines = [`${error.code}: ${error.message}`];
    if (Array.isArray(error.details?.diagnostics)) {
      for (const diagnostic of error.details.diagnostics) {
        const line = formatDiagnosticLine(diagnostic);
        if (line !== null) {
          lines.push(line);
        }
      }
    }
    return new Error(lines.join('\n'), { cause: error });
  }
  return error;
}

export function createOrcaWorkflowExtension({
  env = process.env,
  home,
  pollMs = 1000,
  readyTimeoutMs,
  orca = null,
  submitControlFn = submitControl,
  takeoverFn,
} = {}) {
  const resolvedHome = path.resolve(home ?? resolveHome(env));
  const store = createStore(resolvedHome);
  let cachedOrca = orca;

  function getOrcaClient() {
    if (cachedOrca !== null) {
      return cachedOrca;
    }
    try {
      cachedOrca = createOrcaClient({ env });
      return cachedOrca;
    } catch {
      return null;
    }
  }

  return function orcaWorkflowExtension(pi) {
    let activeCtx = null;
    let activeSessionId = null;
    let timer = null;
    let tickSeq = 0;
    const watched = new Map();
    let list = null;
    let listTui = null;
    let widgetShown = false;
    let openDialog = null;
    let closeFocusedList = null;
    let unsubscribeListInput = null;

    function bindListInput(ui) {
      if (typeof ui.onTerminalInput !== 'function') return;
      function handleInput(data) {
        if (!widgetShown || openDialog !== null || !editorHasFocus(listTui) || ui.getEditorText?.() !== '') {
          list?.blurStrip();
          return undefined;
        }
        const listeners = listTui?.inputListeners;
        if (listeners instanceof Set && listeners.has(handleInput) && [...listeners].at(-1) !== handleInput) {
          unsubscribeListInput();
          unsubscribeListInput = ui.onTerminalInput(handleInput);
          return undefined;
        }
        return list.handleStripKey(parseTerminalKey(data)) ? { consume: true } : undefined;
      }
      unsubscribeListInput = ui.onTerminalInput(handleInput);
    }

    function redrawList() {
      listTui?.requestRender?.();
    }

    function createList(ctx, sessionId) {
      return createInlineList({
        store,
        sessionId,
        getOrca: getOrcaClient,
        env,
        home: resolvedHome,
        submitControlFn,
        onChange: redrawList,
        notify: (message) => ctx.ui.notify(message, 'warning'),
        openInspector(workflowId) {
          if (!canOpenDialog(ctx)) return undefined;
          return withDialog(async (isCurrent) => {
            const inspector = list.createInspector(workflowId);
            let action;
            try {
              action = await openListDialog(ctx, inspector, true);
            } finally {
              inspector.dispose();
            }
            if (action === 'manage' && isCurrent()) await openScreen(ctx, sessionId, workflowId);
          });
        },
        openWorkflow(workflowId) {
          if (closeFocusedList !== null) {
            closeFocusedList(workflowId);
            return undefined;
          }
          return withDialog(() => openScreen(ctx, sessionId, workflowId));
        },
      });
    }

    function syncWidget() {
      if (!canShowWidget(activeCtx)) {
        return;
      }
      const wanted = openDialog === null && list !== null && list.hasLiveRows();
      if (wanted === widgetShown) {
        return;
      }
      if (!wanted) {
        activeCtx.ui.setWidget(LIST_WIDGET_KEY, undefined);
        widgetShown = false;
        return;
      }
      const shownList = list;
      activeCtx.ui.setWidget(
        LIST_WIDGET_KEY,
        (tui, theme) => {
          listTui = tui;
          return {
            render: (width) => shownList.render(width, { theme }),
            invalidate() {},
            handleMouse(event) {
              return openDialog === null && editorHasFocus(tui) ? shownList.handleMouse(event) : undefined;
            },
          };
        },
        { placement: 'belowEditor' },
      );
      widgetShown = true;
    }

    function refreshList() {
      try {
        if (list === null) {
          if (!canShowWidget(activeCtx)) {
            return;
          }
          list = createList(activeCtx, activeSessionId);
        } else if (list.refresh()) {
          redrawList();
        }
        syncWidget();
      } catch {
        return;
      }
    }

    function closeList() {
      unsubscribeListInput?.();
      unsubscribeListInput = null;
      list?.dispose();
      list = null;
      openDialog = null;
      try {
        closeFocusedList?.();
        syncWidget();
      } catch {
        return;
      } finally {
        closeFocusedList = null;
        widgetShown = false;
        listTui = null;
      }
    }

    async function withDialog(run) {
      if (openDialog !== null) {
        return;
      }
      const dialog = {};
      openDialog = dialog;
      try {
        syncWidget();
        await run(() => openDialog === dialog);
      } finally {
        if (openDialog === dialog) {
          openDialog = null;
          refreshList();
        }
      }
    }

    function openListDialog(ctx, view, overlay = false) {
      return ctx.ui.custom((tui, theme, keybindings, done) => {
        let finished = false;
        listTui = tui;

        function finish(result) {
          if (finished) {
            return;
          }
          finished = true;
          closeFocusedList = null;
          done(result);
        }
        closeFocusedList = finish;

        async function handleKey(key) {
          try {
            const result = await view.handleKey(key);
            if (result === 'close') finish();
            if (result === 'manage') finish(result);
          } catch {
            ctx.ui.notify('That action failed. Try again.', 'warning');
          }
        }

        return {
          focused: true,
          render: (width) => overlay
            ? view.render(width, Math.max(1, Math.floor((tui?.terminal?.rows ?? 24) * 0.85)))
            : view.render(width, { focused: true, theme }),
          handleInput(data) {
            const key = finished ? null : parseTerminalKey(data, keybindings);
            if (key !== null) {
              void handleKey(key);
            }
          },
          handleMouse: (event) => (finished ? undefined : view.handleMouse?.(event)),
          invalidate() {},
          dispose() {
            if (closeFocusedList === finish) {
              closeFocusedList = null;
            }
            finished = true;
          },
        };
      }, overlay ? { overlay: true, overlayOptions: { width: '90%', maxHeight: '85%' } } : undefined);
    }

    function openScreen(ctx, sessionId, initialWorkflowId = null) {
      return openWorkflowScreen({
        ctx,
        store,
        sessionId,
        getOrca: getOrcaClient,
        env,
        home: resolvedHome,
        submitControlFn,
        takeoverFn,
        initialWorkflowId,
        onControlSubmitted({ workflowId, action, res, afterVersion }) {
          if (action !== 'retry' && action !== 'resume') {
            return;
          }
          try {
            const source = store.readSource(workflowId);
            if (!matchesSession(source, sessionId)) {
              return;
            }
            watchWorkflow(workflowId, true, {
              afterVersion: afterVersion ?? null,
              pendingRequestId: res?.requestId ?? null,
            });
          } catch {
            return;
          }
        },
      });
    }

    function updateFooterStatus(ctx, workflowId, entry, snapshot) {
      if (canShowWidget(ctx) || entry.lastSeq === snapshot.lastSeq) {
        return;
      }
      entry.lastSeq = snapshot.lastSeq;
      entry.hasStatus = true;
      ctx.ui.setStatus(
        statusKeyFor(workflowId),
        formatWorkflowStatusLine(entry.title, snapshot, entry.stepTitles),
      );
    }

    function stopTimer() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }

    function shouldDropWatch(workflowId, entry, version) {
      if (entry.afterVersion !== null || entry.awaitingDelivery !== null) {
        return false;
      }
      try {
        const snapshot = store.readSnapshot(workflowId);
        const latestResult = store.readLatestResult(workflowId);
        if (
          snapshot !== null &&
          latestResult !== null &&
          (!SETTLED_STATUSES.has(snapshot.status) || latestResult.version > version)
        ) {
          return false;
        }
      } catch {
        return true;
      }
      return true;
    }

    function markDormant(entry, version) {
      entry.dormant = true;
      entry.dormantVersion = version;
      entry.nextDormantCheckTick = tickSeq + DORMANT_CHECK_TICKS;
    }

    function checkAwaitingDelivery(workflowId, entry, ctx) {
      const awaiting = entry.awaitingDelivery;
      if (awaiting === null) {
        return;
      }
      if (getDeliveryState(store, workflowId, awaiting.version) === 'already') {
        entry.awaitingDelivery = null;
        if (shouldDropWatch(workflowId, entry, awaiting.version)) {
          markDormant(entry, awaiting.version);
        }
        return;
      }
      if (!isIdleAndEmpty(ctx)) {
        return;
      }
      if (!entry.notified) {
        entry.notified = true;
        ctx.ui.notify(settledNoticeFor(entry.title, awaiting.status), 'warning');
      }
      entry.awaitingDelivery = null;
      if (shouldDropWatch(workflowId, entry, awaiting.version)) {
        markDormant(entry, awaiting.version);
      }
    }

    function sendWaitingNotices(workflowId, entry, snapshot) {
      const waiting = new Set();
      for (const [stepId, step] of Object.entries(snapshot.steps ?? {})) {
        const stalled = step?.status === 'running' && step.stalled === true;
        if (!stalled && step?.status !== 'waiting_human') {
          continue;
        }
        const key = JSON.stringify(stalled
          ? [stepId, step.attempt, step.lastActivityAt, Math.floor((Date.now() - Date.parse(step.lastActivityAt)) / STALL_AFTER_MS)]
          : [stepId, step.attempt, step.question?.messageId ?? null]);
        waiting.add(key);
        if (entry.waitingNotices.has(key)) {
          continue;
        }
        pi.sendMessage(
          {
            customType: WAITING_CUSTOM_TYPE,
            content: (stalled ? formatStalledMessage : formatWaitingMessage)(workflowId, stepId, step, {
              title: entry.title,
              stepTitle: entry.stepTitles[stepId] ?? stepId,
            }),
            display: true,
            details: { workflowId, stepId },
          },
          { deliverAs: 'steer', triggerTurn: true },
        );
      }
      entry.waitingNotices = waiting;
    }

    function readPlanTitles(workflowId) {
      try {
        const plan = store.readPlan(workflowId);
        return {
          title: getWorkflowTitle(plan),
          stepTitles: getStepTitles(plan),
        };
      } catch {
        return {
          title: getWorkflowTitle(null),
          stepTitles: getStepTitles(null),
        };
      }
    }

    function watchWorkflow(workflowId, seenLive, { afterVersion = null, pendingRequestId = null, plan = undefined } = {}) {
      const existing = watched.get(workflowId);
      if (existing) {
        existing.dormant = false;
        existing.dormantVersion = null;
        existing.nextDormantCheckTick = 0;
        if (plan !== undefined) {
          existing.title = getWorkflowTitle(plan);
          existing.stepTitles = getStepTitles(plan);
        }
        if (seenLive) {
          existing.seenLive = true;
          existing.lastSeq = null;
          existing.notified = false;
        }
        if (afterVersion !== null) {
          existing.afterVersion = afterVersion;
        }
        if (pendingRequestId !== null) {
          existing.pendingRequestId = pendingRequestId;
        }
        return;
      }
      const titles = plan !== undefined
        ? { title: getWorkflowTitle(plan), stepTitles: getStepTitles(plan) }
        : readPlanTitles(workflowId);
      watched.set(workflowId, {
        seenLive,
        title: titles.title,
        stepTitles: titles.stepTitles,
        lastSeq: null,
        hasStatus: false,
        notified: false,
        afterVersion,
        pendingRequestId,
        awaitingDelivery: null,
        waitingNotices: new Set(),
        dormant: false,
        dormantVersion: null,
        nextDormantCheckTick: 0,
      });
    }

    async function submitAndWatch({ plan, workspace, ctx }) {
      const submissionsDir = path.join(resolvedHome, 'submissions');
      ensureDir(submissionsDir);
      const planPath = path.join(submissionsDir, `${crypto.randomUUID()}.json`);
      const serialized = plan === undefined ? 'null' : JSON.stringify(plan, null, 2);
      writeFileAtomic(planPath, serialized);

      const sessionId = ctx.sessionManager.getSessionId();
      const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
      let submitted;
      try {
        submitted = await submitWorkflow({
          planPath,
          workspaceRoot: workspace ?? ctx.cwd,
          env,
          home: resolvedHome,
          ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
          origin: {
            host: 'pi',
            sessionId,
            sessionFile,
          },
        });
      } catch (error) {
        const workflowId = error?.details?.workflowId;
        const mayStillBeRunning =
          typeof workflowId === 'string' &&
          workflowId.length > 0 &&
          (error.code === 'COORDINATOR_NOT_READY' || error.details?.startOutcome === 'unknown');
        if (mayStillBeRunning) {
          watchWorkflow(workflowId, true, { plan });
          const wrapped = new Error(
            `${error.message}\nThis workflow may still be running and must not be resubmitted. Check status: ${formatStatusCommand(workflowId)}`,
            { cause: error },
          );
          wrapped.code = error.code;
          wrapped.exitCode = error.exitCode;
          wrapped.details = error.details;
          throw wrapped;
        }
        throw error;
      }

      let storedPlan = null;
      let stepCount = Array.isArray(plan?.steps) ? plan.steps.length : 0;
      try {
        storedPlan = store.readPlan(submitted.workflowId);
        if (Array.isArray(storedPlan?.steps)) {
          stepCount = storedPlan.steps.length;
        }
      } catch {
        stepCount = Array.isArray(plan?.steps) ? plan.steps.length : 0;
      }

      const resolvedPlan = storedPlan ?? plan;
      watchWorkflow(submitted.workflowId, true, { plan: resolvedPlan });

      return { submitted, stepCount, title: getWorkflowTitle(resolvedPlan) };
    }

    function tick() {
      refreshList();
      if (activeCtx === null || activeSessionId === null) {
        return;
      }
      tickSeq += 1;
      const ctx = activeCtx;
      const sessionId = activeSessionId;

      for (const [workflowId, entry] of [...watched.entries()]) {
        try {
          if (entry.dormant) {
            if (tickSeq < entry.nextDormantCheckTick) {
              continue;
            }
            const dormantSnapshot = store.readSnapshot(workflowId);
            if (dormantSnapshot === null) {
              if (!matchesSession(store.readSource(workflowId), sessionId)) {
                watched.delete(workflowId);
                continue;
              }
              entry.nextDormantCheckTick = tickSeq + DORMANT_CHECK_TICKS;
              continue;
            }
            const dormantResult = store.readLatestResult(workflowId);
            const dormantSettled =
              SETTLED_STATUSES.has(dormantSnapshot.status) && dormantResult !== null;
            if (dormantSettled && dormantResult.version <= entry.dormantVersion) {
              entry.nextDormantCheckTick = tickSeq + DORMANT_CHECK_TICKS;
              continue;
            }
            entry.dormant = false;
            entry.dormantVersion = null;
            entry.nextDormantCheckTick = 0;
            entry.seenLive = true;
            entry.notified = false;
            entry.lastSeq = dormantSettled ? dormantSnapshot.lastSeq : null;
          }

          const source = store.readSource(workflowId);
          if (!matchesSession(source, sessionId)) {
            watched.delete(workflowId);
            continue;
          }

          const snapshot = store.readSnapshot(workflowId);
          if (snapshot === null) {
            continue;
          }

          const latestResult = store.readLatestResult(workflowId);
          const settled = SETTLED_STATUSES.has(snapshot.status) && latestResult !== null;

          if (entry.afterVersion !== null) {
            if (!settled || latestResult.version > entry.afterVersion) {
              entry.afterVersion = null;
              entry.pendingRequestId = null;
            } else {
              if (entry.pendingRequestId) {
                try {
                  const outcome = controlOutcome({
                    store,
                    workflowId,
                    requestId: entry.pendingRequestId,
                  });
                  if (outcome.state === 'rejected') {
                    entry.afterVersion = null;
                    entry.pendingRequestId = null;
                    if (entry.awaitingDelivery === null) {
                      markDormant(entry, latestResult.version);
                    }
                  }
                } catch {
                  continue;
                }
              }
              continue;
            }
          }

          if (!settled) {
            entry.seenLive = true;
            updateFooterStatus(ctx, workflowId, entry, snapshot);
            sendWaitingNotices(workflowId, entry, snapshot);
            continue;
          }

          if (entry.seenLive) {
            if (
              entry.awaitingDelivery !== null &&
              entry.awaitingDelivery.version === latestResult.version
            ) {
              if (
                getDeliveryState(store, workflowId, latestResult.version) === 'already' ||
                entry.awaitingDelivery.sentOnTick < tickSeq
              ) {
                checkAwaitingDelivery(workflowId, entry, ctx);
              }
              continue;
            }
            if (entry.awaitingDelivery !== null) {
              entry.awaitingDelivery = null;
              entry.notified = false;
            }
            updateFooterStatus(ctx, workflowId, entry, snapshot);
            const outcome = deliverResult({
              store,
              workflowId,
              sessionId,
              send: (content, delivered) =>
                pi.sendMessage(
                  {
                    customType: RESULT_CUSTOM_TYPE,
                    content,
                    display: true,
                    details: {
                      workflowId,
                      version: latestResult.version,
                      ...buildResultRenderDetails(delivered?.result ?? latestResult, delivered?.plan ?? null),
                    },
                  },
                  { deliverAs: 'followUp', triggerTurn: true },
                ),
            });
            if (outcome === 'queued') {
              entry.notified = false;
              if (entry.hasStatus) {
                entry.hasStatus = false;
                ctx.ui.setStatus(statusKeyFor(workflowId), undefined);
              }
              if (getDeliveryState(store, workflowId, latestResult.version) === 'already') {
                markDormant(entry, latestResult.version);
              } else {
                entry.awaitingDelivery = {
                  version: latestResult.version,
                  status: snapshot.status,
                  sentOnTick: tickSeq,
                };
              }
              continue;
            }
            if (outcome === 'unconfirmed' && !entry.notified) {
              entry.notified = true;
              ctx.ui.notify(settledNoticeFor(entry.title, snapshot.status), 'warning');
            }
            if (entry.hasStatus) {
              entry.hasStatus = false;
              ctx.ui.setStatus(statusKeyFor(workflowId), undefined);
            }
            markDormant(entry, latestResult.version);
            continue;
          }

          const deliveryState = getDeliveryState(store, workflowId, latestResult.version);
          if (deliveryState !== 'already' && !entry.notified) {
            entry.notified = true;
            ctx.ui.notify(settledNoticeFor(entry.title, snapshot.status), 'info');
          }
          markDormant(entry, latestResult.version);
        } catch {
          continue;
        }
      }
    }

    if (typeof pi.registerMessageRenderer === 'function') {
      pi.registerMessageRenderer(RESULT_CUSTOM_TYPE, createResultMessageRenderer());
    }

    pi.registerTool({
      name: 'OrcaAgent',
      label: 'OrcaAgent',
      description: 'Submit a single-step read-only agent workflow via orca-workflow.',
      parameters: ORCA_AGENT_PARAMETERS,
      renderCall: createToolCallRenderer('OrcaAgent', (args) => args?.title),
      renderResult: createToolResultRenderer('OrcaAgent'),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const plan = buildAgentPlan({
            agent: params?.agent,
            title: params?.title,
            task: params?.task,
          });
          const { submitted, title } = await submitAndWatch({
            plan,
            workspace: params?.workspace,
            ctx,
          });

          return {
            content: [
              {
                type: 'text',
                text: [
                  `Workflow ${title} (${submitted.workflowId}) submitted (${submitted.status}).`,
                  'The result arrives as a message when it settles; do not poll.',
                  `Manual check: ${formatStatusCommand(submitted.workflowId)}`,
                ].join('\n'),
              },
            ],
            details: {
              workflowId: submitted.workflowId,
              title,
              status: submitted.status,
              runId: submitted.runId,
              coordinatorTerminal: submitted.coordinatorTerminal,
            },
          };
        } catch (error) {
          throw formatToolError(error);
        }
      },
    });

    pi.registerTool({
      name: 'OrcaWorkflow',
      label: 'OrcaWorkflow',
      description:
        'Submit a multi-step workflow plan (SPEC 4.1 shape) via orca-workflow. Set each step’s phase to group related steps in Pi. Write steps require non-empty paths and accept "review". The tool returns at once and the result arrives later as a follow-up message; never poll.',
      parameters: ORCA_WORKFLOW_PARAMETERS,
      renderCall: createToolCallRenderer('OrcaWorkflow', (args) => args?.plan?.title),
      renderResult: createToolResultRenderer('OrcaWorkflow'),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const { submitted, stepCount, title } = await submitAndWatch({
            plan: params?.plan,
            workspace: params?.workspace,
            ctx,
          });

          return {
            content: [
              {
                type: 'text',
                text: [
                  `Workflow ${title} (${submitted.workflowId}) submitted (${submitted.status}, ${stepCount} step(s)).`,
                  'The result arrives as a follow-up message when it settles; never poll.',
                  `Status: ${formatStatusCommand(submitted.workflowId)}`,
                  `Result: ${formatCliCommand(`result ${submitted.workflowId} --json`)}`,
                ].join('\n'),
              },
            ],
            details: {
              workflowId: submitted.workflowId,
              title,
              status: submitted.status,
              stepCount,
              runId: submitted.runId,
              coordinatorTerminal: submitted.coordinatorTerminal,
            },
          };
        } catch (error) {
          throw formatToolError(error);
        }
      },
    });

    if (typeof pi.registerCommand === 'function') {
      pi.registerCommand('orca-workflow', {
        description: 'Open the orca-workflow list.',
        handler: async (_args, ctx) => {
          const sessionId = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
          if (!canOpenDialog(ctx)) {
            await openScreen(ctx, sessionId);
            return;
          }
          await withDialog(async (isCurrent) => {
            list ??= createList(ctx, sessionId);
            list.refresh();
            list.blurStrip();
            const workflowId = await openListDialog(ctx, list);
            if (workflowId !== undefined && isCurrent()) {
              await openScreen(ctx, sessionId, workflowId);
            }
          });
        },
      });
    }

    pi.on('message_end', (event) => {
      try {
        if (activeSessionId === null) {
          return;
        }
        const parsed = parseResultMessageDetails(event?.message);
        if (parsed === null) {
          return;
        }
        const source = store.readSource(parsed.workflowId);
        if (!matchesSession(source, activeSessionId)) {
          return;
        }
        const outcome = confirmDelivery({
          store,
          workflowId: parsed.workflowId,
          version: parsed.version,
          sessionId: activeSessionId,
        });
        if (outcome === 'unmatched') {
          return;
        }
        const entry = watched.get(parsed.workflowId);
        if (entry?.awaitingDelivery?.version === parsed.version) {
          entry.awaitingDelivery = null;
          if (shouldDropWatch(parsed.workflowId, entry, parsed.version)) {
            markDormant(entry, parsed.version);
          }
        }
      } catch {
        return;
      }
    });

    pi.on('agent_settled', (_event, ctx) => {
      try {
        if (activeSessionId === null) {
          return;
        }
        const settledCtx = ctx ?? activeCtx;
        if (settledCtx === null) {
          return;
        }
        for (const [workflowId, entry] of [...watched.entries()]) {
          try {
            if (entry.awaitingDelivery === null) {
              continue;
            }
            const source = store.readSource(workflowId);
            if (!matchesSession(source, activeSessionId)) {
              watched.delete(workflowId);
              continue;
            }
            checkAwaitingDelivery(workflowId, entry, settledCtx);
          } catch {
            continue;
          }
        }
      } catch {
        return;
      }
    });

    pi.on('session_start', (_event, ctx) => {
      stopTimer();
      closeList();
      watched.clear();
      tickSeq = 0;
      activeCtx = ctx;
      activeSessionId = ctx.sessionManager.getSessionId() ?? null;
      refreshList();
      if (canShowWidget(ctx) && canOpenDialog(ctx)) {
        setImmediate(() => {
          if (activeCtx === ctx && activeSessionId !== null && unsubscribeListInput === null) bindListInput(ctx.ui);
        });
      }

      if (activeSessionId !== null) {
        let workflows = [];
        try {
          workflows = store.listWorkflows();
        } catch {
          workflows = [];
        }
        for (const item of workflows) {
          try {
            const source = store.readSource(item.workflowId);
            if (matchesSession(source, activeSessionId)) {
              watchWorkflow(item.workflowId, false);
            }
          } catch {
            continue;
          }
        }
      }

      timer = setInterval(tick, pollMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });

    pi.on('session_shutdown', () => {
      stopTimer();
      closeList();
      activeCtx = null;
      activeSessionId = null;
      watched.clear();
    });
  };
}
