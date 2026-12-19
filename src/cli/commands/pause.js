import {
  formatWorkflowConfirmCommand,
  runWorkflowControl,
} from './control-helpers.js';

export async function pauseCommand(args, env = process.env) {
  return runWorkflowControl({
    command: 'pause',
    action: 'pause',
    args,
    env,
    confirmationMessage: (workflowId) =>
      `Pausing workflow "${workflowId}" requires explicit confirmation with --yes.`,
    confirmCommand: (workflowId) => formatWorkflowConfirmCommand('pause', workflowId),
  });
}
