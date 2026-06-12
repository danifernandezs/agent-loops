import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

const dockerState = {
  createCalls: [],
  listResult: [],
  containerMocks: new Map(),
  listFilters: [],
  removeCalls: [],
  stopCalls: [],
};

class FakeDocker {
  async createContainer(opts) {
    dockerState.createCalls.push(opts);
    const ctr = {
      id: 'ctr-' + dockerState.createCalls.length,
      start: async () => {},
      inspect: async () => ({
        State: { Status: 'running', ExitCode: 0, OOMKilled: false },
      }),
      logs: async () => Buffer.from('container log output'),
      remove: async (removeOpts) => {
        dockerState.removeCalls.push({ id: ctr.id, opts: removeOpts });
      },
      stop: async (stopOpts) => {
        dockerState.stopCalls.push({ id: ctr.id, opts: stopOpts });
      },
      wait: (cb) => { cb(null, { StatusCode: 0 }); },
    };
    dockerState.containerMocks.set(ctr.id, ctr);
    return ctr;
  }

  async listContainers(opts) {
    dockerState.listFilters.push(opts);
    return dockerState.listResult;
  }

  getContainer(id) {
    if (dockerState.containerMocks.has(id)) {
      return dockerState.containerMocks.get(id);
    }
    return {
      id,
      inspect: async () => ({
        State: { Status: 'exited', ExitCode: 0, OOMKilled: false },
      }),
      remove: async (opts) => {
        dockerState.removeCalls.push({ id, opts });
      },
      stop: async (opts) => {
        dockerState.stopCalls.push({ id, opts });
      },
      wait: (cb) => { cb(null, { StatusCode: 0 }); },
    };
  }
}

const containerEnvResult = [
  'LLM_BASE_URL=http://test.local',
  'LLM_API_KEY=test-key-123',
  'LLM_PROVIDER=openai',
  'ITERATR_PROVIDER_URL=http://test.local/v1',
  'ITERATR_PROVIDER_API_KEY=test-key-123',
  'DEEPSEEK_API_KEY=test-key-123',
];

mock.module('dockerode', {
  defaultExport: FakeDocker,
});

mock.module('../src/llm.js', {
  namedExports: {
    getContainerEnv: () => containerEnvResult,
  },
});

const dr = await import('../src/docker-runner.js');

function makeConfig(overrides = {}) {
  return {
    task: { id: 't-001' },
    run: { id: 'r-001' },
    model: 'litellm/s2az-4.5-flash',
    workspace: '/ws/task-1',
    agentProfile: 'coder',
    ...overrides,
  };
}

describe('docker-runner', () => {
  beforeEach(() => {
    dockerState.createCalls.length = 0;
    dockerState.listResult = [];
    dockerState.containerMocks.clear();
    dockerState.listFilters.length = 0;
    dockerState.removeCalls.length = 0;
    dockerState.stopCalls.length = 0;
  });

  it('spawn creates container with correct image, name, labels', async () => {
    const config = makeConfig();
    await dr.spawn(config);

    assert.equal(dockerState.createCalls.length, 1);
    const opts = dockerState.createCalls[0];
    assert.equal(opts.Image, 'agent-loops-agent:latest');
    assert.equal(opts.name, 'agent-coder-t-001');
    assert.deepEqual(opts.Labels, {
      'agent-loops.role': 'agent',
      task_id: 't-001',
      run_id: 'r-001',
      assignee: 'coder',
    });
  });

  it('spawn sets memory limit to 1.5GB and 1 CPU', async () => {
    await dr.spawn(makeConfig());

    const opts = dockerState.createCalls[0];
    assert.equal(opts.HostConfig.Memory, 1610612736);
    assert.equal(opts.HostConfig.NanoCpus, 1000000000);
  });

  it('spawn starts container and returns it', async () => {
    let started = false;
    const config = makeConfig();
    const mockCtr = {
      id: 'ctr-test',
      start: async () => { started = true; },
    };
    dockerState.containerMocks.set('ctr-test', mockCtr);

    dockerState.createCalls.length = 0;
    const origCreate = FakeDocker.prototype.createContainer;
    FakeDocker.prototype.createContainer = async function () {
      const ctr = await origCreate.call(this);
      started = false;
      return {
        ...ctr,
        id: 'ctr-test',
        start: async () => { started = true; },
      };
    };

    const container = await dr.spawn(config);
    assert.ok(started);
    assert.ok(container);
    assert.equal(container.id, 'ctr-test');

    FakeDocker.prototype.createContainer = origCreate;
  });

  it('spawn passes container env from getContainerEnv', async () => {
    await dr.spawn(makeConfig());

    const opts = dockerState.createCalls[0];
    for (const envVar of containerEnvResult) {
      assert.ok(opts.Env.includes(envVar), `missing ${envVar}`);
    }
    assert.ok(opts.Env.includes('AGENT_TASK_ID=t-001'));
    assert.ok(opts.Env.includes('AGENT_RUN_ID=r-001'));
    assert.ok(opts.Env.includes('AGENT_ROLE=coder'));
  });

  it('spawn uses iteratr build command', async () => {
    await dr.spawn(makeConfig());

    const opts = dockerState.createCalls[0];
    assert.deepEqual(opts.Cmd, ['build', '--model', 'litellm/s2az-4.5-flash', '--spec', 'spec.md', '--headless']);
  });

  it('listRunning filters by agent-loops.role label', async () => {
    dockerState.listResult = [
      { Id: 'abc', Labels: { 'agent-loops.role': 'agent' }, State: 'running' },
    ];

    const containers = await dr.listRunning();

    assert.equal(containers.length, 1);
    assert.ok(dockerState.listFilters.length > 0);
    const filter = dockerState.listFilters[0];
    assert.equal(filter.all, false);
    assert.deepEqual(filter.filters.label, ['agent-loops.role=agent']);
    assert.deepEqual(filter.filters.status, ['running']);
  });

  it('runningCount returns correct count', async () => {
    dockerState.listResult = [
      { Id: 'a' },
      { Id: 'b' },
      { Id: 'c' },
    ];

    const count = await dr.runningCount();

    assert.equal(count, 3);
  });

  it('checkStatus returns finished=true for exited container', async () => {
    const mockContainer = {
      inspect: async () => ({
        State: { Status: 'exited', ExitCode: 0, OOMKilled: false },
      }),
    };

    const result = await dr.checkStatus(mockContainer);

    assert.equal(result.status, 'exited');
    assert.equal(result.exitCode, 0);
    assert.equal(result.finished, true);
    assert.equal(result.oomKilled, false);
  });

  it('checkStatus detects OOM kill', async () => {
    const mockContainer = {
      inspect: async () => ({
        State: { Status: 'exited', ExitCode: 137, OOMKilled: true },
      }),
    };

    const result = await dr.checkStatus(mockContainer);

    assert.equal(result.oomKilled, true);
    assert.equal(result.exitCode, 137);
    assert.equal(result.finished, true);
  });

  it('cleanupDone removes exited containers', async () => {
    const mockCtr = {
      id: 'exited-1',
      remove: async (opts) => {
        dockerState.removeCalls.push({ id: 'exited-1', opts });
      },
    };
    dockerState.containerMocks.set('exited-1', mockCtr);
    dockerState.listResult = [{ Id: 'exited-1', Labels: { 'agent-loops.role': 'agent' } }];

    const count = await dr.cleanupDone();

    assert.equal(count, 1);
    assert.equal(dockerState.removeCalls.length, 1);
    assert.deepEqual(dockerState.removeCalls[0].opts, { force: true });
    const filter = dockerState.listFilters[0];
    assert.equal(filter.all, true);
    assert.deepEqual(filter.filters.label, ['agent-loops.role=agent']);
    assert.deepEqual(filter.filters.status, ['exited', 'dead']);
  });

  it('stopContainer stops with 10s timeout', async () => {
    const mockCtr = {
      id: 'stop-1',
      stop: async (opts) => {
        dockerState.stopCalls.push({ id: 'stop-1', opts });
      },
    };
    dockerState.containerMocks.set('stop-1', mockCtr);

    await dr.stopContainer('stop-1');

    assert.equal(dockerState.stopCalls.length, 1);
    assert.deepEqual(dockerState.stopCalls[0].opts, { t: 10 });
  });
});
