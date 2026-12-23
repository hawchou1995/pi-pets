'use strict';

/**
 * Session cards feed for the pet widget.
 *
 * Each card is keyed by session ID and carries the newest observed turn of
 * that session only. The title is the PI session title (fallback 本轮), the
 * body is the short status line without the title prefix, and a terminal
 * card keeps `kind` (completed | failed | aborted) so the renderer can offer a
 * reply without treating the whole list as live.
 *
 * Actions are advertised only for verified host operations: the manifest must
 * declare desktop.control, pi.desktop.invoke must exist, and when the host
 * publishes pi.desktop.listOperations() the operation has to be listed. The
 * host returns an array of { id, description, risk } entries (older shapes may
 * be strings or { operations: [...] }); every shape is normalised to its id.
 * `session/open` (args: [sessionId]), `agent/prompt`
 * (args: [{ sessionId, content, messageId }]) and `agent/abort`
 * (args: [{ sessionId, turnId, scope: 'turn' }], never 'all') are the verified
 * operations. A permission denial closes the affected operation.
 *
 * Widget navigation is offered only through operations the host actually
 * declares: New task prefers the standard `ui/newTask` when listed and falls
 * back to the older `pi-pets/newTask` entry for 0.3.18+ hosts; one click sends
 * exactly one command and a failure never retries the other alias, opens
 * settings or sends a prompt. Pet Settings keeps `pi-pets/settings` and the
 * renderer's legacy ui.revealView fallback.
 *
 * A reply to a running session that the host rejects as busy (an explicit
 * AGENT_BUSY code only) is kept as one in-memory pending message per session
 * and delivered once when that same turn finishes normally. Failed or aborted
 * turns, a newer turn, manual stop or dismissal clear it, and a busy answer
 * that arrives after the turn ended fails instead of hanging as queued.
 */

const { randomUUID } = require('node:crypto');

const STATES = new Set(['running', 'waiting', 'review', 'failed', 'idle']);
const TERMINAL_KINDS = new Set(['completed', 'failed', 'aborted']);
const MAX_TERMINAL_CARDS = 12;
const MAX_DISMISSED = 64;
const SEND_LIMIT = 2000;
const BODY_LIMIT = 180;
const TITLE_LIMIT = 64;
const REPLY_ERROR_LIMIT = 180;
const FALLBACK_TITLE = '本轮';
const VERIFIED_OPERATIONS = new Set(['session/open', 'agent/prompt', 'agent/abort']);
const REPLY_ERRORS = {
  rejected: '回复未被接受 / Reply was not accepted',
  failed: '回复发送失败 / Reply failed',
  turnEnded: '本轮已结束，回复未发送 / This turn has ended; reply was not sent',
  queuedRejected: '排队回复未被接受 / Queued reply was not accepted',
  queuedFailed: '排队回复发送失败 / Queued reply could not be sent',
  permission: '没有权限执行此操作 / Permission denied',
};

function oneLine(value, limit) {
  if (typeof value !== 'string') return '';
  return [...value.replace(/\s+/g, ' ').trim()].slice(0, limit).join('');
}

function turnKey(sessionId, turnId) {
  return `${sessionId}\u0000${turnId}`;
}

function fail(error) {
  return { ok: false, error };
}

function errorText(error) {
  const value = typeof error?.message === 'string' && error.message ? error.message : 'Request failed';
  return value.slice(0, 180);
}

function hasCode(value, code) {
  if (!value || typeof value !== 'object') return false;
  return value.errorCode === code || value.code === code || value.data?.errorCode === code;
}

function isBusy(error) {
  // Only the host's explicit AGENT_BUSY code counts. Generic RPC -32000 or a
  // loose "active turn" phrase can describe unrelated failures.
  return hasCode(error, 'AGENT_BUSY');
}

function isBusyResult(result) {
  return hasCode(result, 'AGENT_BUSY') || hasCode(result?.error, 'AGENT_BUSY');
}

function isPermissionDenied(error) {
  return (
    hasCode(error, 'PERMISSION_DENIED') ||
    hasCode(error, 'FORBIDDEN') ||
    hasCode(error, 'PLUGIN_PERMISSION_DENIED')
  );
}

function createSessionCards(pi, options = {}) {
  const now = typeof options?.now === 'function' ? options.now : () => Date.now();
  const cards = new Map(); // sessionId -> card
  const pending = new Map(); // sessionId -> { turnId, content, messageId }
  const sending = new Set(); // sessionId with an in-flight reply
  const stopping = new Set(); // turnKey with an in-flight stop request
  const denied = new Set(); // operations the host denied for this plugin
  const dismissed = new Set(); // turnKey of manually closed turns
  const dismissedOrder = [];
  let deniedAll = false;
  let seq = 0;
  let finishes = 0; // monotonic completion order, breaks identical-millisecond ties
  let progress = null; // optional (sessionId) => { zh, en } second-line progress
  let todoProgress = null; // optional (sessionId) => { completed, total } | null structured checklist progress
  let runningSubagents = null; // optional (sessionId) => non-negative integer live subagent count
  let operations; // undefined = pending, null = host without listOperations, Set = host list
  let operationsPromise = null;

  function hasControlPermission() {
    try {
      return pi?.plugin?.getManifest?.()?.permissions?.includes('desktop.control') === true;
    } catch {
      return false;
    }
  }

  function baselineActions() {
    return hasControlPermission() && typeof pi?.desktop?.invoke === 'function';
  }

  function refreshOperations() {
    if (operationsPromise) return operationsPromise;
    const list = pi?.desktop?.listOperations;
    if (typeof list !== 'function') {
      operations = null;
      operationsPromise = Promise.resolve();
      return operationsPromise;
    }
    operationsPromise = Promise.resolve()
      .then(() => list.call(pi.desktop))
      .then((value) => {
        const items = Array.isArray(value)
          ? value
          : value && Array.isArray(value.operations) ? value.operations : null;
        if (!items) {
          // The host publishes a list but returned no usable entries: fail closed.
          operations = new Set();
          return;
        }
        const ids = new Set();
        for (const item of items) {
          if (typeof item === 'string' && item) ids.add(item);
          else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) ids.add(item.id);
        }
        operations = ids;
      })
      .catch((error) => {
        if (isPermissionDenied(error)) deniedAll = true;
        operations = new Set();
      });
    return operationsPromise;
  }

  function deny(operation) {
    denied.add(operation);
  }

  function actionEnabled(operation) {
    if (deniedAll || denied.has(operation)) return false;
    if (!baselineActions()) return false;
    if (operations === undefined) return false;
    if (operations instanceof Set) return operations.has(operation);
    // Older hosts without listOperations: only the verified operations may be offered.
    return VERIFIED_OPERATIONS.has(operation);
  }

  function actions() {
    return {
      open: actionEnabled('session/open'),
      reply: actionEnabled('agent/prompt'),
      stop: actionEnabled('agent/abort'),
    };
  }

  function newTaskOperation() {
    // A host without listOperations never qualifies for ui/newTask: only a host
    // that actually declares it gets the standard call.
    if (actionEnabled('ui/newTask')) return 'ui/newTask';
    if (actionEnabled('pi-pets/newTask')) return 'pi-pets/newTask';
    return null;
  }

  function navigation() {
    return { newTask: newTaskOperation() !== null, settings: actionEnabled('pi-pets/settings') };
  }

  async function runNavigation(operation) {
    try {
      const result = await invoke(operation, []);
      return result?.ok === true ? {ok:true} : fail('Navigation not accepted');
    } catch (error) {
      if (isPermissionDenied(error)) {
        // New task aliases are one capability: a denied ui/newTask must not let
        // the next click silently try pi-pets/newTask (or vice versa).
        if (operation === 'ui/newTask' || operation === 'pi-pets/newTask') {
          deny('ui/newTask');
          deny('pi-pets/newTask');
        } else {
          deny(operation);
        }
      }
      return fail('Navigation failed');
    }
  }

  async function navigate(operation) {
    // A click that lands while listOperations is still pending waits for it
    // instead of answering "not available" from a half-loaded capability list.
    if (operations === undefined) await refreshOperations();
    if (!actionEnabled(operation)) return fail('Action not available');
    return runNavigation(operation);
  }

  async function newTask() {
    if (operations === undefined) await refreshOperations();
    const operation = newTaskOperation();
    if (!operation) return fail('Action not available');
    return runNavigation(operation);
  }

  function invoke(operation, args) {
    return pi.desktop.invoke({ operation, args });
  }

  function current(card) {
    return cards.get(card.sessionId) === card;
  }

  function setReplyError(card, text) {
    if (!current(card)) return;
    card.replyError = oneLine(text, REPLY_ERROR_LIMIT);
  }

  function rememberDismissed(key) {
    if (dismissed.has(key)) return;
    dismissed.add(key);
    dismissedOrder.push(key);
    while (dismissedOrder.length > MAX_DISMISSED) dismissed.delete(dismissedOrder.shift());
  }

  function pruneTerminal() {
    const terminal = [...cards.values()]
      .filter((card) => card.kind)
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt) ||
        (a.finishSeq ?? a.seq) - (b.finishSeq ?? b.seq));
    while (terminal.length > MAX_TERMINAL_CARDS) {
      const oldest = terminal.shift();
      cards.delete(oldest.sessionId);
      pending.delete(oldest.sessionId);
    }
  }

  function progressLines(card) {
    if (!progress) return null;
    let extra = null;
    try {
      extra = progress(card.sessionId);
    } catch {
      extra = null;
    }
    if (!extra || typeof extra !== 'object') return null;
    const zh = oneLine(extra.zh, BODY_LIMIT);
    const en = oneLine(extra.en, BODY_LIMIT);
    if (!zh && !en) return null;
    return {
      text: zh ? (card.text ? `${card.text}\n${zh}` : zh) : card.text,
      textEn: en ? (card.textEn ? `${card.textEn}\n${en}` : en) : card.textEn,
    };
  }

  function todoFor(sessionId) {
    if (!todoProgress) return null;
    let value = null;
    try {
      value = todoProgress(sessionId);
    } catch {
      value = null;
    }
    if (!value || typeof value !== 'object') return null;
    const { completed, total } = value;
    if (!Number.isInteger(total) || total < 1) return null;
    if (!Number.isInteger(completed) || completed < 0) return null;
    return { completed: Math.min(completed, total), total };
  }

  function runningFor(sessionId) {
    if (!runningSubagents) return null;
    let value = null;
    try {
      value = runningSubagents(sessionId);
    } catch {
      value = null;
    }
    if (!Number.isInteger(value) || value < 0) return null;
    return value;
  }

  function snapshot() {
    return [...cards.values()]
      .sort((a, b) => b.startedAt - a.startedAt || b.seq - a.seq)
      .map((card) => {
        const lines = progressLines(card);
        const out = {
          sessionId: card.sessionId,
          turnId: card.turnId,
          title: card.title,
          state: card.state,
          text: lines ? lines.text : card.text,
          textEn: lines ? lines.textEn : card.textEn,
          at: card.startedAt,
        };
        if (card.kind) out.kind = card.kind;
        if (card.replyError) out.replyError = card.replyError;
        const queued = pending.get(card.sessionId);
        if (!card.kind && queued && queued.turnId === card.turnId) out.queued = true;
        const running = runningFor(card.sessionId);
        if (running !== null) out.runningSubagents = running;
        const todo = todoFor(card.sessionId);
        if (todo) out.todoProgress = todo;
        return out;
      });
  }

  function start(event) {
    const sessionId = typeof event?.sessionId === 'string' ? event.sessionId.trim() : '';
    const turnId = typeof event?.turnId === 'string' ? event.turnId.trim() : '';
    if (!sessionId || !turnId) return false;
    if (dismissed.has(turnKey(sessionId, turnId))) return false;
    const existing = cards.get(sessionId);
    if (existing && existing.turnId === turnId) return false;
    // A newer turn supersedes the old card and any message queued for it.
    pending.delete(sessionId);
    const title = oneLine(event?.title, TITLE_LIMIT) || FALLBACK_TITLE;
    cards.set(sessionId, {
      sessionId,
      turnId,
      title,
      state: 'running',
      kind: null,
      text: '已开始',
      textEn: 'started',
      startedAt: now(),
      seq: ++seq,
    });
    return true;
  }

  function update(sessionId, turnId, patch) {
    const card = cards.get(sessionId);
    if (!card || card.turnId !== turnId || card.kind) return false;
    if (!STATES.has(patch?.state) || TERMINAL_KINDS.has(patch.state)) return false;
    card.state = patch.state;
    card.text = oneLine(patch.text, BODY_LIMIT);
    card.textEn = oneLine(patch.textEn ?? patch.text, BODY_LIMIT);
    return true;
  }

  function title(sessionId, turnId, value) {
    const card = cards.get(sessionId);
    if (!card || card.turnId !== turnId) return false;
    const next = oneLine(value, TITLE_LIMIT);
    if (!next) return false;
    card.title = next;
    return true;
  }

  async function finish(sessionId, turnId, patch) {
    const card = cards.get(sessionId);
    if (!card || card.turnId !== turnId) return false; // late ending of an old turn
    if (!card.kind && TERMINAL_KINDS.has(patch?.kind) && STATES.has(patch?.state)) {
      card.state = patch.state;
      card.kind = patch.kind;
      card.text = oneLine(patch.text, BODY_LIMIT);
      card.textEn = oneLine(patch.textEn ?? patch.text, BODY_LIMIT);
      card.replyError = '';
      card.finishedAt = now();
      card.finishSeq = ++finishes;
      pruneTerminal();
    }
    const queued = pending.get(sessionId);
    if (!queued || queued.turnId !== turnId) return true;
    pending.delete(sessionId);
    // Only a normally completed turn delivers the queued goal, exactly once.
    if (card.kind !== 'completed') return true;
    if (!actionEnabled('agent/prompt')) {
      setReplyError(card, REPLY_ERRORS.queuedFailed);
      return true;
    }
    // Queued delivery shares the per-session send mutex with reply(), so a
    // manual reply cannot invoke a second prompt while this one is in flight.
    if (sending.has(sessionId)) {
      setReplyError(card, REPLY_ERRORS.queuedFailed);
      return true;
    }
    sending.add(sessionId);
    try {
      let result;
      try {
        result = await invoke('agent/prompt', [{ sessionId, content: queued.content, messageId: queued.messageId }]);
      } catch (error) {
        if (isPermissionDenied(error)) {
          deny('agent/prompt');
          setReplyError(card, REPLY_ERRORS.permission);
        } else {
          setReplyError(card, REPLY_ERRORS.queuedFailed);
        }
        return true;
      }
      if (result?.accepted !== true) setReplyError(card, REPLY_ERRORS.queuedRejected);
      return true;
    } finally {
      sending.delete(sessionId);
    }
  }

  function dismiss(sessionId, turnId) {
    if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId)
      return fail('Invalid card');
    const card = cards.get(sessionId);
    if (!card || card.turnId !== turnId) return fail('Unknown card');
    cards.delete(sessionId);
    pending.delete(sessionId);
    rememberDismissed(turnKey(sessionId, turnId));
    return { ok: true };
  }

  async function open(sessionId) {
    if (typeof sessionId !== 'string' || !cards.has(sessionId)) return fail('Unknown card');
    if (!actionEnabled('session/open')) return fail('Action not available');
    try {
      await invoke('session/open', [sessionId]);
      return { ok: true };
    } catch (error) {
      if (isPermissionDenied(error)) deny('session/open');
      return fail(errorText(error));
    }
  }

  async function reply(sessionId, text) {
    if (typeof sessionId !== 'string' || !cards.has(sessionId)) return fail('Unknown card');
    if (!actionEnabled('agent/prompt')) return fail('Action not available');
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content || content.length > SEND_LIMIT) return fail('Invalid message');
    if (sending.has(sessionId)) return fail('Already sending');
    if (pending.has(sessionId)) return fail('Already queued');
    const card = cards.get(sessionId);
    const messageId = randomUUID();
    sending.add(sessionId);
    try {
      let result;
      try {
        result = await invoke('agent/prompt', [{ sessionId, content, messageId }]);
      } catch (error) {
        if (isBusy(error)) {
          if (current(card) && !card.kind) {
            pending.set(sessionId, { turnId: card.turnId, content, messageId });
            card.replyError = '';
            return { ok: true, queued: true };
          }
          if (current(card)) setReplyError(card, REPLY_ERRORS.turnEnded);
          return fail('Turn has ended');
        }
        if (isPermissionDenied(error)) {
          deny('agent/prompt');
          setReplyError(card, REPLY_ERRORS.permission);
          return fail(errorText(error));
        }
        setReplyError(card, REPLY_ERRORS.failed);
        return fail(errorText(error));
      }
      if (result?.accepted === true) {
        if (current(card)) card.replyError = '';
        return { ok: true };
      }
      if (isBusyResult(result)) {
        if (current(card) && !card.kind) {
          pending.set(sessionId, { turnId: card.turnId, content, messageId });
          card.replyError = '';
          return { ok: true, queued: true };
        }
        if (current(card)) setReplyError(card, REPLY_ERRORS.turnEnded);
        return fail('Turn has ended');
      }
      setReplyError(card, REPLY_ERRORS.rejected);
      return fail('Message was not accepted');
    } finally {
      sending.delete(sessionId);
    }
  }

  async function stop(sessionId, turnId) {
    if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId)
      return fail('Invalid card');
    const card = cards.get(sessionId);
    if (!card || card.turnId !== turnId) return fail('Unknown card');
    if (card.kind) return fail('Turn already ended');
    if (card.state !== 'running') return fail('Turn is not running');
    if (!actionEnabled('agent/abort')) return fail('Action not available');
    const key = turnKey(sessionId, turnId);
    if (stopping.has(key)) return fail('Already stopping');
    // A manual stop always cancels any queued automatic continuation for this turn.
    const queued = pending.get(sessionId);
    if (queued && queued.turnId === turnId) pending.delete(sessionId);
    stopping.add(key);
    try {
      let result;
      try {
        result = await invoke('agent/abort', [{ sessionId, turnId, scope: 'turn' }]);
      } catch (error) {
        if (isPermissionDenied(error)) deny('agent/abort');
        return fail(errorText(error));
      }
      if (isPermissionDenied(result)) {
        deny('agent/abort');
        return fail('Permission denied');
      }
      const accepted =
        result &&
        typeof result === 'object' &&
        (result.aborted === true || (result.ok === true && result.aborted !== false));
      if (!accepted) return fail('Stop was not accepted');
      return { ok: true };
    } finally {
      stopping.delete(key);
    }
  }

  function clear() {
    cards.clear();
    pending.clear();
    sending.clear();
    stopping.clear();
    dismissed.clear();
    dismissedOrder.length = 0;
  }

  void refreshOperations();

  function setProgress(fn) {
    progress = typeof fn === 'function' ? fn : null;
  }

  function setTodoProgress(fn) {
    todoProgress = typeof fn === 'function' ? fn : null;
  }

  function setRunningSubagents(fn) {
    runningSubagents = typeof fn === 'function' ? fn : null;
  }
  async function supports(operation) {
    if (operations === undefined) await refreshOperations();
    return actionEnabled(operation);
  }

  return {
    setProgress,
    setTodoProgress,
    setRunningSubagents,
    supports,
    ready: () => operationsPromise || Promise.resolve(),
    navigation,
    newTask,
    openSettings: () => navigate('pi-pets/settings'),
    actions,
    snapshot,
    start,
    update,
    title,
    finish,
    dismiss,
    open,
    reply,
    stop,
    clear,
  };
}

module.exports = { createSessionCards, MAX_TERMINAL_CARDS, SEND_LIMIT };
