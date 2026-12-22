import crypto from 'node:crypto';
import path from 'node:path';
import { formatCliCommand, formatStatusCommand } from '../cli/args.js';
import { controlOutcome, submitControl } from '../control/index.js';
import { submitWorkflow } from '../coordinator/index.js';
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
import { formatWorkflowStatusLine } from './format.js';
import { buildAgentPlan } from './plan.js';
import { openWorkflowScreen } from './screen.js';

const SETTLED_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
const DORMANT_CHECK_TICKS = 5;

const ORCA_AGENT_PARAMETERS = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: 'Agent identifier to run.',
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
  required: ['agent', 'task'],
  additionalProperties: false,
};

const ORCA_WORKFLOW_PARAMETERS = {
  type: 'object',
  properties: {
    plan: {
      type: 'object',
      description: 'Multi-step workflow plan object (SPEC 4.1 shape: version 1, steps, optional maxParallel).',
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

function settledNoticeFor(workflowId, status) {
  return `orca-workflow ${workflowId} settled (${status}); retrieve with: ${formatCliCommand(`result ${workflowId} --json`)}`;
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
        ctx.ui.notify(settledNoticeFor(workflowId, awaiting.status), 'warning');
      }
      entry.awaitingDelivery = null;
      if (shouldDropWatch(workflowId, entry, awaiting.version)) {
        markDormant(entry, awaiting.version);
      }
    }

    function watchWorkflow(workflowId, seenLive, { afterVersion = null, pendingRequestId = null } = {}) {
      const existing = watched.get(workflowId);
      if (existing) {
        existing.dormant = false;
        existing.dormantVersion = null;
        existing.nextDormantCheckTick = 0;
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
      watched.set(workflowId, {
        seenLive,
        lastSeq: null,
        hasStatus: false,
        notified: false,
        afterVersion,
        pendingRequestId,
        awaitingDelivery: null,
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
          watchWorkflow(workflowId, true);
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

      watchWorkflow(submitted.workflowId, true);

      let stepCount = Array.isArray(plan?.steps) ? plan.steps.length : 0;
      try {
        const storedPlan = store.readPlan(submitted.workflowId);
        if (Array.isArray(storedPlan?.steps)) {
          stepCount = storedPlan.steps.length;
        }
      } catch {
        stepCount = Array.isArray(plan?.steps) ? plan.steps.length : 0;
      }

      return { submitted, stepCount };
    }

    function tick() {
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
            if (entry.lastSeq !== snapshot.lastSeq) {
              entry.lastSeq = snapshot.lastSeq;
              entry.hasStatus = true;
              ctx.ui.setStatus(
                statusKeyFor(workflowId),
                formatWorkflowStatusLine(workflowId, snapshot),
              );
            }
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
            if (entry.lastSeq !== snapshot.lastSeq) {
              entry.lastSeq = snapshot.lastSeq;
              entry.hasStatus = true;
              ctx.ui.setStatus(
                statusKeyFor(workflowId),
                formatWorkflowStatusLine(workflowId, snapshot),
              );
            }
            const outcome = deliverResult({
              store,
              workflowId,
              sessionId,
              send: (content) =>
                pi.sendMessage(
                  {
                    customType: RESULT_CUSTOM_TYPE,
                    content,
                    display: true,
                    details: { workflowId, version: latestResult.version },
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
              ctx.ui.notify(settledNoticeFor(workflowId, snapshot.status), 'warning');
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
            ctx.ui.notify(settledNoticeFor(workflowId, snapshot.status), 'info');
          }
          markDormant(entry, latestResult.version);
        } catch {
          continue;
        }
      }
    }

    pi.registerTool({
      name: 'OrcaAgent',
      label: 'OrcaAgent',
      description: 'Submit a single-step read-only agent workflow via orca-workflow.',
      parameters: ORCA_AGENT_PARAMETERS,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        try {
          const plan = buildAgentPlan({
            agent: params?.agent,
            task: params?.task,
          });
          const { submitted } = await submitAndWatch({
            plan,
            workspace: params?.workspace,
            ctx,
          });

          return {
            content: [
              {
                type: 'text',
                text: [
                  `Workflow ${submitted.workflowId} submitted (${submitted.status}).`,
                  'The result arrives as a message when it settles; do not poll.',
                  `Manual check: ${formatStatusCommand(submitted.workflowId)}`,
                ].join('\n'),
              },
            ],
            details: {
              workflowId: submitted.workflowId,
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
        'Submit a multi-step workflow plan (SPEC 4.1 shape) via orca-workflow. Write steps require non-empty paths and accept "review". The tool returns at once and the result arrives later as a follow-up message; never poll.',
      parameters: ORCA_WORKFLOW_PARAMETERS,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        try {
          const { submitted, stepCount } = await submitAndWatch({
            plan: params?.plan,
            workspace: params?.workspace,
            ctx,
          });

          return {
            content: [
              {
                type: 'text',
                text: [
                  `Workflow ${submitted.workflowId} submitted (${submitted.status}, ${stepCount} step(s)).`,
                  'The result arrives as a follow-up message when it settles; never poll.',
                  `Status: ${formatStatusCommand(submitted.workflowId)}`,
                  `Result: ${formatCliCommand(`result ${submitted.workflowId} --json`)}`,
                ].join('\n'),
              },
            ],
            details: {
              workflowId: submitted.workflowId,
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
        description: 'Open the orca-workflow management screen.',
        handler: async (_args, ctx) => {
          const sessionId = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
          await openWorkflowScreen({
            ctx,
            store,
            sessionId,
            getOrca: getOrcaClient,
            env,
            home: resolvedHome,
            submitControlFn,
            takeoverFn,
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

    pi.on('session_start', (event, ctx) => {
      stopTimer();
      watched.clear();
      tickSeq = 0;
      activeCtx = ctx;
      activeSessionId = ctx.sessionManager.getSessionId() ?? null;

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
      activeCtx = null;
      activeSessionId = null;
      watched.clear();
    });
  };
}
