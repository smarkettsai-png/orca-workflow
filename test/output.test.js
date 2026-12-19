import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXIT_CODES,
  EXIT_ENV_MISSING,
  EXIT_EXECUTION_FAILURE,
  EXIT_INPUT_ERROR,
  EXIT_OK,
  EXIT_STATE_CONFLICT,
  SCHEMA_VERSION,
  buildResponse,
  errorResponse,
  okResponse,
  writeDiagnostic,
  writeJson,
} from '../src/cli/output.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

function createMemoryStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
    },
    read() {
      return chunks.join('');
    },
  };
}

test('output constants match SPEC and W0 contract', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    assert.equal(SCHEMA_VERSION, 1);
    assert.equal(EXIT_OK, 0);
    assert.equal(EXIT_INPUT_ERROR, 2);
    assert.equal(EXIT_ENV_MISSING, 3);
    assert.equal(EXIT_STATE_CONFLICT, 4);
    assert.equal(EXIT_EXECUTION_FAILURE, 5);
    assert.deepEqual(EXIT_CODES, {
      OK: 0,
      INPUT_ERROR: 2,
      ENV_MISSING: 3,
      STATE_CONFLICT: 4,
      EXECUTION_FAILURE: 5,
    });
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('response builders produce versioned envelope', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    assert.deepEqual(okResponse({ status: 'ready' }), {
      schemaVersion: 1,
      ok: true,
      data: { status: 'ready' },
      error: null,
    });

    assert.deepEqual(errorResponse('BAD_INPUT', 'invalid field'), {
      schemaVersion: 1,
      ok: false,
      data: null,
      error: { code: 'BAD_INPUT', message: 'invalid field' },
    });

    assert.deepEqual(
      errorResponse('AGENT_MISSING', 'missing agent', { missing: ['antigravity'] }),
      {
        schemaVersion: 1,
        ok: false,
        data: { missing: ['antigravity'] },
        error: { code: 'AGENT_MISSING', message: 'missing agent' },
      },
    );

    assert.deepEqual(buildResponse({ ok: true, error: { code: 'IGNORED', message: 'x' } }), {
      schemaVersion: 1,
      ok: true,
      data: null,
      error: null,
    });

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('writeJson writes single JSON line to stdout and writeDiagnostic targets stderr', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();

    const exitCode = writeJson(okResponse({ hello: '世界' }), EXIT_OK, stdout);
    writeDiagnostic('diagnostic note', stderr);

    assert.equal(exitCode, EXIT_OK);
    const outText = stdout.read();
    assert.equal(outText.endsWith('\n'), true);
    assert.equal(outText.trim().includes('\n'), false);
    assert.deepEqual(JSON.parse(outText), {
      schemaVersion: 1,
      ok: true,
      data: { hello: '世界' },
      error: null,
    });
    assert.equal(stderr.read(), 'diagnostic note\n');
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
