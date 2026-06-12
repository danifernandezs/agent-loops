import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA_VERSION = 1;

const MIGRATIONS = [
  {
    version: 1,
    up: `
      CREATE TABLE IF NOT EXISTS boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        board_id INTEGER NOT NULL REFERENCES boards(id),
        parent_id TEXT REFERENCES tasks(id),
        title TEXT NOT NULL,
        body TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'triage' CHECK(status IN ('triage','todo','ready','running','blocked','done','archived','gave_up')),
        priority INTEGER DEFAULT 2 CHECK(priority BETWEEN 0 AND 4),
        tenant TEXT,
        repo_url TEXT,
        repo_branch TEXT DEFAULT 'main',
        workspace_path TEXT,
        idempotency_key TEXT UNIQUE,
        max_retries INTEGER DEFAULT 10,
        failure_count INTEGER DEFAULT 0,
        goal_mode INTEGER DEFAULT 0,
        goal_max_turns INTEGER DEFAULT 20,
        callback_url TEXT,
        auto_decompose INTEGER DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(board_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(board_id, assignee, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_tenant ON tasks(board_id, tenant);

      CREATE TABLE IF NOT EXISTS task_links (
        parent_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        child_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (parent_id, child_id)
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        container_id TEXT,
        container_name TEXT,
        model TEXT,
        outcome TEXT NOT NULL DEFAULT 'active' CHECK(outcome IN ('active','completed','blocked','crashed','spawn_failed','gave_up','cancelled')),
        summary TEXT,
        metadata TEXT,
        error TEXT,
        heartbeat_at TEXT,
        started_at TEXT DEFAULT (datetime('now')),
        ended_at TEXT,
        duration_seconds INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_runs_outcome ON task_runs(task_id, outcome);

      CREATE TABLE IF NOT EXISTS task_comments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_comments_task ON task_comments(task_id);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        event_data TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id);
      CREATE INDEX IF NOT EXISTS idx_events_time ON task_events(created_at);

      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `,
  },
];

const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

function generateId(prefix) {
  let id = '';
  const bytes = randomBytes(7);
  for (let i = 0; i < 7; i++) {
    id += CHARS[bytes[i] % CHARS.length];
  }
  return `${prefix}${id}`;
}

export function init(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);

  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  db.exec(MIGRATIONS[0].up);

  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
  const current = row ? parseInt(row.value, 10) : 0;

  if (current < SCHEMA_VERSION) {
    const runMigration = db.transaction(() => {
      for (const m of MIGRATIONS) {
        if (m.version > current) {
          if (typeof m.up === 'function') m.up(db);
          else db.exec(m.up);
        }
      }
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    });
    runMigration();
  }

  const defaultBoard = db.prepare("SELECT id FROM boards WHERE slug = 'default'").get();
  if (!defaultBoard) {
    db.prepare("INSERT INTO boards (slug, name, description) VALUES ('default', 'Default Board', 'Main task board')").run();
  }

  return db;
}

export function reset(db, boardId) {
  const run = db.transaction(() => {
    const tasks = db.prepare('SELECT id FROM tasks WHERE board_id = ?').all(boardId);
    for (const t of tasks) {
      db.prepare('DELETE FROM task_events WHERE task_id = ?').run(t.id);
      db.prepare('DELETE FROM task_comments WHERE task_id = ?').run(t.id);
      db.prepare('DELETE FROM task_runs WHERE task_id = ?').run(t.id);
      db.prepare('DELETE FROM task_links WHERE parent_id = ? OR child_id = ?').run(t.id, t.id);
    }
    db.prepare('DELETE FROM tasks WHERE board_id = ?').run(boardId);
  });
  run();
}

export function createTask(db, spec) {
  if (spec.idempotency_key) {
    const existing = db.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').get(spec.idempotency_key);
    if (existing) return existing;
  }

  const id = generateId('t_');
  const boardId = spec.board_id || 1;

  const insert = db.prepare(`
    INSERT INTO tasks (id, board_id, parent_id, title, body, assignee, status, priority, tenant,
      repo_url, repo_branch, workspace_path, idempotency_key, max_retries,
      goal_mode, goal_max_turns, callback_url, auto_decompose)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insert.run(
    id, boardId, spec.parent_id || null, spec.title, spec.body || null,
    spec.assignee || null, spec.status || 'triage', spec.priority ?? 2,
    spec.tenant || null, spec.repo_url || null, spec.repo_branch || 'main',
    spec.workspace_path || null, spec.idempotency_key || null,
    spec.max_retries ?? 10, spec.goal_mode ?? 0, spec.goal_max_turns ?? 50,
    spec.callback_url || null, spec.auto_decompose ? 1 : 0
  );

  emitEvent(db, id, 'created', { title: spec.title, assignee: spec.assignee });
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

export function updateTask(db, taskId, updates) {
  const allowed = ['title','body','assignee','status','priority','tenant',
    'repo_url','repo_branch','workspace_path','callback_url','auto_decompose',
    'failure_count','max_retries','goal_mode','goal_max_turns','parent_id'];

  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(updates)) {
    if (allowed.includes(k)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
  }
  if (sets.length === 0) return null;

  sets.push("updated_at = datetime('now')");
  vals.push(taskId);

  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  emitEvent(db, taskId, 'updated', updates);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

export function getTask(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;

  const parents = db.prepare(`
    SELECT p.* FROM tasks p
    JOIN tasks c ON c.parent_id = p.id
    WHERE c.id = ?
  `).all(taskId);

  const children = db.prepare(`
    SELECT * FROM tasks WHERE parent_id = ?
    ORDER BY priority ASC, created_at ASC
  `).all(taskId);

  const activeRun = db.prepare("SELECT * FROM task_runs WHERE task_id = ? AND outcome = 'active'").get(taskId);
  const comments = db.prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC').all(taskId);

  return { ...task, parents, children, active_run: activeRun || null, comments };
}

export function listTasks(db, boardId, filters = {}) {
  let sql = 'SELECT * FROM tasks WHERE board_id = ?';
  const vals = [boardId];

  if (filters.status) { sql += ' AND status = ?'; vals.push(filters.status); }
  if (filters.assignee) { sql += ' AND assignee = ?'; vals.push(filters.assignee); }
  if (filters.tenant) { sql += ' AND tenant = ?'; vals.push(filters.tenant); }
  if (filters.parent_id !== undefined) {
    if (filters.parent_id === null) sql += ' AND parent_id IS NULL';
    else { sql += ' AND parent_id = ?'; vals.push(filters.parent_id); }
  }

  sql += ' ORDER BY priority ASC, created_at ASC';

  if (filters.limit) { sql += ' LIMIT ?'; vals.push(filters.limit); }
  if (filters.offset) { sql += ' OFFSET ?'; vals.push(filters.offset); }

  return db.prepare(sql).all(...vals);
}

export function deleteTask(db, taskId) {
  emitEvent(db, taskId, 'deleted', {});
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
}

export function addLink(db, parentId, childId) {
  if (parentId === childId) throw new Error('Cannot link task to itself');
  if (hasCycle(db, parentId, childId)) throw new Error('Link would create a cycle');

  db.prepare('INSERT INTO task_links (parent_id, child_id) VALUES (?, ?)').run(parentId, childId);
  emitEvent(db, childId, 'linked', { parent_id: parentId });
}

function hasCycle(db, parentId, childId) {
  const visited = new Set();
  const stack = [parentId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === childId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const parents = db.prepare('SELECT parent_id FROM task_links WHERE child_id = ?').all(current);
    for (const p of parents) stack.push(p.parent_id);
  }
  return false;
}

export function removeLink(db, parentId, childId) {
  db.prepare('DELETE FROM task_links WHERE parent_id = ? AND child_id = ?').run(parentId, childId);
}

export function getParents(db, taskId) {
  return db.prepare(`
    SELECT p.* FROM tasks p
    JOIN tasks c ON c.parent_id = p.id
    WHERE c.id = ?
    ORDER BY p.created_at ASC
  `).all(taskId);
}

export function getChildren(db, taskId) {
  return db.prepare(`
    SELECT * FROM tasks
    WHERE parent_id = ?
    ORDER BY priority ASC, created_at ASC
  `).all(taskId);
}

export function getRootTaskId(db, taskId) {
  let current = taskId;
  const visited = new Set();
  while (true) {
    if (visited.has(current)) return current;
    visited.add(current);
    const task = db.prepare('SELECT parent_id FROM tasks WHERE id = ?').get(current);
    if (!task || !task.parent_id) return current;
    current = task.parent_id;
  }
}

export function getDependenciesReady(db, taskId) {
  const parents = db.prepare(`
    SELECT t.status FROM tasks t
    JOIN task_links l ON t.id = l.parent_id
    WHERE l.child_id = ?
  `).all(taskId);
  if (parents.length === 0) return true;
  return parents.every(p => p.status === 'done');
}

export function createRun(db, taskId, info = {}) {
  const id = generateId('r_');
  db.prepare(`
    INSERT INTO task_runs (id, task_id, container_id, container_name, model, heartbeat_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
  `).run(id, taskId, info.container_id || null, info.container_name || null, info.model || null);
  emitEvent(db, taskId, 'run_started', { run_id: id, model: info.model });
  return db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id);
}

export function completeRun(db, runId, summary, metadata) {
  const run = db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
  if (!run) return null;

  const endedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const started = new Date(run.started_at + 'Z').getTime();
  const duration = Math.round((Date.now() - started) / 1000);

  db.prepare(`
    UPDATE task_runs SET outcome = 'completed', summary = ?, metadata = ?,
      ended_at = ?, duration_seconds = ?
    WHERE id = ?
  `).run(summary || null, metadata ? JSON.stringify(metadata) : null, endedAt.slice(0, 19), duration, runId);

  updateTask(db, run.task_id, { status: 'done' });
  emitEvent(db, run.task_id, 'completed', { run_id: runId, duration_seconds: duration });

  return db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
}

export function failRun(db, runId, error) {
  const run = db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
  if (!run) return null;

  const endedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const started = new Date(run.started_at + 'Z').getTime();
  const duration = Math.round((Date.now() - started) / 1000);

  const isSpawn = error && error.toLowerCase().includes('spawn');
  const outcome = isSpawn ? 'spawn_failed' : 'crashed';

  db.prepare(`
    UPDATE task_runs SET outcome = ?, error = ?, ended_at = ?, duration_seconds = ?
    WHERE id = ?
  `).run(outcome, error || null, endedAt.slice(0, 19), duration, runId);

  emitEvent(db, run.task_id, outcome, { run_id: runId, error });

  return db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
}

export function blockRun(db, runId, reason) {
  const run = db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
  if (!run) return null;

  const endedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const started = new Date(run.started_at + 'Z').getTime();
  const duration = Math.round((Date.now() - started) / 1000);

  db.prepare(`
    UPDATE task_runs SET outcome = 'blocked', summary = ?, ended_at = ?, duration_seconds = ?
    WHERE id = ?
  `).run(reason || null, endedAt.slice(0, 19), duration, runId);

  updateTask(db, run.task_id, { status: 'blocked' });
  emitEvent(db, run.task_id, 'blocked', { run_id: runId, reason });

  return db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
}

export function heartbeat(db, runId) {
  db.prepare("UPDATE task_runs SET heartbeat_at = datetime('now') WHERE id = ?").run(runId);
}

export function getRuns(db, taskId) {
  return db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC').all(taskId);
}

export function getActiveRun(db, taskId) {
  return db.prepare("SELECT * FROM task_runs WHERE task_id = ? AND outcome = 'active'").get(taskId);
}

export function promoteReady(db, boardId) {
  const todoTasks = db.prepare(`
    SELECT id FROM tasks WHERE board_id = ? AND status = 'todo'
  `).all(boardId);

  let count = 0;
  for (const t of todoTasks) {
    if (getDependenciesReady(db, t.id)) {
      updateTask(db, t.id, { status: 'ready' });
      emitEvent(db, t.id, 'promoted', { from: 'todo', to: 'ready' });
      count++;
    }
  }
  return count;
}

export function claimNextReady(db, boardId) {
  const claim = db.transaction(() => {
    const task = db.prepare(`
      SELECT * FROM tasks
      WHERE board_id = ? AND status = 'ready' AND assignee IS NOT NULL
      ORDER BY priority ASC, created_at ASC
      LIMIT 1
    `).get(boardId);

    if (!task) return null;

    db.prepare("UPDATE tasks SET status = 'running', updated_at = datetime('now') WHERE id = ?").run(task.id);
    emitEvent(db, task.id, 'claimed', { assignee: task.assignee });
    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  });
  return claim();
}

export function reclaimStale(db, boardId, timeoutMinutes = 60) {
  const mins = Math.max(1, Math.round(Number(timeoutMinutes) || 60));
  const stale = db.prepare(`
    SELECT t.id, tr.id as run_id FROM tasks t
    JOIN task_runs tr ON tr.task_id = t.id AND tr.outcome = 'active'
    WHERE t.board_id = ? AND t.status = 'running'
    AND (tr.heartbeat_at IS NULL OR tr.heartbeat_at < datetime('now', ? || ' minutes'))
  `).all(boardId, `-${mins}`);

  let count = 0;
  for (const s of stale) {
    failRun(db, s.run_id, 'heartbeat_timeout');

    const newFailureCount = incrementFailure(db, s.id);
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(s.id);
    if (task.status === 'gave_up') {
      emitEvent(db, s.id, 'gave_up', { reason: 'max_retries_exceeded' });
    } else {
      updateTask(db, s.id, { status: 'ready' });
      emitEvent(db, s.id, 'reclaimed', { run_id: s.run_id, failure_count: newFailureCount });
      count++;
    }
  }
  return count;
}

export function reclaimOrphaned(db, boardId) {
  const orphaned = db.prepare(`
    SELECT t.id FROM tasks t
    LEFT JOIN task_runs tr ON tr.task_id = t.id AND tr.outcome = 'active'
    WHERE t.board_id = ? AND t.status = 'running'
    AND t.assignee IS NOT NULL
    AND tr.id IS NULL
  `).all(boardId);

  let count = 0;
  for (const o of orphaned) {
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(o.id);
    if (!task) continue;
    const newFailureCount = incrementFailure(db, o.id);
    if (task.status === 'gave_up') {
      emitEvent(db, o.id, 'gave_up', { reason: 'orphaned_max_retries' });
    } else {
      updateTask(db, o.id, { status: 'ready' });
      addComment(db, o.id, 'system', `Orphaned task (no active run), retrying (attempt ${newFailureCount})`);
      emitEvent(db, o.id, 'orphaned_reclaimed', { failure_count: newFailureCount });
      count++;
    }
  }
  return count;
}

export function incrementFailure(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;

  const newCount = task.failure_count + 1;
  if (newCount >= task.max_retries) {
    updateTask(db, taskId, { status: 'gave_up', failure_count: newCount });
    emitEvent(db, taskId, 'gave_up', { failure_count: newCount });
  } else {
    updateTask(db, taskId, { failure_count: newCount });
  }
  return newCount;
}

export function autoDecomposeCandidates(db, boardId) {
  return db.prepare(`
    SELECT * FROM tasks
    WHERE board_id = ? AND status = 'triage' AND auto_decompose = 1
  `).all(boardId);
}

export function getWorkerContext(db, taskId) {
  const task = db.prepare('SELECT id, title, body, priority, assignee, workspace_path FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;

  const parentLinks = db.prepare(`
    SELECT p.id, p.title FROM tasks p
    JOIN tasks c ON c.parent_id = p.id
    WHERE c.id = ?
  `).all(taskId);

  const parents = parentLinks.map(p => {
    const latestRun = db.prepare(`
      SELECT summary, metadata FROM task_runs
      WHERE task_id = ? AND outcome = 'completed'
      ORDER BY ended_at DESC LIMIT 1
    `).get(p.id);

    return {
      id: p.id,
      title: p.title,
      latest_run: latestRun ? {
        summary: latestRun.summary,
        metadata: (() => { try { return latestRun.metadata ? JSON.parse(latestRun.metadata) : null; } catch { return null; } })(),
      } : null,
    };
  });

  const priorAttempts = db.prepare(`
    SELECT id as run_id, outcome, summary, error, metadata
    FROM task_runs WHERE task_id = ? AND outcome != 'active'
    ORDER BY started_at DESC
  `).all(taskId).map(r => ({
    ...r,
    metadata: (() => { try { return r.metadata ? JSON.parse(r.metadata) : null; } catch { return null; } })(),
  }));

  const comments = db.prepare('SELECT author, body, created_at FROM task_comments WHERE task_id = ? ORDER BY created_at ASC').all(taskId);

  return { task, parents, prior_attempts: priorAttempts, comments, workspace_path: task.workspace_path };
}

export function addComment(db, taskId, author, body) {
  const id = generateId('c_');
  db.prepare('INSERT INTO task_comments (id, task_id, author, body) VALUES (?, ?, ?, ?)').run(id, taskId, author, body);
  emitEvent(db, taskId, 'comment_added', { author, body: body.slice(0, 200) });
  return db.prepare('SELECT * FROM task_comments WHERE id = ?').get(id);
}

export function getComments(db, taskId) {
  return db.prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC').all(taskId);
}

export function emitEvent(db, taskId, eventType, data) {
  db.prepare('INSERT INTO task_events (task_id, event_type, event_data) VALUES (?, ?, ?)').run(
    taskId, eventType, data ? JSON.stringify(data) : null
  );
}

export function getEvents(db, taskId, limit = 20) {
  return db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at DESC LIMIT ?').all(taskId, limit);
}

export function createBoard(db, slug, name, description) {
  db.prepare('INSERT INTO boards (slug, name, description) VALUES (?, ?, ?)').run(slug, name, description || null);
  return db.prepare('SELECT * FROM boards WHERE slug = ?').get(slug);
}

export function listBoards(db) {
  return db.prepare('SELECT * FROM boards ORDER BY id ASC').all();
}

export function getBoard(db, slug) {
  return db.prepare('SELECT * FROM boards WHERE slug = ?').get(slug);
}

export function getBoardStats(db, boardId) {
  const rows = db.prepare(`
    SELECT status, COUNT(*) as count FROM tasks WHERE board_id = ? GROUP BY status
  `).all(boardId);

  const stats = { triage: 0, todo: 0, ready: 0, running: 0, blocked: 0, done: 0, archived: 0, gave_up: 0 };
  for (const r of rows) stats[r.status] = r.count;
  return stats;
}

export function unblockTask(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  if (task.status !== 'blocked') return null;
  updateTask(db, taskId, { status: 'ready' });
  emitEvent(db, taskId, 'unblocked', { manual: true });
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

export function archiveTask(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  updateTask(db, taskId, { status: 'archived' });
  emitEvent(db, taskId, 'archived', {});
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

export function getStatusData(db, boardId) {
  const board = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
  const stats = getBoardStats(db, boardId);

  const columns = {};
  const statuses = ['running', 'ready', 'todo', 'blocked', 'triage', 'done', 'gave_up'];

  for (const status of statuses) {
    const tasks = db.prepare(`
      SELECT t.* FROM tasks t
      WHERE t.board_id = ? AND t.status = ?
      ORDER BY t.priority ASC, t.created_at ASC
    `).all(boardId, status);

    if (status === 'running') {
      columns[status] = tasks.map(t => {
        const run = getActiveRun(db, t.id);
        return { ...t, run };
      });
    } else if (status === 'ready' || status === 'todo') {
      columns[status] = tasks.map(t => {
        const parents = getParents(db, t.id);
        return { ...t, depends_on: parents.map(p => ({ id: p.id, title: p.title, status: p.status })) };
      });
    } else {
      columns[status] = tasks;
    }
  }

  const recentEvents = db.prepare(`
    SELECT e.*, t.title as task_title FROM task_events e
    LEFT JOIN tasks t ON t.id = e.task_id
    WHERE t.board_id = ? OR e.task_id IN (SELECT id FROM tasks WHERE board_id = ?)
    ORDER BY e.created_at DESC LIMIT 15
  `).all(boardId, boardId);

  return { board, stats, columns, recent_events: recentEvents };
}
