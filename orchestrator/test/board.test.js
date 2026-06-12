import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  init, reset, createTask, updateTask, getTask, listTasks, deleteTask,
  addLink, removeLink, getParents, getChildren, getDependenciesReady,
  createRun, completeRun, failRun, blockRun, heartbeat, getRuns, getActiveRun,
  promoteReady, claimNextReady, reclaimStale, incrementFailure,
  autoDecomposeCandidates, getWorkerContext, addComment, getComments,
  emitEvent, getEvents, createBoard, listBoards, getBoard, getBoardStats,
  getStatusData,
} from '../src/board.js';

const TMP = join('/tmp', 'agent-loops-test-' + process.pid);

before(() => mkdirSync(TMP, { recursive: true }));
after(() => rmSync(TMP, { recursive: true }));

function freshDb() {
  const path = join(TMP, `test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = init(path);
  return { db, close: () => db.close() };
}

describe('init', () => {
  it('creates database with default board', () => {
    const { db, close } = freshDb();
    const board = db.prepare("SELECT * FROM boards WHERE slug = 'default'").get();
    assert.ok(board);
    assert.equal(board.name, 'Default Board');
    close();
  });

  it('enables WAL mode and foreign keys', () => {
    const { db, close } = freshDb();
    const jm = db.pragma('journal_mode', { simple: true });
    assert.equal(jm, 'wal');
    const fk = db.pragma('foreign_keys', { simple: true });
    assert.equal(fk, 1);
    close();
  });

  it('is idempotent on repeated init', () => {
    const path = join(TMP, 'idempotent.db');
    const db1 = init(path);
    db1.close();
    const db2 = init(path);
    const count = db2.prepare('SELECT COUNT(*) as c FROM boards').get().c;
    assert.equal(count, 1);
    db2.close();
  });
});

describe('reset', () => {
  it('clears all tasks for a board but keeps board', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'A', board_id: 1 });
    createTask(db, { title: 'B', board_id: 1 });
    reset(db, 1);
    const tasks = listTasks(db, 1);
    assert.equal(tasks.length, 0);
    close();
  });
});

describe('createTask', () => {
  it('creates a task with defaults', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Test task' });
    assert.ok(t.id.startsWith('t_'));
    assert.equal(t.title, 'Test task');
    assert.equal(t.status, 'triage');
    assert.equal(t.priority, 2);
    assert.equal(t.max_retries, 2);
    assert.equal(t.auto_decompose, 1);
    close();
  });

  it('creates task with all fields', () => {
    const { db, close } = freshDb();
    const t = createTask(db, {
      title: 'Full task',
      body: 'Description',
      assignee: 'maker-coder',
      status: 'ready',
      priority: 0,
      tenant: 'acme',
      repo_url: 'https://github.com/acme/app',
      repo_branch: 'dev',
      max_retries: 5,
      goal_mode: 1,
      goal_max_turns: 50,
    });
    assert.equal(t.assignee, 'maker-coder');
    assert.equal(t.status, 'ready');
    assert.equal(t.priority, 0);
    assert.equal(t.tenant, 'acme');
    assert.equal(t.repo_branch, 'dev');
    assert.equal(t.goal_mode, 1);
    assert.equal(t.goal_max_turns, 50);
    close();
  });

  it('respects idempotency_key', () => {
    const { db, close } = freshDb();
    const t1 = createTask(db, { title: 'First', idempotency_key: 'key-1' });
    const t2 = createTask(db, { title: 'Second', idempotency_key: 'key-1' });
    assert.equal(t1.id, t2.id);
    assert.equal(t2.title, 'First');
    close();
  });

  it('emits created event', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Event test' });
    const events = getEvents(db, t.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, 'created');
    close();
  });
});

describe('updateTask', () => {
  it('updates allowed fields', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Before' });
    const updated = updateTask(db, t.id, { title: 'After', status: 'ready', priority: 0 });
    assert.equal(updated.title, 'After');
    assert.equal(updated.status, 'ready');
    assert.equal(updated.priority, 0);
    close();
  });

  it('ignores disallowed fields and returns null', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Test' });
    const updated = updateTask(db, t.id, { id: 'hacked', evil: 'data' });
    assert.equal(updated, null);
    const unchanged = getTask(db, t.id);
    assert.equal(unchanged.title, 'Test');
    close();
  });

  it('updates fields correctly', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Test' });
    const updated = updateTask(db, t.id, { status: 'todo', title: 'Updated' });
    assert.equal(updated.status, 'todo');
    assert.equal(updated.title, 'Updated');
    close();
  });
});

describe('getTask', () => {
  it('returns null for nonexistent task', () => {
    const { db, close } = freshDb();
    assert.equal(getTask(db, 't_nonexistent'), null);
    close();
  });

  it('returns task with parents, children, run, comments', () => {
    const { db, close } = freshDb();
    const parent = createTask(db, { title: 'Parent', status: 'done' });
    const child = createTask(db, { title: 'Child', parent_id: parent.id });
    addLink(db, parent.id, child.id);
    createRun(db, child.id, { model: 'claude-sonnet' });
    addComment(db, child.id, 'dispatcher', 'Starting work');

    const result = getTask(db, child.id);
    assert.equal(result.parents.length, 1);
    assert.equal(result.parents[0].id, parent.id);
    assert.equal(result.children.length, 0);
    assert.ok(result.active_run);
    assert.equal(result.comments.length, 1);
    close();
  });
});

describe('listTasks', () => {
  it('filters by status, assignee, tenant', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'A', status: 'ready', assignee: 'coder', tenant: 'acme' });
    createTask(db, { title: 'B', status: 'running', assignee: 'coder', tenant: 'other' });
    createTask(db, { title: 'C', status: 'ready', assignee: 'qa', tenant: 'acme' });

    const ready = listTasks(db, 1, { status: 'ready' });
    assert.equal(ready.length, 2);

    const byAssignee = listTasks(db, 1, { assignee: 'coder' });
    assert.equal(byAssignee.length, 2);

    const byTenant = listTasks(db, 1, { tenant: 'acme' });
    assert.equal(byTenant.length, 2);
    close();
  });

  it('filters root tasks with parent_id null', () => {
    const { db, close } = freshDb();
    const parent = createTask(db, { title: 'Parent' });
    createTask(db, { title: 'Child', parent_id: parent.id });

    const roots = listTasks(db, 1, { parent_id: null });
    assert.equal(roots.length, 1);
    assert.equal(roots[0].title, 'Parent');
    close();
  });

  it('supports limit and offset', () => {
    const { db, close } = freshDb();
    for (let i = 0; i < 5; i++) createTask(db, { title: `T${i}` });
    const page1 = listTasks(db, 1, { limit: 2, offset: 0 });
    const page2 = listTasks(db, 1, { limit: 2, offset: 2 });
    assert.equal(page1.length, 2);
    assert.equal(page2.length, 2);
    assert.notEqual(page1[0].id, page2[0].id);
    close();
  });
});

describe('deleteTask', () => {
  it('removes task and cascades', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'To delete' });
    addComment(db, t.id, 'user', 'bye');
    deleteTask(db, t.id);
    assert.equal(getTask(db, t.id), null);
    close();
  });
});

describe('task links', () => {
  it('prevents self-link', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Self' });
    assert.throws(() => addLink(db, t.id, t.id), /Cannot link task to itself/);
    close();
  });

  it('prevents cycles', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A' });
    const b = createTask(db, { title: 'B' });
    const c = createTask(db, { title: 'C' });
    addLink(db, a.id, b.id);
    addLink(db, b.id, c.id);
    assert.throws(() => addLink(db, c.id, a.id), /cycle/);
    close();
  });

  it('getParents and getChildren work', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A' });
    const b = createTask(db, { title: 'B' });
    addLink(db, a.id, b.id);
    assert.equal(getParents(db, b.id).length, 1);
    assert.equal(getChildren(db, a.id).length, 1);
    close();
  });

  it('removeLink works', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A' });
    const b = createTask(db, { title: 'B' });
    addLink(db, a.id, b.id);
    removeLink(db, a.id, b.id);
    assert.equal(getParents(db, b.id).length, 0);
    close();
  });
});

describe('getDependenciesReady', () => {
  it('returns true for tasks with no dependencies', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'Solo' });
    assert.equal(getDependenciesReady(db, t.id), true);
    close();
  });

  it('returns false when a parent is not done', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A', status: 'running' });
    const b = createTask(db, { title: 'B', status: 'todo' });
    addLink(db, a.id, b.id);
    assert.equal(getDependenciesReady(db, b.id), false);
    close();
  });

  it('returns true when all parents are done', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A', status: 'done' });
    const b = createTask(db, { title: 'B', status: 'done' });
    const c = createTask(db, { title: 'C', status: 'todo' });
    addLink(db, a.id, c.id);
    addLink(db, b.id, c.id);
    assert.equal(getDependenciesReady(db, c.id), true);
    close();
  });
});

describe('task runs', () => {
  it('creates and completes a run', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id, { model: 'claude-sonnet', container_id: 'abc123' });
    assert.ok(r.id.startsWith('r_'));
    assert.equal(r.outcome, 'active');
    assert.equal(r.model, 'claude-sonnet');

    const completed = completeRun(db, r.id, 'All tests pass', { files_changed: 3 });
    assert.equal(completed.outcome, 'completed');
    assert.equal(completed.summary, 'All tests pass');
    assert.ok(completed.duration_seconds >= 0);

    const task = getTask(db, t.id);
    assert.equal(task.status, 'done');
    close();
  });

  it('fails a run', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id);
    const failed = failRun(db, r.id, 'container OOM');
    assert.equal(failed.outcome, 'crashed');
    assert.equal(failed.error, 'container OOM');
    close();
  });

  it('detects spawn failures', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id);
    const failed = failRun(db, r.id, 'spawn timeout');
    assert.equal(failed.outcome, 'spawn_failed');
    close();
  });

  it('blocks a run', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id);
    const blocked = blockRun(db, r.id, 'need API key');
    assert.equal(blocked.outcome, 'blocked');

    const task = getTask(db, t.id);
    assert.equal(task.status, 'blocked');
    close();
  });

  it('heartbeat updates heartbeat_at', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id);
    db.prepare("UPDATE task_runs SET heartbeat_at = datetime('now', '-5 minutes') WHERE id = ?").run(r.id);
    const before = db.prepare('SELECT heartbeat_at FROM task_runs WHERE id = ?').get(r.id).heartbeat_at;
    heartbeat(db, r.id);
    const after = db.prepare('SELECT heartbeat_at FROM task_runs WHERE id = ?').get(r.id).heartbeat_at;
    assert.notEqual(after, before);
    close();
  });

  it('getActiveRun returns null/undefined when no active run', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id);
    assert.ok(getActiveRun(db, t.id));
    completeRun(db, r.id, 'done');
    assert.ok(!getActiveRun(db, t.id));
    close();
  });

  it('getRuns returns history', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r1 = createRun(db, t.id, { model: 'm1' });
    completeRun(db, r1.id, 'first');
    const r2 = createRun(db, t.id, { model: 'm2' });

    const runs = getRuns(db, t.id);
    assert.equal(runs.length, 2);
    const ids = runs.map(r => r.id);
    assert.ok(ids.includes(r1.id));
    assert.ok(ids.includes(r2.id));
    close();
  });
});

describe('promoteReady', () => {
  it('promotes todo tasks with satisfied deps to ready', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A', status: 'done' });
    const b = createTask(db, { title: 'B', status: 'todo' });
    addLink(db, a.id, b.id);

    const count = promoteReady(db, 1);
    assert.equal(count, 1);

    const task = getTask(db, b.id);
    assert.equal(task.status, 'ready');
    close();
  });

  it('does not promote tasks with unsatisfied deps', () => {
    const { db, close } = freshDb();
    const a = createTask(db, { title: 'A', status: 'running' });
    const b = createTask(db, { title: 'B', status: 'todo' });
    addLink(db, a.id, b.id);

    promoteReady(db, 1);

    const task = getTask(db, b.id);
    assert.equal(task.status, 'todo');
    close();
  });
});

describe('claimNextReady', () => {
  it('claims highest priority ready task', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'Low', status: 'ready', priority: 3 });
    createTask(db, { title: 'High', status: 'ready', priority: 0 });
    createTask(db, { title: 'Mid', status: 'ready', priority: 1 });

    const claimed = claimNextReady(db, 1);
    assert.equal(claimed.title, 'High');
    assert.equal(claimed.status, 'running');
    close();
  });

  it('returns null when no ready tasks', () => {
    const { db, close } = freshDb();
    assert.equal(claimNextReady(db, 1), null);
    close();
  });
});

describe('reclaimStale', () => {
  it('reclaims tasks with stale heartbeats', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running' });
    const r = createRun(db, t.id, { model: 'test' });

    db.prepare("UPDATE task_runs SET heartbeat_at = datetime('now', '-120 minutes') WHERE id = ?").run(r.id);

    const count = reclaimStale(db, 1, 60);
    assert.equal(count, 1);

    const task = getTask(db, t.id);
    assert.equal(task.status, 'ready');
    close();
  });

  it('gives up after max retries', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', status: 'running', max_retries: 1 });
    const r = createRun(db, t.id);
    db.prepare("UPDATE task_runs SET heartbeat_at = datetime('now', '-120 minutes') WHERE id = ?").run(r.id);
    updateTask(db, t.id, { failure_count: 1 });

    const count = reclaimStale(db, 1, 60);
    assert.equal(count, 0);

    const task = getTask(db, t.id);
    assert.equal(task.status, 'gave_up');
    close();
  });
});

describe('incrementFailure', () => {
  it('increments failure count', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', max_retries: 3 });
    const count = incrementFailure(db, t.id);
    assert.equal(count, 1);
    close();
  });

  it('gives up at max retries', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T', max_retries: 2 });
    incrementFailure(db, t.id);
    const count = incrementFailure(db, t.id);
    assert.equal(count, 2);
    const task = getTask(db, t.id);
    assert.equal(task.status, 'gave_up');
    close();
  });
});

describe('autoDecomposeCandidates', () => {
  it('returns triage tasks with auto_decompose on', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'A', status: 'triage', auto_decompose: 1 });
    createTask(db, { title: 'B', status: 'triage', auto_decompose: 0 });
    createTask(db, { title: 'C', status: 'ready' });

    const candidates = autoDecomposeCandidates(db, 1);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].title, 'A');
    close();
  });
});

describe('getWorkerContext', () => {
  it('returns full context for an agent', () => {
    const { db, close } = freshDb();
    const parent = createTask(db, { title: 'Parent', status: 'done' });
    const child = createTask(db, { title: 'Child', parent_id: parent.id, body: 'Do the thing', workspace_path: '/ws' });
    addLink(db, parent.id, child.id);

    const pr = createRun(db, parent.id, { model: 'sonnet' });
    completeRun(db, pr.id, 'Parent done', { artifact: 'output.txt' });

    const cr = createRun(db, child.id);
    failRun(db, cr.id, 'timeout');
    addComment(db, child.id, 'dispatcher', 'Try again with more time');

    const ctx = getWorkerContext(db, child.id);
    assert.equal(ctx.task.title, 'Child');
    assert.equal(ctx.parents.length, 1);
    assert.equal(ctx.parents[0].latest_run.summary, 'Parent done');
    assert.equal(ctx.prior_attempts.length, 1);
    assert.equal(ctx.prior_attempts[0].outcome, 'crashed');
    assert.equal(ctx.comments.length, 1);
    assert.equal(ctx.workspace_path, '/ws');
    close();
  });

  it('returns null for nonexistent task', () => {
    const { db, close } = freshDb();
    assert.equal(getWorkerContext(db, 't_nope'), null);
    close();
  });
});

describe('comments', () => {
  it('adds and retrieves comments', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T' });
    const c = addComment(db, t.id, 'user', 'Hello');
    assert.ok(c.id.startsWith('c_'));
    assert.equal(c.author, 'user');

    const comments = getComments(db, t.id);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].body, 'Hello');
    close();
  });
});

describe('events', () => {
  it('tracks event history', () => {
    const { db, close } = freshDb();
    const t = createTask(db, { title: 'T' });
    updateTask(db, t.id, { status: 'ready' });
    updateTask(db, t.id, { status: 'running' });

    const events = getEvents(db, t.id, 10);
    assert.ok(events.length >= 3);
    const types = events.map(e => e.event_type);
    assert.ok(types.includes('created'));
    assert.ok(types.includes('updated'));
    close();
  });
});

describe('boards', () => {
  it('creates and lists boards', () => {
    const { db, close } = freshDb();
    createBoard(db, 'project-x', 'Project X', 'Secret stuff');
    const boards = listBoards(db);
    assert.equal(boards.length, 2);
    const found = getBoard(db, 'project-x');
    assert.equal(found.name, 'Project X');
    close();
  });

  it('getBoardStats returns counts per status', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'A', status: 'ready' });
    createTask(db, { title: 'B', status: 'ready' });
    createTask(db, { title: 'C', status: 'done' });

    const stats = getBoardStats(db, 1);
    assert.equal(stats.ready, 2);
    assert.equal(stats.done, 1);
    assert.equal(stats.running, 0);
    close();
  });
});

describe('getStatusData', () => {
  it('returns board data grouped by status with active runs', () => {
    const { db, close } = freshDb();
    const t1 = createTask(db, { title: 'Running', status: 'running', assignee: 'coder' });
    createRun(db, t1.id, { model: 'sonnet' });
    createTask(db, { title: 'Ready', status: 'ready' });
    createTask(db, { title: 'Done', status: 'done' });

    const data = getStatusData(db, 1);
    assert.ok(data.board);
    assert.equal(data.stats.running, 1);
    assert.equal(data.columns.running.length, 1);
    assert.ok(data.columns.running[0].run);
    assert.equal(data.columns.ready.length, 1);
    assert.equal(data.columns.done.length, 1);
    assert.ok(data.recent_events.length > 0);
    close();
  });
});
