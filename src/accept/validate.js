import { isAgyGatedStep } from '../plan/index.js';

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
  let expectedDispatchId = null;
  if (!isPlainObject(expected)) {
    reasons.push('Expected dispatch binding must be an object with a non-empty dispatchId.');
  } else if (!isNonEmptyString(expected.dispatchId)) {
    reasons.push('Expected dispatchId must be a non-empty string.');
  } else {
    expectedDispatchId = expected.dispatchId;
  }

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
  } else if (expectedDispatchId !== null && receipt.dispatchId !== expectedDispatchId) {
    reasons.push(
      `Receipt dispatchId "${receipt.dispatchId}" does not match expected dispatch "${expectedDispatchId}".`,
    );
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

function validateReportPayload(step, report, reasons, classification) {
  const malformed = (reason) => {
    reasons.push(reason);
    classification.formatError = true;
  };
  const rejected = (reason) => {
    reasons.push(reason);
    classification.otherError = true;
  };

  if (!isPlainObject(report)) {
    malformed('Report must be an object.');
    return;
  }

  if (!isNonEmptyString(report.summary)) {
    malformed('Report summary must be a non-empty string.');
  }

  if (!Array.isArray(report.evidence)) {
    malformed('Report evidence must be an array of non-empty strings.');
  } else if (report.evidence.length === 0) {
    malformed('Report evidence must not be empty.');
  } else {
    for (let i = 0; i < report.evidence.length; i += 1) {
      if (!isNonEmptyString(report.evidence[i])) {
        malformed(`Report evidence[${i}] must be a non-empty string.`);
      }
    }
  }

  const checksByName = new Map();
  let checksMalformed = false;
  if (!Array.isArray(report.checks)) {
    malformed('Report checks must be an array.');
    checksMalformed = true;
  } else {
    for (let i = 0; i < report.checks.length; i += 1) {
      const check = report.checks[i];
      if (!isPlainObject(check)) {
        malformed(`Report checks[${i}] must be an object.`);
        checksMalformed = true;
        continue;
      }

      if (!isNonEmptyString(check.name)) {
        malformed(`Report checks[${i}].name must be a non-empty string.`);
        checksMalformed = true;
      }

      if (!VALID_CHECK_STATUSES.has(check.status)) {
        malformed(
          `Report checks[${i}].status must be "passed", "failed", or "skipped" (got ${JSON.stringify(check.status)}).`,
        );
        checksMalformed = true;
      }

      if (!isNonEmptyString(check.evidence)) {
        malformed(`Report checks[${i}].evidence must be a non-empty string.`);
        checksMalformed = true;
      }

      if (isNonEmptyString(check.name)) {
        let bucket = checksByName.get(check.name);
        if (!bucket) {
          bucket = [];
          checksByName.set(check.name, bucket);
        } else if (bucket.length === 1) {
          rejected(`Duplicate check entry for "${check.name}".`);
        }
        bucket.push(check);
      }
    }
  }

  const requiredChecks = step?.requiredChecks === undefined ? [] : step.requiredChecks;
  if (!Array.isArray(requiredChecks)) {
    rejected('Step requiredChecks must be an array of strings.');
  } else {
    for (const reqName of requiredChecks) {
      if (!isNonEmptyString(reqName)) {
        rejected('Step requiredChecks entries must be non-empty strings.');
        continue;
      }
      const entries = checksByName.get(reqName);
      if (!entries || entries.length === 0) {
        reasons.push(`Required check "${reqName}" is missing.`);
        classification.otherError ||= !checksMalformed;
        continue;
      }
      for (const entry of entries) {
        if (entry.status !== 'passed') {
          reasons.push(
            `Required check "${reqName}" did not pass (status: ${JSON.stringify(entry.status)}).`,
          );
          classification.otherError ||= VALID_CHECK_STATUSES.has(entry.status);
        }
      }
    }
  }

  if (!Array.isArray(report.blockers)) {
    malformed('Report blockers must be an array.');
  } else if (report.blockers.length > 0) {
    const details = report.blockers.map(formatBlocker).join('; ');
    rejected(
      `Report has ${report.blockers.length} unresolved blocker(s): ${details}.`,
    );
  }
}

function evaluateReport(step, receipt, report, expected) {
  const reasons = [];

  if (!isPlainObject(step)) {
    reasons.push('Step must be an object.');
  } else if (!VALID_ACCEPT_MODES.has(step.accept)) {
    reasons.push(
      `Step accept mode must be "report" or "review" (got ${JSON.stringify(step.accept)}).`,
    );
  }

  validateReceipt(step, receipt, expected, reasons);
  const classification = {
    formatError: false,
    otherError: reasons.length > 0,
  };
  validateReportPayload(step, report, reasons, classification);

  if (reasons.length > 0) {
    return {
      verdict: 'failed',
      reasons,
      formatOnly: classification.formatError && !classification.otherError,
    };
  }

  return {
    verdict: step.accept === 'review' && !isAgyGatedStep(step) ? 'needs_review' : 'passed',
    reasons: [],
    formatOnly: false,
  };
}

export function validateReport(step, receipt, report, expected) {
  const { verdict, reasons } = evaluateReport(step, receipt, report, expected);
  return { verdict, reasons };
}

export function isReportFormatFailure(step, receipt, report, expected) {
  return evaluateReport(step, receipt, report, expected).formatOnly;
}
