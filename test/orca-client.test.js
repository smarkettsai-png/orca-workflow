import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ORCA_ERROR_CODES, OrcaError, createOrcaClient } from '../src/orca/client.js';
import { resolveOrcaArgv } from '../src/orca/command.js';
import { makeFakeOrca, makeTempHome, snapshotRepo } from './helpers/index.js';

const AGENTS_FIXTURE = {
  id: 'req-agents',
  ok: true,
  result: {
    agents: [
      { id: 'claude', name: 'Claude', default: false },
      { id: 'antigravity', name: 'Antigravity', default: false },
    ],
  },
  _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
};

const WORKER_START_FIXTURE = {
  ok: true,
  result: {
    dispatchId: 'ctx_d2f7c001c742',
    taskId: 'task_d02704d1cff4',
    runId: 'run_1bf0ab3d7f98',
    state: 'ready',
    agent: 'antigravity',
    mode: 'terminal',
    terminal: 'term_51274c20-0000-0000-0000-000000000000',
    workspace: 'ws_1::/tmp/workspace',
    keptOpen: true,
    next: "Orca wakes you when workers report; end your turn when you're done.",
  },
};

const CHECK_FIXTURE = {
  ok: true,
  result: {
    messages: [
      {
        id: 'msg_405c11899077',
        type: 'worker_done',
        from: 'term_51274c20-0000-0000-0000-000000000000',
        subject: 'Done',
        body: 'Completed task',
        followUp: 'Follow up text',
        payload: {
          taskId: 'task_d02704d1cff4',
          dispatchId: 'ctx_d2f7c001c742',
          outcome: 'succeeded',
          filesModified: ['a.js'],
        },
      },
    ],
  },
};

const SEND_FOLLOW_UP_FIXTURE = {
  ok: true,
  result: {
    delivery: 'follow_up',
    followUpOf: 'ctx_d2f7c001c742',
    dispatchId: 'ctx_de69d9254a34',
    taskId: 'task_02ed9f372321',
    runId: 'run_1bf0ab3d7f98',
    state: 'ready',
    terminal: 'term_51274c20-0000-0000-0000-000000000000',
    workspace: 'ws_1::/tmp/workspace',
    next: "Orca wakes you when workers report; end your turn when you're done.",
  },
};

const WORKER_SHOW_FIXTURE = {
  ok: true,
  result: {
    dispatchId: 'ctx_de69d9254a34',
    taskId: 'task_02ed9f372321',
    runId: 'run_1bf0ab3d7f98',
    followUpOf: 'ctx_d2f7c001c742',
    state: 'succeeded',
    stage: 'settled',
    liveness: 'exited',
    terminal: 'term_51274c20-e08e-4152-8854-276dce7cd1f0',
    terminalState: 'released',
    workspace:
      '5e6a3bec-c21d-42eb-9e74-412aa59a0503::C:/Users/smark/orca/workspaces/orca-workflow/w0-foundation',
    waitingOnHuman: 'unknown',
  },
};

const WORKER_RELEASE_RELEASED_FIXTURE = {
  ok: true,
  result: {
    dispatchId: 'ctx_de69d9254a34',
    state: 'released',
    processAction: 'closed_agent_terminal',
    archive: 'terminal [unavailable]',
  },
};

const WORKER_RELEASE_RETAINED_FIXTURE = {
  ok: true,
  result: {
    dispatchId: 'ctx_d2f7c001c742',
    state: 'retained',
    reason: 'ownership_transferred',
    processAction: 'none',
    archive: 'terminal [unavailable]',
  },
};

const ERROR_ENVELOPE_FIXTURE = {
  id: 'req-err',
  ok: false,
  error: {
    code: 'runtime_error',
    message: 'Orca runtime rejected request.',
  },
  _meta: { runtimeId: '00000000-0000-0000-0000-000000000000' },
};

test('client exposes only verified methods and omits unverified commands', () => {
  const temp = makeTempHome();
  try {
    const client = createOrcaClient({ argv: [process.execPath], env: temp.env });
    for (const expected of [
      'version',
      'installedAgents',
      'workerStart',
      'check',
      'send',
      'workerShow',
      'workerRelease',
    ]) {
      assert.equal(typeof client[expected], 'function');
    }
    for (const unverified of ['stop', 'takeover', 'history', 'focus', 'runCreate', 'run-create']) {
      assert.equal(client[unverified], undefined);
    }
  } finally {
    temp.cleanup();
  }
});

test('every method sends exact argv and parses verified Orca 1.4.313 outputs', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['--version'], stdout: '1.4.313\n', exitCode: 0 },
      { match: ['agent', 'installed'], stdout: AGENTS_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'worker-start'], stdout: WORKER_START_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: CHECK_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'send'], stdout: SEND_FOLLOW_UP_FIXTURE, exitCode: 0 },
      {
        match: ['orchestration', 'worker-show'],
        stdout: WORKER_SHOW_FIXTURE,
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-release'],
        stdout: WORKER_RELEASE_RELEASED_FIXTURE,
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-release'],
        stdout: WORKER_RELEASE_RETAINED_FIXTURE,
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });

    const trickySpecFile = path.join(temp.home, 'spec dir "quoted" \'single\' 中文.md');
    const trickyBodyFile = path.join(temp.home, 'body dir "quoted" \'single\' 中文.md');

    const version = await client.version();
    assert.equal(version, '1.4.313');

    const agents = await client.installedAgents();
    assert.deepEqual(agents, AGENTS_FIXTURE.result.agents);

    const startCurrent = await client.workerStart({
      agent: 'antigravity',
      specFile: trickySpecFile,
      worktree: 'current',
    });
    assert.deepEqual(startCurrent, WORKER_START_FIXTURE.result);

    const startChild = await client.workerStart({
      agent: 'antigravity',
      specFile: trickySpecFile,
      worktree: 'new-child',
      name: 'w1-child',
      run: 'run_1bf0ab3d7f98',
      keepOpen: true,
    });
    assert.deepEqual(startChild, WORKER_START_FIXTURE.result);

    const messagesArrayTypes = await client.check({
      run: 'run_1bf0ab3d7f98',
      terminal: 'term_coord',
      wait: true,
      types: ['worker_done', 'question'],
      timeoutMs: 5000,
    });
    assert.deepEqual(messagesArrayTypes, CHECK_FIXTURE.result.messages);

    const messagesStringType = await client.check({
      terminal: 'term_coord',
      types: 'escalation',
    });
    assert.deepEqual(messagesStringType, CHECK_FIXTURE.result.messages);

    const sendReceipt = await client.send({
      dispatch: 'ctx_d2f7c001c742',
      subject: 'Follow up "now"',
      bodyFile: trickyBodyFile,
    });
    assert.deepEqual(sendReceipt, SEND_FOLLOW_UP_FIXTURE.result);

    const showRecord = await client.workerShow({ dispatch: 'ctx_de69d9254a34' });
    assert.deepEqual(showRecord, WORKER_SHOW_FIXTURE.result);

    const released = await client.workerRelease({ dispatch: 'ctx_de69d9254a34' });
    assert.deepEqual(released, WORKER_RELEASE_RELEASED_FIXTURE.result);

    const retained = await client.workerRelease({ dispatch: 'ctx_d2f7c001c742' });
    assert.deepEqual(retained, WORKER_RELEASE_RETAINED_FIXTURE.result);

    const calls = fake.readCalls();
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ['--version'],
        ['agent', 'installed', '--environment', 'local', '--worktree', 'current', '--json'],
        [
          'orchestration',
          'worker-start',
          '--environment',
          'local',
          '--worktree',
          'current',
          '--agent',
          'antigravity',
          '--spec-file',
          trickySpecFile,
          '--json',
        ],
        [
          'orchestration',
          'worker-start',
          '--environment',
          'local',
          '--worktree',
          'new-child',
          '--agent',
          'antigravity',
          '--spec-file',
          trickySpecFile,
          '--name',
          'w1-child',
          '--run',
          'run_1bf0ab3d7f98',
          '--keep-open',
          '--json',
        ],
        [
          'orchestration',
          'check',
          '--environment',
          'local',
          '--run',
          'run_1bf0ab3d7f98',
          '--terminal',
          'term_coord',
          '--wait',
          '--types',
          'worker_done,question',
          '--timeout-ms',
          '5000',
          '--json',
        ],
        [
          'orchestration',
          'check',
          '--environment',
          'local',
          '--terminal',
          'term_coord',
          '--types',
          'escalation',
          '--json',
        ],
        [
          'orchestration',
          'send',
          '--subject',
          'Follow up "now"',
          '--to',
          'dispatch:ctx_d2f7c001c742',
          '--body-file',
          trickyBodyFile,
          '--environment',
          'local',
          '--json',
        ],
        [
          'orchestration',
          'worker-show',
          '--environment',
          'local',
          '--dispatch',
          'ctx_de69d9254a34',
          '--json',
        ],
        [
          'orchestration',
          'worker-release',
          '--environment',
          'local',
          '--dispatch',
          'ctx_de69d9254a34',
          '--json',
        ],
        [
          'orchestration',
          'worker-release',
          '--environment',
          'local',
          '--dispatch',
          'ctx_d2f7c001c742',
          '--json',
        ],
      ],
    );
    for (const call of calls) {
      assert.equal(call.cwd, temp.home);
    }
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('check preserves entire batch including real question without subject and malformed message', async () => {
  const temp = makeTempHome();
  const validDone = {
    id: 'msg_405c11899077',
    type: 'worker_done',
    from: 'term_51274c20-0000-0000-0000-000000000000',
    subject: 'Done',
    body: 'Completed task',
    followUp: 'Follow up text',
    payload: {
      taskId: 'task_d02704d1cff4',
      dispatchId: 'ctx_d2f7c001c742',
      outcome: 'succeeded',
      filesModified: ['a.js'],
    },
  };
  const questionNoSubject = {
    id: 'msg_747749d994ea',
    type: 'question',
    payload: {
      taskId: 'task_d02704d1cff4',
      dispatchId: 'ctx_d2f7c001c742',
      options: [],
    },
  };
  const missingId = {
    type: 'status',
    body: 'no id present',
  };
  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'check'],
        stdout: {
          ok: true,
          result: { messages: [validDone, questionNoSubject, missingId] },
        },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const messages = await client.check({ run: 'run_1bf0ab3d7f98', terminal: 'term_coord' });
    assert.deepEqual(messages, [
      validDone,
      questionNoSubject,
      { malformed: true, raw: missingId },
    ]);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerStart and send accept relaxed optional fields and preserve arbitrary delivery', async () => {
  const temp = makeTempHome();
  const minimalStart = {
    dispatchId: 'ctx_d2f7c001c742',
    taskId: 'task_d02704d1cff4',
    runId: 'run_1bf0ab3d7f98',
    state: 'ready',
    agent: 'antigravity',
    mode: 'terminal',
    terminal: 'term_1',
    workspace: 'ws_1',
  };
  const minimalSend = {
    delivery: 'custom_delivery',
    dispatchId: 'ctx_de69d9254a34',
  };
  const fake = makeFakeOrca(
    [
      { match: ['orchestration', 'worker-start'], stdout: { ok: true, result: minimalStart }, exitCode: 0 },
      { match: ['orchestration', 'send'], stdout: { ok: true, result: minimalSend }, exitCode: 0 },
    ],
    { env: temp.env },
  );

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const started = await client.workerStart({
      agent: 'antigravity',
      specFile: path.join(temp.home, 'spec.md'),
      worktree: 'current',
    });
    assert.deepEqual(started, minimalStart);

    const sent = await client.send({
      dispatch: 'ctx_d2f7c001c742',
      subject: 'Ping',
      bodyFile: path.join(temp.home, 'body.md'),
    });
    assert.deepEqual(sent, minimalSend);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('error envelope and exit code mapping cover all branches', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'worker-start'],
        stdout: ERROR_ENVELOPE_FIXTURE,
        stderr: 'diag error\n',
        exitCode: 1,
        once: true,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: ERROR_ENVELOPE_FIXTURE,
        stderr: 'exit zero error envelope\n',
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: false, error: { bad: true } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: false, error: { bad: true } },
        exitCode: 1,
        once: true,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: WORKER_START_FIXTURE,
        stderr: 'nonzero with ok true\n',
        exitCode: 1,
      },
      {
        match: ['orchestration', 'check'],
        stderr: 'unexpected crash\n',
        exitCode: 2,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const callStart = () =>
      client.workerStart({
        agent: 'antigravity',
        specFile: path.join(temp.home, 'spec.md'),
        worktree: 'current',
      });

    await assert.rejects(callStart, (error) => {
      assert.ok(error instanceof OrcaError);
      assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
      assert.equal(error.orcaCode, 'runtime_error');
      assert.equal(error.message, 'Orca runtime rejected request.');
      assert.equal(error.exitCode, 1);
      assert.equal(error.stderr, 'diag error\n');
      return true;
    });

    await assert.rejects(callStart, (error) => {
      assert.ok(error instanceof OrcaError);
      assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
      assert.equal(error.orcaCode, 'runtime_error');
      assert.equal(error.exitCode, 0);
      return true;
    });

    await assert.rejects(callStart, (error) => {
      assert.ok(error instanceof OrcaError);
      assert.equal(error.code, ORCA_ERROR_CODES.INVALID_OUTPUT);
      assert.equal(error.orcaCode, null);
      assert.equal(error.exitCode, 0);
      return true;
    });

    await assert.rejects(callStart, (error) => {
      assert.ok(error instanceof OrcaError);
      assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
      assert.equal(error.orcaCode, null);
      assert.equal(error.exitCode, 1);
      return true;
    });

    await assert.rejects(callStart, (error) => {
      assert.ok(error instanceof OrcaError);
      assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
      assert.equal(error.orcaCode, null);
      assert.equal(error.exitCode, 1);
      return true;
    });

    await assert.rejects(
      () => client.check({ run: 'run_1' }),
      (error) => {
        assert.ok(error instanceof OrcaError);
        assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
        assert.equal(error.orcaCode, null);
        assert.equal(error.exitCode, 2);
        assert.match(error.message, /unexpected crash/);
        assert.equal(error.stderr, 'unexpected crash\n');
        return true;
      },
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('non-JSON stdout and invalid shapes throw ORCA_INVALID_OUTPUT and side-effect errors preserve result', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['--version'], stdout: '   \n', exitCode: 0 },
      { match: ['agent', 'installed'], stdout: 'not-json', exitCode: 0, once: true },
      {
        match: ['agent', 'installed'],
        stdout: { ok: true, result: { agents: [{ id: 'antigravity', name: 'AGY' }] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: { ok: true, result: { dispatchId: 'ctx_start_partial' } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-start'],
        stdout: {
          ok: true,
          result: { ...WORKER_START_FIXTURE.result, keptOpen: 'yes' },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'check'],
        stdout: { ok: true, result: { notMessages: [] } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'send'],
        stdout: {
          ok: true,
          result: { dispatchId: 'ctx_send_partial' },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-show'],
        stdout: { ok: true, result: ['wrong'] },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-show'],
        stdout: {
          ok: true,
          result: {
            ...WORKER_SHOW_FIXTURE.result,
            workspace: undefined,
          },
        },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-show'],
        stdout: {
          ok: true,
          result: {
            ...WORKER_SHOW_FIXTURE.result,
            liveness: 123,
          },
        },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-release'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_release_retained',
            state: 'retained',
            processAction: 'none',
            archive: 'terminal [unavailable]',
          },
        },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-release'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_release_mystery',
            state: 'mystery',
            processAction: 'none',
            archive: 'terminal [unavailable]',
          },
        },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });

    const isInvalidOutput = (error) =>
      error instanceof OrcaError &&
      error.code === ORCA_ERROR_CODES.INVALID_OUTPUT &&
      error.exitCode === 0 &&
      error.orcaCode === null;

    await assert.rejects(() => client.version(), isInvalidOutput);
    await assert.rejects(() => client.installedAgents(), isInvalidOutput);
    await assert.rejects(() => client.installedAgents(), isInvalidOutput);
    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          specFile: path.join(temp.home, 'spec.md'),
          worktree: 'current',
        }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_start_partial',
    );
    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          specFile: path.join(temp.home, 'spec.md'),
          worktree: 'current',
        }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_d2f7c001c742',
    );
    await assert.rejects(() => client.check({ run: 'run_1' }), isInvalidOutput);
    await assert.rejects(
      () =>
        client.send({
          dispatch: 'ctx_1',
          subject: 'Hi',
          bodyFile: path.join(temp.home, 'body.md'),
        }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_send_partial',
    );
    await assert.rejects(() => client.workerShow({ dispatch: 'ctx_1' }), isInvalidOutput);
    await assert.rejects(() => client.workerShow({ dispatch: 'ctx_1' }), isInvalidOutput);
    await assert.rejects(() => client.workerShow({ dispatch: 'ctx_1' }), isInvalidOutput);
    await assert.rejects(
      () => client.workerRelease({ dispatch: 'ctx_1' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_release_retained',
    );
    await assert.rejects(
      () => client.workerRelease({ dispatch: 'ctx_1' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_release_mystery',
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('timeout and missing executable throw ORCA_TIMEOUT and ORCA_UNAVAILABLE OrcaError', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'check'],
        stdout: CHECK_FIXTURE,
        delayMs: 2000,
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'check'],
        stdout: CHECK_FIXTURE,
        delayMs: 250,
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );
  const before = snapshotRepo();

  try {
    const slowClient = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
      timeoutMs: 120,
    });

    await assert.rejects(
      () => slowClient.check({ run: 'run_1', wait: true }),
      (error) => {
        assert.ok(error instanceof OrcaError);
        assert.equal(error.code, ORCA_ERROR_CODES.TIMEOUT);
        assert.equal(error.exitCode, null);
        assert.equal(error.orcaCode, null);
        return true;
      },
    );

    const messages = await slowClient.check({ run: 'run_1', wait: true, timeoutMs: 50 });
    assert.deepEqual(messages, CHECK_FIXTURE.result.messages);

    const calls = fake.readCalls();
    assert.equal(calls[0].argv.includes('--timeout-ms'), false);
    assert.deepEqual(calls[1].argv.slice(-3), ['--timeout-ms', '50', '--json']);

    const missingClient = createOrcaClient({
      argv: [path.join(temp.home, 'missing-orca-bin')],
      cwd: temp.home,
      env: temp.env,
    });

    await assert.rejects(
      () => missingClient.version(),
      (error) => {
        assert.ok(error instanceof OrcaError);
        assert.equal(error.code, ORCA_ERROR_CODES.UNAVAILABLE);
        assert.equal(error.exitCode, null);
        assert.equal(error.orcaCode, null);
        return true;
      },
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('client validates arguments before spawning Orca', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([], { env: temp.env });
  const isInvalidArg = (error) =>
    error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_ARGUMENT;

  try {
    assert.throws(() => createOrcaClient({ argv: [], env: fake.env }), isInvalidArg);
    assert.throws(
      () => createOrcaClient({ argv: [process.execPath], timeoutMs: -1, env: fake.env }),
      isInvalidArg,
    );
    assert.throws(
      () => createOrcaClient({ argv: [process.execPath], timeoutMs: 1.5, env: fake.env }),
      isInvalidArg,
    );
    assert.throws(
      () =>
        createOrcaClient({
          argv: [process.execPath],
          timeoutMs: Number.MAX_SAFE_INTEGER + 1,
          env: fake.env,
        }),
      isInvalidArg,
    );

    const client = createOrcaClient({ argv: resolveOrcaArgv(fake.env), env: fake.env });

    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          specFile: 'spec.md',
          worktree: 'new-child',
        }),
      isInvalidArg,
    );
    await assert.rejects(
      () =>
        client.workerStart({
          agent: '-bad-agent',
          specFile: 'spec.md',
          worktree: 'current',
        }),
      isInvalidArg,
    );
    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          specFile: 'spec.md',
          worktree: 'new-child',
          name: '-bad-name',
        }),
      isInvalidArg,
    );
    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          spec: 'inline text rejected',
          worktree: 'current',
        }),
      isInvalidArg,
    );
    await assert.rejects(
      () =>
        client.workerStart({
          agent: 'antigravity',
          specFile: 'spec.md',
          worktree: 'other',
        }),
      isInvalidArg,
    );
    await assert.rejects(() => client.check({}), isInvalidArg);
    await assert.rejects(() => client.check({ run: '-bad-run' }), isInvalidArg);
    await assert.rejects(() => client.check({ terminal: 'bad term' }), isInvalidArg);
    await assert.rejects(() => client.check({ run: 'run_1', types: [] }), isInvalidArg);
    await assert.rejects(() => client.check({ run: 'run_1', timeoutMs: 2.5 }), isInvalidArg);
    await assert.rejects(
      () => client.send({ dispatch: 'ctx_1', subject: 'Hi', body: 'inline text rejected' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.send({ dispatch: '-ctx_1', subject: 'Hi', bodyFile: 'body.md' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.send({ dispatch: 'ctx_1', subject: '-flag', bodyFile: 'body.md' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.send({ dispatch: 'ctx_1', subject: 'line1\nline2', bodyFile: 'body.md' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.send({ dispatch: 'ctx_1', subject: 'a'.repeat(201), bodyFile: 'body.md' }),
      isInvalidArg,
    );
    await assert.rejects(() => client.workerShow({}), isInvalidArg);
    await assert.rejects(() => client.workerShow({ dispatch: '-ctx_1' }), isInvalidArg);
    await assert.rejects(() => client.workerRelease({}), isInvalidArg);
    await assert.rejects(() => client.workerRelease({ dispatch: '-ctx_1' }), isInvalidArg);

    assert.equal(fake.readCalls().length, 0);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
