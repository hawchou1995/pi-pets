'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTasks } = require('../package/lib/tasks.cjs');
const { createSessionCards } = require('../package/lib/session-cards.cjs');

const pause = (ms = 1300) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeout = 4000, step = 5 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await pause(step);
  }
  return predicate();
}

function taskRow(id, details, { name = 'Task', status = 'success' } = {}) {
  return { id, role: 'assistant', content: '', tool: { name, callId: `call-${id}`, status, result: { details } } };
}

// Real PID TaskList payload (packages/agent-runtime/src/runtime.ts: TaskList details):
// { reportPending, delegations: [{ delegationId, agent, status, ... }], resumable: [...] }
function taskListRow(id, delegations) {
  return {
    id,
    role: 'tool',
    content: '',
    tool: { name: 'TaskList', callId: `call-${id}`, status: 'success', result: { details: { reportPending: true, delegations } } },
  };
}

const userRow = (id, content = 'raw prompt') => ({ id, role: 'user', content });

function fakeHost({
  permissions = ['session.observe', 'session.read.all', 'desktop.control'],
  operations = ['session/open', 'agent/prompt', 'agent/abort', 'pi-pets/progress'],
  title = '同名会话',
  readMessages = () => [],
  progress = null,
} = {}) {
  const listeners = new Map();
  const calls = { get: [], listMessages: [], desktop: [] };
  const events = {
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    off(name, handler) {
      listeners.get(name)?.delete(handler);
    },
    async emit(name, payload) {
      await Promise.all([...((listeners.get(name)) ?? [])].map((handler) => handler(payload)));
    },
    listenerCount() {
      return [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
    },
  };
  const pi = {
    events,
    plugin: { getManifest: () => ({ permissions }) },
    session: {
      get: async (input) => {
        calls.get.push(input);
        return { sessionId: input.sessionId, title };
      },
      listMessages: async (input) => {
        calls.listMessages.push(input);
        const page = readMessages(input);
        return Array.isArray(page) ? { items: page } : page;
      },
    },
  };
  if (operations !== null) {
    pi.desktop = {
      invoke: async (input) => {
        calls.desktop.push(input);
        if (input.operation === 'pi-pets/progress') {
          return progress ? progress(input.args?.[0], input) : { ok: false };
        }
        return { ok: true, accepted: true, aborted: true };
      },
      listOperations: async () => operations,
    };
  }
  return { pi, events, calls };
}

test('host progress contract drives 3 -> main turn ended -> 6 -> 5 -> 0 with same-title isolation', async () => {
  const state = {
    a: { runningSubagents: 3, todoProgress: { completed: 3, total: 5 } },
    b: { runningSubagents: 1, todoProgress: { completed: 0, total: 2 } },
    c: { runningSubagents: 0, todoProgress: null },
  };
  const { pi, events, calls } = fakeHost({
    progress: (sessionId) => ({ ...(state[sessionId] || {}) }),
    readMessages: () => [],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  const card = (sessionId) => cards.snapshot().find((entry) => entry.sessionId === sessionId);

  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 'ta' });
  await events.emit('session:turnStarted', { sessionId: 'b', turnId: 'tb' });
  await events.emit('session:turnStarted', { sessionId: 'c', turnId: 'tc' });
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 'ta', messageId: 'a1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'b', turnId: 'tb', messageId: 'b1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'c', turnId: 'tc', messageId: 'c1' });

  assert.equal(await waitFor(() => card('a')?.runningSubagents === 3 && card('a')?.todoProgress?.total === 5), true);
  assert.deepEqual(card('a').todoProgress, { completed: 3, total: 5 });
  assert.equal(card('b').runningSubagents, 1);
  assert.deepEqual(card('b').todoProgress, { completed: 0, total: 2 });
  assert.equal(card('c').runningSubagents, 0);
  assert.equal('todoProgress' in card('c'), false);
  const firstCall = calls.desktop.find((call) => call.operation === 'pi-pets/progress');
  assert.deepEqual(firstCall.args, ['a']);

  // Main turn ends while helpers keep running: the card stays terminal, keeps the count and
  // never offers the main-turn stop action again.
  await events.emit('session:turnEnded', { sessionId: 'a', turnId: 'ta', reason: 'completed' });
  assert.equal(card('a').kind, 'completed');
  assert.equal(card('a').runningSubagents, 3);
  const stopResult = await cards.stop('a', 'ta');
  assert.equal(stopResult.ok, false);
  assert.equal(calls.desktop.some((call) => call.operation === 'agent/abort'), false);

  state.a = { runningSubagents: 6, todoProgress: { completed: 3, total: 5 } };
  assert.equal(await waitFor(() => card('a').runningSubagents === 6), true);
  assert.equal(card('a').kind, 'completed');
  assert.deepEqual(card('a').todoProgress, { completed: 3, total: 5 });
  assert.equal(card('b').runningSubagents, 1);

  state.a = { runningSubagents: 5, todoProgress: { completed: 4, total: 5 } };
  assert.equal(await waitFor(() => card('a').runningSubagents === 5), true);
  assert.deepEqual(card('a').todoProgress, { completed: 4, total: 5 });

  state.a = { runningSubagents: 0, todoProgress: null };
  assert.equal(await waitFor(() => card('a').runningSubagents === 0 && !('todoProgress' in card('a'))), true);
  assert.equal(card('a').kind, 'completed');
  assert.equal(card('b').runningSubagents, 1);
  assert.deepEqual(card('b').todoProgress, { completed: 0, total: 2 });

  // Once authoritatively cleared, polling for that finished session stops.
  await pause(40);
  const settled = calls.desktop.length;
  await pause(80);
  assert.equal(calls.desktop.length, settled);
  await stop();
});

test('authoritative zero clears tracked receipts so an old running row cannot come back', async () => {
  const transcriptA = [
    taskRow('old-task', { delegationId: 'old-1', agent: 'fixer', status: 'running', startedAt: 1 }),
    userRow('a1'),
  ];
  let aProgress = {};
  const { pi, events } = fakeHost({
    progress: (sessionId) => (sessionId === 'a' ? { ...aProgress } : {}),
    readMessages: (input) => (input.sessionId === 'a' ? transcriptA : []),
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 'a');

  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 't1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 't1', messageId: 'a1' });
  // Field omitted: fallback structured receipt sees the running Task row.
  assert.equal(await waitFor(() => card()?.runningSubagents === 1), true);

  // Host now authoritatively reports zero.
  aProgress = { runningSubagents: 0 };
  assert.equal(await waitFor(() => card().runningSubagents === 0), true);

  // Host omits the field again (unavailable): the cleared old row must not resurrect the count,
  // even when a new turn re-reads the same old transcript page.
  aProgress = {};
  await events.emit('session:turnEnded', { sessionId: 'a', turnId: 't1', reason: 'completed' });
  const transcriptA2 = [
    taskRow('old-task-again', { delegationId: 'old-1', agent: 'fixer', status: 'running', startedAt: 1 }),
    userRow('a2'),
    userRow('a1'),
  ];
  transcriptA.splice(0, transcriptA.length, ...transcriptA2);
  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 't2' });
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 't2', messageId: 'a2' });
  await pause(60);
  assert.equal(card().runningSubagents, 0);
  await stop();
});

test('pi-pets/progress is only called when listOperations declares it and both permissions exist', async () => {
  const scenarios = [
    { permissions: ['session.observe', 'session.read.all', 'desktop.control'], operations: ['session/open'] },
    { permissions: ['session.observe', 'session.read.all'], operations: ['pi-pets/progress'] },
    { permissions: ['session.observe', 'session.read.all', 'desktop.control'], operations: null },
  ];
  for (const scenario of scenarios) {
    let progressCalls = 0;
    const transcript = [
      taskRow('t1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 }),
      userRow('a1'),
    ];
    const { pi, events, calls } = fakeHost({
      ...scenario,
      progress: () => { progressCalls += 1; return { runningSubagents: 4 }; },
      readMessages: () => transcript,
    });
    const cards = createSessionCards(pi, { now: () => 100000 });
    const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
    await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
    await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });
    const card = () => cards.snapshot().find((entry) => entry.sessionId === 's');
    if (scenario.permissions.includes('session.read.all')) {
      assert.equal(await waitFor(() => card()?.runningSubagents === 1), true);
    } else {
      await pause(40);
      assert.equal(card().runningSubagents, undefined);
    }
    assert.equal(progressCalls, 0);
    assert.equal(calls.desktop.some((call) => call.operation === 'pi-pets/progress'), false);
    await stop();
  }
});

test('per-session host progress keeps at most one request in flight', async () => {
  const inflight = { a: 0, b: 0 };
  const peak = { a: 0, b: 0 };
  const { pi, events } = fakeHost({
    progress: async (sessionId) => {
      inflight[sessionId] = (inflight[sessionId] || 0) + 1;
      peak[sessionId] = Math.max(peak[sessionId] || 0, inflight[sessionId]);
      await pause(25);
      inflight[sessionId] -= 1;
      return { runningSubagents: sessionId === 'a' ? 2 : 1, todoProgress: null };
    },
    readMessages: () => [],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 'ta' });
  await events.emit('session:turnStarted', { sessionId: 'b', turnId: 'tb' });
  await pause(180);
  assert.equal(peak.a, 1);
  assert.equal(peak.b, 1);
  const card = (sessionId) => cards.snapshot().find((entry) => entry.sessionId === sessionId);
  assert.equal(card('a').runningSubagents, 2);
  assert.equal(card('b').runningSubagents, 1);
  await stop();
});

test('aggregate TaskList delegations reveal every running helper (3 -> 6) and never announce old ones', async () => {
  const transcript = [
    taskListRow('list', [
      { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 },
      { delegationId: 'd-2', agent: 'fixer', status: 'running', startedAt: 2 },
      { delegationId: 'd-3', agent: 'fixer', status: 'running', startedAt: 3 },
      { delegationId: 'd-4', agent: 'fixer', status: 'running', startedAt: 4 },
      { delegationId: 'd-5', agent: 'fixer', status: 'running', startedAt: 5 },
      { delegationId: 'd-6', agent: 'fixer', status: 'running', startedAt: 6 },
      { delegationId: 'd-old', agent: 'fixer', status: 'completed', startedAt: 0, completedAt: 9 },
    ]),
    taskRow('t1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 }),
    taskRow('t2', { delegationId: 'd-2', agent: 'fixer', status: 'running', startedAt: 2 }),
    taskRow('t3', { delegationId: 'd-3', agent: 'fixer', status: 'running', startedAt: 3 }),
    taskRow('bash', { delegationId: 'bash-1', agent: 'fixer', status: 'running' }, { name: 'Bash' }),
    userRow('a1'),
  ];
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    operations: null,
    readMessages: () => transcript,
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 's');
  assert.equal(await waitFor(() => card()?.runningSubagents === 6), true);
  // Same two-line card body contract as tasks.test.cjs:843-846: start line plus its own count.
  assert.equal(card().text, '已开始\n6 个子代理运行中');
  assert.equal(card().textEn, 'started\n6 subagents running');
  assert.equal(/已完成|d-old|Bash/.test(card().text), false);
  await stop();
});

test('post-turn refresh completes late helpers 3 -> 6 -> 5 -> 0 without touching a same-title session', async () => {
  const transcripts = {
    a: [
      taskRow('a1-row', { delegationId: 'a-d1', agent: 'fixer', status: 'running', startedAt: 1 }),
      taskRow('a2-row', { delegationId: 'a-d2', agent: 'fixer', status: 'running', startedAt: 2 }),
      taskRow('a3-row', { delegationId: 'a-d3', agent: 'fixer', status: 'running', startedAt: 3 }),
      taskRow('a-bash', { delegationId: 'a-bash-d', agent: 'fixer', status: 'running' }, { name: 'Bash' }),
      userRow('a-anchor'),
    ],
    b: [
      taskRow('b1-row', { delegationId: 'b-d1', agent: 'fixer', status: 'running', startedAt: 1 }),
      userRow('b-anchor'),
    ],
  };
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '同名会话',
    readMessages: (input) => transcripts[input.sessionId] || [],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  const card = (sessionId) => cards.snapshot().find((entry) => entry.sessionId === sessionId);

  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 'ta' });
  await events.emit('session:turnStarted', { sessionId: 'b', turnId: 'tb' });
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 'ta', messageId: 'a-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'b', turnId: 'tb', messageId: 'b-anchor' });
  assert.equal(await waitFor(() => card('a')?.runningSubagents === 3 && card('b')?.runningSubagents === 1), true);

  // Main turn ends with three helpers still running; the post-turn refresh keeps watching.
  await events.emit('session:turnEnded', { sessionId: 'a', turnId: 'ta', reason: 'completed' });
  assert.equal(card('a').kind, 'completed');
  assert.equal(card('a').runningSubagents, 3);

  // Three more Task rows land after the main turn ended (late helpers).
  transcripts.a = [
    taskRow('a6-row', { delegationId: 'a-d6', agent: 'fixer', status: 'running', startedAt: 6 }),
    taskRow('a5-row', { delegationId: 'a-d5', agent: 'fixer', status: 'running', startedAt: 5 }),
    taskRow('a4-row', { delegationId: 'a-d4', agent: 'fixer', status: 'running', startedAt: 4 }),
    ...transcripts.a,
  ];
  assert.equal(await waitFor(() => card('a').runningSubagents === 6), true);
  assert.equal(card('a').kind, 'completed');
  assert.equal(card('b').runningSubagents, 1);

  // One settles, then the rest: the count steps down to zero and polling stops.
  transcripts.a = [
    taskRow('a6-row', { delegationId: 'a-d6', agent: 'fixer', status: 'completed', startedAt: 6, completedAt: 20 }),
    ...transcripts.a.slice(1),
  ];
  assert.equal(await waitFor(() => card('a').runningSubagents === 5), true);
  transcripts.a = transcripts.a.map((row) => {
    if (row.role === 'assistant' && row.tool?.name === 'Task' && row.tool.result.details.delegationId !== 'a-d6') {
      return taskRow(row.id, { ...row.tool.result.details, status: 'completed', completedAt: 21 });
    }
    return row;
  });
  assert.equal(await waitFor(() => card('a').runningSubagents === 0), true);
  assert.equal(card('a').kind, 'completed');
  assert.equal(card('b').runningSubagents, 1);

  await pause(40);
  const reads = calls.listMessages.length;
  await pause(80);
  assert.equal(calls.listMessages.length, reads);
  await stop();
});

test('a turn that ends while an old host progress request is in flight still receives the late 6 helpers once', async () => {
  let calls = 0;
  let releaseSecond;
  let state = { runningSubagents: 0 };
  const { pi, events, calls: log } = fakeHost({
    progress: () => {
      calls += 1;
      if (calls === 1) return { ...state };
      if (calls === 2) {
        const stale = { ...state }; // captured while the host still reports 0
        return new Promise((resolve) => { releaseSecond = () => resolve(stale); });
      }
      return { ...state };
    },
    readMessages: () => [],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 'a');

  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 't1' });
  assert.equal(await waitFor(() => card()?.runningSubagents === 0), true);
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 't1', messageId: 'a1' });
  assert.equal(await waitFor(() => typeof releaseSecond === 'function'), true);

  // Helpers arrive late, and the main turn ends while the older request (stale 0) is in flight.
  state = { runningSubagents: 6, todoProgress: { completed: 3, total: 5 } };
  await events.emit('session:turnEnded', { sessionId: 'a', turnId: 't1', reason: 'completed' });
  assert.equal(card().kind, 'completed');
  assert.equal(calls, 2); // no concurrent request while the older one is in flight
  releaseSecond();
  assert.equal(await waitFor(() => card()?.runningSubagents === 6), true);
  assert.deepEqual(card().todoProgress, { completed: 3, total: 5 });
  assert.equal(card().kind, 'completed');
  assert.equal((await cards.stop('a', 't1')).ok, false);

  // The authoritative clear still ends all polling for this session.
  state = { runningSubagents: 0, todoProgress: null };
  assert.equal(await waitFor(() => card().runningSubagents === 0 && !('todoProgress' in card())), true);
  await pause(40);
  const settled = log.desktop.length;
  await pause(80);
  assert.equal(log.desktop.length, settled);
  await stop();
});

test('a denied session does not disable host progress for another session', async () => {
  const perSession = { denied: 0, ok: 0 };
  const { pi, events } = fakeHost({
    progress: (sessionId) => {
      perSession[sessionId] += 1;
      if (sessionId === 'denied') {
        throw Object.assign(Error('outside this plugin\'s activation scope'), { code: 'PERMISSION_DENIED' });
      }
      return { runningSubagents: 2, todoProgress: { completed: 1, total: 2 } };
    },
    readMessages: () => [],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => 100000 });
  const card = (sessionId) => cards.snapshot().find((entry) => entry.sessionId === sessionId);

  await events.emit('session:turnStarted', { sessionId: 'denied', turnId: 'td' });
  await events.emit('session:turnStarted', { sessionId: 'ok', turnId: 'to' });
  assert.equal(await waitFor(() => card('ok')?.runningSubagents === 2 && card('ok')?.todoProgress?.total === 2), true);
  // Without host progress the card keeps its structured-receipt fallback: zero running here.
  assert.equal(card('denied').runningSubagents, 0);
  assert.equal(perSession.denied, 1);
  // A later anchor for the denied session never retries it; the readable session keeps its data.
  await events.emit('session:userMessagePersisted', { sessionId: 'denied', turnId: 'td', messageId: 'd1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'ok', turnId: 'to', messageId: 'o1' });
  await pause(40);
  assert.equal(perSession.denied, 1);
  assert.equal(card('ok').runningSubagents, 2);
  assert.deepEqual(card('ok').todoProgress, { completed: 1, total: 2 });
  await stop();
});
