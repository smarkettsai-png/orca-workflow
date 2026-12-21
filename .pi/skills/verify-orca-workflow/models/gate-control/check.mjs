#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODEL_DIR, '..', '..', '..', '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const FAKE_ORCA_SCRIPT = path.join(REPO_ROOT, 'test', 'fake-orca', 'fake-orca.js');
const HARNESS_SCRIPT = path.join(MODEL_DIR, 'property-harness.mjs');
const PROOF_MODE = process.argv.includes('--proof');

const PROPERTIES = [
  'V05.1', 'V05.2', 'V05.3', 'V05.4', 'V05.5', 'V05.6',
  'V06.1', 'V06.2', 'V06.3', 'V06.4', 'V06.5',
];

const MUTATIONS = [
  {
    id: 'V05.1',
    file: 'coordinator/run.js',
    description: 'Skip failing Node gate rejection so gated step accepts without passing gate',
    target: '            if (!gateResult.passed) {',
    replacement: '            if (false && !gateResult.passed) {',
  },
  {
    id: 'V05.2',
    file: 'coordinator/run.js',
    description: 'Allow worker forged node-gate=passed check to bypass running Node gate',
    target: "          } else if (validation.verdict === 'passed' && step.gate) {",
    replacement: "          } else if (validation.verdict === 'passed' && step.gate && !st.checks.some((c) => c.name === 'node-gate' && c.status === 'passed')) {",
  },
  {
    id: 'V05.3',
    file: 'coordinator/run.js',
    description: 'Relax automatic gate repair cap from 1 to 2',
    target: '      if (!isAgyGatedStep(step) || st.gateFixes >= 1 || !st.dispatchId) {',
    replacement: '      if (!isAgyGatedStep(step) || st.gateFixes >= 2 || !st.dispatchId) {',
  },
  {
    id: 'V05.4',
    file: 'control/index.js',
    description: 'Allow resultMatchesCurrentAttempt to return old attempt success',
    target: '  return result.attempt === step.attempt && (result.dispatchId ?? null) === (step.dispatchId ?? null);',
    replacement: '  return true;',
  },
  {
    id: 'V05.4',
    name: 'V05.4-fresh-retry-precondition',
    file: 'coordinator/run.js',
    description: 'Disable hasProvenCompletedGateFailure so retries after worker_done succeeded + gate failure send --retry-of on completed dispatch',
    target: '    function hasProvenCompletedGateFailure(stepId, attempt, dispatchId, taskId, terminal = null) {\n      if (!stepId || !Number.isInteger(attempt) || !normalizeHandle(dispatchId) || !normalizeHandle(taskId)) {',
    replacement: '    function hasProvenCompletedGateFailure(stepId, attempt, dispatchId, taskId, terminal = null) {\n      return false;\n      if (!stepId || !Number.isInteger(attempt) || !normalizeHandle(dispatchId) || !normalizeHandle(taskId)) {',
    expectedMarker: 'PROPERTY_VIOLATION:V05.4: FRESH_RETRY_PRECONDITION:',
  },
  {
    id: 'V05.5',
    file: 'coordinator/run.js',
    description: 'Skip pre-dispatch host platform gate command validation',
    target: '        if (step.gate) {\n          try {\n            resolveGateCommand(step.gate.command);',
    replacement: '        if (false && step.gate) {\n          try {\n            resolveGateCommand(step.gate.command);',
  },
  {
    id: 'V05.6',
    file: 'gate/runner.js',
    description: 'Treat gate timeout as passed=true',
    target: '    passed: !timedOut && exitCode === 0,',
    replacement: '    passed: timedOut || exitCode === 0,',
  },
  {
    id: 'V06.1',
    file: 'coordinator/run.js',
    description: 'Disable handledRequestIds deduplication in readUnhandledRequests',
    target: "        (req) => typeof req.requestId === 'string' && !handledRequestIds.has(req.requestId),",
    replacement: "        (req) => typeof req.requestId === 'string',",
  },
  {
    id: 'V06.2',
    file: 'coordinator/run.js',
    description: 'Ignore payload.attempt mismatch in matchesMessage',
    target: '        (payload.attempt === undefined || payload.attempt === st.attempt) &&',
    replacement: '        true &&',
  },
  {
    id: 'V06.3',
    file: 'coordinator/run.js',
    description: 'Disable pending question messageId check in handleReply',
    target: '        requestedMessageId !== st.question.messageId',
    replacement: '        false',
  },
  {
    id: 'V06.4',
    file: 'coordinator/run.js',
    description: 'Allow reject to apply after step already transitioned out of awaiting_acceptance',
    target: "        if (req.action === 'reject') {\n          const st = validateStepAction(req);\n          if (!st) {\n            continue;\n          }\n          if (st.status !== 'awaiting_acceptance') {",
    replacement: "        if (req.action === 'reject') {\n          const st = validateStepAction(req);\n          if (!st) {\n            continue;\n          }\n          if (false && st.status !== 'awaiting_acceptance') {",
  },
  {
    id: 'V06.5',
    file: 'coordinator/run.js',
    description: 'Allow skip on running step even when worker stop is not proven',
    target: '            if (proof.ended || stopProven(stopResult, st.dispatchId)) {',
    replacement: '            if (true || proof.ended || stopProven(stopResult, st.dispatchId)) {',
  },
];

function resolveTlaJar() {
  const candidate = process.env.TLA2TOOLS_JAR
    ? path.resolve(process.env.TLA2TOOLS_JAR)
    : path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar');
  if (!fs.existsSync(candidate)) {
    throw new Error(`tla2tools.jar not found at ${candidate} (set TLA2TOOLS_JAR or install at ~/.pi/tmp/tla-v1.7.4/tla2tools.jar).`);
  }
  return candidate;
}

function parseTlcStats(output) {
  const statesMatch = /(\d+)\s+states generated,\s+(\d+)\s+distinct states found,\s+(\d+)\s+states left on queue/i.exec(output);
  const depthMatch = /depth of the complete state graph search is\s+(\d+)/i.exec(output);
  const versionMatch = /TLC2 Version\s+([^\r\n]+)/i.exec(output);
  const passed = /Model checking completed\.\s+No error has been found\./i.test(output);
  return {
    passed,
    tlcVersion: versionMatch ? versionMatch[1].trim() : null,
    statesGenerated: statesMatch ? Number(statesMatch[1]) : null,
    distinctStates: statesMatch ? Number(statesMatch[2]) : null,
    statesLeft: statesMatch ? Number(statesMatch[3]) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
  };
}

function runTlcModel(jar, name, scratchRoot) {
  const specPath = path.join(MODEL_DIR, `${name}.tla`);
  const cfgPath = path.join(MODEL_DIR, `${name}.cfg`);
  const metaDir = path.join(scratchRoot, `tlc-meta-${name}`);
  fs.mkdirSync(metaDir, { recursive: true });
  let output = '';
  let exitCode = 0;
  try {
    output = execFileSync(
      'java',
      ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', 'auto', '-metadir', metaDir, '-config', cfgPath, specPath],
      { encoding: 'utf8', cwd: MODEL_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    exitCode = typeof error.status === 'number' ? error.status : 1;
    output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  }
  const stats = parseTlcStats(output);
  if (exitCode !== 0 || !stats.passed) {
    throw new Error(`TLC failed for ${name} (exitCode=${exitCode}):\n${output.slice(-2000)}`);
  }
  return { model: name, exitCode, ...stats };
}

function runHarness(srcRoot, target, scratchRoot) {
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(
      process.execPath,
      [HARNESS_SCRIPT, '--src-root', srcRoot, '--target', target, '--scratch', scratchRoot, '--fake-orca', FAKE_ORCA_SCRIPT],
      { encoding: 'utf8', cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    exitCode = typeof error.status === 'number' ? error.status : 1;
    stdout = String(error.stdout ?? '');
    stderr = String(error.stderr ?? '');
  }
  return { exitCode, stdout, stderr };
}

function parseLastJsonLine(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      return JSON.parse(lines[i]);
    }
  }
  throw new Error(`No JSON output line found:\n${text.slice(-500)}`);
}

function copyDirRecursive(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const srcPath = path.join(fromDir, entry.name);
    const dstPath = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function isSyntaxOrImportError(stderr) {
  return /\b(SyntaxError|ERR_MODULE_NOT_FOUND|ERR_INVALID_MODULE|ReferenceError)\b/.test(stderr);
}

function runMutationProof(mutation, scratchRoot) {
  const mutDir = path.join(scratchRoot, `mut-${mutation.id}`);
  const mutSrc = path.join(mutDir, 'src');
  copyDirRecursive(SRC_DIR, mutSrc);
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  if (fs.existsSync(pkgPath)) {
    fs.copyFileSync(pkgPath, path.join(mutDir, 'package.json'));
  }

  const targetFile = path.join(mutSrc, mutation.file);
  const original = fs.readFileSync(targetFile, 'utf8');
  const norm = original.replace(/\r\n/g, '\n');
  const count = norm.split(mutation.target).length - 1;
  if (count !== 1) {
    throw new Error(`Mutation ${mutation.id} target in ${mutation.file} matched ${count} times (expected 1).`);
  }
  const mutated = norm.replace(mutation.target, mutation.replacement);
  fs.writeFileSync(targetFile, mutated, 'utf8');

  const res = runHarness(mutSrc, mutation.id, scratchRoot);
  const expectedMarker = mutation.expectedMarker ?? `PROPERTY_VIOLATION:${mutation.id}:`;
  const caught = res.exitCode !== 0 && res.stderr.includes(expectedMarker) && !isSyntaxOrImportError(res.stderr);
  const summaryLine = res.stderr.split(/\r?\n/).find((l) => l.includes(expectedMarker)) ?? res.stderr.trim().split(/\r?\n/)[0] ?? '';

  try {
    fs.rmSync(mutDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Cleaned in finally.
  }

  return {
    id: mutation.id,
    ...(mutation.name ? { name: mutation.name } : {}),
    file: `src/${mutation.file}`,
    description: mutation.description,
    exitCode: res.exitCode,
    caught,
    marker: caught ? expectedMarker : null,
    evidence: summaryLine.slice(0, 240),
  };
}

function getJavaVersion() {
  const res = spawnSync('java', ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const text = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
  return text.split(/\r?\n/)[0] || 'unknown';
}

function main() {
  if (!fs.existsSync(FAKE_ORCA_SCRIPT)) {
    throw new Error(`Fake Orca script missing: ${FAKE_ORCA_SCRIPT}`);
  }
  const jar = resolveTlaJar();
  const runTag = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const scratchRoot = path.join(os.homedir(), '.pi', 'tmp', `verify-gate-control-${runTag}`);
  fs.mkdirSync(scratchRoot, { recursive: true });

  try {
    const tlcModels = [
      runTlcModel(jar, 'GateLifecycle', scratchRoot),
      runTlcModel(jar, 'ControlRace', scratchRoot),
    ];

    const baselineRes = runHarness(SRC_DIR, 'all', scratchRoot);
    if (baselineRes.exitCode !== 0) {
      throw new Error(`Baseline JS verification failed (exitCode=${baselineRes.exitCode}):\n${baselineRes.stderr}`);
    }
    const baselineJson = parseLastJsonLine(baselineRes.stdout);

    const findingsRes = runHarness(SRC_DIR, 'findings', scratchRoot);
    if (findingsRes.exitCode !== 0) {
      throw new Error(`Findings probe failed (exitCode=${findingsRes.exitCode}):\n${findingsRes.stderr}`);
    }
    const findingsJson = parseLastJsonLine(findingsRes.stdout);
    const findings = findingsJson.findings;
    const timeoutProbe = execFileSync(process.execPath, [
      path.join(MODEL_DIR, 'windows-timeout.mjs'), path.join(SRC_DIR, 'gate/runner.js'),
    ], { encoding: 'utf8', timeout: 6000 });
    if (timeoutProbe === 'early') {
      findings.push({
        id: 'FINDING-06',
        property: 'V05.6',
        severity: 'low',
        kind: 'baseline_finding',
        location: 'src/gate/runner.js',
        summary: 'Windows timeout returns before taskkill completes.',
        counterexample: 'The gate closes before delayed taskkill completion and runGate returns early.',
        harm: 'Gate descendants may still be running during subsequent work.',
      });
    } else if (timeoutProbe !== 'awaited') {
      throw new Error('Missing Windows timeout probe verdict');
    }

    const mutationResults = [];
    if (PROOF_MODE) {
      for (const mutation of MUTATIONS) {
        const proof = runMutationProof(mutation, scratchRoot);
        mutationResults.push(proof);
        if (!proof.caught) {
          throw new Error(`Missed mutation proof for ${mutation.id}: exitCode=${proof.exitCode}, evidence=${proof.evidence}`);
        }
      }
      // Recheck baseline after all mutation proofs
      const recheck = runHarness(SRC_DIR, 'all', scratchRoot);
      if (recheck.exitCode !== 0) {
        throw new Error(`Baseline recheck failed after proofs (exitCode=${recheck.exitCode}):\n${recheck.stderr}`);
      }
    }

    const properties = {};
    for (const id of PROPERTIES) {
      if (!baselineJson.results?.[id]?.ok) {
        throw new Error(`Missing baseline evidence for property ${id}.`);
      }
      properties[id] = {
        status: 'passed',
        baseline: baselineJson.results[id].detail,
        mutationCaught: PROOF_MODE
          ? mutationResults.filter((m) => m.id === id).length > 0 && mutationResults.filter((m) => m.id === id).every((m) => m.caught)
          : null,
      };
    }

    const summary = {
      group: 'gate-control',
      syncCommit: '0f033a89e3ff762e7c7c316336a5683c7dffbf67',
      mode: PROOF_MODE ? 'proof' : 'baseline',
      versions: {
        node: process.version,
        java: getJavaVersion(),
        tlc: tlcModels[0].tlcVersion,
      },
      tlcModels,
      properties,
      mutations: mutationResults,
      findings,
      status: 'passed',
    };

    console.log(JSON.stringify(summary));
  } finally {
    try {
      fs.rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) {
      console.error(`Warning: failed to remove scratch ${scratchRoot}: ${error.message}`);
    }
  }
}

try {
  main();
} catch (error) {
  const failure = {
    group: 'gate-control',
    syncCommit: '0f033a89e3ff762e7c7c316336a5683c7dffbf67',
    mode: PROOF_MODE ? 'proof' : 'baseline',
    properties: {},
    mutations: [],
    findings: [],
    status: 'failed',
    error: error?.message ?? String(error),
  };
  console.error(error?.stack ?? String(error));
  console.log(JSON.stringify(failure));
  process.exitCode = 1;
}
