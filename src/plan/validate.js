const ROOT_FIELDS = new Set(['version', 'title', 'steps', 'maxParallel']);
const STEP_FIELDS = new Set([
  'id',
  'title',
  'phase',
  'agent',
  'task',
  'access',
  'accept',
  'dependsOn',
  'paths',
  'requiredChecks',
  'gate',
]);
const ALLOWED_AGENTS = new Set(['antigravity', 'copilot']);
const ALLOWED_ACCESS = new Set(['read', 'write']);
const ALLOWED_ACCEPT = new Set(['report', 'review']);
const INVALID_ID_CHARS = /[\\/<>:"|?*\x00-\x1f\x7f]/;
const INVALID_ID_TRAILING = /[. ]$/;
const WINDOWS_RESERVED_ID = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const TITLE_MIN_LENGTH = 1;
const TITLE_MAX_LENGTH = 60;
const INVALID_TITLE_CHARS = /[\p{Cc}\u2028\u2029]/u;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeTitle(value) {
  if (typeof value !== 'string' || INVALID_TITLE_CHARS.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < TITLE_MIN_LENGTH || length > TITLE_MAX_LENGTH) {
    return null;
  }
  return trimmed;
}

const GATE_COMMAND_PLATFORMS = new Set(['windows', 'unix']);

function normalizeGateCommand(value, diagnostics, candidateId, fieldPrefix, stepLabel) {
  if (isNonEmptyString(value)) {
    return value;
  }
  if (!isPlainObject(value)) {
    addDiagnostic(
      diagnostics,
      'INVALID_GATE_COMMAND',
      candidateId,
      `${fieldPrefix}gate.command`,
      `Field "gate.command" in step ${stepLabel} must be a non-empty string or an object with platform commands.`,
    );
    return null;
  }

  const command = {};
  for (const platform of GATE_COMMAND_PLATFORMS) {
    if (!hasOwn(value, platform)) {
      continue;
    }
    if (!isNonEmptyString(value[platform])) {
      addDiagnostic(
        diagnostics,
        'INVALID_GATE_COMMAND',
        candidateId,
        `${fieldPrefix}gate.command.${platform}`,
        `Field "gate.command.${platform}" in step ${stepLabel} must be a non-empty string.`,
      );
    } else {
      command[platform] = value[platform];
    }
  }
  if (Object.keys(command).length === 0) {
    addDiagnostic(
      diagnostics,
      'INVALID_GATE_COMMAND',
      candidateId,
      `${fieldPrefix}gate.command`,
      `Field "gate.command" in step ${stepLabel} must define at least one platform command.`,
    );
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!GATE_COMMAND_PLATFORMS.has(key)) {
      addDiagnostic(
        diagnostics,
        'UNKNOWN_FIELD',
        candidateId,
        `${fieldPrefix}gate.command.${key}`,
        `Unknown field "${key}" in gate.command for step ${stepLabel}.`,
      );
    }
  }
  return command;
}

function isValidGateCommand(value) {
  if (isNonEmptyString(value)) {
    return true;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.every((key) => GATE_COMMAND_PLATFORMS.has(key) && isNonEmptyString(value[key]))
  );
}

export function isAgyGatedStep(step) {
  return (
    isPlainObject(step) &&
    step.agent === 'antigravity' &&
    isPlainObject(step.gate) &&
    isValidGateCommand(step.gate.command)
  );
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

function addDiagnostic(diagnostics, code, stepId, field, message) {
  diagnostics.push({ code, stepId, field, message });
}

function detectCycles(nodes, depsById, diagnostics) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  const stackIndex = new Map();
  const reportedCycles = new Set();

  for (const node of nodes) {
    color.set(node.id, WHITE);
  }

  function dfs(nodeId) {
    color.set(nodeId, GRAY);
    stackIndex.set(nodeId, stack.length);
    stack.push(nodeId);

    for (const depId of depsById.get(nodeId) ?? []) {
      const depColor = color.get(depId);
      if (depColor === GRAY) {
        const cycleSlice = stack.slice(stackIndex.get(depId));
        const canonical = [...cycleSlice].sort().join('\0');
        if (!reportedCycles.has(canonical)) {
          reportedCycles.add(canonical);
          const display = [...cycleSlice, depId].join(' -> ');
          addDiagnostic(
            diagnostics,
            'CYCLIC_DEPENDENCY',
            nodeId,
            'dependsOn',
            `Cyclic dependency detected: ${display}.`,
          );
        }
      } else if (depColor === WHITE) {
        dfs(depId);
      }
    }

    stack.pop();
    stackIndex.delete(nodeId);
    color.set(nodeId, BLACK);
  }

  for (const node of nodes) {
    if (color.get(node.id) === WHITE) {
      dfs(node.id);
    }
  }
}

function topologicalSort(nodes, depsById) {
  const orderIndex = new Map();
  const inDegree = new Map();
  const dependents = new Map();

  for (const node of nodes) {
    orderIndex.set(node.id, node.index);
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    for (const depId of depsById.get(node.id) ?? []) {
      if (!inDegree.has(depId)) {
        continue;
      }
      inDegree.set(node.id, inDegree.get(node.id) + 1);
      dependents.get(depId).push(node.id);
    }
  }

  const ready = [];
  for (const node of nodes) {
    if (inDegree.get(node.id) === 0) {
      ready.push(node.id);
    }
  }

  const order = [];
  while (ready.length > 0) {
    ready.sort((a, b) => orderIndex.get(a) - orderIndex.get(b));
    const current = ready.shift();
    order.push(current);

    for (const nextId of dependents.get(current)) {
      const nextDegree = inDegree.get(nextId) - 1;
      inDegree.set(nextId, nextDegree);
      if (nextDegree === 0) {
        ready.push(nextId);
      }
    }
  }

  return order;
}

export function validatePlan(input, options = {}) {
  const diagnostics = [];
  const envMaxParallel = options?.envMaxParallel;

  if (!isPlainObject(input)) {
    addDiagnostic(diagnostics, 'INVALID_PLAN', null, '', 'Plan must be a JSON object.');
    return { ok: false, plan: null, diagnostics };
  }

  for (const key of Object.keys(input)) {
    if (!ROOT_FIELDS.has(key)) {
      addDiagnostic(diagnostics, 'UNKNOWN_FIELD', null, key, `Unknown field "${key}" at plan root.`);
    }
  }

  if (!hasOwn(input, 'version')) {
    addDiagnostic(diagnostics, 'MISSING_FIELD', null, 'version', 'Field "version" is required.');
  } else if (input.version !== 1) {
    addDiagnostic(
      diagnostics,
      'UNSUPPORTED_VERSION',
      null,
      'version',
      `Unsupported plan version ${JSON.stringify(input.version)}; expected 1.`,
    );
  }

  let planTitle = null;
  if (!hasOwn(input, 'title')) {
    addDiagnostic(diagnostics, 'MISSING_FIELD', null, 'title', 'Field "title" is required.');
  } else {
    planTitle = normalizeTitle(input.title);
    if (planTitle === null) {
      addDiagnostic(
        diagnostics,
        'INVALID_TITLE',
        null,
        'title',
        'Field "title" must be a single-line string of 1 to 60 characters without control characters.',
      );
    }
  }

  let planMaxParallel = 1;
  if (hasOwn(input, 'maxParallel') && input.maxParallel !== undefined) {
    if (!isPositiveInteger(input.maxParallel)) {
      addDiagnostic(
        diagnostics,
        'INVALID_MAX_PARALLEL',
        null,
        'maxParallel',
        'Field "maxParallel" must be a positive integer.',
      );
    } else {
      planMaxParallel = input.maxParallel;
    }
  }

  let hasValidEnvMaxParallel = false;
  if (envMaxParallel !== undefined && envMaxParallel !== null) {
    if (!isPositiveInteger(envMaxParallel)) {
      addDiagnostic(
        diagnostics,
        'INVALID_ENV_MAX_PARALLEL',
        null,
        'maxParallel',
        'Environment maxParallel limit must be a positive integer.',
      );
    } else {
      hasValidEnvMaxParallel = true;
    }
  }

  const effectiveMaxParallel = hasValidEnvMaxParallel
    ? Math.min(planMaxParallel, envMaxParallel)
    : planMaxParallel;

  const rawSteps = hasOwn(input, 'steps') ? input.steps : undefined;
  if (!hasOwn(input, 'steps')) {
    addDiagnostic(diagnostics, 'MISSING_FIELD', null, 'steps', 'Field "steps" is required.');
  } else if (!Array.isArray(rawSteps)) {
    addDiagnostic(diagnostics, 'INVALID_STEPS', null, 'steps', 'Field "steps" must be an array.');
  } else if (rawSteps.length === 0) {
    addDiagnostic(diagnostics, 'EMPTY_STEPS', null, 'steps', 'Field "steps" must not be empty.');
  }

  const seenIds = new Set();
  const seenIdsLower = new Map();
  const normalizedSteps = [];
  const allDepChecks = [];
  const uniqueNodes = [];

  if (Array.isArray(rawSteps)) {
    for (let i = 0; i < rawSteps.length; i += 1) {
      const rawStep = rawSteps[i];
      if (!isPlainObject(rawStep)) {
        addDiagnostic(
          diagnostics,
          'INVALID_STEP',
          null,
          `steps[${i}]`,
          `Step at index ${i} must be an object.`,
        );
        continue;
      }

      const candidateId =
        hasOwn(rawStep, 'id') && isNonEmptyString(rawStep.id) ? rawStep.id : null;
      const stepLabel = candidateId !== null ? `"${candidateId}"` : `at index ${i}`;
      const fieldPrefix = candidateId !== null ? '' : `steps[${i}].`;

      for (const key of Object.keys(rawStep)) {
        if (!STEP_FIELDS.has(key)) {
          addDiagnostic(
            diagnostics,
            'UNKNOWN_FIELD',
            candidateId,
            `${fieldPrefix}${key}`,
            `Unknown field "${key}" in step ${stepLabel}.`,
          );
        }
      }

      let idValid = false;
      let isDuplicateId = false;
      if (!hasOwn(rawStep, 'id')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          null,
          `steps[${i}].id`,
          `Field "id" is required in step at index ${i}.`,
        );
      } else if (rawStep.id === '__proto__') {
        addDiagnostic(
          diagnostics,
          'INVALID_ID',
          null,
          `steps[${i}].id`,
          'Step id "__proto__" is reserved because plain-object storage treats it as a prototype property.',
        );
      } else if (
        !isNonEmptyString(rawStep.id) ||
        rawStep.id === '.' ||
        rawStep.id === '..' ||
        INVALID_ID_CHARS.test(rawStep.id) ||
        INVALID_ID_TRAILING.test(rawStep.id) ||
        WINDOWS_RESERVED_ID.test(rawStep.id)
      ) {
        addDiagnostic(
          diagnostics,
          'INVALID_ID',
          null,
          `steps[${i}].id`,
          `Step id ${JSON.stringify(rawStep.id)} must be non-empty, not "." or "..", not end with a dot or space, not be a Windows reserved device name, and contain no path separators, Windows-invalid filename characters (<>:"|?*), or control characters.`,
        );
      } else {
        idValid = true;
        const normalizedId = rawStep.id.toLowerCase();
        if (seenIds.has(rawStep.id)) {
          isDuplicateId = true;
          addDiagnostic(
            diagnostics,
            'DUPLICATE_ID',
            rawStep.id,
            'id',
            `Duplicate step id "${rawStep.id}".`,
          );
        } else if (seenIdsLower.has(normalizedId)) {
          isDuplicateId = true;
          const existingId = seenIdsLower.get(normalizedId);
          addDiagnostic(
            diagnostics,
            'DUPLICATE_ID',
            rawStep.id,
            'id',
            `Step id "${rawStep.id}" conflicts with "${existingId}" when ignoring letter case.`,
          );
        } else {
          seenIds.add(rawStep.id);
          seenIdsLower.set(normalizedId, rawStep.id);
        }
      }

      let stepTitle = null;
      if (!hasOwn(rawStep, 'title')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          candidateId,
          `${fieldPrefix}title`,
          `Field "title" is required in step ${stepLabel}.`,
        );
      } else {
        stepTitle = normalizeTitle(rawStep.title);
        if (stepTitle === null) {
          addDiagnostic(
            diagnostics,
            'INVALID_TITLE',
            candidateId,
            `${fieldPrefix}title`,
            `Field "title" in step ${stepLabel} must be a single-line string of 1 to 60 characters without control characters.`,
          );
        }
      }

      const phase = hasOwn(rawStep, 'phase') ? normalizeTitle(rawStep.phase) : null;
      if (hasOwn(rawStep, 'phase') && phase === null) {
        addDiagnostic(
          diagnostics,
          'INVALID_PHASE',
          candidateId,
          `${fieldPrefix}phase`,
          `Field "phase" in step ${stepLabel} must be a single-line string of 1 to 60 characters without control characters.`,
        );
      }

      if (!hasOwn(rawStep, 'agent')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          candidateId,
          `${fieldPrefix}agent`,
          `Field "agent" is required in step ${stepLabel}.`,
        );
      } else if (typeof rawStep.agent !== 'string' || !ALLOWED_AGENTS.has(rawStep.agent)) {
        addDiagnostic(
          diagnostics,
          'INVALID_AGENT',
          candidateId,
          `${fieldPrefix}agent`,
          `Agent ${JSON.stringify(rawStep.agent)} in step ${stepLabel} must be "antigravity" or "copilot".`,
        );
      }

      if (!hasOwn(rawStep, 'task')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          candidateId,
          `${fieldPrefix}task`,
          `Field "task" is required in step ${stepLabel}.`,
        );
      } else if (!isNonEmptyString(rawStep.task)) {
        addDiagnostic(
          diagnostics,
          'INVALID_TASK',
          candidateId,
          `${fieldPrefix}task`,
          `Field "task" in step ${stepLabel} must be a non-empty string.`,
        );
      }

      let accessValue = null;
      if (!hasOwn(rawStep, 'access')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          candidateId,
          `${fieldPrefix}access`,
          `Field "access" is required in step ${stepLabel}.`,
        );
      } else if (typeof rawStep.access !== 'string' || !ALLOWED_ACCESS.has(rawStep.access)) {
        addDiagnostic(
          diagnostics,
          'INVALID_ACCESS',
          candidateId,
          `${fieldPrefix}access`,
          `Access ${JSON.stringify(rawStep.access)} in step ${stepLabel} must be "read" or "write".`,
        );
      } else {
        accessValue = rawStep.access;
      }

      let acceptValue = null;
      if (!hasOwn(rawStep, 'accept')) {
        addDiagnostic(
          diagnostics,
          'MISSING_FIELD',
          candidateId,
          `${fieldPrefix}accept`,
          `Field "accept" is required in step ${stepLabel}.`,
        );
      } else if (typeof rawStep.accept !== 'string' || !ALLOWED_ACCEPT.has(rawStep.accept)) {
        addDiagnostic(
          diagnostics,
          'INVALID_ACCEPT',
          candidateId,
          `${fieldPrefix}accept`,
          `Accept ${JSON.stringify(rawStep.accept)} in step ${stepLabel} must be "report" or "review".`,
        );
      } else {
        acceptValue = rawStep.accept;
      }

      const dependsOn = [];
      if (hasOwn(rawStep, 'dependsOn') && rawStep.dependsOn !== undefined) {
        if (!Array.isArray(rawStep.dependsOn)) {
          addDiagnostic(
            diagnostics,
            'INVALID_DEPENDS_ON',
            candidateId,
            `${fieldPrefix}dependsOn`,
            `Field "dependsOn" in step ${stepLabel} must be an array of step ids.`,
          );
        } else {
          const seenDeps = new Set();
          for (const dep of rawStep.dependsOn) {
            if (!isNonEmptyString(dep)) {
              addDiagnostic(
                diagnostics,
                'INVALID_DEPENDENCY_ENTRY',
                candidateId,
                `${fieldPrefix}dependsOn`,
                `Each dependency in step ${stepLabel} must be a non-empty string.`,
              );
              continue;
            }
            if (!seenDeps.has(dep)) {
              seenDeps.add(dep);
              dependsOn.push(dep);
            }
          }
        }
      }

      const paths = [];
      const hasPaths = hasOwn(rawStep, 'paths') && rawStep.paths !== undefined;
      if (!hasPaths) {
        if (accessValue === 'write') {
          addDiagnostic(
            diagnostics,
            'MISSING_PATHS',
            candidateId,
            `${fieldPrefix}paths`,
            `Write step ${stepLabel} requires a non-empty "paths" array.`,
          );
        }
      } else if (!Array.isArray(rawStep.paths)) {
        addDiagnostic(
          diagnostics,
          'INVALID_PATHS',
          candidateId,
          `${fieldPrefix}paths`,
          `Field "paths" in step ${stepLabel} must be an array of non-empty strings.`,
        );
      } else {
        if (accessValue === 'write' && rawStep.paths.length === 0) {
          addDiagnostic(
            diagnostics,
            'EMPTY_PATHS',
            candidateId,
            `${fieldPrefix}paths`,
            `Write step ${stepLabel} requires at least one path.`,
          );
        }
        for (const entry of rawStep.paths) {
          if (!isNonEmptyString(entry)) {
            addDiagnostic(
              diagnostics,
              'INVALID_PATH_ENTRY',
              candidateId,
              `${fieldPrefix}paths`,
              `Each path in step ${stepLabel} must be a non-empty string.`,
            );
            continue;
          }
          paths.push(entry);
        }
      }

      const requiredChecks = [];
      if (hasOwn(rawStep, 'requiredChecks') && rawStep.requiredChecks !== undefined) {
        if (!Array.isArray(rawStep.requiredChecks)) {
          addDiagnostic(
            diagnostics,
            'INVALID_REQUIRED_CHECKS',
            candidateId,
            `${fieldPrefix}requiredChecks`,
            `Field "requiredChecks" in step ${stepLabel} must be an array of unique non-empty strings.`,
          );
        } else {
          const seenChecks = new Set();
          for (const check of rawStep.requiredChecks) {
            if (!isNonEmptyString(check)) {
              addDiagnostic(
                diagnostics,
                'INVALID_REQUIRED_CHECK_ENTRY',
                candidateId,
                `${fieldPrefix}requiredChecks`,
                `Each entry in "requiredChecks" for step ${stepLabel} must be a non-empty string.`,
              );
              continue;
            }
            if (seenChecks.has(check)) {
              addDiagnostic(
                diagnostics,
                'DUPLICATE_REQUIRED_CHECK',
                candidateId,
                `${fieldPrefix}requiredChecks`,
                `Duplicate required check "${check}" in step ${stepLabel}.`,
              );
              continue;
            }
            seenChecks.add(check);
            requiredChecks.push(check);
          }
        }
      }

      const gate = {};
      if (hasOwn(rawStep, 'gate') && rawStep.gate !== undefined) {
        if (!isPlainObject(rawStep.gate)) {
          addDiagnostic(
            diagnostics,
            'INVALID_GATE',
            candidateId,
            `${fieldPrefix}gate`,
            `Field "gate" in step ${stepLabel} must be an object with a command string or platform command object.`,
          );
        } else {
          const normalizedCommand = normalizeGateCommand(
            rawStep.gate.command,
            diagnostics,
            candidateId,
            fieldPrefix,
            stepLabel,
          );
          if (normalizedCommand !== null) {
            gate.command = normalizedCommand;
          }
          if (hasOwn(rawStep.gate, 'timeoutMs') && rawStep.gate.timeoutMs !== undefined) {
            if (!isPositiveInteger(rawStep.gate.timeoutMs)) {
              addDiagnostic(
                diagnostics,
                'INVALID_GATE_TIMEOUT',
                candidateId,
                `${fieldPrefix}gate.timeoutMs`,
                `Field "gate.timeoutMs" in step ${stepLabel} must be a positive integer.`,
              );
            } else {
              gate.timeoutMs = rawStep.gate.timeoutMs;
            }
          }
          for (const key of Object.keys(rawStep.gate)) {
            if (key !== 'command' && key !== 'timeoutMs') {
              addDiagnostic(
                diagnostics,
                'UNKNOWN_FIELD',
                candidateId,
                `${fieldPrefix}gate.${key}`,
                `Unknown field "${key}" in gate for step ${stepLabel}.`,
              );
            }
          }
        }
      }

      if (
        accessValue === 'write' &&
        acceptValue === 'report' &&
        !isAgyGatedStep({ agent: rawStep.agent, gate })
      ) {
        addDiagnostic(
          diagnostics,
          'INVALID_WRITE_ACCEPT',
          candidateId,
          `${fieldPrefix}accept`,
          `Write step ${stepLabel} must use accept "review" unless agent "antigravity" defines a valid gate.`,
        );
      }

      allDepChecks.push({
        stepId: candidateId,
        field: `${fieldPrefix}dependsOn`,
        stepLabel,
        dependsOn,
        isDuplicateId,
      });

      if (idValid && !isDuplicateId) {
        const normalized = {
          id: rawStep.id,
          title: stepTitle,
          ...(phase !== null ? { phase } : {}),
          agent: rawStep.agent,
          task: rawStep.task,
          access: rawStep.access,
          paths,
          accept: rawStep.accept,
          dependsOn,
          requiredChecks,
          ...(Object.keys(gate).length > 0 ? { gate } : {}),
        };
        uniqueNodes.push({ id: rawStep.id, index: i, dependsOn });
        normalizedSteps.push(normalized);
      }
    }
  }

  const depsById = new Map();
  for (const node of uniqueNodes) {
    depsById.set(node.id, []);
  }

  for (const entry of allDepChecks) {
    for (const dep of entry.dependsOn) {
      if (entry.stepId !== null && dep === entry.stepId) {
        addDiagnostic(
          diagnostics,
          'SELF_DEPENDENCY',
          entry.stepId,
          entry.field,
          `Step ${entry.stepLabel} cannot depend on itself.`,
        );
        continue;
      }
      if (!seenIds.has(dep)) {
        addDiagnostic(
          diagnostics,
          'MISSING_DEPENDENCY',
          entry.stepId,
          entry.field,
          `Step ${entry.stepLabel} depends on unknown step "${dep}".`,
        );
        continue;
      }
      if (!entry.isDuplicateId && entry.stepId !== null && depsById.has(entry.stepId)) {
        const list = depsById.get(entry.stepId);
        if (!list.includes(dep)) {
          list.push(dep);
        }
      }
    }
  }

  detectCycles(uniqueNodes, depsById, diagnostics);

  if (diagnostics.length > 0) {
    return { ok: false, plan: null, diagnostics };
  }

  const order = topologicalSort(uniqueNodes, depsById);
  const plan = deepFreeze({
    version: 1,
    title: planTitle,
    maxParallel: effectiveMaxParallel,
    order,
    steps: normalizedSteps,
  });

  return { ok: true, plan, diagnostics: [] };
}
