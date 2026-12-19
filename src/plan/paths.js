import fs from 'node:fs';
import path from 'node:path';

const GLOB_PATTERN = /[*?[\]]/;
const UNC_PATTERN = /^[\\/]{2}/;
const DRIVE_PATTERN = /^[A-Za-z]:/;
const MAX_SYMLINK_DEPTH = 40;

function stripTrailingSeparators(value, sep) {
  let result = value;
  while (result.length > 1 && result.endsWith(sep)) {
    // Keep Windows drive root such as "C:\".
    if (sep === '\\' && /^[A-Za-z]:\\$/.test(result)) {
      break;
    }
    result = result.slice(0, -1);
  }
  return result;
}

function normalizeRelativePosix(rawPath) {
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
            // Follow dangling symlinks via readlink so an escaping target is still caught.
            if (visitedLinks.has(probe)) {
              const loopError = new Error(`Symlink loop detected at "${probe}".`);
              loopError.code = 'ELOOP';
              return { error: loopError };
            }
            visitedLinks.add(probe);
            let linkTarget;
            try {
              linkTarget = fs.readlinkSync(probe);
            } catch (readError) {
              return { error: readError };
            }
            const resolvedTarget = hostPath.resolve(hostPath.dirname(probe), linkTarget);
            current = tail.length > 0 ? hostPath.join(resolvedTarget, ...tail) : resolvedTarget;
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

function checkRealPathEscape(targetPath, realWorkspaceRoot, compareOpts, hostPath) {
  const nearest = resolveNearestExistingRealPath(targetPath, hostPath);
  if (nearest.error) {
    return {
      code: nearest.error.code === 'ELOOP' ? 'SYMLINK_LOOP' : 'PATH_RESOLUTION_FAILED',
      message: `Cannot resolve real path for "${targetPath}": ${nearest.error.message}`,
    };
  }

  if (!isPathWithin(nearest.realPath, realWorkspaceRoot, compareOpts)) {
    return {
      code: 'SYMLINK_ESCAPE',
      message: `Resolved real path "${nearest.realPath}" escapes workspace root "${realWorkspaceRoot}".`,
    };
  }

  if (nearest.tail.length > 0) {
    const finalPath = hostPath.resolve(nearest.realPath, ...nearest.tail);
    if (!isPathWithin(finalPath, realWorkspaceRoot, compareOpts)) {
      return {
        code: 'SYMLINK_ESCAPE',
        message: `Resolved path "${finalPath}" escapes workspace root "${realWorkspaceRoot}".`,
      };
    }
    return { resolvedPath: finalPath };
  }

  return { resolvedPath: nearest.realPath };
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

function pathsOverlap(pathA, pathB, caseInsensitive) {
  const rawNormA = normalizeRelativePosix(pathA);
  const rawNormB = normalizeRelativePosix(pathB);
  const normA = caseInsensitive ? rawNormA.toLowerCase() : rawNormA;
  const normB = caseInsensitive ? rawNormB.toLowerCase() : rawNormB;

  if (normA === normB || normA === '.' || normB === '.') {
    return true;
  }
  return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

/**
 * Validates all write-step paths in a plan against workspace-relative and realpath rules.
 *
 * @param {{ steps: Array<{ id: string, access: string, paths: string[] }> }} plan
 * @param {string} workspaceRoot
 * @param {{ platform?: NodeJS.Platform | string }} [options]
 * @returns {Array<{ code: string, stepId: string | null, field: string, message: string }>}
 */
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
      const lexical = validateLexicalWritePath(rawPath);
      if (lexical.code) {
        diagnostics.push({
          code: lexical.code,
          stepId: step.id,
          field: 'paths',
          message: lexical.message,
        });
        continue;
      }

      const rawSegments = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
      const hasDotDot = rawSegments.includes('..');

      if (hasDotDot) {
        // Resolve each segment (including symlinks before "..") so "link/../escape" follows the real link target.
        let prefix = realWorkspaceRoot;
        let escaped = false;
        for (const segment of rawSegments) {
          if (segment === '.') {
            continue;
          }
          if (segment === '..') {
            prefix = path.dirname(prefix);
            if (!isPathWithin(prefix, realWorkspaceRoot, compareOpts)) {
              diagnostics.push({
                code: 'SYMLINK_ESCAPE',
                stepId: step.id,
                field: 'paths',
                message: `Write path "${rawPath}": Resolved path "${prefix}" escapes workspace root "${realWorkspaceRoot}".`,
              });
              escaped = true;
              break;
            }
            continue;
          }
          prefix = path.join(prefix, segment);
          const intermediate = checkRealPathEscape(
            prefix,
            realWorkspaceRoot,
            compareOpts,
            path,
          );
          if (intermediate.code) {
            diagnostics.push({
              code: intermediate.code,
              stepId: step.id,
              field: 'paths',
              message: `Write path "${rawPath}": ${intermediate.message}`,
            });
            escaped = true;
            break;
          }
          prefix = intermediate.resolvedPath;
        }
        if (escaped) {
          continue;
        }
      }

      const candidatePath =
        lexical.normalized === '.'
          ? realWorkspaceRoot
          : path.join(realWorkspaceRoot, ...lexical.normalized.split('/'));

      const issue = checkRealPathEscape(
        candidatePath,
        realWorkspaceRoot,
        compareOpts,
        path,
      );
      if (issue.code) {
        diagnostics.push({
          code: issue.code,
          stepId: step.id,
          field: 'paths',
          message: `Write path "${rawPath}": ${issue.message}`,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Finds pairs of independent write steps whose paths are equal or have a parent/child relationship.
 *
 * @param {{ steps: Array<{ id: string, access: string, paths: string[], dependsOn?: string[] }> }} plan
 * @param {{ platform?: NodeJS.Platform | string }} [options]
 * @returns {Array<{ a: string, b: string, pathA: string, pathB: string }>}
 */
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
