import crypto from 'node:crypto';
import path from 'node:path';
import { formatCliCommand, formatStatusCommand } from '../cli/args.js';
import { controlOutcome, submitControl } from '../control/index.js';
import { submitWorkflow } from '../coordinator/index.js';
import { createOrcaClient } from '../orca/client.js';
import { resolveHome } from '../state/home.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';
import { createStore } from '../store/index.js';
import { deliverResult, getDeliveryState } from './delivery.js';
import { formatWorkflowStatusLine } from './format.js';
import { buildAgentPlan } from './plan.js';
import { openWorkflowScreen } from './screen.js';

const SETTLED_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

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

function formatToolError(error) {
  if (error && typeof error.code === 'string' && error.code.length > 0) {
    return new Error(`${error.code}: ${error.message}`, { cause: error });
  }
  return error;
}

export function createOrcaWorkflowExtension({
  env = process.env,
  home,
  pollMs = 1000,
  orca = null,
  submitControlFn = submitControl,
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
    const watched = new Map();

    function stopTimer() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }

    function watchWorkflow(workflowId, seenLive, { afterVersion = null, pendingRequestId = null } = {}) {
      const existing = watched.get(workflowId);
      if (existing) {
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
        notified: false,
        afterVersion,
        pendingRequestId,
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
      const submitted = await submitWorkflow({
        planPath,
        workspaceRoot: workspace ?? ctx.cwd,
        env,
        home: resolvedHome,
        origin: {
          host: 'pi',
          sessionId,
          sessionFile,
        },
      });

      const isSettled =
        SETTLED_STATUSES.has(submitted.status) &&
        store.readLatestResult(submitted.workflowId) !== null;
      watchWorkflow(submitted.workflowId, !isSettled);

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
      const ctx = activeCtx;
      const sessionId = activeSessionId;

      for (const [workflowId, entry] of [...watched.entries()]) {
        try {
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
                    watched.delete(workflowId);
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
              ctx.ui.setStatus(
                statusKeyFor(workflowId),
                formatWorkflowStatusLine(workflowId, snapshot),
              );
            }
            continue;
          }

          if (entry.seenLive) {
            if (entry.lastSeq !== snapshot.lastSeq) {
              entry.lastSeq = snapshot.lastSeq;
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
                    customType: 'orca-workflow-result',
                    content,
                    display: true,
                    details: { workflowId, version: latestResult.version },
                  },
                  { deliverAs: 'followUp', triggerTurn: true },
                ),
            });
            if (outcome === 'unconfirmed' && !entry.notified) {
              entry.notified = true;
              ctx.ui.notify(settledNoticeFor(workflowId, snapshot.status), 'warning');
            }
            ctx.ui.setStatus(statusKeyFor(workflowId), undefined);
            watched.delete(workflowId);
            continue;
          }

          const deliveryState = getDeliveryState(store, workflowId, latestResult.version);
          if (deliveryState !== 'already' && !entry.notified) {
            entry.notified = true;
            ctx.ui.notify(settledNoticeFor(workflowId, snapshot.status), 'info');
          }
          watched.delete(workflowId);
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
            onControlSubmitted({ workflowId, action, res }) {
              if (action !== 'retry' && action !== 'resume') {
                return;
              }
              try {
                const source = store.readSource(workflowId);
                if (!matchesSession(source, sessionId)) {
                  return;
                }
                const latest = store.readLatestResult(workflowId);
                const afterVersion = latest ? latest.version : null;
                watchWorkflow(workflowId, true, {
                  afterVersion: action === 'retry' ? afterVersion : null,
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

    pi.on('session_start', (event, ctx) => {
      stopTimer();
      watched.clear();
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
