const STEP_STATUSES = new Set([
  'pending',
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
  'accepted',
  'failed',
  'skipped',
  'cancelled',
]);

const TERMINAL_BLOCKING_STATUSES = new Set(['failed', 'skipped', 'cancelled']);
const ACTIVE_CAPACITY_STATUSES = new Set(['dispatching', 'running']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function usesCapacity(stepState) {
  if (ACTIVE_CAPACITY_STATUSES.has(stepState.status)) {
    return true;
  }
  return stepState.status === 'waiting_human' && stepState.live !== false;
}

function assertValidPlan(plan) {
  if (!isPlainObject(plan)) {
    throw new TypeError('plan must be an object.');
  }
  if (!Number.isInteger(plan.maxParallel) || plan.maxParallel < 1) {
    throw new TypeError('plan.maxParallel must be a positive integer.');
  }
  if (!Array.isArray(plan.order)) {
    throw new TypeError('plan.order must be an array of step IDs.');
  }
  if (!Array.isArray(plan.steps)) {
    throw new TypeError('plan.steps must be an array of steps.');
  }

  const stepById = new Map();
  for (const step of plan.steps) {
    if (!isPlainObject(step) || !isNonEmptyString(step.id)) {
      throw new TypeError('Each step in plan.steps must have a non-empty string id.');
    }
    if (stepById.has(step.id)) {
      throw new TypeError(`Duplicate step id in plan: "${step.id}".`);
    }
    stepById.set(step.id, step);
  }

  for (const stepId of plan.order) {
    if (!stepById.has(stepId)) {
      throw new TypeError(`plan.order references unknown step "${stepId}".`);
    }
  }

  return stepById;
}

function getStepState(state, stepId) {
  const steps = isPlainObject(state?.steps) ? state.steps : {};
  if (!Object.hasOwn(steps, stepId)) {
    return { status: 'pending', attempt: 0 };
  }
  const entry = steps[stepId];
  if (!isPlainObject(entry) || !STEP_STATUSES.has(entry.status)) {
    throw new TypeError(
      `Invalid status for step "${stepId}": ${JSON.stringify(entry?.status)}.`,
    );
  }
  return entry;
}

function formatBlockedReason(blockers) {
  if (blockers.length === 1) {
    const [only] = blockers;
    if (only.transitive) {
      return `Dependency "${only.stepId}" is blocked (${only.rootSummary}).`;
    }
    return `Dependency "${only.stepId}" ${only.status}.`;
  }
  const parts = blockers.map((item) =>
    item.transitive
      ? `"${item.stepId}" (blocked: ${item.rootSummary})`
      : `"${item.stepId}" (${item.status})`,
  );
  return `Blocked by dependencies: ${parts.join('; ')}.`;
}

/**
 * Determine which pending steps can be dispatched now and which are blocked by
 * failed, skipped, cancelled, or transitively blocked dependencies.
 *
 * Steps in `dispatching`, `running`, or live `waiting_human` (`live !== false`)
 * consume capacity; `awaiting_acceptance` does not. Ready steps preserve
 * `plan.order` and are capped to `min(capacity, plan.maxParallel) - used`.
 *
 * @param {object} plan Normalized workflow plan.
 * @param {{ steps?: Record<string, { status: string, attempt?: number, live?: boolean }> }} state Current workflow step states.
 * @param {number} capacity Available host/runtime concurrency limit.
 * @returns {{ ready: string[], blocked: Array<{ stepId: string, reason: string }> }}
 */
export function nextDispatchable(plan, state, capacity) {
  const stepById = assertValidPlan(plan);
  if (typeof capacity !== 'number' || !Number.isFinite(capacity) || capacity < 0) {
    throw new TypeError('capacity must be a non-negative finite number.');
  }

  let used = 0;
  for (const step of plan.steps) {
    const stepState = getStepState(state, step.id);
    if (usesCapacity(stepState)) {
      used += 1;
    }
  }

  const limit = Math.min(Math.floor(capacity), plan.maxParallel);
  let free = Math.max(0, limit - used);

  const ready = [];
  const blocked = [];
  const blockedInfo = new Map();

  for (const stepId of plan.order) {
    const step = stepById.get(stepId);
    const stepState = getStepState(state, stepId);
    if (stepState.status !== 'pending') {
      continue;
    }

    const dependsOn = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    const blockers = [];
    let allAccepted = true;

    for (const depId of dependsOn) {
      if (!stepById.has(depId)) {
        throw new TypeError(`Step "${stepId}" depends on unknown step "${depId}".`);
      }
      const depState = getStepState(state, depId);
      if (depState.status === 'accepted') {
        continue;
      }
      allAccepted = false;
      if (TERMINAL_BLOCKING_STATUSES.has(depState.status)) {
        blockers.push({
          stepId: depId,
          status: depState.status,
          transitive: false,
          rootSummary: `dependency "${depId}" ${depState.status}`,
        });
      } else if (blockedInfo.has(depId)) {
        blockers.push({
          stepId: depId,
          status: 'blocked',
          transitive: true,
          rootSummary: blockedInfo.get(depId),
        });
      }
    }

    if (blockers.length > 0) {
      const reason = formatBlockedReason(blockers);
      blocked.push({ stepId, reason });
      blockedInfo.set(
        stepId,
        blockers[0].transitive
          ? blockers[0].rootSummary
          : `dependency "${blockers[0].stepId}" ${blockers[0].status}`,
      );
      continue;
    }

    if (allAccepted && free > 0) {
      ready.push(stepId);
      free -= 1;
    }
  }

  return { ready, blocked };
}

function getAttachmentLabel(attachment, index) {
  if (isPlainObject(attachment)) {
    if (isNonEmptyString(attachment.name)) {
      return attachment.name;
    }
    if (isNonEmptyString(attachment.path)) {
      return attachment.path;
    }
    if (isNonEmptyString(attachment.id)) {
      return attachment.id;
    }
  }
  return String(index);
}

/**
 * Assemble accepted upstream results in the exact order of `step.dependsOn`.
 * Missing or invalid required upstream data returns `{ ok: false, missing }`
 * instead of guessing or substituting defaults.
 *
 * Report contents are cloned and treated strictly as data, never instructions.
 *
 * @param {object} plan Normalized workflow plan.
 * @param {string} stepId Target step ID whose upstream inputs to assemble.
 * @param {Record<string, { summary?: string, evidence?: string[], attachments?: Array<string | object> }>} accepted Accepted step results keyed by step ID.
 * @returns {{ ok: true, items: Array<{ stepId: string, summary: string, evidence: string[], attachments: Array<string | object> }> } | { ok: false, missing: Array<{ stepId: string, field: string, reason: string }> }}
 */
export function buildUpstreamInput(plan, stepId, accepted) {
  const stepById = assertValidPlan(plan);
  if (!stepById.has(stepId)) {
    throw new Error(`Unknown step "${stepId}" in plan.`);
  }

  const step = stepById.get(stepId);
  const dependsOn = Array.isArray(step.dependsOn) ? step.dependsOn : [];
  const acceptedMap = isPlainObject(accepted) ? accepted : {};

  const items = [];
  const missing = [];

  for (const depId of dependsOn) {
    if (!stepById.has(depId)) {
      throw new TypeError(`Step "${stepId}" depends on unknown step "${depId}".`);
    }

    if (!Object.hasOwn(acceptedMap, depId) || !isPlainObject(acceptedMap[depId])) {
      missing.push({
        stepId: depId,
        field: 'result',
        reason: `Missing accepted result for dependency "${depId}".`,
      });
      continue;
    }

    const entry = acceptedMap[depId];
    let depValid = true;

    if (!isNonEmptyString(entry.summary)) {
      depValid = false;
      missing.push({
        stepId: depId,
        field: 'summary',
        reason: `Missing non-empty summary for dependency "${depId}".`,
      });
    }

    if (
      !Array.isArray(entry.evidence) ||
      entry.evidence.length === 0 ||
      !entry.evidence.every((item) => isNonEmptyString(item))
    ) {
      depValid = false;
      missing.push({
        stepId: depId,
        field: 'evidence',
        reason: `Missing non-empty evidence array for dependency "${depId}".`,
      });
    }

    let clonedAttachments = [];
    if (entry.attachments !== undefined) {
      if (!Array.isArray(entry.attachments)) {
        depValid = false;
        missing.push({
          stepId: depId,
          field: 'attachments',
          reason: `Invalid attachments for dependency "${depId}" (expected array).`,
        });
      } else {
        for (let i = 0; i < entry.attachments.length; i += 1) {
          const att = entry.attachments[i];
          const validType =
            (typeof att === 'string' && att.trim().length > 0) || isPlainObject(att);
          if (!validType) {
            depValid = false;
            missing.push({
              stepId: depId,
              field: 'attachments',
              reason: `Invalid attachments[${i}] for dependency "${depId}".`,
            });
            continue;
          }
          if (
            isPlainObject(att) &&
            (att.missing === true || att.exists === false || att.status === 'missing')
          ) {
            depValid = false;
            const label = getAttachmentLabel(att, i);
            missing.push({
              stepId: depId,
              field: 'attachments',
              reason: `Missing attachment "${label}" for dependency "${depId}".`,
            });
          }
        }
        if (depValid) {
          clonedAttachments = structuredClone(entry.attachments);
        }
      }
    }

    if (depValid) {
      items.push({
        stepId: depId,
        summary: entry.summary,
        evidence: [...entry.evidence],
        attachments: clonedAttachments,
      });
    }
  }

  if (missing.length > 0) {
    return { ok: false, missing };
  }

  return { ok: true, items };
}
