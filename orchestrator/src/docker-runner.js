import Docker from 'dockerode';
import { getContainerEnv } from './llm.js';

const docker = new Docker();
const WORKSPACES_VOLUME = process.env.WORKSPACES_VOLUME || 'agent-loops_workspaces';

function demuxLogs(buffer) {
  const output = [];
  const headerSize = 8;
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + headerSize > buffer.length) break;
    const payloadLen = buffer.readUInt32BE(offset + 4);
    offset += headerSize;
    if (offset + payloadLen > buffer.length) break;
    output.push(buffer.toString('utf8', offset, offset + payloadLen));
    offset += payloadLen;
  }
  return output.join('');
}

export async function spawn(config) {
  const { task, run, model, workspace, agentProfile, specFile = 'spec.md' } = config;

  const container = await docker.createContainer({
    Image: process.env.ITERATR_IMAGE || 'agent-loops-agent:latest',
    name: `agent-${agentProfile}-${task.id}`,
    Labels: {
      'agent-loops.role': 'agent',
      task_id: task.id,
      run_id: run.id,
      assignee: agentProfile,
    },
    HostConfig: {
      Memory: parseInt(process.env.AGENT_MEMORY_BYTES) || 1610612736,
      NanoCpus: parseInt(process.env.AGENT_NANO_CPUS) || 1000000000,
      PidsLimit: 256,
      Mounts: [
        {
          Type: 'volume',
          Source: WORKSPACES_VOLUME,
          Target: '/workspaces',
        },
      ],
      LogConfig: {
        Type: 'json-file',
        Config: { 'max-size': '10m', 'max-file': '3' },
      },
      AutoRemove: false,
    },
    Env: [
      `AGENT_TASK_ID=${task.id}`,
      `AGENT_RUN_ID=${run.id}`,
      `AGENT_ROLE=${agentProfile}`,
      ...getContainerEnv(),
    ],
    Cmd: [
      'build',
      '--model', model.includes('/') ? model : `litellm/${model}`,
      '--spec', specFile,
      '--headless',
      '--iterations', process.env.ITERATR_MAX_ITERATIONS || '0',
    ],
    WorkingDir: workspace,
  });

  await container.start();
  return container;
}

const AGENT_FILTER = { label: ['agent-loops.role=agent'] };

export async function listRunning() {
  return docker.listContainers({
    all: false,
    filters: {
      ...AGENT_FILTER,
      status: ['running'],
    },
  });
}

export async function runningCount() {
  const containers = await listRunning();
  return containers.length;
}

export async function checkStatus(container) {
  const info = await container.inspect();
  return {
    status: info.State.Status,
    exitCode: info.State.ExitCode ?? null,
    finished: !['running', 'created', 'paused'].includes(info.State.Status),
    oomKilled: info.State.OOMKilled || false,
  };
}

export async function getLogs(container) {
  const logs = await container.logs({ stdout: true, stderr: true, tail: 500 });
  return demuxLogs(logs);
}

export async function cleanupDone() {
  const containers = await docker.listContainers({
    all: true,
    filters: {
      ...AGENT_FILTER,
      status: ['exited', 'dead'],
    },
  });
  for (const c of containers) {
    const cont = docker.getContainer(c.Id);
    await cont.remove({ v: false });
  }
  return containers.length;
}

export async function listExited() {
  return docker.listContainers({
    all: true,
    filters: { ...AGENT_FILTER, status: ['exited', 'dead'] },
  });
}

export function getContainer(id) {
  return docker.getContainer(id);
}

export async function remove(containerId) {
  const container = docker.getContainer(containerId);
  await container.remove({ force: true });
}

export async function stopContainer(containerId) {
  const container = docker.getContainer(containerId);
  await container.stop({ t: 10 });
}

export async function isSessionComplete(containerId) {
  try {
    const container = docker.getContainer(containerId);
    const logs = await container.logs({ stdout: true, stderr: true, tail: 100 });
    const text = logs.toString('utf8');
    return text.includes('session-complete') || text.includes('Session complete');
  } catch {
    return false;
  }
}

export async function waitForContainer(container, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('container_wait_timeout'));
    }, timeoutMs);

    container.wait((err, result) => {
      clearTimeout(timer);
      if (err) return reject(err);
      resolve(result);
    });
  });
}
