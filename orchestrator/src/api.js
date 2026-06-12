import { createServer } from 'node:http';
import * as board from './board.js';

export function startApi(db, port = 3000) {
  const authToken = process.env.API_AUTH_TOKEN || '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { status: 'ok' });
    }

    if (authToken && url.pathname.startsWith('/api/')) {
      const header = req.headers['authorization'] || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (token !== authToken) return send(401, { error: 'Unauthorized' });
    }

    // GET /api/boards — list boards with stats
    if (req.method === 'GET' && url.pathname === '/api/boards') {
      const boards = board.listBoards(db);
      const result = boards.map(b => ({ ...b, stats: board.getBoardStats(db, b.id) }));
      return send(200, result);
    }

    // GET /api/tasks?board_id=1&status=ready
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      const boardId = parseInt(url.searchParams.get('board_id')) || 1;
      const filters = {};
      if (url.searchParams.get('status')) filters.status = url.searchParams.get('status');
      if (url.searchParams.get('assignee')) filters.assignee = url.searchParams.get('assignee');
      if (url.searchParams.get('tenant')) filters.tenant = url.searchParams.get('tenant');
      const tasks = board.listTasks(db, boardId, filters);
      return send(200, tasks);
    }

    // GET /api/tasks/:id
    const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && taskMatch) {
      const task = board.getTask(db, taskMatch[1]);
      if (!task) return send(404, { error: 'Task not found' });
      return send(200, task);
    }

    // POST /api/tasks/:id/decompose — manually decompose a task
    const decomposeMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/decompose$/);
    if (req.method === 'POST' && decomposeMatch) {
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(decomposeMatch[1]);
      if (!task) return send(404, { error: 'Task not found' });
      if (task.status !== 'triage') return send(400, { error: 'Task must be in triage status' });
      try {
        const { decompose } = await import('./decomposer.js');
        const subtasks = await decompose(db, task);
        return send(200, { decomposed: subtasks.length, subtasks });
      } catch (err) {
        return send(500, { error: err.message });
      }
    }

    // POST /api/tasks/:id/unblock — unblock a blocked task
    const unblockMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/unblock$/);
    if (req.method === 'POST' && unblockMatch) {
      const taskId = unblockMatch[1];
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!task) return send(404, { error: 'Task not found' });
      if (task.status !== 'blocked') return send(400, { error: 'Task is not blocked' });
      board.updateTask(db, taskId, { status: 'ready' });
      board.emitEvent(db, taskId, 'unblocked', { manual: true });
      return send(200, { id: taskId, status: 'ready' });
    }

    // POST /api/tasks/:id/archive — archive a task
    const archiveMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/archive$/);
    if (req.method === 'POST' && archiveMatch) {
      const taskId = archiveMatch[1];
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!task) return send(404, { error: 'Task not found' });
      board.updateTask(db, taskId, { status: 'archived' });
      board.emitEvent(db, taskId, 'archived', {});
      return send(200, { id: taskId, status: 'archived' });
    }

    // POST /api/tasks — create a new task
    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try {
        const spec = JSON.parse(body);
        const task = board.createTask(db, {
          title: spec.title,
          body: spec.body,
          status: spec.status || 'triage',
          priority: spec.priority ?? 2,
          assignee: spec.assignee || null,
          tenant: spec.tenant || null,
          repo_url: spec.repo_url || spec.repo || null,
          repo_branch: spec.repo_branch || spec.base_branch || 'main',
          auto_decompose: spec.auto_decompose ?? 1,
          callback_url: spec.callback_url || null,
          board_id: spec.board_id || 1,
        });
        return send(201, task);
      } catch (err) {
        return send(400, { error: err.message });
      }
    }

    send(404, { error: 'Not found' });
  });

  server.listen(port, () => console.log(`[api] listening on port ${port}`));
  return server;
}
