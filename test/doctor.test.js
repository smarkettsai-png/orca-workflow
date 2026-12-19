import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

const BIN_PATH = fileURLToPath(new URL('../bin/orca-workflow.js', import.meta.url));
const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.once('close', (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

test('CLI --version prints package.json version', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    const res = await runCli(['--version'], { cwd: temp.home, env: temp.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), pkg.version);
    assert.equal(res.stderr, '');
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('doctor --json reports ok when antigravity is installed', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed', '--environment', 'local', '--worktree', 'current', '--json'],
        stdout: JSON.stringify({
          id: 'req-1',
          ok: true,
          result: {
            agents: [
              { id: 'claude', name: 'Claude', default: false },
              { id: 'antigravity', name: 'Antigravity', default: false },
              { id: 'pi', name: 'Pi', default: true },
            ],
          },
          _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
        }),
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const res = await runCli(['doctor', '--json'], { cwd: temp.home, env: fake.env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');

    const payload = JSON.parse(res.stdout);
    assert.deepEqual(payload, {
      schemaVersion: 1,
      ok: true,
      data: {
        orcaVersion: '1.4.313',
        agent: 'antigravity',
        installed: true,
        missing: [],
        hints: [],
      },
      error: null,
    });

    const calls = fake.readCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, [
      'agent',
      'installed',
      '--environment',
      'local',
      '--worktree',
      'current',
      '--json',
    ]);
    assert.deepEqual(fs.readdirSync(temp.home), []);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('doctor --json matches agent id only when name differs from id', async () => {
  const temp = makeTempHome();
  const fakeMatchById = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed', '--environment', 'local', '--worktree', 'current', '--json'],
        stdout: JSON.stringify({
          id: 'req-id-match',
          ok: true,
          result: {
            agents: [
              { id: 'antigravity', name: 'Display Label Only', default: false },
            ],
          },
          _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
        }),
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const fakeNameOnly = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed', '--environment', 'local', '--worktree', 'current', '--json'],
        stdout: JSON.stringify({
          id: 'req-name-only',
          ok: true,
          result: {
            agents: [
              { id: 'other-cli', name: 'antigravity', default: false },
            ],
          },
          _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
        }),
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const okRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: fakeMatchById.env });
    assert.equal(okRes.exitCode, 0);
    const okPayload = JSON.parse(okRes.stdout);
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.data.installed, true);

    const missRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: fakeNameOnly.env });
    assert.equal(missRes.exitCode, 3);
    const missPayload = JSON.parse(missRes.stdout);
    assert.equal(missPayload.ok, false);
    assert.equal(missPayload.data.installed, false);
    assert.deepEqual(missPayload.data.missing, ['antigravity']);
    assert.equal(missPayload.error.code, 'AGENT_NOT_INSTALLED');

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fakeMatchById.cleanup();
    fakeNameOnly.cleanup();
    temp.cleanup();
  }
});

test('doctor --json reports exit 3 when antigravity is not installed', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed', '--environment', 'local', '--worktree', 'current', '--json'],
        stdout: JSON.stringify({
          id: 'req-2',
          ok: true,
          result: {
            agents: [
              { id: 'claude', name: 'Claude', default: false },
              { id: 'pi', name: 'Pi', default: true },
            ],
          },
          _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
        }),
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const res = await runCli(['doctor', '--json'], { cwd: temp.home, env: fake.env });
    assert.equal(res.exitCode, 3);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, false);
    assert.equal(payload.data.orcaVersion, '1.4.313');
    assert.equal(payload.data.agent, 'antigravity');
    assert.equal(payload.data.installed, false);
    assert.deepEqual(payload.data.missing, ['antigravity']);
    assert.equal(payload.error.code, 'AGENT_NOT_INSTALLED');
    assert.ok(payload.data.hints.length > 0);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('doctor --json reports exit 3 with fix hint when orca fails', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [{ match: ['--version'], stderr: 'orca runtime crashed\n', exitCode: 1 }],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const res = await runCli(['doctor', '--json'], { cwd: temp.home, env: fake.env });
    assert.equal(res.exitCode, 3);
    assert.match(res.stderr, /orca runtime crashed/);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, false);
    assert.equal(payload.data.orcaVersion, null);
    assert.equal(payload.data.installed, false);
    assert.deepEqual(payload.data.missing, ['orca']);
    assert.equal(payload.error.code, 'ORCA_UNAVAILABLE');
    assert.match(payload.error.message, /ORCA_CLI_COMMAND|ORCA_WORKFLOW_ORCA_ARGV/);
    assert.equal(fake.readCalls().length, 1);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('doctor --json reports exit 3 when orca agent check fails or returns invalid JSON', async () => {
  const temp = makeTempHome();
  const fakeFail = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed'],
        stderr: 'service unavailable\n',
        exitCode: 1,
      },
    ],
    { env: temp.env },
  );
  const fakeBadJson = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      {
        match: ['agent', 'installed'],
        stdout: 'not json',
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const failRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: fakeFail.env });
    assert.equal(failRes.exitCode, 3);
    const failPayload = JSON.parse(failRes.stdout);
    assert.equal(failPayload.error.code, 'ORCA_CHECK_FAILED');
    assert.equal(failPayload.data.orcaVersion, '1.4.313');
    assert.deepEqual(failPayload.data.missing, ['orca']);
    assert.match(failRes.stderr, /service unavailable/);

    const badRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: fakeBadJson.env });
    assert.equal(badRes.exitCode, 3);
    const badPayload = JSON.parse(badRes.stdout);
    assert.equal(badPayload.error.code, 'ORCA_INVALID_OUTPUT');
    assert.deepEqual(badPayload.data.missing, ['orca']);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fakeFail.cleanup();
    fakeBadJson.cleanup();
    temp.cleanup();
  }
});

test('doctor --json rejects unverified Orca JSON shapes with ORCA_INVALID_OUTPUT', async () => {
  const temp = makeTempHome();
  const badShapes = [
    [{ id: 'antigravity', name: 'Antigravity', default: false }],
    { agents: [{ id: 'antigravity', name: 'Antigravity', default: false }] },
    { installed: ['antigravity'] },
    { data: { agents: [{ id: 'antigravity', name: 'Antigravity', default: false }] } },
    { ok: true, result: { agents: [{ name: 'antigravity', default: false }] } },
  ];
  const before = snapshotRepo();

  try {
    for (const shape of badShapes) {
      const fake = makeFakeOrca(
        [
          { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
          {
            match: ['agent', 'installed'],
            stdout: JSON.stringify(shape),
            exitCode: 0,
          },
        ],
        { env: temp.env },
      );
      try {
        const res = await runCli(['doctor', '--json'], { cwd: temp.home, env: fake.env });
        assert.equal(res.exitCode, 3);
        const payload = JSON.parse(res.stdout);
        assert.equal(payload.ok, false);
        assert.equal(payload.error.code, 'ORCA_INVALID_OUTPUT');
        assert.deepEqual(payload.data.missing, ['orca']);
      } finally {
        fake.cleanup();
      }
    }
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('doctor --json reports exit 3 when orca executable is missing and exit 2 on invalid argv JSON', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const missingEnv = {
      ...temp.env,
      ORCA_WORKFLOW_ORCA_ARGV: JSON.stringify([path.join(temp.home, 'missing-orca')]),
    };
    const missingRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: missingEnv });
    assert.equal(missingRes.exitCode, 3);
    const missingPayload = JSON.parse(missingRes.stdout);
    assert.equal(missingPayload.error.code, 'ORCA_UNAVAILABLE');
    assert.deepEqual(missingPayload.data.missing, ['orca']);

    const badArgvEnv = {
      ...temp.env,
      ORCA_WORKFLOW_ORCA_ARGV: '[not-json',
    };
    const badArgvRes = await runCli(['doctor', '--json'], { cwd: temp.home, env: badArgvEnv });
    assert.equal(badArgvRes.exitCode, 2);
    const badArgvPayload = JSON.parse(badArgvRes.stdout);
    assert.equal(badArgvPayload.error.code, 'INVALID_ORCA_ARGV');
    assert.match(badArgvRes.stderr, /ORCA_WORKFLOW_ORCA_ARGV/);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('unknown command exits 2 with JSON error on stdout and diagnostic on stderr', async () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const res = await runCli(['does-not-exist', '--json'], {
      cwd: temp.home,
      env: temp.env,
    });
    assert.equal(res.exitCode, 2);
    assert.match(res.stderr, /Unknown command/);
    assert.deepEqual(JSON.parse(res.stdout), {
      schemaVersion: 1,
      ok: false,
      data: null,
      error: {
        code: 'UNKNOWN_COMMAND',
        message: 'Unknown command: does-not-exist',
      },
    });
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
