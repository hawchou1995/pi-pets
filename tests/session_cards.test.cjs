'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { onLoad, onUnload, onPanelInvoke } = require('../package/main.js');

const tick = (ms = 12) => new Promise((resolve) => setTimeout(resolve, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function load(t, options = {}) {
  const {
    permissions = ['session.observe', 'session.read.all', 'desktop.control'],
    operations = ['session/open', 'agent/prompt'],
    title = '会话甲',
    invoke,
  } = options;
  const root = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'pet-cards-'));
  t.after(async () => {
    await onUnload();
    delete global.pi;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const listeners = new Map();
  const calls = { desktop: [], get: [], listMessages: [] };
  const events = {
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    off(name, handler) {
      listeners.get(name)?.delete(handler);
    },
    async emit(name, payload) {
      await Promise.all([...(listeners.get(name) ?? [])].map((handler) => handler(payload)));
    },
  };
  const desktop = {
    invoke: async (input) => {
      calls.desktop.push(input);
      return invoke ? invoke(input) : { accepted: true };
    },
  };
  if (operations !== null) {
    desktop.listOperations = typeof operations === 'function' ? operations : async () => operations;
  }
  global.pi = {
    plugin: {
      getDataPath: async () => root,
      getManifest: () => ({ permissions }),
    },
    events,
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { openPanel: async () => {} },
    session: {
      get: async (input) => {
        calls.get.push(input);
        return { sessionId: input.sessionId, title };
      },
      listMessages: async (input) => {
        calls.listMessages.push(input);
        return { items: [] };
      },
    },
    desktop,
  };
  await onLoad();
  return { events, calls };
}

test('sessionCards tracks turns by session with separate title/body, newest start on top, and ignores old endings', async (t) => {
  const { events } = await load(t);

  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  let state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionCards.map((card) => [card.sessionId, card.turnId]), [['s1', 't1']]);
  const first = state.sessionCards[0];
  assert.equal(first.title, '会话甲');
  assert.equal(first.state, 'running');
  assert.equal(first.text, '已开始');
  assert.equal(first.textEn, 'started');
  assert.equal(first.kind, undefined);
  assert.equal(typeof first.at, 'number');

  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't2' });
  await tick();
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionCards.map((card) => `${card.sessionId}:${card.turnId}`), ['s2:t2', 's1:t1']);

  // A newer turn in the same session replaces its own card and sits on top.
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't3' });
  await tick();
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionCards.map((card) => `${card.sessionId}:${card.turnId}`), ['s1:t3', 's2:t2']);

  // Late endings of a superseded turn never touch the newer card.
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.find((card) => card.sessionId === 's1').turnId, 't3');
  assert.equal(state.sessionCards.find((card) => card.sessionId === 's1').state, 'running');

  // Terminal cards keep kind + state and stay in the list for replies.
  await events.emit('session:turnEnded', { sessionId: 's2', turnId: 't2', reason: 'failed' });
  state = await onPanelInvoke('pet.state');
  const failed = state.sessionCards.find((card) => card.sessionId === 's2');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.title, '会话甲');
  assert.equal(failed.text, '执行失败');

  // pet.attach carries the same live card list.
  const attached = await onPanelInvoke('pet.attach', { visible: true });
  assert.deepEqual(attached.sessionCards.map((card) => card.sessionId), ['s1', 's2']);
});

test('dismiss hides this turn only: updates and terminal events never bring it back, a new turn does', async (t) => {
  const { events } = await load(t);
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  const wrong = await onPanelInvoke('pet.dismissSession', { sessionId: 's1', turnId: 'other' });
  assert.equal(wrong.ok, false);
  assert.equal(typeof wrong.error, 'string');
  const unknown = await onPanelInvoke('pet.dismissSession', { sessionId: 'missing', turnId: 't1' });
  assert.equal(unknown.ok, false);

  assert.deepEqual(await onPanelInvoke('pet.dismissSession', { sessionId: 's1', turnId: 't1' }), { ok: true });
  let state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.some((card) => card.sessionId === 's1'), false);

  // The terminal event of the dismissed turn does not recreate the card.
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.some((card) => card.sessionId === 's1'), false);

  // Replaying the same dismissed turn start does not recreate it either.
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.some((card) => card.sessionId === 's1'), false);

  // A genuinely new turn in the same session is allowed to show up again.
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't2' });
  await tick();
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionCards.map((card) => `${card.sessionId}:${card.turnId}`), ['s1:t2']);
});

test('terminal history is bounded while active cards stay', async (t) => {
  const { events } = await load(t);
  for (let i = 0; i < 16; i += 1) {
    await events.emit('session:turnStarted', { sessionId: `done-${i}`, turnId: `t-${i}` });
    await events.emit('session:turnEnded', { sessionId: `done-${i}`, turnId: `t-${i}`, reason: 'completed' });
  }
  await events.emit('session:turnStarted', { sessionId: 'live', turnId: 'live-1' });
  await tick();
  const state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.some((card) => card.sessionId === 'live' && card.state === 'running'), true);
  assert.equal(state.sessionCards.filter((card) => card.kind).length <= 12, true);
  assert.equal(state.sessionCards.some((card) => card.sessionId === 'done-15' && card.kind === 'completed'), true);
});

test('session actions follow permission + desktop operations and only touch real cards', async (t) => {
  const { events, calls } = await load(t);
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  let state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: true, reply: true, stop: false });

  assert.deepEqual(await onPanelInvoke('pet.openSession', { sessionId: 's1' }), { ok: true });
  assert.deepEqual(calls.desktop.at(-1), { operation: 'session/open', args: ['s1'] });

  const openUnknown = await onPanelInvoke('pet.openSession', { sessionId: 's9' });
  assert.equal(openUnknown.ok, false);
  assert.equal(calls.desktop.length, 1);

  const reply = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '  继续检查  ' });
  assert.deepEqual(reply, { ok: true });
  const prompt = calls.desktop.at(-1);
  assert.equal(prompt.operation, 'agent/prompt');
  assert.equal(prompt.args.length, 1);
  assert.equal(prompt.args[0].sessionId, 's1');
  assert.equal(prompt.args[0].content, '继续检查');
  assert.match(prompt.args[0].messageId, UUID);

  const unknownReply = await onPanelInvoke('pet.replySession', { sessionId: 's9', text: 'hi' });
  assert.equal(unknownReply.ok, false);
  const emptyReply = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '   ' });
  assert.equal(emptyReply.ok, false);
  const unknownStop = await onPanelInvoke('pet.stopSession', { sessionId: 's9', turnId: 't9' });
  assert.equal(unknownStop.ok, false);

  // Stop stays off when the host does not list agent/abort.
  const stop = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(stop.ok, false);
  assert.equal(calls.desktop.some((call) => call.operation === 'agent/abort'), false);
});

test('failed or unconfirmed reply keeps the draft unqueued and returns an error', async (t) => {
  let mode = 'reject';
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return {};
      if (mode === 'reject') return { accepted: false };
      if (mode === 'throw') throw Object.assign(new Error('failed'), { code: 'INTERNAL' });
      if (mode === 'busy') throw Object.assign(new Error('session already has an active turn'), { errorCode: 'AGENT_BUSY', rpcCode: -32000 });
      return { accepted: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  const rejected = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '草稿一' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.queued, undefined);
  let state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].queued, undefined);

  mode = 'throw';
  const thrown = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '草稿二' });
  assert.equal(thrown.ok, false);
  const promptCalls = calls.desktop.filter((call) => call.operation === 'agent/prompt');
  assert.equal(promptCalls.length, 2);

  // Busy on an explicit user click queues exactly one in-memory message.
  mode = 'busy';
  const queued = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '排队目标' });
  assert.deepEqual(queued, { ok: true, queued: true });
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].queued, true);
  const promptBefore = calls.desktop.filter((call) => call.operation === 'agent/prompt').length;
  const duplicate = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '第二条' });
  assert.equal(duplicate.ok, false);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, promptBefore);

  // A normal completion delivers the queued message once.
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  const after = calls.desktop.filter((call) => call.operation === 'agent/prompt');
  assert.equal(after.length, promptBefore + 1);
  assert.equal(after.at(-1).args[0].sessionId, 's1');
  assert.equal(after.at(-1).args[0].content, '排队目标');
  assert.match(after.at(-1).args[0].messageId, UUID);
  state = await onPanelInvoke('pet.state');
  const card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.state, 'review');
  assert.equal(card.kind, 'completed');
  assert.equal(card.queued, undefined);
});

test('abnormal endings clear a queued message instead of continuing on their own', async (t) => {
  let mode = 'busy';
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return {};
      if (mode === 'busy') throw Object.assign(new Error('session already has an active turn'), { errorCode: 'AGENT_BUSY' });
      return { accepted: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '别自动发' }), { ok: true, queued: true });
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'aborted' });
  const prompts = calls.desktop.filter((call) => call.operation === 'agent/prompt');
  assert.equal(prompts.length, 1); // only the busy attempt, never an automatic resend
  let state = await onPanelInvoke('pet.state');
  let card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.state, 'idle');
  assert.equal(card.kind, 'aborted');
  assert.equal(card.queued, undefined);

  mode = 'busy';
  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't2' });
  await tick();
  await onPanelInvoke('pet.replySession', { sessionId: 's2', text: '失败不续' });
  await events.emit('session:turnEnded', { sessionId: 's2', turnId: 't2', reason: 'error' });
  const after = calls.desktop.filter((call) => call.operation === 'agent/prompt');
  assert.equal(after.length, 2);
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's2');
  assert.equal(card.state, 'failed');
  assert.equal(card.kind, 'failed');
  assert.equal(card.queued, undefined);
});

test('missing desktop.control keeps actions off and never invokes', async (t) => {
  const { events, calls } = await load(t, {
    permissions: ['session.observe', 'session.read.all'],
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  const state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: false, stop: false });
  assert.equal((await onPanelInvoke('pet.openSession', { sessionId: 's1' })).ok, false);
  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: 'hi' })).ok, false);
  assert.equal(calls.desktop.length, 0);
});

test('an operation missing from desktop.listOperations keeps its action off', async (t) => {
  const { events, calls } = await load(t, { operations: ['session/open'] });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  const state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: true, reply: false, stop: false });
  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: 'hi' })).ok, false);
  assert.equal(calls.desktop.length, 0);
});

test('object-shaped desktop operations enable open/reply/stop and stop uses the official agent/abort turn call', async (t) => {
  const operations = [
    { id: 'session/open', description: 'Open a durable session.', risk: 'write' },
    { id: 'agent/prompt', description: 'Send a prompt.', risk: 'write' },
    { id: 'agent/abort', description: 'Abort an active Agent turn.', risk: 'write' },
  ];
  const { events, calls } = await load(t, {
    operations,
    invoke: (input) => (input.operation === 'agent/abort' ? { ok: true } : { accepted: true }),
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  let state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: true, reply: true, stop: true });
  assert.deepEqual(await onPanelInvoke('pet.openSession', { sessionId: 's1' }), { ok: true });
  assert.deepEqual(await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' }), { ok: true });
  assert.deepEqual(calls.desktop.at(-1), {
    operation: 'agent/abort',
    args: [{ sessionId: 's1', turnId: 't1', scope: 'turn' }],
  });
  assert.equal(calls.desktop.some((call) => call.args?.[0]?.scope === 'all'), false);

  // Stopping never paints a terminal state before the host reports the ending.
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].state, 'running');
  assert.equal(state.sessionCards[0].kind, undefined);

  // An old turn cannot be stopped after a newer turn replaced its card.
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't2' });
  await tick();
  const before = calls.desktop.length;
  const old = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(old.ok, false);
  assert.equal(calls.desktop.length, before);

  // A terminal card cannot be stopped either.
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't2', reason: 'completed' });
  const ended = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't2' });
  assert.equal(ended.ok, false);
  assert.equal(calls.desktop.length, before);
});

test('listOperations also accepts an operations wrapper with object entries', async (t) => {
  const { events } = await load(t, {
    operations: async () => ({ operations: [{ id: 'agent/abort', risk: 'write' }] }),
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  const state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: false, stop: true });
  assert.equal((await onPanelInvoke('pet.openSession', { sessionId: 's1' })).ok, false);
});

test('stop rejects stale host answers, ignores a duplicate in-flight click, and closes when denied', async (t) => {
  let resolveAbort;
  let abortCalls = 0;
  let abortMode = 'deferred';
  const { events, calls } = await load(t, {
    operations: [{ id: 'agent/abort' }],
    invoke: (input) => {
      if (input.operation !== 'agent/abort') return { accepted: true };
      abortCalls += 1;
      if (abortMode === 'deferred') return new Promise((resolve) => { resolveAbort = resolve; });
      if (abortMode === 'stale') return { ok: false, aborted: false };
      if (abortMode === 'denied') throw Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' });
      return { ok: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  const first = onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  const duplicate = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(duplicate.ok, false);
  assert.equal(abortCalls, 1);
  resolveAbort({ ok: false, aborted: false });
  const stale = await first;
  assert.equal(stale.ok, false);

  abortMode = 'stale';
  const staleAgain = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(staleAgain.ok, false);
  let state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].state, 'running');
  assert.equal(abortCalls, 2);

  abortMode = 'denied';
  const denied = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(denied.ok, false);
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionActions.stop, false);
  const after = await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' });
  assert.equal(after.ok, false);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/abort').length, 3);
});

test('host permission denial closes the affected operation and never keeps invoking it', async (t) => {
  const counts = { open: 0, prompt: 0, abort: 0 };
  const { events } = await load(t, {
    operations: [{ id: 'session/open' }, { id: 'agent/prompt' }, { id: 'agent/abort' }],
    invoke: (input) => {
      if (input.operation === 'session/open') counts.open += 1;
      else if (input.operation === 'agent/prompt') counts.prompt += 1;
      else if (input.operation === 'agent/abort') counts.abort += 1;
      throw Object.assign(new Error('denied'), { errorCode: 'PERMISSION_DENIED' });
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  let state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: true, reply: true, stop: true });

  assert.equal((await onPanelInvoke('pet.openSession', { sessionId: 's1' })).ok, false);
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: true, stop: true });
  assert.equal((await onPanelInvoke('pet.openSession', { sessionId: 's1' })).ok, false);
  assert.equal(counts.open, 1);

  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: 'hi' })).ok, false);
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: false, stop: true });
  assert.equal(state.sessionCards[0].queued, undefined);
  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: 'hi' })).ok, false);
  assert.equal(counts.prompt, 1);

  assert.equal((await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' })).ok, false);
  state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: false, stop: false });
  assert.equal((await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' })).ok, false);
  assert.equal(counts.abort, 1);
});

test('listOperations permission denial closes every action instead of falling back', async (t) => {
  const { events, calls } = await load(t, {
    operations: async () => { throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }); },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  const state = await onPanelInvoke('pet.state');
  assert.deepEqual(state.sessionActions, { open: false, reply: false, stop: false });
  assert.equal((await onPanelInvoke('pet.openSession', { sessionId: 's1' })).ok, false);
  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: 'hi' })).ok, false);
  assert.equal((await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' })).ok, false);
  assert.equal(calls.desktop.length, 0);
});

test('only an explicit AGENT_BUSY queues; generic -32000 or vague active-turn errors fail instead', async (t) => {
  let mode = 'genericThrow';
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      if (mode === 'genericThrow') throw Object.assign(new Error('session already has an active turn'), { code: 'INTERNAL', rpcCode: -32000 });
      if (mode === 'genericResult') return { accepted: false, message: 'session has an active turn' };
      if (mode === 'busyResult') return { accepted: false, errorCode: 'AGENT_BUSY' };
      return { accepted: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();

  const genericThrow = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '一' });
  assert.equal(genericThrow.ok, false);
  assert.equal(genericThrow.queued, undefined);
  let state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].queued, undefined);
  assert.match(state.sessionCards[0].replyError, /[一-龥]/);
  assert.match(state.sessionCards[0].replyError, /[A-Za-z]/);

  mode = 'genericResult';
  const genericResult = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '二' });
  assert.equal(genericResult.ok, false);
  assert.equal(genericResult.queued, undefined);
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].queued, undefined);

  mode = 'busyResult';
  const queued = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '三' });
  assert.deepEqual(queued, { ok: true, queued: true });
  state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards[0].queued, true);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 3);
});

test('terminal cards never report a queued reply and still allow a manual reply', async (t) => {
  let mode = 'busy';
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      if (mode === 'busy') throw Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' });
      if (mode === 'reject') return { accepted: false };
      return { accepted: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });

  mode = 'busy';
  const busy = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '终态忙' });
  assert.equal(busy.ok, false);
  assert.equal(busy.queued, undefined);
  let state = await onPanelInvoke('pet.state');
  let card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.kind, 'completed');
  assert.equal(card.queued, undefined);
  assert.match(card.replyError, /[一-龥]/);
  assert.match(card.replyError, /[A-Za-z]/);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 1);

  mode = 'reject';
  const rejected = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '终态拒收' });
  assert.equal(rejected.ok, false);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 2);

  mode = 'accept';
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '手动重发' }), { ok: true });
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.replyError, undefined);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 3);
});

test('a busy reply that resolves after the turn ended is not queued forever', async (t) => {
  let rejectPrompt;
  let promptCalls = 0;
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      promptCalls += 1;
      return new Promise((_, reject) => {
        rejectPrompt = () => reject(Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' }));
      });
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  const pendingReply = onPanelInvoke('pet.replySession', { sessionId: 's1', text: '晚到的忙' });
  await tick();
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  rejectPrompt();
  const result = await pendingReply;
  assert.equal(result.ok, false);
  assert.equal(result.queued, undefined);
  assert.equal(promptCalls, 1);
  const state = await onPanelInvoke('pet.state');
  const card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.kind, 'completed');
  assert.equal(card.queued, undefined);
  assert.match(card.replyError, /[一-龥]/);
  assert.match(card.replyError, /[A-Za-z]/);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 1);
});

test('queued delivery succeeds only on accepted:true and surfaces rejection or failure in replyError', async (t) => {
  let mode = 'busy';
  let deliveries = 0;
  const { events, calls } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      if (mode === 'busy') throw Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' });
      deliveries += 1;
      if (mode === 'reject') return { accepted: false };
      if (mode === 'empty') return {};
      if (mode === 'throw') throw Object.assign(new Error('rejected'), { code: 'INTERNAL' });
      return { accepted: true };
    },
  });

  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '排队一' }), { ok: true, queued: true });
  mode = 'reject';
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  assert.equal(deliveries, 1);
  let state = await onPanelInvoke('pet.state');
  let card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.kind, 'completed');
  assert.equal(card.queued, undefined);
  assert.match(card.replyError, /[一-龥]/);
  assert.match(card.replyError, /[A-Za-z]/);

  mode = 'accept';
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '手动补发' }), { ok: true });
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.replyError, undefined);

  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't2' });
  await tick();
  mode = 'busy';
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's2', text: '排队二' }), { ok: true, queued: true });
  mode = 'empty';
  await events.emit('session:turnEnded', { sessionId: 's2', turnId: 't2', reason: 'completed' });
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's2');
  assert.equal(card.replyError !== undefined, true);
  assert.equal(deliveries, 3);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/prompt').length, 5);

  await events.emit('session:turnStarted', { sessionId: 's3', turnId: 't3' });
  await tick();
  mode = 'busy';
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's3', text: '排队三' }), { ok: true, queued: true });
  mode = 'throw';
  await events.emit('session:turnEnded', { sessionId: 's3', turnId: 't3', reason: 'completed' });
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's3');
  assert.match(card.replyError, /[一-龥]/);
  assert.match(card.replyError, /[A-Za-z]/);
  assert.equal(deliveries, 4);
});

test('manual stop and a new turn cancel a queued reply so no automatic continuation runs', async (t) => {
  let mode = 'busy';
  let promptCalls = 0;
  const { events, calls } = await load(t, {
    operations: [{ id: 'agent/prompt' }, { id: 'agent/abort' }],
    invoke: (input) => {
      if (input.operation === 'agent/abort') return { ok: true };
      if (input.operation !== 'agent/prompt') return { accepted: true };
      promptCalls += 1;
      if (mode === 'busy') throw Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' });
      return { accepted: true };
    },
  });

  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '停止前排队' }), { ok: true, queued: true });
  assert.equal(promptCalls, 1);
  assert.deepEqual(await onPanelInvoke('pet.stopSession', { sessionId: 's1', turnId: 't1' }), { ok: true });
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  assert.equal(promptCalls, 1, 'a manually stopped turn must not continue from the queue');
  let state = await onPanelInvoke('pet.state');
  let card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(card.kind, 'completed');
  assert.equal(card.queued, undefined);

  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't2' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's2', text: '新轮前排队' }), { ok: true, queued: true });
  assert.equal(promptCalls, 2);
  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't3' });
  await tick();
  await events.emit('session:turnEnded', { sessionId: 's2', turnId: 't2', reason: 'completed' });
  assert.equal(promptCalls, 2, 'a superseded turn must not deliver its old queued reply');
  state = await onPanelInvoke('pet.state');
  card = state.sessionCards.find((item) => item.sessionId === 's2');
  assert.equal(card.turnId, 't3');
  assert.equal(card.queued, undefined);
  assert.equal(calls.desktop.filter((call) => call.operation === 'agent/abort').length, 1);
});

test('a permission denial during queued delivery closes reply and keeps a bilingual replyError', async (t) => {
  let calls = 0;
  const { events } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' });
      throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '排队后拒绝' }), { ok: true, queued: true });
  await events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  const state = await onPanelInvoke('pet.state');
  const card = state.sessionCards.find((item) => item.sessionId === 's1');
  assert.equal(state.sessionActions.reply, false);
  assert.match(card.replyError, /[一-龥]/);
  assert.match(card.replyError, /[A-Za-z]/);
  assert.equal((await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '再试' })).ok, false);
  assert.equal(calls, 2);
});

test('terminal pruning evicts the earliest finished card, never a long turn that started first', async (t) => {
  const { events } = await load(t);
  await events.emit('session:turnStarted', { sessionId: 'long', turnId: 'long-1' });
  await tick();
  for (let i = 0; i < 12; i += 1) {
    await events.emit('session:turnStarted', { sessionId: `short-${i}`, turnId: `t-${i}` });
    await events.emit('session:turnEnded', { sessionId: `short-${i}`, turnId: `t-${i}`, reason: 'completed' });
  }
  await events.emit('session:turnStarted', { sessionId: 'live', turnId: 'live-1' });
  let state = await onPanelInvoke('pet.state');
  assert.equal(state.sessionCards.filter((card) => card.kind).length, 12);

  // The long turn started first but finishes last, so it must be kept and the
  // earliest-finished short turn is the one evicted.
  await events.emit('session:turnEnded', { sessionId: 'long', turnId: 'long-1', reason: 'completed' });
  state = await onPanelInvoke('pet.state');
  const terminals = state.sessionCards.filter((card) => card.kind);
  assert.equal(terminals.length, 12);
  assert.equal(terminals.some((card) => card.sessionId === 'long' && card.kind === 'completed'), true);
  assert.equal(terminals.some((card) => card.sessionId === 'short-11'), true);
  assert.equal(terminals.some((card) => card.sessionId === 'short-0'), false);
  assert.equal(state.sessionCards.some((card) => card.sessionId === 'live' && card.state === 'running'), true);
});

test('a queued delivery holds the per-session send mutex until it settles without blocking other sessions', async (t) => {
  let release;
  let promptCalls = 0;
  let s1Mode = 'busy';
  const { events } = await load(t, {
    invoke: (input) => {
      if (input.operation !== 'agent/prompt') return { accepted: true };
      promptCalls += 1;
      const sessionId = input.args[0].sessionId;
      if (sessionId === 's1' && s1Mode === 'busy') {
        throw Object.assign(new Error('session already has an active turn'), { code: 'AGENT_BUSY' });
      }
      if (sessionId === 's1' && s1Mode === 'deferred') {
        s1Mode = 'accepted';
        return new Promise((resolve) => { release = () => resolve({ accepted: true }); });
      }
      return { accepted: true };
    },
  });
  await events.emit('session:turnStarted', { sessionId: 's1', turnId: 't1' });
  await events.emit('session:turnStarted', { sessionId: 's2', turnId: 't2' });
  await tick();
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '排队等结束' }), { ok: true, queued: true });

  s1Mode = 'deferred';
  const ending = events.emit('session:turnEnded', { sessionId: 's1', turnId: 't1', reason: 'completed' });
  await tick();
  assert.equal(promptCalls, 2); // busy attempt + queued delivery in flight

  // The queued delivery is still in flight: a manual reply for the same session
  // must be rejected instead of invoking a second concurrent prompt.
  const duplicate = await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '并发补发' });
  assert.equal(duplicate.ok, false);
  assert.equal(promptCalls, 2);

  // Another session is not blocked by s1's in-flight delivery.
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's2', text: '别的会话' }), { ok: true });
  assert.equal(promptCalls, 3);

  release();
  await ending;
  assert.deepEqual(await onPanelInvoke('pet.replySession', { sessionId: 's1', text: '结束后补发' }), { ok: true });
  assert.equal(promptCalls, 4);
});

test('native navigation exposes fixed commands and ignores caller-supplied routes', async (t) => {
  const {calls} = await load(t, { operations: ['pi-pets/newTask', {id:'pi-pets/settings'}], invoke: async () => ({ok:true}) });
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:true,settings:true});
  for (const channel of ['pet.newTask','pet.openSettings']) {
    assert.deepEqual(await onPanelInvoke(channel,{args:['other'],operation:'agent/abort'}), {ok:true});
  }
  assert.deepEqual(calls.desktop,[{operation:'pi-pets/newTask',args:[]},{operation:'pi-pets/settings',args:[]}]);
});

test('unadapted host never fabricates new tasks or settings windows', async (t) => {
  const {calls} = await load(t,{operations:['session/create','session/open']});
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:false,settings:false});
  assert.equal((await onPanelInvoke('pet.newTask')).ok,false);
  assert.equal((await onPanelInvoke('pet.openSettings')).ok,false);
  assert.deepEqual(calls.desktop,[]);
});

test('a denied navigation disappears without disabling other actions', async (t) => {
  await load(t,{operations:['pi-pets/newTask','pi-pets/settings'],invoke:async()=>{throw Object.assign(Error('denied'), {code:'PERMISSION_DENIED'})}});
  assert.equal((await onPanelInvoke('pet.newTask')).ok,false);
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:false,settings:true});
});

test('Pi Pets prefers the standard ui/newTask when the host declares it and skips the legacy newTask', async (t) => {
  const {calls} = await load(t, {
    operations: ['ui/newTask', {id:'pi-pets/newTask'}, 'pi-pets/settings'],
    invoke: async () => ({ok:true}),
  });
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:true,settings:true});
  assert.deepEqual(await onPanelInvoke('pet.newTask',{args:['other'],operation:'agent/abort'}), {ok:true});
  assert.deepEqual(calls.desktop,[{operation:'ui/newTask',args:[]}]);
  assert.deepEqual(await onPanelInvoke('pet.openSettings'), {ok:true});
  assert.deepEqual(calls.desktop.slice(1),[{operation:'pi-pets/settings',args:[]}]);
});

test('ui/newTask alone enables the pencil without the legacy newTask', async (t) => {
  const {calls} = await load(t, {operations:['ui/newTask','pi-pets/settings'],invoke:async () => ({ok:true})});
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:true,settings:true});
  assert.deepEqual(await onPanelInvoke('pet.newTask'), {ok:true});
  assert.deepEqual(calls.desktop,[{operation:'ui/newTask',args:[]}]);
});

for (const mode of ['okFalse','throw']) {
  test(`a failing ui/newTask (${mode}) never retries another new task, settings or a prompt`, async (t) => {
    const {calls} = await load(t, {
      operations:['ui/newTask','pi-pets/newTask','pi-pets/settings','agent/prompt'],
      invoke: async () => {
        if (mode === 'throw') throw new Error('host refused');
        return {ok:false};
      },
    });
    const result = await onPanelInvoke('pet.newTask');
    assert.equal(result.ok,false);
    assert.equal(result.error, mode === 'throw' ? 'Navigation failed' : 'Navigation not accepted');
    assert.deepEqual(calls.desktop,[{operation:'ui/newTask',args:[]}]);
  });
}

test('a denied ui/newTask closes new task for both aliases and keeps settings available', async (t) => {
  const {calls} = await load(t, {
    operations:['ui/newTask','pi-pets/newTask','pi-pets/settings'],
    invoke: async () => { throw Object.assign(Error('denied'), {code:'PERMISSION_DENIED'}); },
  });
  assert.equal((await onPanelInvoke('pet.newTask')).ok,false);
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:false,settings:true});
  assert.equal((await onPanelInvoke('pet.newTask')).ok,false);
  assert.deepEqual(calls.desktop,[{operation:'ui/newTask',args:[]}]);
});

test('hosts without desktop.listOperations never receive ui/newTask', async (t) => {
  const {calls} = await load(t, {operations:null});
  assert.deepEqual((await onPanelInvoke('pet.state')).navigation,{newTask:false,settings:false});
  assert.equal((await onPanelInvoke('pet.newTask')).ok,false);
  assert.deepEqual(calls.desktop,[]);
});

test('a click that lands before listOperations resolves waits for it and sends ui/newTask once', async () => {
  const { createSessionCards } = require('../package/lib/session-cards.cjs');
  let release;
  const calls = [];
  const pi = {
    plugin: { getManifest: () => ({ permissions: ['desktop.control'] }) },
    desktop: {
      listOperations: () => new Promise((resolve) => { release = () => resolve(['ui/newTask','pi-pets/newTask']); }),
      invoke: async (input) => { calls.push(input); return {ok:true}; },
    },
  };
  const cards = createSessionCards(pi);
  const pending = cards.newTask();
  await tick();
  assert.equal(calls.length, 0);
  release();
  assert.deepEqual(await pending, {ok:true});
  assert.deepEqual(calls,[{operation:'ui/newTask',args:[]}]);
});
