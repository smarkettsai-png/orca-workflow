import crypto from 'node:crypto';
import { createStoreError } from './errors.js';

const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

let lastTimestampMs = 0;
let sameMsCounter = 0;

function formatUtcCompactTimestamp(ms) {
  const d = new Date(ms);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = String(d.getUTCHours()).padStart(2, '0');
  const minute = String(d.getUTCMinutes()).padStart(2, '0');
  const second = String(d.getUTCSeconds()).padStart(2, '0');
  const millis = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${year}${month}${day}t${hour}${minute}${second}${millis}z`;
}

export function newWorkflowId() {
  const now = Date.now();
  if (now > lastTimestampMs) {
    lastTimestampMs = now;
    sameMsCounter = 0;
  } else {
    sameMsCounter += 1;
  }

  const ts = formatUtcCompactTimestamp(lastTimestampMs);
  const counter = sameMsCounter.toString(36).padStart(4, '0');
  const random = crypto.randomBytes(6).toString('hex');
  return `${ts}-${counter}-${random}`;
}

export function isValidWorkflowId(value) {
  return typeof value === 'string' && WORKFLOW_ID_PATTERN.test(value);
}

export function assertWorkflowId(id) {
  if (!isValidWorkflowId(id)) {
    throw createStoreError(
      'INVALID_WORKFLOW_ID',
      'workflowId must match /^[a-z0-9][a-z0-9-]{0,127}$/ and contain no path characters.',
    );
  }
  return id;
}
