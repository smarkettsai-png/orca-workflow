/**
 * Create a typed Error with a stable machine-readable `code` property.
 *
 * @param {string} code
 * @param {string} message
 * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options]
 * @returns {Error & { code: string, details?: Record<string, unknown> }}
 */
export function createStoreError(code, message, options = {}) {
  const error = new Error(message, options.cause !== undefined ? { cause: options.cause } : undefined);
  error.name = 'StoreError';
  error.code = code;
  if (options.details !== undefined) {
    error.details = options.details;
  }
  return error;
}
