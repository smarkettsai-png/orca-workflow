import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStoreError } from './errors.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: DIR_MODE });
}

function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

export function syncDirIfSupported(dirPath) {
  if (process.platform === 'win32') {
    return;
  }
  let fd;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (error?.code !== 'EINVAL' && error?.code !== 'EBADF' && error?.code !== 'EPERM') {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export function serializeJson(value, label) {
  if (value === undefined) {
    throw createStoreError('INVALID_ARGUMENT', `${label} must not be undefined.`);
  }
  let json;
  try {
    json = JSON.stringify(value);
  } catch (cause) {
    throw createStoreError(
      'INVALID_ARGUMENT',
      `${label} must be JSON-serializable: ${cause.message}`,
      { cause },
    );
  }
  if (json === undefined) {
    throw createStoreError('INVALID_ARGUMENT', `${label} must be JSON-serializable.`);
  }
  return json;
}

function makeTempPath(filePath) {
  const dir = path.dirname(filePath);
  const tempName = `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  return path.join(dir, tempName);
}

function removeTempFileQuietly(tempPath) {
  try {
    fs.unlinkSync(tempPath);
  } catch {
    return;
  }
}

export function writeExclusiveFile(filePath, content, existsErrorCode, existsMessage) {
  const dir = path.dirname(filePath);
  const tempPath = makeTempPath(filePath);
  const buffer = Buffer.from(content, 'utf8');
  let fd;
  let tempCreated = false;

  try {
    fd = fs.openSync(tempPath, 'wx', FILE_MODE);
    tempCreated = true;
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    try {
      fs.linkSync(tempPath, filePath);
    } catch (cause) {
      if (cause?.code === 'EEXIST') {
        throw createStoreError(existsErrorCode, existsMessage, { cause });
      }
      throw cause;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    if (tempCreated) {
      removeTempFileQuietly(tempPath);
    }
  }

  syncDirIfSupported(dir);
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function renameSyncWithRetry(sourcePath, targetPath) {
  const maxAttempts = process.platform === 'win32' ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (error) {
      if (attempt >= maxAttempts || !RETRYABLE_RENAME_CODES.has(error?.code)) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5);
    }
  }
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tempPath = makeTempPath(filePath);
  const buffer = Buffer.from(content, 'utf8');
  let fd;
  let tempCreated = false;
  let renamed = false;

  try {
    fd = fs.openSync(tempPath, 'wx', FILE_MODE);
    tempCreated = true;
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    renameSyncWithRetry(tempPath, filePath);
    renamed = true;
    syncDirIfSupported(dir);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    if (tempCreated && !renamed) {
      removeTempFileQuietly(tempPath);
    }
  }
}

export function readJsonOrNull(filePath, corruptCode, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      return null;
    }
    throw cause;
  }

  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw createStoreError(corruptCode, `${label} is not valid JSON: ${cause.message}`, {
      cause,
    });
  }
}

export function readJsonObjectOrNull(filePath, corruptCode, label) {
  const parsed = readJsonOrNull(filePath, corruptCode, label);
  if (parsed === null) {
    return null;
  }
  if (!isPlainObject(parsed)) {
    throw createStoreError(corruptCode, `${label} must be a JSON object.`);
  }
  return parsed;
}

export function readJsonlObjects(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      return { records: [], tailCorrupt: false };
    }
    throw cause;
  }

  if (raw.length === 0) {
    return { records: [], tailCorrupt: false };
  }

  const endsWithNewline = raw.endsWith('\n');
  const rawLines = raw.split('\n');
  if (endsWithNewline) {
    rawLines.pop();
  }

  const records = [];
  let tailCorrupt = false;
  const lastIndex = rawLines.length - 1;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].endsWith('\r') ? rawLines[i].slice(0, -1) : rawLines[i];
    const isLast = i === lastIndex;

    if (isLast && !endsWithNewline) {
      tailCorrupt = true;
      break;
    }

    if (line.length === 0) {
      if (isLast) {
        tailCorrupt = true;
        break;
      }
      throw createStoreError(
        'CORRUPT_JOURNAL',
        `${label} contains an empty line at line ${i + 1}.`,
        { details: { line: i + 1 } },
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      if (isLast) {
        tailCorrupt = true;
        break;
      }
      throw createStoreError(
        'CORRUPT_JOURNAL',
        `${label} contains invalid JSON at line ${i + 1}: ${cause.message}`,
        { cause, details: { line: i + 1 } },
      );
    }

    if (!isPlainObject(parsed)) {
      if (isLast) {
        tailCorrupt = true;
        break;
      }
      throw createStoreError(
        'CORRUPT_JOURNAL',
        `${label} line ${i + 1} must be a JSON object.`,
        { details: { line: i + 1 } },
      );
    }

    records.push(parsed);
  }

  return { records, tailCorrupt };
}

export function appendJsonlLine(filePath, jsonLine) {
  const buffer = Buffer.from(`${jsonLine}\n`, 'utf8');
  let created = false;
  let fd;
  try {
    fd = fs.openSync(filePath, 'ax', FILE_MODE);
    created = true;
  } catch (cause) {
    if (cause?.code !== 'EEXIST') {
      throw cause;
    }
    fd = fs.openSync(filePath, 'a', FILE_MODE);
  }
  try {
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (created) {
    syncDirIfSupported(path.dirname(filePath));
  }
}
