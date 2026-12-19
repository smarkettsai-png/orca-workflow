import { formatResultMessage } from './format.js';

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

export function deliverResult({ store, workflowId, sessionId, send }) {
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

  const at = new Date().toISOString();
  const baseRecord = {
    workflowId,
    version: result.version,
    sessionId,
    at,
  };
  store.appendDeliveryReceipt(workflowId, { ...baseRecord, state: 'intent' });

  const message = formatResultMessage(workflowId, result);
  try {
    send(message);
  } catch {
    return 'unconfirmed';
  }

  store.appendDeliveryReceipt(workflowId, { ...baseRecord, state: 'delivered' });
  return 'delivered';
}
