'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTasks } = require('../package/lib/tasks.cjs');

function fakeHost({ permissions = [], denyEvents = [], title = '', readMessages = () => [] } = {}) {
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
        return { id: input.sessionId, title };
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
    readMessages: (input) => {
      const pageIndex = input.cursor ? Number(input.cursor.slice(1)) : 0;
      return { items: pages[pageIndex] ?? [], nextCursor: pageIndex + 1 < pages.length ? `c${pageIndex + 1}` : undefined };
    },
  });
  const notices = [];
  const stop = await startTasks(pi, (notice) => notices.push(notice));

  await events.emit('session:turnStarted', { sessionId: 'session-a', turnId: 'turn-1' });
  await events.emit('session:userMessagePersisted', { sessionId: 'session-a', turnId: 'turn-1', messageId: user.id });
  assert.deepEqual(notices, [
    { state: 'running', text: '本轮：已开始', textEn: 'This turn: started' },
  ]); // bounded scan stopped before reaching the anchor; no unverified step is shown

  await pause(); // the next poll resumes at the saved cursor instead of losing the anchor
  assert.equal(notices.some((n) => n.state === 'waiting' && n.text === '整理报告：等待用户' && n.textEn === '整理报告: waiting for user'), true);
  assert.equal(notices.some((n) => n.state === 'running' && n.text === '整理报告：正在执行 Bash' && n.textEn === '整理报告: running Bash'), true);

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
    state: 'review', text: '整理报告：报告已生成 2 页', textEn: '整理报告: 报告已生成 2 页',
  });
  assert.equal(notices.some((n) => /private|secret|思考/.test(n.text)), false);
  assert.equal(calls.listMessages.some((input) => input.cursor === 'c1'), true);
  assert.deepEqual(calls.listMessages[0], {
    sessionId: 'session-a', order: 'desc', limit: 80, contentLimit: 1200,
  });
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
    state: 'review', text: '生成报告：本轮已结束', textEn: '生成报告: this turn ended',
  });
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
  assert.equal(calls.get.length, 1);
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
  assert.deepEqual(calls, { get: [], listMessages: [] });
  await stop();
});
