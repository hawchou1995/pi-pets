'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTasks } = require('../package/lib/tasks.cjs');
const { createSessionCards } = require('../package/lib/session-cards.cjs');

function fakeHost({ permissions = [], denyEvents = [], title = '', titleFor, getTitle, readMessages = () => [] } = {}) {
  const listeners = new Map();
  const subscribed = [];
  const calls = { get: [], listMessages: [] };
  const events = {
    on(name, handler) {
      subscribed.push(name);
      if (denyEvents.includes(name)) throw Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' });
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
        if (typeof getTitle === 'function') return getTitle(input);
        const value = typeof titleFor === 'function' ? titleFor(input) : title;
        const resolved = value && typeof value.then === 'function' ? await value : value;
        if (resolved && typeof resolved === 'object') return resolved;
        return { sessionId: input.sessionId, title: resolved };
      },
      listMessages: async (input) => {
        calls.listMessages.push(input);
        const page = readMessages(input);
        return Array.isArray(page) ? { items: page } : page;
      },
    },
  };
  return { pi, events, calls, subscribed };
}

const pause = (ms = 1300) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deterministic short poll: resolves true as soon as the predicate holds. */
async function waitFor(predicate, { timeout = 4000, step = 5 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await pause(step);
  }
  return predicate();
}

// Synthetic subagent rows: the only shape the tracker accepts is a structured
// tool-result details object, exactly as the host sidecar publishes it.
function taskRow(id, details, { name = 'Task', status = 'success' } = {}) {
  return { id, role: 'assistant', content: '', tool: { name, callId: `call-${id}`, status, result: { details } } };
}

test('isolates interleaved session/turn IDs and deduplicates duplicate starts', async () => {
  const { pi, events, calls, subscribed } = fakeHost({ permissions: ['session.observe'] });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  const startA = { sessionId: 'session-a', turnId: 'turn-1' };
  await events.emit('session:turnStarted', startA);
  await events.emit('session:turnStarted', startA);
  await events.emit('session:turnStarted', { sessionId: 'session-b', turnId: 'turn-2' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: 'user-a' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'user-b' });
  await events.emit('session:turnEnded', { sessionId: 'session-b', turnId: 'turn-2', reason: 'aborted' });
  await events.emit('session:turnEnded', { sessionId: 'session-a', turnId: 'turn-1', reason: 'completed' });

  assert.deepEqual(notices.filter((n) => n.state === 'idle'), [
    { state: 'idle', text: '本轮：已中止', textEn: 'This turn: aborted' },
  ]);
  assert.deepEqual(notices.filter((n) => n.state === 'review'), [
    { state: 'review', text: '本轮：本轮已结束', textEn: 'This turn: this turn ended' },
  ]);
  assert.equal(notices.filter((n) => n.text === '本轮：已开始').length, 2);
  assert.deepEqual(calls, { get: [], listMessages: [] });
  assert.deepEqual(subscribed, [
    'session:turnStarted', 'session:userMessagePersisted', 'session:turnEnded',
  ]);

  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('resumes bounded cursor scans past the first page, maps askUser streaming to waiting, preserves English user text', async () => {
  const user = { id: 'user-anchor', role: 'user', content: '整理报告。后续说明不是标题' };
  const fillerPage = (pageNo, firstPage = false) => Array.from({ length: 80 }, (_, index) => {
    if (firstPage && index === 0) return { id: 'bash-running', role: 'assistant', content: '', tool: { name: 'Bash', callId: 'b1', status: 'running', args: 'private command/path' } };
    if (firstPage && index === 1) return { id: 'ask-running', role: 'assistant', content: '', tool: { name: 'askUser', callId: 'a1', status: 'streaming', args: 'private prompt' } };
    return { id: `filler-${pageNo}-${index}`, role: 'assistant', content: '' };
  });
  let pages = [
    fillerPage(0, true), fillerPage(1), fillerPage(2), fillerPage(3), fillerPage(4),
    [user],
  ];
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话标题甲',
    readMessages: (input) => {
      const pageIndex = input.cursor ? Number(input.cursor.slice(1)) : 0;
      return { items: pages[pageIndex] ?? [], nextCursor: pageIndex + 1 < pages.length ? `c${pageIndex + 1}` : undefined };
    },
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: user.id });
  await pause(0); // the start-time session title lands after the start event
  assert.deepEqual(notices, [
    { state: 'running', text: '本轮：已开始', textEn: 'This turn: started' },
    { state: 'running', text: '会话标题甲：已开始', textEn: '会话标题甲: started' },
  ]); // bounded scan stopped before reaching the anchor; no unverified step is shown
  assert.equal(notices.some((n) => n.text.includes('整理报告')), false); // the prompt is not a title

  await pause(); // the next poll resumes at the saved cursor instead of losing the anchor
  assert.equal(notices.some((n) => n.state === 'waiting' && n.text === '会话标题甲：等待用户' && n.textEn === '会话标题甲: waiting for user'), true);
  assert.equal(notices.some((n) => n.state === 'running' && n.text === '会话标题甲：正在执行 Bash' && n.textEn === '会话标题甲: running Bash'), true);

  pages = [
    [
      { id: 'assistant-final', role: 'assistant', content: [{ type: 'text', text: '报告已生成 2 页' }] },
      { id: 'bash-running', role: 'assistant', content: '', tool: { name: 'Bash', callId: 'b1', status: 'success', args: 'secret', result: 'private tool output' } },
      { id: 'ask-running', role: 'assistant', content: '', tool: { name: 'askUser', callId: 'a1', status: 'success', args: 'private prompt' } },
      ...fillerPage(0, false).slice(3),
    ],
    ...pages.slice(1),
  ];
  await events.emit('session:turnEnded', { sessionId: 'session-a', turnId: 'turn-1', reason: 'completed' });

  assert.deepEqual(notices.at(-1), {
    state: 'review', text: '会话标题甲：报告已生成 2 页', textEn: '会话标题甲: 报告已生成 2 页',
  });
  assert.equal(notices.some((n) => /private|secret|思考/.test(n.text)), false);
  assert.equal(calls.listMessages.some((input) => input.cursor === 'c1'), true);
  assert.deepEqual(calls.listMessages[0], {
    sessionId: 'session-a', order: 'desc', limit: 80, contentLimit: 1200,
  });
  assert.deepEqual(calls.get, [
    { sessionId: 'session-a' }, { sessionId: 'session-a' },
  ]); // one lookup at start plus one bounded refresh at the terminal event
  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('does not reuse a pre-tool assistant plan as the completed result', async () => {
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    readMessages: () => [
      { id: 'tool-tail', role: 'tool', toolName: 'Bash', toolCallId: 'b1', toolStatus: 'success', content: 'not a result' },
      { id: 'plan', role: 'assistant', content: '我将先检查并生成报告' },
      { id: 'anchor', role: 'user', content: '生成报告' },
    ],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(notices.at(-1), {
    state: 'review', text: '本轮：本轮已结束', textEn: 'This turn: this turn ended',
  });
  assert.equal(notices.some((n) => n.text.includes('生成报告')), false); // no anchor-derived title
  await stop();
});

test('rejects a newer-user transcript and falls back to session title', async () => {
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话名称',
    readMessages: () => [
      { id: 'new-user', role: 'user', content: '另一轮内容不能归属到旧任务' },
      { id: 'assistant-private', role: 'assistant', content: '不能作为结果' },
      { id: 'anchor', role: 'user', content: '旧任务标题' },
    ],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(notices.at(-1), {
    state: 'review', text: '会话名称：本轮已结束', textEn: '会话名称: this turn ended',
  });
  assert.equal(notices.some((n) => /另一轮|不能作为/.test(n.text)), false);
  assert.equal(calls.get.length, 2); // start lookup + one bounded terminal refresh
  await stop();
});

test('permission denial degrades quietly, does not probe transcript APIs, and unload is idempotent', async () => {
  const { pi, events, calls, subscribed } = fakeHost({
    permissions: [],
    denyEvents: ['session:turnStarted', 'session:userMessagePersisted'],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });
  assert.deepEqual(notices, []);
  assert.deepEqual(calls, { get: [], listMessages: [] });
  assert.deepEqual(subscribed, [
    'session:turnStarted', 'session:userMessagePersisted', 'session:turnEnded',
  ]);

  await stop();
  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('uses only host terminal reasons and does not claim an output-free turn succeeded', async () => {
  const { pi, events } = fakeHost();
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 'abort' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 'abort', reason: 'aborted' });
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 'fail' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 'fail', reason: 'error' });
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 'done' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 'done', reason: 'completed' });

  assert.deepEqual(notices.filter((n) => ['idle', 'failed', 'review'].includes(n.state)), [
    { state: 'idle', text: '本轮：已中止', textEn: 'This turn: aborted' },
    { state: 'failed', text: '本轮：执行失败', textEn: 'This turn: failed' },
    { state: 'review', text: '本轮：本轮已结束', textEn: 'This turn: this turn ended' },
  ]);
  await stop();
});

test('ignores lifecycle/messages missing their session, turn, or message anchor', async () => {
  const { pi, events, calls } = fakeHost({ permissions: ['session.observe', 'session.read.all'] });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't' });
  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { turnId: 't', messageId: 'missing-session' });
  await events.emit('session:turnEnded', { sessionId: 's', reason: 'completed' });

  assert.deepEqual(notices, [{ state: 'running', text: '本轮：已开始', textEn: 'This turn: started' }]);
  assert.deepEqual(calls.listMessages, []);
  assert.deepEqual(calls.get.map((input) => input.sessionId), ['s']); // only the valid start looked up a title
  await stop();
});

test('never derives the bubble title from the prompt, first user line, or payload', async () => {
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '会话标题乙',
    readMessages: () => [{ id: 'anchor', role: 'user', content: '写一份报告。其余内容不是标题' }],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', {
    sessionId: 's', turnId: 't', title: 'payload 标题', taskName: 'payload 任务名',
  });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  await pause(0);
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(notices.map((n) => n.text), [
    '本轮：已开始', '会话标题乙：已开始', '会话标题乙：本轮已结束',
  ]);
  assert.equal(notices.some((n) => /payload|写一份报告|其余内容/.test(n.text)), false);
  assert.deepEqual(calls.get.map((input) => input.sessionId), ['s', 's']);
  await stop();
});

test('keeps concurrent turn titles scoped to their own session transcript', async () => {
  const transcripts = {
    'session-a': [
      { id: 'a-tool', role: 'assistant', content: '', tool: { name: 'Bash', callId: 'b1', status: 'running' } },
      { id: 'a-anchor', role: 'user', content: '甲的提示词' },
    ],
    'session-b': [
      { id: 'b-tool', role: 'assistant', content: '', tool: { name: 'askUser', callId: 'a1', status: 'streaming' } },
      { id: 'b-anchor', role: 'user', content: '乙的提示词' },
    ],
  };
  const titles = { 'session-a': '甲会话', 'session-b': '乙会话' };
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    titleFor: (input) => titles[input.sessionId],
    readMessages: (input) => transcripts[input.sessionId] ?? [],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:turnStarted', { sessionId: 'session-b', turnId: 'turn-2' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: 'a-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'b-anchor' });
  await pause(0);

  assert.equal(notices.some((n) => n.state === 'running' && n.text === '甲会话：正在执行 Bash' && n.textEn === '甲会话: running Bash'), true);
  assert.equal(notices.some((n) => n.state === 'waiting' && n.text === '乙会话：等待用户' && n.textEn === '乙会话: waiting for user'), true);
  assert.equal(notices.some((n) => n.text.includes('乙会话') && n.text.includes('Bash')), false);
  assert.equal(notices.some((n) => n.text.includes('甲会话') && n.text.includes('等待用户')), false);
  assert.equal(notices.some((n) => /甲的提示词|乙的提示词/.test(n.text)), false);
  assert.deepEqual(calls.get.map((input) => input.sessionId).sort(), ['session-a', 'session-b']);
  assert.deepEqual(calls.listMessages.map((input) => input.sessionId).sort(), ['session-a', 'session-b']);
  await stop();
});

test('a late title from an ended turn never resets another turn’s bubble', async () => {
  let releaseSlow;
  const slow = new Promise((resolve) => {
    releaseSlow = () => resolve({ sessionId: 'session-a', title: '慢会话' });
  });
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    getTitle: (input) => (input.sessionId === 'session-a' ? slow : { sessionId: input.sessionId, title: '快会话' }),
    readMessages: (input) => (input.sessionId === 'session-b'
      ? [
        { id: 'b-tool', role: 'assistant', content: '', tool: { name: 'askUser', callId: 'a1', status: 'streaming' } },
        { id: 'b-anchor', role: 'user', content: '乙的提示词' },
      ]
      : []),
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:turnStarted', { sessionId: 'session-b', turnId: 'turn-2' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'b-anchor' });
  assert.equal(notices.at(-1).text, '快会话：等待用户');

  const before = notices.length;
  const endingA = events.emit('session:turnEnded', { sessionId: 'session-a', turnId: 'turn-1', reason: 'completed' });
  releaseSlow(); // the pending title of the finished turn resolves only now
  await endingA;

  assert.deepEqual(notices.slice(before), [
    { state: 'review', text: '慢会话：本轮已结束', textEn: '慢会话: this turn ended' },
  ]); // the late title is honored at its own terminal bubble and never re-opens a running/waiting status
  assert.equal(notices.some((n) => n.state === 'running' && n.text === '慢会话：已开始'), false);
  assert.equal(calls.get.filter((input) => input.sessionId === 'session-a').length <= 2, true);
  await stop();
});

test('honors a rename that lands before the turn ends and refreshes the title only once', async () => {
  let current = '改名前的名称';
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    titleFor: (input) => ({ sessionId: input.sessionId, title: current }),
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  assert.equal(notices.at(-1).text, '改名前的名称：已开始');

  current = '改名后的名称';
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.equal(notices.at(-1).text, '改名后的名称：本轮已结束');
  assert.equal(notices.at(-1).textEn, '改名后的名称: this turn ended');
  assert.deepEqual(calls.get, [{ sessionId: 's' }, { sessionId: 's' }]);
  await stop();
});

test('a failed title lookup keeps transcript steps and falls back without leaking', async () => {
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    getTitle: () => {
      throw Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' });
    },
    readMessages: () => [
      { id: 'tool-ok', role: 'assistant', content: '', tool: { name: 'Bash', callId: 'b1', status: 'success' } },
      { id: 'anchor', role: 'user', content: '提示不能成为标题' },
    ],
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(notices.map((n) => n.text), [
    '本轮：已开始', '本轮：已完成 Bash', '本轮：本轮已结束',
  ]);
  assert.equal(notices.some((n) => /denied|提示不能成为标题/.test(n.text)), false);
  assert.equal(calls.get.length, 2);
  assert.equal(calls.listMessages.length, 2);
  await stop();
});

test('ignores a title returned for another session ID and a missing title', async () => {
  const responses = [
    { sessionId: 'another-session', title: '别人的会话' },
    { id: 's' },
  ];
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    getTitle: () => responses.shift() ?? { sessionId: 's' },
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(notices.map((n) => n.text), ['本轮：已开始', '本轮：本轮已结束']);
  assert.equal(notices.some((n) => n.text.includes('别人的会话')), false);
  assert.equal(calls.get.length, 2);
  await stop();
});

test('a deferred start-time title never re-emits its own start over another session’s live bubble', async () => {
  let releaseA;
  const slowA = new Promise((resolve) => {
    releaseA = () => resolve({ sessionId: 'session-a', title: '甲会话' });
  });
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    getTitle: (input) => (input.sessionId === 'session-a'
      ? slowA
      : { sessionId: input.sessionId, title: '乙会话' }),
    readMessages: (input) => (input.sessionId === 'session-a'
      ? [
        { id: 'a-tool', role: 'assistant', content: '', tool: { name: 'Bash', callId: 'b1', status: 'running' } },
        { id: 'a-anchor', role: 'user', content: '甲的提示词' },
      ]
      : [
        { id: 'b-tool', role: 'assistant', content: '', tool: { name: 'askUser', callId: 'a1', status: 'streaming' } },
        { id: 'b-anchor', role: 'user', content: '乙的提示词' },
      ]),
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:turnStarted', { sessionId: 'session-b', turnId: 'turn-2' });
  await pause(0);
  assert.deepEqual(notices.map((n) => n.text), [
    '本轮：已开始', '本轮：已开始', '乙会话：已开始',
  ]); // A's title is still deferred; only B's own start bubble got corrected

  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'b-anchor' });
  assert.equal(notices.at(-1).text, '乙会话：等待用户');

  const before = notices.length;
  releaseA(); // A is still active when its start-time lookup finally resolves
  await pause(0);
  assert.equal(notices.length, before); // no second A start and no overwrite of B's bubble
  assert.equal(notices.some((n) => n.text.startsWith('甲会话')), false);

  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: 'a-anchor' });
  assert.deepEqual(notices.slice(before), [
    { state: 'running', text: '甲会话：正在执行 Bash', textEn: '甲会话: running Bash' },
  ]); // A's own later step still uses its own session title

  await events.emit('session:turnEnded', { sessionId: 'session-a', turnId: 'turn-1', reason: 'completed' });
  assert.deepEqual(notices.at(-1), {
    state: 'review', text: '甲会话：本轮已结束', textEn: '甲会话: this turn ended',
  });
  await events.emit('session:turnEnded', { sessionId: 'session-b', turnId: 'turn-2', reason: 'aborted' });
  assert.deepEqual(notices.at(-1), {
    state: 'idle', text: '乙会话：已中止', textEn: '乙会话: aborted',
  }); // terminal behaviour and per-session messaging are unchanged
  assert.deepEqual(calls.get.map((input) => input.sessionId), [
    'session-a', 'session-b', 'session-a', 'session-b',
  ]); // one start lookup plus one bounded terminal refresh each
  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('tracks parallel same-name subagents by parent session + delegation id and never shows a generic Task bubble', async () => {
  let rows = [
    taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 }),
    taskRow('task-2', { delegationId: 'd-2', agent: 'fixer', status: 'running', startedAt: 2 }),
    { id: 'anchor', role: 'user', content: '并行跑两个子代理' },
  ];
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '主会话',
    readMessages: () => rows,
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });

  assert.deepEqual(feeds.at(-1), {
    running: { text: '主会话：2 个子代理运行中', textEn: '主会话: 2 subagents running' },
    notice: null,
  });
  assert.equal(notices.some((n) => /Task/.test(n.text)), false);

  rows = [
    taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'completed', startedAt: 1, completedAt: 9 }),
    rows[1],
    rows[2],
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });

  const settled = feeds.at(-1);
  assert.equal(settled.running.text, '主会话：1 个子代理运行中');
  assert.equal(settled.running.textEn, '主会话: 1 subagent running');
  assert.equal(settled.notice.state, 'review');
  assert.equal(settled.notice.text, '主会话：子代理 fixer 已完成');
  assert.equal(settled.notice.textEn, '主会话: subagent fixer completed');
  assert.equal(typeof settled.notice.at, 'number');

  const count = feeds.length;
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  assert.equal(feeds.length, count); // a repeated poll never replays the settlement
  assert.equal(feeds.at(-1).notice.at, settled.notice.at);
  assert.equal(notices.some((n) => /Task|子代理/.test(n.text)), false); // the ordinary bubble stays ordinary
  await stop();
});

test('settles a running subagent after the parent turn ended without being blocked by a newer user anchor', async () => {
  const history = taskRow('old-task', { delegationId: 'd-old', agent: 'fixer', status: 'completed', startedAt: 0, completedAt: 1 });
  let rows = [
    taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 5 }),
    { id: 'anchor', role: 'user', content: '派出子代理' },
    history,
  ];
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '父会话',
    readMessages: () => rows,
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');

  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });
  const before = feeds.length;
  // A newer user message lands before the subagent settles: the ordinary
  // tracker would invalidate the old anchor, the bounded refresh must not.
  rows = [
    taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'completed', startedAt: 5, completedAt: 42 }),
    { id: 'new-user', role: 'user', content: '下一轮' },
    { id: 'anchor', role: 'user', content: '派出子代理' },
    history,
  ];
  await pause(); // one bounded settlement refresh on the shared poll tick

  assert.equal(feeds.length, before + 1);
  const settled = feeds.at(-1);
  assert.equal(settled.running, null);
  assert.equal(settled.notice.state, 'review');
  assert.equal(settled.notice.text, '父会话：子代理 fixer 已完成');
  assert.equal(settled.notice.textEn, '父会话: subagent fixer completed');
  assert.equal(feeds.slice(before).some((f) => f.notice?.text.includes('d-old')), false); // history never replays
  assert.equal(notices.some((n) => /fixer|子代理/.test(n.text)), false);
  assert.equal(calls.listMessages.some((input) => input.sessionId === 's'), true);
  await stop();
});

test('a TaskWait timeout is not a subagent failure and query tools never create delegations', async () => {
  let rows = [
    taskRow('list', { delegationId: 'd-x', agent: 'fixer', status: 'completed' }, { name: 'TaskList' }),
    taskRow('wait', { delegationId: 'd-1', agent: 'fixer', status: 'running' }, { name: 'TaskWait', status: 'error' }),
    taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 3 }),
    { id: 'anchor', role: 'user', content: '等待子代理' },
  ];
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '等待会话',
    readMessages: () => rows,
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });

  assert.deepEqual(feeds.at(-1), {
    running: { text: '等待会话：1 个子代理运行中', textEn: '等待会话: 1 subagent running' },
    notice: null,
  });
  assert.equal(feeds.some((f) => f.notice), false); // the timed-out wait claims nothing
  assert.equal(notices.some((n) => /TaskWait|TaskList|等待子代理/.test(n.text)), false);

  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });
  assert.equal(feeds.some((f) => f.notice), false); // still running, so still no claim
  await stop();
});

test('counts only the session whose running set changed most recently and settles by session', async () => {
  const transcripts = {
    'session-a': [
      taskRow('a-task', { delegationId: 'a-1', agent: 'fixer', status: 'running', startedAt: 1 }),
      { id: 'a-anchor', role: 'user', content: '甲' },
    ],
    'session-b': [
      taskRow('b-task', { delegationId: 'b-1', agent: 'fixer', status: 'running', startedAt: 2 }),
      { id: 'b-anchor', role: 'user', content: '乙' },
    ],
  };
  const titles = { 'session-a': '甲会话', 'session-b': '乙会话' };
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    titleFor: (input) => titles[input.sessionId],
    readMessages: (input) => transcripts[input.sessionId],
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:turnStarted', { sessionId: 'session-b', turnId: 'turn-2' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: 'a-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'b-anchor' });

  assert.deepEqual(feeds.at(-1).running, { text: '乙会话：1 个子代理运行中', textEn: '乙会话: 1 subagent running' });

  transcripts['session-b'] = [
    taskRow('b-task', { delegationId: 'b-1', agent: 'fixer', status: 'completed', startedAt: 2, completedAt: 6 }),
    { id: 'b-anchor', role: 'user', content: '乙' },
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 'session-b', turnId: 'turn-2', messageId: 'b-anchor' });

  const settled = feeds.at(-1);
  assert.deepEqual(settled.running, { text: '甲会话：1 个子代理运行中', textEn: '甲会话: 1 subagent running' });
  assert.equal(settled.notice.text, '乙会话：子代理 fixer 已完成');
  assert.equal(settled.notice.state, 'review');
  assert.equal(notices.some((n) => n.text.includes('甲会话') && n.text.includes('子代理')), false);
  await stop();
});

test('never calls the delegation channel without session.read.all', async () => {
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe'],
    readMessages: () => [
      taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'running' }),
      { id: 'anchor', role: 'user', content: '派出子代理' },
    ],
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d));

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  assert.deepEqual(feeds, []);
  assert.deepEqual(calls, { get: [], listMessages: [] });
  assert.deepEqual(notices.map((n) => n.text), ['本轮：已开始', '本轮：本轮已结束']);
  await stop();
});

test('keeps the post-turn refresh past the old fixed attempt budget until the real terminal state lands', async () => {
  let running = true;
  const { pi, events, calls } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '父会话',
    readMessages: () => [
      taskRow('task-1', {
        delegationId: 'd-1',
        agent: 'fixer',
        status: running ? 'running' : 'completed',
        startedAt: 1,
        completedAt: running ? 0 : 9,
      }),
      { id: 'anchor', role: 'user', content: '派出子代理' },
    ],
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d), { pollMs: 5 });

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');

  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });
  const before = calls.listMessages.length;
  // The parent turn is over while the subagent is still confirmed running: the
  // refresh must keep polling well past any 10-tick (~12s) budget.
  assert.equal(await waitFor(() => calls.listMessages.length >= before + 12), true);
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');
  assert.equal(feeds.some((f) => f.notice), false);

  running = false;
  assert.equal(await waitFor(() => feeds.at(-1)?.notice?.state === 'review'), true);
  const settled = feeds.at(-1);
  assert.equal(settled.running, null); // the running line leaves with the real settlement
  assert.equal(settled.notice.text, '父会话：子代理 fixer 已完成');
  assert.equal(settled.notice.textEn, '父会话: subagent fixer completed');
  assert.equal(notices.some((n) => /fixer|子代理/.test(n.text)), false);
  await stop();
  assert.equal(events.listenerCount(), 0);
});

test('a failed post-turn transcript read backs off instead of claiming a subagent failure', async () => {
  let fakeNow = 1000;
  let mode = 'running';
  let failedReads = 0;
  const row = (status, completedAt = 0) => taskRow('task-1', {
    delegationId: 'd-1', agent: 'fixer', status, startedAt: 1, completedAt,
  });
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '父会话',
    readMessages: () => {
      if (mode === 'fail') {
        failedReads += 1;
        throw new Error('listMessages failed');
      }
      return [row(mode === 'done' ? 'completed' : 'running', mode === 'done' ? 5 : 0),
        { id: 'anchor', role: 'user', content: '派出子代理' }];
    },
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d), { pollMs: 5, now: () => fakeNow });

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  mode = 'fail';
  assert.equal(await waitFor(() => failedReads >= 1), true);
  const settledFeeds = feeds.length;
  await pause(80); // many poll ticks inside the backoff window
  assert.equal(failedReads, 1); // retries are throttled, not spun
  assert.equal(feeds.length, settledFeeds); // and a failed read publishes nothing
  assert.equal(feeds.some((f) => f.notice), false); // no invented terminal state
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中'); // still honestly running

  fakeNow += 6000; // the backoff elapsed
  mode = 'done';
  assert.equal(await waitFor(() => feeds.at(-1)?.notice?.state === 'review'), true);
  assert.equal(feeds.at(-1).running, null);
  assert.equal(feeds.at(-1).notice.text, '父会话：子代理 fixer 已完成');
  assert.equal(feeds.some((f) => f.notice?.state === 'failed'), false);
  await stop();
});

test('a running delegation that lost its evidence expires and withdraws the running line', async () => {
  let fakeNow = 1000;
  let mode = 'running';
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '父会话',
    readMessages: () => {
      if (mode === 'fail') throw new Error('listMessages failed');
      return [
        taskRow('task-1', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 }),
        { id: 'anchor', role: 'user', content: '派出子代理' },
      ];
    },
  });
  const notices = [];
  const feeds = [];
  const stop = await startTasks(pi, (n) => notices.push(n), (d) => feeds.push(d), { pollMs: 5, now: () => fakeNow });

  await events.emit('session:turnStarted', { sessionId: 's', turnId: 't' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 's', turnId: 't', messageId: 'anchor' });
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');
  await events.emit('session:turnEnded', { sessionId: 's', turnId: 't', reason: 'completed' });

  // Unreadable evidence is not a terminal state: the running line stays put.
  mode = 'fail';
  await pause(80);
  assert.equal(feeds.some((f) => f.notice), false);
  assert.equal(feeds.at(-1).running.text, '父会话：1 个子代理运行中');

  // 31 minutes without a single confirmation: the delegation expires and the
  // running line is withdrawn by an ordinary publication.
  fakeNow += 31 * 60 * 1000;
  assert.equal(await waitFor(() => feeds.at(-1)?.running === null), true);
  assert.equal(feeds.at(-1).notice, null); // withdrawn, never claimed as failed
  assert.equal(feeds.some((f) => f.notice?.state === 'failed'), false);
  await stop();
});

test('cards show each session\'s own running subagent count and terminal notice on one second line only', async () => {
  let fakeNow = 100000;
  const transcripts = {
    a: [
      taskRow('a-1', { delegationId: 'secret-a-id', agent: 'fixer', status: 'running', startedAt: 1 }),
      { id: 'a-anchor', role: 'user', content: 'raw prompt A' },
    ],
    b: [
      taskRow('b-1', { delegationId: 'secret-b-id', agent: 'fixer', status: 'running', startedAt: 2 }),
      taskRow('b-2', { delegationId: 'secret-b-id-2', agent: 'fixer', status: 'running', startedAt: 3 }),
      { id: 'b-anchor', role: 'user', content: 'raw prompt B' },
    ],
    c: [{ id: 'c-anchor', role: 'user', content: 'plain turn' }],
  };
  const { pi, events } = fakeHost({
    permissions: ['session.observe', 'session.read.all'],
    title: '同名会话',
    readMessages: (input) => transcripts[input.sessionId],
  });
  const cards = createSessionCards(pi, { now: () => fakeNow });
  const stop = await startTasks(pi, () => {}, () => {}, { cards, pollMs: 5, now: () => fakeNow });
  const byId = () => Object.fromEntries(cards.snapshot().map((card) => [card.sessionId, card]));

  await events.emit('session:turnStarted', { sessionId: 'a', turnId: 'ta' });
  await events.emit('session:turnStarted', { sessionId: 'b', turnId: 'tb' });
  await events.emit('session:turnStarted', { sessionId: 'c', turnId: 'tc' });
  await pause(0);
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 'ta', messageId: 'a-anchor' });
  await events.emit('session:userMessagePersisted', { sessionId: 'b', turnId: 'tb', messageId: 'b-anchor' });

  let snapshot = byId();
  assert.equal(snapshot.a.text, '已开始\n1 个子代理运行中');
  assert.equal(snapshot.a.textEn, 'started\n1 subagent running');
  assert.equal(snapshot.b.text, '已开始\n2 个子代理运行中');
  assert.equal(snapshot.b.textEn, 'started\n2 subagents running');
  // A session with no subagents keeps the exact existing card body.
  assert.equal(snapshot.c.text, '已开始');
  assert.equal(snapshot.c.textEn, 'started');
  for (const card of Object.values(snapshot)) {
    assert.equal(card.text.split('\n').length <= 2, true);
    assert.equal(card.textEn.split('\n').length <= 2, true);
    assert.equal(/同名会话|secret-[ab]-id|raw prompt/.test(`${card.text} ${card.textEn}`), false);
  }

  // Session A's subagent settles; session B (same title) keeps its own count and sees no A notice.
  transcripts.a = [
    taskRow('a-1', { delegationId: 'secret-a-id', agent: 'fixer', status: 'completed', startedAt: 1, completedAt: 9 }),
    { id: 'a-anchor', role: 'user', content: 'raw prompt A' },
  ];
  await events.emit('session:userMessagePersisted', { sessionId: 'a', turnId: 'ta', messageId: 'a-anchor' });
  snapshot = byId();
  assert.equal(snapshot.a.text, '已开始\n子代理 fixer 已完成');
  assert.equal(snapshot.a.textEn, 'started\nsubagent fixer completed');
  assert.equal(snapshot.b.text, '已开始\n2 个子代理运行中');
  assert.equal(snapshot.b.textEn, 'started\n2 subagents running');

  // The terminal notice keeps its own 8 second window from settlement.
  fakeNow += 7999;
  assert.equal(byId().a.text, '已开始\n子代理 fixer 已完成');
  fakeNow += 1;
  assert.equal(byId().a.text, '已开始');
  assert.equal(byId().a.textEn, 'started');
  assert.equal(byId().b.text, '已开始\n2 个子代理运行中');
  await stop();
});
