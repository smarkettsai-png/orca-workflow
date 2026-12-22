import { formatResultMessage } from './format.js';

export const RESULT_CUSTOM_TYPE = 'orca-workflow-result';

export function getDeliveryState(store, workflowId, version) {
  const { receipts } = store.readDeliveryReceipts(workflowId);
  let hasIntent = false;
  for (const receipt of receipts) {
    if (receipt?.version !== version) {
      continue;
    }
    if (receipt.state === 'delivered') {
      return 'already';
    }
    if (receipt.state === 'intent') {
      hasIntent = true;
    }
  }
  return hasIntent ? 'unconfirmed' : 'pending';
}

export function parseResultMessageDetails(message) {
  if (!message || typeof message !== 'object') {
    return null;
  }
  if (message.role !== 'custom' || message.customType !== RESULT_CUSTOM_TYPE) {
    return null;
  }
  const details = message.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return null;
  }
  const { workflowId, version } = details;
  if (typeof workflowId !== 'string' || workflowId.length === 0) {
    return null;
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return null;
  }
  return { workflowId, version };
}

export function confirmDelivery({ store, workflowId, version, sessionId }) {
  const state = getDeliveryState(store, workflowId, version);
  if (state === 'already') {
    return 'already';
  }
  if (state !== 'unconfirmed') {
    return 'unmatched';
  }
  store.appendDeliveryReceipt(workflowId, {
    workflowId,
    version,
    sessionId,
    at: new Date().toISOString(),
    state: 'delivered',
  });
  return 'delivered';
}

export function deliverResult({ store, workflowId, sessionId, send, plan = undefined }) {
  const result = store.readLatestResult(workflowId);
  if (result === null) {
    return 'none';
  }

  const state = getDeliveryState(store, workflowId, result.version);
  if (state === 'already') {
    return 'already';
  }
  if (state === 'unconfirmed') {
    return 'unconfirmed';
  }

  let resolvedPlan = plan;
  if (resolvedPlan === undefined) {
    try {
      resolvedPlan = store.readPlan(workflowId);
    } catch {
      resolvedPlan = null;
    }
  }

  store.appendDeliveryReceipt(workflowId, {
    workflowId,
    version: result.version,
    sessionId,
    at: new Date().toISOString(),
    state: 'intent',
  });

  const message = formatResultMessage(workflowId, result, resolvedPlan);
  try {
    send(message, { result, plan: resolvedPlan });
  } catch {
    return 'unconfirmed';
  }

  return 'queued';
}
