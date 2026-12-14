import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CopilotClient, RuntimeConnection, type Model } from '@microsoft/copilot-sdk';
import { EvictedSessionError, Session, TurnAbortedError } from '../session.js';
import type { AssistantPlanEvent } from '../session.js';
import { resolveModel, resolveReasoning } from '../chat-model.js';

type FakeEventHandler = (event: unknown) => void;
type FakeTypedHandler = (event: any) => void;

interface FakeSdkSession {
  sessionId: string;
  sendCalls: Array<Record<string, unknown>>;
  sendAndWaitCalls: Array<Record<string, unknown>>;
  truncateCalls: Array<{ eventId: string }>;
  on: (typeOrHandler: string | FakeEventHandler, maybeHandler?: FakeTypedHandler) => () => void;
  emit: (event: { type: string; id?: string; [k: string]: unknown }) => void;
  send: (opts: Record<string, unknown>) => Promise<void>;
  sendAndWait: (opts: Record<string, unknown>, timeout: number) => Promise<unknown>;
  rpc: { history: { truncate: (params: { eventId: string }) => Promise<{ eventsRemoved: number }> }; mcp: { reload: () => Promise<void> } };
}

function createTestSession() {
  const session = new Session() as any;
  session._alive = true;
  return session;
}

function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function createCatalogueClient() {
  const state: { models: Model[]; error: Error | null; requests: number } = {
    models: [
      {
        id: 'existing-model',
        name: 'Existing model',
        supportedReasoningEfforts: ['low', 'high'],
        capabilities: {
          supports: { vision: true, reasoningEffort: true },
          limits: { max_context_window_tokens: 128_000 },
        },
      },
    ],
    error: null,
    requests: 0,
  };
  const client = new CopilotClient({ mode: 'coding-agent', runtime: RuntimeConnection.forTcp('127.0.0.1', 4141) });
  Object.defineProperty(client, 'connection', {
    value: {
      async sendRequest(method: string, params: unknown) {
        assert.equal(method, 'models.list');
        assert.deepEqual(params, {});
        state.requests++;
        if (state.error) throw state.error;
        return { models: structuredClone(state.models) };
      },
    },
  });
  const session = new Session();
  Object.defineProperty(session, 'client', { value: client });
  return { state, client, session };
}

function createFakeSdkSession(
  impl?: (opts: Record<string, unknown>, timeout: number) => Promise<unknown>,
): FakeSdkSession {
  const handlers = new Set<FakeEventHandler>();
  const typedHandlers = new Map<string, Set<FakeTypedHandler>>();
  const truncateCalls: Array<{ eventId: string }> = [];

  return {
    sessionId: 'fake-session-id',
    sendCalls: [],
    sendAndWaitCalls: [],
    truncateCalls,
    on(typeOrHandler, maybeHandler) {
      if (typeof typeOrHandler === 'string' && maybeHandler) {
        const set = typedHandlers.get(typeOrHandler) ?? new Set<FakeTypedHandler>();
        set.add(maybeHandler);
        typedHandlers.set(typeOrHandler, set);
        return () => set.delete(maybeHandler);
      }
      const handler = typeOrHandler as FakeEventHandler;
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    emit(event) {
      for (const h of handlers) h(event);
      const set = typedHandlers.get(event.type);
      if (set) for (const h of set) h(event);
    },
    async send(opts: Record<string, unknown>) {
      this.sendCalls.push(opts);
    },
    async sendAndWait(opts: Record<string, unknown>, timeout: number) {
      this.sendAndWaitCalls.push(opts);
      return impl ? impl(opts, timeout) : { data: { content: `final:${String(opts.prompt ?? '')}` } };
    },
    rpc: {
      history: {
        async truncate(params: { eventId: string }) {
          truncateCalls.push(params);
          return { eventsRemoved: 1 };
        },
      },
      mcp: {
        async reload() {},
      },
    },
  };
}

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
});

describe('model catalogue refresh', () => {
  const originalGetSharedClient = Session['getSharedClient'];

  afterEach(() => {
    Session['getSharedClient'] = originalGetSharedClient;
  });

  it('refreshes global and per-chat lookups despite a populated SDK cache', async () => {
    const { state, client, session } = createCatalogueClient();
    const options = { binary: 'copilot', githubToken: 'test-token' };
    const bootstraps: unknown[] = [];
    Session['getSharedClient'] = async (opts, retain) => {
      bootstraps.push({ opts, retain });
      return client;
    };

    const cached = await client.listModels();
    assert.deepEqual(await Session.listModelsShared(options), cached);
    assert.deepEqual(await session.listModels(), cached);

    state.models.push({
      id: 'new-model',
      name: 'New model',
      supportedReasoningEfforts: ['low', 'high', 'max'],
      capabilities: {
        supports: { vision: true, reasoningEffort: true },
        limits: { max_context_window_tokens: 1_000_000 },
      },
      policy: { state: 'enabled', terms: 'test terms' },
      billing: { multiplier: 2 },
    });
    const [globalModels, chatModels] = await Promise.all([
      Session.listModelsShared(options),
      session.listModels(),
    ]);

    assert.deepEqual(globalModels, state.models);
    assert.deepEqual(chatModels, state.models);
    assert.deepEqual(resolveModel('new-model', chatModels), { id: 'new-model' });
    assert.deepEqual(resolveReasoning('highest', chatModels[1]), { effort: 'max' });
    assert.deepEqual(await client.listModels(), cached, 'the real SDK cache remains stale');
    assert.equal(state.requests, 5, 'each bridge lookup must reach the RPC without reconnecting');
    assert.deepEqual(bootstraps, [{ opts: options, retain: false }, { opts: options, retain: false }]);
  });

  it('observes removed models and changed capabilities without replacing the client', async () => {
    const { state, client, session } = createCatalogueClient();
    Session['getSharedClient'] = async () => client;
    await client.listModels();
    await Session.listModelsShared();
    await session.listModels();

    state.models = [{
      ...state.models[0],
      supportedReasoningEfforts: ['low', 'medium'],
      capabilities: {
        supports: { vision: false, reasoningEffort: true },
        limits: { max_context_window_tokens: 256_000 },
      },
    }];
    for (const models of [await Session.listModelsShared(), await session.listModels()]) {
      assert.deepEqual(models, state.models);
      assert.deepEqual(resolveReasoning('highest', models[0]), { effort: 'medium' });
    }

    state.models = [];
    assert.deepEqual(await Session.listModelsShared(), []);
    assert.deepEqual(await session.listModels(), []);
  });

  it('propagates lookup failures instead of falling back to cached models, then recovers', async () => {
    const { state, client, session } = createCatalogueClient();
    Session['getSharedClient'] = async () => client;
    await client.listModels();
    const failure = new Error('catalogue unavailable');
    state.error = failure;

    await assert.rejects(Session.listModelsShared(), (error) => error === failure);
    await assert.rejects(session.listModels(), (error) => error === failure);
    await assert.rejects(Session.listModelsFresh(), (error) => error === failure);

    state.error = null;
    assert.deepEqual(await Session.listModelsShared(), state.models);
    assert.deepEqual(await session.listModels(), state.models);
  });

  it('preserves the empty result for a session with no client', async () => {
    assert.deepEqual(await new Session().listModels(), []);
  });
});

describe('Session', () => {
  it('does not expose a new chat until its exact pre-turn journal has persisted', async (t) => {
    const client = new CopilotClient({ mode: 'coding-agent', runtime: RuntimeConnection.forTcp('127.0.0.1', 4141) });
    const sdk = createFakeSdkSession();
    const probing = createGate();
    const written = createGate();
    let checks = 0;
    let headerId = sdk.sessionId;
    t.mock.method(client, 'createSession', async (options: { name?: string }) => {
      assert.equal(options.name, sdk.sessionId);
      return sdk;
    });
    Object.defineProperty(client, 'connection', {
      value: {
        async sendRequest(method: string) {
          if (method === 'sessions.hasEvents') return { exists: ++checks > 1 };
          assert.equal(method, 'sessions.readPersistedEvents');
          probing.resolve();
          await written.promise;
          return { cursorStatus: 'ok', events: [{ type: 'session.start', data: { sessionId: headerId } }] };
        },
      },
    });
    const original = Session['getSharedClient'];
    t.after(() => {
      Session['getSharedClient'] = original;
    });
    Session['getSharedClient'] = async () => client;

    const options = { cwd: '/tmp', sessionId: sdk.sessionId };
    const session = new Session();
    const opened = session.start(options);
    await Promise.race([probing.promise, opened.then(() => assert.fail('reported ready before checking the journal'))]);
    assert.equal(session.alive, false);
    written.resolve();
    await opened;
    assert.equal(session.alive, true);

    headerId = 'different-workspace';
    const rejected = new Session();
    await assert.rejects(rejected.start(options), /Unexpected new session journal/);
    assert.equal(rejected.alive, false);
  });

  it('marks only the exact SDK admission refusal for this ID as safe to replay', async () => {
    const session = createTestSession();
    const refused = 'Request session.sendAndWait failed with message: Session not found for sessionId: fake-session-id';
    for (const [message, code, accepted, retry] of [
      [refused, -32603, false, true],
      [refused, -32603, true, false],
      [refused + '-other', -32603, false, false],
      [refused, -1234, false, false],
      ['MCP server: Session not found', -32603, false, false],
      ['timeout', -32603, false, false],
    ] as const) {
      const error = Object.assign(new Error(message), { code });
      const sdk = createFakeSdkSession(async () => {
        if (accepted) sdk.emit({ type: 'user.message', data: { content: 'first' } });
        throw error;
      });
      session.session = sdk;
      await assert.rejects(session.send('first'), (e) => (retry ? e instanceof EvictedSessionError : e === error));
    }
  });
  it('distinguishes a v2-aborted completion from a broken session and releases the next send', async () => {
    const session = createTestSession();
    const error = new Error('The requested run was aborted before completion.');
    const sdk = createFakeSdkSession(async ({prompt}) => {
      if (prompt === 'cancel') throw error;
      if (prompt === 'fail') throw new Error('unrelated request aborted by network');
      return { data: { content: 'next answer' } };
    });
    session.session = sdk;
    await assert.rejects(session.send('cancel'), (e) => e instanceof TurnAbortedError && e.cause === error);
    assert.equal((await session.send('next')).content, 'next answer');
    await assert.rejects(session.send('fail'), (e) => e instanceof Error && !(e instanceof TurnAbortedError));
  });
  it('reports root context updates and model changes without using subagent budgets', () => {
    const session = createTestSession();
    const events: unknown[] = [];
    session.on('context_info', (data: unknown) => events.push(data));
    session.on('model_changed', () => events.push('model_changed'));

    const oldBudget = { tokenLimit: 936_000, currentTokens: 36_399, messagesLength: 24 };
    const newBudget = { tokenLimit: 872_000, currentTokens: 30_828, messagesLength: 28 };
    session.handleEvent({ type: 'session.usage_info', data: oldBudget });
    session.handleEvent({
      type: 'session.model_change',
      data: { newModel: 'gpt-6-astra', previousModel: 'claude-opus-5', contextTier: 'long_context' },
    });
    session.handleEvent({ type: 'session.usage_info', data: newBudget });
    session.handleEvent({ type: 'session.usage_info', agentId: 'subagent-1', data: oldBudget });
    session.handleEvent({ type: 'session.model_change', agentId: 'subagent-1', data: { newModel: 'claude-opus-5' } });

    assert.deepEqual(events, [oldBudget, 'model_changed', newBudget]);
  });

  it('rejects send before the session is started', async () => {
    const session = new Session();
    await assert.rejects(() => session.send('hello'), /Session not started/);
    assert.equal(session.busy, false, 'a rejected send must release its reservation');
  });

  it('claims busy before UI/SDK startup and keeps it between model turns until the send finishes', async () => {
    const session = createTestSession();
    const ui = createGate();
    const result = createGate();
    const sdk = createFakeSdkSession(async () => {
      session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'first' } });
      session.handleEvent({ type: 'assistant.turn_end', data: { turnId: 'first' } });
      await result.promise;
      session.handleEvent({ type: 'session.idle', data: {} });
      return { data: { content: 'done' } };
    });
    session.session = sdk;

    const reservation = session.reserveTurn();
    assert.equal(session.busy, true, 'the reservation closes the pre-placeholder race');
    const pending = session.send('first', undefined, reservation, { onStart: () => ui.promise });
    const steering = session.sendImmediate('follow-up');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sdk.sendAndWaitCalls.length, 0);
    assert.equal(sdk.sendCalls.length, 0, 'steering must not overtake a pending initial prompt');

    ui.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await steering;
    assert.equal(sdk.sendAndWaitCalls.length, 1);
    assert.deepEqual(sdk.sendCalls, [{ prompt: 'follow-up', mode: 'immediate' }]);
    assert.equal(session.busy, true, 'a model turn ending does not end the whole request');

    result.resolve();
    await pending;
    assert.equal(session.busy, false);
  });

  it('starts queued request UI only when that request owns the send queue', async () => {
    const session = createTestSession();
    const firstFinished = createGate();
    const secondFinished = createGate();
    const started: string[] = [];
    const sdk = createFakeSdkSession(async (opts) => {
      const prompt = String(opts.prompt);
      session.handleEvent({ type: 'assistant.turn_start', data: { turnId: prompt } });
      await (prompt === 'first' ? firstFinished.promise : secondFinished.promise);
      session.handleEvent({ type: 'session.idle', data: {} });
      return { data: { content: prompt } };
    });
    session.session = sdk;
    const first = session.send('first', undefined, undefined, {
      onStart: async () => { started.push('first'); },
    });
    const second = session.send('second', undefined, undefined, {
      onStart: async () => { started.push('second'); },
    });

    assert.equal(session.busy, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['first'], 'queued messages must not run their own UI loops');
    firstFinished.resolve();
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['first', 'second']);
    assert.equal(session.busy, true, 'the completed first request cannot clear the next owner');
    secondFinished.resolve();
    await second;
    assert.equal(session.busy, false);
  });

  it('releases busy and waiting steering after startup fails, allowing the next request', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession();
    session.session = sdk;
    const reservation = session.reserveTurn();
    const pending = session.send('first', undefined, reservation, {
      onStart: async () => { throw new Error('placeholder failed'); },
    });
    const steering = session.sendImmediate('follow-up');
    await Promise.all([
      assert.rejects(pending, /placeholder failed/),
      assert.rejects(steering, /placeholder failed/),
    ]);
    assert.equal(session.busy, false);
    assert.equal(sdk.sendAndWaitCalls.length, 0);
    assert.equal(sdk.sendCalls.length, 0);
    assert.equal((await session.send('next')).content, 'final:next');
    assert.equal(session.busy, false, 'a final response without start events must also release busy');
  });

  it('clears busy after SDK failure and rejects a not-yet-started steering waiter', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession(async () => { throw new Error('SDK failed'); });
    session.session = sdk;
    const first = session.send('first');
    const steering = session.sendImmediate('follow-up');
    await Promise.all([
      assert.rejects(first, /SDK failed/),
      assert.rejects(steering, /SDK failed/),
    ]);
    assert.equal(session.busy, false);
    assert.equal(sdk.sendCalls.length, 0);
  });

  it('does not steer into a request that went idle while its first-start waiter was waking', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession(async () => {
      session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'first' } });
      session.handleEvent({ type: 'session.idle', data: {} });
      return { data: { content: 'done' } };
    });
    session.session = sdk;
    const first = session.send('first');
    const steering = session.sendImmediate('follow-up');
    assert.equal(await steering, false, 'caller must route this as a fresh queued request');
    await first;
    assert.equal(sdk.sendCalls.length, 0);
    assert.equal(session.busy, false);
  });

  it('bare root idle ends steering even while background-result collection still owns the send', async () => {
    const session = createTestSession();
    const captured = createGate();
    const followup = createGate();
    const sdk = createFakeSdkSession(async () => {
      session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'first' } });
      sdk.emit({ type: 'subagent.started', data: {} });
      session.handleEvent({ type: 'assistant.turn_end', data: { turnId: 'first' } });
      session.handleEvent({ type: 'session.idle', data: {} });
      return { data: { content: 'stopped' } };
    });
    session.session = sdk;
    session.captureBackgroundFollowups = async () => {
      captured.resolve();
      await followup.promise;
      return null;
    };
    const first = session.send('first');
    await captured.promise;
    assert.equal(session.busy, false, 'bare idle must not steer new input into an ended request');
    let nextStarted = false;
    const next = session.send('next', undefined, undefined, {
      onStart: async () => { nextStarted = true; },
    });
    assert.equal(sdk.sendCalls.length, 0);
    assert.equal(nextStarted, false, 'new input still waits for ownership cleanup');
    followup.resolve();
    await Promise.all([first, next]);
    assert.equal(nextStarted, true);
    assert.equal(session.busy, false);
  });

  it('does not claim unrelated turns or submit to a replacement session while UI startup is pending', async () => {
    const session = createTestSession();
    const ui = createGate();
    const sdk = createFakeSdkSession();
    const replacement = createFakeSdkSession();
    session.session = sdk;
    const reservation = session.reserveTurn();
    const pending = session.send('first', undefined, reservation, { onStart: () => ui.promise });
    await new Promise<void>((resolve) => setImmediate(resolve));
    session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'unrelated' } });
    session.handleEvent({ type: 'session.idle', data: {} });
    assert.equal(reservation.currentTurnId, null, 'UI setup is not an SDK turn owner');

    await session.disconnect();
    session.session = replacement;
    session._alive = true;
    const rejected = assert.rejects(pending, /Session changed before send/);
    ui.resolve();
    await rejected;
    assert.equal(sdk.sendAndWaitCalls.length, 0);
    assert.equal(replacement.sendAndWaitCalls.length, 0);
    assert.equal(session.busy, false);
  });

  it('reloadMcpServers waits for an in-flight send, then reloads exactly once', async () => {
    const session = createTestSession();
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let reloadCalls = 0;
    const sdk = createFakeSdkSession(async () => {
      await sendGate; // hold the send turn open so the queue is occupied
      return { data: { content: 'ok' } };
    });
    sdk.rpc.mcp.reload = async () => {
      reloadCalls++;
    };
    session.session = sdk;

    const sendPromise = session.send('hello'); // occupies the send queue
    const reloadPromise = session.reloadMcpServers(); // must queue behind the send

    await new Promise((r) => realSetTimeout(r, 10));
    assert.equal(reloadCalls, 0, 'reload must not run while a send holds the queue');

    releaseSend();
    await sendPromise;
    await reloadPromise;
    assert.equal(reloadCalls, 1, 'reload runs exactly once after the send completes');
  });

  it('reloadMcpServers rejects when the session is not started', async () => {
    const session = new Session();
    await assert.rejects(() => session.reloadMcpServers(), /Session not started/);
  });

  it('sendImmediate forwards mode=immediate and attachments to the SDK session', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession();
    session.session = sdk;
    session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'active' } });

    const attachments = [{ type: 'file', path: '/tmp/demo.txt' }];
    assert.equal(await session.sendImmediate('steer this turn', attachments as never), true);

    assert.equal(sdk.sendCalls.length, 1);
    assert.deepEqual(sdk.sendCalls[0], {
      prompt: 'steer this turn',
      mode: 'immediate',
      attachments,
    });
  });

  it('ask captures the user.message id during the turn and truncates history after sendAndWait', async () => {
    const session = createTestSession();
    let captured: FakeSdkSession | null = null;
    const sdk = createFakeSdkSession(async (opts) => {
      // Emit the user.message event mid-send — exactly when the SDK would surface it.
      captured!.emit({ type: 'user.message', id: 'evt-user-42' });
      return { data: { content: `final:${String(opts.prompt ?? '')}` } };
    });
    captured = sdk;
    session.session = sdk;

    const result = await session.ask('what time is it?');

    assert.equal(result.content, 'final:what time is it?');
    assert.equal(sdk.sendAndWaitCalls.length, 1);
    assert.deepEqual(sdk.truncateCalls, [{ eventId: 'evt-user-42' }]);
  });

  it('ask captures only the first user.message id if multiple fire', async () => {
    const session = createTestSession();
    let captured: FakeSdkSession | null = null;
    const sdk = createFakeSdkSession(async () => {
      captured!.emit({ type: 'user.message', id: 'first-id' });
      captured!.emit({ type: 'user.message', id: 'second-id' });
      return { data: { content: 'ok' } };
    });
    captured = sdk;
    session.session = sdk;

    await session.ask('q');

    assert.deepEqual(sdk.truncateCalls, [{ eventId: 'first-id' }]);
  });

  it('ask still truncates if sendAndWait throws after user.message was captured', async () => {
    const session = createTestSession();
    let captured: FakeSdkSession | null = null;
    const sdk = createFakeSdkSession(async () => {
      captured!.emit({ type: 'user.message', id: 'evt-user-99' });
      throw new Error('boom');
    });
    captured = sdk;
    session.session = sdk;

    await assert.rejects(() => session.ask('q'), /boom/);
    assert.deepEqual(sdk.truncateCalls, [{ eventId: 'evt-user-99' }]);
  });

  it('ask does not truncate when no user.message event fires (e.g. early failure)', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession(async () => {
      throw new Error('early failure');
    });
    session.session = sdk;

    await assert.rejects(() => session.ask('q'), /early failure/);
    assert.deepEqual(sdk.truncateCalls, []);
  });

  it('ask swallows truncate errors so the user still gets the answer', async () => {
    const session = createTestSession();
    let captured: FakeSdkSession | null = null;
    const sdk = createFakeSdkSession(async () => {
      captured!.emit({ type: 'user.message', id: 'evt-user-7' });
      return { data: { content: 'answer' } };
    });
    captured = sdk;
    sdk.rpc.history.truncate = async () => {
      throw new Error('truncate exploded');
    };
    session.session = sdk;

    const result = await session.ask('q');
    assert.equal(result.content, 'answer');
  });

  it('send without askMode never touches truncate', async () => {
    const session = createTestSession();
    let captured: FakeSdkSession | null = null;
    const sdk = createFakeSdkSession(async () => {
      captured!.emit({ type: 'user.message', id: 'should-not-be-used' });
      return { data: { content: 'ok' } };
    });
    captured = sdk;
    session.session = sdk;

    await session.send('hello');
    assert.deepEqual(sdk.truncateCalls, []);
  });

  it('serializes queued sends and isolates streamed events by reserved turn', async () => {
    const session = createTestSession();
    let releaseFirst: (() => void) | undefined;

    const sdk = createFakeSdkSession(async (opts) => {
      const prompt = String(opts.prompt ?? '');
      const turnId = prompt === 'first' ? 'turn-1' : 'turn-2';
      session.handleEvent({ type: 'assistant.turn_start', data: { turnId } } as any);
      session.handleEvent({ type: 'assistant.reasoning_delta', data: { deltaContent: `${prompt}-thinking` } } as any);
      session.handleEvent({ type: 'assistant.message_delta', data: { deltaContent: `${prompt}-delta` } } as any);

      if (prompt === 'first') {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }

      session.handleEvent({ type: 'assistant.turn_end', data: { turnId } } as any);

      return { data: { content: `${prompt}-final` } };
    });

    session.session = sdk;
    session.messageMode = 'enqueue';

    const firstReservation = session.reserveTurn();
    const secondReservation = session.reserveTurn();
    const firstThinking: string[] = [];
    const secondThinking: string[] = [];

    session.on('thinking_event', (event: { turnId: string | null; text: string }) => {
      if (event.turnId === firstReservation.currentTurnId) firstThinking.push(event.text);
      if (event.turnId === secondReservation.currentTurnId) secondThinking.push(event.text);
    });

    const first = session.send('first', undefined, firstReservation);
    const second = session.send('second', undefined, secondReservation);

    await new Promise<void>((resolve) => setImmediate(resolve));

    // Only the active turn should be running; queued sends wait their turn in the wrapper.
    assert.equal(sdk.sendAndWaitCalls.length, 1);
    assert.equal(sdk.sendAndWaitCalls[0]?.prompt, 'first');

    releaseFirst?.();

    await new Promise<void>((resolve) => setImmediate(resolve));

    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.deepEqual(
      sdk.sendAndWaitCalls.map((call) => call.prompt),
      ['first', 'second'],
    );
    assert.equal(firstResult.content, 'first-final');
    assert.equal(secondResult.content, 'second-final');
    assert.deepEqual(firstThinking, ['first-thinking']);
    assert.deepEqual(secondThinking, ['second-thinking']);
  });

  it('falls back to final SDK content when no delta events were streamed', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession(async (opts) => ({
      data: { content: `final:${String(opts.prompt ?? '')}` },
    }));
    session.session = sdk;
    session.messageMode = 'enqueue';

    const result = await session.send('no delta path');

    assert.equal(result.content, 'final:no delta path');
    assert.equal(sdk.sendAndWaitCalls[0]?.mode, 'enqueue');
  });

  for (const correction of [false, true]) {
    it(`preserves ${correction ? 'a draft and a later correction' : 'answers to two questions'} in one delivery`, async () => {
      const session = createTestSession();
      const first = {
        type: 'assistant.message',
        data: { messageId: 'a', content: 'First answer.', originatingMessageId: 'user-1', interactionId: 'i1' },
      };
      const second = {
        type: 'assistant.message',
        data: {
          messageId: 'b', content: 'Follow-up.', originatingMessageId: correction ? 'steer' : 'user-1',
          interactionId: correction ? 'i1' : 'i2',
        },
      };
      const sdk = createFakeSdkSession(async () => {
        sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0', interactionId: 'i1' } });
        sdk.emit(first);
        sdk.emit({ type: 'assistant.message', agentId: 'child', data: { content: 'Child output.' } });
        sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0', interactionId: second.data.interactionId } });
        sdk.emit(second);
        sdk.emit(second);
        return correction ? first : second;
      });
      sdk.on((event) => session.handleEvent(event));
      session.session = sdk;
      assert.equal((await session.send('request')).content, 'First answer.\n\n---\n\nFollow-up.');
    });
  }

  it('does not deliver a previous interaction finishing while the new request starts', async () => {
    const session = createTestSession();
    const previous = {
      type: 'assistant.message', data: { turnId: '0', interactionId: 'older', content: 'Previous synthesis.' },
    };
    const current = {
      type: 'assistant.message', data: { turnId: '0', interactionId: 'current', content: 'Current answer.' },
    };
    const sdk = createFakeSdkSession(async () => {
      sdk.emit(previous);
      sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0', interactionId: 'current' } });
      sdk.emit(previous); // Turn numbers restart at 0 in the next interaction.
      sdk.emit(current);
      return current;
    });
    sdk.on((event) => session.handleEvent(event));
    session.session = sdk;
    session.handleEvent({ type: 'assistant.turn_start', data: { turnId: '0', interactionId: 'older' } });
    assert.equal((await session.send('new request')).content, 'Current answer.');
  });

  it('does not present a tool preamble as an answer even if the SDK returns it', async () => {
    const session = createTestSession();
    const progress = { type: 'assistant.message', data: { content: 'Checking.', toolRequests: [{ name: 'search' }] } };
    const sdk = createFakeSdkSession(async () => {
      sdk.emit(progress);
      return progress;
    });
    session.session = sdk;
    assert.equal((await session.send('request')).content, '_(no response)_');
  });

  for (const late of [false, true]) {
    it(`keeps early agent findings without status when the last agent finishes ${late ? 'after' : 'before'} SDK completion`, async () => {
      const session = createTestSession();
      const progress: number[] = [];
      const message = (id: string, content: string) => ({
        type: 'assistant.message', data: { messageId: id, interactionId: 'i', turnId: '0', content },
      });
      const first = '- **Shortlist:** [alloy option](https://example.test/a)\n- The carbon option has less drop.';
      const partial = message('partial', `The first agent is back; the fit one is still running. Findings:\n\n${first}\n\nI'll follow up when the fit research lands.`);
      const waiting = message('wait', [
        'Two research agents are running:',
        '1. **Options:** Research availability.\n2. **Which fits?** Check the clamp.',
        "I'll report back once both are done.",
      ].join('\n\n'));
      const final = message('final', 'The second option fits the existing clamp.');
      const sdk = createFakeSdkSession(async () => {
        const turn = { type: 'assistant.turn_start', data: { turnId: '0', interactionId: 'i' } };
        sdk.emit(turn);
        sdk.emit({ type: 'assistant.message', data: { ...message('launch', '').data,
          toolRequests: ['a', 'b'].map(toolCallId => ({ name: 'task', toolCallId })) } });
        for (const id of ['a', 'b']) sdk.emit({ type: 'subagent.started', agentId: id, data: { toolCallId: id, executionMode: 'background' } });
        sdk.emit({ type: 'subagent.started', agentId: 'nested', data: { toolCallId: 'n', executionMode: 'sync', parentId: 'a' } });
        sdk.emit({ type: 'subagent.completed', agentId: 'nested', data: { toolCallId: 'n' } });
        sdk.emit(waiting);
        sdk.emit({ type: 'subagent.completed', agentId: 'a', data: { toolCallId: 'a' } });
        sdk.emit(partial);
        const startFollowup = () => {
          if (late) sdk.emit({ type: 'assistant.message', data: {
            ...message('stale', 'Unrelated earlier reply.').data, interactionId: 'old-interaction',
          } });
          sdk.emit(turn);
        };
        const finish = () => {
          sdk.emit({ type: 'subagent.completed', agentId: 'b', data: { toolCallId: 'b' } });
          sdk.emit(final);
          sdk.emit({ type: 'session.idle', data: {} });
        };
        if (!late) {
          startFollowup();
          finish();
          return waiting; // An older SDK return must not reintroduce the launch outline.
        }
        setImmediate(() => {
          sdk.emit({ type: 'system.notification', data: { kind: { type: 'agent_idle', agentId: 'b' } } });
          startFollowup(); // The SDK can dispatch both in one batch, before the waiter resumes.
          setImmediate(finish);
        });
        return partial;
      });
      sdk.on(event => session.handleEvent(event));
      session.session = sdk;
      const result = await session.send('research', undefined, undefined, { onAgentProgress: (n: number) => progress.push(n) });
      assert.deepEqual(progress, [1, 2, 1, 0]);
      assert.equal(result.content, `Findings:\n\n${first}\n\n---\n\n${final.data.content}`);
    });
  }

  it('does not suppress the answer to an explicit mid-run question about agent status', async () => {
    const session = createTestSession();
    const status = { type: 'assistant.message', data: { messageId: 'answer', turnId: '0', content: 'Both agents are running.' } };
    const sdk = createFakeSdkSession(async () => {
      sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0' } });
      sdk.emit({ type: 'assistant.message', data: { turnId: '0', content: '', toolRequests: [{ name: 'task', toolCallId: 'a' }] } });
      sdk.emit({ type: 'user.message', data: { delivery: 'steering', content: 'Are the agents still running?' } });
      sdk.emit({ type: 'subagent.started', agentId: 'a', data: { toolCallId: 'a', executionMode: 'background' } });
      sdk.emit(status);
      return status;
    });
    sdk.on(event => session.handleEvent(event));
    session.session = sdk;
    assert.equal((await session.send('research')).content, status.data.content);
  });

  it('counts an owned worker once per active run, including idle-only results and resumption', async () => {
    const session = createTestSession();
    const counts: number[] = [];
    const sdk = createFakeSdkSession(async () => {
      sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0' } });
      sdk.emit({ type: 'assistant.message', data: { turnId: '0', content: '', toolRequests: [{ name: 'task', toolCallId: 'call' }] } });
      sdk.emit({ type: 'subagent.started', agentId: 'worker', data: { toolCallId: 'call', executionMode: 'background' } });
      const notice = { type: 'system.notification', data: { kind: { type: 'agent_idle', agentId: 'worker' } } };
      sdk.emit(notice);
      assert.deepEqual(counts, [1, 0]);
      sdk.emit({ type: 'session.idle', agentId: 'worker', data: {} });
      sdk.emit({ type: 'assistant.turn_start', agentId: 'worker', data: { turnId: '1' } });
      sdk.emit({ type: 'session.idle', agentId: 'unknown', data: {} });
      sdk.emit({ type: 'session.idle', agentId: 'worker', data: {} });
      sdk.emit({ type: 'subagent.completed', agentId: 'worker', data: { toolCallId: 'call' } });
      sdk.emit(notice);
      return { data: { content: 'Result.' } };
    });
    sdk.on(event => session.handleEvent(event));
    session.session = sdk;
    session.captureBackgroundFollowups = async () => null;
    assert.equal((await session.send('research', undefined, undefined, { onAgentProgress: (n: number) => counts.push(n) })).content, 'Result.');
    assert.deepEqual(counts, [1, 0, 1, 0]);
  });

  it('keeps findings, not status or waiting promises, after an ordinary steering clarification', async () => {
    const session = createTestSession();
    const msg = (messageId: string, content: string) => ({ type: 'assistant.message', data: { messageId, turnId: '0', content } });
    const sdk = createFakeSdkSession(async () => {
      sdk.emit({ type: 'assistant.turn_start', data: { turnId: '0' } });
      sdk.emit({ type: 'assistant.message', data: { turnId: '0', content: '', toolRequests: [{ name: 'task', toolCallId: 'a' }] } });
      sdk.emit({ type: 'subagent.started', agentId: 'a', data: { toolCallId: 'a', executionMode: 'background' } });
      sdk.emit({ type: 'user.message', data: { delivery: 'steering', content: 'Focus on price.' } });
      sdk.emit(msg('waiting', 'Both agents are running.'));
      sdk.emit(msg('partial', "Agent status: Working on it.\n\nFirst price: $12.\n\nI'll report back once both are done."));
      sdk.emit({ type: 'subagent.completed', agentId: 'a', data: { toolCallId: 'a' } });
      const final = msg('answer', 'Second price: $18.');
      sdk.emit(final);
      return final;
    });
    sdk.on(event => session.handleEvent(event));
    session.session = sdk;
    assert.equal((await session.send('research')).content, 'First price: $12.\n\n---\n\nSecond price: $18.');
  });

  it('delivers the finished background synthesis, not the waiting message or trailing commentary', async () => {
    const session = createTestSession();
    const waiting = { type: 'assistant.message', data: { content: 'Waiting for the review.' } };
    const sdk = createFakeSdkSession(async () => {
      sdk.emit({ type: 'subagent.started', data: {} });
      sdk.emit(waiting);
      setImmediate(() => {
        sdk.emit({ type: 'system.notification', data: { kind: { type: 'agent_completed' } } });
        setImmediate(() => {
          sdk.emit({ type: 'assistant.turn_start', data: { interactionId: 'review', turnId: '0' } });
          sdk.emit({ type: 'assistant.message', data: { interactionId: 'review', content: 'Review complete.' } });
          sdk.emit({ type: 'assistant.message', data: { interactionId: 'review', content: 'Checking.', phase: 'commentary' } });
          sdk.emit({ type: 'session.idle', data: {} });
        });
      });
      return waiting;
    });
    session.session = sdk;
    assert.equal((await session.send('review')).content, 'Review complete.');
  });

  it('keeps two post-settlement syntheses delivered in one SDK dispatch', async () => {
    const session = createTestSession();
    const sdk = createFakeSdkSession(async () => {
      sdk.emit({ type: 'session.background_tasks_changed', data: {} });
      setImmediate(() => {
        for (const id of ['one', 'two']) {
          sdk.emit({ type: 'system.notification', data: { kind: { type: 'agent_idle', agentId: id } } });
          sdk.emit({ type: 'assistant.message', data: { messageId: `stale-${id}`, content: 'Old reply.', turnId: 'old' } });
          sdk.emit({ type: 'assistant.turn_start', data: { turnId: id } });
          sdk.emit({ type: 'assistant.message', data: { messageId: id, content: `Finding ${id}.`, turnId: id } });
          sdk.emit({ type: 'session.idle', data: {} });
        }
      });
      return { data: { content: 'Pending.' } };
    });
    sdk.on(event => session.handleEvent(event));
    session.session = sdk;
    assert.equal((await session.send('research')).content, 'Finding one.\n\n---\n\nFinding two.');
  });

  it('emits permission_request and resolves approval when approve() is called', async () => {
    const session = new Session() as any;
    const seen: unknown[] = [];
    session.on('permission_request', (req: unknown) => {
      seen.push(req);
      queueMicrotask(() => session.approve());
    });

    const result = await session.handlePermission({ kind: 'shell' });

    assert.equal(seen.length, 1);
    assert.equal((result as { kind: string }).kind, 'approve-once');
  });

  it('emits permission_request and resolves denial when deny() is called', async () => {
    const session = new Session() as any;
    session.on('permission_request', () => {
      queueMicrotask(() => session.deny());
    });

    const result = await session.handlePermission({ kind: 'write' });

    assert.equal((result as { kind: string }).kind, 'reject');
  });

  it('emits permission_timeout and denies when approval expires', async () => {
    const session = new Session() as any;
    const events: string[] = [];
    let timerCallback: (() => void) | undefined;

    globalThis.setTimeout = ((callback: (...args: unknown[]) => void) => {
      timerCallback = () => callback();
      return { mocked: true } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = (() => undefined) as typeof clearTimeout;

    session.on('permission_request', () => {
      events.push('request');
    });
    session.on('permission_timeout', () => {
      events.push('timeout');
    });

    const pending = session.handlePermission({ kind: 'shell' });
    assert.deepEqual(events, ['request']);

    timerCallback?.();

    const result = await pending;
    assert.deepEqual(events, ['request', 'timeout']);
    assert.equal((result as { kind: string }).kind, 'user-not-available');
  });

  it('buildConfig pre-tool hook emits telemetry without overriding permissions', async () => {
    const session = new Session() as any;
    session.cwd = '/tmp/project';

    const seen: Array<Record<string, unknown>> = [];
    session.on('hook:pre_tool', (payload: unknown) => {
      seen.push(payload as Record<string, unknown>);
    });

    const config = session.buildConfig({ cwd: '/tmp/project', autopilot: false, messageMode: 'enqueue' }) as {
      hooks?: { handlers?: {
        onPreToolUse?: (input: { toolName?: string; arguments?: unknown }) => Promise<unknown>;
      } };
    };

    const result = await config.hooks?.handlers?.onPreToolUse?.({ toolName: 'bash', arguments: { command: 'ls' } });

    assert.equal(result, undefined);
    assert.deepEqual(seen, [{ toolName: 'bash', arguments: { command: 'ls' } }]);
  });

  it('maps tool.execution_complete events to tool_complete', () => {
    const session = new Session() as any;
    let toolEvent: Record<string, unknown> | undefined;

    session.on('tool_complete', (event: unknown) => {
      toolEvent = event as Record<string, unknown>;
    });

    // Register the tool name via execution_start so execution_complete can look it up
    session.handleEvent({
      type: 'tool.execution_start',
      data: { toolCallId: 'call-1', toolName: 'view', arguments: {} },
    } as any);

    // `contents` may carry inline image blocks. They are deliberately NOT forwarded to
    // Telegram — they are the model's own inputs (e.g. scrapling-screenshot), and
    // auto-publishing them spammed the chat with 10 photos on 2026-08-26. Delivery to
    // the user requires an explicit Telegram media tool (send_photo / send_file).
    session.handleEvent({
      type: 'tool.execution_complete',
      data: {
        toolCallId: 'call-1',
        success: true,
        result: {
          content: 'done',
          detailedContent: 'done',
          contents: [{ type: 'image', data: 'base64-image-1', mimeType: 'image/png' }],
        },
      },
    } as any);

    assert.deepEqual(toolEvent, {
      turnId: null,
      toolCallId: 'call-1',
      toolName: 'view',
      success: true,
      detailedContent: 'done',
    });
  });

  it('maps tool.shell_output events to tool_output with toolName from start event', () => {
    const session = new Session() as any;
    let outputEvent: Record<string, unknown> | undefined;

    session.on('tool_output', (event: unknown) => {
      outputEvent = event as Record<string, unknown>;
    });

    session.handleEvent({
      type: 'tool.execution_start',
      data: { toolCallId: 'call-9', toolName: 'shell', arguments: {} },
    } as any);

    session.handleEvent({
      type: 'tool.shell_output',
      data: { toolCallId: 'call-9', sequence: 0, text: 'hello world' },
    } as any);

    assert.deepEqual(outputEvent, {
      turnId: null,
      toolCallId: 'call-9',
      toolName: 'shell',
      content: 'hello world',
    });
  });

  it('emits richer planning metadata from assistant.message events', () => {
    const session = new Session() as any;
    let planEvent: AssistantPlanEvent | undefined;
    let thinkingSummary: { turnId: string | null; text: string } | undefined;

    session.activeTurnId = 'turn-7';
    session.on('assistant_plan', (event: AssistantPlanEvent) => {
      planEvent = event;
    });
    session.on('thinking_summary', (event: { turnId: string | null; text: string }) => {
      thinkingSummary = event;
    });

    session.handleEvent({
      type: 'assistant.message',
      data: {
        content: '',
        reasoningText: 'Use the code-review agent for this repo audit.',
        toolRequests: [
          {
            toolCallId: 'call-1',
            name: 'report_intent',
            arguments: { intent: 'Reviewing code changes' },
            type: 'function',
          },
          { toolCallId: 'call-2', name: 'task', arguments: { agent_type: 'code-review' }, type: 'function' },
        ],
      },
    } as any);

    assert.deepEqual(thinkingSummary, {
      turnId: 'turn-7',
      text: 'Use the code-review agent for this repo audit.',
    });
    assert.deepEqual(planEvent, {
      turnId: 'turn-7',
      content: undefined,
      reasoningText: 'Use the code-review agent for this repo audit.',
      toolRequests: [
        {
          toolCallId: 'call-1',
          name: 'report_intent',
          arguments: { intent: 'Reviewing code changes' },
          type: 'function',
        },
        { toolCallId: 'call-2', name: 'task', arguments: { agent_type: 'code-review' }, type: 'function' },
      ],
    });
  });

  it('emits thinking summaries from assistant.reasoning events', () => {
    const session = new Session() as any;
    let thinkingSummary: { turnId: string | null; text: string } | undefined;

    session.activeTurnId = 'turn-9';
    session.on('thinking_summary', (event: { turnId: string | null; text: string }) => {
      thinkingSummary = event;
    });

    session.handleEvent({
      type: 'assistant.reasoning',
      data: { content: 'First, inspect the repository state.' },
    } as any);

    assert.deepEqual(thinkingSummary, {
      turnId: 'turn-9',
      text: 'First, inspect the repository state.',
    });
  });

  it('tracks every turn for progress but delivers only the finished research answer', async () => {
    const session = createTestSession();
    const messages = [
      { content: 'Checking.', toolRequests: [{ name: 'search' }] },
      { content: 'Found a listing.', phase: 'commentary' },
      { content: 'Checking the time.', toolRequests: [{ name: 'fetch' }] },
      { content: 'The event starts at four.' },
    ];
    const sdk = createFakeSdkSession(async () => {
      for (const [index, data] of messages.entries()) {
        const turnId = String(index);
        sdk.emit({ type: 'assistant.turn_start', data: { turnId } });
        sdk.emit({ type: 'assistant.message_delta', data: { messageId: turnId, deltaContent: data.content } });
        sdk.emit({ type: 'assistant.message', data: { ...data, messageId: turnId, turnId } });
        sdk.emit({ type: 'assistant.turn_end', data: { turnId } });
      }
      return { data: messages.at(-1) };
    });
    sdk.on((event) => session.handleEvent(event));
    session.session = sdk;
    const reservation = session.reserveTurn();
    const result = await session.send('multi-turn', undefined, reservation);

    assert.equal(result.content, 'The event starts at four.');
    assert.deepEqual([...reservation.ownedTurnIds], ['0', '1', '2', '3']);
    assert.equal(reservation.currentTurnId, '3');
  });

  it('emits subagent start events with metadata', () => {
    const session = new Session() as any;
    let subagentEvent: Record<string, unknown> | undefined;

    session.activeTurnId = 'turn-12';
    session.on('subagent_start', (event: unknown) => {
      subagentEvent = event as Record<string, unknown>;
    });

    session.handleEvent({
      type: 'subagent.started',
      data: {
        toolCallId: 'tool-call-9',
        agentName: 'code-review',
        agentDisplayName: 'Code Review Agent',
        agentDescription: 'Reviews code changes.',
      },
    } as any);

    assert.deepEqual(subagentEvent, {
      turnId: 'turn-12',
      toolCallId: 'tool-call-9',
      agentName: 'code-review',
      agentDisplayName: 'Code Review Agent',
      agentDescription: 'Reviews code changes.',
    });
  });

  it('prewarmSharedClient delegates to the shared client bootstrap path', async () => {
    const originalGetSharedClient = (Session as any).getSharedClient;
    const seen: Array<Record<string, unknown> | undefined> = [];

    (Session as any).getSharedClient = async (opts?: Record<string, unknown>, retain?: boolean) => {
      seen.push({ ...(opts ?? {}), retain });
      return {};
    };

    try {
      await Session.prewarmSharedClient({ binary: 'copilot', githubToken: 'token-123' });
    } finally {
      (Session as any).getSharedClient = originalGetSharedClient;
    }

    assert.deepEqual(seen, [{ binary: 'copilot', githubToken: 'token-123', retain: false }]);
  });

  it('spawns with the configured idle timer and cleanup logging without changing the disabled launch', () => {
    const base = { binary: 'copilot' };
    const enabled = Session['buildSharedClientOptions']({ ...base, sessionIdleTimeoutSeconds: 1800 });
    assert.deepEqual(
      enabled.runtime,
      RuntimeConnection.forSpawnedStdio({ path: 'copilot', sessionIdleTimeoutSeconds: 1800 }),
    );
    assert.equal(enabled.observability?.logLevel, 'info');
    assert.deepEqual(
      Session['buildSharedClientOptions']({ ...base, sessionIdleTimeoutSeconds: 0 }),
      Session['buildSharedClientOptions'](base),
    );
  });

  it('builds external-server client options when cliUrl is provided', () => {
    const clientOpts = (Session as any).buildSharedClientOptions({
      binary: 'copilot',
      cliUrl: 'http://127.0.0.1:4141',
      githubToken: 'token-123',
    });

    assert.deepEqual(clientOpts, {
      mode: 'coding-agent',
      runtime: RuntimeConnection.forTcp('127.0.0.1', 4141),
    });
  });

  it('disables logged-in user auth when a BYOK provider is configured', () => {
    const clientOpts = (Session as any).buildSharedClientOptions({
      binary: 'copilot',
      githubToken: 'token-123',
      provider: {
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
      },
    });

    it('adapts legacy port-only endpoints without passing bot credentials to an attached runtime', () => {
      const options = Session['buildSharedClientOptions']({ cliUrl: '4141', githubToken: 'test-token' });
      assert.deepEqual(options, { mode: 'coding-agent', runtime: RuntimeConnection.forTcp('localhost', 4141) });
      assert.throws(() => Session['buildSharedClientOptions']({ cliUrl: 'https://proxy:4141' }), /plaintext/);
      assert.throws(() => Session['buildSharedClientOptions']({ cliUrl: 'server:4141/path' }), /plaintext/);
    });

    assert.deepEqual(clientOpts, {
      mode: 'coding-agent',
      runtime: RuntimeConnection.forSpawnedStdio({ path: 'copilot' }),
      github: { useLoggedInUser: false },
    });
  });

  it('context provider runs at session start, not per prompt', async () => {
    // Moved 2026-08-29 from onUserPromptSubmitted. That hook used modifiedPrompt
    // (its additionalContext is silently dropped by the host CLI), which wrote a
    // fresh copy into `user.message` history on every change — one long-lived
    // session accumulated 16 copies / ~69k tokens. onSessionStart's
    // additionalContext lands in the system slot instead, which is rebuilt on
    // every connect and cannot accumulate.
    // `/bin/echo` is invoked with the session id as argv, so stdout == sessionId.
    const session = new Session() as any;
    session.cwd = '/tmp/project';

    const config = session.buildConfig({
      cwd: '/tmp/project',
      promptContextProvider: { command: '/bin/echo', timeoutMs: 5000 },
    });

    const started = await config.hooks.handlers.onSessionStart({}, { sessionId: 'INJECTED-CONTEXT' });
    assert.ok(
      started.additionalContext.includes('INJECTED-CONTEXT'),
      'provider stdout must reach session-start additionalContext',
    );
    assert.ok(
      started.additionalContext.startsWith('You are running via copilot-remote'),
      'runtime preamble must survive',
    );
    // Versioned contract: the provider is told this is a once-per-connection
    // call so it must not self-suppress unchanged output. `/bin/echo` returns
    // its argv, so the mode arg is visible in the output.
    assert.ok(
      started.additionalContext.includes('session-start-v1'),
      'provider must be invoked with the session-start mode arg',
    );

    // The prompt hook must no longer touch the prompt at all.
    const perPrompt = await config.hooks.handlers.onUserPromptSubmitted(
      { prompt: '<sender>880903035</sender>\nSelling watch on fb' },
      { sessionId: 'INJECTED-CONTEXT' },
    );
    assert.equal(perPrompt, undefined, 'prompt hook must not inject or rewrite the prompt');
  });

  it('session start is fail-open when the context provider fails', async () => {
    // A broken/slow provider must never block or break session start.
    const session = new Session() as any;
    session.cwd = '/tmp/project';

    const config = session.buildConfig({
      cwd: '/tmp/project',
      promptContextProvider: { command: '/nonexistent-provider-xyz', timeoutMs: 500 },
    });

    const started = await config.hooks.handlers.onSessionStart({}, { sessionId: 'telegram-1' });
    assert.ok(
      started.additionalContext.startsWith('You are running via copilot-remote'),
      'preamble must still be returned when the provider throws',
    );
    assert.ok(
      started.additionalContext.includes('Session ID: telegram-1'),
      'session id must still be present',
    );
  });

  it('root session.idle clears busy regardless of payload; sub-agent idle does not', () => {
    // Trace-shaped, from real production events. Reason-specific abort signals are
    // PATH-DEPENDENT and cannot be relied on:
    //   24-Aug timeout abort -> `abort` events, then session.idle {"aborted":true}
    //   26-Aug manual /abort -> NO abort event, then a bare session.idle {}
    // Gating the busy-clear on those left _turnActive stuck true for 22 min, and the
    // next message was silently swallowed as steering into a turn that had ended.
    // Root idle is the one terminal signal both paths share.
    const session = new Session() as any;

    session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'a1' } } as any);
    assert.equal(session.busy, true, 'turn_start marks the session busy');

    // Sub-agent idles carry an agentId and must not end the root turn.
    session.handleEvent({ type: 'session.idle', agentId: 'sub-3', data: {} } as any);
    assert.equal(session.busy, true, 'sub-agent idle must not clear the root turn');

    // The exact payload production sent after /abort: bare {}.
    session.handleEvent({ type: 'session.idle', data: {} } as any);
    assert.equal(session.busy, false, 'bare root idle must clear busy');
    assert.equal(session.activeTurnId, null, 'bare root idle must clear the active turn id');
  });

  it('root session.idle with aborted:true also clears busy (timeout-abort trace)', () => {
    // The other observed shape (24-Aug). Same postcondition, different payload.
    const session = new Session() as any;
    session.handleEvent({ type: 'assistant.turn_start', data: { turnId: 'a1' } } as any);
    session.handleEvent({ type: 'session.idle', data: { aborted: true } } as any);
    assert.equal(session.busy, false, 'aborted root idle must clear busy');
    assert.equal(session.activeTurnId, null);
  });

  it('abort() surfaces a soft RPC refusal instead of reporting success', async () => {
    // The SDK helper `session.abort()` discards the RPC result, so {success:false}
    // looked like success and left the turn running. We call the typed RPC directly.
    const session = new Session() as any;

    session.session = { rpc: { abort: async () => ({ success: true }) } };
    assert.equal(await session.abort(), true, 'clean abort reports true');

    session.session = { rpc: { abort: async () => ({ success: false }) } };
    assert.equal(await session.abort(), false, 'declined abort must not report success');

    session.session = { rpc: { abort: async () => ({ success: false, error: 'runtime refused' }) } };
    await assert.rejects(() => session.abort(), /runtime refused/, 'error must propagate');
  });

  it('abort during background-followup capture releases the wait immediately', async () => {
    // Regression: waits of 8s/180s (capped by turnTimeoutMs) held the send queue after an
    // abort, so /abort confirmed "stopped" while the next message still queued behind it.
    const session = new Session() as any;
    const bg = {
      aborted: false,
      capturing: false,
      followups: [{ content: '', done: false }],
      wake: null as (() => void) | null,
    };

    const started = Date.now();
    const pending = session.captureBackgroundFollowups(bg, Date.now());
    // Abort mid-wait, exactly as the raw SDK listener does on a root abort.
    setTimeout(() => {
      bg.aborted = true;
      bg.wake?.();
    }, 20);

    const result = await pending;
    const elapsed = Date.now() - started;
    assert.equal(result, null, 'no synthesis is produced for an aborted turn');
    assert.ok(elapsed < 2000, `capture must exit promptly on abort, took ${elapsed}ms`);
  });

  it('includes a custom sessionId in the SDK session config', () => {
    const session = new Session() as any;
    session.cwd = '/tmp/project';

    const config = session.buildConfig({
      cwd: '/tmp/project',
      sessionId: 'telegram--100123-thread-42',
      autopilot: false,
    });

    assert.equal(config.sessionId, 'telegram--100123-thread-42');
  });

  it('passes provider config through to the SDK session config', () => {
    const session = new Session() as any;
    session.cwd = '/tmp/project';

    const config = session.buildConfig({
      cwd: '/tmp/project',
      model: 'gpt-4.1-mini',
      provider: {
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        wireApi: 'responses',
      },
    });

    assert.deepEqual(config.github.capi, { enabled: false });
    assert.equal(config.inference.defaultProvider, 'bridge');
    assert.deepEqual(config.inference.providers, [{
      name: 'bridge',
      type: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      wireApi: 'responses',
    }]);
  });

  it('explicitly restores account model routing when a saved BYOK session resumes without a provider', () => {
    const config = new Session()['buildConfig']({ cwd: '/tmp/project', model: 'account-model' });
    assert.equal(config.inference?.defaultProvider, null);
    assert.deepEqual(config.github?.capi, { enabled: true });
  });

  it('uses the session-scoped provider catalogue, not the GitHub account catalogue, for BYOK', async () => {
    const s = new Session();
    Object.defineProperty(s, 'session', {value: {rpc: {model: {list: async (req: unknown) => {
      assert.deepEqual(req, { skipCache: true });
      return { list: [{ id: 'bridge/custom', supportedReasoningEfforts: ['low', 'high'] }] };
    }}}}});
    assert.deepEqual(await s.listModels({ baseUrl: 'http://localhost:1234' }),
      [{ id: 'bridge/custom', supportedReasoningEfforts: ['low', 'high'] }]);
  });

  it('passes contextTier through to the SDK session config, including "default"', () => {
    const session = new Session() as any;
    session.cwd = '/tmp/project';
    // Explicit "default" must be sent (not omitted) so resume reverts a journaled long_context tier.
    assert.equal(session.buildConfig({ cwd: '/tmp/project', contextTier: 'default' }).inference.contextTier, 'default');
    assert.equal(
      session.buildConfig({ cwd: '/tmp/project', contextTier: 'long_context' }).inference.contextTier,
      'long_context',
    );
  });

  it('deletePersistedSession uses the shared client without retaining it', async () => {
    const originalGetSharedClient = (Session as any).getSharedClient;
    const deleted: string[] = [];

    (Session as any).getSharedClient = async (_opts?: Record<string, unknown>, retain?: boolean) => {
      assert.equal(retain, false);
      return {
        async deleteSession(sessionId: string) {
          deleted.push(sessionId);
        },
      };
    };

    try {
      await Session.deletePersistedSession('telegram--100123-thread-42', { binary: 'copilot' });
    } finally {
      (Session as any).getSharedClient = originalGetSharedClient;
    }

    assert.deepEqual(deleted, ['telegram--100123-thread-42']);
  });

  it('resetSharedClient stops and clears the shared client state', async () => {
    const originalSharedClient = (Session as any).sharedClient;
    const originalSharedClientStarting = (Session as any).sharedClientStarting;
    const originalSharedClientSignature = (Session as any).sharedClientSignature;
    const originalClientRefCount = (Session as any).clientRefCount;
    let stopCalls = 0;
    let forceStopCalls = 0;

    (Session as any).sharedClient = {
      async stop() {
        stopCalls++;
        return [];
      },
      async forceStop() {
        forceStopCalls++;
      },
    };
    (Session as any).sharedClientStarting = Promise.resolve();
    (Session as any).sharedClientSignature = 'sig';
    (Session as any).clientRefCount = 3;

    try {
      await Session.resetSharedClient('test-reset');
    } finally {
      (Session as any).sharedClient = originalSharedClient;
      (Session as any).sharedClientStarting = originalSharedClientStarting;
      (Session as any).sharedClientSignature = originalSharedClientSignature;
      (Session as any).clientRefCount = originalClientRefCount;
    }

    assert.equal(stopCalls, 1);
    assert.equal(forceStopCalls, 0);
    assert.equal((Session as any).sharedClient, originalSharedClient);
    assert.equal((Session as any).sharedClientSignature, originalSharedClientSignature);
    assert.equal((Session as any).clientRefCount, originalClientRefCount);
  });

  it('resetSharedClient force stops when graceful stop fails', async () => {
    const originalSharedClient = (Session as any).sharedClient;
    const originalSharedClientStarting = (Session as any).sharedClientStarting;
    const originalSharedClientSignature = (Session as any).sharedClientSignature;
    const originalClientRefCount = (Session as any).clientRefCount;
    let forceStopCalls = 0;

    (Session as any).sharedClient = {
      async stop() {
        throw new Error('boom');
      },
      async forceStop() {
        forceStopCalls++;
      },
    };
    (Session as any).sharedClientStarting = null;
    (Session as any).sharedClientSignature = 'sig';
    (Session as any).clientRefCount = 2;

    try {
      await Session.resetSharedClient('test-force-reset');
    } finally {
      (Session as any).sharedClient = originalSharedClient;
      (Session as any).sharedClientStarting = originalSharedClientStarting;
      (Session as any).sharedClientSignature = originalSharedClientSignature;
      (Session as any).clientRefCount = originalClientRefCount;
    }

    assert.equal(forceStopCalls, 1);
    assert.equal((Session as any).sharedClient, originalSharedClient);
    assert.equal((Session as any).sharedClientSignature, originalSharedClientSignature);
    assert.equal((Session as any).clientRefCount, originalClientRefCount);
  });
});
