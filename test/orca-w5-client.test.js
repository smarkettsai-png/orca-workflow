import assert from 'node:assert/strict';
import test from 'node:test';
import { ORCA_ERROR_CODES, OrcaError, createOrcaClient } from '../src/orca/client.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

function createClientFor(fake) {
  return createOrcaClient({
    argv: JSON.parse(fake.env.ORCA_WORKFLOW_ORCA_ARGV),
    env: fake.env,
  });
}

test('workerRead returns text, truncates UTF-8 safely to maxBytes, and rejects invalid shapes', async () => {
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
    assert.equal(read1.text, 'hello 中');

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

test('terminalSwitch, terminalShow, workerKeepOpen, runUse, reply, inbox, dispatchShow, workerList', async () => {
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
      match: ['orchestration', 'reply'],
      stdout: { ok: true, result: { id: 'msg_reply_1', inReplyTo: 'msg_q1' } },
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
      stdout: { ok: true, result: { workers: [{ dispatchId: 'ctx_1', terminalState: 'active' }] } },
      exitCode: 0,
    },
  ], { env: temp.env });

  try {
    const client = createClientFor(fake);

    const sw = await client.terminalSwitch({ terminal: 'term_1' });
    assert.equal(sw.switched, true);

    const sh = await client.terminalShow({ terminal: 'term_1' });
    assert.equal(sh.terminal.state, 'open');

    const ko = await client.workerKeepOpen({ dispatchId: 'ctx_1' });
    assert.equal(ko.state, 'retained');

    const ru = await client.runUse({ runId: 'run_1' });
    assert.equal(ru.runId, 'run_1');

    const rp = await client.reply({ messageId: 'msg_q1', text: '回覆 "ok"\n第二行' });
    assert.equal(rp.id, 'msg_reply_1');

    const msgs = await client.inbox({ run: 'run_1', limit: 20 });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].id, 'm1');

    const ds = await client.dispatchShow({ taskId: 'task_1' });
    assert.equal(ds.dispatchId, 'ctx_1');

    const wl = await client.workerList({ run: 'run_1' });
    assert.equal(wl.length, 1);
    assert.equal(wl[0].dispatchId, 'ctx_1');

    const calls = fake.readCalls().map((c) => c.argv);
    const replyCall = calls.find((argv) => argv[1] === 'reply');
    assert.ok(replyCall.includes('--body-file'));
    assert.ok(replyCall.includes('--id'));
    assert.ok(replyCall.includes('msg_q1'));
  } finally {
    fake.cleanup();
    temp.cleanup();
  }
});

test('workerStart passes --retry-of and new methods throw OrcaError on failure', async () => {
  const temp = makeTempHome();
  const fake = makeFakeOrca([
    {
      match: ['orchestration', 'worker-start'],
      stdout: {
        ok: true,
        result: {
          dispatchId: 'ctx_2',
          taskId: 'task_2',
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
      stdout: { ok: false, error: { code: 'not_found', message: 'Run missing' } },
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
    await client.workerStart({
      worktree: 'current',
      agent: 'antigravity',
      specFile: 'spec-2.md',
      run: 'run_1',
      retryOf: 'ctx_1',
    });

    const startArgv = fake.readCalls()[0].argv;
    const retryIdx = startArgv.indexOf('--retry-of');
    assert.ok(retryIdx !== -1);
    assert.equal(startArgv[retryIdx + 1], 'ctx_1');

    await assert.rejects(
      () => client.runUse({ runId: 'run_missing' }),
      (err) => err instanceof OrcaError && err.code === ORCA_ERROR_CODES.COMMAND_FAILED,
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
