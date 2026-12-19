import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ORCA_ERROR_CODES, OrcaError, createOrcaClient } from '../src/orca/client.js';
import { runOrca } from '../src/orca/command.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

function createClientFor(fake) {
  return createOrcaClient({
    argv: JSON.parse(fake.env.ORCA_WORKFLOW_ORCA_ARGV),
    env: fake.env,
  });
}

test('workerRead returns text, keeps the latest UTF-8 bytes up to maxBytes, and rejects invalid shapes', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: { ok: true, result: { text: 'hello 中文 world' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: { ok: true, result: { lines: ['line1', 'line2'] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: { ok: true, result: { unexpected: true } },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);
    const read1 = await client.workerRead({ dispatchId: 'ctx_read_1', maxBytes: 10 });
    assert.equal(read1.text, '文 world');

    const read2 = await client.workerRead({ dispatchId: 'ctx_read_2' });
    assert.deepEqual(read2, { text: 'line1\nline2' });

    await assert.rejects(
      () => client.workerRead({ dispatchId: 'ctx_read_3' }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.INVALID_OUTPUT,
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('full argv verified for terminalSwitch, workerKeepOpen, runUse, inbox, dispatchShow, and workerList cursor paging', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['terminal', 'switch'],
      stdout: { ok: true, result: { switched: true, terminal: 'term_1' } },
      exitCode: 0,
    },
    {
      match: ['terminal', 'show'],
      stdout: { ok: true, result: { terminal: { handle: 'term_1', state: 'open' } } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-keep-open'],
      stdout: { ok: true, result: { dispatchId: 'ctx_1', state: 'retained' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-use'],
      stdout: { ok: true, result: { runId: 'run_1', coordinatorHandle: 'term_coord' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'inbox'],
      stdout: { ok: true, result: { messages: [{ id: 'm1', type: 'worker_done' }] } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'dispatch-show'],
      stdout: { ok: true, result: { dispatchId: 'ctx_1', taskId: 'task_1' } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-list'],
      matchContains: ['cur_2'],
      once: true,
      stdout: { ok: true, result: { workers: [{ dispatchId: 'ctx_2', terminalState: 'released' }], nextCursor: null } },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-list'],
      once: true,
      stdout: { ok: true, result: { workers: [{ dispatchId: 'ctx_1', terminalState: 'active' }], nextCursor: 'cur_2' } },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);

    assert.equal((await client.terminalSwitch({ terminal: 'term_1' })).switched, true);
    assert.equal((await client.terminalShow({ terminal: 'term_1' })).terminal.state, 'open');
    assert.equal((await client.workerKeepOpen({ dispatchId: 'ctx_1' })).state, 'retained');
    assert.equal((await client.runUse({ runId: 'run_1' })).runId, 'run_1');
    assert.equal((await client.inbox({ run: 'run_1', limit: 20 })).length, 1);
    assert.equal((await client.dispatchShow({ taskId: 'task_1' })).dispatchId, 'ctx_1');
    const workers = await client.workerList({ run: 'run_1' });
    assert.deepEqual(workers.map((w) => w.dispatchId), ['ctx_1', 'ctx_2']);

    const calls = fake.readCalls().map((c) => c.argv);
    assert.deepEqual(calls[0], ['terminal', 'switch', '--environment', 'local', '--terminal', 'term_1', '--json']);
    assert.deepEqual(calls[1], ['terminal', 'show', '--environment', 'local', '--terminal', 'term_1', '--json']);
    assert.deepEqual(calls[2], ['orchestration', 'worker-keep-open', '--environment', 'local', '--dispatch', 'ctx_1', '--json']);
    assert.deepEqual(calls[3], ['orchestration', 'run-use', '--environment', 'local', '--id', 'run_1', '--json']);
    assert.deepEqual(calls[4], ['orchestration', 'inbox', '--environment', 'local', '--run', 'run_1', '--limit', '20', '--full', '--json']);
    assert.deepEqual(calls[5], ['orchestration', 'dispatch-show', '--environment', 'local', '--task', 'task_1', '--json']);
    assert.deepEqual(calls[6], ['orchestration', 'worker-list', '--environment', 'local', '--run', 'run_1', '--json']);
    assert.deepEqual(calls[7], ['orchestration', 'worker-list', '--environment', 'local', '--run', 'run_1', '--cursor', 'cur_2', '--json']);
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('reply passes exact body text via temp body-file that exists during call and is deleted afterwards', async () => {
  const temp = makeTempHome();
  const capturePath = path.join(temp.home, 'captured-reply.json');
  const scriptPath = path.join(temp.home, 'reply-probe.js');
  const probeScript = [
    "import fs from 'node:fs';",
    'const argv = process.argv.slice(2);',
    "const bodyIdx = argv.indexOf('--body-file');",
    'const bodyFile = bodyIdx !== -1 ? argv[bodyIdx + 1] : null;',
    "const content = bodyFile ? fs.readFileSync(bodyFile, 'utf8') : null;",
    `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv, bodyFile, content }), 'utf8');`,
    "process.stdout.write(JSON.stringify({ ok: true, result: { id: 'msg_rep_1' } }));",
  ].join('\n');
  fs.writeFileSync(scriptPath, probeScript, 'utf8');

  try {
    const client = createOrcaClient({
      argv: [process.execPath, scriptPath],
      env: temp.env,
    });
    const replyText = '回覆 "ok"\n第二行 100%';
    const res = await client.reply({ messageId: 'msg_q1', text: replyText, run: 'run_1' });
    assert.equal(res.id, 'msg_rep_1');

    const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
    assert.deepEqual(captured.argv, [
      'orchestration',
      'reply',
      '--environment',
      'local',
      '--id',
      'msg_q1',
      '--body-file',
      captured.bodyFile,
      '--run',
      'run_1',
      '--json',
    ]);
    assert.equal(captured.content, replyText);
    assert.equal(fs.existsSync(captured.bodyFile), false);
  } finally {
    temp.cleanup();
  }
});

test('workerRead supports real Orca terminal.tail, empty tail, CJK maxBytes, and rejects non-string tail', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_t1',
          source: 'terminal',
          terminal: { handle: 'term_1', status: 'open', tail: ['第一行中文', '第二行內容'] },
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_t2',
          source: 'terminal',
          terminal: { handle: 'term_2', status: 'open', tail: [] },
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'worker-read'],
      once: true,
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_t3',
          source: 'terminal',
          terminal: { handle: 'term_3', status: 'open', tail: ['ok', 42] },
        },
      },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);
    const read1 = await client.workerRead({ dispatchId: 'ctx_t1', maxBytes: 11 });
    assert.equal(read1.text, '行內容');

    const read2 = await client.workerRead({ dispatchId: 'ctx_t2' });
    assert.deepEqual(read2, { text: '' });

    await assert.rejects(
      () => client.workerRead({ dispatchId: 'ctx_t3' }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.INVALID_OUTPUT,
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('inbox decodes real Orca JSON-string payload and dispatchShow normalizes result.dispatch', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'inbox'],
      stdout: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_real_1',
              run_id: 'run_real_1',
              from_handle: 'term_worker_1',
              to_handle: 'run:run_real_1',
              type: 'worker_done',
              subject: 'Done',
              body: '{}',
              payload: JSON.stringify({ taskId: 'task_real_1', dispatchId: 'ctx_real_1', outcome: 'succeeded' }),
            },
            {
              id: 'msg_bad_payload',
              run_id: 'run_real_1',
              from_handle: 'term_worker_2',
              to_handle: 'run:run_real_1',
              type: 'worker_done',
              subject: 'Corrupt',
              body: '{}',
              payload: '{not-json',
            },
          ],
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'dispatch-show'],
      stdout: {
        ok: true,
        result: {
          dispatch: {
            id: 'ctx_real_1',
            run_id: 'run_real_1',
            task_id: 'task_real_1',
            assignee_handle: 'term_worker_1',
            retry_of_dispatch_id: 'ctx_prev_0',
            status: 'completed',
          },
        },
      },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);
    const msgs = await client.inbox({ run: 'run_real_1', limit: 5 });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].runId, 'run_real_1');
    assert.equal(msgs[0].from, 'term_worker_1');
    assert.equal(msgs[0].to, 'run:run_real_1');
    assert.deepEqual(msgs[0].payload, { taskId: 'task_real_1', dispatchId: 'ctx_real_1', outcome: 'succeeded' });
    assert.equal(msgs[1].malformed, true);

    const shown = await client.dispatchShow({ taskId: 'task_real_1' });
    assert.equal(shown.dispatchId, 'ctx_real_1');
    assert.equal(shown.taskId, 'task_real_1');
    assert.equal(shown.runId, 'run_real_1');
    assert.equal(shown.terminal, 'term_worker_1');
    assert.equal(shown.retryOfDispatchId, 'ctx_prev_0');
    assert.equal(shown.status, 'completed');
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('fake Orca enforces worker-start task and spec exclusivity on retries', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([{ match: ['orchestration', 'worker-start'], exitCode: 0 }], { env: temp.env });
  try {
    const argv = JSON.parse(fake.env.ORCA_WORKFLOW_ORCA_ARGV);
    for (const args of [[], ['--spec-file', 'file'], ['--task', 't', '--spec-file', 'file'], ['--task', 't', '--spec', 'text']]) {
      const result = await runOrca(argv, ['orchestration', 'worker-start', '--retry-of', 'd', ...args], { env: fake.env });
      assert.equal(result.exitCode, 64);
    }
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerStart requires --task with --retry-of and omits --spec-file, matchContains rejects non-array, and errors preserve orcaData', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-start'],
      matchContains: 'not-an-array',
      stdout: { ok: false, error: { code: 'bad_rule', message: 'should not match' } },
      exitCode: 1,
    },
    {
      match: ['orchestration', 'worker-start'],
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_2',
          taskId: 'task_1',
          runId: 'run_1',
          state: 'ready',
          agent: 'antigravity',
          mode: 'terminal',
          terminal: 'term_2',
          workspace: 'ws::1',
        },
      },
      exitCode: 0,
    },
    {
      match: ['orchestration', 'run-use'],
      stdout: { ok: false, error: { code: 'terminal_handle_stale', message: 'terminal_handle_stale', data: { terminalHandle: 'term_old' } } },
      exitCode: 1,
    },
    {
      match: ['orchestration', 'worker-keep-open'],
      stderr: 'keep-open failed',
      exitCode: 1,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);
    await assert.rejects(
      () => client.workerStart({
        worktree: 'current',
        agent: 'antigravity',
        specFile: 'spec-2.md',
        run: 'run_1',
        retryOf: 'ctx_1',
      }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => client.workerStart({
        worktree: 'current',
        agent: 'antigravity',
        specFile: 'spec-2.md',
        run: 'run_1',
        retryOf: 'ctx_1',
        task: 'task_1',
      }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => client.workerStart({
        worktree: 'current',
        agent: 'antigravity',
        specFile: 'spec-2.md',
        run: 'run_1',
        task: 'task_1',
      }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.INVALID_ARGUMENT,
    );

    await client.workerStart({
      worktree: 'current',
      agent: 'antigravity',
      run: 'run_1',
      retryOf: 'ctx_1',
      task: 'task_1',
    });

    const startArgv = fake.readCalls()[0].argv;
    assert.equal(startArgv[startArgv.indexOf('--retry-of') + 1], 'ctx_1');
    assert.equal(startArgv[startArgv.indexOf('--task') + 1], 'task_1');
    assert.equal(startArgv.includes('--spec-file'), false);

    await assert.rejects(
      () => client.runUse({ runId: 'run_missing' }),
      (err) =>
        err instanceof OrcaError &&
        err.code === ORCA_ERROR_CODES.COMMAND_FAILED &&
        err.orcaCode === 'terminal_handle_stale' &&
        err.orcaData?.terminalHandle === 'term_old',
    );
    await assert.rejects(
      () => client.workerKeepOpen({ dispatchId: 'ctx_fail' }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.COMMAND_FAILED,
    );
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});
