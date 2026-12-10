'use strict';

/**
 * Subagent (delegation) lifecycle tracker for the task bubble feed.
 *
 * Identity is the parent session ID plus the SDK-reported delegationId. Agent
 * names and tool names are decoration only: the same agent may run twice in
 * parallel, and a generic tool row must never fabricate a delegation. A
 * delegation is only ever created from a structured Task tool result
 * (`message.tool.result.details`, legacy `message.toolResult.details`, or a
 * JSON string that parses into such a details object); `message.content` free
 * text is never inspected.
 *
 * Verified host evidence: a Task result carries
 * `{delegationId, agent, status: 'running', startedAt, ...}` and the later
 * settlement re-publishes the same delegationId with
 * `{delegationId, agent, status, startedAt, completedAt, ...}` where the
 * terminal status is completed | failed | timed_out | aborted | stopped.
 * Nothing else is ever reported as success/failure, a terminal state never
 * regresses, and a repeated poll never replays the same settlement.
 */

const DELEGATION_TOOLS = new Set(['task', 'taskwait', 'tasklist', 'taskstop']);
// Only a live Task result may create a delegation. TaskWait/TaskList/TaskStop
// may refresh one that is already tracked in the same session, and every other
// tool name (Bash included) is never delegation evidence at all.
const TERMINAL = new Map([
  ['completed', { state: 'review', zh: '已完成', en: 'completed' }],
  ['failed', { state: 'failed', zh: '失败', en: 'failed' }],
  ['timed_out', { state: 'failed', zh: '超时', en: 'timed out' }],
  ['aborted', { state: 'idle', zh: '已停止', en: 'stopped' }],
  ['stopped', { state: 'idle', zh: '已停止', en: 'stopped' }],
]);
const MAX_RECORDS = 256;
const MAX_ROWS = 400;
const DETAILS_LIMIT = 8192;
const RUNNING_LIMIT_MS = 30 * 60 * 1000;
const AGENT_LIMIT = 48;
const ID_LIMIT = 96;

function oneLine(value, limit = 180) {
  if (typeof value !== 'string') return '';
  return [...value.replace(/\s+/g, ' ').trim()].slice(0, limit).join('');
}

/**
 * Structured details only: a plain object, or a JSON string that parses into a
 * plain object. Arrays, scalars, prose and unparsable strings are rejected so
 * no free text can ever become delegation evidence.
 */
function structured(value) {
  if (Array.isArray(value)) return null;
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 2 || text.length > DETAILS_LIMIT || text[0] !== '{') return null;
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

/**
 * The host publishes the details nested inside the tool result, and that result
 * can reach us either as an object or as a JSON string of that object. Both are
 * parsed structurally; `message.content` is never a source.
 */
function toolDetails(message) {
  const tool = toolObject(message);
  const results = [structured(tool?.result), structured(message?.toolResult)];
  const candidates = [
    ...results.map((result) => result?.details),
    tool?.details,
    message?.toolResult?.details,
  ];
  for (const candidate of candidates) {
    const details = structured(candidate);
    if (details) return details;
  }
  return null;
}

function toolName(message) {
  const tool = toolObject(message);
  const name = tool?.name ?? (message?.role === 'tool' ? message?.toolName : '');
  return oneLine(typeof name === 'string' ? name : '', 48).toLowerCase();
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Extracts one delegation observation from a transcript row. Returns null for
 * anything that is not a real, known delegation state.
 */
function delegationEvidence(message) {
  const tool = toolName(message);
  // Only a known delegation tool is ever evidence. A Bash (or any other) tool
  // result can carry arbitrary `details`, so a tool name outside
  // DELEGATION_TOOLS is rejected before the payload is even looked at. A row
  // with no tool name at all (legacy `toolResult`) can only ever update a
  // delegation that is already tracked, never create one.
  if (tool && !DELEGATION_TOOLS.has(tool)) return null;
  const details = toolDetails(message);
  if (!details) return null;
  const delegationId = oneLine(typeof details.delegationId === 'string' ? details.delegationId : '', ID_LIMIT);
  if (!delegationId) return null;
  const status = oneLine(typeof details.status === 'string' ? details.status : '', 24).toLowerCase();
  if (status !== 'running' && !TERMINAL.has(status)) return null;
  return {
    delegationId,
    status,
    agent: oneLine(typeof details.agent === 'string' ? details.agent : '', AGENT_LIMIT),
    tool,
    startedAt: timestamp(details.startedAt),
    completedAt: timestamp(details.completedAt),
  };
}

/**
 * @param {{ now?: () => number, label?: (sessionId: string) => {zh?: string, en?: string} }} [options]
 */
function createDelegations(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const resolveLabel = typeof options.label === 'function' ? options.label : null;
  const records = new Map(); // `${sessionId}\u0000${delegationId}` -> record
  const sessions = new Map(); // sessionId -> { running, order }
  let changes = 0; // monotonic stamp for "whose running set changed last"
  let notice = null;
  let sent = '';

  function label(sessionId) {
    let value = null;
    try {
      value = resolveLabel ? resolveLabel(sessionId) : null;
    } catch {
      value = null;
    }
    return {
      zh: oneLine(typeof value?.zh === 'string' ? value.zh : '', 64) || '本轮',
      en: oneLine(typeof value?.en === 'string' ? value.en : '', 64) || 'This turn',
    };
  }

  /**
   * Staleness is measured from the last real confirmation only. Every accepted
   * running observation refreshes `lastSeen`, so a delegation that keeps being
   * re-published as running never expires; one that stops being confirmed
   * anywhere (unreadable transcript, no more evidence) expires
   * RUNNING_LIMIT_MS after that last confirmation. A fixed duration from
   * startedAt/firstSeen is never used.
   */
  function stale(record) {
    if (record.status !== 'running') return false;
    return clock() - (record.lastSeen || 0) > RUNNING_LIMIT_MS;
  }

  /**
   * Stamps the session whose running set just changed; that session wins. A
   * session with no running delegation left keeps no bookkeeping entry behind.
   */
  function bump(sessionId) {
    const count = countRunning(sessionId);
    if (count < 1) {
      sessions.delete(sessionId);
      return 0;
    }
    const state = sessions.get(sessionId) || { running: 0, order: 0 };
    if (count !== state.running) {
      state.running = count;
      state.order = ++changes;
    }
    sessions.set(sessionId, state);
    return count;
  }

  function countRunning(sessionId) {
    let count = 0;
    for (const record of records.values()) {
      if (record.sessionId !== sessionId || record.status !== 'running' || stale(record)) continue;
      count += 1;
    }
    return count;
  }

  function settle(record) {
    const terminal = TERMINAL.get(record.status);
    if (!terminal) return;
    const names = label(record.sessionId);
    const agent = record.agent;
    notice = {
      state: terminal.state,
      text: agent ? `${names.zh}：子代理 ${agent} ${terminal.zh}` : `${names.zh}：子代理${terminal.zh}`,
      textEn: agent ? `${names.en}: subagent ${agent} ${terminal.en}` : `${names.en}: subagent ${terminal.en}`,
      at: clock(),
    };
    record.announced = true;
    record.completedAt = record.completedAt || clock();
  }

  /**
   * Eviction prefers what is already out of play: an announced/terminal record
   * first, then an expired running record, then the oldest row. The record that
   * was just created is never a candidate, so a fresh settlement cannot be
   * thrown away by the trim that follows it.
   */
  function trim(protectedKey = null) {
    while (records.size > MAX_RECORDS) {
      const victim = evictionCandidate(protectedKey);
      if (!victim) return;
      records.delete(victim);
    }
  }

  function evictionCandidate(protectedKey) {
    let announced = null;
    let expired = null;
    let oldest = null;
    for (const [key, record] of records) {
      if (key === protectedKey) continue;
      if (oldest === null) oldest = key;
      if (announced === null && (record.announced || TERMINAL.has(record.status))) announced = key;
      if (expired === null && stale(record)) expired = key;
    }
    return announced || expired || oldest;
  }

  function apply(sessionId, evidence, allowCreate) {
    const key = `${sessionId}\u0000${evidence.delegationId}`;
    const record = records.get(key);
    if (!record) {
      if (!allowCreate) return false;
      const created = {
        sessionId,
        delegationId: evidence.delegationId,
        agent: evidence.agent,
        status: evidence.status,
        startedAt: evidence.startedAt,
        completedAt: evidence.completedAt,
        // The only clock staleness may use: this confirmation.
        lastSeen: clock(),
        announced: false,
      };
      records.set(key, created);
      // A terminal state is settled on the record itself before any trim, and
      // that record is excluded from eviction, so a fresh settlement can never
      // be dropped and no later read falls back to a missing map entry.
      if (TERMINAL.has(created.status)) settle(created);
      trim(key);
      if (records.get(key) !== created) return false; // evicted: nothing to announce
      bump(sessionId);
      return true;
    }
    let changed = false;
    if (!record.agent && evidence.agent) {
      record.agent = evidence.agent;
      changed = true;
    }
    // A terminal state is final: later running/other evidence is ignored and
    // the settlement is never announced twice.
    if (TERMINAL.has(record.status)) return changed;
    if (evidence.status === 'running') {
      // The same delegation confirmed as still running is fresh evidence: it
      // refreshes the staleness clock only, so nothing is re-announced and no
      // settled snapshot is replayed.
      record.lastSeen = clock();
      if (!record.startedAt && evidence.startedAt) {
        record.startedAt = evidence.startedAt;
        changed = true;
      }
      return changed;
    }
    record.status = evidence.status;
    if (evidence.completedAt) record.completedAt = evidence.completedAt;
    settle(record);
    bump(sessionId);
    return true;
  }

  /**
   * Feeds transcript rows for one parent session. `create` allows brand new
   * delegations (only the live, anchored Task rows); the after-turn refresh
   * passes false so replayed history can only update what is already tracked.
   */
  function ingest(sessionId, messages, { create = false } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return false;
    if (!Array.isArray(messages)) return false;
    let changed = false;
    const rows = messages.length > MAX_ROWS ? messages.slice(-MAX_ROWS) : messages;
    for (const message of rows) {
      const evidence = delegationEvidence(message);
      if (!evidence) continue;
      // Only a live Task row may create a delegation. Query tools and every
      // other name are update-only, which is why an unknown tool can never
      // fabricate a subagent even with a details-shaped payload.
      const allowCreate = create === true && evidence.tool === 'task';
      if (apply(sessionId, evidence, allowCreate)) changed = true;
    }
    return changed;
  }

  function runningSessions() {
    const found = [];
    for (const sessionId of sessions.keys()) {
      if (countRunning(sessionId) > 0) found.push(sessionId);
    }
    return found;
  }

  function hasRunning(sessionId) {
    return typeof sessionId === 'string' && countRunning(sessionId) > 0;
  }

  /**
   * `running` counts only the session whose running set changed most recently;
   * `notice` keeps its original `at` until a genuinely new settlement lands.
   */
  function snapshot() {
    let best = null;
    for (const sessionId of [...sessions.keys()]) {
      const count = countRunning(sessionId);
      if (count < 1) {
        // Nothing running left (settled or expired): keep no empty session state.
        sessions.delete(sessionId);
        continue;
      }
      const order = sessions.get(sessionId)?.order || 0;
      if (!best || order > best.order) best = { sessionId, count, order };
    }
    let running = null;
    if (best) {
      const names = label(best.sessionId);
      running = {
        text: `${names.zh}：${best.count} 个子代理运行中`,
        textEn: `${names.en}: ${best.count} subagent${best.count > 1 ? 's' : ''} running`,
      };
    }
    return { running, notice };
  }

  /** Returns the snapshot only when it differs from what was already sent. */
  function next() {
    const value = snapshot();
    const fingerprint = JSON.stringify(value);
    if (fingerprint === sent) return null;
    if (!value.running && !value.notice && !sent) return null;
    sent = fingerprint;
    return value;
  }

  function clear() {
    records.clear();
    sessions.clear();
    notice = null;
    sent = '';
  }

  return { ingest, snapshot, next, hasRunning, runningSessions, countRunning, clear };
}

module.exports = { createDelegations, delegationEvidence, DELEGATION_TOOLS };
