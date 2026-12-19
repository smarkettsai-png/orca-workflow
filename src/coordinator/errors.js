export function createCoordinatorError(code, exitCode, message, details = {}, cause) {
  const error = new Error(message, cause !== undefined ? { cause } : undefined);
  error.name = 'CoordinatorError';
  error.code = code;
  error.exitCode = exitCode;
  error.details = details && typeof details === 'object' ? details : {};
  return error;
}
