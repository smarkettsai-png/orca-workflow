import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from '../state/home.js';
import { createStoreError } from './errors.js';
import {
  appendJsonlLine,
  ensureDir,
  isPlainObject,
  readJsonObjectOrNull,
  readJsonOrNull,
  readJsonlObjects,
  serializeJson,
  syncDirIfSupported,
  writeExclusiveFile,
  writeFileAtomic,
} from './files.js';
import { isPidAlive } from './write-lock.js';
import { assertWorkflowId, isValidWorkflowId } from './workflow-id.js';

export const STORE_SCHEMA_VERSION = 1;

const WORKFLOWS_DIR = 'workflows';
const META_FILE = 'meta.json';
const PLAN_FILE = 'plan.json';
const SOURCE_FILE = 'source.json';
const EVENTS_FILE = 'events.jsonl';
const SNAPSHOT_FILE = 'snapshot.json';
const OWNER_FILE = 'owner.json';
const OWNER_TAKEOVER_LOCK_FILE = 'owner.takeover.lock';
const CONTROL_REQUESTS_FILE = 'control-requests.jsonl';
const CONTROL_RECEIPTS_FILE = 'control-receipts.jsonl';
const DELIVERY_RECEIPTS_FILE = 'delivery-receipts.jsonl';
const RESULT_FILE_PATTERN = /^result-([1-9][0-9]*)\.json$/;

const OPTIONAL_EVENT_FIELDS = [
  'stepId',
  'attempt',
  'runId',
  'taskId',
  'dispatchId',
  'agent',
  'messageId',
  'requestId',
];

function resolveStoreRoot(root) {
  if (root === undefined) {
    return resolveHome();
  }
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw createStoreError('INVALID_STORE_ROOT', 'Store root must be a non-empty string.');
  }
  return path.resolve(root);
}

function getLastSeq(records) {
  if (records.length === 0) {
    return 0;
  }
  const last = records[records.length - 1];
  return typeof last.seq === 'number' && Number.isInteger(last.seq) && last.seq >= 0
    ? last.seq
    : records.length;
}

function listResultVersions(wfDir) {
  let entries;
  try {
    entries = fs.readdirSync(wfDir, { withFileTypes: true });
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      return [];
    }
    throw cause;
  }

  const versions = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = RESULT_FILE_PATTERN.exec(entry.name);
    if (match) {
      versions.push(Number(match[1]));
    }
  }
  versions.sort((a, b) => a - b);
  return versions;
}

function assertPositiveInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw createStoreError('INVALID_ARGUMENT', `${label} must be a positive integer.`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw createStoreError('INVALID_ARGUMENT', `${label} must be a non-negative integer.`);
  }
}

export function createStore(root) {
  const storeRoot = resolveStoreRoot(root);
  const workflowsRoot = path.join(storeRoot, WORKFLOWS_DIR);

  function workflowDir(id) {
    const safeId = assertWorkflowId(id);
    return path.join(workflowsRoot, safeId);
  }

  function requireWorkflowDir(id) {
    const dir = workflowDir(id);
    if (!fs.existsSync(path.join(dir, META_FILE))) {
      throw createStoreError(
        'WORKFLOW_NOT_FOUND',
        `Workflow "${id}" has not been initialized.`,
        { details: { workflowId: id } },
      );
    }
    return dir;
  }

  function appendJournalRecord(id, fileName, label, recordBuilder) {
    const dir = requireWorkflowDir(id);
    const filePath = path.join(dir, fileName);
    const { records, tailCorrupt } = readJsonlObjects(filePath, label);
    if (tailCorrupt) {
      throw createStoreError(
        'CORRUPT_JOURNAL',
        `${label} for workflow "${id}" has a corrupt or truncated trailing line.`,
        { details: { workflowId: id, file: fileName } },
      );
    }
    const seq = getLastSeq(records) + 1;
    const entry = recordBuilder(seq);
    const line = serializeJson(entry, label);
    appendJsonlLine(filePath, line);
    return JSON.parse(line);
  }

  function appendAuxiliaryRecord(id, fileName, label, record) {
    if (!isPlainObject(record)) {
      throw createStoreError('INVALID_ARGUMENT', `${label} record must be a plain object.`);
    }
    return appendJournalRecord(id, fileName, label, (seq) => ({
      ...record,
      schemaVersion: STORE_SCHEMA_VERSION,
      workflowId: id,
      seq,
      time: new Date().toISOString(),
    }));
  }

  function initWorkflow(id, input) {
    const dir = workflowDir(id);
    if (!isPlainObject(input)) {
      throw createStoreError('INVALID_ARGUMENT', 'initWorkflow requires { plan, source }.');
    }

    const createdAt = new Date().toISOString();
    const meta = {
      schemaVersion: STORE_SCHEMA_VERSION,
      workflowId: id,
      createdAt,
    };

    const planJson = serializeJson(input.plan, 'plan');
    const sourceJson = serializeJson(input.source, 'source');
    const metaJson = serializeJson(meta, 'meta');

    if (
      fs.existsSync(path.join(dir, PLAN_FILE)) ||
      fs.existsSync(path.join(dir, SOURCE_FILE)) ||
      fs.existsSync(path.join(dir, META_FILE))
    ) {
      throw createStoreError(
        'WORKFLOW_EXISTS',
        `Workflow "${id}" already exists and its plan/source are immutable.`,
        { details: { workflowId: id } },
      );
    }

    ensureDir(dir);

    writeExclusiveFile(
      path.join(dir, PLAN_FILE),
      planJson,
      'WORKFLOW_EXISTS',
      `Immutable plan already exists for workflow "${id}".`,
    );
    writeExclusiveFile(
      path.join(dir, SOURCE_FILE),
      sourceJson,
      'WORKFLOW_EXISTS',
      `Immutable source already exists for workflow "${id}".`,
    );
    writeExclusiveFile(
      path.join(dir, META_FILE),
      metaJson,
      'WORKFLOW_EXISTS',
      `Workflow metadata already exists for workflow "${id}".`,
    );

    return { workflowId: id, createdAt };
  }

  function readPlan(id) {
    const dir = workflowDir(id);
    return readJsonObjectOrNull(path.join(dir, PLAN_FILE), 'CORRUPT_PLAN', 'plan.json');
  }

  function readSource(id) {
    const dir = workflowDir(id);
    return readJsonOrNull(path.join(dir, SOURCE_FILE), 'CORRUPT_SOURCE', 'source.json');
  }

  function appendEvent(id, event) {
    if (!isPlainObject(event)) {
      throw createStoreError('INVALID_ARGUMENT', 'event must be a plain object.');
    }
    if (typeof event.type !== 'string' || event.type.trim().length === 0) {
      throw createStoreError('INVALID_ARGUMENT', 'event.type must be a non-empty string.');
    }
    if (event.attempt !== undefined) {
      assertNonNegativeInteger(event.attempt, 'event.attempt');
    }

    return appendJournalRecord(id, EVENTS_FILE, EVENTS_FILE, (seq) => {
      const stored = {
        schemaVersion: STORE_SCHEMA_VERSION,
        workflowId: id,
        seq,
        time: new Date().toISOString(),
        type: event.type,
        payload: event.payload === undefined ? null : event.payload,
      };
      for (const field of OPTIONAL_EVENT_FIELDS) {
        if (event[field] !== undefined) {
          stored[field] = event[field];
        }
      }
      return stored;
    });
  }

  function readEvents(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(path.join(dir, EVENTS_FILE), EVENTS_FILE);
    return { events: records, tailCorrupt };
  }

  function quarantineEventsTail(id) {
    const dir = requireWorkflowDir(id);
    const filePath = path.join(dir, EVENTS_FILE);
    const { records, tailCorrupt } = readJsonlObjects(filePath, EVENTS_FILE);
    if (!tailCorrupt) {
      return { quarantined: false, file: null, bytes: 0, validEvents: records.length };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n');
    const validLines = lines.slice(0, records.length);
    const corruptTail = lines.slice(records.length).join('\n');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantineName = `events.corrupt-${stamp}-${crypto.randomBytes(3).toString('hex')}.txt`;
    const quarantinePath = path.join(dir, quarantineName);
    writeFileAtomic(quarantinePath, corruptTail);
    const cleaned = validLines.length > 0 ? `${validLines.join('\n')}\n` : '';
    writeFileAtomic(filePath, cleaned);
    return {
      quarantined: true,
      file: quarantinePath,
      bytes: Buffer.byteLength(corruptTail, 'utf8'),
      validEvents: records.length,
    };
  }

  function writeSnapshot(id, snapshot) {
    const dir = requireWorkflowDir(id);
    if (!isPlainObject(snapshot)) {
      throw createStoreError('INVALID_ARGUMENT', 'snapshot must be a plain object.');
    }

    let lastSeq;
    if (snapshot.lastSeq !== undefined) {
      assertNonNegativeInteger(snapshot.lastSeq, 'snapshot.lastSeq');
      lastSeq = snapshot.lastSeq;
    } else {
      const { records } = readJsonlObjects(path.join(dir, EVENTS_FILE), EVENTS_FILE);
      lastSeq = getLastSeq(records);
    }

    const stored = {
      ...snapshot,
      schemaVersion: STORE_SCHEMA_VERSION,
      workflowId: id,
      lastSeq,
      updatedAt: new Date().toISOString(),
    };
    const json = serializeJson(stored, 'snapshot');
    writeFileAtomic(path.join(dir, SNAPSHOT_FILE), json);
    return JSON.parse(json);
  }

  function readSnapshot(id) {
    const dir = workflowDir(id);
    return readJsonObjectOrNull(path.join(dir, SNAPSHOT_FILE), 'CORRUPT_SNAPSHOT', SNAPSHOT_FILE);
  }

  function writeResult(id, result) {
    const dir = requireWorkflowDir(id);
    if (!isPlainObject(result)) {
      throw createStoreError('INVALID_ARGUMENT', 'result must be a plain object.');
    }

    const existing = listResultVersions(dir);
    const nextVersion = existing.length === 0 ? 1 : existing[existing.length - 1] + 1;

    let version = nextVersion;
    if (result.version !== undefined) {
      assertPositiveInteger(result.version, 'result.version');
      const requestedPath = path.join(dir, `result-${result.version}.json`);
      if (fs.existsSync(requestedPath)) {
        throw createStoreError(
          'IMMUTABLE_FILE_EXISTS',
          `Result version ${result.version} already exists for workflow "${id}".`,
          { details: { workflowId: id, version: result.version } },
        );
      }
      if (result.version !== nextVersion) {
        throw createStoreError(
          'INVALID_ARGUMENT',
          `Expected result.version ${nextVersion} for workflow "${id}", got ${result.version}.`,
          { details: { workflowId: id, expectedVersion: nextVersion, version: result.version } },
        );
      }
      version = result.version;
    }

    const stored = {
      ...result,
      schemaVersion: STORE_SCHEMA_VERSION,
      workflowId: id,
      version,
      createdAt: new Date().toISOString(),
    };
    const json = serializeJson(stored, 'result');
    const filePath = path.join(dir, `result-${version}.json`);
    writeExclusiveFile(
      filePath,
      json,
      'IMMUTABLE_FILE_EXISTS',
      `Result version ${version} already exists for workflow "${id}".`,
    );
    return JSON.parse(json);
  }

  function readResult(id, version) {
    const dir = workflowDir(id);
    assertPositiveInteger(version, 'version');
    const fileName = `result-${version}.json`;
    return readJsonObjectOrNull(path.join(dir, fileName), 'CORRUPT_RESULT', fileName);
  }

  function readLatestResult(id) {
    const dir = workflowDir(id);
    const versions = listResultVersions(dir);
    if (versions.length === 0) {
      return null;
    }
    const latest = versions[versions.length - 1];
    const fileName = `result-${latest}.json`;
    return readJsonObjectOrNull(path.join(dir, fileName), 'CORRUPT_RESULT', fileName);
  }

  function listWorkflows() {
    let entries;
    try {
      entries = fs.readdirSync(workflowsRoot, { withFileTypes: true });
    } catch (cause) {
      if (cause?.code === 'ENOENT') {
        return [];
      }
      throw cause;
    }

    const workflows = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidWorkflowId(entry.name)) {
        continue;
      }
      const metaPath = path.join(workflowsRoot, entry.name, META_FILE);
      let meta;
      try {
        meta = readJsonObjectOrNull(metaPath, 'CORRUPT_METADATA', `${entry.name}/${META_FILE}`);
      } catch (error) {
        if (error?.code === 'CORRUPT_METADATA') {
          continue;
        }
        throw error;
      }
      if (
        meta === null ||
        typeof meta.createdAt !== 'string' ||
        Number.isNaN(Date.parse(meta.createdAt))
      ) {
        continue;
      }
      workflows.push({
        workflowId: entry.name,
        createdAt: meta.createdAt,
      });
    }

    workflows.sort((a, b) => {
      const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (Number.isFinite(timeDiff) && timeDiff !== 0) {
        return timeDiff;
      }
      if (b.workflowId > a.workflowId) {
        return 1;
      }
      if (b.workflowId < a.workflowId) {
        return -1;
      }
      return 0;
    });

    return workflows;
  }

  function appendControlRequest(id, request) {
    return appendAuxiliaryRecord(id, CONTROL_REQUESTS_FILE, CONTROL_REQUESTS_FILE, request);
  }

  function readControlRequests(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, CONTROL_REQUESTS_FILE),
      CONTROL_REQUESTS_FILE,
    );
    return { requests: records, tailCorrupt };
  }

  function appendControlReceipt(id, receipt) {
    return appendAuxiliaryRecord(id, CONTROL_RECEIPTS_FILE, CONTROL_RECEIPTS_FILE, receipt);
  }

  function readControlReceipts(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, CONTROL_RECEIPTS_FILE),
      CONTROL_RECEIPTS_FILE,
    );
    return { receipts: records, tailCorrupt };
  }

  function appendDeliveryReceipt(id, receipt) {
    return appendAuxiliaryRecord(id, DELIVERY_RECEIPTS_FILE, DELIVERY_RECEIPTS_FILE, receipt);
  }

  function readDeliveryReceipts(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, DELIVERY_RECEIPTS_FILE),
      DELIVERY_RECEIPTS_FILE,
    );
    return { receipts: records, tailCorrupt };
  }

  function readOwnership(id) {
    const dir = workflowDir(id);
    const record = readJsonObjectOrNull(
      path.join(dir, OWNER_FILE),
      'CORRUPT_OWNERSHIP',
      OWNER_FILE,
    );
    if (record === null) {
      return null;
    }
    if (
      typeof record.owner !== 'string' ||
      record.owner.length === 0 ||
      typeof record.generation !== 'string' ||
      record.generation.length === 0
    ) {
      throw createStoreError(
        'CORRUPT_OWNERSHIP',
        `${OWNER_FILE} for workflow "${id}" is missing valid owner/generation fields.`,
      );
    }
    const result = {
      owner: record.owner,
      generation: record.generation,
      acquiredAt: typeof record.acquiredAt === 'string' ? record.acquiredAt : '',
    };
    if (typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0) {
      result.pid = record.pid;
    }
    if (typeof record.terminal === 'string' && record.terminal.length > 0) {
      result.terminal = record.terminal;
    }
    return result;
  }

  function readOwnershipHolderOrNull(id) {
    try {
      return readOwnership(id);
    } catch {
      return null;
    }
  }

  function buildOwnershipRecord(input, generation) {
    const record = {
      owner: input.owner,
      generation,
      acquiredAt: new Date().toISOString(),
    };
    if (typeof input.pid === 'number' && Number.isInteger(input.pid) && input.pid > 0) {
      record.pid = input.pid;
    }
    if (typeof input.terminal === 'string' && input.terminal.length > 0) {
      record.terminal = input.terminal;
    }
    return record;
  }

  function acquireOwnership(id, input) {
    const dir = requireWorkflowDir(id);
    if (!isPlainObject(input) || typeof input.owner !== 'string' || input.owner.trim().length === 0) {
      throw createStoreError('INVALID_ARGUMENT', 'acquireOwnership requires a non-empty owner string.');
    }

    const generation = crypto.randomUUID();
    const record = buildOwnershipRecord(input, generation);
    const ownerPath = path.join(dir, OWNER_FILE);

    try {
      writeExclusiveFile(
        ownerPath,
        serializeJson(record, 'ownership'),
        'OWNERSHIP_HELD',
        `Ownership for workflow "${id}" is already held.`,
      );
    } catch (error) {
      if (error?.code === 'OWNERSHIP_HELD') {
        const holder = readOwnershipHolderOrNull(id);
        throw createStoreError(
          'OWNERSHIP_HELD',
          holder
            ? `Ownership for workflow "${id}" is already held by "${holder.owner}".`
            : `Ownership for workflow "${id}" is already held.`,
          {
            cause: error.cause,
            details: { workflowId: id, owner: holder?.owner ?? null },
          },
        );
      }
      throw error;
    }

    return { owner: input.owner, generation };
  }

  function withTakeoverLock(dir, id, fn, timeoutMs = 1000) {
    const lockPath = path.join(dir, OWNER_TAKEOVER_LOCK_FILE);
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let lockFd;
    while (true) {
      try {
        lockFd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
        fs.closeSync(lockFd);
        lockFd = undefined;
        break;
      } catch (error) {
        if (lockFd !== undefined) {
          try {
            fs.closeSync(lockFd);
          } catch {
            lockFd = undefined;
          }
        }
        if (error?.code !== 'EEXIST') {
          throw error;
        }
        let stale = false;
        let raw = '';
        try {
          raw = fs.readFileSync(lockPath, 'utf8');
        } catch (readErr) {
          if (readErr?.code === 'ENOENT') {
            continue;
          }
          stale = true;
        }
        if (!stale) {
          if (raw.trim().length === 0) {
            stale = true;
          } else {
            try {
              const parsed = JSON.parse(raw);
              if (!parsed || typeof parsed !== 'object' || typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid)) {
                stale = true;
              }
            } catch {
              stale = true;
            }
          }
        }
        if (stale) {
          const stalePath = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.renameSync(lockPath, stalePath);
            try {
              fs.unlinkSync(stalePath);
            } catch (unlinkErr) {
              if (unlinkErr?.code !== 'ENOENT') {
                throw unlinkErr;
              }
            }
          } catch (renameErr) {
            if (renameErr?.code !== 'ENOENT' && Date.now() >= deadline) {
              throw createStoreError(
                'OWNERSHIP_HELD',
                `Concurrent ownership takeover in progress for workflow "${id}".`,
                { details: { workflowId: id } },
              );
            }
          }
          continue;
        }
        if (Date.now() >= deadline) {
          throw createStoreError(
            'OWNERSHIP_HELD',
            `Concurrent ownership takeover in progress for workflow "${id}".`,
            { details: { workflowId: id } },
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }

    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          throw unlinkErr;
        }
      }
    }
  }

  function takeoverOwnership(id, input) {
    const dir = requireWorkflowDir(id);
    if (!isPlainObject(input) || typeof input.owner !== 'string' || input.owner.trim().length === 0) {
      throw createStoreError('INVALID_ARGUMENT', 'takeoverOwnership requires a non-empty owner string.');
    }
    return withTakeoverLock(dir, id, () => {
      const current = readOwnership(id);
      const expected = input.expectedGeneration;
      if (current === null) {
        if (expected !== null && expected !== undefined) {
          throw createStoreError(
            'OWNERSHIP_MISMATCH',
            `Ownership for workflow "${id}" is not held.`,
            { details: { workflowId: id } },
          );
        }
      } else if (expected === undefined || expected === null || current.generation !== expected) {
        throw createStoreError(
          'OWNERSHIP_HELD',
          `Ownership for workflow "${id}" is already held by "${current.owner}".`,
          { details: { workflowId: id, owner: current.owner } },
        );
      }
      const generation = crypto.randomUUID();
      const record = buildOwnershipRecord(input, generation);
      writeFileAtomic(path.join(dir, OWNER_FILE), serializeJson(record, 'ownership'));
      return { owner: input.owner, generation };
    });
  }

  function updateOwnershipTerminal(id, token, terminal) {
    const dir = workflowDir(id);
    if (!isPlainObject(token) || typeof token.generation !== 'string' || token.generation.length === 0) {
      throw createStoreError(
        'INVALID_ARGUMENT',
        'updateOwnershipTerminal requires a token object with a non-empty generation.',
      );
    }
    if (typeof terminal !== 'string' || terminal.trim().length === 0) {
      throw createStoreError(
        'INVALID_ARGUMENT',
        'updateOwnershipTerminal requires a non-empty terminal string.',
      );
    }
    return withTakeoverLock(dir, id, () => {
      const current = readOwnership(id);
      if (current === null) {
        throw createStoreError(
          'OWNERSHIP_NOT_HELD',
          `Workflow "${id}" has no active ownership record.`,
          { details: { workflowId: id } },
        );
      }
      if (current.generation !== token.generation) {
        throw createStoreError(
          'OWNERSHIP_MISMATCH',
          `Ownership generation mismatch for workflow "${id}".`,
          { details: { workflowId: id, owner: current.owner } },
        );
      }
      const updated = { ...current, terminal };
      writeFileAtomic(path.join(dir, OWNER_FILE), serializeJson(updated, 'ownership'));
      return updated;
    });
  }

  function releaseOwnership(id, token) {
    const dir = workflowDir(id);
    if (!isPlainObject(token) || typeof token.generation !== 'string' || token.generation.length === 0) {
      throw createStoreError(
        'INVALID_ARGUMENT',
        'releaseOwnership requires a token object with a non-empty generation.',
      );
    }

    const ownerPath = path.join(dir, OWNER_FILE);
    const current = readOwnership(id);
    if (current === null) {
      throw createStoreError(
        'OWNERSHIP_NOT_HELD',
        `Workflow "${id}" has no active ownership record to release.`,
        { details: { workflowId: id } },
      );
    }

    if (current.generation !== token.generation) {
      throw createStoreError(
        'OWNERSHIP_MISMATCH',
        `Ownership generation mismatch for workflow "${id}".`,
        { details: { workflowId: id, owner: current.owner } },
      );
    }

    try {
      fs.unlinkSync(ownerPath);
    } catch (cause) {
      if (cause?.code === 'ENOENT') {
        throw createStoreError(
          'OWNERSHIP_NOT_HELD',
          `Workflow "${id}" ownership record disappeared before release.`,
          { cause, details: { workflowId: id } },
        );
      }
      throw cause;
    }
    syncDirIfSupported(dir);

    return { released: true, owner: current.owner, generation: current.generation };
  }

  return {
    root: storeRoot,
    initWorkflow,
    readPlan,
    readSource,
    appendEvent,
    readEvents,
    quarantineEventsTail,
    writeSnapshot,
    readSnapshot,
    writeResult,
    readResult,
    readLatestResult,
    listWorkflows,
    appendControlRequest,
    readControlRequests,
    appendControlReceipt,
    readControlReceipts,
    appendDeliveryReceipt,
    readDeliveryReceipts,
    acquireOwnership,
    takeoverOwnership,
    updateOwnershipTerminal,
    releaseOwnership,
    readOwnership,
  };
}
