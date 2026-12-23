import assert from 'node:assert/strict';
import test from 'node:test';
import { isAgyGatedStep, validatePlan } from '../src/plan/index.js';

test('phase uses title validation, stays optional and leaves dependency order intact', () => {
  const step = { title: 'Step', agent: 'antigravity', task: 'Inspect.', access: 'read', accept: 'report' };
  const phase = '審'.repeat(60);
  const plan = {
    version: 1, title: 'Workflow', maxParallel: 2,
    steps: [
      { ...step, id: 'after', dependsOn: ['before'], phase: ` ${phase} ` },
      { ...step, id: 'before' },
    ],
  };
  const result = validatePlan(plan);
  assert.equal(result.ok, true);
  assert.equal(result.plan.steps[0].phase, phase);
  assert.equal(Object.hasOwn(result.plan.steps[1], 'phase'), false);
  assert.deepEqual(result.plan.order, ['before', 'after']);
  assert.equal(result.plan.maxParallel, 2);

  for (const invalid of [undefined, null, 1, '', '  ', 'two\nlines', 'control\x00', 'a\u2028b', `${phase}審`]) {
    const checked = validatePlan({ ...plan, steps: [{ ...plan.steps[0], phase: invalid }, plan.steps[1]] });
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.diagnostics.map(({ code, stepId, field }) => [code, stepId, field]), [
      ['INVALID_PHASE', 'after', 'phase'],
    ]);
  }
});

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return;
  }
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `Expected object to be frozen: ${JSON.stringify(value)}`);
  for (const key of Object.keys(value)) {
    assertDeepFrozen(value[key], seen);
  }
}

test('validatePlan accepts a minimal valid single-step read plan and returns a deeply frozen copy', () => {
  const input = {
    version: 1,
    title: 'Inspect config loading',
    steps: [
      {
        id: 'inspect-config',
        title: 'Inspect config',
        agent: 'antigravity',
        task: 'Read config loading order and list files with line numbers.',
        access: 'read',
        accept: 'report',
      },
    ],
  };

  const result = validatePlan(input);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.plan, {
    version: 1,
    title: 'Inspect config loading',
    maxParallel: 1,
    order: ['inspect-config'],
    steps: [
      {
        id: 'inspect-config',
        title: 'Inspect config',
        agent: 'antigravity',
        task: 'Read config loading order and list files with line numbers.',
        access: 'read',
        paths: [],
        accept: 'report',
        dependsOn: [],
        requiredChecks: [],
      },
    ],
  });
  assertDeepFrozen(result.plan);

  input.steps[0].task = 'mutated';
  assert.equal(
    result.plan.steps[0].task,
    'Read config loading order and list files with line numbers.',
  );
  assert.throws(() => {
    result.plan.maxParallel = 9;
  }, TypeError);
  assert.throws(() => {
    result.plan.steps[0].paths.push('src');
  }, TypeError);
});

test('validatePlan accepts the SPEC 4.1 two-investigations-plus-summary DAG', () => {
  const specDag = {
    version: 1,
    title: '調查設定載入與測試涵蓋',
    maxParallel: 2,
    steps: [
      {
        id: 'config',
        title: '調查設定載入順序',
        agent: 'antigravity',
        task: '唯讀調查設定載入順序，列出檔案及行號。',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'tests',
        title: '調查設定測試範圍',
        agent: 'antigravity',
        task: '唯讀調查設定測試涵蓋範圍，列出測試名稱及檔案。',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'summary',
        title: '彙整缺少的測試',
        agent: 'antigravity',
        dependsOn: ['config', 'tests'],
        task: '根據兩份已驗收報告，整理缺少的測試及依據。',
        access: 'read',
        accept: 'review',
      },
    ],
  };

  const result = validatePlan(specDag);
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.plan.version, 1);
  assert.equal(result.plan.maxParallel, 2);
  assert.deepEqual(result.plan.order, ['config', 'tests', 'summary']);
  assert.equal(result.plan.steps.length, 3);
  assertDeepFrozen(result.plan);
});

test('validatePlan accepts write steps with copilot agent, paths, review accept, and requiredChecks', () => {
  const input = {
    version: 1,
    title: 'Update API validation',
    maxParallel: 3,
    steps: [
      {
        id: 'edit-api',
        title: 'Edit API validation',
        agent: 'copilot',
        task: 'Update endpoint validation.',
        access: 'write',
        paths: ['src/api', 'test/api.test.js'],
        accept: 'review',
        requiredChecks: ['unit-test', 'lint'],
      },
      {
        id: 'read-notes',
        title: 'Review notes',
        agent: 'antigravity',
        task: 'Review resulting notes.',
        access: 'read',
        paths: ['docs/'],
        accept: 'review',
        dependsOn: ['edit-api', 'edit-api'],
      },
    ],
  };

  const result = validatePlan(input, { envMaxParallel: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.plan.maxParallel, 2);
  assert.deepEqual(result.plan.steps[0].paths, ['src/api', 'test/api.test.js']);
  assert.deepEqual(result.plan.steps[0].requiredChecks, ['unit-test', 'lint']);
  assert.deepEqual(result.plan.steps[1].dependsOn, ['edit-api']);
  assert.deepEqual(result.plan.steps[1].paths, ['docs/']);
});

test('validatePlan computes effective maxParallel and rejects invalid envMaxParallel', () => {
  const base = {
    version: 1,
    title: 'Check maxParallel limits',
    steps: [
      { id: 'a', title: 'Step a', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
    ],
  };

  assert.equal(validatePlan(base, { envMaxParallel: 4 }).plan.maxParallel, 1);
  assert.equal(validatePlan({ ...base, maxParallel: 4 }, { envMaxParallel: 2 }).plan.maxParallel, 2);
  assert.equal(validatePlan({ ...base, maxParallel: 2 }, { envMaxParallel: 5 }).plan.maxParallel, 2);
  assert.equal(validatePlan({ ...base, maxParallel: 3 }, { envMaxParallel: undefined }).plan.maxParallel, 3);
  assert.equal(validatePlan({ ...base, maxParallel: 3 }, { envMaxParallel: null }).plan.maxParallel, 3);

  for (const bad of [0, -1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = validatePlan(base, { envMaxParallel: bad });
    assert.equal(res.ok, false);
    assert.equal(res.plan, null);
    assert.ok(res.diagnostics.some((d) => d.code === 'INVALID_ENV_MAX_PARALLEL'));
  }
});

test('validatePlan produces a valid and stable topological order breaking ties by original step order', () => {
  const input = {
    version: 1,
    title: 'Check topological order',
    steps: [
      {
        id: 'late-consumer',
        title: 'Late consumer',
        agent: 'antigravity',
        task: 'Depends on mid.',
        access: 'read',
        accept: 'report',
        dependsOn: ['mid'],
      },
      {
        id: 'early-ready',
        title: 'Early ready',
        agent: 'antigravity',
        task: 'No deps.',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'mid',
        title: 'Mid step',
        agent: 'antigravity',
        task: 'Depends on early-ready.',
        access: 'read',
        accept: 'report',
        dependsOn: ['early-ready'],
      },
      {
        id: 'second-root',
        title: 'Second root',
        agent: 'antigravity',
        task: 'No deps either.',
        access: 'read',
        accept: 'report',
      },
    ],
  };

  const result = validatePlan(input);
  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.order, ['early-ready', 'mid', 'late-consumer', 'second-root']);
});

test('validatePlan rejects invalid root shapes and values', () => {
  for (const badRoot of [null, undefined, [], 'plan', 42, true]) {
    const res = validatePlan(badRoot);
    assert.equal(res.ok, false);
    assert.equal(res.plan, null);
    assert.ok(res.diagnostics.length >= 1);
    assert.equal(res.diagnostics[0].code, 'INVALID_PLAN');
  }

  const parsedWithProto = JSON.parse('{"version":1,"__proto__":{"x":1},"steps":[]}');
  const multi = validatePlan({
    ...parsedWithProto,
    version: 2,
    maxParallel: 0,
    extraRoot: true,
  });
  assert.equal(multi.ok, false);
  assert.equal(multi.plan, null);

  const codes = new Set(multi.diagnostics.map((d) => d.code));
  assert.ok(codes.has('UNSUPPORTED_VERSION'));
  assert.ok(codes.has('INVALID_MAX_PARALLEL'));
  assert.ok(codes.has('EMPTY_STEPS'));
  assert.ok(codes.has('UNKNOWN_FIELD'));
  assert.ok(multi.diagnostics.some((d) => d.field === '__proto__' && d.code === 'UNKNOWN_FIELD'));
  assert.ok(multi.diagnostics.some((d) => d.field === 'extraRoot' && d.code === 'UNKNOWN_FIELD'));

  const missingRoot = validatePlan({});
  assert.equal(missingRoot.ok, false);
  assert.equal(missingRoot.plan, null);
  assert.ok(missingRoot.diagnostics.some((d) => d.field === 'version' && d.code === 'MISSING_FIELD'));
  assert.ok(missingRoot.diagnostics.some((d) => d.field === 'title' && d.code === 'MISSING_FIELD'));
  assert.ok(missingRoot.diagnostics.some((d) => d.field === 'steps' && d.code === 'MISSING_FIELD'));

  const nonArraySteps = validatePlan({ version: 1, title: 'Invalid steps', steps: {} });
  assert.equal(nonArraySteps.ok, false);
  assert.ok(nonArraySteps.diagnostics.some((d) => d.code === 'INVALID_STEPS'));

  const floatParallel = validatePlan({
    version: 1,
    title: 'Invalid parallel',
    maxParallel: 1.5,
    steps: [{ id: 'a', title: 'Step a', agent: 'antigravity', task: 't', access: 'read', accept: 'report' }],
  });
  assert.equal(floatParallel.ok, false);
  assert.ok(floatParallel.diagnostics.some((d) => d.code === 'INVALID_MAX_PARALLEL'));
});

test('validatePlan reports all step-level validation errors without stopping at the first', () => {
  const input = {
    version: 1,
    title: 'Step validation errors',
    steps: [
      'not-an-object',
      {
        id: 'bad/id',
        title: 'Bad id step',
        agent: 'unknown-agent',
        task: '   ',
        access: 'execute',
        accept: 'auto',
        extraStepField: 1,
        dependsOn: 'not-array',
        paths: 'not-array',
        requiredChecks: 'not-array',
      },
      {
        id: '..',
        title: 'Dot dot id',
        agent: 'antigravity',
        task: 'dotdot id',
        access: 'read',
        accept: 'report',
      },
      {
        id: '.',
        title: 'Dot id',
        agent: 'antigravity',
        task: 'dot id',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'bad\\sep',
        title: 'Backslash id',
        agent: 'antigravity',
        task: 'backslash id',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'write-bad',
        title: 'Write without paths',
        agent: 'copilot',
        task: 'Write without paths and with report accept.',
        access: 'write',
        accept: 'report',
        requiredChecks: ['lint', 'lint', ''],
      },
      {
        id: 'write-empty-paths',
        title: 'Write empty paths',
        agent: 'copilot',
        task: 'Write with empty paths.',
        access: 'write',
        accept: 'review',
        paths: [],
      },
      {
        id: 'dup',
        title: 'First dup',
        agent: 'antigravity',
        task: 'First dup.',
        access: 'read',
        accept: 'report',
        paths: ['ok', ''],
      },
      {
        id: 'dup',
        title: 'Second dup',
        agent: 'antigravity',
        task: 'Second dup.',
        access: 'read',
        accept: 'report',
        dependsOn: ['missing-step', ''],
      },
    ],
  };

  const result = validatePlan(input);
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);

  const byCode = (code) => result.diagnostics.filter((d) => d.code === code);
  assert.equal(byCode('INVALID_STEP').length, 1);
  assert.equal(byCode('INVALID_ID').length, 4);
  assert.equal(byCode('UNKNOWN_FIELD').length, 1);
  assert.equal(byCode('INVALID_AGENT').length, 1);
  assert.equal(byCode('INVALID_TASK').length, 1);
  assert.equal(byCode('INVALID_ACCESS').length, 1);
  assert.equal(byCode('INVALID_ACCEPT').length, 1);
  assert.equal(byCode('INVALID_DEPENDS_ON').length, 1);
  assert.equal(byCode('INVALID_PATHS').length, 1);
  assert.equal(byCode('INVALID_REQUIRED_CHECKS').length, 1);
  assert.equal(byCode('INVALID_WRITE_ACCEPT').length, 1);
  assert.equal(byCode('MISSING_PATHS').length, 1);
  assert.equal(byCode('EMPTY_PATHS').length, 1);
  assert.equal(byCode('DUPLICATE_REQUIRED_CHECK').length, 1);
  assert.equal(byCode('INVALID_REQUIRED_CHECK_ENTRY').length, 1);
  assert.equal(byCode('INVALID_PATH_ENTRY').length, 1);
  assert.equal(byCode('DUPLICATE_ID').length, 1);
  assert.equal(byCode('MISSING_DEPENDENCY').length, 1);
  assert.equal(byCode('INVALID_DEPENDENCY_ENTRY').length, 1);

  for (const diag of result.diagnostics) {
    assert.equal(typeof diag.code, 'string');
    assert.ok(diag.stepId === null || typeof diag.stepId === 'string');
    assert.equal(typeof diag.field, 'string');
    assert.equal(typeof diag.message, 'string');
  }
});

test('validatePlan rejects missing, self, and cyclic dependencies and reports multiple cycles', () => {
  const input = {
    version: 1,
    title: 'Cyclic dependency checks',
    steps: [
      {
        id: 'self',
        title: 'Self dep',
        agent: 'antigravity',
        task: 'Self dep.',
        access: 'read',
        accept: 'report',
        dependsOn: ['self', 'nonexistent'],
      },
      {
        id: 'a',
        title: 'Cycle 1 a',
        agent: 'antigravity',
        task: 'Cycle 1 a.',
        access: 'read',
        accept: 'report',
        dependsOn: ['b'],
      },
      {
        id: 'b',
        title: 'Cycle 1 b',
        agent: 'antigravity',
        task: 'Cycle 1 b.',
        access: 'read',
        accept: 'report',
        dependsOn: ['a'],
      },
      {
        id: 'downstream',
        title: 'Downstream step',
        agent: 'antigravity',
        task: 'Wait on cycle 1 but not in it.',
        access: 'read',
        accept: 'report',
        dependsOn: ['a'],
      },
      {
        id: 'x',
        title: 'Cycle 2 x',
        agent: 'copilot',
        task: 'Cycle 2 x.',
        access: 'read',
        accept: 'report',
        dependsOn: ['y'],
      },
      {
        id: 'y',
        title: 'Cycle 2 y',
        agent: 'copilot',
        task: 'Cycle 2 y.',
        access: 'read',
        accept: 'report',
        dependsOn: ['z'],
      },
      {
        id: 'z',
        title: 'Cycle 2 z',
        agent: 'copilot',
        task: 'Cycle 2 z.',
        access: 'read',
        accept: 'report',
        dependsOn: ['x'],
      },
    ],
  };

  const result = validatePlan(input);
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);

  assert.equal(result.diagnostics.filter((d) => d.code === 'SELF_DEPENDENCY').length, 1);
  assert.equal(result.diagnostics.filter((d) => d.code === 'MISSING_DEPENDENCY').length, 1);
  const cycles = result.diagnostics.filter((d) => d.code === 'CYCLIC_DEPENDENCY');
  assert.equal(cycles.length, 2);
  assert.ok(cycles.every((d) => d.stepId !== 'downstream'));
});

test('validatePlan does not merge duplicate step dependencies into the first step graph node', () => {
  const input = {
    version: 1,
    title: 'Duplicate step dependencies',
    steps: [
      { id: 'a', title: 'First a', agent: 'antigravity', task: 'first a', access: 'read', accept: 'report' },
      {
        id: 'c',
        title: 'Depends on a',
        agent: 'antigravity',
        task: 'depends on a',
        access: 'read',
        accept: 'report',
        dependsOn: ['a'],
      },
      {
        id: 'a',
        title: 'Duplicate a',
        agent: 'antigravity',
        task: 'duplicate a depends on c',
        access: 'read',
        accept: 'report',
        dependsOn: ['c'],
      },
    ],
  };

  const result = validatePlan(input);
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);
  assert.equal(result.diagnostics.filter((d) => d.code === 'DUPLICATE_ID').length, 1);
  assert.equal(result.diagnostics.filter((d) => d.code === 'CYCLIC_DEPENDENCY').length, 0);
});

test('validatePlan reports MISSING_FIELD for every absent required step field', () => {
  const requiredFields = ['id', 'title', 'agent', 'task', 'access', 'accept'];

  const emptyStepResult = validatePlan({ version: 1, title: 'Missing step fields', steps: [{}] });
  assert.equal(emptyStepResult.ok, false);
  assert.equal(emptyStepResult.plan, null);
  const emptyMissing = emptyStepResult.diagnostics.filter((d) => d.code === 'MISSING_FIELD');
  assert.equal(emptyMissing.length, requiredFields.length);
  assert.deepEqual(
    emptyMissing.map((d) => d.field),
    requiredFields.map((key) => `steps[0].${key}`),
  );
  assert.ok(emptyMissing.every((d) => d.stepId === null));

  const validStep = {
    id: 'step-1',
    title: 'Inspect workspace',
    agent: 'antigravity',
    task: 'Inspect workspace.',
    access: 'read',
    accept: 'report',
  };

  for (const omitted of requiredFields) {
    const partialStep = { ...validStep };
    delete partialStep[omitted];

    const result = validatePlan({ version: 1, title: 'Missing step fields', steps: [partialStep] });
    assert.equal(result.ok, false);
    assert.equal(result.plan, null);

    const missing = result.diagnostics.filter((d) => d.code === 'MISSING_FIELD');
    assert.equal(missing.length, 1, `expected one MISSING_FIELD when omitting ${omitted}`);
    assert.equal(missing[0].field, omitted === 'id' ? 'steps[0].id' : omitted);
    assert.equal(missing[0].stepId, omitted === 'id' ? null : validStep.id);
  }
});

test('validatePlan preserves and validates an optional Node gate', () => {
  const result = validatePlan({
    version: 1,
    title: 'Validate optional gate',
    steps: [{
      id: 'gated',
      title: 'Run gated task',
      agent: 'antigravity',
      task: 'Run the gated task.',
      access: 'read',
      accept: 'report',
      gate: { command: 'node -e "process.exit(0)"', timeoutMs: 2500 },
    }],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.steps[0].gate, {
    command: 'node -e "process.exit(0)"',
    timeoutMs: 2500,
  });
  assertDeepFrozen(result.plan.steps[0].gate);

  for (const gate of [null, [], { command: '' }, { command: 'ok', timeoutMs: 0 }]) {
    const invalid = validatePlan({
      version: 1,
      title: 'Validate optional gate',
      steps: [{
        id: 'gated',
        title: 'Run gated task',
        agent: 'antigravity',
        task: 'Run the gated task.',
        access: 'read',
        accept: 'report',
        gate,
      }],
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.plan, null);
  }
});

test('validatePlan allows write report mode only for AGY steps with a valid gate', () => {
  const agyGatedReport = validatePlan({
    version: 1,
    title: 'AGY gated report',
    steps: [{
      id: 'edit',
      title: 'Edit and gate',
      agent: 'antigravity',
      task: 'Edit and gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: 'node -e "process.exit(0)"' },
    }],
  });
  assert.equal(agyGatedReport.ok, true);
  assert.equal(isAgyGatedStep(agyGatedReport.plan.steps[0]), true);

  const agyGatedReview = validatePlan({
    version: 1,
    title: 'AGY gated review',
    steps: [{
      id: 'edit',
      title: 'Edit with gate',
      agent: 'antigravity',
      task: 'Edit with legacy review field and gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'review',
      gate: { command: 'node -e "process.exit(0)"' },
    }],
  });
  assert.equal(agyGatedReview.ok, true);
  assert.equal(isAgyGatedStep(agyGatedReview.plan.steps[0]), true);

  const agyUngatedReport = validatePlan({
    version: 1,
    title: 'AGY ungated report',
    steps: [{
      id: 'edit',
      title: 'Edit without gate',
      agent: 'antigravity',
      task: 'Edit without gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
    }],
  });
  assert.equal(agyUngatedReport.ok, false);
  assert.ok(agyUngatedReport.diagnostics.some((d) => d.code === 'INVALID_WRITE_ACCEPT'));

  const copilotGatedReport = validatePlan({
    version: 1,
    title: 'Copilot gated report',
    steps: [{
      id: 'edit',
      title: 'Edit with copilot',
      agent: 'copilot',
      task: 'Edit with copilot and gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: 'node -e "process.exit(0)"' },
    }],
  });
  assert.equal(copilotGatedReport.ok, false);
  assert.ok(copilotGatedReport.diagnostics.some((d) => d.code === 'INVALID_WRITE_ACCEPT'));

  const agyInvalidGateReport = validatePlan({
    version: 1,
    title: 'AGY invalid gate',
    steps: [{
      id: 'edit',
      title: 'Edit with invalid gate',
      agent: 'antigravity',
      task: 'Edit with invalid gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: '   ' },
    }],
  });
  assert.equal(agyInvalidGateReport.ok, false);
  assert.ok(agyInvalidGateReport.diagnostics.some((d) => d.code === 'INVALID_GATE_COMMAND'));
});

test('validatePlan accepts platform-specific gate commands', () => {
  const result = validatePlan({
    version: 1,
    title: 'Platform gate commands',
    steps: [{
      id: 'edit',
      title: 'Run platform gate',
      agent: 'antigravity',
      task: 'Edit and run the platform gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: {
        command: {
          windows: 'gradlew.bat test',
          unix: './gradlew test',
        },
      },
    }],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.steps[0].gate.command, {
    windows: 'gradlew.bat test',
    unix: './gradlew test',
  });
  assert.equal(isAgyGatedStep(result.plan.steps[0]), true);

  for (const singlePlatform of [{ windows: 'gradlew.bat test' }, { unix: './gradlew test' }]) {
    const single = validatePlan({
      version: 1,
      title: 'Single-platform gate',
      steps: [{
        id: 'edit',
        title: 'Run single-platform gate',
        agent: 'antigravity',
        task: 'Single-platform gate.',
        access: 'write',
        paths: ['src/app.js'],
        accept: 'report',
        gate: { command: singlePlatform },
      }],
    });
    assert.equal(single.ok, true);
    assert.deepEqual(single.plan.steps[0].gate.command, singlePlatform);
    assert.equal(isAgyGatedStep(single.plan.steps[0]), true);
  }

  const invalidPartial = validatePlan({
    version: 1,
    title: 'Invalid partial gate',
    steps: [{
      id: 'edit',
      title: 'Run partial gate',
      agent: 'antigravity',
      task: 'Invalid partial platform gate.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: { windows: 'gradlew.bat test', unix: '   ' } },
    }],
  });
  assert.equal(invalidPartial.ok, false);
  assert.ok(invalidPartial.diagnostics.some((d) => d.code === 'INVALID_GATE_COMMAND' && d.field === 'gate.command.unix'));

  const unknownKey = validatePlan({
    version: 1,
    title: 'Unknown gate platform',
    steps: [{
      id: 'edit',
      title: 'Unknown platform gate',
      agent: 'antigravity',
      task: 'Unknown platform key.',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'report',
      gate: { command: { windows: 'gradlew.bat test', linux: './gradlew test' } },
    }],
  });
  assert.equal(unknownKey.ok, false);
  assert.ok(unknownKey.diagnostics.some((d) => d.code === 'UNKNOWN_FIELD' && d.field === 'gate.command.linux'));

  const inheritedOnly = Object.create({ windows: 'gradlew.bat test' });
  const inheritedRes = validatePlan({
    version: 1,
    title: 'Inherited gate platform',
    steps: [{
      id: 'edit',
      title: 'Inherited gate',
      agent: 'antigravity',
      task: 'Inherited platform key.',
      access: 'read',
      accept: 'report',
      gate: { command: inheritedOnly },
    }],
  });
  assert.equal(inheritedRes.ok, false);
  assert.ok(inheritedRes.diagnostics.some((d) => d.code === 'INVALID_GATE_COMMAND'));

  assert.equal(
    isAgyGatedStep({
      agent: 'antigravity',
      gate: { command: { windows: 'gradlew.bat test', unix: '   ' } },
    }),
    false,
  );
  assert.equal(
    isAgyGatedStep({
      agent: 'antigravity',
      gate: { command: { windows: 'gradlew.bat test', linux: './gradlew test' } },
    }),
    false,
  );
});

test('validatePlan rejects "__proto__" step id and dependency cleanly while allowing "constructor" and "toString"', () => {
  const protoStep = JSON.parse(JSON.stringify({
    version: 1,
    title: 'Proto id check',
    steps: [
      {
        id: '__proto__',
        title: 'Proto step',
        agent: 'antigravity',
        task: 'Proto id step.',
        access: 'read',
        accept: 'report',
      },
    ],
  }));
  const protoResult = validatePlan(protoStep);
  assert.equal(protoResult.ok, false);
  assert.equal(protoResult.plan, null);
  const protoInvalid = protoResult.diagnostics.filter((d) => d.code === 'INVALID_ID');
  assert.equal(protoInvalid.length, 1);
  assert.equal(protoInvalid[0].stepId, null);
  assert.equal(protoInvalid[0].field, 'steps[0].id');
  assert.match(protoInvalid[0].message, /__proto__/);
  assert.match(protoInvalid[0].message, /prototype/i);

  const protoDepWithInvalidStep = JSON.parse(
    '{"version":1,"title":"Proto dep check","steps":[{"id":"__proto__","title":"Proto step","agent":"antigravity","task":"p","access":"read","accept":"report"},{"id":"after","title":"After step","agent":"antigravity","task":"a","access":"read","accept":"report","dependsOn":["__proto__"]}]}',
  );
  const depWithStepResult = validatePlan(protoDepWithInvalidStep);
  assert.equal(depWithStepResult.ok, false);
  assert.equal(depWithStepResult.plan, null);
  assert.ok(depWithStepResult.diagnostics.some((d) => d.code === 'INVALID_ID' && d.field === 'steps[0].id'));
  assert.ok(depWithStepResult.diagnostics.some((d) => d.code === 'MISSING_DEPENDENCY' && d.stepId === 'after'));

  const protoDepOnly = JSON.parse(
    '{"version":1,"title":"Proto dep only","steps":[{"id":"after","title":"After step","agent":"antigravity","task":"a","access":"read","accept":"report","dependsOn":["__proto__"]}]}',
  );
  const depOnlyResult = validatePlan(protoDepOnly);
  assert.equal(depOnlyResult.ok, false);
  assert.equal(depOnlyResult.plan, null);
  assert.deepEqual(
    depOnlyResult.diagnostics.map((d) => d.code),
    ['MISSING_DEPENDENCY'],
  );

  const safeObjectKeys = JSON.parse(
    '{"version":1,"title":"Safe object keys","steps":[{"id":"constructor","title":"Constructor step","agent":"antigravity","task":"c","access":"read","accept":"report"},{"id":"toString","title":"ToString step","agent":"antigravity","task":"t","access":"read","accept":"report"},{"id":"done","title":"Done step","agent":"antigravity","task":"d","access":"read","accept":"report","dependsOn":["constructor","toString"]}]}',
  );
  const safeResult = validatePlan(safeObjectKeys);
  assert.equal(safeResult.ok, true);
  assert.deepEqual(safeResult.diagnostics, []);
  assert.deepEqual(safeResult.plan.order, ['constructor', 'toString', 'done']);
});

test('validatePlan rejects non-portable Windows filename step ids and case-insensitive duplicates', () => {
  const invalidIds = [
    'lint:src',
    'a<b',
    'a>b',
    'a"b',
    'a|b',
    'a?b',
    'a*b',
    'a\nb',
    'a\rb',
    'a\tb',
    'a\0b',
    'a\x1fb',
    'a\x7fb',
    'step.',
    'step ',
    'CON',
    'con',
    'PRN',
    'AUX',
    'NUL',
    'COM1',
    'com9',
    'LPT1',
    'lpt9',
    'CON.txt',
    'nul.md',
    'LPT1.foo.bar',
  ];

  for (const id of invalidIds) {
    const result = validatePlan({
      version: 1,
      title: 'Validate lookalike ids',
      steps: [{ id, title: 'Check id', agent: 'antigravity', task: 't', access: 'read', accept: 'report' }],
    });
    assert.equal(result.ok, false, `expected invalid id: ${JSON.stringify(id)}`);
    assert.equal(result.plan, null);
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ['INVALID_ID'],
      `expected INVALID_ID for ${JSON.stringify(id)}`,
    );
    assert.equal(result.diagnostics[0].field, 'steps[0].id');
  }

  const caseDup = validatePlan({
    version: 1,
    title: 'Case duplicate ids',
    steps: [
      { id: 'A', title: 'First step', agent: 'antigravity', task: 'first', access: 'read', accept: 'report' },
      { id: 'a', title: 'Second step', agent: 'antigravity', task: 'second', access: 'read', accept: 'report' },
      { id: 'c', title: 'Third step', agent: 'antigravity', task: 'third', access: 'read', accept: 'report', dependsOn: ['a'] },
    ],
  });
  assert.equal(caseDup.ok, false);
  assert.equal(caseDup.plan, null);
  const dupDiags = caseDup.diagnostics.filter((d) => d.code === 'DUPLICATE_ID');
  assert.equal(dupDiags.length, 1);
  assert.equal(dupDiags[0].stepId, 'a');
  assert.equal(dupDiags[0].field, 'id');
  assert.match(dupDiags[0].message, /"a"/);
  assert.match(dupDiags[0].message, /"A"/);
  assert.match(dupDiags[0].message, /case/i);
  assert.ok(caseDup.diagnostics.some((d) => d.code === 'MISSING_DEPENDENCY' && d.stepId === 'c'));

  const validLookalikes = validatePlan({
    version: 1,
    title: 'Valid lookalike ids',
    steps: [
      { id: 'config', title: 'Config check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
      { id: 'console', title: 'Console check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
      { id: 'COM10', title: 'COM10 check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
      { id: 'nul-check', title: 'Null check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
      { id: 'a.b', title: 'Dot check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
      { id: 'a b', title: 'Space check', agent: 'antigravity', task: 't', access: 'read', accept: 'report' },
    ],
  });
  assert.equal(validLookalikes.ok, true);
  assert.deepEqual(validLookalikes.diagnostics, []);
});

test('validatePlan validates and trims plan and step titles', () => {
  const cjk60 = '中'.repeat(60);
  const emoji60 = '😀'.repeat(60);

  const trimmed = validatePlan({
    version: 1,
    title: '  Investigate config loading  ',
    steps: [
      {
        id: 'inspect',
        title: `  ${cjk60}  `,
        agent: 'antigravity',
        task: 'Read config files.',
        access: 'read',
        accept: 'report',
      },
      {
        id: 'emoji',
        title: emoji60,
        agent: 'antigravity',
        task: 'Check unicode title length.',
        access: 'read',
        accept: 'report',
      },
    ],
  });
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.plan.title, 'Investigate config loading');
  assert.equal(trimmed.plan.steps[0].title, cjk60);
  assert.equal(trimmed.plan.steps[1].title, emoji60);

  const missingPlanTitle = validatePlan({
    version: 1,
    steps: [
      {
        id: 'inspect',
        title: 'Inspect config',
        agent: 'antigravity',
        task: 'Read config files.',
        access: 'read',
        accept: 'report',
      },
    ],
  });
  assert.equal(missingPlanTitle.ok, false);
  assert.deepEqual(
    missingPlanTitle.diagnostics.map((d) => [d.code, d.stepId, d.field]),
    [['MISSING_FIELD', null, 'title']],
  );

  const missingStepTitle = validatePlan({
    version: 1,
    title: 'Inspect config',
    steps: [
      {
        id: 'inspect',
        agent: 'antigravity',
        task: 'Read config files.',
        access: 'read',
        accept: 'report',
      },
    ],
  });
  assert.equal(missingStepTitle.ok, false);
  assert.deepEqual(
    missingStepTitle.diagnostics.map((d) => [d.code, d.stepId, d.field]),
    [['MISSING_FIELD', 'inspect', 'title']],
  );

  const missingUnnamedStepTitle = validatePlan({
    version: 1,
    title: 'Inspect config',
    steps: [
      {
        agent: 'antigravity',
        task: 'Read config files.',
        access: 'read',
        accept: 'report',
      },
    ],
  });
  assert.equal(missingUnnamedStepTitle.ok, false);
  assert.ok(
    missingUnnamedStepTitle.diagnostics.some(
      (d) => d.code === 'MISSING_FIELD' && d.stepId === null && d.field === 'steps[0].title',
    ),
  );

  const invalidTitles = [
    '',
    '   ',
    123,
    null,
    ['title'],
    'a'.repeat(61),
    '中'.repeat(61),
    '😀'.repeat(61),
    'first line\nsecond line',
    'first line\rsecond line',
    'first line\r\nsecond line',
    'line\u2028break',
    'line\u2029break',
    'has\0null',
    'has\ttab',
    'has\x1fcontrol',
    'has\x7fdel',
    'has\x85nel',
    '\nleading newline',
    'trailing newline\n',
  ];

  for (const badTitle of invalidTitles) {
    const rootBad = validatePlan({
      version: 1,
      title: badTitle,
      steps: [
        {
          id: 'inspect',
          title: 'Inspect config',
          agent: 'antigravity',
          task: 'Read config files.',
          access: 'read',
          accept: 'report',
        },
      ],
    });
    assert.equal(rootBad.ok, false, `expected invalid plan title: ${JSON.stringify(badTitle)}`);
    assert.deepEqual(
      rootBad.diagnostics.map((d) => [d.code, d.stepId, d.field]),
      [['INVALID_TITLE', null, 'title']],
      `expected INVALID_TITLE at root for ${JSON.stringify(badTitle)}`,
    );

    const stepBad = validatePlan({
      version: 1,
      title: 'Inspect config',
      steps: [
        {
          id: 'inspect',
          title: badTitle,
          agent: 'antigravity',
          task: 'Read config files.',
          access: 'read',
          accept: 'report',
        },
      ],
    });
    assert.equal(stepBad.ok, false, `expected invalid step title: ${JSON.stringify(badTitle)}`);
    assert.deepEqual(
      stepBad.diagnostics.map((d) => [d.code, d.stepId, d.field]),
      [['INVALID_TITLE', 'inspect', 'title']],
      `expected INVALID_TITLE at step for ${JSON.stringify(badTitle)}`,
    );
  }
});
