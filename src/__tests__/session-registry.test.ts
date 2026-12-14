import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SessionHistoryError, SessionRegistry } from '../session-registry.js';
import { SessionStore } from '../store.js';
import type { Session } from '../session.js';
import type { RestartManager } from '../restart-manager.js';

/** Build a fake Session with a controllable `start()` deferred promise. */
function makeFakeSession(opts: { startDeferred: Promise<void>; sessionId?: string }) {
  const fake = {
    startCalls: 0,
    aliveFlag: false,
    get alive() {
      return this.aliveFlag;
    },
    sessionId: opts.sessionId,
    async start(o: { sessionId: string }) {
      this.startCalls += 1;
      await opts.startDeferred;
      this.sessionId = o.sessionId;
      this.aliveFlag = true;
    },
    async resume(_id: string, _o: unknown) {
      throw new Error('resume should not be called in this test');
    },
    kill() {
      this.aliveFlag = false;
    },
  };
  return fake as unknown as Session & { startCalls: number; aliveFlag: boolean };
}

function makeRegistry(overrides: { sessionFactory: () => Session; workDir?: string }) {
  const sessions = new Map<string, Session>();
  const workDirs = new Map<string, string>();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-reg-test-'));
  const cfgDir = path.join(tmpHome, '.copilot');
  fs.mkdirSync(cfgDir, { recursive: true });
  process.env.HOME = tmpHome;
  const sessionStore = new SessionStore(tmpHome, cfgDir);
  const restartManager = { addWorkDir: () => {} } as unknown as RestartManager;
  const config = { workDir: overrides.workDir ?? '/tmp/work' };
  const reg = new SessionRegistry({
    sessions,
    workDirs,
    sessionStore,
    restartManager,
    config,
    buildSessionOptions: (_chatId, cwdOverride) => ({ cwd: cwdOverride ?? config.workDir }),
    registerSessionListeners: () => {},
    sessionFactory: overrides.sessionFactory,
  });
  return { reg, sessions, workDirs, sessionStore, tmpHome };
}

describe('SessionRegistry race lock', () => {
  let prevHome: string | undefined;
  let tmpToCleanup: string | null = null;

  beforeEach(() => {
    prevHome = process.env.HOME;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (tmpToCleanup) {
      fs.rmSync(tmpToCleanup, { recursive: true, force: true });
      tmpToCleanup = null;
    }
  });

  it('concurrent getSession() calls for same chat share one Session', async () => {
    let resolveStart!: () => void;
    const startDeferred = new Promise<void>((r) => {
      resolveStart = r;
    });

    let factoryCalls = 0;
    let createdFake: ReturnType<typeof makeFakeSession> | null = null;
    const { reg, sessions, tmpHome } = makeRegistry({
      sessionFactory: () => {
        factoryCalls += 1;
        createdFake = makeFakeSession({ startDeferred });
        return createdFake;
      },
    });
    tmpToCleanup = tmpHome;

    const a = reg.getSession('chat-1');
    const b = reg.getSession('chat-1');
    const c = reg.getSession('chat-1');

    resolveStart();
    const [sa, sb, sc] = await Promise.all([a, b, c]);

    assert.equal(factoryCalls, 1, 'Session factory should be called exactly once');
    assert.strictEqual(sa, sb);
    assert.strictEqual(sb, sc);
    assert.strictEqual(sa, createdFake);
    assert.strictEqual(sessions.get('chat-1'), sa);
  });

  it('after in-flight start completes, sessionStarts entry is cleared', async () => {
    let resolveStart!: () => void;
    const startDeferred = new Promise<void>((r) => {
      resolveStart = r;
    });

    const { reg, tmpHome } = makeRegistry({
      sessionFactory: () => makeFakeSession({ startDeferred }),
    });
    tmpToCleanup = tmpHome;

    const p = reg.getSession('chat-1');
    resolveStart();
    await p;

    const internal = reg as unknown as { sessionStarts: Map<string, unknown> };
    assert.equal(internal.sessionStarts.size, 0);
  });

  it('if start() rejects, sessionStarts is cleared and next call retries', async () => {
    let attempts = 0;
    let resolveSecond!: () => void;
    const secondDeferred = new Promise<void>((r) => {
      resolveSecond = r;
    });

    const { reg, tmpHome } = makeRegistry({
      sessionFactory: () => {
        attempts += 1;
        if (attempts === 1) {
          return makeFakeSession({ startDeferred: Promise.reject(new Error('boom')) });
        }
        return makeFakeSession({ startDeferred: secondDeferred });
      },
    });
    tmpToCleanup = tmpHome;

    await assert.rejects(
      reg.getSession('chat-1'),
      (e) => e instanceof SessionHistoryError && String(e.cause).includes('boom'),
    );

    const internal = reg as unknown as { sessionStarts: Map<string, unknown> };
    assert.equal(internal.sessionStarts.size, 0, 'sessionStarts cleared after rejection');

    const p = reg.getSession('chat-1');
    resolveSecond();
    const s = await p;
    assert.equal(attempts, 2);
    assert.ok(s);
  });

  it('explicit /new waits for teardown before archiving and creating exactly one fresh session', async () => {
    const chatId = 'chat-archive-1';
    const sessionId = SessionStore.deterministicSessionId(chatId);

    const { reg, sessions, tmpHome } = makeRegistry({
      sessionFactory: () => makeFakeSession({ startDeferred: Promise.resolve() }),
    });
    tmpToCleanup = tmpHome;

    // On-disk session dir that archiveSession must move only AFTER kill() resolves.
    const stateDir = path.join(tmpHome, '.copilot', 'session-state');
    const sessionDir = path.join(stateDir, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), '{"type":"session.start"}\n');

    // Fake alive Session whose kill() only settles when we release the gate.
    let releaseKill!: () => void;
    const killGate = new Promise<void>((r) => {
      releaseKill = r;
    });
    let killCalled = false;
    let killResolved = false;
    const fake = {
      alive: true,
      sessionId,
      kill(): Promise<void> {
        killCalled = true;
        return killGate.then(() => {
          killResolved = true;
        });
      },
    } as unknown as Session;
    sessions.set(chatId, fake);

    // Begin archiving but do not await — kill() is gated.
    const archivePromise = reg.startFresh(chatId);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(killCalled, true, 'kill() should have been invoked');
    assert.equal(killResolved, false, 'kill() should still be pending');
    assert.ok(fs.existsSync(sessionDir), 'session dir must NOT be renamed while kill() is pending');

    // Release kill(); the rename may now proceed.
    releaseKill();
    await archivePromise;

    assert.equal(killResolved, true, 'kill() must resolve before archive completes');
    assert.ok(!fs.existsSync(sessionDir), 'session dir should be moved after kill() resolves');
    const archived = fs.readdirSync(path.join(stateDir, '.archive')).filter((n) => n.startsWith(sessionId + '-'));
    assert.equal(archived.length, 1, 'exactly one archived copy should exist');
    assert.equal(sessions.get(chatId)?.sessionId, sessionId);
  });

  it('gives an attached ID precedence over a valid default journal and never falls back or archives on failure', async () => {
    const calls: string[] = [];
    let fail = true;
    const { reg, sessionStore, tmpHome } = makeRegistry({
      sessionFactory: () =>
        ({
          sessionId: 'attached',
          alive: false,
          async kill() {},
          async resume(id: string) {
            calls.push(`resume:${id}`);
            if (fail) throw new Error('bad transcript');
          },
          async start() {
            calls.push('CREATE');
          },
        }) as unknown as Session,
    });
    tmpToCleanup = tmpHome;
    const entry = { sessionId: 'attached', model: 'm', cwd: '/tmp/work', lastUsed: 1, createdAt: 1 };
    sessionStore.set('7', entry);
    for (const id of ['telegram-7', 'attached']) writeJournal(sessionStore, id);
    const file = path.join(sessionStore.sessionDir('attached'), 'events.jsonl');
    const content = fs.readFileSync(file);
    const map = path.join(tmpHome, '.copilot-remote/chat-sessions.json');
    const original = fs.readFileSync(map);
    for (let i = 0; i < 4; i++) await assert.rejects(reg.getSession('7'), SessionHistoryError);
    assert.deepEqual(fs.readFileSync(file), content);
    assert.deepEqual(fs.readFileSync(map), original);
    assert.ok(!fs.existsSync(path.join(sessionStore.stateDir, '.archive')));
    fail = false;
    assert.equal((await reg.getSession('7')).sessionId, 'attached');
    assert.deepEqual(calls, Array(5).fill('resume:attached'));
  });

  it('finds an unindexed journal and refuses corrupt, missing-known and ambiguous workspaces', async () => {
    const seen: string[] = [];
    const { reg, sessionStore, tmpHome } = makeRegistry({
      sessionFactory: () => {
        let actual = '';
        return {
          get sessionId() {
            return actual;
          },
          alive: false,
          async resume(id: string) {
            seen.push(id);
            actual = id;
          },
          async start() {
            seen.push('CREATE');
          },
        } as unknown as Session;
      },
    });
    tmpToCleanup = tmpHome;
    writeJournal(sessionStore, 'telegram-8');
    assert.equal((await reg.getSession('8')).sessionId, 'telegram-8');
    sessionStore.set('9', { sessionId: 'missing', model: '', cwd: '', createdAt: 0, lastUsed: 0 });
    await assert.rejects(reg.getSession('9'), SessionHistoryError);
    for (const [chat, header] of [
      ['10', '{}'],
      ['11', ''],
      ['12', '{"type":"session.start","data":{"sessionId":"another"}}'],
    ]) {
      writeJournal(sessionStore, `telegram-${chat}`, header);
      await assert.rejects(reg.getSession(chat), SessionHistoryError);
    }
    assert.deepEqual(seen, ['telegram-8']);
  });

  it('waits for a stale handle to detach and never lets a late stale failure close its replacement', async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let resumes = 0,
      kills = 0;
    const { reg, sessions, sessionStore, tmpHome } = makeRegistry({
      sessionFactory: () =>
        ({
          alive: true,
          sessionId: 'telegram-7',
          async resume() {
            resumes++;
          },
          async kill() {
            kills++;
          },
        }) as unknown as Session,
    });
    tmpToCleanup = tmpHome;
    writeJournal(sessionStore, 'telegram-7');
    const stale = { alive: true, sessionId: 'telegram-7', kill: () => gate } as unknown as Session;
    sessions.set('7', stale);
    const a = reg.recoverEvicted('7', stale, 'telegram-7');
    const b = reg.getSession('7');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(resumes, 0);
    release();
    assert.equal(await a, await b);
    await assert.rejects(reg.recoverEvicted('7', stale, 'telegram-7'), SessionHistoryError);
    assert.equal(resumes, 1);
    assert.equal(kills, 0);
    assert.equal(sessions.get('7'), await a);
  });

  it('refuses creation on an index error and retries a late index instead of misclassifying the chat as new', async () => {
    const { reg, tmpHome } = makeRegistry({
      sessionFactory: () => makeFakeSession({ startDeferred: Promise.resolve() }),
    });
    tmpToCleanup = tmpHome;
    const db = new DatabaseSync(path.join(tmpHome, '.copilot/session-store.db'));
    try {
      await assert.rejects(
        reg.getSession('7'),
        (e) => e instanceof SessionHistoryError && String(e.cause).includes('no such table'),
      );
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT); INSERT INTO sessions VALUES ('telegram-7', '');");
      await assert.rejects(
        reg.getSession('7'),
        (e) => e instanceof SessionHistoryError && String(e.cause).includes('no readable journal'),
      );
      // Only explicit /new can bypass the stale index row.
      assert.equal((await reg.startFresh('7')).sessionId, 'telegram-7');
    } finally {
      db.close();
    }
  });

  it('does not create if explicit archival fails, and does not reset a workspace bound to another chat', async () => {
    const { reg, tmpHome, sessionStore } = makeRegistry({
      sessionFactory: () => {
        throw new Error('unexpected create');
      },
    });
    tmpToCleanup = tmpHome;
    const id = 'telegram-7';
    const file = writeJournal(sessionStore, id);
    const original = fs.readFileSync(file);
    fs.writeFileSync(path.join(sessionStore.stateDir, '.archive'), 'not a directory');
    await assert.rejects(reg.startFresh('7'), SessionHistoryError);
    sessionStore.set('8', { sessionId: id, model: '', cwd: '', createdAt: 0, lastUsed: 0 });
    await assert.rejects(
      reg.startFresh('7'),
      (e) => e instanceof SessionHistoryError && String(e.cause).includes('another chat'),
    );
    assert.deepEqual(fs.readFileSync(file), original);
  });

  it('serializes explicit attach with a preceding open and keeps that binding on the next cold get', async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const seen: string[] = [];
    const { reg, sessions, sessionStore, tmpHome } = makeRegistry({
      sessionFactory: () => {
        let actual = '';
        return {
          get sessionId() {
            return actual;
          },
          alive: true,
          async start(opts: { sessionId: string }) {
            actual = opts.sessionId;
            await gate;
            seen.push('start:' + actual);
          },
          async resume(id: string) {
            actual = id;
            seen.push('resume:' + id);
          },
          async kill() {
            seen.push('detach:' + actual);
          },
        } as unknown as Session;
      },
    });
    tmpToCleanup = tmpHome;
    writeJournal(sessionStore, 'chosen');
    const first = reg.getSession('7');
    const attach = reg.attach('7', 'chosen');
    const joined = reg.getSession('7');
    release();
    assert.equal((await first).sessionId, 'telegram-7');
    assert.equal(await attach, await joined);
    assert.deepEqual(seen, ['start:telegram-7', 'detach:telegram-7', 'resume:chosen']);
    reg.suspendSession('7');
    writeJournal(sessionStore, 'telegram-7');
    assert.equal((await reg.getSession('7')).sessionId, 'chosen');
    assert.equal(sessions.get('7')?.sessionId, 'chosen');
  });

  it('does not archive another chat’s in-flight attachment, or attach during its unconfirmed detach', async () => {
    let finish!: () => void, detached!: () => void, entered!: () => void;
    const resuming = new Promise<void>((done) => {
      entered = done;
    });
    const resume = new Promise<void>((done) => {
      finish = done;
    });
    const teardown = new Promise<void>((done) => {
      detached = done;
    });
    const id = 'telegram-7';
    const { reg, sessionStore, tmpHome } = makeRegistry({
      sessionFactory: () =>
        ({
          sessionId: id,
          alive: true,
          async resume() {
            entered();
            await resume;
          },
          async kill() {
            await teardown;
          },
        }) as unknown as Session,
    });
    tmpToCleanup = tmpHome;
    const file = writeJournal(sessionStore, id);
    const original = fs.readFileSync(file);
    const attach = reg.attach('8', id);
    await resuming;
    await assert.rejects(reg.startFresh('7'), SessionHistoryError);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.ok(!fs.existsSync(path.join(sessionStore.stateDir, '.archive')));
    finish();
    await attach;
    const pause = reg.pause('8');
    await new Promise<void>((done) => setImmediate(done));
    await assert.rejects(reg.getSession('7'), SessionHistoryError);
    detached();
    await pause;
    assert.equal((await reg.getSession('7')).sessionId, id);
  });

  it('never sends an older request into an explicit reset that reuses the same session ID', async () => {
    const { reg, tmpHome } = makeRegistry({
      sessionFactory: () => makeFakeSession({ startDeferred: Promise.resolve() }),
    });
    tmpToCleanup = tmpHome;
    const bindingVersion = reg.bindingVersion('7');
    const first = await reg.getSession('7');
    const reset = reg.startFresh('7');
    await assert.rejects(reg.getSession('7', { id: first.sessionId!, bindingVersion }), SessionHistoryError);
    assert.equal((await reset).sessionId, first.sessionId);
  });
});

function writeJournal(
  store: SessionStore,
  id: string,
  header = JSON.stringify({ type: 'session.start', data: { sessionId: id } }),
) {
  const dir = store.sessionDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, header ? `${header}\n` : '');
  return file;
}
