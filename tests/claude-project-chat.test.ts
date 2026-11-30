import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withClaudeLogin } from '../server/lib/claude';
import { runExternalAgentSession } from '../server/lib/external-agent';
import { buildSandboxRunner, runProjectChatHarnessTurn } from '../server/lib/project-chat-harness';

let root: string;
let store: string;
let executable: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kanban-claude-chat-'));
  store = path.join(root, 'login');
  executable = path.join(root, 'claude');
  await mkdir(store);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', store);
  vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', store);
  vi.stubEnv('KANBAN_CLAUDE_COMMAND', executable);
  vi.stubEnv('KANBAN_CHAT_DISABLE_SYSTEMD_SANDBOX', '1');
  await writeFile(path.join(store, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: 1 } }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function turn() {
  return runProjectChatHarnessTurn({
    threadId: 'chat', harness: 'claude', agentModel: 'claude-opus-5-5', reasoningEffort: 'high',
    workspacePath: root, sessionRoot: path.join(root, 'session'), credentialConfigPath: path.join(root, 'kanban.json'),
    nativeSessionId: null, prompt: 'test message', signal: new AbortController().signal,
    onText: () => {}, onActivity: () => {},
  });
}

test.each(['chat', 'task'])('refreshes the host login before starting a %s with session-local settings', async mode => {
  await writeFile(executable, `#!/bin/sh
set -eu
if [ "$1" = '--safe-mode' ]; then
  test "$PWD" = '/' && test "$#" = 9 && test "$8 $9" = '-p /usage' || exit 2
  test "$2" = '--tools' && test -z "$3" && test "$4" = '--strict-mcp-config' || exit 2
  test "$CLAUDE_CONFIG_DIR" = "$CLAUDE_SECURESTORAGE_CONFIG_DIR"
  echo '{"claudeAiOauth":{"expiresAt":4102444800000}}' > "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.tmp"
  mv "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.tmp" "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"
  exit 0
fi
test "$CLAUDE_CONFIG_DIR" = "$PWD/session/claude"
grep -q 4102444800000 "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"
grep -q 'test message'
echo '{"type":"result","subtype":"success","result":"ok","session_id":"first-session"}'
`, { mode: 0o700 });
  if (mode === 'task') {
    vi.stubEnv('KANBAN_TASK_DISABLE_SYSTEMD_SANDBOX', '1');
    await expect(runExternalAgentSession({
      harness: 'claude', reasoningEffort: 'high', workspacePath: root, promptTemplate: 'test message',
      issue: { id: 'task', identifier: 'T-1', title: 'Test', description: null, priority: null, state: 'in_progress',
        branch_name: null, url: null, labels: [], blocked_by: [], created_at: null, updated_at: null },
      attempt: 1, maxTurns: 1, turnTimeoutMs: 5_000, signal: new AbortController().signal,
      refreshIssue: async () => null, shouldContinue: () => false, onEvent: () => {},
      runtime: { sessionRoot: path.join(root, 'session'), unitNamePrefix: 'agent-kanban-task-test' },
    })).resolves.toEqual({ waitRequest: null, nativeSessionId: 'first-session' });
  } else {
    await expect(turn()).resolves.toEqual({ text: 'ok', nativeSessionId: 'first-session' });
  }

  vi.stubEnv('KANBAN_CHAT_DISABLE_SYSTEMD_SANDBOX', '0');
  const runner = buildSandboxRunner({
    executable, args: [], unitName: 'chat', workspacePath: root, sessionRoot: path.join(root, 'session'),
    harness: 'claude', mode: 'read_only', credentialConfigPath: '', skillDirectory: '', artifactDirectory: '',
  });
  expect(runner.args.filter(arg => arg.startsWith('--property=ReadWritePaths=')))
    .toEqual([`--property=ReadWritePaths=${path.join(root, 'session')}`]);
});

test.each([0, 1])('blocks an expired login even if the native command exits %s without renewing', async code => {
  await writeFile(executable, `#!/bin/sh
if [ "$1" = '--safe-mode' ]; then exit ${code}; fi
echo unexpected > "$CLAUDE_SECURESTORAGE_CONFIG_DIR/prompt-started"
`, { mode: 0o700 });
  await expect(turn()).rejects.toThrow('claude_auth_refresh_failed');
  await expect(readFile(path.join(store, 'prompt-started'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('classifies a provider authentication failure with a fresh local token', async () => {
  await writeFile(path.join(store, '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 3_600_000 } }));
  await writeFile(executable, `#!/bin/sh
if [ "$1" = '--safe-mode' ]; then exit 0; fi
echo '{"type":"assistant","error":"authentication_failed"}'
echo '{"type":"result","subtype":"success","is_error":true,"result":"OAuth access token has expired"}'
exit 1
`, { mode: 0o700 });
  await expect(turn()).rejects.toThrow('chat_claude_auth_failed');
});

test('renews a login that expires while a turn is running', async () => {
  const file = path.join(store, '.credentials.json');
  const fresh = JSON.stringify({ claudeAiOauth: { expiresAt: 4102444800000 } });
  await writeFile(file, fresh);
  await writeFile(executable, `#!/bin/sh
test "$1" = '--safe-mode' || exit 1
echo '${fresh}' > "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"
`, { mode: 0o700 });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await withClaudeLogin(executable, new AbortController().signal, async () => {
      await writeFile(file, JSON.stringify({ claudeAiOauth: { expiresAt: 1 } }));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => expect((await readFile(file, 'utf8')).trim()).toBe(fresh));
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
