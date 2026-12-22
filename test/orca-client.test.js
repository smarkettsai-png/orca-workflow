import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ORCA_ERROR_CODES, OrcaError, createOrcaClient, isTransientOrcaError } from '../src/orca/client.js';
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
      'runCreate',
      'runCurrent',
      'terminalCreate',
      'terminalRename',
      'compact',
      'terminalClose',
      'workerStop',
    ]) {
      assert.equal(typeof client[expected], 'function');
    }
    for (const unverified of ['stop', 'takeover', 'history', 'focus', 'run-create']) {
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
          agent: 'antigravity',
          specFile: 'spec.md',
          worktree: 'current',
          name: 'step-a',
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

test('runCreate, runCurrent, terminalCreate, and workerStop send exact argv and validate outputs', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { runId: 'run_created_1', objective: 'orca-workflow wf1' } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'run-create'],
        stdout: { ok: true, result: { objective: 'missing-id' } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: 'run_created_1', objective: 'orca-workflow wf1' } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'run-current'],
        stdout: { ok: true, result: { runId: '' } },
        exitCode: 0,
      },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_1' } } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: { handle: 'term_coord_2' } } },
        exitCode: 0,
        once: true,
      },
      {
        match: ['terminal', 'create'],
        stdout: { ok: true, result: { terminal: {} } },
        exitCode: 0,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_stop_1',
            state: 'stopped',
            processAction: 'closed_agent_terminal',
          },
        },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: true,
          result: { dispatchId: 'ctx_stop_bad', state: 'stopped' },
        },
        exitCode: 0,
        once: true,
      },
      {
        match: ['orchestration', 'worker-stop'],
        stdout: {
          ok: false,
          error: { code: 'stop_unknown', message: 'Could not prove worker stopped.' },
        },
        exitCode: 1,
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

    const isInvalidArg = (error) =>
      error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_ARGUMENT;
    const isInvalidOutput = (error) =>
      error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_OUTPUT;

    await assert.rejects(() => client.runCreate({}), isInvalidArg);
    await assert.rejects(() => client.terminalCreate({ worktree: 'path:/tmp', title: 't' }), isInvalidArg);
    await assert.rejects(
      () => client.terminalCreate({ worktree: 'path:/tmp', title: 't', command: 'echo hi', shell: '' }),
      isInvalidArg,
    );
    await assert.rejects(() => client.workerStop({}), isInvalidArg);
    await assert.rejects(() => client.workerStop({ dispatch: '-bad' }), isInvalidArg);
    assert.equal(fake.readCalls().length, 0);

    const created = await client.runCreate({ objective: 'orca-workflow wf1' });
    assert.deepEqual(created, { runId: 'run_created_1' });

    await assert.rejects(
      () => client.runCreate({ objective: 'orca-workflow wf2' }),
      (error) => isInvalidOutput(error) && error.result?.objective === 'missing-id',
    );

    const current = await client.runCurrent();
    assert.deepEqual(current, { runId: 'run_created_1' });

    await assert.rejects(() => client.runCurrent(), isInvalidOutput);

    const termNoShell = await client.terminalCreate({
      worktree: 'path:/abs/dir',
      title: 'orca-workflow wf1',
      command: "'node' 'coord.js' wf1 --home '/h'; exit",
    });
    assert.deepEqual(termNoShell, { handle: 'term_coord_1' });

    const termWithShell = await client.terminalCreate({
      worktree: 'path:C:\\abs\\dir',
      title: 'orca-workflow wf1',
      command: '"node" "coord.js" wf1 --home "C:\\h" & exit',
      shell: 'cmd.exe',
    });
    assert.deepEqual(termWithShell, { handle: 'term_coord_2' });

    await assert.rejects(
      () =>
        client.terminalCreate({
          worktree: 'path:/abs/dir',
          title: 'orca-workflow wf1',
          command: 'exit',
        }),
      (error) => isInvalidOutput(error) && typeof error.result?.terminal === 'object',
    );

    const stopped = await client.workerStop({ dispatch: 'ctx_stop_1' });
    assert.deepEqual(stopped, {
      dispatchId: 'ctx_stop_1',
      state: 'stopped',
      processAction: 'closed_agent_terminal',
    });

    await assert.rejects(
      () => client.workerStop({ dispatch: 'ctx_stop_bad' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_stop_bad',
    );

    await assert.rejects(
      () => client.workerStop({ dispatch: 'ctx_stop_unknown' }),
      (error) => {
        assert.ok(error instanceof OrcaError);
        assert.equal(error.code, ORCA_ERROR_CODES.COMMAND_FAILED);
        assert.equal(error.orcaCode, 'stop_unknown');
        assert.equal(error.exitCode, 1);
        return true;
      },
    );

    const calls = fake.readCalls();
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ['orchestration', 'run-create', '--environment', 'local', '--objective', 'orca-workflow wf1', '--json'],
        ['orchestration', 'run-create', '--environment', 'local', '--objective', 'orca-workflow wf2', '--json'],
        ['orchestration', 'run-current', '--environment', 'local', '--json'],
        ['orchestration', 'run-current', '--environment', 'local', '--json'],
        [
          'terminal',
          'create',
          '--environment',
          'local',
          '--worktree',
          'path:/abs/dir',
          '--title',
          'orca-workflow wf1',
          '--command',
          "'node' 'coord.js' wf1 --home '/h'; exit",
          '--json',
        ],
        [
          'terminal',
          'create',
          '--environment',
          'local',
          '--worktree',
          'path:C:\\abs\\dir',
          '--title',
          'orca-workflow wf1',
          '--command',
          '"node" "coord.js" wf1 --home "C:\\h" & exit',
          '--shell',
          'cmd.exe',
          '--json',
        ],
        [
          'terminal',
          'create',
          '--environment',
          'local',
          '--worktree',
          'path:/abs/dir',
          '--title',
          'orca-workflow wf1',
          '--command',
          'exit',
          '--json',
        ],
        ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', 'ctx_stop_1', '--json'],
        ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', 'ctx_stop_bad', '--json'],
        ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', 'ctx_stop_unknown', '--json'],
      ],
    );
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('compact sends the bounded interactive command to the retained terminal', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
  ], { env: temp.env });

  try {
    const client = createOrcaClient({ argv: [process.execPath, path.resolve('test/fake-orca/fake-orca.js')], env: fake.env });
    const result = await client.compact({ terminal: 'term_compact', timeoutMs: 1000 });
    assert.deepEqual(result, { accepted: true });
    const call = fake.readCalls()[0].argv;
    assert.deepEqual(call, [
      'terminal',
      'send',
      '--environment',
      'local',
      '--terminal',
      'term_compact',
      '--text',
      '/compact',
      '--enter',
      '--wait-submit',
      '1',
      '--json',
    ]);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('client applies finite default timeouts, preserves overrides and unbounded check wait, and throws ORCA_TIMEOUT', async (t) => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['orchestration', 'worker-show'], stdout: WORKER_SHOW_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'worker-start'], stdout: WORKER_START_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'send'], stdout: SEND_FOLLOW_UP_FIXTURE, exitCode: 0 },
      { match: ['orchestration', 'check'], stdout: CHECK_FIXTURE, exitCode: 0 },
      { match: ['terminal', 'send'], stdout: { ok: true, result: { accepted: true } }, exitCode: 0 },
      { match: ['terminal', 'rename'], stdout: { ok: true, result: { renamed: true } }, exitCode: 0 },
    ],
    { env: temp.env },
  );
  const hangingFake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'worker-show'],
        stdout: WORKER_SHOW_FIXTURE,
        delayMs: 5000,
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );

  const originalSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  let triggerNextDelayMs = null;

  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    scheduled.push(delay);
    const effectiveDelay =
      triggerNextDelayMs !== null && delay === triggerNextDelayMs ? 20 : delay;
    return originalSetTimeout(callback, effectiveDelay, ...args);
  });

  async function captureDelays(fn) {
    scheduled.length = 0;
    await fn();
    return [...scheduled];
  }

  try {
    const defaultClient = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const overrideClient = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
      timeoutMs: 4321,
    });
    const specFile = path.join(temp.home, 'spec.md');
    const bodyFile = path.join(temp.home, 'body.md');

    assert.deepEqual(
      await captureDelays(() => defaultClient.workerShow({ dispatch: 'ctx_de69d9254a34' })),
      [120000],
    );
    assert.deepEqual(
      await captureDelays(() =>
        defaultClient.workerStart({
          agent: 'antigravity',
          specFile,
          worktree: 'current',
        }),
      ),
      [600000],
    );
    assert.deepEqual(
      await captureDelays(() =>
        defaultClient.send({
          dispatch: 'ctx_d2f7c001c742',
          subject: 'Ping',
          bodyFile,
        }),
      ),
      [600000],
    );

    assert.deepEqual(
      await captureDelays(() => overrideClient.workerShow({ dispatch: 'ctx_de69d9254a34' })),
      [4321],
    );
    assert.deepEqual(
      await captureDelays(() =>
        overrideClient.workerStart({
          agent: 'antigravity',
          specFile,
          worktree: 'current',
        }),
      ),
      [4321],
    );
    assert.deepEqual(
      await captureDelays(() =>
        overrideClient.send({
          dispatch: 'ctx_d2f7c001c742',
          subject: 'Ping',
          bodyFile,
        }),
      ),
      [4321],
    );

    assert.deepEqual(
      await captureDelays(() => defaultClient.check({ run: 'run_1', wait: true })),
      [],
    );
    assert.deepEqual(
      await captureDelays(() => defaultClient.check({ run: 'run_1', wait: true, timeoutMs: 2500 })),
      [17500],
    );
    assert.deepEqual(
      await captureDelays(() => overrideClient.check({ run: 'run_1', wait: true })),
      [4321],
    );
    assert.deepEqual(
      await captureDelays(() => defaultClient.check({ run: 'run_1' })),
      [120000],
    );
    assert.deepEqual(
      await captureDelays(() => defaultClient.compact({ terminal: 'term_compact', timeoutMs: 3000 })),
      [3000],
    );
    assert.deepEqual(
      await captureDelays(() => defaultClient.terminalRename({ terminal: 'term_worker', title: 'Run tests' })),
      [5000],
    );
    assert.deepEqual(
      await captureDelays(() => defaultClient.terminalRename({ terminal: 'term_worker', title: 'Run tests', timeoutMs: 2500 })),
      [2500],
    );

    const hangingClient = createOrcaClient({
      argv: resolveOrcaArgv(hangingFake.env),
      cwd: temp.home,
      env: hangingFake.env,
    });
    scheduled.length = 0;
    triggerNextDelayMs = 120000;
    await assert.rejects(
      () => hangingClient.workerShow({ dispatch: 'ctx_de69d9254a34' }),
      (error) => {
        assert.ok(error instanceof OrcaError);
        assert.equal(error.code, ORCA_ERROR_CODES.TIMEOUT);
        assert.equal(error.exitCode, null);
        assert.equal(error.orcaCode, null);
        return true;
      },
    );
    triggerNextDelayMs = null;
    assert.deepEqual(scheduled, [120000]);
  } finally {
    hangingFake.cleanup();
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerRelease accepts already_released, release_pending, and omitted/null archive while rejecting unknown states and invalid archive', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      {
        match: ['orchestration', 'worker-release'],
        stdout: {
          ok: true,
          result: {
            dispatchId: 'ctx_already',
            state: 'already_released',
            processAction: 'none',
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
            dispatchId: 'ctx_pending',
            state: 'release_pending',
            processAction: 'none',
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
            dispatchId: 'ctx_retained_null_archive',
            state: 'retained',
            reason: 'no_owned_resource',
            processAction: 'none',
            archive: null,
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
            dispatchId: 'ctx_retained_no_archive',
            state: 'retained',
            reason: 'no_owned_resource',
            processAction: 'none',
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
            dispatchId: 'ctx_release_unknown',
            state: 'release_unknown',
            processAction: 'none',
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
            dispatchId: 'ctx_bad_archive_num',
            state: 'released',
            processAction: 'none',
            archive: 123,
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
            dispatchId: 'ctx_bad_archive_blank',
            state: 'released',
            processAction: 'none',
            archive: '   ',
          },
        },
        exitCode: 0,
      },
    ],
    { env: temp.env },
  );

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const isInvalidOutput = (error) =>
      error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_OUTPUT;

    const already = await client.workerRelease({ dispatch: 'ctx_already' });
    assert.deepEqual(already, {
      dispatchId: 'ctx_already',
      state: 'released',
      processAction: 'none',
    });

    const pending = await client.workerRelease({ dispatch: 'ctx_pending' });
    assert.deepEqual(pending, {
      dispatchId: 'ctx_pending',
      state: 'release_pending',
      processAction: 'none',
    });

    const retainedNull = await client.workerRelease({ dispatch: 'ctx_retained_null_archive' });
    assert.deepEqual(retainedNull, {
      dispatchId: 'ctx_retained_null_archive',
      state: 'retained',
      reason: 'no_owned_resource',
      processAction: 'none',
      archive: null,
    });

    const retainedOmitted = await client.workerRelease({ dispatch: 'ctx_retained_no_archive' });
    assert.deepEqual(retainedOmitted, {
      dispatchId: 'ctx_retained_no_archive',
      state: 'retained',
      reason: 'no_owned_resource',
      processAction: 'none',
    });

    await assert.rejects(
      () => client.workerRelease({ dispatch: 'ctx_release_unknown' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_release_unknown',
    );
    await assert.rejects(
      () => client.workerRelease({ dispatch: 'ctx_bad_archive_num' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_bad_archive_num',
    );
    await assert.rejects(
      () => client.workerRelease({ dispatch: 'ctx_bad_archive_blank' }),
      (error) => isInvalidOutput(error) && error.result?.dispatchId === 'ctx_bad_archive_blank',
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerShow exposes pendingTurnSettledRetained only when projection.stage.activity is the sole gap', async () => {
  const baseShow = () => ({
    dispatch: {
      id: 'ctx_turn',
      taskId: 'task_turn',
      runId: 'run_turn',
      assigneeHandle: 'term_turn',
      status: 'completed',
      completedAt: '2026-12-21T12:42:30.000Z',
      capabilityRevokedAt: '2026-12-21T12:42:30.100Z',
    },
    worker: {
      dispatchId: 'ctx_turn',
      agentTerminalHandle: 'term_turn',
      state: 'succeeded',
      stage: 'settled',
      worktreeId: 'ws_turn',
    },
    projection: {
      liveness: { verdict: 'live' },
      stage: {
        worker: 'succeeded',
        dispatch: 'completed',
        detail: 'settled',
        activity: 'working',
      },
      outcome: 'succeeded',
      nextAction: { kind: 'none' },
      attention: { requiresAction: false },
    },
    observation: {
      agentWait: null,
      exactWorker: true,
      status: 'live',
    },
    terminalResource: {
      handle: 'term_turn',
      ownerDispatchId: 'ctx_turn',
      ownershipState: 'owned',
      releaseState: 'retained',
      retainedReason: 'user_requested',
    },
  });

  const doneShow = baseShow();
  doneShow.projection.stage.activity = 'done';

  const variants = [
    ['done activity', doneShow, (shown) => {
      assert.ok(shown.settledRetained);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working activity', baseShow(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained?.projectionStage?.activity, 'working');
    }],
    ['empty activity', (() => { const s = baseShow(); s.projection.stage.activity = ''; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['missing activity', (() => { const s = baseShow(); delete s.projection.stage.activity; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working with agentWait', (() => { const s = baseShow(); s.agentWait = { kind: 'approval' }; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working with requiresAction', (() => { const s = baseShow(); s.projection.attention.requiresAction = true; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working with borrowed', (() => { const s = baseShow(); s.worker.borrowed = true; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working with unowned', (() => { const s = baseShow(); s.terminalResource.ownershipState = 'unowned'; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working missing capabilityRevokedAt', (() => { const s = baseShow(); delete s.dispatch.capabilityRevokedAt; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
    ['working with followUpOf mismatch', (() => { const s = baseShow(); s.followUpOf = 'ctx_prev'; return s; })(), (shown) => {
      assert.equal(shown.settledRetained, undefined);
      assert.equal(shown.pendingTurnSettledRetained, undefined);
    }],
  ];

  const temp = makeTempHome();
  const fake = makeFakeOrca(
    variants.map(([, payload]) => ({
      match: ['orchestration', 'worker-show'],
      once: true,
      stdout: { ok: true, result: payload },
      exitCode: 0,
    })),
    { env: temp.env },
  );
  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    for (const [label, , assertFn] of variants) {
      const shown = await client.workerShow({ dispatch: 'ctx_turn', full: true });
      try {
        assertFn(shown);
      } catch (error) {
        error.message = `${label}: ${error.message}`;
        throw error;
      }
    }
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerStart passes --task-title with --spec-file and omits it on retryOf', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [{ match: ['orchestration', 'worker-start'], stdout: WORKER_START_FIXTURE, exitCode: 0 }],
    { env: temp.env },
  );
  const isInvalidArg = (error) =>
    error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_ARGUMENT;

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });
    const specFile = path.join(temp.home, 'spec.md');

    await assert.rejects(
      () => client.workerStart({ agent: 'antigravity', specFile, worktree: 'current', taskTitle: '' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.workerStart({ agent: 'antigravity', specFile, worktree: 'current', taskTitle: '   ' }),
      isInvalidArg,
    );
    await assert.rejects(
      () => client.workerStart({ agent: 'antigravity', specFile, worktree: 'current', taskTitle: 42 }),
      isInvalidArg,
    );
    assert.equal(fake.readCalls().length, 0);

    await client.workerStart({
      agent: 'antigravity',
      specFile,
      worktree: 'current',
      taskTitle: 'Build feature',
    });
    await client.workerStart({
      agent: 'antigravity',
      worktree: 'current',
      task: 'task_prev',
      retryOf: 'ctx_prev',
      taskTitle: 'Build feature',
    });

    assert.deepEqual(
      fake.readCalls().map((c) => c.argv),
      [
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
          specFile,
          '--task-title',
          'Build feature',
          '--json',
        ],
        [
          'orchestration',
          'worker-start',
          '--environment',
          'local',
          '--worktree',
          'current',
          '--agent',
          'antigravity',
          '--task',
          'task_prev',
          '--retry-of',
          'ctx_prev',
          '--json',
        ],
      ],
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('terminalRename sends exact argv, validates arguments, and maps error outputs', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca(
    [
      { match: ['terminal', 'rename'], stdout: { ok: true, result: { renamed: true } }, exitCode: 0, once: true },
      { match: ['terminal', 'rename'], stdout: ERROR_ENVELOPE_FIXTURE, exitCode: 1, once: true },
      { match: ['terminal', 'rename'], stdout: 'not-json', exitCode: 0 },
    ],
    { env: temp.env },
  );
  const isInvalidArg = (error) =>
    error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_ARGUMENT;

  try {
    const client = createOrcaClient({
      argv: resolveOrcaArgv(fake.env),
      cwd: temp.home,
      env: fake.env,
    });

    await assert.rejects(() => client.terminalRename({ title: 'Run checks' }), isInvalidArg);
    await assert.rejects(() => client.terminalRename({ terminal: '-bad', title: 'Run checks' }), isInvalidArg);
    await assert.rejects(() => client.terminalRename({ terminal: 'term_w1', title: '   ' }), isInvalidArg);
    await assert.rejects(() => client.terminalRename({ terminal: 'term_w1', title: 'Run checks', timeoutMs: 0 }), isInvalidArg);
    await assert.rejects(() => client.terminalRename({ terminal: 'term_w1', title: 'Run checks', timeoutMs: 1.5 }), isInvalidArg);
    assert.equal(fake.readCalls().length, 0);

    const renamed = await client.terminalRename({
      terminal: 'term_w1',
      title: 'Run checks',
    });
    assert.deepEqual(renamed, { renamed: true });

    await assert.rejects(
      () => client.terminalRename({ terminal: 'term_w1', title: 'Run checks' }),
      (error) => error instanceof OrcaError && error.code === ORCA_ERROR_CODES.COMMAND_FAILED,
    );

    await assert.rejects(
      () => client.terminalRename({ terminal: 'term_w1', title: 'Run checks' }),
      (error) => error instanceof OrcaError && error.code === ORCA_ERROR_CODES.INVALID_OUTPUT,
    );

    assert.deepEqual(fake.readCalls()[0].argv, [
      'terminal',
      'rename',
      '--environment',
      'local',
      '--terminal',
      'term_w1',
      '--title',
      'Run checks',
      '--json',
    ]);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('isTransientOrcaError classifies restart and unavailable errors by code first and message fallback otherwise', () => {
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.UNAVAILABLE, message: 'spawn EAGAIN' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: 'runtime_unavailable', message: 'down' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: null, message: 'Orca is restarting (an update or relaunch is in progress). Your terminal session is still running.' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: null, message: 'Orca is relaunching' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: null, message: 'connect ECONNREFUSED 127.0.0.1:4000' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: null, message: 'Orca is not ready' })),
    true,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: 'run_not_found', message: 'Orca is restarting' })),
    false,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.COMMAND_FAILED, orcaCode: null, message: 'inbox unavailable' })),
    false,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.INVALID_OUTPUT, message: 'bad json' })),
    false,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.INVALID_ARGUMENT, message: 'bad arg' })),
    false,
  );
  assert.equal(
    isTransientOrcaError(new OrcaError({ code: ORCA_ERROR_CODES.TIMEOUT, message: 'timed out' })),
    false,
  );
  assert.equal(isTransientOrcaError(new Error('Orca is restarting')), false);
});
