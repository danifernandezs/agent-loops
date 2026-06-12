import { describe, it, beforeEach, after } from 'node:test';
import { mock } from 'node:test';
import assert from 'node:assert/strict';

const state = {
  nextId: 1,
  llmResponse: null,
  llmError: null,
  calls: {
    updateTask: [],
    createTask: [],
    addLink: [],
    addComment: [],
    emitEvent: [],
    callLLM: [],
    getRoleConfig: [],
  },
};

function reset() {
  state.nextId = 1;
  state.llmResponse = null;
  state.llmError = null;
  state.calls = {
    updateTask: [],
    createTask: [],
    addLink: [],
    addComment: [],
    emitEvent: [],
    callLLM: [],
    getRoleConfig: [],
  };
}

reset();

const boardFns = {
  updateTask(db, id, updates) {
    state.calls.updateTask.push({ db, id, updates });
  },
  createTask(db, spec) {
    const id = `t_${state.nextId++}`;
    state.calls.createTask.push({ db, spec, id });
    return { id, ...spec };
  },
  addLink(db, parentId, childId) {
    state.calls.addLink.push({ db, parentId, childId });
  },
  addComment(db, taskId, author, body) {
    state.calls.addComment.push({ db, taskId, author, body });
  },
  emitEvent(db, taskId, eventType, data) {
    state.calls.emitEvent.push({ db, taskId, eventType, data });
  },
};

const llmFns = {
  async callLLM(opts) {
    state.calls.callLLM.push(opts);
    if (state.llmError) throw state.llmError;
    return state.llmResponse;
  },
  getRoleConfig(role) {
    state.calls.getRoleConfig.push({ role });
    return { model: 'test-model', maxTokens: 1024, temperature: 0.5 };
  },
};

mock.module('../src/board.js', { namedExports: boardFns });
mock.module('../src/llm.js', { namedExports: llmFns });

const { decompose } = await import('../src/decomposer.js');

function makeTask(overrides = {}) {
  return {
    id: 't_parent',
    title: 'Test Task',
    body: 'Test body',
    board_id: 1,
    tenant: 'test',
    repo_url: 'https://github.com/test/repo',
    repo_branch: 'main',
    ...overrides,
  };
}

describe('decompose', () => {
  beforeEach(() => reset());

  after(() => mock.restoreAll());

  it('creates subtasks from valid LLM response', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Backend work', body: 'Do backend', assignee: 'backend', priority: 0, depends_on: [] },
      { title: 'QA check', body: 'Test it', assignee: 'qa', priority: 2, depends_on: ['Backend work'] },
    ]);

    const result = await decompose(db, task);

    assert.equal(result.length, 2);
    assert.equal(state.calls.createTask.length, 2);
    assert.equal(state.calls.createTask[0].spec.title, 'Backend work');
    assert.equal(state.calls.createTask[1].spec.title, 'QA check');
  });

  it('falls back to single task on LLM failure', async () => {
    const db = {};
    const task = makeTask();
    state.llmError = new Error('API down');

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'Test Task');
    assert.equal(result[0].assignee, 'backend');
    assert.equal(state.calls.createTask.length, 1);
  });

  it('falls back to single task on invalid JSON response', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = 'This is not JSON at all';

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'Test Task');
    assert.equal(state.calls.createTask.length, 1);
  });

  it('creates dependency links between subtasks', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Step 1', body: 'First', assignee: 'backend', priority: 0, depends_on: [] },
      { title: 'Step 2', body: 'Second', assignee: 'frontend', priority: 1, depends_on: ['Step 1'] },
    ]);

    await decompose(db, task);

    assert.equal(state.calls.addLink.length, 1);
    assert.equal(state.calls.addLink[0].parentId, 't_1');
    assert.equal(state.calls.addLink[0].childId, 't_2');
  });

  it('creates child tasks with correct parent_id', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Sub task', body: 'Work', assignee: 'backend', priority: 1, depends_on: [] },
    ]);

    await decompose(db, task);

    assert.equal(state.calls.createTask.length, 1);
    assert.equal(state.calls.createTask[0].spec.parent_id, 't_parent');
  });

  it('emits decomposing then decomposed events', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Sub', body: 'Work', assignee: 'backend', priority: 1, depends_on: [] },
    ]);

    await decompose(db, task);

    const events = state.calls.emitEvent;
    assert.equal(events.length, 2);
    assert.equal(events[0].eventType, 'decomposing');
    assert.equal(events[0].taskId, 't_parent');
    assert.equal(events[1].eventType, 'decomposed');
    assert.equal(events[1].data.child_count, 1);
  });

  it('adds fallback comment when falling back', async () => {
    const db = {};
    const task = makeTask();
    state.llmError = new Error('fail');

    await decompose(db, task);

    const fallback = state.calls.addComment.find(c =>
      c.body.includes('fell back to single-task mode')
    );
    assert.ok(fallback);
    assert.equal(fallback.author, 'system');
    assert.equal(fallback.taskId, 't_parent');
  });

  it('parseResponse validates required fields (title, body, assignee)', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Valid', body: 'b', assignee: 'backend', priority: 1, depends_on: [] },
      { body: 'No title', assignee: 'backend', priority: 1, depends_on: [] },
      { title: 'No body', assignee: 'backend', priority: 1, depends_on: [] },
      { title: 'No assignee', body: 'b', priority: 1, depends_on: [] },
    ]);

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'Valid');
    assert.equal(state.calls.createTask.length, 1);
  });

  it('parseResponse filters out invalid assignees', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Valid', body: 'b', assignee: 'backend', priority: 1, depends_on: [] },
      { title: 'Invalid', body: 'b', assignee: 'nonexistent', priority: 1, depends_on: [] },
    ]);

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'Valid');
  });

  it('parseResponse clamps priority to 0-4 range', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'High', body: 'b', assignee: 'backend', priority: 10, depends_on: [] },
      { title: 'Low', body: 'b', assignee: 'frontend', priority: -5, depends_on: [] },
    ]);

    await decompose(db, task);

    assert.equal(state.calls.createTask[0].spec.priority, 4);
    assert.equal(state.calls.createTask[1].spec.priority, 0);
  });

  it('parseResponse cleans up depends_on (removes self-references, non-existent titles)', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Task A', body: 'b', assignee: 'backend', priority: 1, depends_on: ['Task A', 'NonExistent'] },
      { title: 'Task B', body: 'b', assignee: 'frontend', priority: 1, depends_on: ['Task A'] },
    ]);

    await decompose(db, task);

    assert.equal(state.calls.addLink.length, 1);
    assert.equal(state.calls.addLink[0].parentId, 't_1');
    assert.equal(state.calls.addLink[0].childId, 't_2');
  });

  it('parseResponse returns null for empty array', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = '[]';

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'Test Task');
    const fallback = state.calls.addComment.find(c =>
      c.body.includes('fell back to single-task mode')
    );
    assert.ok(fallback);
  });

  it('buildPrompt includes task title and body', async () => {
    const db = {};
    const task = makeTask({ title: 'My Special Task', body: 'My special description' });
    state.llmResponse = JSON.stringify([
      { title: 'Sub', body: 'b', assignee: 'backend', priority: 1, depends_on: [] },
    ]);

    await decompose(db, task);

    const prompt = state.calls.callLLM[0].messages[0].content;
    assert.ok(prompt.includes('My Special Task'));
    assert.ok(prompt.includes('My special description'));
  });

  it('buildPrompt includes profile list', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Sub', body: 'b', assignee: 'backend', priority: 1, depends_on: [] },
    ]);

    await decompose(db, task);

    const prompt = state.calls.callLLM[0].messages[0].content;
    assert.ok(prompt.includes('**backend**'));
    assert.ok(prompt.includes('**frontend**'));
    assert.ok(prompt.includes('**qa**'));
  });

  it('loadProfiles falls back to defaults when directory does not exist', async () => {
    const db = {};
    const task = makeTask();
    state.llmResponse = JSON.stringify([
      { title: 'Sub', body: 'b', assignee: 'security', priority: 1, depends_on: [] },
    ]);

    const result = await decompose(db, task);

    assert.equal(result.length, 1);
    assert.equal(result[0].assignee, 'security');
    const prompt = state.calls.callLLM[0].messages[0].content;
    assert.ok(prompt.includes('backend'));
    assert.ok(prompt.includes('devops'));
    assert.ok(prompt.includes('frontend'));
    assert.ok(prompt.includes('qa'));
    assert.ok(prompt.includes('security'));
    assert.ok(prompt.includes('sre'));
  });
});
