import { mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as board from './board.js';
import * as dockerRunner from './docker-runner.js';
import * as gitManager from './git-manager.js';
import * as specGenerator from './spec-generator.js';
import { decompose } from './decomposer.js';
import { render } from './status-renderer.js';
import { getModelForRole, getConfig } from './llm.js';
import { notify } from './notifier.js';

const PROFILES_DIR = process.env.PROFILES_DIR || '/opt/agent-loops/agents/profiles';
const HOOKS_DIR = process.env.HOOKS_DIR || '/opt/agent-loops/agents/hooks';
const TEMPLATES_DIR = process.env.TEMPLATES_DIR || '/opt/agent-loops/agents/templates';

const CONFIG = {
  DISPATCH_INTERVAL_MS: parseInt(process.env.DISPATCH_INTERVAL_MS) || 30000,
  STALE_TIMEOUT_MINUTES: parseInt(process.env.STALE_TIMEOUT_MINUTES) || 120,
  MAX_PARALLEL_CONTAINERS: parseInt(process.env.MAX_PARALLEL_CONTAINERS) || 3,
  CHECKER_ROLES: (process.env.CHECKER_ROLES || 'qa,security').split(','),
  BOARD_OUTPUT_PATH: process.env.BOARD_OUTPUT_PATH || '/opt/agent-loops/data/BOARD.md',
};

let shuttingDown = false;
let ticking = false;

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function isChecker(assignee) {
  return CONFIG.CHECKER_ROLES.includes(assignee);
}

function hasRunningSiblings(db, task) {
  const parents = board.getParents(db, task.id);
  for (const p of parents) {
    const siblings = board.getChildren(db, p.id);
    const runningMakers = siblings.filter(
      s => s.id !== task.id && s.status === 'running' && !isChecker(s.assignee)
    );
    if (runningMakers.length > 0) return true;
  }
  return false;
}

async function spawnAgent(db, task) {
  const model = getModelForRole(task.assignee);
  const agentProfile = task.assignee || 'backend';

  let workspace;
  try {
    if (task.repo_url) {
      workspace = await gitManager.prepareWorkspace(task);
    } else {
      const rootId = board.getRootTaskId(db, task.id);
      workspace = task.workspace_path || `/workspaces/${rootId}`;
      mkdirSync(workspace, { recursive: true });
      console.log(`[dispatcher] workspace for ${task.id}: ${workspace} (root=${rootId})`);
    }
  } catch (err) {
    console.error(`[dispatcher] workspace creation failed for ${task.id}:`, err.message);
    board.emitEvent(db, task.id, 'workspace_failed', { error: err.message });
    board.updateTask(db, task.id, { status: 'blocked' });
    board.addComment(db, task.id, 'system', `Workspace preparation failed: ${err.message}`);
    return;
  }

  try {
    mkdirSync(join(workspace, '.opencode', 'agents'), { recursive: true });
    copyFileSync(join(PROFILES_DIR, `${agentProfile}.md`), join(workspace, '.opencode', 'agents', `${agentProfile}.md`));
    copyFileSync(join(HOOKS_DIR, `${agentProfile}.hooks.yml`), join(workspace, '.iteratr.hooks.yml'));
    copyFileSync(join(TEMPLATES_DIR, `${agentProfile}.template`), join(workspace, '.iteratr.template'));
  } catch (err) {
    console.error(`[dispatcher] agent config copy warning for ${task.id}:`, err.message);
    board.addComment(db, task.id, 'system', `Agent config copy warning: ${err.message}`);
  }

  const context = board.getWorkerContext(db, task.id);
  if (!context) {
    board.updateTask(db, task.id, { status: 'blocked' });
    board.addComment(db, task.id, 'system', 'Task context not found, blocked');
    return;
  }
  const specFile = `spec--${task.id}.md`;
  specGenerator.generate(workspace, task, context, specFile);
  console.log(`[dispatcher] spec generated: ${join(workspace, specFile)}`);

  const run = board.createRun(db, task.id, { model });

  try {
    const container = await dockerRunner.spawn({
      task,
      run,
      model,
      workspace,
      agentProfile,
      specFile,
    });

    board.emitEvent(db, task.id, 'started', {
      run_id: run.id,
      container_id: container.id,
      container_name: container.name,
      model,
    });
  } catch (err) {
    console.error(`[dispatcher] spawn failed for ${task.id}:`, err.message);
    board.failRun(db, run.id, `spawn_failed: ${err.message}`);
    board.incrementFailure(db, task.id);
    board.emitEvent(db, task.id, 'spawn_failed', { error: err.message });
  }
}

async function collectResults(db, containerInfo) {
  const labels = containerInfo.Labels || {};
  const taskId = labels.task_id;
  const runId = labels.run_id;
  const assignee = labels.assignee;

  if (!taskId || !runId) return;

  try {
    const existingRun = board.getRuns(db, taskId).find(r => r.id === runId);
    if (existingRun && existingRun.outcome !== 'active') return;

    const cont = dockerRunner.getContainer(containerInfo.Id);
    const status = await dockerRunner.checkStatus(cont);

    if (!status.finished) return;

    if (status.oomKilled) {
      const logs = await dockerRunner.getLogs(cont);
      board.blockRun(db, runId, 'Container killed: out of memory');
      board.addComment(db, taskId, 'system', 'Container OOM killed.');
      board.emitEvent(db, taskId, 'oom_killed', { run_id: runId });
      await notify(db, taskId, 'task_blocked');
      return;
    }

    if (status.exitCode === 0) {
      const logs = await dockerRunner.getLogs(cont);
      const summary = extractSummary(logs) || 'Task completed successfully';
      board.completeRun(db, runId, summary, {
        exit_code: 0,
        files_changed: [],
      });

      if (!isChecker(assignee)) {
        const task = board.getTask(db, taskId);
        if (task?.repo_url) {
          try {
            await gitManager.commitAndPush(taskId, task.title || taskId);
          } catch (err) {
            board.addComment(db, taskId, 'system', `Git push failed: ${err.message}`);
            board.emitEvent(db, taskId, 'push_failed', { error: err.message });
          }
        } else {
          try {
            const rootId = board.getRootTaskId(db, taskId);
            const workspace = `/workspaces/${rootId}`;
            const rootTask = board.getTask(db, rootId);
            gitManager.initResultsRepo(workspace, rootId, rootTask?.title);
            gitManager.commitAndPushResults(workspace, taskId, task?.title, summary);
          } catch (err) {
            board.addComment(db, taskId, 'system', `Git push failed: ${err.message}`);
            board.emitEvent(db, taskId, 'push_failed', { error: err.message });
          }
        }
      }

      if (board.getTask(db, taskId)?.repo_url) {
        try {
          gitManager.removeWorktree(taskId);
        } catch (err) {
          console.error(`[dispatcher] worktree cleanup failed for ${taskId}:`, err.message);
        }
      }

      await notify(db, taskId, 'task_completed');
    } else {
      const logs = await dockerRunner.getLogs(cont);
      board.failRun(db, runId, `Exit code: ${status.exitCode}`);
      const failureCount = board.incrementFailure(db, taskId);
      board.emitEvent(db, taskId, 'crashed', {
        run_id: runId,
        exit_code: status.exitCode,
        logs_tail: logs.slice(-500),
      });
      const task = board.getTask(db, taskId);
      if (task && task.status !== 'gave_up') {
        board.updateTask(db, taskId, { status: 'ready' });
        board.addComment(db, taskId, 'system', `Container exited (${status.exitCode}), retrying (attempt ${failureCount})`);
        board.emitEvent(db, taskId, 'retrying', { failure_count: failureCount });
      }
      await notify(db, taskId, 'task_failed');
    }
  } catch (err) {
    console.error(`[dispatcher] result collection error for ${taskId}:`, err.message);
    board.addComment(db, taskId, 'system', `Result collection error: ${err.message}`);
  }
}

function extractSummary(logs) {
  const lines = logs.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('SESSION_COMPLETE:') || line.startsWith('ITERATION_SUMMARY:') || line.startsWith('Session complete')) {
      return line.replace(/^(SESSION_COMPLETE|ITERATION_SUMMARY|Session complete!?):\s*/, '');
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.summary) return parsed.summary;
      } catch {}
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length > 20 && line.length < 500 && !line.startsWith('[') && !line.startsWith('---')) {
      return line;
    }
  }
  return null;
}

async function checkRootCompletion(db, boardId) {
  const roots = board.listTasks(db, boardId, { status: 'running', parent_id: null });

  for (const root of roots) {
    const children = board.getChildren(db, root.id);
    if (children.length === 0) continue;

    const allDone = children.every(c => c.status === 'done' || c.status === 'archived');
    const anyFailed = children.some(c => c.status === 'gave_up');
    const anyBlocked = children.some(c => c.status === 'blocked');

    if (allDone && !anyFailed) {
      const summaries = [];
      for (const child of children) {
        const runs = board.getRuns(db, child.id);
        const completedRun = runs.find(r => r.outcome === 'completed');
        if (completedRun) {
          summaries.push({
            task: child.title,
            assignee: child.assignee,
            summary: completedRun.summary,
          });
        }
      }

      board.updateTask(db, root.id, {
        status: 'done',
        body: JSON.stringify({ consolidated_results: summaries }),
      });
      board.emitEvent(db, root.id, 'root_completed', { children: children.length });
      await notify(db, root.id, 'root_completed');
    } else if (anyFailed) {
      const failedChildren = children.filter(c => c.status === 'gave_up');
      board.updateTask(db, root.id, { status: 'gave_up' });
      board.emitEvent(db, root.id, 'root_failed', {
        failed_children: failedChildren.map(c => c.id),
      });
    } else if (anyBlocked) {
      board.updateTask(db, root.id, { status: 'blocked' });
      board.addComment(db, root.id, 'system', 'Root blocked: at least one child is blocked');
      board.emitEvent(db, root.id, 'root_blocked', {});
    }
  }
}

async function tick(db, boardId) {
  console.log(`[dispatcher] tick start board=${boardId}`);
  const running = await dockerRunner.listRunning();
  console.log(`[dispatcher] running containers: ${running.length}`);

  for (const c of running) {
    try {
      const labels = c.Labels || {};
      const runId = labels.run_id;
      if (!runId) continue;
      board.heartbeat(db, runId);

      if (await dockerRunner.isSessionComplete(c.Id)) {
        const taskId = labels.task_id;
        console.log(`[dispatcher] session complete detected for ${taskId}, stopping container`);
        await dockerRunner.stopContainer(c.Id);
      }
    } catch (err) {
      console.error('[dispatcher] heartbeat error:', err.message);
    }
  }

  const staleContainers = new Map();
  for (const c of running) {
    try {
      const labels = c.Labels || {};
      const taskId = labels.task_id;
      const runId = labels.run_id;
      if (!taskId || !runId) continue;
      const cont = dockerRunner.getContainer(c.Id);
      const status = await dockerRunner.checkStatus(cont);
      if (status.finished) {
        await collectResults(db, c);
      }
    } catch (err) {
      console.error('[dispatcher] running check error:', err.message);
    }
  }

  board.reclaimStale(db, boardId, CONFIG.STALE_TIMEOUT_MINUTES);
  const orphaned = board.reclaimOrphaned(db, boardId);
  if (orphaned > 0) console.log(`[dispatcher] reclaimed ${orphaned} orphaned tasks`);

  const triageTasks = board.autoDecomposeCandidates(db, boardId);
  console.log(`[dispatcher] auto-decompose candidates: ${triageTasks.length}`);
  for (const task of triageTasks) {
    try {
      console.log(`[dispatcher] decomposing task ${task.id}: ${task.title}`);
      await decompose(db, task);
      console.log(`[dispatcher] decomposed task ${task.id}`);
    } catch (err) {
      console.error(`[dispatcher] auto-decompose failed for ${task.id}:`, err.message);
      board.addComment(db, task.id, 'system', `Auto-decompose failed: ${err.message}`);
      board.updateTask(db, task.id, { status: 'blocked' });
    }
  }

  board.promoteReady(db, boardId);

  const currentRunningCount = await dockerRunner.runningCount();
  const slots = CONFIG.MAX_PARALLEL_CONTAINERS - currentRunningCount;
  console.log(`[dispatcher] running=${currentRunningCount} slots=${slots}`);
  const deferred = new Set();

  for (let i = 0; i < slots; i++) {
    const task = board.claimNextReady(db, boardId);
    if (!task) break;

    if (deferred.has(task.id)) {
      board.updateTask(db, task.id, { status: 'ready' });
      break;
    }

    if (isChecker(task.assignee) && hasRunningSiblings(db, task)) {
      board.updateTask(db, task.id, { status: 'ready' });
      deferred.add(task.id);
      continue;
    }

    await spawnAgent(db, task);
  }

  const CONTAINER_TIMEOUT_MS = parseInt(process.env.CONTAINER_TIMEOUT_MS) || 3600000;
  for (const c of running) {
    try {
      const labels = c.Labels || {};
      const runId = labels.run_id;
      if (!runId) continue;
      const runs = board.getRuns(db, labels.task_id);
      const activeRun = runs.find(r => r.id === runId);
      if (!activeRun?.started_at) continue;
      const startedAt = new Date(activeRun.started_at + 'Z').getTime();
      if (Date.now() - startedAt > CONTAINER_TIMEOUT_MS) {
        board.failRun(db, runId, `container_timeout after ${Math.round(CONTAINER_TIMEOUT_MS / 60000)} minutes`);
        board.addComment(db, labels.task_id, 'system', `Container timed out after ${Math.round(CONTAINER_TIMEOUT_MS / 60000)} minutes`);
        board.emitEvent(db, labels.task_id, 'container_timeout', { run_id: runId });
        await dockerRunner.stopContainer(c.Id);
      }
    } catch (err) {
      console.error('[dispatcher] timeout check error:', err.message);
    }
  }

  const exited = await dockerRunner.listExited();
  for (const c of exited) {
    try {
      await collectResults(db, c);
    } catch (err) {
      console.error('[dispatcher] exited collection error:', err.message);
    }
  }

  await dockerRunner.cleanupDone();

  render(db, boardId, { outputPath: CONFIG.BOARD_OUTPUT_PATH, maxContainers: CONFIG.MAX_PARALLEL_CONTAINERS });

  await checkRootCompletion(db, boardId);
  console.log(`[dispatcher] tick end board=${boardId}`);
}

async function waitForContainers(db, timeoutMs) {
  const start = Date.now();
  console.log('[dispatcher] waiting for running containers...');

  while (Date.now() - start < timeoutMs) {
    const count = await dockerRunner.runningCount();
    if (count === 0) {
      console.log('[dispatcher] all containers finished');
      return;
    }
    console.log(`[dispatcher] ${count} container(s) still running, waiting...`);
    await sleep(10000);
  }
  console.log('[dispatcher] timeout reached, exiting with containers still running');
}

export async function start(db, opts = {}) {
  const interval = opts.interval || CONFIG.DISPATCH_INTERVAL_MS;
  const boardId = opts.boardId || 1;
  const shutdownTimeout = parseInt(process.env.SHUTDOWN_TIMEOUT_MS) || 300000;

  console.log(`[dispatcher] starting loop: interval=${interval}ms, board=${boardId}`);

  let shutdownPromise;
  const onShutdown = () => {
    if (shuttingDown) return;
    console.log('[dispatcher] shutting down gracefully...');
    shuttingDown = true;
    shutdownPromise = waitForContainers(db, shutdownTimeout);
  };
  process.on('SIGTERM', onShutdown);
  process.on('SIGINT', onShutdown);

  while (!shuttingDown) {
    if (ticking) { await sleep(interval); continue; }
    ticking = true;
    try {
      const boards = board.listBoards(db);
      for (const b of boards) {
        await tick(db, b.id);
      }
    } catch (err) {
      console.error('[dispatcher] tick failed:', err.message);
    } finally {
      ticking = false;
    }

    await sleep(interval);
  }

  console.log('[dispatcher] stopped accepting new tasks');

  if (shutdownPromise) {
    await shutdownPromise;
  }

  try {
    console.log('[dispatcher] running final tick to collect results...');
    const boards = board.listBoards(db);
    for (const b of boards) {
      await tick(db, b.id);
    }
  } catch (err) {
    console.error('[dispatcher] final tick error:', err.message);
  }

  console.log('[dispatcher] shutdown complete');
}

export { tick, CONFIG };
