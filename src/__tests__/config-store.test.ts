import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ConfigStore,
  DEFAULT_CONFIG,
  normalizeMessageMode,
  normalizeContextTier,
  resolveSessionIdleTimeout,
} from '../config-store.js';

describe('owned runtime idle timeout', () => {
  it('is opt-in and cannot silently configure a remote server or coerce a typo', () => {
    assert.equal(resolveSessionIdleTimeout(undefined), 0);
    assert.equal(resolveSessionIdleTimeout(0, 'localhost:4141'), 0);
    assert.throws(() => resolveSessionIdleTimeout(1800, 'localhost:4141'), /configure idle unloading on that runtime/);
    for (const invalid of [-1, 0.5, '1800', true, null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => resolveSessionIdleTimeout(invalid), /non-negative integer/);
    }
  });
});

describe('ConfigStore', () => {
  // Tests use a per-suite tmpdir for config so they don't mutate the real
  // production `~/.copilot-remote/config.json` (which the running daemon
  // would otherwise pick up as a "capability change" and auto-restart on).
  let tmpDir: string;
  const make = () => new ConfigStore({ configDir: tmpDir });

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgstore-test-'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns a config object with all expected keys', () => {
    const store = make();
    const cfg = store.get('test-chat-' + Date.now());
    assert.equal(typeof cfg.model, 'string');
    assert.equal(typeof cfg.autopilot, 'boolean');
    assert.equal(typeof cfg.showReactions, 'boolean');
    assert.equal(typeof cfg.autoApprove, 'object');
    assert.ok('read' in cfg.autoApprove);
    assert.ok('shell' in cfg.autoApprove);
  });

  it('global set changes all keys', () => {
    const store = make();
    const before = store.getGlobal().model;
    const testModel = 'test-model-' + Date.now();
    store.set('chat1', { model: testModel }, true);
    assert.equal(store.get('chat1').model, testModel);
    assert.equal(store.get('other-chat').model, testModel);
    // Restore
    store.set('chat1', { model: before }, true);
  });

  it('contextTier defaults to "default" and round-trips', () => {
    const store = make();
    assert.equal(store.get('ctx-default-' + Date.now()).contextTier, 'default');
    const key = 'ctx-rt-' + Date.now();
    store.set(key, { contextTier: 'long_context' }, false);
    assert.equal(store.get(key).contextTier, 'long_context');
  });

  it('set() normalizes an invalid contextTier to "default"', () => {
    const store = make();
    const key = 'ctx-bad-' + Date.now();
    store.set(key, { contextTier: 'bogus' as never }, false);
    assert.equal(store.get(key).contextTier, 'default');
  });

  it('load() normalizes an invalid contextTier from a hand-edited file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgstore-bad-'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ contextTier: 'foo' }));
    const store = new ConfigStore({ configDir: dir });
    assert.equal(store.getGlobal().contextTier, 'default');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('normalizeContextTier maps unknown values to "default"', () => {
    assert.equal(normalizeContextTier('long_context'), 'long_context');
    assert.equal(normalizeContextTier('default'), 'default');
    assert.equal(normalizeContextTier(''), 'default');
    assert.equal(normalizeContextTier(undefined), 'default');
    assert.equal(normalizeContextTier('bogus'), 'default');
  });

  it('thread overrides only affect that thread', () => {
    const store = make();
    const globalModel = store.getGlobal().model;
    const threadKey = 'thread-' + Date.now();
    store.set(threadKey, { model: 'thread-only-model' }, false);
    assert.equal(store.get(threadKey).model, 'thread-only-model');
    assert.equal(store.getGlobal().model, globalModel);
  });

  it('thread overrides merge with global', () => {
    const store = make();
    const threadKey = 'thread-merge-' + Date.now();
    store.set(threadKey, { model: 'thread-model' }, false);
    const cfg = store.get(threadKey);
    assert.equal(cfg.model, 'thread-model');
    // Other fields come from global
    assert.equal(cfg.showThinking, store.getGlobal().showThinking);
  });

  it('per-chat overrides are limited to model/reasoning/context', () => {
    // Permission- and display-shaped settings stay global on purpose: a chat
    // must never be able to quietly diverge on autoApprove.
    const store = make();
    const key = 'restricted-' + Date.now();
    const globalShell = store.getGlobal().autoApprove.shell;
    const globalThinking = store.getGlobal().showThinking;
    store.set(key, { showThinking: !globalThinking, autoApprove: { shell: !globalShell } } as never, false);
    assert.equal(store.get(key).showThinking, globalThinking, 'showThinking must not be overridable');
    assert.equal(store.get(key).autoApprove.shell, globalShell, 'autoApprove must not be overridable');
    assert.equal(store.hasOverrides(key), false, 'a non-overridable-only update leaves no override');
  });

  it('per-chat overrides survive a restart and never touch config.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgstore-persist-'));
    try {
      const key = 'telegram--100:11';
      // Seed a real config.json so the byte-identical assertion below is
      // meaningful (an absent file would compare null === null trivially).
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ model: 'global-model' }, null, 2));
      const first = new ConfigStore({ configDir: dir });
      const configBefore = fs.readFileSync(path.join(dir, 'config.json'), 'utf-8');

      first.set(key, { model: 'gpt-6-astra', reasoningEffort: 'max' }, false);

      // Reload from disk — this is what a bot respawn does.
      const second = new ConfigStore({ configDir: dir });
      assert.equal(second.get(key).model, 'gpt-6-astra');
      assert.equal(second.get(key).reasoningEffort, 'max');
      assert.equal(second.hasOverrides(key), true);
      assert.equal(second.getGlobal().model, 'global-model', 'global must be untouched');

      // Writing config.json is what triggers a RestartManager restart, so a
      // per-chat change must leave it byte-identical.
      const configAfter = fs.readFileSync(path.join(dir, 'config.json'), 'utf-8');
      assert.equal(configAfter, configBefore, 'per-chat change must not rewrite config.json');
      assert.ok(fs.existsSync(path.join(dir, 'chat-overrides.json')));

      // Reset is durable too.
      assert.equal(second.resetOverrides(key), true);
      assert.equal(new ConfigStore({ configDir: dir }).hasOverrides(key), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hasOverrides tracks thread state', () => {
    const store = make();
    const key = 'has-overrides-' + Date.now();
    assert.equal(store.hasOverrides(key), false);
    store.set(key, { model: 'x' }, false);
    assert.equal(store.hasOverrides(key), true);
  });

  it('resetOverrides reverts to global', () => {
    const store = make();
    const key = 'reset-' + Date.now();
    store.set(key, { model: 'custom' }, false);
    assert.equal(store.get(key).model, 'custom');
    store.resetOverrides(key);
    assert.equal(store.get(key).model, store.getGlobal().model);
    assert.equal(store.hasOverrides(key), false);
  });

  it('DEFAULT_CONFIG has sensible defaults', () => {
    assert.equal(DEFAULT_CONFIG.autopilot, false);
    assert.equal(DEFAULT_CONFIG.showReactions, true);
    assert.equal(DEFAULT_CONFIG.messageMode, 'enqueue');
    assert.equal(DEFAULT_CONFIG.autoApprove.read, true);
    assert.equal(DEFAULT_CONFIG.autoApprove.shell, false);
    assert.equal(DEFAULT_CONFIG.autoApprove.write, false);
  });

  it('normalizes legacy blank message mode to enqueue', () => {
    assert.equal(normalizeMessageMode(''), 'enqueue');
    assert.equal(normalizeMessageMode(undefined), 'enqueue');
    assert.equal(normalizeMessageMode('immediate'), 'immediate');
  });
});
