# Pi Pets 0.3.3 Implementation Plan

> **For agentic workers:** Use disjoint write scopes for runtime tracking and widget presentation; run tests after both are stable.

**Goal:** Show actual subagent activity and make both mini-bar actions work directly.

**Architecture:** Structured `Task` rows discover and advance the lifecycle; a bounded continuation of the current transcript poll watches known runs after the parent ends. Widget presentation consumes an independent snapshot, not the parent task state.

**Tech Stack:** Node.js CJS, PI-Desktop SDK `session.listMessages`, HTML/CSS/JS, Node test runner and headless Chromium.

## Global Constraints

No new permissions, no host data changes, no prompt/error-text display, no synthesized completion, no native UI launch/install during tests. Preserve the pet library, import, appearance and click/drag behavior.

---

- [ ] Track `tool.result.details` using `(sessionId, delegationId)`. Ignore outer `TaskWait` timeout and do not reverse terminal runs. Test parallel runs, delayed terminal states, historical rows and permission denial with `node --test tests/*.test.cjs`.
- [ ] Connect `startTasks(pi, notify, notifyDelegation)` to `pet.state.delegation`: `{running: null | {text, textEn}, notice: null | {state, text, textEn, at}}`. Keep running visible past 8s; expire terminal notice after 8s; use the existing bubbles toggle.
- [ ] Replace nonfunctional pencil with gear that opens `#book`. Keep the hide button; verify compact styling by center distance ≤30 CSS px at 285×380. Test click, keyboard focus and ordinary bubbles with `python -u tests/widget_ui.py`.
- [ ] Run `tests/runtime_ui.py` using the official plugin child and fixtures. Call `PluginCheck` and `PluginPack` against `package`; compare each archive entry with source. Leave 0.3.2 package intact, and distinguish headless checks from host installation.
