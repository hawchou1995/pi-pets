'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTasks } = require('../package/lib/tasks.cjs');
const { createSessionCards } = require('../package/lib/session-cards.cjs');

// The tracker is loaded lazily so the regression red run reports the missing
// behaviour test by test instead of aborting the whole file at require time.
function todoModule() {
  return require('../package/lib/todo-progress.cjs');
}

const pause = (ms = 1300) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeout = 4000, step = 5 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await pause(step);
  }
  return predicate();
}

function fakeHost({ permissions = [], readMessages = () => [], title = '', listMessages = true } = {}) {
  const listeners = new Map();
  const subscribed = [];
  const calls = { get: [], listMessages: [] };
  const events = {
    on(name, handler) {
      subscribed.push(name);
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
    },
  };
  if (listMessages) {
    pi.session.listMessages = async (input) => {
      calls.listMessages.push(input);
      const page = await readMessages(input);
      return Array.isArray(page) ? { items: page } : page;
    };
  }
  return { pi, events, calls, subscribed };
}

// Real PID 0.25.1 plugin.session.listMessages shape (plugin_sessions.rs
// plugin_message): a role "tool" row whose `tool.result.details` is the
// host-core TodoWrite commit payload { text, revision, summary, warnings }.
function todoTodos(prefix, { completed, total, inProgress = 0, cancelled = 0, pending = 0 }) {
  const items = [];
  for (let i = 0; i < completed; i += 1) items.push({ content: `${prefix}-done-${i}`, status: 'completed', priority: 'medium' });
  for (let i = 0; i < inProgress; i += 1) items.push({ content: `${prefix}-active-${i}`, status: 'in_progress', priority: 'high' });
  for (let i = 0; i < cancelled; i += 1) items.push({ content: `${prefix}-cancelled-${i}`, status: 'cancelled', priority: 'low' });
  const rest = Math.max(0, total - completed - inProgress);
  for (let i = 0; i < rest + pending; i += 1) items.push({ content: `${prefix}-pending-${i}`, status: 'pending', priority: 'medium' });
  return items;
}

function todoRow(id, {
  revision,
  completed = 0,
  total = 0,
  inProgress = 0,
  cancelled = 0,
  status = 'success',
  name = 'TodoWrite',
  origin = 'desktop',
  isError = false,
  createdAt = '2026-12-22T06:00:00.000Z',
  details = true,
  result = true,
  todos,
} = {}) {
  const summary = { completed, total, inProgress, cancelled };
  const text = `Checklist updated: ${completed}/${total} completed${cancelled ? `, ${cancelled} cancelled` : ''}`;
  const payload = details === true
    ? { text, revision, summary, warnings: [] }
    : details;
  const resultValue = result === true
    ? { content: [{ type: 'text', text: JSON.stringify(payload) }], details: payload, isError }
    : result;
  const args = { todos: todos ?? todoTodos(id, { completed, total, inProgress, cancelled }) };
  return {
    id,
    role: 'tool',
    content: JSON.stringify(resultValue),
    createdAt,
    origin,
    tool: {
      name,
      callId: `call-${id}`,
      status,
      args,
      result: resultValue,
    },
  };
}

const userRow = (id, content = 'raw prompt') => ({ id, role: 'user', content });
const assistantRow = (id, content = 'working') => ({ id, role: 'assistant', content });

// ---------------------------------------------------------------------------
// Pure tracker semantics against the host's own counting rules.
// ---------------------------------------------------------------------------

test('todo tracker counts completed over the host denominator (cancelled excluded) and covers 0/N and N/N', () => {
  const { createTodoProgress } = todoModule();
  const tracker = createTodoProgress();

  // Real screenshot case: 6 stored items, 3 completed, 1 in_progress, 1 pending, 1 cancelled -> 3/5.
  tracker.ingest('s', [todoRow('t1', { revision: 1, completed: 3, total: 5, inProgress: 1, cancelled: 1 })]);
  assert.deepEqual(tracker.progress('s'), { completed: 3, total: 5 });

  tracker.ingest('s', [todoRow('t2', { revision: 2, completed: 0, total: 4, inProgress: 1 })]);
  assert.deepEqual(tracker.progress('s'), { completed: 0, total: 4 });

  tracker.ingest('s', [todoRow('t3', { revision: 3, completed: 4, total: 4 })]);
  assert.deepEqual(tracker.progress('s'), { completed: 4, total: 4 });
});

test('todo tracker follows whole-list replacement and clearing, and a cleared list stays cleared', () => {
  const { createTodoProgress } = todoModule();
  const tracker = createTodoProgress();

  tracker.ingest('s', [todoRow('r1', { revision: 1, completed: 3, total: 5, inProgress: 1, cancelled: 1 })]);
  assert.deepEqual(tracker.progress('s'), { completed: 3, total: 5 });

  tracker.ingest('s', [todoRow('r2', { revision: 2, completed: 1, total: 2 })]);
  assert.deepEqual(tracker.progress('s'), { completed: 1, total: 2 });

  // Empty list still commits and advances the host revision.
  tracker.ingest('s', [todoRow('r3', { revision: 3, completed: 0, total: 0, details: { text: 'Checklist updated: 0/0 completed', revision: 3, summary: { completed: 0, total: 0, inProgress: 0, cancelled: 0 }, warnings: [] }, todos: [] })]);
  assert.equal(tracker.progress('s'), null);
  assert.equal(tracker.known('s'), true);

  // A stale earlier receipt arriving after the clear must not resurrect the old list.
  tracker.ingest('s', [todoRow('r2-again', { revision: 2, completed: 1, total: 2 })]);
  assert.equal(tracker.progress('s'), null);
});

test('todo tracker never reports 0/0: empty and all-cancelled lists have no progress', () => {
  const { createTodoProgress } = todoModule();
  const tracker = createTodoProgress();
  assert.equal(tracker.progress('never-written'), null);

  tracker.ingest('all-cancelled', [todoRow('c1', { revision: 1, completed: 0, total: 0, cancelled: 3 })]);
  assert.equal(tracker.progress('all-cancelled'), null);
  assert.equal(tracker.known('all-cancelled'), true);

  tracker.ingest('all-cancelled', [todoRow('c2', { revision: 2, completed: 0, total: 0, cancelled: 1 })]);
  assert.equal(tracker.progress('all-cancelled'), null);
});

test('todo tracker only accepts host-committed desktop TodoWrite rows, never refusals, prose, or other tools', () => {
  const { createTodoProgress } = todoModule();
  const tracker = createTodoProgress();

  const rejected = [
    // Refused write (Plan mode, stale turn, invalid payload): error status, nothing committed.
    todoRow('refused', { revision: 7, completed: 3, total: 5, status: 'error', isError: true }),
    todoRow('refused-no-status', { revision: 7, completed: 3, total: 5, isError: true }),
    // A running row is not a committed snapshot (host persists tool rows only on tool_end).
    todoRow('running', { revision: 7, completed: 3, total: 5, status: 'running' }),
    // Imported transcripts keep their own TodoWrite rows; the desktop checklist never owned them.
    todoRow('imported', { revision: 7, completed: 3, total: 5, origin: 'external' }),
    // No host commit payload / revision: an older or foreign host, or plain args only.
    todoRow('no-details', { revision: 7, completed: 3, total: 5, details: null }),
    todoRow('no-summary', { revision: 7, completed: 3, total: 5, details: { revision: 7 } }),
    todoRow('revision-zero', { revision: 0, completed: 3, total: 5 }),
    todoRow('revision-string', { revision: '7', completed: 3, total: 5 }),
    todoRow('bad-count', { revision: 7, completed: 6, total: 5 }),
    todoRow('fractional', { revision: 7, completed: 1.5, total: 5 }),
    todoRow('other-tool', { revision: 7, completed: 3, total: 5, name: 'Bash' }),
  ];
  tracker.ingest('s', rejected);
  assert.equal(tracker.progress('s'), null);
  assert.equal(tracker.known('s'), false);

  // Free text that mimics the TodoWrite receipt is never inspected.
  tracker.ingest('s', [{ id: 'assistant-prose', role: 'assistant', content: 'Checklist updated: 3/5 completed; TodoWrite {"todos":[]}' }]);
  // Args without the host result are not evidence either.
  tracker.ingest('s', [{ id: 'args-only', role: 'tool', toolName: 'TodoWrite', toolStatus: 'success', toolArgs: { todos: todoTodos('x', { completed: 3, total: 5 }) } }]);
  assert.equal(tracker.progress('s'), null);
  assert.equal(tracker.known('s'), false);
});

test('todo tracker keeps sessions separate and ignores stale revisions and duplicate deliveries', () => {
  const { createTodoProgress } = todoModule();
  const tracker = createTodoProgress();

  tracker.ingest('same-title-a', [todoRow('a1', { revision: 1, completed: 1, total: 2 })]);
  tracker.ingest('same-title-b', [todoRow('b1', { revision: 1, completed: 1, total: 3 })]);
  assert.deepEqual(tracker.progress('same-title-a'), { completed: 1, total: 2 });
  assert.deepEqual(tracker.progress('same-title-b'), { completed: 1, total: 3 });

  // Late older read for A: lower revision must not regress.
  tracker.ingest('same-title-a', [todoRow('a-old', { revision: 0, completed: 0, total: 2 }), todoRow('a-dup', { revision: 1, completed: 1, total: 2 })]);
  assert.deepEqual(tracker.progress('same-title-a'), { completed: 1, total: 2 });
  tracker.ingest('same-title-a', [todoRow('a-new', { revision: 2, completed: 2, total: 2 })]);
  assert.deepEqual(tracker.progress('same-title-a'), { completed: 2, total: 2 });
  tracker.ingest('same-title-a', [todoRow('a-older', { revision: 1, completed: 1, total: 2 })]);
  assert.deepEqual(tracker.progress('same-title-a'), { completed: 2, total: 2 });

  // Clearing A leaves B untouched.
  tracker.ingest('same-title-a', [todoRow('a-clear', { revision: 3, completed: 0, total: 0, todos: [] })]);
  assert.equal(tracker.progress('same-title-a'), null);
  assert.deepEqual(tracker.progress('same-title-b'), { completed: 1, total: 3 });
});

// ---------------------------------------------------------------------------
// End-to-end through startTasks + session cards, using the real host row shape.
// ---------------------------------------------------------------------------

test('each card shows its own session todoProgress during a running turn and leaks no checklist text', async () => {
  const transcripts = {
    'sess-a': [
      todoRow('a-todo', { revision: 2, completed: 3, total: 5, inProgress: 1, cancelled: 1, todos: todoTodos('秘密事项A', { completed: 3, total: 5, inProgress: 1, cancelled: 1 }) }),
      userRow('a-anchor', 'raw prompt A'),
    ],
    'sess-b': [
      todoRow('b-todo', { revision: 1, completed: 1, total: 2, inProgress: 1, todos: todoTodos('秘密事项B', { completed: 1, total: 2, inProgress: 1 }) }),
      userRow('b-anchor', 'raw prompt B'),
    ],
    'sess-c': [userRow('c-anchor', 'plain turn')],
  };
  const { pi, events, subscribed } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '同名会话',
    readMessages: (input) => transcripts[input.sessionId],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
  const byId = () => Object.fromEntries(cards.snapshot().map((card) => [card.sessionId, card]));

  await events.emit('session:turnStarted', { sessionId: 'sess-a', turnId: 'ta' });
  await events.emit('session:turnStarted', { sessionId: 'sess-b', turnId: 'tb' });
  await events.emit('session:turnStarted', { sessionId: 'sess-c', turnId: 'tc' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 'sess-a', turnId: 'ta', messageId: 'a-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'sess-b', turnId: 'tb', messageId: 'b-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'sess-c', turnId: 'tc', messageId: 'c-anchor' });

  const snapshot = byId();
  assert.deepEqual(snapshot['sess-a'].todoProgress, { completed: 3, total: 5 });
  assert.deepEqual(snapshot['sess-b'].todoProgress, { completed: 1, total: 2 });
  assert.equal('todoProgress' in snapshot['sess-c'], false);
  // Progress is structured only: the existing second line stays untouched and
  // no todo content, tool text or receipt phrase reaches any card field.
  for (const card of Object.values(snapshot)) {
    assert.equal(card.text, '已开始');
    assert.equal(card.textEn, 'started');
  }
  const serialized = JSON.stringify(cards.snapshot());
  assert.equal(/秘密事项|Checklist updated|TodoWrite/.test(serialized), false);
  assert.deepEqual(subscribed, ['session:turnStarted', 'session:userMessagePersisted', 'session:turnEnded']);
  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('live updates replace, complete, clear and survive into a later turn of the same session', async () => {
  let transcript = [userRow('a1', 'first turn')];
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话',
    readMessages: (input) => transcript.filter((row) => row.id),
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
  const progress = () => cards.snapshot().find((card) => card.sessionId === 's')?.todoProgress;

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't1' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  assert.equal(progress(), undefined);

  // In-progress checklist: 6 items, 1 cancelled -> 3/5.
  transcript = [
    todoRow('r1', { revision: 1, completed: 3, total: 5, inProgress: 1, cancelled: 1 }),
    userRow('a1', 'first turn'),
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  assert.deepEqual(progress(), { completed: 3, total: 5 });

  // Replacement in the same turn: all done N/N.
  transcript = [
    todoRow('r2', { revision: 2, completed: 4, total: 4 }),
    ...transcript,
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  assert.deepEqual(progress(), { completed: 4, total: 4 });

  // Clearing the list removes the progress again.
  transcript = [
    todoRow('r3', { revision: 3, completed: 0, total: 0, todos: [] }),
    ...transcript,
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  assert.equal(progress(), undefined);

  // A brand-new checklist starts at 0/N.
  transcript = [
    todoRow('r4', { revision: 4, completed: 0, total: 3, inProgress: 1 }),
    ...transcript,
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  assert.deepEqual(progress(), { completed: 0, total: 3 });

  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't1', reason: 'completed' });
  assert.deepEqual(cards.snapshot().find((card) => card.sessionId === 's').todoProgress, { completed: 0, total: 3 });

  // Second turn starts without a new TodoWrite: the session checklist persists
  // across turns in the host, so the card keeps showing it.
  transcript = [userRow('a2', 'second turn'), ...transcript];
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't2' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });
  const second = cards.snapshot().find((card) => card.sessionId === 's');
  assert.equal(second.turnId, 't2');
  assert.deepEqual(second.todoProgress, { completed: 0, total: 3 });

  // A new commit in the second turn replaces it.
  transcript = [
    todoRow('r5', { revision: 5, completed: 2, total: 2 }),
    ...transcript,
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });
  assert.deepEqual(cards.snapshot().find((card) => card.sessionId === 's').todoProgress, { completed: 2, total: 2 });

  await stop();
  assert.equal(cards.snapshot().length, 0);
});

test('a late older transcript receipt never overwrites a newer checklist', async () => {
  let releaseOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  let mode = 'old';
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话',
    readMessages: async (input) => {
      if (mode === 'old' && input.sessionId === 's' && !input.cursor) {
        await oldGate;
        return [todoRow('old-rev1', { revision: 1, completed: 1, total: 5 }), userRow('a1', 'turn one')];
      }
      if (input.sessionId === 's') {
        return [
          todoRow('new-rev4', { revision: 4, completed: 4, total: 5 }),
          userRow('a2', 'turn two'),
          userRow('a1', 'turn one'),
        ];
      }
      return [];
    },
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 's');

  // Turn one's read is still in flight when turn two supersedes the card and commits rev 4.
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't1' });
  await pause(0);
  const stuck = events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't1', messageId: 'a1' });
  await pause(10);
  mode = 'new';
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't2' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });
  assert.deepEqual(card().todoProgress, { completed: 4, total: 5 });

  // The old page finally lands carrying the older revision: progress must not regress.
  releaseOld();
  await stuck;
  await pause(20);
  assert.equal(card().turnId, 't2');
  assert.deepEqual(card().todoProgress, { completed: 4, total: 5 });

  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });
  assert.deepEqual(card().todoProgress, { completed: 4, total: 5 });
  await stop();
});

test('a bounded one-time lookback reuses the existing reads to pick up a checklist committed in an earlier turn', async () => {
  const pages = {
    none: [
      assistantRow('now', 'working'),
      userRow('a2', 'second turn'),
    ],
    p1: [
      todoRow('prior', { revision: 2, completed: 2, total: 4, inProgress: 1 }),
      userRow('a1', 'first turn'),
    ],
    p2: [todoRow('older', { revision: 1, completed: 4, total: 4 }), userRow('a0', 'old turn')],
  };
  let reads = 0;
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话',
    readMessages: (input) => {
      reads += 1;
      if (!input.cursor) return { items: pages.none, nextCursor: 'p1' };
      if (input.cursor === 'p1') return { items: pages.p1, nextCursor: 'p2' };
      if (input.cursor === 'p2') return { items: pages.p2 };
      return { items: [] };
    },
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 's');

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't2' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });

  // Latest page + one older page; the page beyond the newest commit is not read.
  assert.deepEqual(card().todoProgress, { completed: 2, total: 4 });
  assert.equal(reads, 2);
  assert.equal(calls.listMessages.some((input) => input.cursor === 'p2'), false);

  // The next ordinary poll reads only the newest page again: no repeated lookback.
  const before = reads;
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't2', messageId: 'a2' });
  assert.equal(reads, before + 1);
  assert.deepEqual(card().todoProgress, { completed: 2, total: 4 });
  await stop();
});

test('the lookback stops after its bounded page budget and never becomes a full transcript scan', async () => {
  const { TODO_LOOKBACK_PAGES } = todoModule();
  let reads = 0;
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话',
    readMessages: (input) => {
      reads += 1;
      if (!input.cursor) return { items: [userRow('a2', 'turn')], nextCursor: 'c1' };
      const index = Number(input.cursor.slice(1));
      return { items: [assistantRow(`m${index}`, 'no checklist here')], nextCursor: `c${index + 1}` };
    },
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
  const card = () => cards.snapshot().find((entry) => entry.sessionId === 's');

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a2' });

  assert.equal('todoProgress' in card(), false);
  assert.equal(reads, 1 + TODO_LOOKBACK_PAGES);
  assert.equal(Number.isInteger(TODO_LOOKBACK_PAGES) && TODO_LOOKBACK_PAGES > 0 && TODO_LOOKBACK_PAGES <= 8, true);

  // A later poll does not restart the exhausted lookback.
  const before = reads;
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a2' });
  assert.equal(reads, before + 1);
  assert.equal('todoProgress' in card(), false);
  await stop();
});

test('missing session.read.all keeps todo progress off with zero transcript reads', async () => {
  const { pi, events, calls, subscribed } = fakeHost({
    permissions: ['session.observe'],
    title: '会话',
    readMessages: () => [todoRow('r1', { revision: 1, completed: 3, total: 5 }), userRow('a1', 'turn')],
  });
  const cards = createSessionCards(pi, { now: () => 100000 });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });

  assert.deepEqual(calls.listMessages, []);
  const card = cards.snapshot().find((entry) => entry.sessionId === 's');
  assert.equal('todoProgress' in card, false);
  assert.deepEqual(subscribed, ['session:turnStarted', 'session:userMessagePersisted', 'session:turnEnded']);
  await stop();
});

test('a permission-denied or unsupported transcript host degrades quietly without inventing todo progress', async () => {
  // Host rejects the read with PERMISSION_DENIED while the turn is running.
  {
    const { pi, events } = fakeHost({
      permissions: ['session.observe', 'session.read.all'],
      title: '会话',
      readMessages: () => { throw Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' }); },
    });
    const cards = createSessionCards(pi, { now: () => 100000 });
    const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
    await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
    await pause(0);
    await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });
    const card = cards.snapshot().find((entry) => entry.sessionId === 's');
    assert.equal(Boolean(card), true);
    assert.equal('todoProgress' in card, false);
    await stop();
  }
  // Older host without session.listMessages: no crash, no fabricated progress.
  {
    const { pi, events } = fakeHost({
      permissions: ['session.observe', 'session.read.all'],
      title: '会话',
      listMessages: false,
    });
    const cards = createSessionCards(pi, { now: () => 100000 });
    const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
    await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
    await pause(0);
    await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });
    const card = cards.snapshot().find((entry) => entry.sessionId === 's');
    assert.equal(Boolean(card), true);
    assert.equal('todoProgress' in card, false);
    await stop();
  }
  // Readable transcript, but rows without the host commit payload are not evidence.
  {
    const { pi, events } = fakeHost({
      permissions: ['session.observe', 'session.read.all'],
      title: '会话',
      readMessages: () => [
        { id: 'legacy-todo', role: 'tool', toolName: 'TodoWrite', toolStatus: 'success', content: 'Checklist updated: 3/5 completed' },
        { id: 'failed-todo', role: 'tool', toolName: 'TodoWrite', toolStatus: 'error', content: 'TodoWrite requires Agent mode' },
        userRow('a1', 'turn'),
      ],
    });
    const cards = createSessionCards(pi, { now: () => 100000 });
    const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 60000, now: () => 100000 });
    await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
    await pause(0);
    await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'a1' });
    const card = cards.snapshot().find((entry) => entry.sessionId === 's');
    assert.equal('todoProgress' in card, false);
    await stop();
  }
});
