import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const TMP = join('/tmp', 'git-mgr-test-' + process.pid);
process.env.WORKSPACES_DIR = TMP;

const execCalls = [];
let execHandler = () => '';
const fsExistsPaths = new Set();
let fsReaddirResult = [];
const mkdirCalls = [];
const rmCalls = [];

function fakeExecFileSync(cmd, args, opts = {}) {
  execCalls.push({ cmd, args, opts });
  return execHandler(cmd, args, opts);
}

mock.module('node:child_process', {
  namedExports: {
    execFileSync: fakeExecFileSync,
  },
});

mock.module('node:fs', {
  namedExports: {
    existsSync: (p) => fsExistsPaths.has(p),
    mkdirSync: (...a) => { mkdirCalls.push(a); },
    readdirSync: () => fsReaddirResult,
    rmSync: (...a) => { rmCalls.push(a); },
  },
});

const gm = await import('../src/git-manager.js');

function hashUrl(url) {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

function gitSub(args) {
  if (args[0] === '-C') return args[2];
  return args[0];
}

describe('git-manager', () => {
  beforeEach(() => {
    execCalls.length = 0;
    execHandler = () => '';
    fsExistsPaths.clear();
    fsReaddirResult = [];
    mkdirCalls.length = 0;
    rmCalls.length = 0;
  });

  it('ensureClone clones bare repo when not exists', async () => {
    const url = 'https://github.com/test/repo.git';
    const h = hashUrl(url);
    execHandler = () => '';

    const result = await gm.ensureClone(url);

    assert.equal(result, join(TMP, 'repos', h));
    const cloneCall = execCalls.find(c => c.args[0] === 'clone');
    assert.ok(cloneCall);
    assert.ok(cloneCall.args.includes('--bare'));
    assert.ok(cloneCall.args.includes(url));
    assert.equal(cloneCall.opts.timeout, 120000);
  });

  it('ensureClone fetches when repo already exists', async () => {
    const url = 'https://github.com/test/repo.git';
    const h = hashUrl(url);
    fsExistsPaths.add(join(TMP, 'repos', h, 'HEAD'));
    execHandler = () => '';

    const result = await gm.ensureClone(url);

    assert.equal(result, join(TMP, 'repos', h));
    const fetchCall = execCalls.find(c => gitSub(c.args) === 'fetch');
    assert.ok(fetchCall);
    assert.ok(fetchCall.args.includes('--all'));
    assert.ok(fetchCall.args.includes('--prune'));
    assert.ok(!execCalls.some(c => c.args[0] === 'clone'));
  });

  it('ensureClone retries on failure', async () => {
    const url = 'https://github.com/test/repo3.git';
    let cloneAttempts = 0;
    execHandler = (cmd, args) => {
      if (args[0] === 'clone') {
        cloneAttempts++;
        if (cloneAttempts <= 1) {
          const err = new Error('network error');
          err.stderr = 'fatal: unable to access';
          throw err;
        }
      }
      return '';
    };

    const result = await gm.ensureClone(url);

    assert.ok(result);
    assert.equal(cloneAttempts, 2);
    assert.ok(execCalls.filter(c => c.args[0] === 'clone').length >= 2);
  });

  it('createWorktree creates branch and worktree', async () => {
    const task = { id: 't-123', repo_url: 'https://github.com/test/repo.git', repo_branch: 'main' };
    execHandler = () => '';

    const result = await gm.createWorktree(task);

    assert.equal(result, join(TMP, 't-123'));
    const wtAdd = execCalls.find(c => c.args[0] === 'worktree' && c.args[1] === 'add');
    assert.ok(wtAdd);
    assert.ok(wtAdd.args.includes('-b'));
    assert.ok(wtAdd.args.includes('task/t-123'));
    assert.ok(wtAdd.args.includes('origin/main'));
  });

  it('createWorktree removes existing worktree before creating new one', async () => {
    const task = { id: 't-456', repo_url: 'https://github.com/test/repo.git' };
    fsExistsPaths.add(join(TMP, 't-456'));
    execHandler = () => '';

    await gm.createWorktree(task);

    const wtRemove = execCalls.find(c => c.args[0] === 'worktree' && c.args[1] === 'remove');
    assert.ok(wtRemove);
    assert.ok(wtRemove.args.includes('--force'));
    assert.ok(rmCalls.some(call => call[0] === join(TMP, 't-456')));
    const wtAdd = execCalls.find(c => c.args[0] === 'worktree' && c.args[1] === 'add');
    assert.ok(wtAdd);
  });

  it('commitAndPush adds, commits, and pushes', () => {
    const taskId = 't-789';
    fsExistsPaths.add(join(TMP, taskId));
    execHandler = (cmd, args) => {
      if (gitSub(args) === 'rev-parse') return 'deadbeef1234';
      return '';
    };

    const result = gm.commitAndPush(taskId, 'test commit');

    assert.equal(result, 'deadbeef1234');
    assert.ok(execCalls.some(c => gitSub(c.args) === 'add' && c.args.includes('-A')));
    assert.ok(execCalls.some(c => gitSub(c.args) === 'commit'));
    assert.ok(execCalls.some(c => gitSub(c.args) === 'push'));
    const commitCall = execCalls.find(c => gitSub(c.args) === 'commit');
    assert.ok(commitCall.args.includes('feat(t-789): test commit'));
    assert.ok(commitCall.args.includes('--no-verify'));
  });

  it('commitAndPush retries push with rebase on first failure', () => {
    const taskId = 't-retry';
    fsExistsPaths.add(join(TMP, taskId));
    let pushAttempts = 0;
    execHandler = (cmd, args) => {
      const sub = gitSub(args);
      if (sub === 'push') {
        pushAttempts++;
        if (pushAttempts === 1) {
          const err = new Error('push failed');
          err.stderr = 'rejected';
          throw err;
        }
      }
      if (sub === 'rev-parse') return 'cafe1234';
      return '';
    };

    const result = gm.commitAndPush(taskId, 'retry test');

    assert.equal(result, 'cafe1234');
    assert.ok(execCalls.some(c => gitSub(c.args) === 'pull' && c.args.includes('--rebase')));
    assert.equal(pushAttempts, 2);
  });

  it('getDiff returns diff output', () => {
    const taskId = 't-diff';
    fsExistsPaths.add(join(TMP, taskId));
    execHandler = (cmd, args) => {
      if (args.includes('diff')) return '+++ new line\n--- old line';
      return '';
    };

    const result = gm.getDiff(taskId, 'main');

    assert.equal(result, '+++ new line\n--- old line');
    const diffCall = execCalls.find(c => gitSub(c.args) === 'diff');
    assert.ok(diffCall);
    assert.ok(diffCall.args.includes('origin/main...HEAD'));
  });

  it('removeWorktree removes directory', () => {
    const taskId = 't-remove';
    const wtPath = join(TMP, taskId);
    fsExistsPaths.add(wtPath);
    fsExistsPaths.add(join(TMP, 'repos'));
    fsReaddirResult = ['repo1', 'repo2'];
    execHandler = () => '';

    gm.removeWorktree(taskId);

    const wtRemoveCalls = execCalls.filter(c => c.args[0] === '-C' && c.args.includes('worktree') && c.args.includes('remove'));
    assert.equal(wtRemoveCalls.length, 2);
    assert.ok(rmCalls.some(call => call[0] === wtPath));
  });

  it('getChangedFiles returns array of filenames', () => {
    const taskId = 't-files';
    fsExistsPaths.add(join(TMP, taskId));
    execHandler = () => 'src/a.js\nsrc/b.js\nREADME.md';

    const result = gm.getChangedFiles(taskId, 'main');

    assert.deepEqual(result, ['src/a.js', 'src/b.js', 'README.md']);
    const diffCall = execCalls.find(c => gitSub(c.args) === 'diff');
    assert.ok(diffCall);
    assert.ok(diffCall.args.includes('--name-only'));
  });
});
