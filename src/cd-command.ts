import * as fs from 'fs';

interface CdClient {
  sendMessage: (chatId: string, text: string) => Promise<unknown>;
}

interface CdSession {
  alive?: boolean;
}

export interface CdCommandDeps {
  client: CdClient;
  sessions: Map<string, CdSession>;
  workDirs: Map<string, string>;
  getSession: (chatId: string) => Promise<unknown>;
  pauseSession: (chatId: string) => Promise<void>;
}

export async function handleCdCommand(arg: string | undefined, chatId: string, deps: CdCommandDeps): Promise<boolean> {
  if (!arg) {
    await deps.client.sendMessage(chatId, '📂 ' + (deps.workDirs.get(chatId) ?? process.cwd()));
    return true;
  }

  const newDir = arg.startsWith('~') ? arg.replace('~', process.env.HOME ?? '/') : arg;
  if (!fs.existsSync(newDir)) {
    await deps.client.sendMessage(chatId, '❌ Directory not found: `' + newDir + '`');
    return true;
  }

  const wasAlive = deps.sessions.get(chatId)?.alive;
  try {
    await deps.pauseSession(chatId);
    deps.workDirs.set(chatId, newDir);
    await deps.client.sendMessage(
      chatId,
      '📂 `' + newDir + '`\n' + (wasAlive ? 'Restarting' : 'Starting') + ' session...',
    );
    await deps.getSession(chatId);
    await deps.client.sendMessage(chatId, '✅ Ready in `' + newDir + '`');
  } catch (error) {
    await deps.client.sendMessage(chatId, '❌ Failed to start session in `' + newDir + '`\n' + String(error));
  }

  return true;
}
