import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { appDataRoot, sqliteDatabase as sql } from './db';
import { fetchCleanupTarget, removeTaskWorktree, type CleanupEligibility } from './git-workspaces';
import { runtimeLogger } from './logger';
import { isMaintenanceMode } from './maintenance';

const HOUR = 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
interface Project { id: string; folder_path: string }

function hasWorktreeReference(root: string) {
  // Artifact URLs encode the absolute path and filename together. Only complete
  // three-byte groups give a stable base64 prefix for every possible filename.
  const bytes = Buffer.from(root + '/');
  const encoded = bytes.subarray(0, bytes.length - bytes.length % 3).toString('base64url');
  return Boolean(sql.prepare(`SELECT 1 FROM project_chat_messages
    WHERE instr(content, @root) OR instr(content, @urlPath) OR instr(content, @encoded)
      OR instr(attachments_json, @root) OR instr(attachments_json, @encoded)
    UNION ALL SELECT 1 FROM comments WHERE instr(body, @root) OR instr(body, @encoded)
    UNION ALL SELECT 1 FROM wiki_pages WHERE instr(content, @root) OR instr(content, @encoded)
    UNION ALL SELECT 1 FROM tasks WHERE instr(description, @root) OR instr(description, @encoded)
      OR instr(refined_description, @root) OR instr(refined_description, @encoded)
    UNION ALL SELECT 1 FROM attachments WHERE instr(storage_path, @root)
    UNION ALL SELECT 1 FROM attachment_annotations WHERE instr(rendered_storage_path, @root)
    UNION ALL SELECT 1 FROM wiki_images WHERE instr(storage_path, @root) OR instr(rendered_storage_path, @root)
    UNION ALL SELECT 1 FROM task_refinement_artifacts WHERE instr(storage_path, @root)
    UNION ALL SELECT 1 FROM e2e_test_case_assets WHERE instr(storage_path, @root)
    UNION ALL SELECT 1 FROM e2e_test_run_artifacts WHERE instr(storage_path, @root)
    UNION ALL SELECT 1 FROM projects WHERE instr(folder_path, @root)
    LIMIT 1`).get({ root, urlPath: encodeURI(root), encoded }));
}

export function cleanupEligibility(projectId: string, id: string, tree: string, cutoff: string, immediate = false): CleanupEligibility | null {
  if (isMaintenanceMode()) return null;
  const task = sql.prepare(`SELECT t.project_id, c.done, c.key, t.agent_status, t.updated_at FROM tasks t
    JOIN columns c ON c.id=t.column_id WHERE t.id=?`).get(id) as
    { project_id: string; done: number; key: string; agent_status: string; updated_at: string } | undefined;
  const chat = sql.prepare('SELECT project_id, is_current, status, updated_at FROM project_chat_threads WHERE id=?').get(id) as
    { project_id: string; is_current: number; status: string; updated_at: string } | undefined;
  if (immediate && !task?.done) return null;
  if (task && (task.project_id !== projectId || (!immediate && task.updated_at > cutoff) ||
      !['idle', 'done', 'failed'].includes(task.agent_status) ||
      !(task.done || (task.key === 'in_review' && task.agent_status === 'done')))) return null;
  if (chat && (chat.project_id !== projectId || chat.is_current || chat.status !== 'ready' || chat.updated_at > cutoff)) return null;

  const busy = sql.prepare(`SELECT 1 FROM task_agent_runs WHERE task_id=@id AND status NOT IN ('completed','failed','cancelled')
    UNION ALL SELECT 1 FROM task_refinements WHERE task_id=@id AND status NOT IN ('completed','failed','cancelled')
    UNION ALL SELECT 1 FROM e2e_test_runs WHERE trigger_task_id=@id AND status NOT IN ('passed','warning','failed','cancelled')
    UNION ALL SELECT 1 FROM showroom_iterations WHERE task_id=@id
    UNION ALL SELECT 1 FROM project_chat_voice_commands WHERE (target_task_id=@id OR thread_id=@id)
      AND status NOT IN ('completed','cancelled','rejected','failed')
    UNION ALL SELECT 1 FROM project_chat_voice_jobs WHERE (task_id=@id OR thread_id=@id) AND status NOT IN ('done','failed','cancelled')
    LIMIT 1`).get({ id });
  if (busy || hasWorktreeReference(tree)) return null;
  return { requirePullRequest: Boolean(task && !task.done), orphan: !task && !chat };
}

export async function sweepWorktrees(signal: AbortSignal) {
  const projects = sql.prepare('SELECT id, folder_path FROM projects').all() as Project[];
  const cutoff = new Date(Date.now() - 24 * HOUR).toISOString();
  const counts: Record<string, number> = {};
  const targets = new Map<string, Promise<string>>();
  const target = (repo: string) => {
    let pending = targets.get(repo);
    if (!pending) { pending = fetchCleanupTarget(repo, signal); targets.set(repo, pending); }
    return pending;
  };

  for (const project of projects) {
    if (!uuid.test(project.id)) continue;
    const dir = path.join(appDataRoot(), 'worktrees', project.id);
    try {
      if (!(await lstat(dir)).isDirectory()) continue;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (signal.aborted || isMaintenanceMode()) return;
        if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
        const tree = path.join(dir, entry.name, 'tree');
        try {
          const info = await lstat(tree);
          if (!info.isDirectory() || info.mtime.toISOString() > cutoff) continue;
          const result = await removeTaskWorktree({
            projectPath: project.folder_path, worktreePath: tree, signal, target,
            eligibility: () => cleanupEligibility(project.id, entry.name, tree, cutoff),
          });
          counts[result.reason] = (counts[result.reason] ?? 0) + 1;
          if (result.removed) runtimeLogger.info('Removed merged worktree', { tree, branch: result.branchName });
        } catch (error) {
          if (signal.aborted) return;
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            counts.errors = (counts.errors ?? 0) + 1;
            runtimeLogger.warn('Worktree cleanup skipped a checkout', { tree, error: (error as Error).message });
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') runtimeLogger.warn('Cannot list project worktrees', { project: project.id });
    }
  }
  runtimeLogger.info('Worktree cleanup finished', counts);
}

export function startWorktreeCleanup() {
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running || controller.signal.aborted || isMaintenanceMode()) return;
    running = sweepWorktrees(controller.signal)
      .catch(() => runtimeLogger.warn('Worktree cleanup interrupted'))
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, 6 * HOUR);
  timer.unref();
  tick();
  return { async stop() {
    clearInterval(timer);
    controller.abort();
    await running;
  } };
}
