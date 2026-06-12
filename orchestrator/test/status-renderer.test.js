import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { init, createTask, updateTask, createRun, completeRun, addLink } from '../src/board.js';
import { render, renderSummary, renderEvents } from '../src/status-renderer.js';

const TMP = join('/tmp', 'agent-loops-render-test-' + process.pid);

before(() => mkdirSync(TMP, { recursive: true }));
after(() => rmSync(TMP, { recursive: true }));

function freshDb() {
  const path = join(TMP, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = init(path);
  return { db, close: () => db.close() };
}

describe('renderSummary', () => {
  it('renders summary table', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'A', status: 'ready' });
    createTask(db, { title: 'B', status: 'ready' });
    createTask(db, { title: 'C', status: 'done' });

    const md = renderSummary(db, 1);
    assert.ok(md.includes('Ready'));
    assert.ok(md.includes('Done'));
    assert.match(md, /Ready.*2/);
    assert.match(md, /Done.*1/);
    close();
  });
});

describe('renderEvents', () => {
  it('renders events table', () => {
    const { db, close } = freshDb();
    createTask(db, { title: 'Test Event' });

    const md = renderEvents(db, 1, 5);
    assert.ok(md.includes('Event'));
    assert.ok(md.includes('created'));
    close();
  });
});

describe('render', () => {
  it('generates full BOARD.md', () => {
    const { db, close } = freshDb();
    const outputPath = join(TMP, 'BOARD.md');

    const t1 = createTask(db, { title: 'Build API', status: 'running', assignee: 'maker-coder' });
    createRun(db, t1.id, { model: 'claude-sonnet', container_name: 'agent-coder-t1' });

    const t2 = createTask(db, { title: 'Test API', status: 'ready', assignee: 'checker-qa' });
    addLink(db, t1.id, t2.id);

    createTask(db, { title: 'Deploy', status: 'todo', assignee: 'maker-devops' });

    const t3 = createTask(db, { title: 'Old task', status: 'running', assignee: 'maker-coder' });
    const r3 = createRun(db, t3.id, { model: 'claude-sonnet' });
    completeRun(db, r3.id, 'All tests pass');

    const md = render(db, 1, { outputPath });

    assert.ok(existsSync(outputPath));
    const written = readFileSync(outputPath, 'utf8');
    assert.equal(written, md);

    assert.ok(md.includes('Agent Loops Board'));
    assert.ok(md.includes('Summary'));
    assert.ok(md.includes('Running'));
    assert.ok(md.includes('Ready'));
    assert.ok(md.includes('Todo'));
    assert.ok(md.includes('Done'));
    assert.ok(md.includes('Recent Events'));
    assert.ok(md.includes('Resource Usage'));
    assert.ok(md.includes('Build API'));
    assert.ok(md.includes('agent-coder-t1'));
    assert.ok(md.includes('1 / 3'));

    close();
  });

  it('handles empty board', () => {
    const { db, close } = freshDb();
    const outputPath = join(TMP, 'empty-board.md');

    const md = render(db, 1, { outputPath });
    assert.ok(md.includes('No tasks running'));
    assert.ok(md.includes('No tasks waiting'));
    assert.ok(md.includes('No completed tasks'));
    assert.ok(md.includes('0 / 3'));
    close();
  });

  it('uses atomic write', () => {
    const { db, close } = freshDb();
    const outputPath = join(TMP, 'atomic.md');

    render(db, 1, { outputPath });
    assert.ok(!existsSync(outputPath + '.tmp'));
    assert.ok(existsSync(outputPath));
    close();
  });
});
