import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'kanban-sweep-')));
process.env.KANBAN_DATA_DIR = path.join(root, 'data');
process.env.KANBAN_ADMIN_PASSWORD = 'disposable-test-password';
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('sweeps merged and orphaned worktrees while preserving live, linked and recently changed checkouts', async () => {
  const { db, schema, sqliteDatabase: sql, appDataDir } = await import('../server/lib/db');
  const kanban = await import('../server/lib/kanban');
  const { prepareTaskWorktree } = await import('../server/lib/git-workspaces');
  const { sweepWorktrees } = await import('../server/lib/worktree-cleanup');
  const old = new Date(Date.now() - 48 * 3_600_000);
  const admin = db.select().from(schema.users).get()!;
  const main = path.join(root, 'main');
  const remote = path.join(root, 'origin.git');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(root, 'init', '-b', 'master', main);
  git(root, 'init', '--bare', '-b', 'master', remote);
  git(main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base');
  git(main, 'remote', 'add', 'origin', remote);
  git(main, 'push', '-u', 'origin', 'master');
  const project = await kanban.createProject({ name: 'Sweep', key: 'SWEEP', folderPath: main }, admin);
  const done = kanban.getBoard(project.id, admin).columns.find(column => column.done)!;

  async function checkout(id: string, key: string, recentlyTouched = false) {
    const tree = appDataDir('worktrees', project.id, id, 'tree');
    await prepareTaskWorktree({ projectPath: main, worktreePath: tree, taskId: id, taskKey: key });
    if (!recentlyTouched) utimesSync(tree, old, old);
    return tree;
  }
  async function taskCheckout(completed: boolean) {
    const task = await kanban.createTask(project.id, { title: 'Example task' }, admin);
    if (completed) sql.prepare('UPDATE tasks SET column_id=?, updated_at=? WHERE id=?').run(done.id, old.toISOString(), task.id);
    else sql.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(old.toISOString(), task.id);
    return { task, tree: await checkout(task.id, task.key) };
  }
  const stale = await taskCheckout(true);
  const open = await taskCheckout(false);
  const running = await taskCheckout(true);
  db.insert(schema.taskAgentRuns).values({ id: randomUUID(), taskId: running.task.id, harness: 'codex', status: 'waiting_external', startedAt: old.toISOString(),
    createdAt: old.toISOString(), updatedAt: old.toISOString() }).run();
  const orphan = await checkout(randomUUID(), 'removed-task');
  const recent = await checkout(randomUUID(), 'new-task', true);
  const linked = await checkout(randomUUID(), 'artifact');
  const thread = randomUUID();
  db.insert(schema.projectChatThreads).values({ id: thread, projectId: project.id, userId: admin.id, isCurrent: true,
    createdAt: old.toISOString(), updatedAt: old.toISOString() }).run();
  const chat = await checkout(thread, 'chat');
  db.insert(schema.projectChatMessages).values({ id: randomUUID(), threadId: thread, role: 'assistant',
    content: '/artifacts/' + Buffer.from(linked + '/README.md').toString('base64url'),
    createdAt: old.toISOString(), updatedAt: old.toISOString() }).run();

  const sweep = () => sweepWorktrees(new AbortController().signal);
  await sweep();
  expect(existsSync(stale.tree)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
  for (const tree of [open.tree, running.tree, linked, recent, chat]) expect(existsSync(tree)).toBe(true);
  await sweep();
  expect(existsSync(linked)).toBe(true);
}, 30_000);
