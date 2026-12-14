import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Session, type SessionOptions } from './session.js';
import { SessionStore } from './store.js';
import { log } from './log.js';
import type { RestartManager } from './restart-manager.js';

export interface SessionRegistryDeps {
  sessions: Map<string, Session>;
  workDirs: Map<string, string>;
  sessionStore: SessionStore;
  restartManager: RestartManager;
  config: { workDir: string };
  buildSessionOptions: (chatId: string, cwdOverride?: string, sessionIdOverride?: string) => SessionOptions;
  registerSessionListeners: (session: Session, chatId: string) => void;
  sessionFactory?: () => Session;
}

export class SessionHistoryError extends Error {
  constructor(
    readonly sessionId: string,
    cause: unknown,
    readonly sdkOperation?: 'create' | 'resume',
  ) {
    super(`Could not safely open session ${sessionId}`, { cause });
    this.name = 'SessionHistoryError';
  }
}

/** Owns per-chat opens and the teardown barrier that must precede reuse of an SDK session ID. */
export class SessionRegistry {
  readonly sessions: Map<string, Session>;
  readonly workDirs: Map<string, string>;
  private readonly sessionStarts = new Map<string, Promise<Session | undefined>>();
  private readonly detaching = new Map<string, Promise<void>>();
  // Two chats can select the same ID. Hold it from before SDK open/archive through confirmed detach.
  private readonly owners = new Map<string, string>();
  private readonly bindingVersions = new Map<string, number>();

  constructor(private readonly deps: SessionRegistryDeps) {
    this.sessions = deps.sessions;
    this.workDirs = deps.workDirs;
  }

  workDir(chatId: string): string {
    return this.workDirs.get(chatId) ?? this.deps.config.workDir;
  }

  bindingVersion(chatId: string): number {
    return this.bindingVersions.get(chatId) ?? 0;
  }

  private opening<T extends Session | undefined>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const promise = Promise.resolve()
      .then(operation)
      .finally(() => {
        if (this.sessionStarts.get(chatId) === promise) this.sessionStarts.delete(chatId);
      });
    this.sessionStarts.set(chatId, promise);
    return promise;
  }

  /** Explicit rebind/reset follows any earlier open; subsequent messages join this transition. */
  private change<T extends Session | undefined>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.sessionStarts.get(chatId);
    return this.opening(chatId, async () => {
      if (prior) {
        try {
          await prior;
        } catch (cause) {
          log.warn('[session:change] prior open failed:', cause);
        }
      }
      return operation();
    });
  }

  async getSession(
    chatId: string,
    expected: { id?: string; mustResume?: boolean; bindingVersion?: number } = {},
  ): Promise<Session> {
    const { id: required, mustResume = true, bindingVersion } = expected;
    const checkBinding = () => {
      if (bindingVersion !== undefined && this.bindingVersion(chatId) !== bindingVersion) {
        throw new SessionHistoryError(required ?? chatId, new Error('Chat session changed before delivery'));
      }
    };
    checkBinding();
    const pending = this.sessionStarts.get(chatId);
    const existing = this.sessions.get(chatId);
    const session = await (pending ??
      (existing?.alive ? existing : this.opening(chatId, () => this.open(chatId, required, 'normal', mustResume))));
    checkBinding();
    if (!session) return this.getSession(chatId, expected);
    if (required && session.sessionId !== required)
      throw new SessionHistoryError(required, new Error('Chat session changed'));
    return session;
  }

  /** Never let a delayed failure detach a different request's replacement handle. */
  suspendSession(chatId: string, expected = this.sessions.get(chatId)): void {
    if (!expected || this.sessions.get(chatId) !== expected) return;
    this.sessions.delete(chatId);
    log.info('[session:suspend]', chatId);
    this.detach(chatId, expected, expected.sessionId);
  }

  private detach(chatId: string, expected: Session, id: string | null): void {
    const teardown = Promise.resolve(expected.kill(true));
    this.detaching.set(chatId, teardown);
    void teardown.then(
      () => {
        if (this.detaching.get(chatId) === teardown) this.detaching.delete(chatId);
        if (id && this.owners.get(id) === chatId) this.owners.delete(id);
      },
      (cause) => log.error('[session:detach-failed]', chatId, cause),
    );
    // On failure retain the barrier: another handle must not race an unconfirmed detach.
  }

  pause(chatId: string): Promise<void> {
    return this.change(chatId, async () => {
      const current = this.sessions.get(chatId);
      const id = current?.sessionId ?? SessionStore.deterministicSessionId(chatId);
      this.suspendSession(chatId, current);
      try {
        await this.waitForDetach(chatId);
      } catch (cause) {
        throw new SessionHistoryError(id, cause);
      }
      return undefined;
    });
  }

  private async waitForDetach(chatId: string): Promise<void> {
    const teardown = this.detaching.get(chatId);
    if (!teardown) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        teardown,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for the old session to detach')), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async recoverEvicted(chatId: string, stale: Session, id: string): Promise<Session> {
    if (this.sessions.get(chatId) !== stale || this.sessionStarts.has(chatId)) {
      throw new SessionHistoryError(id, new Error('Chat session changed before recovery'));
    }
    this.suspendSession(chatId, stale);
    return this.opening(chatId, () => this.open(chatId, id));
  }

  private async open(
    chatId: string,
    required?: string,
    intent: 'normal' | 'new' | 'attach' = 'normal',
    mustResume = true,
  ): Promise<Session> {
    const store = this.deps.sessionStore;
    let id = required ?? SessionStore.deterministicSessionId(chatId);
    const s = this.deps.sessionFactory?.() ?? new Session();
    let claimed = false,
      attempted = false;
    let sdkOperation: 'create' | 'resume' | undefined;
    try {
      await this.waitForDetach(chatId);
      const target =
        intent === 'normal'
          ? store.historyTarget(chatId, required, mustResume)
          : {
              id,
              cwd: intent === 'attach' ? store.getBySessionId(id)?.cwd : this.workDirs.get(chatId),
              known: intent === 'attach',
            };
      id = target.id;
      const cwd = (intent === 'attach' ? target.cwd : this.workDirs.get(chatId)) || target.cwd || this.workDir(chatId);
      const opts = this.deps.buildSessionOptions(chatId, cwd, id);
      if (
        this.owners.has(id) ||
        [...this.sessions].some(([other, active]) => other !== chatId && active.alive && active.sessionId === id)
      ) {
        throw new Error('Session is already open or detaching; cannot safely reuse it');
      }
      this.owners.set(id, chatId);
      claimed = true;
      if (intent === 'new') {
        if (opts.cliUrl) throw new Error('Cannot safely archive on an attached runtime');
        if (store.isBoundElsewhere(chatId, id)) throw new Error('The previous workspace is bound to another chat');
        this.archive(id);
      }
      const exists = opts.cliUrl ? await Session.remoteHistoryExists(id, opts) : store.hasJournal(id);
      if (intent === 'new' && exists) throw new Error('The previous workspace still exists after explicit reset');
      if (target.known && !exists) throw new Error('Known conversation has no readable journal');
      attempted = true;
      sdkOperation = exists ? 'resume' : 'create';
      if (exists) {
        await s.resume(id, opts);
        log.info('Resumed session', id, 'for', chatId);
      } else {
        await s.start({ ...opts, sessionId: id });
      }
      sdkOperation = undefined;
      if (s.sessionId !== id) throw new Error('SDK returned a different session ID');
      store.set(chatId, {
        sessionId: id,
        cwd,
        model: opts.model ?? '',
        createdAt: Date.now(),
        lastUsed: Date.now(),
      });
      if (intent === 'attach' || cwd !== this.deps.config.workDir) this.workDirs.set(chatId, cwd);
      if (intent === 'attach') store.setWorkDir(chatId, cwd);
      this.deps.restartManager.addWorkDir(cwd);
      this.deps.registerSessionListeners(s, chatId);
      this.sessions.set(chatId, s);
      if (intent === 'new') this.pruneArchives(id);
      return s;
    } catch (cause) {
      if (attempted) {
        this.detach(chatId, s, id);
        try {
          await this.waitForDetach(chatId);
        } catch (error) {
          throw new SessionHistoryError(id, new AggregateError([cause, error], 'Open and detach both failed'));
        }
      } else if (claimed) {
        this.owners.delete(id);
      }
      throw new SessionHistoryError(id, cause, sdkOperation);
    }
  }

  attach(chatId: string, id: string): Promise<Session> {
    this.bindingVersions.set(chatId, this.bindingVersion(chatId) + 1);
    return this.change(chatId, async () => {
      this.deps.sessionStore.getSessionIds(chatId); // Check mapping trust before disconnecting anything.
      this.deps.sessionStore.sessionDir(id); // Validate the ID also when the runtime is remote.
      const current = this.sessions.get(chatId);
      if (current?.alive && current.sessionId === id) return current;
      if ([...this.sessions].some(([other, s]) => other !== chatId && s.alive && s.sessionId === id)) {
        throw new SessionHistoryError(id, new Error('Session is already active in another chat'));
      }
      this.suspendSession(chatId, current);
      return this.open(chatId, id, 'attach');
    });
  }

  /** Only the explicit /new command may move history or bypass a stale index row. */
  startFresh(chatId: string): Promise<Session> {
    this.bindingVersions.set(chatId, this.bindingVersion(chatId) + 1);
    return this.change(chatId, async () => {
      const store = this.deps.sessionStore;
      const id = SessionStore.deterministicSessionId(chatId);
      try {
        store.getSessionIds(chatId); // Refuse to clear an unreadable attachment map.
        if (store.isBoundElsewhere(chatId, id)) {
          throw new Error('The previous workspace is bound to another chat');
        }
        if (this.deps.buildSessionOptions(chatId).cliUrl)
          throw new Error('Cannot safely archive on an attached runtime');
        this.suspendSession(chatId);
        // Replace an explicit binding only once the new handle is actually open.
        return await this.open(chatId, undefined, 'new');
      } catch (cause) {
        if (cause instanceof SessionHistoryError) throw cause;
        throw new SessionHistoryError(id, cause);
      }
    });
  }

  private archive(id: string): void {
    const store = this.deps.sessionStore;
    const dir = join(store.stateDir, '.archive');
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, `${id}-${Date.now()}-${randomUUID()}`);
    try {
      renameSync(store.sessionDir(id), dest);
      log.info('[session:archive]', id, '→', dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private pruneArchives(id: string): void {
    const dir = join(this.deps.sessionStore.stateDir, '.archive');
    const prefix = id + '-';
    try {
      const entries = readdirSync(dir).filter(
        (name) => name.startsWith(prefix) && /^\d{13}(?:-[a-f\d-]{36})?$/.test(name.slice(prefix.length)),
      );
      for (const old of entries.sort().reverse().slice(5)) rmSync(join(dir, old), { recursive: true });
    } catch (cause) {
      log.warn('[session:prune]', id, cause);
    }
  }
}
