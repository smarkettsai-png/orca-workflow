import crypto from 'node:crypto';
import path from 'node:path';
import { formatCliCommand, formatStatusCommand } from '../cli/args.js';
import { submitWorkflow } from '../coordinator/index.js';
import { resolveHome } from '../state/home.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';
import { createStore } from '../store/index.js';
import { deliverResult, getDeliveryState } from './delivery.js';
import { formatProgress } from './format.js';
import { buildAgentPlan } from './plan.js';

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

export function createOrcaWorkflowExtension({
  env = process.env,
  home,
  pollMs = 1000,
} = {}) {
  const resolvedHome = path.resolve(home ?? resolveHome(env));
  const store = createStore(resolvedHome);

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

    function watchWorkflow(workflowId, seenLive) {
      const existing = watched.get(workflowId);
      if (existing) {
        if (seenLive) {
          existing.seenLive = true;
        }
        return;
      }
      watched.set(workflowId, {
        seenLive,
        lastSeq: null,
        notified: false,
      });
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

          if (!settled) {
            entry.seenLive = true;
            if (entry.lastSeq !== snapshot.lastSeq) {
              entry.lastSeq = snapshot.lastSeq;
              ctx.ui.setStatus(
                statusKeyFor(workflowId),
                `orca-workflow ${workflowId}: ${formatProgress(snapshot)}`,
              );
            }
            continue;
          }

          if (entry.seenLive) {
            if (entry.lastSeq !== snapshot.lastSeq) {
              entry.lastSeq = snapshot.lastSeq;
              ctx.ui.setStatus(
                statusKeyFor(workflowId),
                `orca-workflow ${workflowId}: ${formatProgress(snapshot)}`,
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
          const submissionsDir = path.join(resolvedHome, 'submissions');
          ensureDir(submissionsDir);
          const planPath = path.join(submissionsDir, `${crypto.randomUUID()}.json`);
          writeFileAtomic(planPath, JSON.stringify(plan, null, 2));

          const sessionId = ctx.sessionManager.getSessionId();
          const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
          const submitted = await submitWorkflow({
            planPath,
            workspaceRoot: params?.workspace ?? ctx.cwd,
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
          if (error && typeof error.code === 'string' && error.code.length > 0) {
            throw new Error(`${error.code}: ${error.message}`, { cause: error });
          }
          throw error;
        }
      },
    });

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
