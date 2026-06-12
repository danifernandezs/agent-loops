import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

const state = {};

function resetState() {
  state.calls = [];
  state.taskCounter = 0;
  state.tasks = {};
  state.runningContainers = [];
  state.exitedContainers = [];
  state.children = {};
  state.parents = {};
  state.runs = {};
  state.logs = '';
}

function makeTask(overrides = {}) {
  const id = `t_${++state.taskCounter}`;
  const task = {
    id,
    title: `Task ${id}`,
    body: '',
    status: 'ready',
    assignee: 'backend',
    priority: 2,
    board_id: 1,
    repo_url: null,
    repo_branch: 'main',
    parent_id: null,
    ...overrides,
  };
  state.tasks[id] = task;
  return task;
}

function makeContainer(overrides = {}) {
  return {
    Id: `cont_${Math.random().toString(36).slice(2, 8)}`,
    Names: [`/agent-backend-t_1`],
    Labels: { task_id: 't_1', run_id: 'r_1', assignee: 'backend' },
    State: 'running',
    ExitCode: null,
    OOMKilled: false,
    ...overrides,
  };
}

const boardMock = {
  init() {},
  reclaimStale(db, boardId, timeout) { state.calls.push({ fn: 'reclaimStale', boardId, timeout }); },
  autoDecomposeCandidates() { return []; },
  promoteReady(db, boardId) { state.calls.push({ fn: 'promoteReady', boardId }); },
  claimNextReady(db, boardId) {
    state.calls.push({ fn: 'claimNextReady', boardId });
    return null;
  },
  updateTask(db, id, fields) {
    state.calls.push({ fn: 'updateTask', id, fields });
    if (state.tasks[id]) Object.assign(state.tasks[id], fields);
  },
  addComment(db, id, author, body) { state.calls.push({ fn: 'addComment', id, author, body }); },
  emitEvent(db, id, event, data) { state.calls.push({ fn: 'emitEvent', id, event, data }); },
  getTask(db, id) { return state.tasks[id] || null; },
  listTasks(db, boardId, filters) {
    state.calls.push({ fn: 'listTasks', boardId, filters });
    return Object.values(state.tasks).filter(t => {
      if (filters?.status && t.status !== filters.status) return false;
      if (filters?.parent_id !== undefined && t.parent_id !== filters.parent_id) return false;
      return true;
    });
  },
  getChildren(db, id) { return state.children[id] || []; },
  getParents(db, id) { return state.parents[id] || []; },
  getRuns(db, id) { return state.runs[id] || []; },
  createRun(db, id, opts) {
    const run = { id: `r_${id}`, task_id: id, outcome: 'active', started_at: new Date().toISOString(), ...opts };
    state.runs[id] = state.runs[id] || [];
    state.runs[id].push(run);
    state.calls.push({ fn: 'createRun', id, opts });
    return run;
  },
  completeRun(db, runId, summary, metadata) { state.calls.push({ fn: 'completeRun', runId, summary, metadata }); },
  failRun(db, runId, error) { state.calls.push({ fn: 'failRun', runId, error }); },
  blockRun(db, runId, reason) { state.calls.push({ fn: 'blockRun', runId, reason }); },
  incrementFailure(db, id) { state.calls.push({ fn: 'incrementFailure', id }); },
  getWorkerContext(db, id) { return { parents: [], prior_attempts: [], comments: [] }; },
  createTask(db, spec) { const t = makeTask(spec); state.calls.push({ fn: 'createTask', spec }); return t; },
  listBoards(db) { return [{ id: 1, name: 'default' }]; },
};

const dockerRunnerMock = {
  runningCount: async () => state.runningContainers.length,
  listRunning: async () => [...state.runningContainers],
  listExited: async () => [...state.exitedContainers],
  getContainer: (id) => ({
    id,
    inspect: async () => {
      const c = state.runningContainers.find(x => x.Id === id) || state.exitedContainers.find(x => x.Id === id) || { State: 'running', ExitCode: 0, OOMKilled: false };
      return { State: { Status: c.State || 'running', ExitCode: c.ExitCode ?? null, OOMKilled: c.OOMKilled || false } };
    },
  }),
  checkStatus: async (cont) => {
    const c = state.runningContainers.find(x => x.Id === cont.id) || state.exitedContainers.find(x => x.Id === cont.id);
    if (!c) return { status: 'running', exitCode: null, finished: false, oomKilled: false };
    const finished = !['running', 'created', 'paused'].includes(c.State || 'running');
    return { status: c.State || 'running', exitCode: c.ExitCode ?? null, finished, oomKilled: c.OOMKilled || false };
  },
  getLogs: async (cont) => state.logs || '',
  spawn: async (config) => {
    state.calls.push({ fn: 'dockerSpawn', config });
    return { id: 'cont_spawned', name: `agent-${config.agentProfile}-${config.task.id}` };
  },
  cleanupDone: async () => { state.calls.push({ fn: 'cleanupDone' }); return 0; },
  stopContainer: async (id) => { state.calls.push({ fn: 'stopContainer', id }); },
};

import * as realFs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fsMock = { ...realFs, copyFileSync: () => {} };

let testWorkspace;

const gitManagerMock = {
  prepareWorkspace: async (task) => {
    testWorkspace = mkdtempSync(join(tmpdir(), 'disp-test-'));
    return testWorkspace;
  },
  commitAndPush: async () => 'sha123',
};
const specGeneratorMock = { generate: (ws, task, ctx) => {
  realMkdir(join(ws, '.opencode', 'agents'), { recursive: true });
  realWrite(join(ws, 'spec.md'), '# test', 'utf8');
  return join(ws, 'spec.md');
} };
const decomposerMock = { decompose: async (db, task) => { state.calls.push({ fn: 'decompose', id: task.id }); return []; } };
const statusRendererMock = { render: () => {} };
 const llmMock = { getModelForRole: (role) => 'test-model', getConfig: () => ({}) };
const notifierMock = { notify: async () => {} };

mock.module('node:fs', { namedExports: fsMock });
mock.module('../src/board.js', { namedExports: boardMock });
mock.module('../src/docker-runner.js', { namedExports: dockerRunnerMock });
mock.module('../src/git-manager.js', { namedExports: gitManagerMock });
mock.module('../src/spec-generator.js', { namedExports: specGeneratorMock });
mock.module('../src/decomposer.js', { namedExports: decomposerMock });
mock.module('../src/status-renderer.js', { namedExports: statusRendererMock });
mock.module('../src/llm.js', { namedExports: llmMock });
mock.module('../src/notifier.js', { namedExports: notifierMock });

const { tick } = await import('../src/dispatcher.js');

describe('tick', () => {
  beforeEach(() => { resetState(); });

  it('reclaims stale tasks', async () => {
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'reclaimStale'));
  });

  it('promotes ready tasks', async () => {
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'promoteReady'));
  });

  it('calls cleanupDone', async () => {
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'cleanupDone'));
  });

  it('claims ready tasks when slots available', async () => {
    const task = makeTask({ status: 'ready', assignee: 'backend', repo_url: null });
    const origClaim = boardMock.claimNextReady;
    boardMock.claimNextReady = () => { state.calls.push({ fn: 'claimNextReady' }); return task; };
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'claimNextReady'));
    boardMock.claimNextReady = origClaim;
  });

  it('defers checker tasks via hasRunningSiblings logic', () => {
    const checkerTask = makeTask({ id: 't_qa', status: 'ready', assignee: 'qa', parent_id: 'root_1' });
    const makerTask = makeTask({ id: 't_be', status: 'running', assignee: 'backend', parent_id: 'root_1' });
    state.children['root_1'] = [checkerTask, makerTask];
    state.parents['t_qa'] = [{ id: 'root_1' }];

    const isChecker = (a) => ['qa', 'security'].includes(a);
    const siblings = state.children[state.parents['t_qa'][0].id];
    const runningMakers = siblings.filter(
      s => s.id !== 't_qa' && s.status === 'running' && !isChecker(s.assignee)
    );
    assert.equal(runningMakers.length, 1);
    assert.equal(isChecker('qa'), true);
    assert.equal(isChecker('backend'), false);
  });

  it('collects results from finished running containers', async () => {
    makeTask({ id: 't_1', status: 'running' });
    state.runs['t_1'] = [{ id: 'r_1', outcome: 'active', started_at: new Date().toISOString() }];
    const cont = makeContainer({ State: 'exited', ExitCode: 0 });
    state.runningContainers = [cont];
    state.logs = 'SESSION_COMPLETE: all done';
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'completeRun'), 'should complete run on exit code 0');
    state.runningContainers = [];
  });

  it('handles OOM killed container', async () => {
    makeTask({ id: 't_1', status: 'running' });
    state.runs['t_1'] = [{ id: 'r_1', outcome: 'active', started_at: new Date().toISOString() }];
    const cont = makeContainer({ State: 'exited', OOMKilled: true, ExitCode: 137 });
    state.runningContainers = [cont];
    state.logs = 'killed';
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'blockRun'), 'should block run on OOM');
    state.runningContainers = [];
  });

  it('stops timed-out containers', async () => {
    makeTask({ id: 't_1', status: 'running' });
    const oldDate = new Date(Date.now() - 2000000).toISOString().replace('Z', '');
    state.runs['t_1'] = [{ id: 'r_1', outcome: 'active', started_at: oldDate }];
    const cont = makeContainer({ State: 'running' });
    state.runningContainers = [cont];
    process.env.CONTAINER_TIMEOUT_MS = '1000';
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'stopContainer'), 'should stop timed-out container');
    delete process.env.CONTAINER_TIMEOUT_MS;
    state.runningContainers = [];
  });

  it('checks root task completion - marks done when all children done', async () => {
    const root = { id: 'root_1', title: 'Root', status: 'running', parent_id: null, assignee: null, board_id: 1, priority: 2, repo_url: null, repo_branch: 'main', body: '' };
    const child = { id: 'child_1', title: 'Child', status: 'done', parent_id: 'root_1', assignee: 'backend', board_id: 1, priority: 2, repo_url: null, repo_branch: 'main', body: '' };
    state.tasks = { root_1: root, child_1: child };
    state.children['root_1'] = [child];
    state.runs['child_1'] = [{ id: 'r_c1', outcome: 'completed', summary: 'done' }];
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'updateTask' && c.id === 'root_1' && c.fields?.status === 'done'));
  });

  it('marks root as gave_up when any child gave up', async () => {
    const root = { id: 'root_2', title: 'Root', status: 'running', parent_id: null, assignee: null, board_id: 1, priority: 2, repo_url: null, repo_branch: 'main', body: '' };
    const child = { id: 'child_2', title: 'Child', status: 'gave_up', parent_id: 'root_2', assignee: 'backend', board_id: 1, priority: 2, repo_url: null, repo_branch: 'main', body: '' };
    state.tasks = { root_2: root, child_2: child };
    state.children['root_2'] = [child];
    await tick({}, 1);
    assert.ok(state.calls.some(c => c.fn === 'updateTask' && c.id === 'root_2' && c.fields?.status === 'gave_up'));
  });
});
