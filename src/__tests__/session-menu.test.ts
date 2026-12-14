import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  attachSessionById,
  formatSessionIdMessage,
  handleSessionCallback,
  normalizeSessionIdInput,
} from '../session-menu.js';

function createDeps() {
  const client = {
    editButtonsCalls: [] as Array<Record<string, unknown>>,
    answerCallbackCalls: [] as Array<Record<string, unknown>>,
    sendMessageCalls: [] as Array<Record<string, unknown>>,
    async sendMessage(chatId: string, text: string) {
      this.sendMessageCalls.push({ chatId, text });
      return 99;
    },
    async editButtons(chatId: string, msgId: number, text: string, buttons: unknown[][]) {
      this.editButtonsCalls.push({ chatId, msgId, text, buttons });
    },
    async answerCallback(callbackId: string, text?: string, showAlert?: boolean) {
      this.answerCallbackCalls.push({ callbackId, text, showAlert });
    },
  };

  const sessions = new Map<string, { alive: boolean; sessionId: string }>();
  const attachCalls: Array<[string, string]> = [];

  return {
    client,
    sessions,
    attachCalls,
    deps: {
      client,
      sessions,
      sessionStore: {
        getBySessionId(sessionId: string) {
          if (sessionId !== 'cli-session-1') return undefined;
          return {
            sessionId,
            cwd: '/tmp/cli-session',
            model: 'gpt-5.2',
            createdAt: 100,
            lastUsed: 200,
          };
        },
      },
      getWorkDir: () => '/tmp/fallback',
      async attach(chatId: string, id: string) {
        attachCalls.push([chatId, id]);
        return { alive: true, sessionId: id };
      },
    },
  };
}

describe('handleSessionCallback', () => {
  it('normalizes raw session ids and resume commands', () => {
    assert.equal(normalizeSessionIdInput('cli-session-1'), 'cli-session-1');
    assert.equal(normalizeSessionIdInput('`cli-session-1`'), 'cli-session-1');
    assert.equal(normalizeSessionIdInput('copilot --resume cli-session-1'), 'cli-session-1');
    assert.equal(normalizeSessionIdInput('--resume cli-session-1'), 'cli-session-1');
  });

  it('formats a copy-friendly session id message', () => {
    const message = formatSessionIdMessage('cli-session-1', '/tmp/worktree');

    assert.match(message, /cli-session-1/);
    assert.match(message, /copilot --resume cli-session-1/);
    assert.match(message, /\/attach cli-session-1/);
    assert.match(message, /\/tmp\/worktree/);
  });

  it('returns false for unrelated callbacks', async () => {
    const { deps } = createDeps();

    const handled = await handleSessionCallback('agent:notes', 'chat-1', 7, 'cb-1', deps);

    assert.equal(handled, false);
  });

  it('resumes a selected session and binds it to the current chat', async () => {
    const { client, attachCalls, deps } = createDeps();

    const handled = await handleSessionCallback('session:cli-session-1', 'chat-1', 7, 'cb-1', deps);

    assert.equal(handled, true);
    assert.deepEqual(attachCalls, [['chat-1', 'cli-session-1']]);
    assert.match(String(client.editButtonsCalls[0]?.text), /Resumed session/);
    assert.deepEqual(client.answerCallbackCalls[0], {
      callbackId: 'cb-1',
      text: 'Session resumed',
      showAlert: undefined,
    });
  });

  it('blocks attaching a session that is already active in another chat', async () => {
    const { client, sessions, deps } = createDeps();
    sessions.set('chat-2', {
      alive: true,
      sessionId: 'cli-session-1',
    });

    const handled = await handleSessionCallback('session:cli-session-1', 'chat-1', 7, 'cb-2', deps);

    assert.equal(handled, true);
    assert.match(String(client.editButtonsCalls[0]?.text), /already active in another chat/i);
    assert.deepEqual(client.answerCallbackCalls[0], {
      callbackId: 'cb-2',
      text: 'Session already active elsewhere',
      showAlert: true,
    });
  });

  it('falls back to direct manual attach when the store has no metadata for the session', async () => {
    const { client, deps } = createDeps();

    const handled = await handleSessionCallback('session:missing-session', 'chat-1', 7, 'cb-3', deps);

    assert.equal(handled, true);
    assert.match(String(client.editButtonsCalls[0]?.text), /Resumed session/i);
    assert.match(String(client.editButtonsCalls[0]?.text), /missing-session/);
    assert.deepEqual(client.answerCallbackCalls[0], {
      callbackId: 'cb-3',
      text: 'Session resumed',
      showAlert: undefined,
    });
  });

  it('can manually attach a known session id even without store metadata', async () => {
    const { attachCalls, deps } = createDeps();
    deps.sessionStore.getBySessionId = () => undefined;

    const result = await attachSessionById('copilot --resume cli-session-manual', 'chat-1', deps);

    assert.equal(result.ok, true);
    assert.deepEqual(attachCalls, [['chat-1', 'cli-session-manual']]);
  });

  it('sends a copy-friendly message for sessionid callbacks', async () => {
    const { client, deps } = createDeps();

    const handled = await handleSessionCallback('sessionid:cli-session-1', 'chat-1', 7, 'cb-4', deps);

    assert.equal(handled, true);
    assert.equal(client.sendMessageCalls.length, 1);
    assert.match(String(client.sendMessageCalls[0]?.text), /copilot --resume cli-session-1/);
    assert.deepEqual(client.answerCallbackCalls[0], {
      callbackId: 'cb-4',
      text: 'Sent session ID',
      showAlert: undefined,
    });
  });
});
