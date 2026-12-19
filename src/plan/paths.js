import fs from 'node:fs';
import path from 'node:path';

const GLOB_PATTERN = /[*?[\]]/;
const UNC_PATTERN = /^[\\/]{2}/;
const DRIVE_PATTERN = /^[A-Za-z]:/;
const MAX_SYMLINK_DEPTH = 40;

function normalizeSeparators(value, sep) {
  if (sep === '\\') {
    const isUnc = value.startsWith('\\\\') || value.startsWith('//');
    const collapsed = value.replace(/[\\/]+/g, '\\');
    return isUnc ? `\\${collapsed}` : collapsed;
  }
  return value.replace(/\/+/g, '/');
}

function stripTrailingSeparators(value, sep) {
  let result = value;
  while (result.length > 1 && result.endsWith(sep)) {
    const isWindowsDriveRoot = sep === '\\' && /^[A-Za-z]:\\$/.test(result);
    if (isWindowsDriveRoot) {
      break;
    }
    result = result.slice(0, -1);
  }
  return result;
}

export function absolutePathsOverlap(pathA, pathB, options = {}) {
  const caseInsensitive = Boolean(options?.caseInsensitive);
  const sep = options?.sep ?? path.sep;
  const cleanA = stripTrailingSeparators(normalizeSeparators(pathA, sep), sep);
  const cleanB = stripTrailingSeparators(normalizeSeparators(pathB, sep), sep);
  const normA = caseInsensitive ? cleanA.toLowerCase() : cleanA;
  const normB = caseInsensitive ? cleanB.toLowerCase() : cleanB;

  if (normA === normB) {
    return true;
  }
  const aPrefix = normA.endsWith(sep) ? normA : normA + sep;
  const bPrefix = normB.endsWith(sep) ? normB : normB + sep;
  return normA.startsWith(bPrefix) || normB.startsWith(aPrefix);
}

export function normalizeRelativePosix(rawPath) {
  const slashed = rawPath.replace(/\\/g, '/');
  let normalized = path.posix.normalize(slashed);
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function isPathWithin(candidate, root, { caseInsensitive, sep }) {
  const cleanCandidate = stripTrailingSeparators(candidate, sep);
  const cleanRoot = stripTrailingSeparators(root, sep);
  const normCandidate = caseInsensitive ? cleanCandidate.toLowerCase() : cleanCandidate;
  const normRoot = caseInsensitive ? cleanRoot.toLowerCase() : cleanRoot;

  if (normCandidate === normRoot) {
    return true;
  }
  if (normRoot.endsWith(sep)) {
    return normCandidate.startsWith(normRoot);
  }
  return normCandidate.startsWith(normRoot + sep);
}

function resolveNearestExistingRealPath(startPath, hostPath) {
  let current = startPath;
  const visitedLinks = new Set();

  for (let depth = 0; depth < MAX_SYMLINK_DEPTH; depth += 1) {
    let probe = current;
    const tail = [];

    while (true) {
      let stat;
      try {
        stat = fs.lstatSync(probe);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          const parent = hostPath.dirname(probe);
          if (parent === probe) {
            return { realPath: probe, tail };
          }
          tail.unshift(hostPath.basename(probe));
          probe = parent;
          continue;
        }
        return { error };
      }

      if (stat.isSymbolicLink()) {
        try {
          return { realPath: fs.realpathSync(probe), tail };
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            if (visitedLinks.has(probe)) {
              const loopError = new Error(`Symlink loop detected at "${probe}".`);
              loopError.code = 'ELOOP';
              return { error: loopError };
            }
            visitedLinks.add(probe);
            let danglingLinkTarget;
            try {
              danglingLinkTarget = fs.readlinkSync(probe);
            } catch (readError) {
              return { error: readError };
            }
            const resolvedDanglingTarget = hostPath.resolve(
              hostPath.dirname(probe),
              danglingLinkTarget,
            );
            current =
              tail.length > 0
                ? hostPath.join(resolvedDanglingTarget, ...tail)
                : resolvedDanglingTarget;
            break;
          }
          return { error };
        }
      }

      try {
        return { realPath: fs.realpathSync(probe), tail };
      } catch (error) {
        return { error };
      }
    }
  }

  const loopError = new Error('Too many levels of symbolic links.');
  loopError.code = 'ELOOP';
  return { error: loopError };
}

function resolveTargetCanonicalPath(targetPath, hostPath) {
  const nearest = resolveNearestExistingRealPath(targetPath, hostPath);
  if (nearest.error) {
    return {
      ok: false,
      code: nearest.error.code === 'ELOOP' ? 'SYMLINK_LOOP' : 'PATH_RESOLUTION_FAILED',
      message: `Cannot resolve real path for "${targetPath}": ${nearest.error.message}`,
    };
  }
  const resolvedPath =
    nearest.tail.length > 0
      ? hostPath.resolve(nearest.realPath, ...nearest.tail)
      : nearest.realPath;
  return {
    ok: true,
    nearestRealPath: nearest.realPath,
    resolvedPath,
  };
}

export function resolveCanonicalWorkspaceRoot(workspaceRoot, hostPath = path) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_WORKSPACE_ROOT',
      message: 'workspaceRoot must be a non-empty string.',
    };
  }
  const target = hostPath.resolve(workspaceRoot);
  const resolved = resolveTargetCanonicalPath(target, hostPath);
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true,
    realWorkspaceRoot: resolved.resolvedPath,
  };
}

export function resolveCanonicalWritePath(workspaceRoot, rawPath, options = {}) {
  const hostPath = options?.hostPath ?? path;
  let realWorkspaceRoot = options?.realWorkspaceRoot;
  if (typeof realWorkspaceRoot !== 'string' || realWorkspaceRoot.length === 0) {
    const ws = resolveCanonicalWorkspaceRoot(workspaceRoot, hostPath);
    if (!ws.ok) {
      return ws;
    }
    realWorkspaceRoot = ws.realWorkspaceRoot;
  }

  const lexical = validateLexicalWritePath(rawPath);
  if (lexical.code) {
    return {
      ok: false,
      code: lexical.code,
      message: lexical.message,
    };
  }

  const segments = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const parts = segments.includes('..') ? segments : [lexical.normalized];
  let resolved = { ok: true, nearestRealPath: realWorkspaceRoot, resolvedPath: realWorkspaceRoot };
  for (const part of parts) {
    if (part === '.') {
      continue;
    }
    const candidate = hostPath.join(resolved.resolvedPath, part);
    resolved = resolveTargetCanonicalPath(candidate, hostPath);
    if (!resolved.ok) {
      return resolved;
    }
    const issue = options?.onStep?.(resolved.nearestRealPath, resolved.resolvedPath);
    if (issue) {
      return { ok: false, ...issue };
    }
  }
  return { ...resolved, realWorkspaceRoot, normalized: lexical.normalized };
}

function validateLexicalWritePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { code: 'INVALID_PATH', message: 'Write path must be a non-empty string.' };
  }
  if (rawPath.includes('\0')) {
    return { code: 'INVALID_PATH', message: `Write path "${rawPath}" contains a null byte.` };
  }
  if (GLOB_PATTERN.test(rawPath)) {
    return {
      code: 'GLOB_NOT_ALLOWED',
      message: `Write path "${rawPath}" must not contain glob characters (* ? [ ]).`,
    };
  }
  if (UNC_PATTERN.test(rawPath)) {
    return {
      code: 'UNC_PATH_NOT_ALLOWED',
      message: `Write path "${rawPath}" must not be a UNC path.`,
    };
  }
  if (DRIVE_PATTERN.test(rawPath)) {
    return {
      code: 'DRIVE_PATH_NOT_ALLOWED',
      message: `Write path "${rawPath}" must not include a drive letter.`,
    };
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    return {
      code: 'ABSOLUTE_PATH_NOT_ALLOWED',
      message: `Write path "${rawPath}" must be workspace-relative.`,
    };
  }

  const normalized = normalizeRelativePosix(rawPath);
  if (normalized === '..' || normalized.startsWith('../')) {
    return {
      code: 'PARENT_ESCAPE',
      message: `Write path "${rawPath}" escapes the workspace root.`,
    };
  }

  return { normalized };
}

function collectTransitiveAncestors(steps) {
  const byId = new Map();
  for (const step of steps) {
    byId.set(step.id, step.dependsOn ?? []);
  }

  const memo = new Map();
  const visiting = new Set();

  function visit(stepId) {
    if (memo.has(stepId)) {
      return memo.get(stepId);
    }
    if (visiting.has(stepId)) {
      return new Set();
    }
    visiting.add(stepId);
    const ancestors = new Set();
    for (const dep of byId.get(stepId) ?? []) {
      ancestors.add(dep);
      for (const grand of visit(dep)) {
        ancestors.add(grand);
      }
    }
    visiting.delete(stepId);
    memo.set(stepId, ancestors);
    return ancestors;
  }

  for (const step of steps) {
    visit(step.id);
  }
  return memo;
}

export function pathsOverlap(pathA, pathB, caseInsensitive) {
  const rawNormA = normalizeRelativePosix(pathA);
  const rawNormB = normalizeRelativePosix(pathB);
  const normA = caseInsensitive ? rawNormA.toLowerCase() : rawNormA;
  const normB = caseInsensitive ? rawNormB.toLowerCase() : rawNormB;

  if (normA === normB || normA === '.' || normB === '.') {
    return true;
  }
  return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

export function checkWritePaths(plan, workspaceRoot, options = {}) {
  const platform = options?.platform ?? process.platform;
  const compareOpts = {
    caseInsensitive: platform === 'win32',
    sep: path.sep,
  };
  const diagnostics = [];

  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
    return [
      {
        code: 'INVALID_WORKSPACE_ROOT',
        stepId: null,
        field: 'workspaceRoot',
        message: 'workspaceRoot must be a non-empty string.',
      },
    ];
  }

  let realWorkspaceRoot;
  try {
    realWorkspaceRoot = fs.realpathSync(workspaceRoot);
  } catch (error) {
    return [
      {
        code: 'WORKSPACE_UNAVAILABLE',
        stepId: null,
        field: 'workspaceRoot',
        message: `Cannot resolve real path of workspaceRoot "${workspaceRoot}": ${error.message}`,
      },
    ];
  }

  for (const step of plan.steps) {
    if (step.access !== 'write') {
      continue;
    }

    for (const rawPath of step.paths) {
      const canonical = resolveCanonicalWritePath(workspaceRoot, rawPath, {
        realWorkspaceRoot,
        onStep(nearest, resolved) {
          for (const candidate of [nearest, resolved]) {
            if (!isPathWithin(candidate, realWorkspaceRoot, compareOpts)) {
              return {
                code: 'SYMLINK_ESCAPE',
                message: `Write path "${rawPath}": Resolved path "${candidate}" escapes workspace root "${realWorkspaceRoot}".`,
              };
            }
          }
          return null;
        },
      });
      if (!canonical.ok) {
        diagnostics.push({
          code: canonical.code,
          stepId: step.id,
          field: 'paths',
          message:
            canonical.code === 'SYMLINK_LOOP' || canonical.code === 'PATH_RESOLUTION_FAILED'
              ? `Write path "${rawPath}": ${canonical.message}`
              : canonical.message,
        });
      }
    }
  }

  return diagnostics;
}

export function findWriteConflicts(plan, options = {}) {
  const platform = options?.platform ?? process.platform;
  const caseInsensitive = platform === 'win32';
  const ancestors = collectTransitiveAncestors(plan.steps);
  const writeSteps = plan.steps.filter((step) => step.access === 'write');
  const conflicts = [];

  for (let i = 0; i < writeSteps.length; i += 1) {
    const stepA = writeSteps[i];
    const ancestorsA = ancestors.get(stepA.id) ?? new Set();

    for (let j = i + 1; j < writeSteps.length; j += 1) {
      const stepB = writeSteps[j];
      const ancestorsB = ancestors.get(stepB.id) ?? new Set();

      if (ancestorsA.has(stepB.id) || ancestorsB.has(stepA.id)) {
        continue;
      }

      for (const pathA of stepA.paths) {
        for (const pathB of stepB.paths) {
          if (pathsOverlap(pathA, pathB, caseInsensitive)) {
            conflicts.push({
              a: stepA.id,
              b: stepB.id,
              pathA,
              pathB,
            });
          }
        }
      }
    }
  }

  return conflicts;
}
