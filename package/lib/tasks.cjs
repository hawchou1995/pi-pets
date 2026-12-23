'use strict';

const { createDelegations, DELEGATION_TOOLS } = require('./delegations.cjs');
const { createTodoProgress, TODO_LOOKBACK_PAGES } = require('./todo-progress.cjs');
const { createSessionCards } = require('./session-cards.cjs');

const VALID_STATES = new Set(['idle', 'running', 'waiting', 'review', 'failed']);
const POLL_MS = 1200;
const DELEGATION_NOTICE_MS = 8000;
const MESSAGE_LIMIT = 80;
const CONTENT_LIMIT = 1200;
const MAX_CURSOR_PAGES_PER_POLL = 4;
const MAX_CURSOR_PAGES_AT_END = 32;
const MAX_TITLE_FETCHES = 2;
// Post-turn delegation settlement refresh: it runs on the ordinary poll tick
// for as long as the subagent keeps being confirmed as running. Only the pages
// per round, the single in-flight read per session and the retry backoff are
// bounded - there is no fixed attempt budget to give up on early.
const MAX_SETTLE_PAGES = 4;
const SETTLE_RETRY_BASE_MS = 5000;
const SETTLE_RETRY_MAX_MS = 60000;
const MAX_SESSION_LABELS = 64;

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

function isPermissionDenied(error) {
  if (!error || typeof error !== 'object') return false;
  return error.code === 'PERMISSION_DENIED' || error.errorCode === 'PERMISSION_DENIED' ||
    error.code === 'FORBIDDEN' || error.code === 'PLUGIN_PERMISSION_DENIED' ||
    error.errorCode === 'FORBIDDEN' || error.errorCode === 'PLUGIN_PERMISSION_DENIED';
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

function hasDelegationReceipt(message) {
  const tool = toolInfo(message);
  const sources = [tool?.result?.details, tool?.details, message?.toolResult?.details];
  for (const details of sources) {
    if (details && typeof details === 'object' && !Array.isArray(details) &&
        typeof details.delegationId === 'string' && details.delegationId.trim()) return true;
  }
  return false;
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
 * optional and never attempted unless explicitly declared in the manifest, and
 * without it no delegation evidence is read or reported either.
 *
 * The third argument is the independent subagent channel:
 * `{ running: null | { text, textEn }, notice: null | { state, text, textEn, at } }`.
 *
 * The fourth argument is test plumbing only: `pollMs` overrides the shared poll
 * tick and `now` overrides the clock used for retry backoff and delegation
 * staleness.
 */
async function startTasks(pi, notify, notifyDelegation = () => {}, options = {}) {
  if (typeof notify !== 'function') throw new TypeError('notify must be a function');
  const pushDelegation = typeof notifyDelegation === 'function' ? notifyDelegation : null;
  const pollMs = Number.isFinite(options?.pollMs) && options.pollMs > 0 ? options.pollMs : POLL_MS;
  const activePollMinMs = Math.max(pollMs, POLL_MS) - 150;
  const clock = typeof options?.now === 'function' ? options.now : () => Date.now();
  const cards = options?.cards ?? createSessionCards(pi, { now: clock });

  const active = new Map();
  const pendingAnchors = new Map();
  const removers = [];
  const canReadTranscript = hasTranscriptPermission(pi);
  // Session display names outlive their turn record so a delegation that
  // settles after the parent turn ended still names its own session.
  const sessionLabels = new Map();
  const watchers = new Map(); // sessionId -> { failures, retryAt, busy, promise }
  const delegations = canReadTranscript ? createDelegations({ label: labelsFor, now: clock }) : null;
  const todoTracker = canReadTranscript ? createTodoProgress() : null;
  // Sessions whose single bounded lookback already ran: it never repeats, so an
  // ordinary poll reads only the newest page again.
  const todoLookbackDone = new Set();
  // Optional host contract pi-pets/progress: only resolved when desktop.listOperations
  // declares it and desktop.control + session.read.all are present. Values are
  // authoritative per field; undefined means "unavailable, use the receipts".
  const hostProgress = new Map(); // sessionId -> { running?: int, todo?: {completed,total}|null }
  const progressSessions = new Set(); // sessions polled on the shared tick
  const progressInflight = new Set(); // at most one host progress request per session
  const progressRefresh = new Set(); // sessions owed one follow-up poll after an in-flight request
  const progressDenied = new Set(); // sessions the host refused: other sessions keep reading
  const hostPollWall = new Map(); // sessionId -> wall time of the last host progress request
  let progressSupport = null;
  if (typeof cards.setTodoProgress === 'function') cards.setTodoProgress(cardTodo);
  if (typeof cards.setRunningSubagents === 'function') cards.setRunningSubagents(cardRunning);
  if (typeof cards.setProgress === 'function') cards.setProgress(cardDelegation);
  let disposed = false;
  let pollTimer = null;
  // The turn record whose bubble this tracker actually sent last. It only
  // gates the start-notice correction below; per-session lifecycle, message
  // anchors and terminal bubbles stay keyed by each record itself.
  let lastEmittedRecord = null;

  function activeHasSession(sessionId) {
    for (const record of active.values()) if (record.sessionId === sessionId) return true;
    return false;
  }

  function hostRunning(sessionId) {
    const value = hostProgress.get(sessionId);
    return value && Number.isInteger(value.running) ? value.running : null;
  }

  function hostTodo(sessionId) {
    const value = hostProgress.get(sessionId);
    if (!value) return undefined;
    if (value.todo === null) return null;
    return value.todo && typeof value.todo === 'object' ? value.todo : undefined;
  }

  // The card's live numbers: an authoritative host field wins per field, an
  // omitted/unavailable field falls back to the structured transcript receipts.
  function cardRunning(sessionId) {
    if (!canReadTranscript) return null;
    const authoritative = hostRunning(sessionId);
    if (authoritative !== null) return authoritative;
    return delegations ? delegations.countRunning(sessionId) : null;
  }

  function cardTodo(sessionId) {
    const authoritative = hostTodo(sessionId);
    if (authoritative !== undefined) return authoritative;
    return todoTracker ? todoTracker.progress(sessionId) : null;
  }

  function hasKnownRunning(sessionId) {
    const count = cardRunning(sessionId);
    return (count || 0) > 0;
  }

  function hostProgressSupported() {
    if (disposed || !canReadTranscript) return Promise.resolve(false);
    if (typeof pi?.desktop?.invoke !== 'function' || typeof cards.supports !== 'function') return Promise.resolve(false);
    if (!progressSupport) {
      progressSupport = Promise.resolve()
        .then(() => cards.supports('pi-pets/progress'))
        .then((value) => value === true)
        .catch(() => false);
    }
    return progressSupport;
  }

  function clearHostFields(sessionId) {
    if (hostProgress.delete(sessionId) && delegations) publishDelegations();
  }

  function trackProgress(sessionId) {
    if (!sessionId || disposed) return;
    progressSessions.add(sessionId);
    while (progressSessions.size > MAX_SESSION_LABELS) {
      const oldest = progressSessions.values().next().value;
      progressSessions.delete(oldest);
    }
  }

  function untrackProgress(sessionId) {
    progressSessions.delete(sessionId);
    hostPollWall.delete(sessionId);
  }

  // A refusal (scope or permission) applies to that one session only: other sessions the
  // plugin may still read keep their host progress.
  function denyProgress(sessionId) {
    progressDenied.add(sessionId);
    while (progressDenied.size > MAX_SESSION_LABELS) progressDenied.delete(progressDenied.values().next().value);
    untrackProgress(sessionId);
  }

  /**
   * One-shot host progress request that never drops a trailing turn-end refresh: if a
   * request for the session is already in flight, exactly one follow-up runs after it
   * settles, so a stale answer cannot hide helpers that arrived before the turn ended.
   */
  function requestHostProgress(sessionId) {
    if (disposed || typeof sessionId !== 'string' || !sessionId) return;
    if (progressInflight.has(sessionId)) {
      progressRefresh.add(sessionId);
      while (progressRefresh.size > MAX_SESSION_LABELS) progressRefresh.delete(progressRefresh.values().next().value);
      return;
    }
    void pollHostProgress(sessionId);
  }

  async function pollHostProgress(sessionId) {
    if (disposed || typeof sessionId !== 'string' || !sessionId) return false;
    if (progressInflight.has(sessionId)) return false;
    if (progressDenied.has(sessionId)) return false;
    if (!(await hostProgressSupported())) return false;
    if (disposed || progressInflight.has(sessionId) || progressDenied.has(sessionId)) return false;
    progressInflight.add(sessionId);
    hostPollWall.set(sessionId, Date.now());
    let result;
    try {
      result = await pi.desktop.invoke({ operation: 'pi-pets/progress', args: [sessionId] });
    } catch (error) {
      if (isPermissionDenied(error)) denyProgress(sessionId);
      clearHostFields(sessionId);
      return false;
    } finally {
      progressInflight.delete(sessionId);
      if (progressRefresh.delete(sessionId) && !disposed) {
        queueMicrotask(() => { if (!disposed && !progressDenied.has(sessionId)) void pollHostProgress(sessionId); });
      }
    }
    if (disposed) return false;
    if (!result || typeof result !== 'object' || result.ok === false || result.error) {
      if (isPermissionDenied(result)) denyProgress(sessionId);
      clearHostFields(sessionId);
      return false;
    }
    let changed = false;
    const next = { ...(hostProgress.get(sessionId) || {}) };
    if (Object.prototype.hasOwnProperty.call(result, 'runningSubagents') &&
        Number.isInteger(result.runningSubagents) && result.runningSubagents >= 0) {
      const running = result.runningSubagents;
      if (next.running !== running) changed = true;
      next.running = running;
      if (running === 0 && delegations?.clearSession) {
        if (delegations.clearSession(sessionId)) changed = true;
      }
    } else if (next.running !== undefined) {
      delete next.running;
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(result, 'todoProgress')) {
      const todo = result.todoProgress;
      if (todo === null) {
        if (next.todo !== null) changed = true;
        next.todo = null;
        if (todoTracker?.clearSession) todoTracker.clearSession(sessionId);
      } else if (todo && typeof todo === 'object' &&
          Number.isInteger(todo.completed) && Number.isInteger(todo.total) &&
          todo.completed >= 0 && todo.total >= 0 && todo.completed <= todo.total) {
        const value = todo.total < 1 ? null : { completed: todo.completed, total: todo.total };
        if (JSON.stringify(next.todo) !== JSON.stringify(value)) changed = true;
        next.todo = value;
        if (value === null && todoTracker?.clearSession) todoTracker.clearSession(sessionId);
      } else if (next.todo !== undefined) {
        delete next.todo;
        changed = true;
      }
    } else if (next.todo !== undefined) {
      delete next.todo;
      changed = true;
    }
    if (next.running === undefined && next.todo === undefined) hostProgress.delete(sessionId);
    else hostProgress.set(sessionId, next);
    if (changed && delegations) publishDelegations();
    // Keep the bounded post-turn refresh in step with what the host reports.
    if (hasKnownRunning(sessionId)) {
      if (!activeHasSession(sessionId)) ensureWatcher(sessionId);
      trackProgress(sessionId);
    } else if (!activeHasSession(sessionId)) {
      stopWatcher(sessionId);
    }
    return changed;
  }

  function rememberLabel(sessionId, title) {
    if (!sessionId) return;
    const value = oneLine(typeof title === 'string' ? title : '', 64);
    if (!value) return;
    sessionLabels.delete(sessionId);
    sessionLabels.set(sessionId, value);
    while (sessionLabels.size > MAX_SESSION_LABELS) sessionLabels.delete(sessionLabels.keys().next().value);
  }

  function labelsFor(sessionId) {
    const title = sessionLabels.get(sessionId) || '';
    return { zh: title || '本轮', en: title || 'This turn' };
  }

  function publishDelegations() {
    if (!delegations || !pushDelegation || disposed) return;
    const next = delegations.next();
    if (!next) return;
    try {
      pushDelegation(next);
    } catch { /* UI delivery is best effort */ }
  }

  /**
   * Per-session second line for the session card: only this session's running
   * subagent count and its own unexpired terminal notice (8 s from `at`).
   * Titles, delegation IDs and subagent text never appear here.
   */
  function cardDelegation(sessionId) {
    if (!delegations || disposed) return null;
    const count = cardRunning(sessionId) || 0;
    const notice = typeof delegations.sessionNotice === 'function' ? delegations.sessionNotice(sessionId) : null;
    const fresh = notice && clock() - notice.at < DELEGATION_NOTICE_MS ? notice : null;
    const zh = [];
    const en = [];
    if (count > 0) {
      zh.push(`${count} 个子代理运行中`);
      en.push(`${count} subagent${count > 1 ? 's' : ''} running`);
    }
    if (fresh) {
      zh.push(fresh.text);
      en.push(fresh.textEn);
    }
    if (!zh.length) return null;
    return { zh: zh.join(' · '), en: en.join(' · ') };
  }

  function send(state, text, textEn, kind) {
    if (disposed || !VALID_STATES.has(state)) return;
    try {
      notify({ state, text: oneLine(text, 220), textEn: oneLine(textEn, 220) }, kind);
    } catch { /* UI delivery is best effort */ }
  }

  function emit(record, state, body, noticeClass, bodyEn = body) {
    const kind = noticeClass.split(':', 1)[0];
    // The card keeps title and body apart; terminal cards are finished in end().
    if (!['completed', 'failed', 'aborted'].includes(kind)) {
      cards.update(record.sessionId, record.turnId, { state, text: body, textEn: bodyEn });
    }
    const key = `${state}\u0000${noticeClass}`;
    if (record.lastNotice === key) return;
    record.lastNotice = key;
    send(state, `${taskName(record)}：${body}`, `${taskNameEn(record)}: ${bodyEn}`, kind);
    lastEmittedRecord = record;
  }

  function taskName(record) {
    return record.title || '本轮';
  }

  function taskNameEn(record) {
    return record.title || 'This turn';
  }

  const STARTED_NOTICE = 'running\u0000started';

  /**
   * The bubble title is the PI session title, never the prompt or first user
   * line. A resolved title may only correct the start notice while that notice
   * is still this turn's latest status, the turn is still current, and this
   * tracker's last emitted bubble still belongs to this same turn; otherwise it
   * surfaces with the next status, so a late lookup can never rewrite a
   * waiting/completed bubble or re-open its own start over another session's
   * visible turn.
   */
  function setTitle(record, title) {
    if (!title || disposed) return;
    const changed = record.title !== title;
    record.title = title;
    rememberLabel(record.sessionId, title);
    cards.title(record.sessionId, record.turnId, title);
    if (!changed || !record.startedNoticeSent || record.ending) return;
    if (record.lastNotice !== STARTED_NOTICE) return;
    if (lastEmittedRecord !== record) return;
    if (active.get(turnKey(record.sessionId, record.turnId)) !== record) return;
    emit(record, 'running', '已开始', `started:${title}`, 'started');
  }

  function needsPolling() {
    if (watchers.size > 0) return true;
    if (progressSessions.size > 0) return true;
    return [...active.values()].some((record) => record.anchorId && !record.anchorInvalid && !record.readDisabled);
  }

  /**
   * One shared poll tick for both feeds: anchored turn records and the
   * settlement refresh of sessions whose delegations are still running. Each
   * session runs at most one read at a time, the tick is the base frequency,
   * and a failing read backs off inside pollWatcher.
   */
  function ensurePollTimer() {
    if (!canReadTranscript || pollTimer || disposed) return;
    if (!needsPolling()) return;
    pollTimer = setInterval(() => {
      // Active main turns keep the production transcript cadence even when the test tick is
      // faster; the 150 ms slack absorbs timer jitter so a 1200 ms tick is never skipped.
      const wall = Date.now();
      for (const record of active.values()) {
        if (record.anchorId && !record.anchorInvalid && !record.readDisabled &&
            wall - record.lastPollWall >= activePollMinMs) void pollRecord(record);
      }
      for (const [sessionId, watcher] of [...watchers]) void pollWatcher(sessionId, watcher);
      // Optional host progress shares this one bounded tick: at most one request per
      // session in flight, and only sessions that still have a card being followed.
      for (const sessionId of [...progressSessions]) {
        if (!activeHasSession(sessionId) && !watchers.has(sessionId)) {
          progressSessions.delete(sessionId);
          hostPollWall.delete(sessionId);
          continue;
        }
        // Active main turns refresh host progress at the production cadence (same pacing
        // as their transcript poll); finished sessions with a watcher follow every tick.
        if (activeHasSession(sessionId) && wall - (hostPollWall.get(sessionId) || 0) < activePollMinMs) continue;
        void pollHostProgress(sessionId);
      }
    }, pollMs);
    pollTimer.unref?.();
  }

  function stopPollTimerIfIdle() {
    if (pollTimer && !needsPolling()) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /**
   * Reads the PI session title for the exact observed session ID. Called once
   * at turn start (the start path never awaits it) and once more at the
   * terminal event, so a rename before the turn ends is honored. A missing
   * permission, a wrong session ID, a missing title, or a failed lookup all
   * keep the 本轮/This turn fallback in place and never disable transcript
   * steps.
   */
  async function sessionTitle(record, refresh = false) {
    if (!canReadTranscript || disposed || typeof pi?.session?.get !== 'function') return;
    if (record.sessionTitlePromise) await record.sessionTitlePromise;
    if (record.sessionTitlePromise || record.titleFetches >= MAX_TITLE_FETCHES) return;
    if (!refresh && record.titleFetches > 0) return;
    record.titleFetches += 1;
    const pending = (async () => {
      try {
        const session = await pi.session.get({ sessionId: record.sessionId });
        const returnedId = session?.sessionId ?? session?.id;
        if (returnedId && returnedId !== record.sessionId) return;
        if (typeof session?.title === 'string') setTitle(record, oneLine(session.title, 64));
      } catch { /* the title is cosmetic: a failed lookup keeps transcript steps alive */ }
    })();
    record.sessionTitlePromise = pending;
    try { await pending; } finally { if (record.sessionTitlePromise === pending) record.sessionTitlePromise = null; }
  }

  async function readPage(sessionId, cursor) {
    const input = {
      sessionId,
      order: 'desc',
      limit: MESSAGE_LIMIT,
      contentLimit: CONTENT_LIMIT,
    };
    if (cursor) input.cursor = cursor;
    return pi.session.listMessages(input);
  }

  /**
   * One bounded lookback for a checklist committed before the current turn
   * anchor. It reuses the poll's own page reads, runs at most once per session
   * and stops at the first page carrying a committed TodoWrite receipt.
   */
  async function lookbackTodo(sessionId, latestPage) {
    if (!todoTracker || todoTracker.known(sessionId) || todoLookbackDone.has(sessionId)) return;
    todoLookbackDone.add(sessionId);
    while (todoLookbackDone.size > MAX_SESSION_LABELS) todoLookbackDone.delete(todoLookbackDone.values().next().value);
    let cursor = latestPage?.nextCursor || null;
    const visited = new Set();
    for (let pageCount = 0; pageCount < TODO_LOOKBACK_PAGES && cursor && !visited.has(cursor) && !disposed; pageCount += 1) {
      visited.add(cursor);
      const page = await readPage(sessionId, cursor);
      if (disposed) return;
      if (todoTracker.ingest(sessionId, listItems(page))) return;
      cursor = page?.nextCursor || null;
    }
  }

  async function pollRecord(record, forceAfterCurrent = false) {
    if (!canReadTranscript || !record.anchorId || record.anchorInvalid || record.readDisabled ||
        typeof pi?.session?.listMessages !== 'function' || disposed) return;
    if (record.pollPromise) {
      await record.pollPromise;
      if (forceAfterCurrent) return pollRecord(record, true);
      return;
    }
    record.lastPollWall = Date.now();
    record.pollPromise = (async () => {
      try {
        const latestPage = await readPage(record.sessionId, null);
        const latest = listItems(latestPage);
        let candidates = mergeById(latest, record.scannedItems);
        let match = currentTurnMessages(candidates, record.anchorId);
        if (!match.found && (match.superseded || candidates.some((message) => message.role === 'user'))) {
          record.anchorInvalid = true;
          record.scannedItems = [];
          record.scanCursor = null;
          record.result = '';
          stopPollTimerIfIdle();
          return;
        }

        let cursor = record.scanCursor || latestPage?.nextCursor || null;
        const visited = new Set();
        const pageBudget = forceAfterCurrent ? MAX_CURSOR_PAGES_AT_END : MAX_CURSOR_PAGES_PER_POLL;
        let pageCount = 0;
        while (!match.found && cursor && pageCount < pageBudget && !visited.has(cursor)) {
          visited.add(cursor);
          const page = await readPage(record.sessionId, cursor);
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
            return;
          }
          cursor = page?.nextCursor || null;
          record.scanCursor = cursor;
        }

        if (!match.found) {
          record.scannedItems = candidates;
          record.scanCursor = cursor;
          record.result = '';
          return; // bounded batch exhausted; the next poll resumes from its cursor
        }

        record.scannedItems = [];
        record.scanCursor = null;
        // Live, anchored rows are the only source that may create a delegation;
        // Task/TaskWait/TaskList/TaskStop never surface as generic tool bubbles.
        if (delegations) {
          delegations.ingest(record.sessionId, match.messages, { create: true, createAggregate: true });
          publishDelegations();
        }
        if (todoTracker) {
          todoTracker.ingest(record.sessionId, match.messages);
          if (!todoTracker.known(record.sessionId)) await lookbackTodo(record.sessionId, latestPage);
        }
        for (const message of match.messages) {
          const tool = toolInfo(message);
          const name = oneLine(tool?.name, 48);
          const status = String(tool?.status ?? '').toLowerCase();
          if (!name || !['running', 'streaming', 'success', 'error'].includes(status)) continue;
          const classKey = name.toLowerCase();
          if (classKey === 'todowrite') continue; // structured checklist progress, never a generic bubble
          if (DELEGATION_TOOLS.has(classKey)) continue; // owned by the delegation feed
          if (hasDelegationReceipt(message)) continue; // delegation-shaped rows never become generic bubbles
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
            emit(record, waitingForUser ? 'waiting' : 'running', action, `tool:${classKey}`, actionEn);
          }
        }
        const last = match.messages.filter((message) => message?.role === 'assistant' || message?.role === 'tool').at(-1);
        record.result = last?.role === 'assistant' ? assistantResult(last) : '';
      } catch {
        record.readDisabled = true;
        record.scanCursor = null;
        record.scannedItems = [];
        stopPollTimerIfIdle();
      }
    })();
    try { await record.pollPromise; } finally { record.pollPromise = null; }
  }

  /**
   * Settlement refresh for a session whose turn record is already gone while its
   * delegations are still known running. It deliberately bypasses the anchor
   * rules (a newer user message must not block the update) and ingests with
   * create:false, so replayed history can never fabricate or re-announce a
   * delegation.
   *
   * There is no attempt budget: the refresh keeps running on the shared poll
   * tick for as long as the host keeps confirming the delegation as running. It
   * stops only when the delegation tracker reports no running delegation left -
   * a real terminal state arrived, or a running one lost its evidence and
   * expired on its own clock.
   */
  function ensureWatcher(sessionId) {
    if (!delegations || !canReadTranscript || disposed) return;
    if (typeof pi?.session?.listMessages !== 'function') return;
    if (!hasKnownRunning(sessionId)) {
      stopWatcher(sessionId);
      return;
    }
    if (!watchers.has(sessionId)) {
      watchers.set(sessionId, { failures: 0, retryAt: 0, busy: false, promise: null });
    }
    if (!activeHasSession(sessionId)) trackProgress(sessionId);
    ensurePollTimer();
  }

  /**
   * Leaving the refresh publishes the current snapshot, so a running line whose
   * evidence is gone clears instead of being replaced by an invented terminal
   * state, and nothing is left ticking afterwards.
   */
  function stopWatcher(sessionId) {
    const removed = watchers.delete(sessionId);
    if (removed) publishDelegations();
    if (!activeHasSession(sessionId)) untrackProgress(sessionId);
    stopPollTimerIfIdle();
  }

  async function pollWatcher(sessionId, watcher) {
    if (!delegations || disposed) return;
    // Checked before the backoff, so an expired or settled delegation ends the
    // refresh on the first tick after its evidence is gone.
    if (!hasKnownRunning(sessionId)) {
      stopWatcher(sessionId);
      return;
    }
    if (watcher.busy) return; // at most one in-flight read per session
    if (clock() < watcher.retryAt) return; // bounded retry frequency
    let failed = false;
    watcher.busy = true;
    const pending = (async () => {
      try {
        const visited = new Set();
        let cursor = null;
        let pages = 0;
        while (pages < MAX_SETTLE_PAGES && !disposed) {
          const page = await readPage(sessionId, cursor);
          if (disposed) return; // unload discards a slow return
          pages += 1;
          // Only the newest page may add a late running helper (bounded post-turn
          // window); older pages stay update-only, and terminal rows never create.
          const options = pages === 1
            ? { create: true, createAggregate: true, createRunningOnly: true }
            : { create: false };
          delegations.ingest(sessionId, listItems(page), options);
          publishDelegations();
          if (!hasKnownRunning(sessionId)) return;
          cursor = page?.nextCursor || null;
          if (!cursor || visited.has(cursor)) return;
          visited.add(cursor);
        }
      } catch {
        // An unreadable or malformed transcript is missing evidence, never a
        // subagent failure: back off, keep the running line, and retry.
        failed = true;
        watcher.failures += 1;
        watcher.retryAt = clock() +
          Math.min(SETTLE_RETRY_MAX_MS, SETTLE_RETRY_BASE_MS * 2 ** (watcher.failures - 1));
      }
    })();
    watcher.promise = pending;
    try { await pending; } finally {
      if (watcher.promise === pending) watcher.promise = null;
      watcher.busy = false;
      if (disposed) return;
      if (!failed) {
        watcher.failures = 0;
        watcher.retryAt = 0;
      }
      if (!hasKnownRunning(sessionId)) stopWatcher(sessionId);
    }
  }

  function start(payload) {
    if (!hasTurnIdentity(payload)) return;
    const sessionId = payload.sessionId.trim();
    const turnId = payload.turnId.trim();
    const key = turnKey(sessionId, turnId);
    if (active.has(key)) return;
    const record = {
      sessionId, turnId, title: '', titleFetches: 0, result: '', lastNotice: '',
      anchorId: '', anchorInvalid: false, readDisabled: false,
      scannedItems: [], scanCursor: null,
      sessionTitlePromise: null, pollPromise: null, seenTools: new Set(), startedNoticeSent: false,
      lastPollWall: 0,
    };
    active.set(key, record);
    cards.start({ sessionId, turnId, title: record.title });
    trackProgress(sessionId);
    ensurePollTimer();
    void pollHostProgress(sessionId);
    const anchorId = pendingAnchors.get(key);
    if (anchorId) {
      pendingAnchors.delete(key);
      record.anchorId = anchorId;
      void pollRecord(record);
      ensurePollTimer();
    }
    emit(record, 'running', '已开始', 'started', 'started');
    record.startedNoticeSent = true;
    // The lookup for this exact observed session ID is kicked here without
    // blocking the start event; its result only lands in a later status.
    void sessionTitle(record);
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
    void pollHostProgress(sessionId);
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
      // One bounded refresh after the final transcript read so a rename made
      // before the turn ended is honored; an in-flight lookup is reused.
      await sessionTitle(record, true);
    }
    if (disposed || active.get(key) !== record) return;
    active.delete(key);
    pendingAnchors.delete(key);
    // The ordinary turn record is gone; a session that still holds known-running
    // delegations keeps the settlement refresh alive until they really settle.
    ensureWatcher(sessionId);
    stopPollTimerIfIdle();

    const reason = String(payload.reason ?? '').toLowerCase();
    if (['error', 'failed', 'failure'].includes(reason)) {
      emit(record, 'failed', '执行失败', 'failed', 'failed');
      await cards.finish(sessionId, turnId, { state: 'failed', kind: 'failed', text: '执行失败', textEn: 'failed' });
    } else if (['aborted', 'abort', 'cancelled', 'canceled', 'stopped', 'interrupted'].includes(reason)) {
      emit(record, 'idle', '已中止', 'aborted', 'aborted');
      await cards.finish(sessionId, turnId, { state: 'idle', kind: 'aborted', text: '已中止', textEn: 'aborted' });
    } else {
      const result = record.result || '本轮已结束';
      const resultEn = record.result || 'this turn ended';
      emit(record, 'review', result, 'completed', resultEn);
      await cards.finish(sessionId, turnId, { state: 'review', kind: 'completed', text: result, textEn: resultEn });
    }
    // One trailing host-progress check after the turn ended; if helpers remain
    // running the shared tick keeps following until the host clears them.
    if (canReadTranscript && !disposed) {
      requestHostProgress(sessionId);
      if (!hasKnownRunning(sessionId) && !watchers.has(sessionId)) untrackProgress(sessionId);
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
    watchers.clear();
    progressSessions.clear();
    progressInflight.clear();
    progressRefresh.clear();
    progressDenied.clear();
    hostPollWall.clear();
    hostProgress.clear();
    progressSupport = null;
    delegations?.clear();
    todoTracker?.clear();
    todoLookbackDone.clear();
    if (typeof cards.setProgress === 'function') cards.setProgress(null);
    if (typeof cards.setTodoProgress === 'function') cards.setTodoProgress(null);
    if (typeof cards.setRunningSubagents === 'function') cards.setRunningSubagents(null);
    cards.clear();
    for (const remove of removers.splice(0)) {
      try { await remove(); } catch { /* host may have already removed the listener */ }
    }
  };
}

module.exports = { startTasks };
