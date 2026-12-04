'use strict';

const VALID_STATES = new Set(['idle', 'running', 'waiting', 'review', 'failed']);
const POLL_MS = 1200;
const MESSAGE_LIMIT = 80;
const CONTENT_LIMIT = 1200;
const MAX_CURSOR_PAGES_PER_POLL = 4;
const MAX_CURSOR_PAGES_AT_END = 32;

function oneLine(value, limit = 180) {
  if (typeof value !== 'string') return '';
  return [...value.replace(/\s+/g, ' ').trim()].slice(0, limit).join('');
}

function visibleText(content) {
  if (typeof content === 'string') return oneLine(content);
  if (!Array.isArray(content)) return '';
  return oneLine(content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' '));
}

function taskTitle(message) {
  const direct = oneLine(message?.title || message?.taskName, 64);
  if (direct) return direct;
  if ((message?.role ?? message?.author) !== 'user') return '';
  const text = visibleText(message.content ?? message.text);
  return oneLine(text.split(/[\r\n.!?。！？]/, 1)[0], 64);
}

function assistantResult(message) {
  if (!message || message.role !== 'assistant' || message.tool) return '';
  const text = visibleText(message.content);
  if (!text || /^(?:done|completed|finished|本轮已结束|已完成)[。.!！]*$/i.test(text)) return '';
  return oneLine(text, 180);
}

function hasTurnIdentity(payload) {
  return payload && typeof payload.sessionId === 'string' && payload.sessionId.trim() &&
    typeof payload.turnId === 'string' && payload.turnId.trim();
}

function turnKey(sessionId, turnId) {
  return `${sessionId}\u0000${turnId}`;
}

function hasTranscriptPermission(pi) {
  try {
    return pi?.plugin?.getManifest?.()?.permissions?.includes('session.read.all') === true;
  } catch {
    return false;
  }
}

function listItems(result) {
  return Array.isArray(result?.items) ? result.items : [];
}

function mergeById(newer, older) {
  const seen = new Set();
  const merged = [];
  for (const message of [...newer, ...older]) {
    if (!message || typeof message.id !== 'string' || !message.id || seen.has(message.id)) continue;
    seen.add(message.id);
    merged.push(message);
  }
  return merged;
}

function toolInfo(message) {
  if (message?.tool && typeof message.tool === 'object') return message.tool;
  if (message?.role === 'tool') {
    return {
      name: message.toolName,
      callId: message.toolCallId,
      status: message.toolStatus ?? message.status,
    };
  }
  return null;
}

/**
 * Correlates transcript rows by the persisted user-message ID, not by a
 * nonexistent message.turnId. Newer user messages invalidate the old anchor.
 */
function currentTurnMessages(items, anchorId) {
  const anchorIndex = items.findIndex((message) => message?.id === anchorId && message.role === 'user');
  if (anchorIndex < 0) return { found: false, superseded: false };
  const newer = items.slice(0, anchorIndex);
  if (newer.some((message) => message?.role === 'user')) {
    return { found: false, superseded: true };
  }
  return { found: true, superseded: false, anchor: items[anchorIndex], messages: newer.reverse() };
}

/**
 * Reads only active, anchored turns. session.observe gates the lifecycle and
 * user-message events; session.read.all gates get/listMessages. The latter is
 * optional and never attempted unless explicitly declared in the manifest.
 */
async function startTasks(pi, notify) {
  if (typeof notify !== 'function') throw new TypeError('notify must be a function');

  const active = new Map();
  const pendingAnchors = new Map();
  const removers = [];
  const canReadTranscript = hasTranscriptPermission(pi);
  let disposed = false;
  let pollTimer = null;

  function send(state, text, textEn = text) {
    if (disposed || !VALID_STATES.has(state)) return;
    try {
      notify({ state, text: oneLine(text, 220), textEn: oneLine(textEn, 220) });
    } catch { /* UI delivery is best effort */ }
  }

  function emit(record, state, text, noticeClass, textEn = text) {
    const key = `${state}\u0000${noticeClass}`;
    if (record.lastNotice === key) return;
    record.lastNotice = key;
    send(state, text, textEn);
  }

  function taskName(record) {
    return record.title || '本轮';
  }

  function taskNameEn(record) {
    return record.title || 'This turn';
  }

  function setTitle(record, title, priority) {
    if (!title || priority <= record.titlePriority) return;
    record.title = title;
    record.titlePriority = priority;
    if (record.startedNoticeSent && !record.ending) {
      emit(record, 'running', `${title}：已开始`, `title:${title}`, `${title}: started`);
    }
  }

  function ensurePollTimer() {
    if (!canReadTranscript || pollTimer || disposed) return;
    if (![...active.values()].some((record) => record.anchorId && !record.anchorInvalid && !record.readDisabled)) return;
    pollTimer = setInterval(() => {
      for (const record of active.values()) {
        if (record.anchorId && !record.anchorInvalid && !record.readDisabled) void pollRecord(record);
      }
    }, POLL_MS);
    pollTimer.unref?.();
  }

  function stopPollTimerIfIdle() {
    if (pollTimer && ![...active.values()].some((record) => record.anchorId && !record.anchorInvalid && !record.readDisabled)) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function sessionTitle(record) {
    if (!canReadTranscript || record.readDisabled || typeof pi?.session?.get !== 'function' || record.sessionTitlePromise) {
      return record.sessionTitlePromise;
    }
    record.sessionTitlePromise = (async () => {
      try {
        const session = await pi.session.get({ sessionId: record.sessionId });
        const returnedId = session?.sessionId ?? session?.id;
        if ((!returnedId || returnedId === record.sessionId) && typeof session?.title === 'string') {
          setTitle(record, oneLine(session.title, 64), 1);
        }
      } catch {
        record.readDisabled = true;
        stopPollTimerIfIdle();
      }
    })();
    return record.sessionTitlePromise;
  }

  async function readPage(record, cursor) {
    const input = {
      sessionId: record.sessionId,
      order: 'desc',
      limit: MESSAGE_LIMIT,
      contentLimit: CONTENT_LIMIT,
    };
    if (cursor) input.cursor = cursor;
    return pi.session.listMessages(input);
  }

  async function pollRecord(record, forceAfterCurrent = false) {
    if (!canReadTranscript || !record.anchorId || record.anchorInvalid || record.readDisabled ||
        typeof pi?.session?.listMessages !== 'function' || disposed) return;
    if (record.pollPromise) {
      await record.pollPromise;
      if (forceAfterCurrent) return pollRecord(record, true);
      return;
    }
    record.pollPromise = (async () => {
      try {
        const latestPage = await readPage(record, null);
        const latest = listItems(latestPage);
        let candidates = mergeById(latest, record.scannedItems);
        let match = currentTurnMessages(candidates, record.anchorId);
        if (!match.found && (match.superseded || candidates.some((message) => message.role === 'user'))) {
          record.anchorInvalid = true;
          record.scannedItems = [];
          record.scanCursor = null;
          record.result = '';
          stopPollTimerIfIdle();
          await sessionTitle(record);
          return;
        }

        let cursor = record.scanCursor || latestPage?.nextCursor || null;
        const visited = new Set();
        const pageBudget = forceAfterCurrent ? MAX_CURSOR_PAGES_AT_END : MAX_CURSOR_PAGES_PER_POLL;
        let pageCount = 0;
        while (!match.found && cursor && pageCount < pageBudget && !visited.has(cursor)) {
          visited.add(cursor);
          const page = await readPage(record, cursor);
          pageCount += 1;
          record.scannedItems = mergeById(record.scannedItems, listItems(page));
          candidates = mergeById(latest, record.scannedItems);
          match = currentTurnMessages(candidates, record.anchorId);
          if (!match.found && (match.superseded || candidates.some((message) => message.role === 'user'))) {
            record.anchorInvalid = true;
            record.scannedItems = [];
            record.scanCursor = null;
            record.result = '';
            stopPollTimerIfIdle();
            await sessionTitle(record);
            return;
          }
          cursor = page?.nextCursor || null;
          record.scanCursor = cursor;
        }

        if (!match.found) {
          record.scannedItems = candidates;
          record.scanCursor = cursor;
          record.result = '';
          await sessionTitle(record);
          return; // bounded batch exhausted; the next poll resumes from its cursor
        }

        record.scannedItems = [];
        record.scanCursor = null;
        setTitle(record, taskTitle(match.anchor), 3);
        for (const message of match.messages) {
          const tool = toolInfo(message);
          const name = oneLine(tool?.name, 48);
          const status = String(tool?.status ?? '').toLowerCase();
          if (!name || !['running', 'streaming', 'success', 'error'].includes(status)) continue;
          const classKey = name.toLowerCase();
          if (record.seenTools.has(classKey)) continue;
          record.seenTools.add(classKey);
          const waitingForUser = ['asktool', 'askuser'].includes(classKey) &&
            (status === 'running' || status === 'streaming');
          const action = waitingForUser ? '等待用户' :
            status === 'running' || status === 'streaming' ? `正在执行 ${name}` :
              status === 'error' ? `${name} 返回错误` : `已完成 ${name}`;
          const actionEn = waitingForUser ? 'waiting for user' :
            status === 'running' || status === 'streaming' ? `running ${name}` :
              status === 'error' ? `${name} returned an error` : `completed ${name}`;
          if (!record.ending) {
            emit(record, waitingForUser ? 'waiting' : 'running',
              `${taskName(record)}：${action}`, `tool:${classKey}`, `${taskNameEn(record)}: ${actionEn}`);
          }
        }
        const last = match.messages.filter((message) => message?.role === 'assistant' || message?.role === 'tool').at(-1);
        record.result = last?.role === 'assistant' ? assistantResult(last) : '';
        if (!record.title) await sessionTitle(record);
      } catch {
        record.readDisabled = true;
        record.scanCursor = null;
        record.scannedItems = [];
        stopPollTimerIfIdle();
      }
    })();
    try { await record.pollPromise; } finally { record.pollPromise = null; }
  }

  function start(payload) {
    if (!hasTurnIdentity(payload)) return;
    const sessionId = payload.sessionId.trim();
    const turnId = payload.turnId.trim();
    const key = turnKey(sessionId, turnId);
    if (active.has(key)) return;
    const record = {
      sessionId, turnId, title: '', titlePriority: 0, result: '', lastNotice: '',
      anchorId: '', anchorInvalid: false, readDisabled: false,
      scannedItems: [], scanCursor: null,
      sessionTitlePromise: null, pollPromise: null, seenTools: new Set(), startedNoticeSent: false,
    };
    setTitle(record, taskTitle(payload), 2);
    active.set(key, record);
    const anchorId = pendingAnchors.get(key);
    if (anchorId) {
      pendingAnchors.delete(key);
      record.anchorId = anchorId;
      void pollRecord(record);
      ensurePollTimer();
    }
    emit(record, 'running', `${taskName(record)}：已开始`, 'started', `${taskNameEn(record)}: started`);
    record.startedNoticeSent = true;
  }

  async function userMessagePersisted(payload) {
    if (!hasTurnIdentity(payload) || typeof payload.messageId !== 'string' || !payload.messageId) return;
    const sessionId = payload.sessionId.trim();
    const turnId = payload.turnId.trim();
    const key = turnKey(sessionId, turnId);
    const record = active.get(key);
    if (!record) {
      pendingAnchors.set(key, payload.messageId);
      while (pendingAnchors.size > 64) pendingAnchors.delete(pendingAnchors.keys().next().value);
      return;
    }
    if (record.anchorId && record.anchorId !== payload.messageId) {
      record.anchorInvalid = true;
      record.result = '';
      record.scannedItems = [];
      record.scanCursor = null;
      stopPollTimerIfIdle();
      return;
    }
    record.anchorId = payload.messageId;
    await pollRecord(record);
    ensurePollTimer();
  }

  async function end(payload) {
    if (!hasTurnIdentity(payload)) return;
    const sessionId = payload.sessionId.trim();
    const turnId = payload.turnId.trim();
    const key = turnKey(sessionId, turnId);
    const record = active.get(key);
    if (!record || record.ending) return;
    record.ending = true;

    if (canReadTranscript) {
      if (record.anchorId) await pollRecord(record, true);
      if (!record.title) await sessionTitle(record);
    }
    if (disposed || active.get(key) !== record) return;
    active.delete(key);
    pendingAnchors.delete(key);
    stopPollTimerIfIdle();

    const name = taskName(record);
    const nameEn = taskNameEn(record);
    const reason = String(payload.reason ?? '').toLowerCase();
    if (['error', 'failed', 'failure'].includes(reason)) {
      emit(record, 'failed', `${name}：执行失败`, 'failed', `${nameEn}: failed`);
    } else if (['aborted', 'abort', 'cancelled', 'canceled', 'stopped', 'interrupted'].includes(reason)) {
      emit(record, 'idle', `${name}：已中止`, 'aborted', `${nameEn}: aborted`);
    } else {
      const result = record.result || '本轮已结束';
      const resultEn = record.result || 'this turn ended';
      emit(record, 'review', `${name}：${result}`, 'completed', `${nameEn}: ${resultEn}`);
    }
  }

  const on = pi?.events?.on;
  const off = pi?.events?.off;
  if (typeof on === 'function') {
    for (const [eventName, handler] of [
      ['session:turnStarted', start],
      ['session:userMessagePersisted', userMessagePersisted],
      ['session:turnEnded', end],
    ]) {
      try {
        const subscription = on.call(pi.events, eventName, handler);
        if (typeof subscription === 'function') removers.push(subscription);
        else if (typeof off === 'function') removers.push(() => off.call(pi.events, eventName, handler));
      } catch {
        // Missing/revoked session.observe permission degrades to no task feed.
      }
    }
  }

  return async function stopTasks() {
    if (disposed) return;
    disposed = true;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    active.clear();
    pendingAnchors.clear();
    for (const remove of removers.splice(0)) {
      try { await remove(); } catch { /* host may have already removed the listener */ }
    }
  };
}

module.exports = { startTasks };
