// Copilot Remote — Session store backed by shared Copilot CLI SQLite database
// Uses ~/.copilot/session-store.db for session metadata (shared with CLI)
// Uses deterministic Telegram-derived session IDs by default.
// Explicit bindings in ~/.copilot-remote/chat-sessions.json take precedence over derived IDs.
import { readFileSync, mkdirSync, lstatSync, openSync, readSync, closeSync } from 'fs';
import { join, dirname, basename } from 'path';
import { log } from './log.js';
import { atomicWriteSync } from './util/atomic-write.js';

// node:sqlite is experimental (Node 22 needs --experimental-sqlite, Node 23+ has it auto).
// Metadata displays are best-effort; history selection must not guess when an existing index is unreadable.
let DatabaseSyncClass: (new (path: string, opts?: { open?: boolean; readOnly?: boolean }) => DatabaseSyncLike) | null =
  null;

interface DatabaseSyncLike {
  prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown };
}

try {
  const mod = await import('node:sqlite');
  DatabaseSyncClass = mod.DatabaseSync;
} catch {
  log.info('[store] node:sqlite not available — session DB features disabled');
}

function statIfPresent(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function checkSessionId(id: string): void {
  if (!id || id === '.' || id === '..' || basename(id) !== id || /[\\\0]/.test(id)) {
    throw new Error('Invalid stored session ID');
  }
}

export interface SessionEntry {
  sessionId: string;
  cwd: string;
  model: string;
  createdAt: number;
  lastUsed: number;
}

interface DbSession {
  id: string;
  cwd: string;
  repository: string | null;
  branch: string | null;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

export class SessionStore {
  private chatMap: Record<string, { sessionId: string; model: string }> = {};
  private workDirMap: Record<string, string> = {};
  private db: DatabaseSyncLike | null = null;
  private mappingError?: Error;
  readonly stateDir: string;
  private readonly dbPath: string;
  private readonly chatMapPath: string;
  private readonly workDirPath: string;

  static deterministicSessionId(chatId: string): string {
    const [chatPart, threadPart] = chatId.split(':');
    return threadPart ? `telegram-${chatPart}-thread-${threadPart}` : `telegram-${chatPart}`;
  }

  static sessionKeyFromSessionId(sessionId: string): string | null {
    if (!sessionId.startsWith('telegram-')) return null;
    const encoded = sessionId.slice('telegram-'.length);
    const threadMarker = '-thread-';
    const threadIdx = encoded.lastIndexOf(threadMarker);
    if (threadIdx === -1) return encoded;
    return `${encoded.slice(0, threadIdx)}:${encoded.slice(threadIdx + threadMarker.length)}`;
  }

  constructor(home = process.env.HOME ?? '/tmp', runtimeHome = process.env.COPILOT_HOME || join(home, '.copilot')) {
    this.stateDir = join(runtimeHome, 'session-state');
    this.dbPath = join(runtimeHome, 'session-store.db');
    this.chatMapPath = join(home, '.copilot-remote', 'chat-sessions.json');
    this.workDirPath = join(home, '.copilot-remote', 'work-dirs.json');
    this.loadChatMap();
    this.loadWorkDirMap();
  }

  private openDb(): void {
    if (this.db || !statIfPresent(this.dbPath)) return;
    if (!DatabaseSyncClass) throw new Error('Cannot read the existing session index: node:sqlite unavailable');
    this.db = new DatabaseSyncClass(this.dbPath, { open: true, readOnly: true });
    log.info('[store] Opened shared session DB:', this.dbPath);
  }

  /** Get the session entry for a chat */
  get(chatId: string): SessionEntry | undefined {
    const id = this.getSessionIds(chatId)[0];
    return this.getExistingEntry(id, this.getMappedModel(id));
  }

  /** Get a session entry by Copilot session ID, including arbitrary CLI-created sessions. */
  getBySessionId(sessionId: string): SessionEntry | undefined {
    const model = this.getMappedModel(sessionId);
    const entry = this.getExistingEntry(sessionId, model);
    if (entry) return entry;

    const mappedChatId = this.findMappedChatId(sessionId) ?? SessionStore.sessionKeyFromSessionId(sessionId);
    if (!mappedChatId) return undefined;

    const cwd = this.workDirMap[mappedChatId] ?? '';
    if (!cwd && !model) return undefined;

    return {
      sessionId,
      cwd,
      model,
      createdAt: 0,
      lastUsed: 0,
    };
  }

  sessionDir(id: string): string {
    checkSessionId(id);
    return join(this.stateDir, id);
  }

  historyTarget(chatId: string, required?: string, mustResume = true) {
    const [bound] = this.getSessionIds(chatId);
    const mapped = this.chatMap[chatId]?.sessionId;
    if (required && bound !== required) throw new Error('Chat attachment changed during recovery');
    const id = required ?? bound;
    const row = this.getDbSession(id, true);
    return { id, cwd: row?.cwd || this.getWorkDir(chatId), known: !!((required && mustResume) || mapped || row) };
  }

  /** A missing index row never makes an existing workspace a new chat. */
  hasJournal(id: string): boolean {
    const directory = this.sessionDir(id);
    const existing = statIfPresent(directory);
    if (!existing) return false;
    if (!existing.isDirectory()) throw new Error(`Not a session directory: ${id}`);
    const file = join(directory, 'events.jsonl');
    const journal = statIfPresent(file);
    if (!journal?.isFile() || !journal.size) throw new Error(`Missing or empty session journal: ${id}`);
    // Validate identity without reading a potentially gigabyte-sized transcript.
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(journal.size, 64 * 1024));
      const head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
      const end = head.indexOf(10);
      if (end < 0) throw new Error(`Unverifiable session header: ${id}`);
      let first;
      try {
        first = JSON.parse(head.toString('utf8', 0, end));
      } catch {
        throw new Error(`Invalid session header: ${id}`);
      }
      if (first?.type !== 'session.start' || first.data?.sessionId !== id) {
        throw new Error(`Session journal identity mismatch: ${id}`);
      }
    } finally {
      closeSync(fd);
    }
    return true;
  }

  isBoundElsewhere(chatId: string, id: string): boolean {
    if (this.mappingError) throw this.mappingError;
    return Object.entries(this.chatMap).some(([chat, entry]) => chat !== chatId && entry.sessionId === id);
  }

  /** The explicit attachment is authoritative. Other IDs are only for explicit /new archival. */
  getSessionIds(chatId: string): string[] {
    if (this.mappingError) throw this.mappingError;
    const deterministicId = SessionStore.deterministicSessionId(chatId);
    checkSessionId(deterministicId);
    const legacyId = this.chatMap[chatId]?.sessionId;
    return [...new Set([...(legacyId ? [legacyId] : []), deterministicId])];
  }

  /** Map a chat to a session */
  set(chatId: string, entry: SessionEntry): void {
    if (this.mappingError) throw this.mappingError;
    checkSessionId(entry.sessionId);
    const old = this.chatMap[chatId];
    if (old?.sessionId === entry.sessionId && old.model === entry.model) return;
    this.saveChatMap({ ...this.chatMap, [chatId]: { sessionId: entry.sessionId, model: entry.model } });
  }

  /** Touch = no-op (DB updated_at is managed by SDK) */
  touch(_chatId: string): void {}

  /** Remove chat→session mapping */
  delete(chatId: string): void {
    if (this.mappingError) throw this.mappingError;
    if (!this.chatMap[chatId]) return;
    const next = { ...this.chatMap };
    delete next[chatId];
    this.saveChatMap(next);
  }

  /** Get persisted working directory for a chat */
  getWorkDir(chatId: string): string | undefined {
    return this.workDirMap[chatId];
  }

  /** Persist working directory for a chat */
  setWorkDir(chatId: string, cwd: string): void {
    this.workDirMap[chatId] = cwd;
    this.saveWorkDirMap();
  }

  /** Remove persisted working directory for a chat */
  deleteWorkDir(chatId: string): void {
    delete this.workDirMap[chatId];
    this.saveWorkDirMap();
  }

  /** Get all persisted working directories */
  getAllWorkDirs(): Map<string, string> {
    return new Map(Object.entries(this.workDirMap));
  }

  /** List all sessions from SQLite DB, sorted by most recent */
  list(): [string, SessionEntry][] {
    try {
      this.openDb();
      if (!this.db) return this.legacyList();
      const rows = this.db
        .prepare('SELECT id, cwd, summary, created_at, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 20')
        .all() as unknown as DbSession[];
      // Build reverse map: sessionId → chatId
      const reverseMap: Record<string, string> = {};
      for (const [chatId, m] of Object.entries(this.chatMap)) {
        reverseMap[m.sessionId] = chatId;
      }
      return rows.map((row) => {
        const chatId = reverseMap[row.id] ?? SessionStore.sessionKeyFromSessionId(row.id) ?? row.id;
        return [
          chatId,
          {
            sessionId: row.id,
            cwd: row.cwd ?? '',
            model: this.chatMap[chatId]?.model ?? '',
            createdAt: new Date(row.created_at).getTime(),
            lastUsed: new Date(row.updated_at).getTime(),
          },
        ] as [string, SessionEntry];
      });
    } catch (e) {
      log.error('[store] Failed to list sessions:', e);
      return [];
    }
  }

  /** Get session summary from DB */
  getSummary(sessionId: string): string | null {
    const row = this.getDbSession(sessionId);
    return row?.summary ?? null;
  }

  /** Search sessions using FTS5 index */
  search(query: string, limit = 5): { sessionId: string; snippet: string; summary: string | null }[] {
    try {
      this.openDb();
      if (!this.db) return [];
      const rows = this.db
        .prepare(
          `SELECT DISTINCT s.id, s.summary, snippet(search_index, 0, '<b>', '</b>', '...', 32) as snip
         FROM search_index si
         JOIN sessions s ON s.id = si.session_id
         WHERE search_index MATCH ?
         LIMIT ?`,
        )
        .all(query, limit) as unknown as Array<{ id: string; summary: string | null; snip: string }>;
      return rows.map((r) => ({ sessionId: r.id, snippet: r.snip, summary: r.summary }));
    } catch (e) {
      log.debug('[store] Search failed:', e);
      return [];
    }
  }

  /** Get turn count for a session */
  getTurnCount(sessionId: string): number {
    try {
      this.openDb();
      if (!this.db) return 0;
      const row = this.db
        .prepare('SELECT COUNT(*) as cnt FROM turns WHERE session_id = ?')
        .get(sessionId) as unknown as { cnt: number };
      return row?.cnt ?? 0;
    } catch {
      return 0;
    }
  }

  private getDbSession(sessionId: string, strict = false): DbSession | undefined {
    try {
      this.openDb();
      if (!this.db) return undefined;
      return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as unknown as DbSession | undefined;
    } catch (error) {
      if (strict) throw error;
      log.warn('[store] Session metadata unavailable:', error);
      return undefined;
    }
  }

  private findMappedChatId(sessionId: string): string | undefined {
    return Object.entries(this.chatMap).find(([, entry]) => entry.sessionId === sessionId)?.[0];
  }

  private getMappedModel(sessionId: string): string {
    const mappedChatId = this.findMappedChatId(sessionId) ?? SessionStore.sessionKeyFromSessionId(sessionId);
    return mappedChatId ? (this.chatMap[mappedChatId]?.model ?? '') : '';
  }

  private getExistingEntry(sessionId: string, model = ''): SessionEntry | undefined {
    const row = this.getDbSession(sessionId);
    if (!row) return undefined;
    return {
      sessionId,
      cwd: row.cwd ?? '',
      model,
      createdAt: new Date(row.created_at).getTime(),
      lastUsed: new Date(row.updated_at).getTime(),
    };
  }

  private legacyList(): [string, SessionEntry][] {
    return Object.entries(this.chatMap)
      .map(
        ([chatId, m]) =>
          [chatId, { sessionId: m.sessionId, cwd: '', model: m.model, createdAt: 0, lastUsed: 0 }] as [
            string,
            SessionEntry,
          ],
      )
      .sort((a, b) => b[1].lastUsed - a[1].lastUsed);
  }

  private loadChatMap(): void {
    try {
      const current = statIfPresent(this.chatMapPath);
      const file = current ? this.chatMapPath : join(dirname(this.chatMapPath), 'sessions.json');
      if (!current && !statIfPresent(file)) return;
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid chat mapping file');
      for (const [chatId, entry] of Object.entries(data)) {
        if (!entry || typeof entry !== 'object' || !('sessionId' in entry) || typeof entry.sessionId !== 'string') {
          throw new Error('Invalid chat mapping');
        }
        checkSessionId(entry.sessionId);
        this.chatMap[chatId] = {
          sessionId: entry.sessionId,
          model: 'model' in entry && typeof entry.model === 'string' ? entry.model : '',
        };
      }
      if (!current) this.saveChatMap();
    } catch (cause) {
      this.mappingError = new Error('Cannot verify saved chat mappings', { cause });
      log.error('[store]', this.mappingError);
    }
  }

  private saveChatMap(next = this.chatMap): void {
    mkdirSync(dirname(this.chatMapPath), { recursive: true });
    atomicWriteSync(this.chatMapPath, JSON.stringify(next, null, 2), { mode: 0o600 });
    this.chatMap = next;
  }

  private loadWorkDirMap(): void {
    try {
      this.workDirMap = JSON.parse(readFileSync(this.workDirPath, 'utf-8'));
    } catch {
      this.workDirMap = {};
    }
  }

  private saveWorkDirMap(): void {
    try {
      mkdirSync(dirname(this.workDirPath), { recursive: true });
      atomicWriteSync(this.workDirPath, JSON.stringify(this.workDirMap, null, 2));
    } catch {
      /* ignore */
    }
  }
}
