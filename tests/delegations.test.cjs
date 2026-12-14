'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDelegations, delegationEvidence } = require('../package/lib/delegations.cjs');

function taskRow(id, details, { name = 'Task', status = 'success' } = {}) {
  return { id, role: 'assistant', content: '', tool: { name, callId: `call-${id}`, status, result: { details } } };
}

function clock() {
  let value = 1000;
  return {
    now: () => value,
    advance: (ms) => { value += ms; return value; },
  };
}

test('reads delegation evidence only from structured tool-result details', () => {
  assert.deepEqual(
    delegationEvidence(taskRow('a', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 7 })),
    { delegationId: 'd-1', status: 'running', agent: 'fixer', tool: 'task', startedAt: 7, completedAt: 0 },
  );

  // Legacy flat row: role 'tool' with toolResult.details.
  assert.equal(
    delegationEvidence({ id: 'b', role: 'tool', toolResult: { details: { delegationId: 'd-2', status: 'completed' } } }).status,
    'completed',
  );

  // A JSON string is parsed only as a structured details object.
  assert.equal(
    delegationEvidence(taskRow('c', JSON.stringify({ delegationId: 'd-3', status: 'failed' }))).status,
    'failed',
  );

  // Free text in content is never parsed, even when it looks like details.
  assert.equal(delegationEvidence({
    id: 'd',
    role: 'assistant',
    content: '{"delegationId":"d-4","status":"completed"}',
  }), null);
  // Non-object / malformed / array payloads are dropped.
  assert.equal(delegationEvidence(taskRow('e', '[{"delegationId":"d-5"}]')), null);
  assert.equal(delegationEvidence(taskRow('f', '{not json')), null);
  assert.equal(delegationEvidence({ id: 'g', role: 'assistant', content: '' }), null);

  // A tool result may itself arrive as the JSON string of the result object.
  assert.equal(delegationEvidence({
    id: 'k',
    role: 'assistant',
    tool: { name: 'Task', result: JSON.stringify({ details: { delegationId: 'd-8', status: 'running' } }) },
  }).status, 'running');
  // The same holds for a stringified legacy toolResult.
  assert.equal(delegationEvidence({
    id: 'l', role: 'tool', toolResult: JSON.stringify({ details: { delegationId: 'd-9', status: 'running' } }),
  }).status, 'running');
  // Bash and any other unknown tool is never delegation evidence, even when its
  // details look exactly like a host Task result.
  assert.equal(delegationEvidence(taskRow('m', { delegationId: 'd-10', status: 'running' }, { name: 'Bash' })), null);
  assert.equal(delegationEvidence({
    id: 'n', role: 'tool', toolName: 'Bash', toolResult: { details: { delegationId: 'd-11', status: 'completed' } },
  }), null);
  assert.equal(delegationEvidence(taskRow('o', { delegationId: 'd-12', status: 'running' }, { name: 'Delegate' })), null);
  assert.equal(delegationEvidence(null), null);
  // Only real host states are accepted; unknown ones are never claimed.
  assert.equal(delegationEvidence(taskRow('h', { delegationId: 'd-6', status: 'thinking' })), null);
  assert.equal(delegationEvidence(taskRow('i', { delegationId: '', status: 'running' })), null);
});

test('keeps terminal states final, replays nothing, and stamps at once per settlement', () => {
  const time = clock();
  const tracker = createDelegations({ now: time.now, label: () => ({ zh: '主会话', en: 'Main' }) });
  const running = taskRow('task', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 });

  tracker.ingest('s', [running], { create: true });
  assert.deepEqual(tracker.snapshot(), {
    running: { text: '主会话：1 个子代理运行中', textEn: 'Main: 1 subagent running' },
    notice: null,
  });

  const terminal = taskRow('task', { delegationId: 'd-1', agent: 'fixer', status: 'completed', startedAt: 1, completedAt: 5 });
  tracker.ingest('s', [terminal], { create: true });
  const settled = tracker.snapshot();
  assert.deepEqual(settled.notice, {
    state: 'review', text: '主会话：子代理 fixer 已完成', textEn: 'Main: subagent fixer completed', at: 1000,
  });
  assert.equal(settled.running, null);

  time.advance(5000);
  tracker.ingest('s', [terminal], { create: true }); // repeated poll
  tracker.ingest('s', [running], { create: true }); // out-of-order running evidence
  tracker.ingest('s', [taskRow('task', { delegationId: 'd-1', agent: 'fixer', status: 'failed' })], { create: false });
  const again = tracker.snapshot();
  assert.equal(again.notice.at, 1000); // never replays, never regresses
  assert.equal(again.notice.state, 'review');
  assert.equal(again.running, null);

  assert.equal(tracker.next().notice.state, 'review');
  assert.equal(tracker.next(), null); // identical snapshot is not re-published
});

test('maps only the real terminal states onto notice states', () => {
  const cases = [
    ['completed', 'review', '已完成', 'completed'],
    ['failed', 'failed', '失败', 'failed'],
    ['timed_out', 'failed', '超时', 'timed out'],
    ['aborted', 'idle', '已停止', 'stopped'],
    ['stopped', 'idle', '已停止', 'stopped'],
  ];
  for (const [status, state, zh, en] of cases) {
    const tracker = createDelegations({ label: () => ({ zh: '会话甲', en: 'Session A' }) });
    tracker.ingest('s', [taskRow('t', { delegationId: 'd-1', agent: 'fixer', status })], { create: true });
    assert.deepEqual(tracker.snapshot().notice, {
      state, text: `会话甲：子代理 fixer ${zh}`, textEn: `Session A: subagent fixer ${en}`, at: tracker.snapshot().notice.at,
    });
  }
});

test('query tools update tracked delegations but never create them', () => {
  const tracker = createDelegations({ label: () => ({ zh: '会话', en: 'Session' }) });
  // TaskList/TaskWait/TaskStop evidence alone must not fabricate a delegation.
  tracker.ingest('s', [
    taskRow('l', { delegationId: 'd-x', agent: 'fixer', status: 'completed' }, { name: 'TaskList' }),
    taskRow('w', { delegationId: 'd-y', agent: 'fixer', status: 'running' }, { name: 'TaskWait' }),
  ], { create: true });
  assert.deepEqual(tracker.snapshot(), { running: null, notice: null });
  assert.equal(tracker.hasRunning('s'), false);

  tracker.ingest('s', [taskRow('t', { delegationId: 'd-1', agent: 'fixer', status: 'running' })], { create: true });
  tracker.ingest('s', [taskRow('w', { delegationId: 'd-1', agent: 'fixer', status: 'completed', completedAt: 9 }, { name: 'TaskWait' })], { create: true });
  assert.deepEqual(tracker.snapshot().notice, {
    state: 'review', text: '会话：子代理 fixer 已完成', textEn: 'Session: subagent fixer completed', at: tracker.snapshot().notice.at,
  });

  // create:false is update-only, which is what the post-turn refresh uses.
  tracker.ingest('s', [taskRow('h', { delegationId: 'd-history', status: 'completed' })], { create: false });
  assert.equal(tracker.snapshot().running, null);
  assert.equal(tracker.snapshot().notice.text, '会话：子代理 fixer 已完成');
});

test('counts only the session whose running set changed most recently', () => {
  const tracker = createDelegations({ label: (sessionId) => ({ zh: sessionId === 'a' ? '甲会话' : '乙会话', en: sessionId === 'a' ? 'A' : 'B' }) });
  tracker.ingest('a', [taskRow('a1', { delegationId: 'a-1', agent: 'fixer', status: 'running' })], { create: true });
  assert.equal(tracker.snapshot().running.text, '甲会话：1 个子代理运行中');

  tracker.ingest('b', [taskRow('b1', { delegationId: 'b-1', agent: 'fixer', status: 'running' })], { create: true });
  assert.deepEqual(tracker.snapshot().running, { text: '乙会话：1 个子代理运行中', textEn: 'B: 1 subagent running' });

  tracker.ingest('a', [taskRow('a2', { delegationId: 'a-2', agent: 'fixer', status: 'running' })], { create: true });
  assert.equal(tracker.snapshot().running.text, '甲会话：2 个子代理运行中');

  // Settling in the newest session hands the counter back to the other one.
  tracker.ingest('a', [taskRow('a1', { delegationId: 'a-1', agent: 'fixer', status: 'completed' })], { create: false });
  tracker.ingest('a', [taskRow('a2', { delegationId: 'a-2', agent: 'fixer', status: 'failed' })], { create: false });
  assert.deepEqual(tracker.snapshot().running, { text: '乙会话：1 个子代理运行中', textEn: 'B: 1 subagent running' });
  assert.deepEqual(tracker.runningSessions(), ['b']);
  assert.equal(tracker.hasRunning('a'), false);
});

test('defends against bad rows and falls back to a neutral session label', () => {
  const tracker = createDelegations();
  assert.equal(tracker.ingest('s', null, { create: true }), false);
  assert.equal(tracker.ingest('', [taskRow('t', { delegationId: 'd-1', status: 'running' })], { create: true }), false);
  assert.equal(tracker.ingest('s', [null, 42, 'text', {}, { tool: null }, { id: 'x', role: 'tool' }], { create: true }), false);
  tracker.ingest('s', [taskRow('t', { delegationId: 'd-1', agent: 'fixer', status: 'running' })], { create: true });
  assert.deepEqual(tracker.snapshot().running, { text: '本轮：1 个子代理运行中', textEn: 'This turn: 1 subagent running' });

  tracker.clear();
  assert.deepEqual(tracker.snapshot(), { running: null, notice: null });
  assert.equal(tracker.next(), null);
});

test('a Bash or unknown tool result never creates or settles a delegation', () => {
  const tracker = createDelegations({ label: () => ({ zh: '会话', en: 'Session' }) });
  tracker.ingest('s', [
    taskRow('bash', { delegationId: 'd-1', agent: 'fixer', status: 'running' }, { name: 'Bash', status: 'running' }),
  ], { create: true });
  assert.deepEqual(tracker.snapshot(), { running: null, notice: null });
  assert.equal(tracker.hasRunning('s'), false);

  tracker.ingest('s', [taskRow('task', { delegationId: 'd-1', agent: 'fixer', status: 'running' })], { create: true });
  assert.equal(tracker.hasRunning('s'), true);

  // A Bash row claiming a terminal state for a real delegation is not evidence.
  tracker.ingest('s', [taskRow('bash-done', { delegationId: 'd-1', agent: 'fixer', status: 'completed' }, { name: 'Bash' })], { create: false });
  assert.equal(tracker.hasRunning('s'), true);
  assert.equal(tracker.snapshot().notice, null);

  // TaskWait may still settle it: query tools update, they never create.
  tracker.ingest('s', [taskRow('wait', { delegationId: 'd-1', agent: 'fixer', status: 'completed' }, { name: 'TaskWait' })], { create: false });
  assert.equal(tracker.hasRunning('s'), false);
  assert.equal(tracker.snapshot().notice.state, 'review');
});

test('expires a running delegation 30 minutes after its last real confirmation', () => {
  const time = clock();
  const tracker = createDelegations({ now: time.now, label: () => ({ zh: '会话', en: 'Session' }) });
  const running = taskRow('task', { delegationId: 'd-1', agent: 'fixer', status: 'running', startedAt: 1 });
  tracker.ingest('s', [running], { create: true });
  assert.equal(tracker.next().running.text, '会话：1 个子代理运行中');

  // Every reaffirmation refreshes the evidence clock, so a fixed window measured
  // from the start can never expire a delegation that is still running.
  for (let step = 0; step < 6; step += 1) {
    time.advance(10 * 60 * 1000);
    tracker.ingest('s', [running], { create: true });
    assert.equal(tracker.hasRunning('s'), true);
  }
  assert.equal(tracker.next(), null); // a reaffirmation never replays the snapshot

  // No evidence at all for over 30 minutes: it expires, and no terminal state it
  // never saw is claimed.
  time.advance(30 * 60 * 1000 + 1);
  assert.equal(tracker.hasRunning('s'), false);
  assert.deepEqual(tracker.runningSessions(), []);
  assert.deepEqual(tracker.snapshot(), { running: null, notice: null });
  assert.deepEqual(tracker.next(), { running: null, notice: null }); // withdrawn once
  assert.equal(tracker.next(), null);
});

test('settles a terminal row while the record map is at its limit', () => {
  const tracker = createDelegations({ label: () => ({ zh: '会话', en: 'Session' }) });
  const rows = Array.from({ length: 300 }, (_, index) => taskRow(
    `r-${index}`,
    { delegationId: `d-${index}`, agent: 'fixer', status: 'running' },
    { status: 'running' },
  ));
  tracker.ingest('s', rows, { create: true });
  const before = tracker.countRunning('s');
  assert.equal(before > 0, true);

  // The map is over its limit, so the trim that follows this insert must evict an
  // older row and keep the settlement that was just taken from the new record.
  tracker.ingest('s', [
    taskRow('new', { delegationId: 'd-new', agent: 'fixer', status: 'completed', completedAt: 7 }),
  ], { create: true });
  const settled = tracker.snapshot();
  assert.equal(settled.notice.state, 'review');
  assert.equal(settled.notice.text, '会话：子代理 fixer 已完成');
  assert.equal(settled.running.text, `会话：${before - 1} 个子代理运行中`);

  // A row whose record was evicted is simply tracked again, never a crash.
  tracker.ingest('s', [taskRow('old', { delegationId: 'd-0', agent: 'fixer', status: 'running' }, { status: 'running' })], { create: true });
  assert.equal(tracker.hasRunning('s'), true);
});
