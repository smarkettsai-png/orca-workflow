import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStoreError } from './errors.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Check whether a value is a non-null, non-array object.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Create a directory recursively with user-only permissions on POSIX.
 *
 * @param {string} dirPath
 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: DIR_MODE });
}

/**
 * Write the entire UTF-8 buffer to an open file descriptor.
 *
 * @param {number} fd
 * @param {Buffer} buffer
 */
function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/**
 * Best-effort directory fsync on non-Windows platforms for rename/create durability.
 *
 * @param {string} dirPath
 */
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

/**
 * Serialize a value to JSON or throw `INVALID_ARGUMENT` if not JSON-serializable.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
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

/**
 * Create a new file exclusively (`wx`), write content, and fsync before returning.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {string} existsErrorCode
 * @param {string} existsMessage
 */
export function writeExclusiveFile(filePath, content, existsErrorCode, existsMessage) {
  const buffer = Buffer.from(content, 'utf8');
  let fd;
  try {
    fd = fs.openSync(filePath, 'wx', FILE_MODE);
  } catch (cause) {
    if (cause?.code === 'EEXIST') {
      throw createStoreError(existsErrorCode, existsMessage, { cause });
    }
    throw cause;
  }
  try {
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirIfSupported(path.dirname(filePath));
}

/**
 * Atomically replace `filePath` via a temporary file in the same directory and rename.
 *
 * @param {string} filePath
 * @param {string} content
 */
export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tempName = `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tempPath = path.join(dir, tempName);
  const buffer = Buffer.from(content, 'utf8');
  let fd;
  let renamed = false;

  try {
    fd = fs.openSync(tempPath, 'wx', FILE_MODE);
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tempPath, filePath);
    renamed = true;
    syncDirIfSupported(dir);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup of temp file on failure.
      }
    }
  }
}

/**
 * Read a JSON file and return its parsed value, or `null` if it does not exist.
 *
 * @param {string} filePath
 * @param {string} corruptCode
 * @param {string} label
 * @returns {unknown}
 */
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

/**
 * Read a JSON file and ensure it parses to a plain object, or return `null` if missing.
 *
 * @param {string} filePath
 * @param {string} corruptCode
 * @param {string} label
 * @returns {Record<string, unknown> | null}
 */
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

/**
 * Read an append-only JSON Lines file of JSON objects.
 * A truncated or invalid LAST line sets `tailCorrupt: true` without throwing.
 * Any blank, truncated, invalid, or non-object earlier line throws `CORRUPT_JOURNAL`.
 *
 * @param {string} filePath
 * @param {string} label
 * @returns {{ records: Record<string, unknown>[], tailCorrupt: boolean }}
 */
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

/**
 * Append a single JSON line terminated by LF and fsync before returning.
 *
 * @param {string} filePath
 * @param {string} jsonLine
 */
export function appendJsonlLine(filePath, jsonLine) {
  const buffer = Buffer.from(`${jsonLine}\n`, 'utf8');
  const fd = fs.openSync(filePath, 'a', FILE_MODE);
  try {
    writeAllSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
