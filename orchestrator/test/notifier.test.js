import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { notify } from '../src/notifier.js';

describe('notifier', () => {
  let fetchCalls;
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
    globalThis.fetch = async (url, options) => {
      fetchCalls.push({ url, options });
      return { ok: true, status: 200 };
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeDb(task) {
    return {
      prepare() {
        return { get: () => task };
      },
    };
  }

  it('does nothing if task has no callback_url', async () => {
    const db = makeDb({ id: 't_1', title: 'Test', status: 'done', callback_url: null });
    await notify(db, 't_1', 'completed');
    assert.equal(fetchCalls.length, 0);
  });

  it('does nothing if task not found', async () => {
    const db = makeDb(null);
    await notify(db, 't_999', 'completed');
    assert.equal(fetchCalls.length, 0);
  });

  it('sends POST to callback_url with correct payload', async () => {
    const db = makeDb({
      id: 't_1',
      title: 'My Task',
      status: 'done',
      callback_url: 'https://example.com/webhook',
    });
    await notify(db, 't_1', 'completed');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://example.com/webhook');
    assert.equal(fetchCalls[0].options.method, 'POST');
    assert.equal(fetchCalls[0].options.headers['Content-Type'], 'application/json');
    const body = JSON.parse(fetchCalls[0].options.body);
    assert.equal(body.event, 'completed');
    assert.equal(body.task_id, 't_1');
    assert.equal(body.title, 'My Task');
    assert.equal(body.status, 'done');
    assert.ok(body.timestamp);
  });

  it('catches and suppresses fetch errors gracefully', async () => {
    globalThis.fetch = async () => { throw new Error('Network error'); };
    const db = makeDb({
      id: 't_1',
      title: 'Test',
      status: 'done',
      callback_url: 'https://example.com/webhook',
    });
    await assert.doesNotReject(() => notify(db, 't_1', 'completed'));
  });

  it('includes correct event name and task data in payload', async () => {
    const db = makeDb({
      id: 't_42',
      title: 'Deploy',
      status: 'running',
      callback_url: 'https://hooks.example.com/notify',
    });
    await notify(db, 't_42', 'run_started');
    const body = JSON.parse(fetchCalls[0].options.body);
    assert.equal(body.event, 'run_started');
    assert.equal(body.task_id, 't_42');
    assert.equal(body.title, 'Deploy');
    assert.equal(body.status, 'running');
  });
});
