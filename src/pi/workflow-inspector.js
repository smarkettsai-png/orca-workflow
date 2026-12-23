import { formatElapsed, truncateLine, visibleWidth, wrapLine } from './screen.js';

const STEP_GLYPHS = {
  accepted: '✔',
  failed: '✘',
  rejected: '✘',
  skipped: '–',
  stopped: '–',
  unknown: '?',
  running: '●',
  dispatching: '◌',
  waiting_human: '!',
  awaiting_acceptance: '!',
  stopping: '◌',
};
const DONE = new Set(['accepted', 'failed', 'rejected', 'skipped', 'stopped', 'cancelled', 'unknown']);
const TERMINAL_BLOCKING = new Set(['failed', 'skipped', 'cancelled']);
const DEPENDENCY_REASON = /^(?:dependency\s+"|blocked by dependencies:\s)/i;
const ATTENTION = { waiting_human: 'reply', awaiting_acceptance: 'accept' };
const STATUS_LABELS = { waiting_human: 'waiting for reply', awaiting_acceptance: 'awaiting acceptance' };
const CONTROLS = ['↑↓ select', '←→ pane', '↵ open tab', 'x stop', 'm manage', 'esc close'];

export function groupWorkflowSteps(plan, steps, { settled = false } = {}) {
  const definitions = plan?.steps ?? [];
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const sourceOrder = new Set([...definitions.map((step) => step.id), ...byId.keys()]);
  const usesLabels = definitions.some((step) => step.phase);
  const depths = new Map();
  const groups = new Map();

  function depth(step) {
    if (!step) return 0;
    if (!depths.has(step.stepId)) {
      depths.set(step.stepId, 0);
      const parentDepth = (step.dependsOn ?? []).reduce((max, id) => Math.max(max, depth(byId.get(id))), 0);
      depths.set(step.stepId, parentDepth + 1);
    }
    return depths.get(step.stepId);
  }

  if (usesLabels) {
    for (const { phase } of definitions) {
      if (phase && !groups.has(phase)) groups.set(phase, []);
    }
  }
  for (const id of sourceOrder) {
    const step = byId.get(id);
    if (!step) continue;
    const key = usesLabels ? (step.phase ?? 'Other') : depth(step);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(step);
  }
  const blockerCache = new Map();
  const visiting = new Set();

  function resolveBlockers(stepId) {
    if (blockerCache.has(stepId)) return blockerCache.get(stepId);
    if (visiting.has(stepId)) return [];
    const step = byId.get(stepId);
    if (!step) return [];
    visiting.add(stepId);
    const roots = new Set();
    for (const depId of step.dependsOn ?? []) {
      const dep = byId.get(depId);
      if (!dep) continue;
      const depStatus = dep.rawStatus ?? dep.status;
      if (TERMINAL_BLOCKING.has(depStatus)) {
        roots.add(depId);
      } else if (depStatus === 'pending') {
        for (const rootId of resolveBlockers(depId)) roots.add(rootId);
      }
    }
    visiting.delete(stepId);
    const result = [...roots];
    blockerCache.set(stepId, result);
    return result;
  }

  function resolvePendingNote(step) {
    if (step.status !== 'pending') return null;
    const blockerIds = resolveBlockers(step.stepId);
    if (blockerIds.length > 0) {
      const titles = blockerIds.map((id) => byId.get(id)?.title ?? id);
      return { kind: 'blocked', label: `blocked by ${titles.join(', ')}` };
    }
    const reason = typeof step.reason === 'string' ? step.reason.trim() : '';
    if (!reason) return null;
    if (DEPENDENCY_REASON.test(reason)) {
      return { kind: 'blocked', label: `blocked: ${reason.replace(/\.$/, '')}` };
    }
    if (settled) return null;
    const detail = reason.replace(/^waiting\s+for\s+/i, '').replace(/\.$/, '').trim();
    return { kind: 'waiting', label: detail ? `waiting: ${detail}` : 'waiting' };
  }

  const entries = [...groups];
  if (!usesLabels) entries.sort(([a], [b]) => a - b);
  return entries.map(([key, members]) => {
    const enriched = members.map((step) => {
      const pendingNote = resolvePendingNote(step);
      return pendingNote ? { ...step, pendingNote } : step;
    });
    return {
      name: usesLabels ? key : `Stage ${key}`,
      steps: enriched,
      done: enriched.filter((step) => DONE.has(step.status)).length,
      blocked: enriched.filter((step) => step.pendingNote?.kind === 'blocked').length,
      failed: enriched.some((step) => DONE.has(step.status) && step.status !== 'accepted'),
    };
  });
}

export function workflowProgress(phases) {
  const steps = phases.flatMap((phase) => phase.steps);
  const done = phases.reduce((total, phase) => total + phase.done, 0);
  const total = steps.length;
  const active = phases.findIndex((phase) => phase.steps.some((step) => step.active));
  const unfinished = phases.findIndex((phase) => phase.done < phase.steps.length);
  const current = active >= 0 ? active : unfinished >= 0 ? unfinished : phases.length - 1;
  const attention = [...new Set(steps.map((step) => ATTENTION[step.status]).filter(Boolean))].join('/');
  return { done, total, current, attention };
}

function align(left, right, width) {
  if (!right) return truncateLine(left, width);
  const available = width - visibleWidth(right) - 1;
  if (available < 1) return truncateLine(left, width);
  const text = truncateLine(left, available);
  return `${text}${' '.repeat(width - visibleWidth(text) - visibleWidth(right))}${right}`;
}

function fitTitle(title, suffix, width, prefix = '') {
  const available = width - visibleWidth(prefix) - visibleWidth(suffix) - 1;
  if (available < 3) return truncateLine(`${prefix}${title} ${suffix}`, width);
  return `${prefix}${truncateLine(title, available)} ${suffix}`;
}

function workflowElapsed(workflow, now) {
  return formatElapsed(workflow.startedAt, workflow.endedAt, now);
}

export function renderWorkflowStrip(row, width, { focused, selected, theme, now }) {
  const { done, total, current, attention } = row.progress;
  const barWidth = width >= 70 ? 20 : 8;
  const filled = total ? Math.round(done / total * barWidth) : 0;
  const bar = `${'▰'.repeat(filled)}${'▱'.repeat(barWidth - filled)}`;
  const marker = STEP_GLYPHS[row.status] ?? (row.status === 'succeeded' ? '✔' : row.status === 'cancelled' ? '–' : '◌');
  const prefix = `${focused ? (selected ? '› ' : '  ') : ''}${marker} `;
  const elapsed = workflowElapsed(row, now);
  const leftWidth = width - visibleWidth(elapsed) - 1;
  const phase = row.phases[current];
  const position = phase ? ` (${current + 1}/${row.phases.length})` : '';
  const hint = attention ? ` · ${attention}` : '';
  const count = `${done}/${total} agents`;
  const summary = `${bar} ${count}`;
  const phaseWidth = leftWidth - visibleWidth(`${prefix}${summary}${position}${hint}`) - 11;
  const phaseText = phase && phaseWidth >= 1 ? ` · ${truncateLine(phase.name, phaseWidth)}${position}` : position;
  const suffix = `${leftWidth < 32 ? count : summary}${phaseText}${hint}`;
  const line = align(fitTitle(row.title, suffix, Math.max(1, leftWidth), prefix), elapsed, width);
  return selected && theme ? theme.fg('accent', line) : line;
}

function windowed(rows, selected, limit) {
  const top = Math.min(Math.max(0, selected - limit + 1), Math.max(0, rows.length - limit));
  return rows.slice(top, top + limit);
}

function pad(text, width) {
  const fitted = truncateLine(text, width);
  return fitted + ' '.repeat(width - visibleWidth(fitted));
}

function overlayFooter(confirmation, width) {
  if (confirmation) return width >= 20 ? confirmation.flatMap((line) => wrapLine(line, width)) : confirmation;
  const lines = [];
  let line = '';
  for (const control of CONTROLS) {
    const next = line ? `${line} · ${control}` : control;
    if (line && visibleWidth(next) > width) {
      lines.push(line);
      line = control;
    } else {
      line = next;
    }
  }
  return [...lines, line];
}

export function renderWorkflowOverlay(workflow, selection, width, { height, now, confirmation }) {
  const { phaseIndex, stepIndex, pane } = selection;
  const phase = workflow.phases[phaseIndex];
  const { done, total } = workflow.progress;
  const header = [workflow.title, `${done}/${total} agents · ${workflowElapsed(workflow, now)} · ${workflow.status}`];
  const footer = overlayFooter(confirmation, width);
  const agentCount = phase?.steps.length ?? 0;
  const agentHeading = `${phase ? `${phase.name} · ` : ''}${agentCount} ${agentCount === 1 ? 'agent' : 'agents'}`;
  const phaseRows = (size) => workflow.phases.map((entry, index) => {
    const marker = entry.failed
      ? '✘'
      : entry.done === entry.steps.length
        ? '✔'
        : entry.done + (entry.blocked ?? 0) === entry.steps.length
          ? '–'
          : index + 1;
    const cursor = index === phaseIndex ? (pane === 'phases' ? '›' : '•') : ' ';
    return align(`${cursor} ${marker} ${entry.name}`, `${entry.done}/${entry.steps.length}`, size);
  });
  const compact = width < 58;
  const agentRows = (size) => (phase?.steps ?? []).map((step, index) => {
    const glyph = STEP_GLYPHS[step.status] ?? (step.pendingNote?.kind === 'blocked' ? '–' : step.pendingNote?.kind === 'waiting' ? '◌' : '·');
    const prefix = `${pane === 'agents' && index === stepIndex ? '›' : ' '} ${glyph} `;
    const elapsed = formatElapsed(step.startedAt, step.endedAt, now);
    const status = step.pendingNote?.label ?? STATUS_LABELS[step.status] ?? step.status;
    const details = `${step.agent} · ${status}`;
    if (compact) return [truncateLine(`${prefix}${step.title}`, size), align(`  ${details}`, elapsed, size)];
    const leftWidth = Math.max(1, size - visibleWidth(elapsed) - 1);
    if (step.pendingNote) {
      const suffix = `· ${details}`;
      const available = leftWidth - visibleWidth(prefix) - visibleWidth(suffix) - 1;
      const row = available >= 12
        ? `${prefix}${truncateLine(step.title, available)} ${suffix}`
        : truncateLine(`${prefix}${step.title} ${suffix}`, leftWidth);
      return [align(row, elapsed, size)];
    }
    return [align(fitTitle(step.title, `· ${details}`, leftWidth, prefix), elapsed, size)];
  });

  let body;
  if (compact) {
    const limit = Math.max(1, height - header.length - footer.length - 1);
    body = pane === 'phases'
      ? ['Phases', ...windowed(phaseRows(width), phaseIndex, limit)]
      : [agentHeading, ...windowed(agentRows(width), stepIndex, Math.max(1, Math.floor(limit / 2))).flat()];
  } else {
    const left = Math.min(24, Math.floor(width / 3));
    const right = width - left - 3;
    const limit = Math.max(1, height - header.length - footer.length - 3);
    const phases = windowed(phaseRows(left), phaseIndex, limit);
    const agents = windowed(agentRows(right), stepIndex, limit).flat();
    const heading = (label, size) => pad(` ${label} `, size).replace(/ +$/, (space) => '─'.repeat(space.length));
    body = [`╭${heading('Phases', left)}┬${heading(agentHeading, right)}╮`];
    for (let i = 0; i < Math.max(phases.length, agents.length, 1); i += 1) {
      body.push(`│${pad(phases[i] ?? '', left)}│${pad(agents[i] ?? '', right)}│`);
    }
    body.push(`╰${'─'.repeat(left)}┴${'─'.repeat(right)}╯`);
  }
  return [...header, ...body, ...footer].map((line) => truncateLine(line, width));
}
