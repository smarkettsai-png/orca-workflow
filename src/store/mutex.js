import crypto from 'node:crypto';
import fs from 'node:fs';

const sleep = new Int32Array(new SharedArrayBuffer(4));
const MAX_RECOVERY_DEPTH = 4;

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function readMutex(file) {
  try {
    if (fs.lstatSync(file).isFile()) {
      return fs.readFileSync(file, 'utf8');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
  return null;
}

function removeMatching(file, expected) {
  if (readMutex(file) !== expected) {
    return false;
  }
  fs.unlinkSync(file);
  return true;
}

function deadOwner(raw) {
  let owner;
  try {
    owner = JSON.parse(raw);
  } catch {
    return false;
  }
  return Number.isInteger(owner?.pid) && owner.pid > 0 && !isPidAlive(owner.pid);
}

function linkMutex(source, file) {
  try {
    fs.linkSync(source, file);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error;
    }
    return false;
  }
}

function tryClaim(source, raw, file, depth = 0) {
  if (linkMutex(source, file)) {
    return true;
  }
  const prior = readMutex(file);
  if (depth >= MAX_RECOVERY_DEPTH || !deadOwner(prior)) {
    return false;
  }
  const hash = crypto.createHash('sha256').update(prior).digest('hex').slice(0, 16);
  const guard = `${file}.recover-${hash}`;
  if (!tryClaim(source, raw, guard, depth + 1)) {
    return false;
  }
  try {
    return readMutex(guard) === raw && removeMatching(file, prior) && linkMutex(source, file);
  } finally {
    removeMatching(guard, raw);
  }
}

export function withFileMutex(file, timeoutMs, fn, onTimeout) {
  const token = crypto.randomUUID();
  const raw = JSON.stringify({ pid: process.pid, token, time: new Date().toISOString() });
  const source = `${file}.tmp-${token}`;
  const deadline = performance.now() + timeoutMs;
  const held = [];
  const stillHeld = () => held.every((target) => readMutex(target) === raw);

  function claim(target) {
    while (!tryClaim(source, raw, target)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return false;
      }
      Atomics.wait(sleep, 0, 0, Math.min(10, remaining));
    }
    held.push(target);
    return true;
  }

  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const fd = fs.openSync(source, O_WRONLY | O_CREAT | O_EXCL, 0o600);
  try {
    try {
      fs.writeFileSync(fd, raw);
    } finally {
      fs.closeSync(fd);
    }
    return claim(file) && stillHeld() ? fn(claim, stillHeld) : onTimeout();
  } finally {
    let cleanupError;
    for (const target of held.reverse()) {
      try {
        removeMatching(target, raw);
      } catch (error) {
        cleanupError ??= error;
      }
    }
    fs.unlinkSync(source);
    if (cleanupError) {
      throw cleanupError;
    }
  }
}
