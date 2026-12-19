import {
  formatWorkflowConfirmCommand,
  runWorkflowControl,
} from './control-helpers.js';

export async function resumeCommand(args, env = process.env) {
  return runWorkflowControl({
    command: 'resume',
    action: 'resume',
    args,
    env,
    confirmationMessage: (workflowId) =>
      `Resuming workflow "${workflowId}" requires explicit confirmation with --yes.`,
    confirmCommand: (workflowId) => formatWorkflowConfirmCommand('resume', workflowId),
  });
}
