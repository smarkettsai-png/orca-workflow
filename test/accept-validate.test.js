import assert from 'node:assert/strict';
import test from 'node:test';
import { validateReport } from '../src/accept/index.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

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
    outcome: 'succeeded',
    dispatchId: 'ctx_100',
    agent: 'antigravity',
    stepId: 'config',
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

test('validateReport returns passed for report mode and needs_review for review mode', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const passed = validateReport(
      makeStep({ accept: 'report' }),
      makeReceipt(),
      makeReport(),
      { dispatchId: 'ctx_100' },
    );
    assert.deepEqual(passed, { verdict: 'passed', reasons: [] });

    const review = validateReport(
      makeStep({ accept: 'review', dispatchId: 'ctx_100' }),
      makeReceipt(),
      makeReport(),
    );
    assert.deepEqual(review, { verdict: 'needs_review', reasons: [] });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('validateReport allows minimal receipt without optional agent/stepId fields', () => {
  const result = validateReport(
    makeStep({ requiredChecks: [] }),
    { type: 'worker_done', outcome: 'succeeded', dispatchId: 'ctx_min' },
    makeReport({ checks: [] }),
  );
  assert.deepEqual(result, { verdict: 'passed', reasons: [] });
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
  );
  assert.equal(missingDispatch.verdict, 'failed');
  assert.ok(missingDispatch.reasons.some((r) => /dispatchId/.test(r)));

  const nonObjectReceipt = validateReport(makeStep(), null, makeReport());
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
  );
  assert.equal(dup.verdict, 'failed');
  assert.ok(dup.reasons.some((r) => /Duplicate check entry for "config-paths"/.test(r)));
  assert.ok(dup.reasons.some((r) => /did not pass/.test(r)));

  const emptyArrays = validateReport(
    makeStep({ requiredChecks: [] }),
    makeReceipt(),
    { summary: 'ok', evidence: [], checks: 'bad', blockers: 'bad' },
  );
  assert.equal(emptyArrays.verdict, 'failed');
  assert.ok(emptyArrays.reasons.some((r) => /evidence must not be empty/.test(r)));
  assert.ok(emptyArrays.reasons.some((r) => /checks must be an array/.test(r)));
  assert.ok(emptyArrays.reasons.some((r) => /blockers must be an array/.test(r)));

  const badTop = validateReport({ accept: 'auto' }, makeReceipt(), null);
  assert.equal(badTop.verdict, 'failed');
  assert.ok(badTop.reasons.some((r) => /accept mode/.test(r)));
  assert.ok(badTop.reasons.some((r) => /Report must be an object/.test(r)));
});
