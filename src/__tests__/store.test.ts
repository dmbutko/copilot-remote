import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../store.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

describe('SessionStore deterministic IDs', () => {
  it('builds a deterministic session ID for DMs', () => {
    assert.equal(SessionStore.deterministicSessionId('123456789'), 'telegram-123456789');
  });

  it('builds a deterministic session ID for topic chats', () => {
    assert.equal(SessionStore.deterministicSessionId('-1001234567890:42'), 'telegram--1001234567890-thread-42');
  });

  it('can recover the Telegram session key from a deterministic session ID', () => {
    assert.equal(SessionStore.sessionKeyFromSessionId('telegram--1001234567890-thread-42'), '-1001234567890:42');
    assert.equal(SessionStore.sessionKeyFromSessionId('telegram-123456789'), '123456789');
  });

  it('ignores non-deterministic legacy session IDs', () => {
    assert.equal(SessionStore.sessionKeyFromSessionId('session-abc-123'), null);
  });
});

describe('SessionStore workDir persistence', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-store-test-'));
  const open = () => new SessionStore(home, path.join(home, '.copilot'));
  const prefix = `test-${Date.now()}-`;

  after(() => fs.rmSync(home, { recursive: true, force: true }));

  it('persists and restores workDirs across instances', () => {
    const k1 = `${prefix}chat-1`;
    const k2 = `${prefix}chat-2`;
    const store1 = open();
    store1.setWorkDir(k1, '/projects/foo');
    store1.setWorkDir(k2, '/projects/bar');

    // New instance should restore persisted dirs
    const store2 = open();
    assert.equal(store2.getWorkDir(k1), '/projects/foo');
    assert.equal(store2.getWorkDir(k2), '/projects/bar');
  });

  it('deleteWorkDir removes the entry', () => {
    const k1 = `${prefix}chat-del`;
    const store1 = open();
    store1.setWorkDir(k1, '/projects/foo');
    store1.deleteWorkDir(k1);

    const store2 = open();
    assert.equal(store2.getWorkDir(k1), undefined);
  });

  it('preserves unreadable chat bindings instead of migrating or overwriting them', (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-map-test-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, '.copilot-remote');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'chat-sessions.json');
    fs.writeFileSync(file, '{broken');
    fs.writeFileSync(path.join(dir, 'sessions.json'), '{"7":{"sessionId":"other"}}');
    const store = new SessionStore(home, path.join(home, '.copilot'));
    assert.throws(() => store.historyTarget('7'), /verify saved chat mappings/);
    assert.throws(() => store.delete('8'), /verify saved chat mappings/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  });
});
