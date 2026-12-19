import { formatStopConfirmCommand } from '../args.js';
import { runWorkflowControl } from './control-helpers.js';

export async function stopCommand(args, env = process.env) {
  return runWorkflowControl({
    command: 'stop',
    action: 'stop',
    args,
    env,
    confirmationMessage: (workflowId) =>
      `Stopping workflow "${workflowId}" requires explicit confirmation with --yes.`,
    confirmCommand: (workflowId) => formatStopConfirmCommand(workflowId),
  });
}
