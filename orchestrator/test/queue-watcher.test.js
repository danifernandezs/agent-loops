import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let createTaskCalls = [];
let addLinkCalls = [];
let emitEventCalls = [];

mock.module('../src/board.js', {
  namedExports: {
    createTask(db, spec) {
      const task = { id: `t_mock_${createTaskCalls.length}`, ...spec };
      createTaskCalls.push({ db, spec, result: task });
      return task;
    },
    addLink(db, parentId, childId) {
      addLinkCalls.push({ db, parentId, childId });
    },
    emitEvent(db, taskId, eventType, data) {
      emitEventCalls.push({ db, taskId, eventType, data });
    },
  },
});

const { processFile, processQueue } = await import('../src/queue-watcher.js');

const tempDirs = new Set();

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'qwatch-test-'));
  tempDirs.add(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true }); } catch {}
  }
});

function writeJson(dir, name, data) {
  writeFileSync(join(dir, name), JSON.stringify(data));
}

describe('processFile', () => {
  let dir;
  let fakeDb;

  beforeEach(() => {
    dir = makeTempDir();
    fakeDb = {};
    createTaskCalls = [];
    addLinkCalls = [];
    emitEventCalls = [];
  });

  it('creates triage task for simple spec', () => {
    writeJson(dir, 'simple.json', { title: 'Simple task' });
    processFile(fakeDb, dir, 'simple.json');
    assert.equal(createTaskCalls.length, 1);
    assert.equal(createTaskCalls[0].spec.status, 'triage');
    assert.equal(createTaskCalls[0].spec.title, 'Simple task');
  });

  it('creates root + children for pre-decomposed spec', () => {
    writeJson(dir, 'decomposed.json', {
      title: 'Root task',
      tasks: [
        { title: 'Child 1', body: 'Do thing 1' },
        { title: 'Child 2', body: 'Do thing 2' },
      ],
    });
    processFile(fakeDb, dir, 'decomposed.json');
    assert.equal(createTaskCalls.length, 3);
    assert.equal(createTaskCalls[0].spec.status, 'running');
    assert.equal(createTaskCalls[0].spec.title, 'Root task');
    assert.equal(createTaskCalls[1].spec.status, 'todo');
    assert.equal(createTaskCalls[1].spec.title, 'Child 1');
    assert.equal(createTaskCalls[2].spec.status, 'todo');
    assert.equal(createTaskCalls[2].spec.title, 'Child 2');
  });

  it('uses title from spec or falls back to filename', () => {
    writeJson(dir, 'with-title.json', { title: 'My Title' });
    processFile(fakeDb, dir, 'with-title.json');
    assert.equal(createTaskCalls[0].spec.title, 'My Title');

    createTaskCalls = [];
    writeJson(dir, 'no-title.json', {});
    processFile(fakeDb, dir, 'no-title.json');
    assert.equal(createTaskCalls[0].spec.title, 'no-title');
  });

  it('uses body or description field as fallback', () => {
    writeJson(dir, 'body.json', { body: 'Body text' });
    processFile(fakeDb, dir, 'body.json');
    assert.equal(createTaskCalls[0].spec.body, 'Body text');

    createTaskCalls = [];
    writeJson(dir, 'desc.json', { description: 'Desc text' });
    processFile(fakeDb, dir, 'desc.json');
    assert.equal(createTaskCalls[0].spec.body, 'Desc text');

    createTaskCalls = [];
    writeJson(dir, 'neither.json', {});
    processFile(fakeDb, dir, 'neither.json');
    assert.equal(createTaskCalls[0].spec.body, '');
  });

  it('sets auto_decompose=1 for triage tasks', () => {
    writeJson(dir, 'triage.json', { title: 'Triage me' });
    processFile(fakeDb, dir, 'triage.json');
    assert.equal(createTaskCalls[0].spec.auto_decompose, 1);
  });

  it('sets auto_decompose=0 for pre-decomposed tasks', () => {
    writeJson(dir, 'predec.json', {
      title: 'Root',
      tasks: [{ title: 'Sub' }],
    });
    processFile(fakeDb, dir, 'predec.json');
    assert.equal(createTaskCalls[0].spec.auto_decompose, 0);
    assert.equal(createTaskCalls[1].spec.auto_decompose, 0);
  });

  it('handles invalid JSON gracefully', () => {
    writeFileSync(join(dir, 'bad.json'), 'not valid json {{{');
    assert.doesNotThrow(() => processFile(fakeDb, dir, 'bad.json'));
    assert.equal(createTaskCalls.length, 0);
  });

  it('creates dependency links for pre-decomposed specs', () => {
    writeJson(dir, 'deps.json', {
      title: 'Root',
      tasks: [
        { title: 'A' },
        { title: 'B', depends_on: ['A'] },
        { title: 'C', depends_on: ['A', 'B'] },
      ],
    });
    processFile(fakeDb, dir, 'deps.json');
    assert.ok(addLinkCalls.length > 0);
    const aId = createTaskCalls[1].result.id;
    const bId = createTaskCalls[2].result.id;
    const cId = createTaskCalls[3].result.id;
    assert.ok(addLinkCalls.some(c => c.parentId === aId && c.childId === bId));
    assert.ok(addLinkCalls.some(c => c.parentId === aId && c.childId === cId));
    assert.ok(addLinkCalls.some(c => c.parentId === bId && c.childId === cId));
  });

  it('moves processed file to processed/ directory', () => {
    writeJson(dir, 'move.json', { title: 'Move me' });
    processFile(fakeDb, dir, 'move.json');
    assert.ok(!existsSync(join(dir, 'move.json')));
    assert.ok(existsSync(join(dir, 'processed', 'move.json')));
  });
});

describe('processQueue', () => {
  let dir;
  let fakeDb;

  beforeEach(() => {
    dir = makeTempDir();
    fakeDb = {};
    createTaskCalls = [];
    addLinkCalls = [];
    emitEventCalls = [];
  });

  it('processes all .json files in directory', () => {
    writeJson(dir, 'a.json', { title: 'Task A' });
    writeJson(dir, 'b.json', { title: 'Task B' });
    writeFileSync(join(dir, 'c.txt'), '{}');
    processQueue(fakeDb, dir);
    assert.equal(createTaskCalls.length, 2);
    const titles = createTaskCalls.map(c => c.spec.title);
    assert.ok(titles.includes('Task A'));
    assert.ok(titles.includes('Task B'));
  });
});
