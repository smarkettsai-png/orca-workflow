import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  absolutePathsOverlap,
  resolveCanonicalWorkspaceRoot,
  resolveCanonicalWritePath,
} from '../plan/paths.js';
import { resolveHome } from '../state/home.js';
import { createStoreError } from './errors.js';
import { ensureDir, readJsonObjectOrNull, writeFileAtomic } from './files.js';
import { withFileMutex } from './mutex.js';

export { isPidAlive } from './mutex.js';

const LOCKS_DIR = 'write-locks';
const MUTEX_FILE = 'mutex.lock';
const MUTEX_TIMEOUT_MS = 5000;

export function normalizeWorkspaceKey(workspaceRoot, platform = process.platform) {
  const resolved = path.resolve(workspaceRoot);
  const sep = platform === 'win32' ? '\\' : '/';
  let clean = resolved.replace(/[\\/]+/g, sep);
  while (clean.length > 1 && clean.endsWith(sep)) {
    if (platform === 'win32' && /^[A-Za-z]:\\$/.test(clean)) {
      break;
    }
    clean = clean.slice(0, -1);
  }
  return platform === 'win32' ? clean.toLowerCase() : clean;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function validId(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function resolveScope(workspaceRoot, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    return null;
  }
  const root = resolveCanonicalWorkspaceRoot(workspaceRoot);
  if (!root.ok) {
    return null;
  }
  const { realWorkspaceRoot } = root;
  const names = new Set();
  const targets = new Set();
  for (const raw of paths) {
    const target = resolveCanonicalWritePath(workspaceRoot, raw, { realWorkspaceRoot });
    if (!target.ok) {
      return null;
    }
    names.add(raw.split(/[\\/]/).includes('..') ? raw : target.normalized);
    targets.add(target.resolvedPath);
  }
  return { realWorkspaceRoot, paths: [...names].sort(), absolutePaths: [...targets].sort() };
}

function holderName({ workflowId, stepId, normalizedWorkspace }, legacy) {
  const id = `${workflowId}\0${stepId}`;
  return `${sha256(legacy ? id : `${normalizedWorkspace}\0${id}`)}.json`;
}

function scopeKey({ realWorkspaceRoot, paths, absolutePaths }) {
  return sha256(JSON.stringify([realWorkspaceRoot, paths, absolutePaths]));
}

function corrupt(name) {
  throw createStoreError('CORRUPT_LOCK', `Unsafe write lock record "${name}".`);
}

function validSnapshot(data) {
  return validId(data.realWorkspaceRoot) && path.isAbsolute(data.realWorkspaceRoot) &&
    Array.isArray(data.absolutePaths) && data.absolutePaths.length > 0 &&
    data.absolutePaths.every((target) => validId(target) && path.isAbsolute(target)) &&
    data.key === scopeKey(data);
}

function readLock(dir, entry, platform, legacy) {
  const filePath = path.join(dir, entry.name);
  if (!entry.isFile()) {
    corrupt(filePath);
  }
  const data = readJsonObjectOrNull(filePath, 'CORRUPT_LOCK', entry.name);
  if (!validId(data?.workflowId) || !validId(data.stepId) || !validId(data.workspaceRoot) ||
      !path.isAbsolute(data.workspaceRoot) || !validId(data.normalizedWorkspace) ||
      entry.name !== holderName(data, legacy)) {
    corrupt(filePath);
  }
  if (legacy) {
    if (path.basename(dir) !== sha256(data.normalizedWorkspace) ||
        !['win32', 'linux'].some((p) => normalizeWorkspaceKey(data.workspaceRoot, p) === data.normalizedWorkspace)) {
      corrupt(filePath);
    }
  } else if (normalizeWorkspaceKey(data.workspaceRoot, platform) !== data.normalizedWorkspace) {
    corrupt(filePath);
  }
  const hasSnapshot = !legacy || 'absolutePaths' in data || 'realWorkspaceRoot' in data;
  if (hasSnapshot && !validSnapshot(data)) {
    corrupt(filePath);
  }
  const scope = resolveScope(data.workspaceRoot, data.paths);
  if (!scope) {
    corrupt(filePath);
  }
  const targets = new Set([...scope.absolutePaths, ...(data.absolutePaths ?? [])]);
  return { filePath, data, targets, realWorkspaceRoot: data.realWorkspaceRoot ?? scope.realWorkspaceRoot };
}

function sameWorkspace(lock, workspaceRoot, realWorkspaceRoot, platform) {
  return lock.data.normalizedWorkspace === normalizeWorkspaceKey(workspaceRoot, platform) ||
    normalizeWorkspaceKey(lock.realWorkspaceRoot, platform) === normalizeWorkspaceKey(realWorkspaceRoot, platform);
}

function busy() {
  return { ok: false, busy: true, holder: null };
}

export function createWriteLockManager(root, options = {}) {
  const storeRoot = root === undefined ? resolveHome() : path.resolve(root);
  const locksRoot = path.join(storeRoot, LOCKS_DIR);
  const mutexTimeoutMs = Number.isFinite(options?.mutexTimeoutMs) && options.mutexTimeoutMs >= 0
    ? options.mutexTimeoutMs
    : MUTEX_TIMEOUT_MS;

  function readLocks(platform, claim) {
    const entries = fs.readdirSync(locksRoot, { withFileTypes: true });
    const locks = [];
    for (const entry of entries) {
      const legacy = /^[a-f0-9]{64}$/.test(entry.name);
      if (!legacy && !['v2-win32', 'v2-linux'].includes(entry.name)) {
        corrupt(entry.name);
      }
      if (!entry.isDirectory()) {
        corrupt(entry.name);
      }
      const dir = path.join(locksRoot, entry.name);
      const ownerPlatform = entry.name.slice(3);
      if (!legacy && platform && platform !== ownerPlatform) {
        continue;
      }
      if (legacy && claim && !claim(path.join(dir, MUTEX_FILE))) {
        return null;
      }
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.name.toLowerCase().endsWith('.json')) {
          locks.push(readLock(dir, item, ownerPlatform, legacy));
        }
      }
    }
    return locks;
  }

  function withLocks(platform, onBusy, fn) {
    const group = platform === 'win32' ? 'win32' : 'linux';
    const dir = path.join(locksRoot, `v2-${group}`);
    ensureDir(locksRoot);
    if (!fs.lstatSync(locksRoot).isDirectory()) {
      return onBusy();
    }
    ensureDir(dir);
    if (!fs.lstatSync(dir).isDirectory()) {
      return onBusy();
    }
    return withFileMutex(path.join(dir, MUTEX_FILE), mutexTimeoutMs, (claim, stillHeld) => {
      let locks;
      try {
        locks = readLocks(group, claim);
      } catch {
        return onBusy();
      }
      return locks && stillHeld() ? fn(locks, dir) : onBusy();
    }, onBusy);
  }

  function acquire({
    workflowId,
    stepId,
    attempt = 0,
    dispatchId = null,
    workspaceRoot,
    paths,
    platform = process.platform,
    owner = null,
  }) {
    return withLocks(platform, busy, (locks, dir) => {
      const scope = resolveScope(workspaceRoot, paths);
      if (!scope || !validId(workflowId) || !validId(stepId)) {
        return busy();
      }
      const compare = { caseInsensitive: platform === 'win32' };
      let ownLock;
      for (const lock of locks) {
        const { data, targets } = lock;
        if (data.workflowId === workflowId && data.stepId === stepId &&
            sameWorkspace(lock, workspaceRoot, scope.realWorkspaceRoot, platform)) {
          ownLock = lock;
          continue;
        }
        for (const target of targets) {
          if (scope.absolutePaths.some((p) => absolutePathsOverlap(p, target, compare))) {
            return {
              ok: false,
              holder: {
                key: data.key,
                workflowId: data.workflowId,
                stepId: data.stepId,
                attempt: data.attempt ?? 0,
                dispatchId: data.dispatchId ?? null,
                owner: data.owner ?? null,
                paths: data.paths,
              },
            };
          }
        }
      }

      const record = {
        key: scopeKey(scope),
        workflowId,
        stepId,
        attempt,
        dispatchId,
        workspaceRoot: ownLock?.data.workspaceRoot ?? path.resolve(workspaceRoot),
        normalizedWorkspace: ownLock?.data.normalizedWorkspace ?? normalizeWorkspaceKey(workspaceRoot, platform),
        ...scope,
        owner,
        acquiredAt: new Date().toISOString(),
      };
      const lockFile = ownLock?.filePath ?? path.join(dir, holderName(record, false));
      writeFileAtomic(lockFile, JSON.stringify(record));
      return { ok: true, key: record.key, lockFile };
    });
  }

  function matchesHolderIdentity(data, input, { matchAttempt = true, matchDispatch = true } = {}) {
    if (input.owner !== undefined && (data.owner ?? null) !== input.owner) {
      return false;
    }
    if (input.key !== undefined && data.key !== input.key) {
      return false;
    }
    const expectedAttempt = input.expectedAttempt !== undefined
      ? input.expectedAttempt
      : (matchAttempt ? input.attempt : undefined);
    if (expectedAttempt !== undefined && (data.attempt ?? 0) !== expectedAttempt) {
      return false;
    }
    const expectedDispatchId = input.expectedDispatchId !== undefined
      ? input.expectedDispatchId
      : (matchDispatch ? input.dispatchId : undefined);
    if (expectedDispatchId !== undefined && (data.dispatchId ?? null) !== expectedDispatchId) {
      return false;
    }
    return true;
  }

  function modifyHolder(input, field, fn, matchOptions) {
    const { workflowId, stepId, workspaceRoot, platform = process.platform } = input;
    return withLocks(platform, () => ({ [field]: false, busy: true }), (locks) => {
      const root = resolveCanonicalWorkspaceRoot(workspaceRoot);
      const lock = root.ok && locks.find((entry) => entry.data.workflowId === workflowId &&
        entry.data.stepId === stepId && sameWorkspace(entry, workspaceRoot, root.realWorkspaceRoot, platform));
      if (!lock) {
        return { [field]: false };
      }
      if (!matchesHolderIdentity(lock.data, input, matchOptions)) {
        return { [field]: false, mismatch: true };
      }
      fn(lock);
      return { [field]: true };
    });
  }

  function updateDispatch(input) {
    return modifyHolder(input, 'updated', ({ filePath, data }) => {
      writeFileAtomic(filePath, JSON.stringify({
        ...data,
        dispatchId: input.dispatchId,
        ...(Number.isSafeInteger(input.attempt) ? { attempt: input.attempt } : {}),
      }));
    }, { matchAttempt: false, matchDispatch: false });
  }

  function transferOwner(input) {
    if (!validId(input?.nextOwner)) {
      return { transferred: false };
    }
    return modifyHolder(input, 'transferred', ({ filePath, data }) => {
      writeFileAtomic(filePath, JSON.stringify({
        ...data,
        owner: input.nextOwner,
      }));
    });
  }

  function release(input) {
    return modifyHolder(input, 'released', ({ filePath }) => fs.unlinkSync(filePath));
  }

  function listAll() {
    if (!fs.existsSync(locksRoot)) return [];
    return readLocks().map((entry) => entry.data);
  }

  function list({ workspaceRoot, platform = process.platform }) {
    if (!fs.existsSync(locksRoot)) return [];
    const root = resolveCanonicalWorkspaceRoot(workspaceRoot);
    if (!root.ok) corrupt(workspaceRoot);
    return readLocks(platform === 'win32' ? 'win32' : 'linux')
      .filter((lock) => sameWorkspace(lock, workspaceRoot, root.realWorkspaceRoot, platform))
      .map((entry) => entry.data);
  }

  return { acquire, updateDispatch, transferOwner, release, list, listAll };
}
