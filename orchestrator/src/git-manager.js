import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RESULTS_REPO = process.env.RESULTS_REPO || '';
const GIT_USER_NAME = process.env.GIT_USER_NAME || 'Agent Loops';
const GIT_USER_EMAIL = process.env.GIT_USER_EMAIL || 'agent-loops@localhost';

const BASE = process.env.WORKSPACES_DIR || '/workspaces';

function hashUrl(url) {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runGit(args, opts = {}) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      timeout: opts.timeout || 60000,
      cwd: opts.cwd,
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch (err) {
    if (opts.throwOnError !== false) {
      const msg = err.stderr?.toString().trim() || err.message;
      throw new Error(`git ${args[0]} failed: ${msg}`);
    }
    return err.stdout?.toString().trim() || '';
  }
}

export async function ensureClone(repoUrl) {
  const h = hashUrl(repoUrl);
  const repoPath = join(BASE, 'repos', h);

  if (existsSync(join(repoPath, 'HEAD'))) {
    runGit(['-C', repoPath, 'fetch', '--all', '--prune'], { cwd: repoPath, throwOnError: false });
    return repoPath;
  }

  mkdirSync(join(BASE, 'repos'), { recursive: true });

  let retries = 2;
  for (let i = 0; i <= retries; i++) {
    try {
      runGit(['clone', repoUrl, repoPath, '--bare'], { timeout: 120000 });
      return repoPath;
    } catch (err) {
      if (i === retries) throw err;
      const delay = Math.pow(2, i) * 1000;
      await sleep(delay);
    }
  }
}

export async function createWorktree(task) {
  const { id, repo_url: repoUrl, repo_branch: branch } = task;
  const barePath = await ensureClone(repoUrl);
  const worktreePath = join(BASE, id);
  const branchName = `task/${id}`;
  const baseBranch = branch || 'main';

  if (existsSync(worktreePath)) {
    runGit(['worktree', 'remove', worktreePath, '--force'], { cwd: barePath, throwOnError: false });
    rmSync(worktreePath, { recursive: true, force: true });
  }

  try {
    runGit(['-C', barePath, 'branch', '-d', branchName], { cwd: barePath, throwOnError: false });
  } catch {}

  try {
    runGit(['worktree', 'add', worktreePath, '-b', branchName, `origin/${baseBranch}`], {
      cwd: barePath,
      timeout: 60000,
    });
  } catch (err) {
    if (err.message.includes('conflict')) {
      const conflicts = runGit(
        ['-C', worktreePath, 'diff', '--name-only', '--diff-filter=U'],
        { cwd: worktreePath, throwOnError: false }
      );
      throw Object.assign(new Error(`merge_conflict: ${conflicts}`), {
        code: 'MERGE_CONFLICT',
        conflictFiles: conflicts ? conflicts.split('\n').filter(Boolean) : [],
      });
    }
    throw err;
  }

  return worktreePath;
}

export function commitAndPush(taskId, taskTitle) {
  const worktreePath = join(BASE, taskId);
  if (!existsSync(worktreePath)) throw new Error(`workspace not found: ${worktreePath}`);

  const branchName = `task/${taskId}`;
  const msg = `feat(${taskId}): ${taskTitle || 'automated agent changes'}`;

  runGit(['diff', '--quiet'], { cwd: worktreePath, throwOnError: false });
  runGit(['diff', '--cached', '--quiet'], { cwd: worktreePath, throwOnError: false });

  runGit(['-C', worktreePath, 'add', '-A'], { cwd: worktreePath });
  runGit(['-C', worktreePath, 'commit', '-m', msg, '--no-verify'], {
    cwd: worktreePath,
    throwOnError: false,
  });

  try {
    runGit(['-C', worktreePath, 'push', 'origin', branchName], { cwd: worktreePath, timeout: 30000 });
  } catch (err) {
    try {
      runGit(['-C', worktreePath, 'pull', '--rebase', 'origin', branchName], {
        cwd: worktreePath,
        throwOnError: false,
      });
      runGit(['-C', worktreePath, 'push', 'origin', branchName], { cwd: worktreePath, timeout: 30000 });
    } catch {
      throw Object.assign(new Error(`push_rejected: ${err.message}`), { code: 'PUSH_REJECTED' });
    }
  }

  return runGit(['-C', worktreePath, 'rev-parse', 'HEAD'], { cwd: worktreePath });
}

export function getDiff(taskId, branch) {
  const worktreePath = join(BASE, taskId);
  if (!existsSync(worktreePath)) return '';
  const baseBranch = branch || 'main';
  return runGit(['-C', worktreePath, 'diff', `origin/${baseBranch}...HEAD`], {
    cwd: worktreePath,
    throwOnError: false,
  });
}

export function removeWorktree(taskId) {
  const worktreePath = join(BASE, taskId);
  const barePath = join(BASE, 'repos');

  if (existsSync(worktreePath)) {
    if (existsSync(barePath)) {
      const repos = readdirSync(barePath);
      for (const repo of repos) {
        runGit(['-C', join(barePath, repo), 'worktree', 'remove', worktreePath, '--force'], {
          throwOnError: false,
        });
      }
    }
    rmSync(worktreePath, { recursive: true, force: true });
  }
}

export function getChangedFiles(taskId, branch) {
  const worktreePath = join(BASE, taskId);
  if (!existsSync(worktreePath)) return [];
  const baseBranch = branch || 'main';
  const output = runGit(['-C', worktreePath, 'diff', '--name-only', `origin/${baseBranch}...HEAD`], {
    cwd: worktreePath,
    throwOnError: false,
  });
  return output.split('\n').filter(Boolean);
}

export async function prepareWorkspace(task) {
  return createWorktree(task);
}

export function initResultsRepo(workspace, rootTaskId, rootTitle) {
  if (!RESULTS_REPO) return false;
  if (!existsSync(workspace)) throw new Error(`workspace not found: ${workspace}`);

  if (!existsSync(join(workspace, '.git'))) {
    runGit(['init'], { cwd: workspace });
    runGit(['config', 'user.name', GIT_USER_NAME], { cwd: workspace });
    runGit(['config', 'user.email', GIT_USER_EMAIL], { cwd: workspace });

    const gitignore = ['.iteratr/', '.opencode/'];
    writeFileSync(join(workspace, '.gitignore'), gitignore.join('\n') + '\n');

    const msg = `init: ${rootTitle || rootTaskId}`;
    runGit(['add', '-A'], { cwd: workspace });
    runGit(['commit', '-m', msg, '--no-verify'], { cwd: workspace, throwOnError: false });

    const branch = runGit(['branch', '--show-current'], { cwd: workspace }) || 'main';
    runGit(['remote', 'add', 'origin', RESULTS_REPO], { cwd: workspace, throwOnError: false });
    try {
      runGit(['push', '-u', 'origin', branch], { cwd: workspace, timeout: 30000 });
    } catch {
      runGit(['pull', '--rebase', 'origin', branch], { cwd: workspace, throwOnError: false });
      runGit(['push', '-u', 'origin', branch], { cwd: workspace, timeout: 30000 });
    }

    console.log(`[git] initialized results repo for ${rootTaskId}`);
    return true;
  }

  return false;
}

export function commitAndPushResults(workspace, taskId, taskTitle, summary) {
  if (!RESULTS_REPO) return false;
  if (!existsSync(workspace) || !existsSync(join(workspace, '.git'))) return false;

  const status = runGit(['status', '--porcelain'], { cwd: workspace, throwOnError: false });
  if (!status || status.trim().length === 0) {
    console.log(`[git] no changes to commit for ${taskId}`);
    return false;
  }

  const title = taskTitle || 'agent changes';
  const msg = summary
    ? `feat(${taskId}): ${title}\n\n${summary}`
    : `feat(${taskId}): ${title}`;
  runGit(['add', '-A'], { cwd: workspace });
  runGit(['commit', '-m', msg, '--no-verify'], { cwd: workspace, throwOnError: false });

  const branch = runGit(['branch', '--show-current'], { cwd: workspace }) || 'main';
  try {
    runGit(['push', 'origin', branch], { cwd: workspace, timeout: 30000 });
  } catch {
    runGit(['pull', '--rebase', 'origin', branch], { cwd: workspace, throwOnError: false });
    runGit(['push', 'origin', branch], { cwd: workspace, timeout: 30000 });
  }

  const sha = runGit(['rev-parse', '--short', 'HEAD'], { cwd: workspace });
  console.log(`[git] pushed ${taskId}: ${sha}`);
  return true;
}
