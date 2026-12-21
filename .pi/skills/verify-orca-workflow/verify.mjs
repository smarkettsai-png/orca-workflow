import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CROSS_GROUP_IDS, runCrossGroupInteractions } from './interactions.mjs';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SKILL_DIR, '..', '..', '..');
const SYNC_COMMIT = 'a88ea38bd56e2e12603a437610cfd7d25d053d94';

const EXPECTED_GROUP_COUNTS = {
  V01: 5,
  V02: 5,
  V03: 6,
  V04: 6,
  V05: 6,
  V06: 5,
  V07: 4,
  V08: 3,
};

const EXPECTED_PROPERTY_IDS = Object.entries(EXPECTED_GROUP_COUNTS).flatMap(([group, count]) =>
  Array.from({ length: count }, (_, idx) => `${group}.${idx + 1}`),
);

const SUITES = [
  { name: 'lifecycle-scheduler', expectedGroups: ['V01', 'V02'], models: ['LifecycleControl', 'SchedulerDag'] },
  { name: 'lock-worker', expectedGroups: ['V03', 'V04'], models: ['V03WriteLock', 'V04WindowLifecycle'] },
  { name: 'gate-control', expectedGroups: ['V05', 'V06'], models: ['GateLifecycle', 'ControlRace'] },
  { name: 'recovery-delivery', expectedGroups: ['V07', 'V08'], models: ['Recovery', 'Delivery'] },
];

const COVERED_FILES = [
  'src/accept/validate.js',
  'src/control/index.js',
  'src/coordinator/run.js',
  'src/coordinator/submit.js',
  'src/coordinator/takeover.js',
  'src/coordinator/window.js',
  'src/gate/runner.js',
  'src/pi/delivery.js',
  'src/pi/extension.js',
  'src/plan/paths.js',
  'src/plan/validate.js',
  'src/scheduler/schedule.js',
  'src/store/files.js',
  'src/store/mutex.js',
  'src/store/store.js',
  'src/store/write-lock.js',
];

const BUILD_OR_SYNTAX_ERROR_RE = /\b(SyntaxError|ERR_MODULE_NOT_FOUND|ERR_INVALID_MODULE|ReferenceError|Cannot find module)\b/;

function parseArgs(argv) {
  let proof = false;
  for (const arg of argv) {
    if (arg === '--proof') {
      proof = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg} (supported: --proof)`);
    }
  }
  return { proof };
}

function resolveTlaJar() {
  const fromEnv = process.env.TLA2TOOLS_JAR;
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar');
}

function parseLastJsonLine(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      return JSON.parse(lines[i]);
    }
  }
  throw new Error(`No JSON summary line found in stdout tail: ${String(stdout ?? '').slice(-400)}`);
}

function checkToolchain() {
  const errors = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22) {
    errors.push(`Node >= 22 required, got ${process.version}`);
  }

  const javaRes = spawnSync('java', ['-version'], { encoding: 'utf8' });
  const javaLine = `${javaRes.stderr ?? ''}\n${javaRes.stdout ?? ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? 'missing';
  const javaMatch = javaLine.match(/version "(\d+)/);
  const javaMajor = javaMatch ? Number(javaMatch[1]) : 0;
  if (javaRes.status !== 0 || javaMajor < 17) {
    errors.push(`Java 17+ required, got: ${javaLine}`);
  }

  const jarPath = resolveTlaJar();
  let tlcLine = 'missing';
  if (!fs.existsSync(jarPath)) {
    errors.push(`tla2tools.jar not found at ${jarPath} (set TLA2TOOLS_JAR or install under ~/.pi/tmp/tla-v1.7.4/tla2tools.jar)`);
  } else {
    const tlcRes = spawnSync('java', ['-cp', jarPath, 'tlc2.TLC', '-h'], { encoding: 'utf8', timeout: 20000 });
    tlcLine = `${tlcRes.stdout ?? ''}\n${tlcRes.stderr ?? ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.includes('Version')) ?? 'unknown';
    if (!tlcLine.includes('2.19')) {
      errors.push(`Expected TLC 2.19, got: ${tlcLine}`);
    }
  }

  return {
    ok: errors.length === 0,
    versions: { node: process.version, java: javaLine, tlc: tlcLine, jarPath },
    errors,
  };
}

function checkSkillIntegrity() {
  const errors = [];
  const requiredDocs = ['SKILL.md', 'coverage.md', 'interactions.md', 'EVIDENCE.md', 'interactions.mjs', 'verify.mjs'];
  for (const name of requiredDocs) {
    const full = path.join(SKILL_DIR, name);
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      errors.push(`Missing or empty skill file: ${name}`);
    }
  }

  const skillPath = path.join(SKILL_DIR, 'SKILL.md');
  let frontmatterOk = false;
  if (fs.existsSync(skillPath)) {
    const text = fs.readFileSync(skillPath, 'utf8');
    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    if (!fmMatch) {
      errors.push('SKILL.md missing valid YAML frontmatter block');
    } else {
      const fm = fmMatch[1];
      const nameMatch = fm.match(/^name:\s*(.+)$/m);
      const descMatch = fm.match(/^description:\s*(.+)$/m);
      const nameVal = nameMatch ? nameMatch[1].trim().replace(/^['"]|['"]$/g, '') : '';
      const descVal = descMatch ? descMatch[1].trim() : '';
      if (nameVal !== 'verify-orca-workflow') {
        errors.push(`SKILL.md frontmatter name must be "verify-orca-workflow", got "${nameVal}"`);
      }
      if (descVal.length < 20) {
        errors.push('SKILL.md frontmatter description missing or too short');
      }
      frontmatterOk = nameVal === 'verify-orca-workflow' && descVal.length >= 20;
    }
  }

  const covPath = path.join(SKILL_DIR, 'coverage.md');
  if (fs.existsSync(covPath)) {
    const cov = fs.readFileSync(covPath, 'utf8');
    if (!cov.includes(SYNC_COMMIT)) {
      errors.push(`coverage.md does not record sync commit ${SYNC_COMMIT}`);
    }
    const missingIds = EXPECTED_PROPERTY_IDS.filter((id) => !cov.includes(id));
    if (missingIds.length > 0) {
      errors.push(`coverage.md missing property IDs: ${missingIds.join(', ')}`);
    }
  }

  const intPath = path.join(SKILL_DIR, 'interactions.md');
  let pairsCovered = 0;
  if (fs.existsSync(intPath)) {
    const intDoc = fs.readFileSync(intPath, 'utf8');
    const missingPairs = [];
    for (let i = 1; i <= 8; i += 1) {
      for (let j = i + 1; j <= 8; j += 1) {
        const g1 = `V0${i}`;
        const g2 = `V0${j}`;
        const re = new RegExp(`${g1}\\s*[×x]\\s*${g2}`);
        if (re.test(intDoc)) {
          pairsCovered += 1;
        } else {
          missingPairs.push(`${g1}×${g2}`);
        }
      }
    }
    if (missingPairs.length > 0) {
      errors.push(`interactions.md missing group pairs: ${missingPairs.join(', ')}`);
    }
    const missingNamed = CROSS_GROUP_IDS.filter((id) => !intDoc.includes(id));
    if (missingNamed.length > 0) {
      errors.push(`interactions.md missing named interleaving IDs: ${missingNamed.join(', ')}`);
    }
  }

  let modelsFound = 0;
  for (const suite of SUITES) {
    for (const model of suite.models) {
      const tlaPath = path.join(SKILL_DIR, 'models', suite.name, `${model}.tla`);
      const cfgPath = path.join(SKILL_DIR, 'models', suite.name, `${model}.cfg`);
      if (!fs.existsSync(tlaPath) || !fs.existsSync(cfgPath)) {
        errors.push(`Missing TLA+/cfg pair: models/${suite.name}/${model}.{tla,cfg}`);
        continue;
      }
      const tla = fs.readFileSync(tlaPath, 'utf8');
      const cfg = fs.readFileSync(cfgPath, 'utf8');
      if (!new RegExp(`----+\\s*MODULE\\s+${model}\\s*----+`).test(tla)) {
        errors.push(`Invalid MODULE header in models/${suite.name}/${model}.tla`);
      }
      if (!/\bSPECIFICATION\b/.test(cfg) || !/\bINVARIANT[S]?\b/.test(cfg)) {
        errors.push(`Incomplete cfg (needs SPECIFICATION and INVARIANT) in models/${suite.name}/${model}.cfg`);
      }
      modelsFound += 1;
    }
  }

  return {
    ok: errors.length === 0,
    frontmatterOk,
    modelsFound,
    pairsCovered,
    errors,
  };
}

function checkSyncStatus() {
  const errors = [];
  const headRes = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const head = headRes.status === 0 ? headRes.stdout.trim() : null;

  const commitCheck = spawnSync('git', ['cat-file', '-e', `${SYNC_COMMIT}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (commitCheck.status !== 0) {
    errors.push(`SYNC_COMMIT ${SYNC_COMMIT} not found in git repository`);
    return { ok: false, syncCommit: SYNC_COMMIT, head, driftedFiles: [], uncommittedFiles: [], errors };
  }

  const diffRes = spawnSync('git', ['diff', '--name-only', SYNC_COMMIT, '--', ...COVERED_FILES], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const driftedFiles = diffRes.status === 0
    ? diffRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  if (diffRes.status !== 0) {
    errors.push(`git diff against SYNC_COMMIT failed: ${diffRes.stderr}`);
  }

  const statusRes = spawnSync('git', ['status', '--porcelain', '--', ...COVERED_FILES], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const uncommittedFiles = statusRes.status === 0
    ? statusRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  if (statusRes.status !== 0) {
    errors.push(`git status on covered files failed: ${statusRes.stderr}`);
  }

  if (driftedFiles.length > 0 || uncommittedFiles.length > 0) {
    errors.push(
      `STALE_SYNC: covered files changed since ${SYNC_COMMIT} (drifted=${JSON.stringify(driftedFiles)}, uncommitted=${JSON.stringify(uncommittedFiles)}). Review and re-verify before updating SYNC_COMMIT.`,
    );
  }

  return {
    ok: errors.length === 0,
    syncCommit: SYNC_COMMIT,
    head,
    coveredFileCount: COVERED_FILES.length,
    driftedFiles,
    uncommittedFiles,
    errors,
  };
}

function normalizeSuiteProperties(suiteName, json) {
  const out = {};
  const raw = json.properties;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = item?.id;
      if (!id) continue;
      out[id] = item.status ?? 'unknown';
    }
  } else if (raw && typeof raw === 'object') {
    for (const [id, val] of Object.entries(raw)) {
      if (typeof val === 'string') {
        out[id] = val;
      } else if (val && typeof val === 'object') {
        out[id] = val.status ?? (val.ok === true ? 'passed' : 'unknown');
      }
    }
  }
  return out;
}

function validateSuiteTlc(suiteName, json, errors) {
  const recorded = [];
  if (suiteName === 'lifecycle-scheduler') {
    for (const entry of json.tlc ?? []) {
      const ok = entry.ok === true && entry.deadlock === false && entry.statesGenerated > 0 && entry.distinctStates > 0;
      recorded.push({
        model: entry.model,
        ok,
        generated: entry.statesGenerated,
        distinct: entry.distinctStates,
        depth: entry.depth,
        deadlock: entry.deadlock,
        exitCode: entry.exitCode,
      });
      if (!ok) errors.push(`${suiteName}: TLC check failed or empty for ${entry.model}`);
    }
  } else if (suiteName === 'lock-worker') {
    for (const entry of json.tlc ?? []) {
      const generated = entry.statesGenerated ?? entry.generated ?? 0;
      const distinct = entry.distinctStates ?? entry.distinct ?? 0;
      const ok = entry.ok === true && entry.deadlock === false && generated > 0 && distinct > 0;
      recorded.push({
        model: entry.module ?? entry.model,
        ok,
        generated,
        distinct,
        depth: entry.depth,
        deadlock: entry.deadlock,
        exitCode: entry.exitCode,
      });
      if (!ok) errors.push(`${suiteName}: TLC check failed or empty for ${entry.module ?? entry.model}`);
    }
  } else if (suiteName === 'gate-control') {
    for (const entry of json.tlcModels ?? []) {
      const generated = entry.statesGenerated ?? entry.generated ?? 0;
      const distinct = entry.distinctStates ?? entry.distinct ?? 0;
      const ok = (entry.ok === true || entry.exitCode === 0) && entry.deadlock !== true && generated > 0 && distinct > 0;
      recorded.push({
        model: entry.model ?? entry.module,
        ok,
        generated,
        distinct,
        depth: entry.depth,
        deadlock: entry.deadlock ?? false,
        exitCode: entry.exitCode,
      });
      if (!ok) errors.push(`${suiteName}: TLC check failed or empty for ${entry.model ?? entry.module}`);
    }
  } else if (suiteName === 'recovery-delivery') {
    const tlc = json.tlc ?? {};
    for (const key of ['Recovery', 'Delivery']) {
      const entry = tlc[key];
      if (!entry) {
        errors.push(`recovery-delivery: missing TLC result for ${key}`);
        continue;
      }
      const generated = entry.generated ?? 0;
      const distinct = entry.distinct ?? 0;
      const ok = entry.exitCode === 0 && generated > 0 && distinct > 0;
      recorded.push({
        model: key,
        ok,
        generated,
        distinct,
        depth: entry.depth,
        deadlock: false,
        exitCode: entry.exitCode,
        ...(entry.violatedInvariant ? { violatedInvariant: entry.violatedInvariant } : {}),
      });
      if (!ok) errors.push(`recovery-delivery: TLC check failed for ${key} (exit=${entry.exitCode}, violated=${entry.violatedInvariant ?? 'none'})`);
    }
  }
  return recorded;
}

function validateSuiteMutations(suiteName, json, errors) {
  const muts = Array.isArray(json.mutations) ? json.mutations : [];
  const caughtIds = new Set();
  const falsePositives = [];

  for (const m of muts) {
    const propId = m.propertyId ?? m.property ?? m.id;
    const isCaught = m.status === 'caught' || m.status === 'killed' || m.caught === true;
    const evidenceText = [m.assertionMessage, m.detail, m.evidence, m.error, m.reason]
      .filter(Boolean)
      .join(' | ');
    if (!isCaught) {
      errors.push(`${suiteName}: mutation missed for ${propId} (${evidenceText || 'no detail'})`);
      continue;
    }
    if (!evidenceText.trim()) {
      errors.push(`${suiteName}: mutation for ${propId} lacks assertion evidence`);
      continue;
    }
    if (BUILD_OR_SYNTAX_ERROR_RE.test(evidenceText)) {
      falsePositives.push({ suite: suiteName, propertyId: propId, evidence: evidenceText });
      errors.push(`${suiteName}: mutation for ${propId} hit syntax/import error instead of property assertion: ${evidenceText}`);
      continue;
    }
    caughtIds.add(propId);
  }
  return { caughtIds: [...caughtIds], falsePositives };
}

function runSuite(suite, proofMode) {
  const scriptPath = path.join(SKILL_DIR, 'models', suite.name, 'check.mjs');
  const args = [scriptPath, ...(proofMode ? ['--proof'] : [])];
  const start = Date.now();
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 240000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - start;
  const errors = [];

  if (res.error) {
    errors.push(`${suite.name}: spawn error ${res.error.message}`);
    return { suite: suite.name, ok: false, elapsedMs, errors, tlc: [], properties: {}, mutations: [], falsePositives: [], findings: [] };
  }

  let json;
  try {
    json = parseLastJsonLine(res.stdout);
  } catch (err) {
    errors.push(`${suite.name}: exit=${res.status}, ${err.message}`);
    return { suite: suite.name, ok: false, elapsedMs, errors, tlc: [], properties: {}, mutations: [], falsePositives: [], findings: [] };
  }

  if (res.status !== 0) {
    errors.push(`${suite.name}: check.mjs exited with ${res.status} (${json.error ?? json.status})`);
  }
  if (json.syncCommit !== SYNC_COMMIT) {
    errors.push(`${suite.name}: syncCommit mismatch (got ${json.syncCommit}, expected ${SYNC_COMMIT})`);
  }
  if (!['passed', 'passed_with_findings'].includes(json.status)) {
    errors.push(`${suite.name}: invalid status "${json.status}"`);
  }

  const tlc = validateSuiteTlc(suite.name, json, errors);
  const properties = normalizeSuiteProperties(suite.name, json);

  if (proofMode && Array.isArray(json.recheck)) {
    const failedRecheck = json.recheck.filter((p) => p.status !== 'passed');
    if (failedRecheck.length > 0) {
      errors.push(`${suite.name}: baseline recheck failed for ${failedRecheck.map((p) => p.id).join(', ')}`);
    }
  }

  let mutations = [];
  let falsePositives = [];
  if (proofMode) {
    const mutRes = validateSuiteMutations(suite.name, json, errors);
    mutations = mutRes.caughtIds;
    falsePositives = mutRes.falsePositives;
  }

  const findings = Array.isArray(json.findings) ? json.findings : [];
  return {
    suite: suite.name,
    ok: errors.length === 0,
    status: json.status,
    elapsedMs,
    errors,
    tlc,
    properties,
    mutations,
    falsePositives,
    findings,
  };
}

function deduplicateFindings(allFindings) {
  const seen = new Set();
  const out = [];
  for (const f of allFindings) {
    const key = `${f.id ?? ''}|${f.property ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

async function main() {
  const { proof } = parseArgs(process.argv.slice(2));
  const errors = [];

  const toolchain = checkToolchain();
  errors.push(...toolchain.errors);

  const skillIntegrity = checkSkillIntegrity();
  errors.push(...skillIntegrity.errors);

  const syncStatus = checkSyncStatus();
  errors.push(...syncStatus.errors);

  const suiteResults = [];
  const allProperties = new Map();
  const allCaughtMutations = new Set();
  const allFalsePositives = [];
  const allTlcModels = [];
  const rawFindings = [];

  if (toolchain.ok) {
    for (const suite of SUITES) {
      process.stderr.write(`[verify] running models/${suite.name}/check.mjs${proof ? ' --proof' : ''}...\n`);
      const r = runSuite(suite, proof);
      suiteResults.push({
        suite: r.suite,
        ok: r.ok,
        status: r.status,
        elapsedMs: r.elapsedMs,
        propertyCount: Object.keys(r.properties).length,
        mutationCount: r.mutations.length,
        findingCount: r.findings.length,
      });
      errors.push(...r.errors);
      allTlcModels.push(...r.tlc);
      allFalsePositives.push(...r.falsePositives);
      rawFindings.push(...r.findings);

      for (const [id, st] of Object.entries(r.properties)) {
        if (allProperties.has(id)) {
          errors.push(`Duplicate property ID across suites: ${id}`);
        }
        allProperties.set(id, st);
        if (!['passed', 'finding'].includes(st)) {
          errors.push(`Property ${id} in ${suite.name} has non-passing status: ${st}`);
        }
      }
      for (const id of r.mutations) {
        allCaughtMutations.add(id);
      }
    }
  }

  // Verify exact 40 distinct property IDs & counts (5,5,6,6,6,5,4,3)
  const propertyCounts = {};
  for (const [group, expected] of Object.entries(EXPECTED_GROUP_COUNTS)) {
    const actual = [...allProperties.keys()].filter((id) => id.startsWith(`${group}.`)).length;
    propertyCounts[group] = actual;
    if (actual !== expected) {
      errors.push(`Group ${group} property count mismatch: expected ${expected}, got ${actual}`);
    }
  }
  const missingProps = EXPECTED_PROPERTY_IDS.filter((id) => !allProperties.has(id));
  const extraProps = [...allProperties.keys()].filter((id) => !EXPECTED_PROPERTY_IDS.includes(id));
  if (missingProps.length > 0) errors.push(`Missing property IDs: ${missingProps.join(', ')}`);
  if (extraProps.length > 0) errors.push(`Unexpected property IDs: ${extraProps.join(', ')}`);

  if (proof) {
    const missingMuts = EXPECTED_PROPERTY_IDS.filter((id) => !allCaughtMutations.has(id));
    if (missingMuts.length > 0) {
      errors.push(`Missing caught semantic mutation proofs for: ${missingMuts.join(', ')}`);
    }
  }

  // Cross-group executable interleavings (all 12 named races)
  process.stderr.write('[verify] running 12 cross-group interleaving checks...\n');
  const crossGroup = await runCrossGroupInteractions();
  if (!crossGroup.ok) {
    const bad = crossGroup.results.filter((r) => r.status === 'failed');
    for (const b of bad) {
      errors.push(`Cross-group check failed: ${b.id}: ${b.error}`);
    }
    if (crossGroup.results.length !== CROSS_GROUP_IDS.length) {
      errors.push(`Cross-group check count mismatch: expected ${CROSS_GROUP_IDS.length}, got ${crossGroup.results.length}`);
    }
  }
  rawFindings.push(...crossGroup.findings);

  const findings = deduplicateFindings(rawFindings);
  const status = errors.length > 0 ? 'failed' : (findings.length > 0 ? 'passed_with_findings' : 'passed');

  const summary = {
    skill: 'verify-orca-workflow',
    syncCommit: SYNC_COMMIT,
    mode: proof ? 'proof' : 'baseline',
    versions: toolchain.versions,
    skillIntegrity,
    syncStatus,
    suites: suiteResults,
    tlcModels: allTlcModels,
    propertyCounts: { ...propertyCounts, total: allProperties.size },
    mutations: {
      required: proof ? EXPECTED_PROPERTY_IDS.length : 0,
      caught: allCaughtMutations.size,
      falsePositives: allFalsePositives,
    },
    crossGroup: {
      total: crossGroup.total,
      passed: crossGroup.passed,
      findingsCount: crossGroup.findingsCount,
      failedCount: crossGroup.failedCount,
      checks: crossGroup.results.map((r) => ({ id: r.id, label: r.label, groups: r.groups, status: r.status, detail: r.detail, ...(r.error ? { error: r.error } : {}) })),
    },
    findings,
    errors,
    status,
  };

  process.stderr.write(
    `[verify] status=${status} models=${allTlcModels.length} props=${allProperties.size}/40 ` +
    `mutations=${allCaughtMutations.size}/${proof ? 40 : 0} crossGroup=${crossGroup.results.length}/12 ` +
    `findings=${findings.length} errors=${errors.length}\n`,
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  process.exitCode = errors.length === 0 ? 0 : 1;
}

main().catch((err) => {
  const out = {
    skill: 'verify-orca-workflow',
    syncCommit: SYNC_COMMIT,
    status: 'failed',
    errors: [err?.message ?? String(err)],
  };
  process.stderr.write(`[verify] FATAL: ${err?.stack ?? err}\n`);
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = 1;
});
