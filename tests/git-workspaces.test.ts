import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import {
  prepareTaskWorktree,
  removeTaskWorktree,
  syncMasterForRefinement,
  taskWorktreeBranch,
} from '../server/lib/git-workspaces';

import * as github from '../server/lib/github-quality';

const testRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'agent-kanban-git-workspaces-')));

afterAll(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

describe('Git workspace isolation', () => {
  test('fast-forwards the main master before refinement while preserving non-conflicting local context', async () => {
    const repository = createRepository('refinement');
    commitAndPush(repository.seed, 'remote.txt', 'latest master\n', 'remote update');

    const firstSync = await syncMasterForRefinement(repository.main);
    expect(firstSync).toMatchObject({ branchName: 'master', dirty: false });
    expect(readFileSync(path.join(repository.main, 'remote.txt'), 'utf8')).toBe('latest master\n');
    expect(firstSync.revision).toBe(git(repository.main, ['rev-parse', 'HEAD']));

    writeFileSync(path.join(repository.main, 'local-notes.txt'), 'local context\n');
    commitAndPush(repository.seed, 'second-remote.txt', 'newer master\n', 'second remote update');
    const dirtySync = await syncMasterForRefinement(repository.main);
    expect(dirtySync.dirty).toBe(true);
    expect(dirtySync.revision).toBe(`${git(repository.main, ['rev-parse', 'HEAD'])}-dirty`);
    expect(readFileSync(path.join(repository.main, 'local-notes.txt'), 'utf8')).toBe('local context\n');
    expect(readFileSync(path.join(repository.main, 'second-remote.txt'), 'utf8')).toBe('newer master\n');
  });

  test('rejects refinement outside the main master branch', async () => {
    const repository = createRepository('wrong-branch');
    git(repository.main, ['switch', '-c', 'feature/local']);

    await expect(syncMasterForRefinement(repository.main)).rejects.toMatchObject({
      code: 'refinement_master_sync_failed',
    });
  });

  test('creates and reuses one isolated codex worktree per AI task', async () => {
    const repository = createRepository('tasks');
    commitAndPush(repository.seed, 'remote.txt', 'task base\n', 'task base update');
    const firstPath = path.join(repository.root, 'worktrees', 'task-one');
    const secondPath = path.join(repository.root, 'worktrees', 'task-two');

    const first = await prepareTaskWorktree({
      projectPath: repository.main,
      worktreePath: firstPath,
      taskId: '11111111-aaaa-bbbb-cccc-111111111111',
      taskKey: 'PROJ-1',
    });
    expect(first).toMatchObject({
      worktreeRoot: firstPath,
      branchName: taskWorktreeBranch('PROJ-1', '11111111-aaaa-bbbb-cccc-111111111111'),
      createdNow: true,
      recoveryRef: null,
    });
    expect(readFileSync(path.join(first.projectPath, 'remote.txt'), 'utf8')).toBe('task base\n');
    writeFileSync(path.join(first.projectPath, 'task-one.txt'), 'keep this work\n');

    const second = await prepareTaskWorktree({
      projectPath: repository.main,
      worktreePath: secondPath,
      taskId: '22222222-aaaa-bbbb-cccc-222222222222',
      taskKey: 'PROJ-2',
    });
    expect(second.branchName).not.toBe(first.branchName);
    expect(second.worktreeRoot).not.toBe(first.worktreeRoot);
    expect(git(second.worktreeRoot, ['status', '--porcelain'])).toBe('');

    git(first.worktreeRoot, ['switch', '-c', 'codex/proj-1-follow-up-fix']);
    const reused = await prepareTaskWorktree({
      projectPath: repository.main,
      worktreePath: firstPath,
      taskId: '11111111-aaaa-bbbb-cccc-111111111111',
      taskKey: 'PROJ-1',
    });
    expect(reused.createdNow).toBe(false);
    expect(reused.worktreeRoot).toBe(first.worktreeRoot);
    expect(reused.branchName).toBe('codex/proj-1-follow-up-fix');
    expect(reused.recoveryRef).toMatch(/^refs\/agent-kanban\/recovery\/11111111aaaabbbbcccc111111111111\//);
    expect(readFileSync(path.join(reused.projectPath, 'task-one.txt'), 'utf8')).toBe('keep this work\n');
    expect(git(reused.worktreeRoot, ['show', `${reused.recoveryRef}:task-one.txt`])).toBe('keep this work');
    expect(git(reused.worktreeRoot, ['status', '--porcelain'])).toContain('?? task-one.txt');
    expect(git(repository.main, ['status', '--porcelain'])).toBe('');

    await expect(removeTaskWorktree({
      projectPath: repository.main,
      worktreePath: firstPath,
      eligibility: () => ({ requirePullRequest: false }),
    })).resolves.toMatchObject({ removed: false, reason: 'dirty' });
    expect(existsSync(firstPath)).toBe(true);

    git(first.worktreeRoot, ['add', 'task-one.txt']);
    git(first.worktreeRoot, ['commit', '-m', 'finish task one']);
    await expect(removeTaskWorktree({
      projectPath: repository.main, worktreePath: firstPath, eligibility: () => ({ requirePullRequest: false }),
    })).resolves.toMatchObject({ reason: 'unmerged' });
    git(first.worktreeRoot, ['push', 'origin', 'HEAD:refs/heads/master']);
    await expect(removeTaskWorktree({
      projectPath: repository.main,
      worktreePath: firstPath,
      eligibility: () => ({ requirePullRequest: false }),
    })).resolves.toMatchObject({
      removed: true,
      branchName: 'codex/proj-1-follow-up-fix',
      reason: 'removed',
    });
    expect(existsSync(firstPath)).toBe(false);
  });
  test('keeps important ignored and modified files, and deletes only a verified duplicate build', async () => {
    const repository = createRepository('ignored');
    commitAndPush(repository.seed, '.gitignore', '.env\n.output/\n.data/\nnode_modules/\n', 'ignore local state');
    const tree = path.join(repository.root, 'tree');
    await prepareTaskWorktree({ projectPath: repository.main, worktreePath: tree, taskId: 'one', taskKey: 'TASK-1' });
    const cleanup = () => removeTaskWorktree({ projectPath: repository.main, worktreePath: tree, eligibility: () => ({ requirePullRequest: false }) });
    for (const name of ['.env', '.data/local.sqlite', '.output/server/notes.txt']) {
      mkdirSync(path.dirname(path.join(tree, name)), { recursive: true });
      writeFileSync(path.join(tree, name), 'important');
      await expect(cleanup()).resolves.toMatchObject({ reason: 'ignored', removed: false });
      expect(readFileSync(path.join(tree, name), 'utf8')).toBe('important');
      rmSync(path.join(tree, name));
    }
    writeFileSync(path.join(tree, 'README.md'), 'private change');
    git(tree, ['update-index', '--assume-unchanged', 'README.md']);
    await expect(cleanup()).resolves.toMatchObject({ reason: 'dirty' });
    git(tree, ['update-index', '--no-assume-unchanged', 'README.md']);
    git(tree, ['restore', 'README.md']);
    for (const dir of [tree, repository.main]) {
      mkdirSync(path.join(dir, '.output/server'), { recursive: true });
      writeFileSync(path.join(dir, '.output/server/build.js'), 'build');
    }
    await expect(cleanup()).resolves.toMatchObject({ removed: true });
    expect(readFileSync(path.join(repository.main, '.output/server/build.js'), 'utf8')).toBe('build');
  });

  test('rechecks eligibility under the repository lock before removal and honours Git locks', async () => {
    const repo = createRepository('in-use');
    const tree = path.join(repo.root, 'tree');
    await prepareTaskWorktree({ projectPath: repo.main, worktreePath: tree, taskId: 'two', taskKey: 'TASK-2' });
    const input = { projectPath: repo.main, worktreePath: tree, eligibility: () => ({ requirePullRequest: false }) };
    git(repo.main, ['worktree', 'lock', tree]);
    await expect(removeTaskWorktree(input)).resolves.toMatchObject({ reason: 'in_use' });
    git(repo.main, ['worktree', 'unlock', tree]);
    const reader = spawn('sleep', ['30'], { cwd: tree });
    await once(reader, 'spawn');
    try {
      await expect(removeTaskWorktree(input)).resolves.toMatchObject({ reason: 'in_use' });
    } finally {
      const stopped = once(reader, 'exit');
      reader.kill();
      await stopped;
    }
    let checked = false;
    await expect(removeTaskWorktree({ ...input, eligibility: () => {
      if (checked) return null;
      checked = true;
      return { requirePullRequest: false };
    } })).resolves.toMatchObject({ reason: 'in_use' });
    expect(existsSync(tree)).toBe(true);
  });
  test('accepts a squash only with the exact merged PR head and a reachable merge commit', async () => {
    const repo = createRepository('squash');
    const tree = path.join(repo.root, 'tree');
    const worktree = await prepareTaskWorktree({ projectPath: repo.main, worktreePath: tree, taskId: 'squash', taskKey: 'TASK-3' });
    writeFileSync(path.join(tree, 'result'), 'finished');
    git(tree, ['add', 'result']);
    git(tree, ['commit', '-m', 'feature']);
    const head = git(tree, ['rev-parse', 'HEAD']);
    git(repo.main, ['merge', '--squash', worktree.branchName]);
    git(repo.main, ['commit', '-m', 'squashed PR']);
    git(repo.main, ['push', 'origin', 'master']);
    const merged = git(repo.main, ['rev-parse', 'HEAD']);
    const pr = { state: 'MERGED', headRefName: worktree.branchName, baseRefName: 'master', headRefOid: head, mergeCommit: { oid: merged } };
    const query = vi.spyOn(github, 'qualityJson');
    const input = { projectPath: repo.main, worktreePath: tree, eligibility: () => ({ requirePullRequest: true }) };
    try {
      query.mockResolvedValueOnce([{ ...pr, headRefOid: merged }]);
      await expect(removeTaskWorktree(input)).resolves.toMatchObject({ reason: 'unmerged' });
      query.mockResolvedValueOnce([{ ...pr, mergeCommit: { oid: head } }]);
      await expect(removeTaskWorktree(input)).resolves.toMatchObject({ reason: 'unmerged' });
      query.mockResolvedValueOnce([pr]);
      await expect(removeTaskWorktree(input)).resolves.toMatchObject({ removed: true });
      expect(git(repo.main, ['rev-parse', worktree.branchName])).toBe(head);
    } finally { query.mockRestore(); }
  });

});

function createRepository(name: string) {
  const root = path.join(testRoot, name);
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const main = path.join(root, 'main');
  git(testRoot, ['init', '--bare', '-b', 'master', remote]);
  git(testRoot, ['init', '-b', 'master', seed]);
  configureUser(seed);
  writeFileSync(path.join(seed, 'README.md'), '# Test repository\n');
  git(seed, ['add', 'README.md']);
  git(seed, ['commit', '-m', 'initial']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', '-u', 'origin', 'master']);
  git(root, ['clone', remote, main]);
  configureUser(main);
  return { root, remote, seed, main };
}

function commitAndPush(repository: string, fileName: string, content: string, message: string) {
  writeFileSync(path.join(repository, fileName), content);
  git(repository, ['add', fileName]);
  git(repository, ['commit', '-m', message]);
  git(repository, ['push', 'origin', 'master']);
}

function configureUser(repository: string) {
  git(repository, ['config', 'user.email', 'agent-kanban-tests@example.com']);
  git(repository, ['config', 'user.name', 'Agent Kanban Tests']);
}

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
