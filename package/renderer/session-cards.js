"use strict";

/* Pi Pets · session cards ---------------------------------------------------------------
   The card stack lives inside #bubble.session-stack and owns that container whenever the host
   publishes a sessionCards array. Cards are keyed by sessionId (one newest turn per session);
   their DOM nodes are reconciled in place, so a poll that only repeats or reorders the same
   snapshots never rebuilds a card, drops focus or touches an open reply editor.

   The host contract this file relies on:
     pet.state.sessionCards  [{ sessionId, turnId, title, state, kind?, text, textEn, at,
                               queued?, replyError?, runningSubagents?: number,
                               todoProgress?: { completed: number, total: number } }]
    Progress fields are optional (older hosts omit them): runningSubagents > 0 shows the live
    subagent count and replaces the completed check with the activity icon, todoProgress with
    total > 0 shows completed/total (0/N and N/N included; total 0 hides it), and both live on
    the status line as "<n> 个子代理运行中 · 待办 <done>/<total>" / "<n> subagents running ·
    To-do <done>/<total>". Errors and queued feedback keep priority over progress.
     pet.state.sessionActions { open, reply, stop }
     pet.dismissSession { sessionId, turnId } -> { ok: true } | { ok: false, error }
     pet.openSession    { sessionId }         -> { ok: true } | { ok: false, error }
     pet.replySession   { sessionId, text }   -> { ok: true, queued?: true } | { ok: false, error }
     pet.stopSession    { sessionId, turnId } -> { ok: true } | { ok: false, error }
   Missing capabilities never render a placeholder control: no open -> the body is not a button,
   no reply -> no reply control, no stop -> no stop control, terminal cards never offer stop. */
window.SessionCards = (() => {
  const MAX_VISIBLE = 4;
  const STEP = 28;
  const SEND_LIMIT = 2000;
  // The host rejects a reply as busy only while a turn can still take it; a local queued flag is
  // only meaningful for the live states that may still finish normally.
  const LOCAL_QUEUE_STATES = new Set(["running", "waiting"]);
  // The host refuses agent/abort unless the turn is actually running (lib/session-cards.cjs stop()).
  const STOP_STATES = new Set(["running"]);

  const COPY = {
    zh: {
      stackLabel: "会话卡片",
      open: "打开会话 {title}",
      reply: "回复 {title}",
      stop: "停止 {title}",
      dismiss: "关闭 {title}",
      send: "发送回复",
      input: "回复 {title}",
      placeholder: "回复 {title}…",
      note: "回复「{title}」 · Enter 发送 · Esc 取消",
      sending: "发送中…",
      empty: "请输入回复内容",
      failed: "发送失败，请重试",
      queued: "已排队，本轮正常结束后发送",
      openFailed: "无法打开会话",
      stopFailed: "停止失败",
      dismissFailed: "关闭失败",
      turn: "本轮",
      subagents: "{n} 个子代理运行中",
      todo: "待办 {completed}/{total}",
      states: {
        running: "进行中",
        waiting: "等待中",
        review: "待确认",
        failed: "已失败",
        idle: "已结束",
        completed: "已完成",
        aborted: "已中止",
      },
    },
    en: {
      stackLabel: "Session cards",
      open: "Open session {title}",
      reply: "Reply to {title}",
      stop: "Stop {title}",
      dismiss: "Dismiss {title}",
      send: "Send reply",
      input: "Reply to {title}",
      placeholder: "Reply to {title}…",
      note: "Replying to “{title}” · Enter to send · Esc to cancel",
      sending: "Sending…",
      empty: "Type a reply first",
      failed: "Could not send, try again",
      queued: "Queued — sends after this turn completes",
      openFailed: "Could not open the session",
      stopFailed: "Could not stop the turn",
      dismissFailed: "Could not dismiss",
      turn: "This turn",
      subagentsOne: "1 subagent running",
      subagents: "{n} subagents running",
      todo: "To-do {completed}/{total}",
      states: {
        running: "Running",
        waiting: "Waiting",
        review: "Needs review",
        failed: "Failed",
        idle: "Finished",
        completed: "Completed",
        aborted: "Aborted",
      },
    },
  };

  const ICON = {
    completed:
      '<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M2.5 6.2 4.9 8.6 9.5 3.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    failed:
      '<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M3.1 3.1 8.9 8.9M8.9 3.1 3.1 8.9" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    dot: '<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><circle cx="6" cy="6" r="2.3" fill="currentColor"/></svg>',
    reply:
      '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M8.6 5.4 4 10l4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.4 10h7.2a4.4 4.4 0 0 1 4.4 4.4v.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    close:
      '<svg viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M2 2 8 8M8 2 2 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    send: '<svg viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M7 11.2V3.2M3.4 6.6 7 3l3.6 3.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };
  // Aborted turns are a failure-like terminal state: the same white cross on the red disc, kept
  // under its own icon key so data-icon/data-kind stay "aborted" instead of falling back to a dot.
  ICON.aborted = ICON.failed;

  function text(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function messageOf(error) {
    const value = error && typeof error.message === "string" && error.message ? error.message : "";
    return value.slice(0, 180);
  }

  function turnKey(sessionId, turnId) {
    return `${sessionId}\u0000${turnId}`;
  }

  function isCard(value) {
    return Boolean(value) && typeof value === "object" && text(value.sessionId) && text(value.turnId);
  }

  // Progress fields are optional: older hosts omit them, which keeps the legacy status line,
  // icon and title. Zero totals hide the todo part; 0/N and N/N stay visible while total > 0.
  function countOf(value) {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  }

  function progressOf(card) {
    const running = countOf(card && card.runningSubagents);
    const todo = card && card.todoProgress && typeof card.todoProgress === "object" ? card.todoProgress : null;
    let completed = 0;
    const total = todo ? countOf(todo.total) : 0;
    if (total > 0) completed = Math.min(countOf(todo.completed), total);
    return { running, completed, total, active: running > 0 || total > 0 };
  }

  function mount({ root, call, scheduleFit, onChange } = {}) {
    if (!root) return null;
    const t = (key, title) => {
      const table = COPY[lang] || COPY.zh;
      const raw = table[key] ?? COPY.en[key] ?? key;
      return title === undefined ? raw : raw.replace("{title}", title);
    };
    const notify = () => {
      try {
        onChange?.({
          active,
          hasCards: cards.length > 0,
          count: cards.length,
          collapsed,
        });
      } catch {
        /* A listener that throws never breaks the stack. */
      }
    };
    const fit = () => {
      try {
        scheduleFit?.();
      } catch {
        /* Geometry is best effort. */
      }
    };

    let lang = "zh";
    let active = false; // host publishes sessionCards
    let cards = [];
    let actions = { open: false, reply: false, stop: false };
    let bubbles = true;
    let collapsed = false;
    let frontSid = "";
    let offset = 0; // first visible card when more than MAX_VISIBLE cards exist
    let wheelAt = 0;
    let editing = null; // { sessionId, draft, busy, error, composing, input, note, send }
    let lastVisible = -1;
    let lastHidden = null;
    const entries = new Map(); // sessionId -> entry
    const errors = new Map(); // sessionId -> { turnId, text } local action feedback
    const queuedLocal = new Map(); // sessionId -> turnId queued reply accepted by host
    const dismissed = new Set(); // turnKey removed optimistically, filtered from stale snapshots
    const busy = new Set(); // sessionId with an in-flight dismiss / stop

    const stack = document.createElement("div");
    stack.className = "sc-stack";
    stack.setAttribute("role", "list");
    stack.setAttribute("aria-label", t("stackLabel"));
    stack.hidden = true;
    root.append(stack);
    const more = document.createElement("span");
    more.className = "sc-more";
    more.setAttribute("aria-hidden", "true");
    more.hidden = true;
    stack.append(more);

    /* ---- text helpers ------------------------------------------------------------------ */

    function cardTitle(card) {
      return text(card.title) || t("turn");
    }

    function progressLabel(progress) {
      if (!progress || !progress.active) return "";
      const table = COPY[lang] || COPY.zh;
      const parts = [];
      if (progress.running > 0) {
        const unit = progress.running === 1 && table.subagentsOne ? table.subagentsOne : table.subagents;
        parts.push(unit.replace("{n}", String(progress.running)));
      }
      if (progress.total > 0) {
        parts.push(table.todo.replace("{completed}", String(progress.completed)).replace("{total}", String(progress.total)));
      }
      return parts.join(" · ");
    }

    function cardStatus(card, progress, progressText) {
      if (errors.has(card.sessionId)) {
        const local = errors.get(card.sessionId);
        if (local && local.turnId === card.turnId) return { text: local.text, tone: "error" };
        errors.delete(card.sessionId);
      }
      const replyError = text(card.replyError);
      if (replyError) {
        // A host rejection supersedes any local queued flag for this card.
        queuedLocal.delete(card.sessionId);
        return { text: replyError, tone: "error" };
      }
      const localQueued = queuedLocal.get(card.sessionId);
      if (localQueued && (localQueued !== card.turnId || card.kind || !LOCAL_QUEUE_STATES.has(card.state))) {
        queuedLocal.delete(card.sessionId);
      }
      if ((!card.kind && card.queued === true) || queuedLocal.get(card.sessionId) === card.turnId) {
        return { text: t("queued"), tone: "queued" };
      }
      // Real progress outranks the turn summary: a finished main turn with running subagents or
      // open todos must not keep a stale "turn ended" line next to the live numbers.
      if (progress && progress.active) return { text: progressText, tone: "progress" };
      const body = lang === "en" ? text(card.textEn) || text(card.text) : text(card.text) || text(card.textEn);
      if (body) return { text: body, tone: "normal" };
      const state = (card.kind && COPY[lang].states[card.kind]) || COPY[lang].states[card.state] || "";
      return { text: state, tone: "normal" };
    }

    function iconKind(card, progress) {
      if (card.kind === "completed") {
        // Running subagents mean the work is still in motion: never paint the green done check.
        // Failed/aborted main turns below keep their own red cross even while helpers run.
        if (progress && progress.running > 0) return "running";
        return "completed";
      }
      if (card.kind === "failed" || card.kind === "aborted") return card.kind;
      if (card.state === "failed") return "failed";
      if (["running", "waiting", "review", "idle"].includes(card.state)) return card.state;
      return "idle";
    }

    /* ---- card DOM ---------------------------------------------------------------------- */

    function buildMain(entry) {
      const open = actions.open === true;
      const main = document.createElement(open ? "button" : "div");
      main.className = "sc-main";
      if (open) {
        main.type = "button";
        main.dataset.action = "open";
        main.addEventListener("click", (event) => {
          event.stopPropagation();
          void openSession(entry.card);
        });
      }
      const icon = document.createElement("span");
      icon.className = "sc-icon";
      icon.setAttribute("aria-hidden", "true");
      const block = document.createElement("span");
      block.className = "sc-text";
      const title = document.createElement("span");
      title.className = "sc-title";
      const status = document.createElement("span");
      status.className = "sc-status";
      block.append(title, status);
      main.append(icon, block);
      const previous = entry.main;
      if (previous && previous.parentNode === entry.el) entry.el.replaceChild(main, previous);
      else entry.el.insertBefore(main, entry.el.firstChild);
      entry.main = main;
      entry.iconEl = icon;
      entry.titleEl = title;
      entry.statusEl = status;
      entry.iconShown = "";
      entry.open = open;
    }

    function makeAction(entry, kind) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `sc-action sc-${kind}`;
      button.dataset.action = kind;
      if (kind === "reply") {
        button.innerHTML = ICON.reply;
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          startEdit(entry.card.sessionId);
        });
        entry.replyBtn = button;
      } else {
        const square = document.createElement("span");
        square.className = "sc-stop-square";
        square.setAttribute("aria-hidden", "true");
        button.append(square);
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          void stopTurn(entry.card);
        });
        entry.stopBtn = button;
      }
      return button;
    }

    function buildClose(entry) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "sc-close";
      close.dataset.action = "dismiss";
      close.innerHTML = ICON.close;
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        void dismissCard(entry.card);
      });
      entry.el.append(close);
      entry.closeBtn = close;
    }

    function ensureEntry(card) {
      let entry = entries.get(card.sessionId);
      if (entry) return entry;
      const el = document.createElement("article");
      el.className = "session-card sc-enter";
      el.setAttribute("role", "listitem");
      el.dataset.sessionId = card.sessionId;
      el.dataset.front = "false";
      el.addEventListener("animationend", () => el.classList.remove("sc-enter"), { once: true });
      entry = {
        el,
        card,
        main: null,
        iconEl: null,
        titleEl: null,
        statusEl: null,
        actionsEl: null,
        actionsSig: "",
        replyBtn: null,
        stopBtn: null,
        closeBtn: null,
        editor: null,
        open: null,
        iconShown: "",
      };
      const actionsEl = document.createElement("div");
      actionsEl.className = "sc-actions";
      el.append(actionsEl);
      entry.actionsEl = actionsEl;
      buildClose(entry);
      entries.set(card.sessionId, entry);
      return entry;
    }

    function ensureEditor(entry, card) {
      if (entry.editor) return entry.editor;
      const editor = document.createElement("div");
      editor.className = "sc-editor";
      editor.dataset.role = "reply-editor";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "sc-input";
      input.dataset.role = "reply-input";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.maxLength = SEND_LIMIT;
      const send = document.createElement("button");
      send.type = "button";
      send.className = "sc-send";
      send.dataset.action = "send";
      send.innerHTML = ICON.send;
      const note = document.createElement("div");
      note.className = "sc-note";
      note.setAttribute("role", "status");
      note.setAttribute("aria-live", "polite");
      editor.append(input, send, note);
      editor.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("compositionstart", () => {
        if (editing && editing.input === input) editing.composing = true;
      });
      input.addEventListener("compositionend", () => {
        if (editing && editing.input === input) editing.composing = false;
      });
      input.addEventListener("input", () => {
        if (editing && editing.input === input) editing.draft = input.value;
      });
      input.addEventListener("keydown", (event) => {
        if (!editing || editing.input !== input) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          endEdit(true);
          return;
        }
        if (event.key !== "Enter") return;
        // IME confirmation arrives as Enter too: never send while a composition is active.
        if (event.isComposing || editing.composing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        void submitReply(entry);
      });
      send.addEventListener("click", (event) => {
        event.stopPropagation();
        void submitReply(entry);
      });
      entry.el.append(editor);
      entry.editor = { el: editor, input, send, note };
      return entry.editor;
    }

    // Up to MAX_VISIBLE cards are on screen; a longer list pages around, so the stack keeps the
    // height of four cards and every remaining card is reachable with the wheel or arrow keys.
    function visibleCards() {
      if (cards.length <= MAX_VISIBLE) return cards.slice();
      const n = cards.length;
      return Array.from({ length: MAX_VISIBLE }, (_, i) => cards[(offset + i) % n]);
    }

    function paintFront() {
      const els = [...stack.querySelectorAll(".session-card")];
      let index = els.findIndex((el) => el.dataset.sessionId === frontSid);
      if (index < 0) index = 0;
      els.forEach((el, i) => {
        const on = i === index;
        if (el.dataset.front !== String(on)) el.dataset.front = String(on);
        // The band a non-front card exposes depends on where it sits relative to the front card:
        // below it shows the lower 28px, above it shows the upper 28px. Both carry title + status.
        const band = on ? "full" : i < index ? "top" : "bottom";
        if (el.dataset.band !== band) el.dataset.band = band;
      });
    }

    function setFront(sid) {
      if (!sid || frontSid === sid) return;
      if (editing && editing.sessionId !== sid) return; // the editing card stays in front
      frontSid = sid;
      paintFront();
    }

    function resetFront() {
      const next = editing ? editing.sessionId : cards[0]?.sessionId || "";
      if (frontSid !== next) {
        frontSid = next;
        paintFront();
      }
    }

    function updateEntry(entry, card, index) {
      entry.card = card;
      const el = entry.el;
      el.dataset.turnId = card.turnId;
      el.dataset.state = typeof card.state === "string" ? card.state : "";
      if (card.kind) el.dataset.kind = card.kind;
      else delete el.dataset.kind;
      el.style.setProperty("--sc-index", String(index));
      el.style.setProperty("--sc-z", String(1000 - index));

      if (entry.open !== (actions.open === true) || !entry.main) buildMain(entry);

      const title = cardTitle(card);
      if (entry.titleEl.textContent !== title) entry.titleEl.textContent = title;
      const progress = progressOf(card);
      const progressText = progressLabel(progress);
      if (progress.active) {
        const flag = progress.running > 0 ? "running" : "todo";
        if (el.dataset.progress !== flag) el.dataset.progress = flag;
      } else if (el.dataset.progress) {
        delete el.dataset.progress;
      }
      const status = cardStatus(card, progress, progressText);
      if (entry.statusEl.textContent !== status.text) entry.statusEl.textContent = status.text;
      if (entry.statusEl.dataset.tone !== status.tone) entry.statusEl.dataset.tone = status.tone;

      const openLabel = actions.open ? t("open", title) : title;
      const fullLabel = progress.active ? `${openLabel} · ${progressText}` : openLabel;
      if (entry.main.title !== fullLabel) entry.main.title = fullLabel;
      if (actions.open) {
        if (entry.main.getAttribute("aria-label") !== fullLabel) entry.main.setAttribute("aria-label", fullLabel);
      } else if (entry.main.hasAttribute("aria-label")) {
        entry.main.removeAttribute("aria-label");
      }

      const icon = iconKind(card, progress);
      if (entry.iconShown !== icon) {
        entry.iconEl.dataset.icon = icon;
        entry.iconEl.innerHTML = ICON[icon] || ICON.dot;
        entry.iconShown = icon;
      }

      const canReply = actions.reply === true;
      const canStop = actions.stop === true && !card.kind && STOP_STATES.has(card.state);
      const sig = `${canReply}|${canStop}`;
      if (entry.actionsSig !== sig) {
        entry.actionsEl.replaceChildren();
        entry.replyBtn = null;
        entry.stopBtn = null;
        if (canReply) entry.actionsEl.append(makeAction(entry, "reply"));
        if (canStop) entry.actionsEl.append(makeAction(entry, "stop"));
        entry.actionsSig = sig;
      }
      if (entry.replyBtn) {
        const label = t("reply", title);
        entry.replyBtn.title = label;
        entry.replyBtn.setAttribute("aria-label", label);
        entry.replyBtn.setAttribute("aria-busy", "false");
      }
      if (entry.stopBtn) {
        const label = t("stop", title);
        entry.stopBtn.title = label;
        entry.stopBtn.setAttribute("aria-label", label);
        entry.stopBtn.setAttribute("aria-busy", String(busy.has(card.sessionId)));
      }
      const closeLabel = t("dismiss", title);
      entry.closeBtn.title = closeLabel;
      entry.closeBtn.setAttribute("aria-label", closeLabel);
      entry.closeBtn.setAttribute("aria-busy", String(busy.has(card.sessionId)));

      const isEditing = Boolean(editing && editing.sessionId === card.sessionId);
      if (isEditing) {
        const editor = ensureEditor(entry, card);
        entry.main.hidden = true;
        el.dataset.editing = "true";
        if (editing.input !== editor.input) {
          editing.input = editor.input;
          editing.send = editor.send;
          editing.note = editor.note;
          editor.input.value = editing.draft || "";
        }
        const label = t("reply", title);
        if (editor.input.placeholder !== t("placeholder", title)) editor.input.placeholder = t("placeholder", title);
        if (editor.input.getAttribute("aria-label") !== label) editor.input.setAttribute("aria-label", label);
        editor.input.readOnly = editing.busy;
        editor.send.disabled = editing.busy;
        editor.send.title = t("send");
        editor.send.setAttribute("aria-label", t("send"));
        editor.send.setAttribute("aria-busy", String(editing.busy));
        const remote = text(card.replyError);
        const noteText = editing.busy ? t("sending") : editing.error || remote || t("note", title);
        const tone = editing.busy ? "sending" : editing.error || remote ? "error" : "hint";
        if (editor.note.textContent !== noteText) editor.note.textContent = noteText;
        if (editor.note.dataset.tone !== tone) editor.note.dataset.tone = tone;
      } else {
        if (entry.editor) {
          entry.editor.el.remove();
          entry.editor = null;
        }
        entry.main.hidden = false;
        if (el.hasAttribute("data-editing")) delete el.dataset.editing;
      }
    }

    function applyMode() {
      if (!root.classList.contains("session-stack")) root.classList.add("session-stack");
      if (active) {
        root.dataset.mode = "cards";
        root.setAttribute("role", "group");
        root.setAttribute("aria-label", t("stackLabel"));
        root.removeAttribute("aria-live");
        root.removeAttribute("aria-atomic");
        for (const id of ["bubbleLead", "bubbleText", "delegation"]) {
          const node = document.getElementById(id);
          if (node) node.hidden = true;
        }
        stack.hidden = cards.length === 0;
      } else {
        delete root.dataset.mode;
        root.setAttribute("role", "status");
        root.setAttribute("aria-live", "polite");
        root.setAttribute("aria-atomic", "true");
        root.removeAttribute("aria-label");
        stack.hidden = true;
      }
    }

    function paint() {
      if (!active) {
        notify();
        return;
      }
      // Keep the editing card on screen; otherwise page the visible window by offset.
      const visible = visibleCards();
      if (editing) {
        const target = cards.find((card) => card.sessionId === editing.sessionId);
        if (target && !visible.some((card) => card.sessionId === target.sessionId)) {
          offset = Math.max(0, cards.findIndex((card) => card.sessionId === editing.sessionId));
        }
      }
      const shown = visibleCards();
      const alive = new Set(shown.map((card) => card.sessionId));
      for (const [sid, entry] of [...entries]) {
        if (alive.has(sid)) continue;
        entry.el.remove();
        entries.delete(sid);
      }
      const first = shown[0]?.sessionId || "";
      if (editing) frontSid = editing.sessionId;
      else if (!shown.some((card) => card.sessionId === frontSid)) frontSid = first;
      shown.forEach((card, index) => {
        const entry = ensureEntry(card);
        const want = stack.children[index];
        if (entry.el !== want) stack.insertBefore(entry.el, want || null);
        updateEntry(entry, card, index);
      });
      stack.style.setProperty("--sc-extra", String(Math.max(0, shown.length - 1)));
      stack.hidden = shown.length === 0;
      const hiddenCount = Math.max(0, cards.length - MAX_VISIBLE);
      more.hidden = hiddenCount === 0 || shown.length === 0;
      if (!more.hidden) {
        more.textContent = lang === "en" ? `${hiddenCount} more` : `还有 ${hiddenCount} 张`;
      }
      stack.setAttribute(
        "aria-label",
        hiddenCount && shown.length
          ? `${t("stackLabel")} ${offset + 1}–${Math.min(offset + MAX_VISIBLE, cards.length)} / ${cards.length}`
          : t("stackLabel"),
      );
      paintFront();
      const show = bubbles && !collapsed && cards.length > 0;
      root.hidden = !show;
      notify();
      const changed = visible.length !== lastVisible || root.hidden !== lastHidden;
      lastVisible = visible.length;
      lastHidden = root.hidden;
      if (changed) fit();
    }

    /* ---- actions ----------------------------------------------------------------------- */

    function endEdit(refocus) {
      if (!editing) return;
      const sid = editing.sessionId;
      editing = null;
      frontSid = cards[0]?.sessionId || "";
      paint();
      fit();
      if (refocus) {
        const entry = entries.get(sid);
        const target = entry && !entry.main.hidden ? entry.main : null;
        if (target && typeof target.focus === "function" && target.localName === "button") {
          target.focus({ preventScroll: true });
        }
      }
    }

    function startEdit(sessionId) {
      if (actions.reply !== true) return;
      const card = cards.find((item) => item.sessionId === sessionId);
      if (!card) return;
      if (editing) {
        if (editing.sessionId === sessionId) {
          editing.input?.focus({ preventScroll: true });
          return;
        }
        editing = null;
      }
      errors.delete(sessionId);
      editing = {
        sessionId,
        turnId: card.turnId,
        draft: "",
        busy: false,
        error: "",
        composing: false,
        input: null,
        send: null,
        note: null,
      };
      frontSid = sessionId;
      paint();
      const entry = entries.get(sessionId);
      if (entry?.editor) {
        entry.editor.input.focus({ preventScroll: true });
        fit();
      }
    }

    async function submitReply(entry) {
      const current = editing;
      if (!current || current.busy) return;
      if (entry.card.sessionId !== current.sessionId) return;
      const input = current.input;
      const value = input ? input.value : current.draft;
      const content = typeof value === "string" ? value.trim() : "";
      if (!content) {
        current.error = t("empty");
        paint();
        input?.focus({ preventScroll: true });
        return;
      }
      const sessionId = current.sessionId;
      const turnId = entry.card.turnId;
      current.draft = value;
      current.busy = true;
      current.error = "";
      paint();
      let result;
      try {
        result = await call("pet.replySession", { sessionId, text: content });
      } catch (error) {
        result = { ok: false, error: messageOf(error) || t("failed") };
      }
      // The reply belongs to the editor object that sent it: if that editor was cancelled or
      // replaced by another card's editor while the host was answering, this answer must not
      // close, clear, repaint or focus anything in the editor now on screen.
      if (editing !== current) return;
      if (result && result.ok === true) {
        errors.delete(sessionId);
        if (result.queued === true) {
          // Only a still-live turn may show the local queued flag; a late queued answer for a
          // finished turn (or one the host has since rejected) is dropped instead of sticking.
          const live = cards.find((item) => item.sessionId === sessionId);
          if (
            live &&
            live.turnId === turnId &&
            !live.kind &&
            LOCAL_QUEUE_STATES.has(live.state) &&
            !text(live.replyError)
          ) {
            queuedLocal.set(sessionId, turnId);
          } else {
            queuedLocal.delete(sessionId);
          }
        }
        editing = null;
        frontSid = cards[0]?.sessionId || "";
        paint();
        fit();
        return;
      }
      current.busy = false;
      current.error = text(result && result.error) || t("failed");
      paint();
      const live = entries.get(sessionId);
      if (live?.editor && editing?.input === live.editor.input) live.editor.input.focus({ preventScroll: true });
    }

    async function dismissCard(card) {
      const sid = card.sessionId;
      if (busy.has(sid)) return;
      busy.add(sid);
      paint();
      let result;
      try {
        result = await call("pet.dismissSession", { sessionId: sid, turnId: card.turnId });
      } catch (error) {
        result = { ok: false, error: messageOf(error) };
      }
      busy.delete(sid);
      if (result && result.ok === true) {
        dismissed.add(turnKey(sid, card.turnId));
        if (editing && editing.sessionId === sid) editing = null;
        cards = cards.filter((item) => !(item.sessionId === sid && item.turnId === card.turnId));
        errors.delete(sid);
        queuedLocal.delete(sid);
        paint();
        fit();
      } else {
        errors.set(sid, { turnId: card.turnId, text: text(result && result.error) || t("dismissFailed") });
        paint();
      }
    }

    async function openSession(card) {
      if (actions.open !== true) return;
      let result;
      try {
        result = await call("pet.openSession", { sessionId: card.sessionId });
      } catch (error) {
        result = { ok: false, error: messageOf(error) };
      }
      if (result && result.ok === true) {
        const local = errors.get(card.sessionId);
        if (local && local.turnId === card.turnId && local.source === "open") {
          errors.delete(card.sessionId);
          paint();
        }
        return;
      }
      errors.set(card.sessionId, {
        turnId: card.turnId,
        text: text(result && result.error) || t("openFailed"),
        source: "open",
      });
      paint();
    }

    async function stopTurn(card) {
      const sid = card.sessionId;
      if (actions.stop !== true || card.kind || !STOP_STATES.has(card.state) || busy.has(sid)) return;
      busy.add(sid);
      paint();
      let result;
      try {
        result = await call("pet.stopSession", { sessionId: sid, turnId: card.turnId });
      } catch (error) {
        result = { ok: false, error: messageOf(error) };
      }
      busy.delete(sid);
      if (!(result && result.ok === true)) {
        errors.set(sid, {
          turnId: card.turnId,
          text: text(result && result.error) || t("stopFailed"),
          source: "stop",
        });
      }
      paint();
    }

    /* ---- pointer / focus front card ---------------------------------------------------- */

    // Wheel or Arrow keys page a longer list around the visible window, keeping its size.
    function rotate(step) {
      if (editing || cards.length <= MAX_VISIBLE) return;
      const hadFocus = stack.contains(document.activeElement);
      offset = (offset + step + cards.length) % cards.length;
      frontSid = cards[offset]?.sessionId || "";
      paint();
      if (hadFocus) {
        const main = entries.get(frontSid)?.main;
        if (main && main.localName === "button") main.focus({ preventScroll: true });
      }
    }
    stack.addEventListener(
      "wheel",
      (event) => {
        if (editing || cards.length <= MAX_VISIBLE) return;
        const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
        if (!delta) return;
        event.preventDefault();
        const now = Date.now();
        if (now - wheelAt < 130) return;
        wheelAt = now;
        rotate(delta > 0 ? 1 : -1);
      },
      { passive: false },
    );
    stack.addEventListener("keydown", (event) => {
      if (editing || cards.length <= MAX_VISIBLE) return;
      if (event.target && event.target.closest && event.target.closest("input, textarea, [contenteditable]")) return;
      if (event.key === "ArrowDown" || event.key === "PageDown") {
        event.preventDefault();
        rotate(1);
      } else if (event.key === "ArrowUp" || event.key === "PageUp") {
        event.preventDefault();
        rotate(-1);
      }
    });

    stack.addEventListener("pointerover", (event) => {
      const el = event.target && event.target.closest ? event.target.closest(".session-card") : null;
      if (el && stack.contains(el)) setFront(el.dataset.sessionId);
    });
    stack.addEventListener("pointerleave", () => {
      if (editing) return;
      if (!stack.contains(document.activeElement)) resetFront();
    });
    stack.addEventListener("focusin", (event) => {
      const el = event.target && event.target.closest ? event.target.closest(".session-card") : null;
      if (el && stack.contains(el)) setFront(el.dataset.sessionId);
    });
    stack.addEventListener("focusout", (event) => {
      if (editing) return;
      const next = event.relatedTarget;
      if (next && stack.contains(next)) return;
      resetFront();
    });

    /* ---- host feed --------------------------------------------------------------------- */

    function update(feed) {
      if (!feed || !Array.isArray(feed.cards)) {
        if (active) {
          active = false;
          editing = null;
          cards = [];
          for (const entry of entries.values()) entry.el.remove();
          entries.clear();
          errors.clear();
          queuedLocal.clear();
          dismissed.clear();
          busy.clear();
          frontSid = "";
          lastVisible = -1;
          applyMode();
          notify();
        }
        return;
      }
      active = true;
      const incoming = feed.cards.filter(isCard);
      for (const key of [...dismissed]) {
        if (!incoming.some((card) => turnKey(card.sessionId, card.turnId) === key)) dismissed.delete(key);
      }
      cards = incoming.filter((card) => !dismissed.has(turnKey(card.sessionId, card.turnId)));
      if (cards.length <= MAX_VISIBLE) offset = 0;
      else offset %= cards.length;
      // Drop local queued flags the host snapshot has contradicted: terminal turn, host error,
      // or a state that can no longer take a queued continuation.
      for (const card of cards) {
        const local = queuedLocal.get(card.sessionId);
        if (!local) continue;
        if (local !== card.turnId || card.kind || text(card.replyError) || !LOCAL_QUEUE_STATES.has(card.state)) {
          queuedLocal.delete(card.sessionId);
        }
      }
      const nextActions = feed.actions && typeof feed.actions === "object" ? feed.actions : {};
      actions = {
        open: nextActions.open === true,
        reply: nextActions.reply === true,
        stop: nextActions.stop === true,
      };
      if (typeof feed.bubbles === "boolean") bubbles = feed.bubbles;
      if (editing) {
        const target = cards.find((card) => card.sessionId === editing.sessionId);
        if (!target) {
          editing = null;
          frontSid = "";
        } else if (target.turnId !== editing.turnId) {
          // The editing card moved to a newer turn: keep the draft, drop stale error state.
          editing.turnId = target.turnId;
          editing.error = "";
        }
      }
      applyMode();
      paint();
    }

    function setLang(value) {
      const next = /^en/i.test(value || "") ? "en" : "zh";
      if (next === lang) return;
      lang = next;
      stack.setAttribute("aria-label", t("stackLabel"));
      if (active) {
        applyMode();
        paint();
      }
    }

    function toggle() {
      if (!active || cards.length === 0) return;
      collapsed = !collapsed;
      paint();
      fit();
    }

    return {
      update,
      setLang,
      toggle,
      isCollapsed: () => collapsed,
      setCollapsed: (value) => {
        collapsed = value === true;
        if (active) paint();
        fit();
      },
      count: () => cards.length,
      dispose: () => {
        editing = null;
        for (const entry of entries.values()) entry.el.remove();
        entries.clear();
        stack.remove();
      },
    };
  }

  return { mount, MAX_VISIBLE, STEP };
})();
