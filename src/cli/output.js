export const SCHEMA_VERSION = 1;

export const EXIT_OK = 0;
export const EXIT_INPUT_ERROR = 2;
export const EXIT_ENV_MISSING = 3;
export const EXIT_STATE_CONFLICT = 4;
export const EXIT_EXECUTION_FAILURE = 5;

export const EXIT_CODES = Object.freeze({
  OK: EXIT_OK,
  INPUT_ERROR: EXIT_INPUT_ERROR,
  ENV_MISSING: EXIT_ENV_MISSING,
  STATE_CONFLICT: EXIT_STATE_CONFLICT,
  EXECUTION_FAILURE: EXIT_EXECUTION_FAILURE,
});

export function buildResponse({ ok, data = null, error = null }) {
  const isOk = Boolean(ok);
  const normalizedError =
    error === null
      ? null
      : {
          code: String(error.code),
          message: String(error.message),
        };

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: isOk,
    data: data === undefined ? null : data,
    error: isOk ? null : normalizedError,
  };
}

export function okResponse(data = null) {
  return buildResponse({ ok: true, data, error: null });
}

export function errorResponse(code, message, data = null) {
  return buildResponse({
    ok: false,
    data,
    error: { code, message },
  });
}

export function writeJson(response, exitCode, stream = process.stdout) {
  stream.write(`${JSON.stringify(response)}\n`);
  return exitCode;
}

export function writeDiagnostic(message, stream = process.stderr) {
  const text = String(message);
  stream.write(text.endsWith('\n') ? text : `${text}\n`);
}
