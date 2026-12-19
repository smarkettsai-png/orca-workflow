const VALID_CHECK_STATUSES = new Set(['passed', 'failed', 'skipped']);
const VALID_ACCEPT_MODES = new Set(['report', 'review']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function formatBlocker(blocker) {
  if (typeof blocker === 'string') {
    return blocker;
  }
  return JSON.stringify(blocker);
}

function validateReceipt(step, receipt, expected, reasons) {
  if (!isPlainObject(receipt)) {
    reasons.push('Receipt must be an object.');
    return;
  }

  if (receipt.type !== 'worker_done') {
    reasons.push(
      `Receipt type must be "worker_done" (got ${JSON.stringify(receipt.type)}).`,
    );
  }

  if (receipt.outcome !== 'succeeded') {
    reasons.push(
      `Receipt outcome must be "succeeded" (got ${JSON.stringify(receipt.outcome)}).`,
    );
  }

  if (!isNonEmptyString(receipt.dispatchId)) {
    reasons.push('Receipt is missing a non-empty dispatchId.');
  } else {
    const expectedDispatchId =
      expected?.dispatchId !== undefined ? expected.dispatchId : step?.dispatchId;
    if (expectedDispatchId !== undefined) {
      if (!isNonEmptyString(expectedDispatchId)) {
        reasons.push('Expected dispatchId must be a non-empty string.');
      } else if (receipt.dispatchId !== expectedDispatchId) {
        reasons.push(
          `Receipt dispatchId "${receipt.dispatchId}" does not match expected dispatch "${expectedDispatchId}".`,
        );
      }
    }
  }

  const expectedAgent = expected?.agent !== undefined ? expected.agent : step?.agent;
  if (receipt.agent !== undefined && isNonEmptyString(expectedAgent)) {
    if (receipt.agent !== expectedAgent) {
      reasons.push(
        `Receipt agent "${receipt.agent}" does not match step agent "${expectedAgent}".`,
      );
    }
  }

  if (receipt.stepId !== undefined && isNonEmptyString(step?.id)) {
    if (receipt.stepId !== step.id) {
      reasons.push(
        `Receipt stepId "${receipt.stepId}" does not match step id "${step.id}".`,
      );
    }
  }
}

function validateReportPayload(step, report, reasons) {
  if (!isPlainObject(report)) {
    reasons.push('Report must be an object.');
    return;
  }

  if (!isNonEmptyString(report.summary)) {
    reasons.push('Report summary must be a non-empty string.');
  }

  if (!Array.isArray(report.evidence)) {
    reasons.push('Report evidence must be an array of non-empty strings.');
  } else if (report.evidence.length === 0) {
    reasons.push('Report evidence must not be empty.');
  } else {
    for (let i = 0; i < report.evidence.length; i += 1) {
      if (!isNonEmptyString(report.evidence[i])) {
        reasons.push(`Report evidence[${i}] must be a non-empty string.`);
      }
    }
  }

  const checksByName = new Map();
  if (!Array.isArray(report.checks)) {
    reasons.push('Report checks must be an array.');
  } else {
    for (let i = 0; i < report.checks.length; i += 1) {
      const check = report.checks[i];
      if (!isPlainObject(check)) {
        reasons.push(`Report checks[${i}] must be an object.`);
        continue;
      }

      if (!isNonEmptyString(check.name)) {
        reasons.push(`Report checks[${i}].name must be a non-empty string.`);
      }

      if (!VALID_CHECK_STATUSES.has(check.status)) {
        reasons.push(
          `Report checks[${i}].status must be "passed", "failed", or "skipped" (got ${JSON.stringify(check.status)}).`,
        );
      }

      if (!isNonEmptyString(check.evidence)) {
        reasons.push(`Report checks[${i}].evidence must be a non-empty string.`);
      }

      if (isNonEmptyString(check.name)) {
        let bucket = checksByName.get(check.name);
        if (!bucket) {
          bucket = [];
          checksByName.set(check.name, bucket);
        } else if (bucket.length === 1) {
          reasons.push(`Duplicate check entry for "${check.name}".`);
        }
        bucket.push(check);
      }
    }
  }

  const requiredChecks = step?.requiredChecks === undefined ? [] : step.requiredChecks;
  if (!Array.isArray(requiredChecks)) {
    reasons.push('Step requiredChecks must be an array of strings.');
  } else {
    for (const reqName of requiredChecks) {
      if (!isNonEmptyString(reqName)) {
        reasons.push('Step requiredChecks entries must be non-empty strings.');
        continue;
      }
      const entries = checksByName.get(reqName);
      if (!entries || entries.length === 0) {
        reasons.push(`Required check "${reqName}" is missing.`);
        continue;
      }
      for (const entry of entries) {
        if (entry.status !== 'passed') {
          reasons.push(
            `Required check "${reqName}" did not pass (status: ${JSON.stringify(entry.status)}).`,
          );
        }
      }
    }
  }

  if (!Array.isArray(report.blockers)) {
    reasons.push('Report blockers must be an array.');
  } else if (report.blockers.length > 0) {
    const details = report.blockers.map(formatBlocker).join('; ');
    reasons.push(
      `Report has ${report.blockers.length} unresolved blocker(s): ${details}.`,
    );
  }
}

/**
 * Validate an Orca `worker_done` receipt and structured worker report against a
 * plan step's acceptance contract. Every violation is collected in `reasons`.
 *
 * When all checks pass, `accept: "report"` returns `verdict: "passed"` and
 * `accept: "review"` returns `verdict: "needs_review"` (requiring human approval).
 *
 * @param {object} step Normalized plan step (may optionally include `dispatchId`).
 * @param {object} receipt Orca `worker_done` receipt payload.
 * @param {object} report Worker structured report payload.
 * @param {{ dispatchId?: string, agent?: string }} [expected] Optional expected receipt identity overrides.
 * @returns {{ verdict: 'passed' | 'needs_review' | 'failed', reasons: string[] }}
 */
export function validateReport(step, receipt, report, expected = {}) {
  const reasons = [];

  if (!isPlainObject(step)) {
    reasons.push('Step must be an object.');
  } else if (!VALID_ACCEPT_MODES.has(step.accept)) {
    reasons.push(
      `Step accept mode must be "report" or "review" (got ${JSON.stringify(step.accept)}).`,
    );
  }

  validateReceipt(step, receipt, expected, reasons);
  validateReportPayload(step, report, reasons);

  if (reasons.length > 0) {
    return { verdict: 'failed', reasons };
  }

  return {
    verdict: step.accept === 'review' ? 'needs_review' : 'passed',
    reasons: [],
  };
}
