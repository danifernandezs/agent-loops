import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

const state = { calls: [], tasks: {}, boards: [], nextId: 0 };

function resetState() {
  state.calls = [];
  state.tasks = {};
  state.boards = [{ id: 1, name: 'default' }];
  state.nextId = 0;
}

function makeTask(overrides = {}) {
  const id = `t_${++state.nextId}`;
  const task = {
    id,
    title: `Task ${id}`,
    body: '',
    status: 'triage',
    assignee: null,
    priority: 2,
    board_id: 1,
    tenant: null,
    repo_url: null,
    repo_branch: 'main',
    callback_url: null,
    auto_decompose: 1,
    failure_count: 0,
    parent_id: null,
    ...overrides,
  };
  state.tasks[id] = task;
  return task;
}

const boardMock = {
  init() {},
  listBoards: (db) => state.boards,
  getBoardStats: (db, id) => ({ triage: 1, todo: 0, ready: 0, running: 0, blocked: 0, done: 0, gave_up: 0, archived: 0 }),
  listTasks: (db, boardId, filters) => {
    return Object.values(state.tasks).filter(t => {
      if (filters?.status && t.status !== filters.status) return false;
      return true;
    });
  },
  getTask: (db, id) => state.tasks[id] || null,
  createTask: (db, spec) => {
    if (!spec.title) throw new Error('NOT NULL constraint failed: tasks.title');
    const task = makeTask(spec);
    state.calls.push({ fn: 'createTask', spec });
    return task;
  },
  updateTask: (db, id, fields) => {
    state.calls.push({ fn: 'updateTask', id, fields });
    if (state.tasks[id]) Object.assign(state.tasks[id], fields);
    return state.tasks[id];
  },
  emitEvent: (db, id, event, data) => {
    state.calls.push({ fn: 'emitEvent', id, event, data });
  },
};

const decomposerMock = {
  decompose: async (db, task) => {
    state.calls.push({ fn: 'decompose', id: task.id });
    return [{ title: 'Sub 1', body: '', assignee: 'backend', priority: 2, depends_on: [] }];
  },
};

mock.module('../src/board.js', { namedExports: boardMock });
mock.module('../src/decomposer.js', { namedExports: decomposerMock });

const { startApi } = await import('../src/api.js');

describe('API', () => {
  let server;
  let baseUrl;

  before(async () => {
    const fakePrepare = {
      get: (id) => state.tasks[id] || undefined,
    };
    const db = { prepare: () => fakePrepare };
    server = startApi(db, 0);
    await new Promise(r => server.on('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    server.unref();
  });

  function get(path) { return fetch(`${baseUrl}${path}`).then(r => r.json().then(d => ({ status: r.status, data: d }))); }
  function post(path, body) {
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json().then(d => ({ status: r.status, data: d })));
  }

  it('GET /api/boards returns boards with stats', async () => {
    resetState();
    const { status, data } = await get('/api/boards');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
    assert.ok(data[0].stats);
  });

  it('GET /api/tasks returns tasks', async () => {
    resetState();
    makeTask({ title: 'Test task' });
    const { status, data } = await get('/api/tasks');
    assert.equal(status, 200);
    assert.ok(data.length >= 1);
  });

  it('GET /api/tasks filters by status', async () => {
    resetState();
    makeTask({ status: 'ready', title: 'Ready task' });
    makeTask({ status: 'done', title: 'Done task' });
    const { data } = await get('/api/tasks?status=ready');
    assert.equal(data.length, 1);
    assert.equal(data[0].status, 'ready');
  });

  it('GET /api/tasks/:id returns task detail', async () => {
    resetState();
    const task = makeTask({ title: 'Detail task' });
    const { status, data } = await get(`/api/tasks/${task.id}`);
    assert.equal(status, 200);
    assert.equal(data.id, task.id);
  });

  it('GET /api/tasks/:id returns 404 for missing', async () => {
    resetState();
    const { status, data } = await get('/api/tasks/nonexistent');
    assert.equal(status, 404);
    assert.ok(data.error);
  });

  it('POST /api/tasks creates task', async () => {
    resetState();
    const { status, data } = await post('/api/tasks', { title: 'New task', body: 'desc' });
    assert.equal(status, 201);
    assert.equal(data.title, 'New task');
    assert.equal(data.status, 'triage');
  });

  it('POST /api/tasks returns 400 on missing title', async () => {
    resetState();
    const { status } = await post('/api/tasks', { body: 'no title' });
    assert.equal(status, 400);
  });

  it('POST /api/tasks/:id/unblock unblocks task', async () => {
    resetState();
    const task = makeTask({ status: 'blocked' });
    const { status, data } = await post(`/api/tasks/${task.id}/unblock`);
    assert.equal(status, 200);
    assert.equal(data.status, 'ready');
  });

  it('POST /api/tasks/:id/archive archives task', async () => {
    resetState();
    const task = makeTask({ status: 'done' });
    const { status, data } = await post(`/api/tasks/${task.id}/archive`);
    assert.equal(status, 200);
    assert.equal(data.status, 'archived');
  });

  it('returns 404 for unknown routes', async () => {
    resetState();
    const { status } = await get('/api/unknown');
    assert.equal(status, 404);
  });
});
