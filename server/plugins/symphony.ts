import { startWorktreeCleanup } from '../lib/worktree-cleanup';
import { ensureDatabase } from '../lib/db';
import { startLocalTaskDispatcher } from '../lib/local-dispatcher';
import { startRefinementWorker } from '../lib/refinement-worker';
import { startProjectChatRuntime } from '../lib/project-chat-runtime';
import { installServerStreamShutdown } from '../lib/server-streams';
import { startE2eRunDispatcher } from '../lib/e2e-dispatcher';
import { startBackupScheduler } from '../lib/backup/scheduler';
import { stopWikiCollaboration } from '../lib/wiki-collaboration';

export default defineNitroPlugin((nitroApp) => {
  ensureDatabase();
  installServerStreamShutdown();
  const taskDispatcher = startLocalTaskDispatcher();
  const refinementWorker = startRefinementWorker();
  const projectChat = startProjectChatRuntime();
  const e2eDispatcher = startE2eRunDispatcher();
  const backupScheduler = startBackupScheduler();
  const worktreeCleanup = startWorktreeCleanup();
  nitroApp.hooks.hook('close', async () => {
    stopWikiCollaboration();
    await Promise.all([
      taskDispatcher.stop(),
      refinementWorker.stop(),
      projectChat.stop(),
      e2eDispatcher.stop(),
      backupScheduler.stop(),
      worktreeCleanup.stop(),
    ]);
  });
});
