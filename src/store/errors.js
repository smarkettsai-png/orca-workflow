export function createStoreError(code, message, options = {}) {
  const error = new Error(message, options.cause !== undefined ? { cause: options.cause } : undefined);
  error.name = 'StoreError';
  error.code = code;
  if (options.details !== undefined) {
    error.details = options.details;
  }
  return error;
}
