import { writeFileSync, renameSync } from 'node:fs';
import { getStatusData, getRuns, listBoards } from './board.js';

function atomicWrite(filePath, content) {
  const tmp = filePath + '.tmp';
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function fmtTime(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr + (isoStr.includes('Z') || isoStr.includes('+') ? '' : 'Z'));
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(seconds) {
  if (!seconds && seconds !== 0) return '-';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

function elapsedSince(isoStr) {
  if (!isoStr) return '-';
  const start = new Date(isoStr + (isoStr.includes('Z') || isoStr.includes('+') ? '' : 'Z')).getTime();
  const secs = Math.floor((Date.now() - start) / 1000);
  return fmtDuration(Math.max(0, secs));
}

function trunc(s, max = 60) {
  if (!s) return '-';
  return s.length > max ? s.slice(0, max - 1) + '\u2026' : s;
}

function fmtEventData(raw) {
  if (!raw) return '';
  try {
    const d = JSON.parse(raw);
    return Object.entries(d).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
  } catch {
    return raw;
  }
}

function renderSummaryTable(stats) {
  const rows = ['| Status | Count |', '|--------|-------|'];
  for (const s of ['triage', 'todo', 'ready', 'running', 'blocked', 'done']) {
    rows.push(`| ${s.charAt(0).toUpperCase() + s.slice(1)} | ${stats[s] || 0} |`);
  }
  return rows.join('\n');
}

function renderRunning(columns) {
  const tasks = columns.running || [];
  if (tasks.length === 0) return '_No tasks running._';
  const lines = [
    '| ID | Title | Agent | Container | Started | Duration |',
    '|----|-------|-------|-----------|---------|----------|',
  ];
  for (const t of tasks) {
    const container = t.run?.container_name || '-';
    const started = t.run?.started_at ? fmtTime(t.run.started_at) : '-';
    const dur = t.run?.started_at ? elapsedSince(t.run.started_at) : '-';
    lines.push(`| ${t.id} | ${trunc(t.title, 40)} | ${t.assignee || '-'} | ${container} | ${started} | ${dur} |`);
  }
  return lines.join('\n');
}

function renderReady(columns) {
  const tasks = columns.ready || [];
  if (tasks.length === 0) return '_No tasks waiting._';
  const lines = [
    '| ID | Title | Agent | Priority | Depends on |',
    '|----|-------|-------|----------|------------|',
  ];
  for (const t of tasks) {
    const deps = (t.depends_on || []).map(d => d.id).join(', ') || '-';
    lines.push(`| ${t.id} | ${trunc(t.title, 40)} | ${t.assignee || '-'} | ${t.priority} | ${deps} |`);
  }
  return lines.join('\n');
}

function renderTodo(columns) {
  const tasks = columns.todo || [];
  if (tasks.length === 0) return '_No tasks waiting on dependencies._';
  const lines = [
    '| ID | Title | Agent | Priority | Waiting for |',
    '|----|-------|-------|----------|-------------|',
  ];
  for (const t of tasks) {
    const waiting = (t.depends_on || []).filter(d => d.status !== 'done').map(d => d.id).join(', ') || '-';
    lines.push(`| ${t.id} | ${trunc(t.title, 40)} | ${t.assignee || '-'} | ${t.priority} | ${waiting} |`);
  }
  return lines.join('\n');
}

function renderBlocked(columns) {
  const tasks = columns.blocked || [];
  if (tasks.length === 0) return '_No blocked tasks._';
  const lines = [
    '| ID | Title | Agent | Reason | Blocked since |',
    '|----|-------|-------|--------|---------------|',
  ];
  for (const t of tasks) {
    lines.push(`| ${t.id} | ${trunc(t.title, 40)} | ${t.assignee || '-'} | - | ${fmtTime(t.updated_at)} |`);
  }
  return lines.join('\n');
}

function renderDone(db, columns) {
  const tasks = (columns.done || []).slice(0, 20);
  if (tasks.length === 0) return '_No completed tasks yet._';
  const lines = [
    '| ID | Title | Agent | Duration | Summary |',
    '|----|-------|-------|----------|---------|',
  ];
  for (const t of tasks) {
    const runs = getRuns(db, t.id);
    const completedRun = runs.find(r => r.outcome === 'completed');
    const dur = completedRun?.duration_seconds ? fmtDuration(completedRun.duration_seconds) : '-';
    const summary = completedRun?.summary ? trunc(completedRun.summary, 50) : '-';
    lines.push(`| ${t.id} | ${trunc(t.title, 30)} | ${t.assignee || '-'} | ${dur} | ${summary} |`);
  }
  return lines.join('\n');
}

function renderTriage(columns) {
  const tasks = columns.triage || [];
  if (tasks.length === 0) return '';
  const lines = [
    '## Triage (pending decomposition)',
    '',
    '| ID | Title | Auto-decompose |',
    '|----|-------|----------------|',
  ];
  for (const t of tasks) {
    lines.push(`| ${t.id} | ${trunc(t.title, 50)} | ${t.auto_decompose ? 'Yes' : 'No'} |`);
  }
  return lines.join('\n');
}

function renderRecentEvents(events) {
  if (!events || events.length === 0) return '_No events yet._';
  const lines = [
    '| Time | Event | Task | Details |',
    '|------|-------|------|---------|',
  ];
  for (const e of events) {
    const time = fmtTime(e.created_at);
    const taskTitle = e.task_title ? trunc(e.task_title, 25) : e.task_id;
    const details = trunc(fmtEventData(e.event_data), 50);
    lines.push(`| ${time} | ${e.event_type} | ${taskTitle} | ${details} |`);
  }
  return lines.join('\n');
}

function renderResourceUsage(stats, boardCount, runningCount, maxContainers) {
  const memPerContainer = 1.5;
  const memUsed = (runningCount * memPerContainer).toFixed(1);
  const memMax = (maxContainers * memPerContainer).toFixed(1);
  const lines = [
    '| Metric | Value |',
    '|--------|-------|',
    `| Containers running | ${runningCount} / ${maxContainers} |`,
    `| Memory (est.) | ${memUsed} / ${memMax} GB |`,
    `| Active boards | ${boardCount} |`,
  ];
  return lines.join('\n');
}

export function render(db, boardId, opts = {}) {
  const outputPath = opts.outputPath || '/opt/agent-loops/data/BOARD.md';
  const maxContainers = opts.maxContainers || 3;

  const data = getStatusData(db, boardId);
  const { board, stats, columns, recent_events } = data;
  const boardCount = listBoards(db).length;

  const sections = [
    `# Agent Loops Board \u2014 ${board.name}`,
    `Updated: ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
    '',
    '## Summary',
    '',
    renderSummaryTable(stats),
    '',
    '## Running',
    '',
    renderRunning(columns),
    '',
    '## Ready (waiting)',
    '',
    renderReady(columns),
    '',
    '## Todo (blocked by dependencies)',
    '',
    renderTodo(columns),
    '',
    '## Blocked (needs human input)',
    '',
    renderBlocked(columns),
    '',
    '## Done (last 20)',
    '',
    renderDone(db, columns),
    '',
  ];

  const triage = renderTriage(columns);
  if (triage) {
    sections.push(triage, '');
  }

  sections.push(
    '## Recent Events (last 15)',
    '',
    renderRecentEvents(recent_events),
    '',
    '## Resource Usage',
    '',
    renderResourceUsage(stats, boardCount, stats.running || 0, maxContainers),
    '',
  );

  const md = sections.join('\n');
  atomicWrite(outputPath, md);
  return md;
}

export function renderSummary(db, boardId) {
  const stats = getStatusData(db, boardId).stats;
  return renderSummaryTable(stats);
}

export function renderEvents(db, boardId, limit = 15) {
  const data = getStatusData(db, boardId);
  return renderRecentEvents(data.recent_events.slice(0, limit));
}
