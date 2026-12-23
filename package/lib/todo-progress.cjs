'use strict';

/**
 * Session checklist (TodoWrite) progress for session cards.
 *
 * Verified PID 0.25.1 behaviour (crates/host-core/src/todos.rs,
 * crates/host-core/src/rpc/todos.rs, apps/desktop/src/components/TodoDock.tsx):
 * the checklist is session-scoped and survives across turns; every accepted
 * agent-mode TodoWrite replaces the whole list in one transaction, advances a
 * per-session monotonic `revision` and emits `todos.changed`. An empty list or
 * an all-cancelled list still commits and advances the revision. The host UI
 * counts `completed = todos.filter(status === 'completed').length` over
 * `total = todos.length - cancelled`. There is no plugin API for `todos.get`
 * and `todos.changed` is only sent to the renderer, while plugins holding
 * `session.read.all` may call `session.listMessages`. Each committed TodoWrite
 * is persisted as a role "tool" row whose `tool.result.details` is the host
 * commit payload `{ text, revision, summary: { completed, total, inProgress,
 * cancelled }, warnings }` (plugin_sessions.rs plugin_message).
 *
 * A receipt is accepted only when it carries that host commit shape:
 * desktop origin, successful TodoWrite row, numeric `revision >= 1` and an
 * integer `summary`, so refusals (Plan mode, stale turn, invalid payload,
 * delegated calls), imported transcripts, running rows, free text and tool
 * args without the host result can never fabricate progress. A stale receipt
 * with a lower or equal revision never regresses the session's snapshot.
 */

// One-time bounded transcript lookback when a session's newest commit is
// older than the current turn anchor: at most this many extra pages, reusing
// the poll's own readPage, never a full transcript scan.
const TODO_LOOKBACK_PAGES = 4;
const TODO_TOOL = 'todowrite';
const MAX_SESSIONS = 256;

function structured(value) {
  if (Array.isArray(value)) return null;
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 2 || text.length > 8192 || text[0] !== '{') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toolObject(message) {
  if (!message || typeof message !== 'object') return null;
  return message.tool && typeof message.tool === 'object' && !Array.isArray(message.tool)
    ? message.tool
    : null;
}

function toolName(message) {
  const tool = toolObject(message);
  const name = tool?.name ?? (message?.role === 'tool' ? message?.toolName : '');
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function toolStatus(message) {
  const tool = toolObject(message);
  const status = tool?.status ?? message?.toolStatus ?? (message?.role === 'tool' ? message?.status : '');
  return typeof status === 'string' ? status.trim().toLowerCase() : '';
}

function toolResult(message) {
  const tool = toolObject(message);
  return structured(tool?.result) ?? structured(message?.toolResult);
}

/**
 * Extracts one committed checklist observation from a transcript row. Returns
 * null for anything that is not a host-committed desktop TodoWrite.
 */
function todoEvidence(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.origin === 'external') return null; // imported rows never wrote the desktop checklist
  if (toolName(message) !== TODO_TOOL) return null;
  if (toolStatus(message) !== 'success') return null; // running rows are not committed; refusals are errors
  const tool = toolObject(message);
  const result = toolResult(message);
  if (!result || result.isError === true) return null;
  const details = structured(result.details) ?? structured(tool?.details) ?? structured(message?.toolResult?.details);
  if (!details) return null;
  const { revision } = details;
  if (!Number.isInteger(revision) || revision < 1) return null;
  const summary = structured(details.summary);
  if (!summary) return null;
  const { completed, total } = summary;
  if (!Number.isInteger(completed) || completed < 0) return null;
  if (!Number.isInteger(total) || total < 0 || completed > total) return null;
  if (summary.cancelled !== undefined && (!Number.isInteger(summary.cancelled) || summary.cancelled < 0)) return null;
  return { revision, completed, total };
}

function createTodoProgress() {
  // sessionId -> { revision, completed, total }; insertion order doubles as LRU.
  const sessions = new Map();

  function ingest(sessionId, messages) {
    if (typeof sessionId !== 'string' || !sessionId || !Array.isArray(messages)) return false;
    let current = sessions.get(sessionId);
    let changed = false;
    for (const message of messages) {
      const evidence = todoEvidence(message);
      if (!evidence) continue;
      // Monotonic per-session host revision: duplicates and late older reads are ignored.
      if (current && evidence.revision <= current.revision) continue;
      current = { revision: evidence.revision, completed: evidence.completed, total: evidence.total };
      sessions.delete(sessionId);
      sessions.set(sessionId, current);
      changed = true;
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    return changed;
  }

  /** True once any committed checklist exists for the session, including a cleared one. */
  function known(sessionId) {
    return typeof sessionId === 'string' && sessions.has(sessionId);
  }

  /** Structured progress only: never item text. Empty / all-cancelled lists have none. */
  function progress(sessionId) {
    if (typeof sessionId !== 'string') return null;
    const record = sessions.get(sessionId);
    if (!record || record.total < 1) return null;
    return { completed: record.completed, total: record.total };
  }

  function clear() {
    sessions.clear();
  }

  return { ingest, known, progress, clear };
}

module.exports = { createTodoProgress, todoEvidence, TODO_LOOKBACK_PAGES };
