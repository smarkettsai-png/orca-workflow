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
import { assertWorkflowId, isValidWorkflowId } from './workflow-id.js';

export const STORE_SCHEMA_VERSION = 1;

const WORKFLOWS_DIR = 'workflows';
const META_FILE = 'meta.json';
const PLAN_FILE = 'plan.json';
const SOURCE_FILE = 'source.json';
const EVENTS_FILE = 'events.jsonl';
const SNAPSHOT_FILE = 'snapshot.json';
const OWNER_FILE = 'owner.json';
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

/**
 * Create a workflow state store rooted at `root` (defaults to `resolveHome()`).
 * The coordinator is expected to be the single writer per workflow; ownership
 * is serialized via exclusive `owner.json` creation with no automatic timeout takeover.
 *
 * @param {string} [root]
 */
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

  /**
   * Initialize a workflow directory and write its immutable plan, source, and metadata once.
   * Refuses if any of `plan.json`, `source.json`, or `meta.json` already exist.
   *
   * @param {string} id
   * @param {{ plan: unknown, source: unknown }} input
   * @returns {{ workflowId: string, createdAt: string }}
   */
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

  /**
   * Read the immutable plan for a workflow, or `null` if missing.
   *
   * @param {string} id
   * @returns {Record<string, unknown> | null}
   */
  function readPlan(id) {
    const dir = workflowDir(id);
    return readJsonObjectOrNull(path.join(dir, PLAN_FILE), 'CORRUPT_PLAN', 'plan.json');
  }

  /**
   * Read the immutable source record for a workflow, or `null` if missing.
   *
   * @param {string} id
   * @returns {unknown}
   */
  function readSource(id) {
    const dir = workflowDir(id);
    return readJsonOrNull(path.join(dir, SOURCE_FILE), 'CORRUPT_SOURCE', 'source.json');
  }

  /**
   * Append a single event JSON line to `events.jsonl` and fsync before returning the stored event.
   *
   * @param {string} id
   * @param {{ type: string, payload?: unknown, stepId?: string, attempt?: number, runId?: string, taskId?: string, dispatchId?: string, agent?: string, messageId?: string, requestId?: string }} event
   * @returns {Record<string, unknown>}
   */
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

  /**
   * Read all valid events from `events.jsonl`.
   * Reports a truncated or invalid trailing line via `tailCorrupt: true` without throwing.
   * Throws `CORRUPT_JOURNAL` if an earlier line is invalid.
   *
   * @param {string} id
   * @returns {{ events: Record<string, unknown>[], tailCorrupt: boolean }}
   */
  function readEvents(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(path.join(dir, EVENTS_FILE), EVENTS_FILE);
    return { events: records, tailCorrupt };
  }

  /**
   * Atomically write `snapshot.json` via temp file in the same directory + rename.
   * Includes `lastSeq` (derived from `events.jsonl` when omitted).
   *
   * @param {string} id
   * @param {Record<string, unknown>} snapshot
   * @returns {Record<string, unknown>}
   */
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

  /**
   * Read `snapshot.json` for a workflow, or `null` if no snapshot exists.
   *
   * @param {string} id
   * @returns {Record<string, unknown> | null}
   */
  function readSnapshot(id) {
    const dir = workflowDir(id);
    return readJsonObjectOrNull(path.join(dir, SNAPSHOT_FILE), 'CORRUPT_SNAPSHOT', SNAPSHOT_FILE);
  }

  /**
   * Write an immutable versioned result file `result-<version>.json` (`version` 1, 2, 3, ...).
   *
   * @param {string} id
   * @param {Record<string, unknown>} result
   * @returns {Record<string, unknown>}
   */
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

  /**
   * Read a specific immutable result version, or `null` if it does not exist.
   *
   * @param {string} id
   * @param {number} version
   * @returns {Record<string, unknown> | null}
   */
  function readResult(id, version) {
    const dir = workflowDir(id);
    assertPositiveInteger(version, 'version');
    const fileName = `result-${version}.json`;
    return readJsonObjectOrNull(path.join(dir, fileName), 'CORRUPT_RESULT', fileName);
  }

  /**
   * Read the highest-versioned immutable result for a workflow, or `null` if none exist.
   *
   * @param {string} id
   * @returns {Record<string, unknown> | null}
   */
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

  /**
   * List initialized workflows newest first.
   *
   * @returns {{ workflowId: string, createdAt: string }[]}
   */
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
      const meta = readJsonObjectOrNull(metaPath, 'CORRUPT_METADATA', `${entry.name}/${META_FILE}`);
      if (meta === null) {
        continue;
      }
      if (typeof meta.createdAt !== 'string') {
        throw createStoreError(
          'CORRUPT_METADATA',
          `${entry.name}/${META_FILE} is missing a string createdAt field.`,
        );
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

  /**
   * Append a control request record to `control-requests.jsonl` and fsync.
   *
   * @param {string} id
   * @param {Record<string, unknown>} request
   * @returns {Record<string, unknown>}
   */
  function appendControlRequest(id, request) {
    return appendAuxiliaryRecord(id, CONTROL_REQUESTS_FILE, CONTROL_REQUESTS_FILE, request);
  }

  /**
   * Read control requests with the same JSON-lines tail-corruption rules as `readEvents`.
   *
   * @param {string} id
   * @returns {{ requests: Record<string, unknown>[], tailCorrupt: boolean }}
   */
  function readControlRequests(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, CONTROL_REQUESTS_FILE),
      CONTROL_REQUESTS_FILE,
    );
    return { requests: records, tailCorrupt };
  }

  /**
   * Append a control receipt record to `control-receipts.jsonl` and fsync.
   *
   * @param {string} id
   * @param {Record<string, unknown>} receipt
   * @returns {Record<string, unknown>}
   */
  function appendControlReceipt(id, receipt) {
    return appendAuxiliaryRecord(id, CONTROL_RECEIPTS_FILE, CONTROL_RECEIPTS_FILE, receipt);
  }

  /**
   * Read control receipts with the same JSON-lines tail-corruption rules as `readEvents`.
   *
   * @param {string} id
   * @returns {{ receipts: Record<string, unknown>[], tailCorrupt: boolean }}
   */
  function readControlReceipts(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, CONTROL_RECEIPTS_FILE),
      CONTROL_RECEIPTS_FILE,
    );
    return { receipts: records, tailCorrupt };
  }

  /**
   * Append a delivery receipt record to `delivery-receipts.jsonl` and fsync.
   *
   * @param {string} id
   * @param {Record<string, unknown>} receipt
   * @returns {Record<string, unknown>}
   */
  function appendDeliveryReceipt(id, receipt) {
    return appendAuxiliaryRecord(id, DELIVERY_RECEIPTS_FILE, DELIVERY_RECEIPTS_FILE, receipt);
  }

  /**
   * Read delivery receipts with the same JSON-lines tail-corruption rules as `readEvents`.
   *
   * @param {string} id
   * @returns {{ receipts: Record<string, unknown>[], tailCorrupt: boolean }}
   */
  function readDeliveryReceipts(id) {
    const dir = workflowDir(id);
    const { records, tailCorrupt } = readJsonlObjects(
      path.join(dir, DELIVERY_RECEIPTS_FILE),
      DELIVERY_RECEIPTS_FILE,
    );
    return { receipts: records, tailCorrupt };
  }

  /**
   * Read the current ownership record for a workflow, or `null` if unowned.
   *
   * @param {string} id
   * @returns {{ owner: string, generation: string, acquiredAt: string } | null}
   */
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
    return {
      owner: record.owner,
      generation: record.generation,
      acquiredAt: typeof record.acquiredAt === 'string' ? record.acquiredAt : '',
    };
  }

  /**
   * Exclusively acquire coordinator ownership for a workflow using `wx` file creation.
   * Never steals ownership automatically and never expires based on timeouts.
   *
   * @param {string} id
   * @param {{ owner: string }} input
   * @returns {{ owner: string, generation: string }}
   */
  function acquireOwnership(id, input) {
    const dir = requireWorkflowDir(id);
    if (!isPlainObject(input) || typeof input.owner !== 'string' || input.owner.trim().length === 0) {
      throw createStoreError('INVALID_ARGUMENT', 'acquireOwnership requires a non-empty owner string.');
    }

    const generation = crypto.randomUUID();
    const record = {
      owner: input.owner,
      generation,
      acquiredAt: new Date().toISOString(),
    };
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
        let holder = null;
        try {
          holder = readOwnership(id);
        } catch {
          // Preserve OWNERSHIP_HELD even if the existing record cannot be parsed.
        }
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

  /**
   * Release coordinator ownership only when `token.generation` matches the stored record.
   *
   * @param {string} id
   * @param {{ owner?: string, generation: string }} token
   * @returns {{ released: true, owner: string, generation: string }}
   */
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
    initWorkflow,
    readPlan,
    readSource,
    appendEvent,
    readEvents,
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
    releaseOwnership,
    readOwnership,
  };
}
