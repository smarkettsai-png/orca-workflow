import { assertWorkflowId } from '../store/index.js';

function assertSafePath(value, label, platform) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`${label} must not contain null bytes or line breaks.`);
  }
  if (platform === 'win32') {
    if (value.includes('"') || value.includes('%')) {
      throw new Error(`${label} must not contain double quotes or "%" on win32.`);
    }
  } else if (value.includes("'")) {
    throw new Error(`${label} must not contain single quotes on ${platform}.`);
  }
}

export function buildCoordinatorCommand({
  nodePath = process.execPath,
  scriptPath,
  workflowId,
  home,
  platform = process.platform,
} = {}) {
  const safeId = assertWorkflowId(workflowId);
  assertSafePath(nodePath, 'nodePath', platform);
  assertSafePath(scriptPath, 'scriptPath', platform);
  assertSafePath(home, 'home', platform);

  if (platform === 'win32') {
    return `"${nodePath}" "${scriptPath}" ${safeId} --home "${home}" & exit`;
  }
  return `'${nodePath}' '${scriptPath}' ${safeId} --home '${home}'; exit`;
}
