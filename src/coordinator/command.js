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
  takeover = false,
  generation = null,
  awaitControl = false,
} = {}) {
  const safeId = assertWorkflowId(workflowId);
  assertSafePath(nodePath, 'nodePath', platform);
  assertSafePath(scriptPath, 'scriptPath', platform);
  assertSafePath(home, 'home', platform);

  const extra = [];
  if (takeover) {
    extra.push('--takeover');
  }
  if (generation !== null && generation !== undefined) {
    if (typeof generation !== 'string' || !/^[A-Za-z0-9-]+$/.test(generation)) {
      throw new Error('generation must match /^[A-Za-z0-9-]+$/.');
    }
    extra.push('--generation', generation);
  }
  if (awaitControl) {
    extra.push('--await-control');
  }
  const extraText = extra.length > 0 ? ` ${extra.join(' ')}` : '';

  if (platform === 'win32') {
    return `"${nodePath}" "${scriptPath}" ${safeId} --home "${home}"${extraText} & exit`;
  }
  return `'${nodePath}' '${scriptPath}' ${safeId} --home '${home}'${extraText}; exit`;
}
