import assert from 'node:assert/strict';
import test from 'node:test';
import { validateReport } from '../src/accept/index.js';
import { isReportFormatFailure } from '../src/accept/validate.js';

function makeStep(overrides = {}) {
  return {
    id: 'config',
    agent: 'antigravity',
    task: 'Inspect config loading.',
    access: 'read',
    paths: [],
    accept: 'report',
    dependsOn: [],
    requiredChecks: ['config-paths'],
    ...overrides,
  };
}

function makeReceipt(overrides = {}) {
  return {
    type: 'worker_done',
    taskId: 'task_100',
    dispatchId: 'ctx_100',
    outcome: 'succeeded',
    filesModified: [],
    ...overrides,
  };
}

function makeReport(overrides = {}) {
  return {
    summary: 'Verified config load order.',
    evidence: ['src/config.js:12'],
    checks: [
      { name: 'config-paths', status: 'passed', evidence: 'Listed 3 source files.' },
      { name: 'optional-note', status: 'skipped', evidence: 'Not requested for read-only step.' },
    ],
    blockers: [],
    ...overrides,
  };
}

test('validateReport returns passed for report mode and needs_review for review mode with matching expected dispatch', () => {
  const passed = validateReport(
    makeStep({ accept: 'report' }),
    makeReceipt(),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.deepEqual(passed, { verdict: 'passed', reasons: [] });

  const review = validateReport(
    makeStep({ accept: 'review' }),
    makeReceipt({ dispatchId: 'ctx_200', filesModified: ['src/config.js'] }),
    makeReport(),
    { dispatchId: 'ctx_200' },
  );
  assert.deepEqual(review, { verdict: 'needs_review', reasons: [] });
});

test('validateReport fails closed when expected dispatch is missing or empty', () => {
  const omitted = validateReport(
    makeStep({ dispatchId: 'ctx_100' }),
    makeReceipt(),
    makeReport(),
  );
  assert.equal(omitted.verdict, 'failed');
  assert.ok(omitted.reasons.some((r) => /Expected dispatch/.test(r)));

  const nullExpected = validateReport(makeStep(), makeReceipt(), makeReport(), null);
  assert.equal(nullExpected.verdict, 'failed');
  assert.ok(nullExpected.reasons.some((r) => /Expected dispatch/.test(r)));

  const emptyObject = validateReport(makeStep(), makeReceipt(), makeReport(), {});
  assert.equal(emptyObject.verdict, 'failed');
  assert.ok(emptyObject.reasons.some((r) => /Expected dispatchId/.test(r)));

  const blankDispatch = validateReport(
    makeStep(),
    makeReceipt(),
    makeReport(),
    { dispatchId: '   ' },
  );
  assert.equal(blankDispatch.verdict, 'failed');
  assert.ok(blankDispatch.reasons.some((r) => /Expected dispatchId/.test(r)));
});

test('validateReport rejects mismatched dispatchId from an older dispatch', () => {
  const result = validateReport(
    makeStep(),
    makeReceipt({ dispatchId: 'ctx_old' }),
    makeReport(),
    { dispatchId: 'ctx_new' },
  );
  assert.equal(result.verdict, 'failed');
  assert.deepEqual(result.reasons, [
    'Receipt dispatchId "ctx_old" does not match expected dispatch "ctx_new".',
  ]);
});

test('validateReport rejects receipt identity and outcome violations', () => {
  const wrongType = validateReport(
    makeStep(),
    makeReceipt({ type: 'escalation', outcome: 'failed', dispatchId: 'ctx_other', agent: 'copilot', stepId: 'wrong' }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.equal(wrongType.verdict, 'failed');
  assert.equal(wrongType.reasons.length, 5);
  assert.ok(wrongType.reasons.some((r) => /worker_done/.test(r)));
  assert.ok(wrongType.reasons.some((r) => /succeeded/.test(r)));
  assert.ok(wrongType.reasons.some((r) => /ctx_other/.test(r) && /ctx_100/.test(r)));
  assert.ok(wrongType.reasons.some((r) => /copilot/.test(r) && /antigravity/.test(r)));
  assert.ok(wrongType.reasons.some((r) => /wrong/.test(r) && /config/.test(r)));

  const missingDispatch = validateReport(
    makeStep(),
    makeReceipt({ dispatchId: '' }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.equal(missingDispatch.verdict, 'failed');
  assert.ok(missingDispatch.reasons.some((r) => /dispatchId/.test(r)));

  const nonObjectReceipt = validateReport(makeStep(), null, makeReport(), { dispatchId: 'ctx_100' });
  assert.equal(nonObjectReceipt.verdict, 'failed');
  assert.ok(nonObjectReceipt.reasons.some((r) => /Receipt must be an object/.test(r)));
});

test('validateReport collects every report violation at once', () => {
  const result = validateReport(
    makeStep({ requiredChecks: ['check-a', 'check-b', 'check-c'] }),
    makeReceipt({ outcome: 'failed' }),
    {
      summary: '   ',
      evidence: ['', 42],
      checks: [
        'not-an-object',
        { name: 'check-a', status: 'failed', evidence: 'boom' },
        { name: 'check-b', status: 'skipped', evidence: '' },
        { name: '', status: 'unknown', evidence: 'x' },
      ],
      blockers: ['waiting for token', { reason: 'missing fixture' }],
    },
    { dispatchId: 'ctx_100' },
  );

  assert.equal(result.verdict, 'failed');
  assert.ok(result.reasons.some((r) => /Receipt outcome/.test(r)));
  assert.ok(result.reasons.some((r) => /summary/.test(r)));
  assert.ok(result.reasons.some((r) => /evidence\[0\]/.test(r)));
  assert.ok(result.reasons.some((r) => /evidence\[1\]/.test(r)));
  assert.ok(result.reasons.some((r) => /checks\[0\] must be an object/.test(r)));
  assert.ok(result.reasons.some((r) => /check-a/.test(r) && /failed/.test(r)));
  assert.ok(result.reasons.some((r) => /check-b/.test(r) && /skipped/.test(r)));
  assert.ok(result.reasons.some((r) => /checks\[2\]\.evidence/.test(r)));
  assert.ok(result.reasons.some((r) => /checks\[3\]\.name/.test(r)));
  assert.ok(result.reasons.some((r) => /checks\[3\]\.status/.test(r)));
  assert.ok(result.reasons.some((r) => /Required check "check-c" is missing/.test(r)));
  assert.ok(result.reasons.some((r) => /2 unresolved blocker/.test(r)));
});

test('validateReport rejects duplicate check entries, empty evidence, and malformed top-level shapes', () => {
  const dup = validateReport(
    makeStep({ requiredChecks: ['config-paths'] }),
    makeReceipt(),
    makeReport({
      checks: [
        { name: 'config-paths', status: 'passed', evidence: 'ok' },
        { name: 'config-paths', status: 'failed', evidence: 'later failed' },
      ],
    }),
    { dispatchId: 'ctx_100' },
  );
  assert.equal(dup.verdict, 'failed');
  assert.ok(dup.reasons.some((r) => /Duplicate check entry for "config-paths"/.test(r)));
  assert.ok(dup.reasons.some((r) => /did not pass/.test(r)));

  const emptyArrays = validateReport(
    makeStep({ requiredChecks: [] }),
    makeReceipt(),
    { summary: 'ok', evidence: [], checks: 'bad', blockers: 'bad' },
    { dispatchId: 'ctx_100' },
  );
  assert.equal(emptyArrays.verdict, 'failed');
  assert.ok(emptyArrays.reasons.some((r) => /evidence must not be empty/.test(r)));
  assert.ok(emptyArrays.reasons.some((r) => /checks must be an array/.test(r)));
  assert.ok(emptyArrays.reasons.some((r) => /blockers must be an array/.test(r)));

  const badTop = validateReport({ accept: 'auto' }, makeReceipt(), null, { dispatchId: 'ctx_100' });
  assert.equal(badTop.verdict, 'failed');
  assert.ok(badTop.reasons.some((r) => /accept mode/.test(r)));
  assert.ok(badTop.reasons.some((r) => /Report must be an object/.test(r)));
});

test('validateReport returns passed instead of needs_review only for AGY steps with a valid gate', () => {
  const agyGatedReview = validateReport(
    makeStep({
      agent: 'antigravity',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'review',
      gate: { command: 'npm test' },
    }),
    makeReceipt({ filesModified: ['src/app.js'] }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.deepEqual(agyGatedReview, { verdict: 'passed', reasons: [] });

  const agyUngatedReview = validateReport(
    makeStep({ agent: 'antigravity', access: 'write', paths: ['src/app.js'], accept: 'review' }),
    makeReceipt({ filesModified: ['src/app.js'] }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.deepEqual(agyUngatedReview, { verdict: 'needs_review', reasons: [] });

  const agyBlankGateReview = validateReport(
    makeStep({
      agent: 'antigravity',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'review',
      gate: { command: '   ' },
    }),
    makeReceipt({ filesModified: ['src/app.js'] }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.deepEqual(agyBlankGateReview, { verdict: 'needs_review', reasons: [] });

  const copilotGatedReview = validateReport(
    makeStep({
      agent: 'copilot',
      access: 'write',
      paths: ['src/app.js'],
      accept: 'review',
      gate: { command: 'npm test' },
    }),
    makeReceipt({ agent: 'copilot', filesModified: ['src/app.js'] }),
    makeReport(),
    { dispatchId: 'ctx_100' },
  );
  assert.deepEqual(copilotGatedReview, { verdict: 'needs_review', reasons: [] });
});

test('isReportFormatFailure matches only pure report format errors on succeeded matching receipts', () => {
  const step = makeStep({ requiredChecks: ['config-paths'] });
  assert.equal(isReportFormatFailure(step, makeReceipt(), null, { dispatchId: 'ctx_100' }), true);
  assert.equal(isReportFormatFailure(step, makeReceipt(), 'text', { dispatchId: 'ctx_100' }), true);
  assert.equal(isReportFormatFailure(step, makeReceipt(), {}, { dispatchId: 'ctx_100' }), true);
  assert.equal(
    isReportFormatFailure(step, makeReceipt(), makeReport({ summary: '  ' }), { dispatchId: 'ctx_100' }),
    true,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt(), makeReport({ evidence: [] }), { dispatchId: 'ctx_100' }),
    true,
  );
  assert.equal(
    isReportFormatFailure(
      step,
      makeReceipt(),
      makeReport({ checks: [{ name: 'config-paths', status: 'ok', evidence: 'done' }] }),
      { dispatchId: 'ctx_100' },
    ),
    true,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt(), makeReport({ blockers: undefined }), { dispatchId: 'ctx_100' }),
    true,
  );

  assert.equal(isReportFormatFailure(step, makeReceipt(), makeReport(), { dispatchId: 'ctx_100' }), false);
  assert.equal(
    isReportFormatFailure(step, makeReceipt(), makeReport({ blockers: ['waiting'] }), { dispatchId: 'ctx_100' }),
    false,
  );
  assert.equal(
    isReportFormatFailure(
      step,
      makeReceipt(),
      makeReport({ summary: '', blockers: ['waiting'] }),
      { dispatchId: 'ctx_100' },
    ),
    false,
  );
  assert.equal(
    isReportFormatFailure(
      step,
      makeReceipt(),
      makeReport({ checks: [{ name: 'config-paths', status: 'failed', evidence: 'boom' }] }),
      { dispatchId: 'ctx_100' },
    ),
    false,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt(), makeReport({ checks: [] }), { dispatchId: 'ctx_100' }),
    false,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt({ outcome: 'failed' }), null, { dispatchId: 'ctx_100' }),
    false,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt({ dispatchId: 'ctx_other' }), null, { dispatchId: 'ctx_100' }),
    false,
  );
  assert.equal(
    isReportFormatFailure(step, makeReceipt({ agent: 'copilot' }), null, { dispatchId: 'ctx_100' }),
    false,
  );
});
