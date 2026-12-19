import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelativePosix, pathsOverlap } from '../plan/paths.js';
import { resolveHome } from '../state/home.js';
import { ensureDir, readJsonObjectOrNull, writeFileAtomic } from './files.js';

const LOCKS_DIR = 'write-locks';
const MUTEX_FILE = 'mutex.lock';
const MUTEX_RETRY_MS = 10;
const MUTEX_TIMEOUT_MS = 5000;

export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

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

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

function unlinkIgnoreNotFound(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
}

function isLockContentStale(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return true;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.pid !== 'number') {
    return true;
  }
  return !isPidAlive(parsed.pid);
}

function tryBreakStaleMutex(mutexPath) {
  let raw;
  try {
    raw = fs.readFileSync(mutexPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (!isLockContentStale(raw)) {
    return;
  }
  const stalePath = `${mutexPath}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(mutexPath, stalePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return;
    }
    return;
  }
  let renamedRaw = '';
  try {
    renamedRaw = fs.readFileSync(stalePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return;
    }
    unlinkIgnoreNotFound(stalePath);
    return;
  }
  if (isLockContentStale(renamedRaw)) {
    unlinkIgnoreNotFound(stalePath);
    return;
  }
  try {
    fs.linkSync(stalePath, mutexPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      unlinkIgnoreNotFound(stalePath);
      throw error;
    }
  }
  unlinkIgnoreNotFound(stalePath);
}

function withDirMutex(dirPath, fn, onTimeout, timeoutMs = MUTEX_TIMEOUT_MS) {
  ensureDir(dirPath);
  const mutexPath = path.join(dirPath, MUTEX_FILE);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let fd;

  while (true) {
    try {
      fd = fs.openSync(mutexPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
      fs.closeSync(fd);
      fd = undefined;
      break;
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          fd = undefined;
        }
        fd = undefined;
      }
      if (error?.code !== 'EEXIST') {
        throw error;
      }
      tryBreakStaleMutex(mutexPath);
      if (Date.now() >= deadline) {
        return onTimeout();
      }
      sleepSync(MUTEX_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    unlinkIgnoreNotFound(mutexPath);
  }
}

function normalizePathList(paths) {
  const seen = new Set();
  const list = [];
  for (const raw of paths ?? []) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      continue;
    }
    const normalized = normalizeRelativePosix(raw);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      list.push(normalized);
    }
  }
  list.sort();
  return list;
}

function readLocksInDir(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const locks = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    const filePath = path.join(dirPath, entry.name);
    let data;
    try {
      data = readJsonObjectOrNull(filePath, 'CORRUPT_LOCK', entry.name);
    } catch {
      continue;
    }
    if (data && typeof data.workflowId === 'string' && typeof data.stepId === 'string') {
      locks.push({ filePath, data });
    }
  }
  return locks;
}

export function createWriteLockManager(root, options = {}) {
  const storeRoot = root === undefined ? resolveHome() : path.resolve(root);
  const locksRoot = path.join(storeRoot, LOCKS_DIR);
  const mutexTimeoutMs =
    typeof options?.mutexTimeoutMs === 'number' && options.mutexTimeoutMs >= 0
      ? options.mutexTimeoutMs
      : MUTEX_TIMEOUT_MS;

  function workspaceLockDir(workspaceRoot, platform = process.platform) {
    const wsKey = normalizeWorkspaceKey(workspaceRoot, platform);
    return {
      wsKey,
      dirPath: path.join(locksRoot, sha256(wsKey)),
    };
  }

  function holderFilePath(dirPath, workflowId, stepId) {
    return path.join(dirPath, `${sha256(`${workflowId}\0${stepId}`)}.json`);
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
    const { wsKey, dirPath } = workspaceLockDir(workspaceRoot, platform);
    const caseInsensitive = platform === 'win32';
    const normalizedPaths = normalizePathList(paths);
    const lockKey = sha256(`${wsKey}\n${normalizedPaths.join('\n')}`);
    const lockFile = holderFilePath(dirPath, workflowId, stepId);

    return withDirMutex(
      dirPath,
      () => {
        const existing = readLocksInDir(dirPath);
        for (const { data } of existing) {
          if (data.workflowId === workflowId && data.stepId === stepId) {
            continue;
          }
          const otherPaths = Array.isArray(data.paths) ? data.paths : [];
          for (const pathA of normalizedPaths) {
            for (const pathB of otherPaths) {
              if (pathsOverlap(pathA, pathB, caseInsensitive)) {
                return {
                  ok: false,
                  holder: {
                    workflowId: data.workflowId,
                    stepId: data.stepId,
                    attempt: data.attempt ?? 0,
                    dispatchId: data.dispatchId ?? null,
                    paths: [...otherPaths],
                  },
                };
              }
            }
          }
        }

        const record = {
          key: lockKey,
          workflowId,
          stepId,
          attempt,
          dispatchId,
          workspaceRoot: path.resolve(workspaceRoot),
          normalizedWorkspace: wsKey,
          paths: normalizedPaths,
          owner,
          acquiredAt: new Date().toISOString(),
        };
        writeFileAtomic(lockFile, JSON.stringify(record));
        return { ok: true, key: lockKey, lockFile };
      },
      () => ({ ok: false, busy: true, holder: null }),
      mutexTimeoutMs,
    );
  }

  function updateDispatch({ workflowId, stepId, workspaceRoot, dispatchId, platform = process.platform }) {
    const { dirPath } = workspaceLockDir(workspaceRoot, platform);
    if (!fs.existsSync(dirPath)) {
      return { updated: false };
    }
    const lockFile = holderFilePath(dirPath, workflowId, stepId);
    return withDirMutex(
      dirPath,
      () => {
        const current = readJsonObjectOrNull(lockFile, 'CORRUPT_LOCK', path.basename(lockFile));
        if (!current) {
          return { updated: false };
        }
        current.dispatchId = dispatchId;
        writeFileAtomic(lockFile, JSON.stringify(current));
        return { updated: true };
      },
      () => ({ updated: false, busy: true }),
      mutexTimeoutMs,
    );
  }

  function release({ workflowId, stepId, workspaceRoot, platform = process.platform }) {
    const { dirPath } = workspaceLockDir(workspaceRoot, platform);
    if (!fs.existsSync(dirPath)) {
      return { released: false };
    }
    const lockFile = holderFilePath(dirPath, workflowId, stepId);
    return withDirMutex(
      dirPath,
      () => {
        try {
          fs.unlinkSync(lockFile);
          return { released: true };
        } catch (error) {
          if (error?.code === 'ENOENT') {
            return { released: false };
          }
          throw error;
        }
      },
      () => ({ released: false, busy: true }),
      mutexTimeoutMs,
    );
  }

  function list({ workspaceRoot, platform = process.platform }) {
    const { dirPath } = workspaceLockDir(workspaceRoot, platform);
    return readLocksInDir(dirPath).map((entry) => entry.data);
  }

  function listAll() {
    let entries;
    try {
      entries = fs.readdirSync(locksRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const all = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      for (const lock of readLocksInDir(path.join(locksRoot, entry.name))) {
        all.push(lock.data);
      }
    }
    return all;
  }

  return {
    acquire,
    updateDispatch,
    release,
    list,
    listAll,
  };
}
