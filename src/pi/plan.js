function invalidArgument(message) {
  const error = new Error(message);
  error.code = 'INVALID_ARGUMENT';
  return error;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function buildAgentPlan({ agent, task } = {}) {
  if (!isNonEmptyString(agent)) {
    throw invalidArgument('agent must be a non-empty string.');
  }
  if (!isNonEmptyString(task)) {
    throw invalidArgument('task must be a non-empty string.');
  }
  return {
    version: 1,
    steps: [
      {
        id: 'task',
        agent,
        task,
        access: 'read',
        accept: 'report',
      },
    ],
  };
}
