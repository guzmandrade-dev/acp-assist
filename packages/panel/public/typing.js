'use strict';

// The typing indicator: three animated dots, an elapsed-time hint line, and
// — when the agent streams reasoning (ACP agent_thought_chunk, forwarded as
// {"thought"} SSE frames) — a live one-line tail of that thinking, so even
// the first seconds of a turn read as "working" instead of silence.

import { state, chat } from './state.js';
import { scrollToBottomIfNear } from './messages.js';
import { t } from './i18n.js';

function ensureTypingIndicator() {
  if (!state.typingIndicator) {
    const el = document.createElement('div');
    el.className = 'typing';
    // Animated three-dot scale-pulse: a visible "the agent is still
    // working" signal during long generations (the text alone pulses
    // subtly).
    el.innerHTML =
      '<span class="sr-only"></span>' +
      '<span class="tdots" aria-hidden="true"><i></i><i></i><i></i></span>';
    el.querySelector('.sr-only').textContent = t('typing.agentThinking', 'Agent is thinking');
    state.typingIndicator = el;
  }
  return state.typingIndicator;
}

/**
 * The indicator gets a hint line with an elapsed-time readout
 * ("Thinking… 1m 43s"). The clock measures the whole turn
 * (set at stream start, cleared when the turn ends), not just the
 * current indicator stint — tool activity pauses and resumes the
 * indicator without resetting it. The label says which phase the turn
 * is in: until the stream fetch resolves, the server is still doing
 * the editor round-trip ("Reading the document…"); once the agent is
 * prompted (state.agentStart), the label is "Thinking…" / "Still
 * working…" — so a long clock is attributable to the editor or the
 * agent, not lumped together.
 */
function formatElapsed(ms) {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return t('typing.elapsedSeconds', '{count}s', { count: totalSec });
  return t('typing.elapsedMinutes', '{minutes}m {seconds}s', {
    minutes: Math.floor(totalSec / 60),
    seconds: String(totalSec % 60).padStart(2, '0'),
  });
}

function typingHintText() {
  const now = Date.now();
  const elapsed = formatElapsed(state.generationStart ? now - state.generationStart : 0);
  if (!state.agentStart) {
    return t('typing.hintReading', 'Reading the document… {elapsed}', { elapsed });
  }
  return now - state.agentStart < 60_000
    ? t('typing.hintThinking', 'Thinking… {elapsed}', { elapsed })
    : t('typing.hintStillWorking', 'Still working… {elapsed}', { elapsed });
}

/** Refresh the hint line now (also called when the turn's phase flips). */
export function setTypingHint() {
  if (!state.typingIndicator || !state.generationStart) return;
  let hintEl = state.typingIndicator.querySelector('.typing-hint');
  if (!hintEl) {
    hintEl = document.createElement('span');
    hintEl.className = 'typing-hint';
    state.typingIndicator.appendChild(hintEl);
  }
  hintEl.textContent = typingHintText();
}

export function showTyping() {
  const el = ensureTypingIndicator();
  // New assistant bubbles and edit-step boundaries must not strand the clock
  // above the reply. Moving the existing node also preserves its timer/state.
  if (chat.lastElementChild !== el) chat.appendChild(el);
  el.hidden = false;
  setTypingHint();
  if (!state.typingTimer) {
    state.typingTimer = setInterval(() => {
      if (state.typingIndicator && !state.typingIndicator.hidden) setTypingHint();
    }, 1000);
  }
  scrollToBottomIfNear();
}

export function hideTyping() {
  if (state.typingIndicator) state.typingIndicator.hidden = true;
  if (state.typingTimer) {
    clearInterval(state.typingTimer);
    state.typingTimer = null;
  }
  if (state.typingResumeTimer) {
    clearTimeout(state.typingResumeTimer);
    state.typingResumeTimer = null;
  }
}

export function scheduleTypingResume() {
  if (state.typingResumeTimer) clearTimeout(state.typingResumeTimer);
  state.typingResumeTimer = setTimeout(() => {
    if (state.busy) showTyping();
  }, 1000);
}

// --- streaming activity line -------------------------------------------------
// Prefer the current tool operation when available; otherwise show a short
// tail of agent_thought_chunk updates. Both are liveness signals, not a log.
const THOUGHT_BUF_MAX = 8000; // chars of thought kept (tail is all we show)
const THOUGHT_LINE_MAX = 140; // chars rendered per line
let thoughtBuf = '';
const activeTools = new Map();
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** Drop transient activity when a new turn or agent step starts. */
export function resetThoughts() {
  thoughtBuf = '';
  activeTools.clear();
  state.typingIndicator?.querySelector('.typing-thought')?.remove();
}

function thoughtSnippet() {
  const lines = thoughtBuf.split('\n');
  let line = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l) {
      line = l;
      break;
    }
  }
  if (line.length > THOUGHT_LINE_MAX) line = '…' + line.slice(-(THOUGHT_LINE_MAX - 1));
  return line;
}

function renderActivity() {
  const el = ensureTypingIndicator();
  const tools = [...activeTools.values()];
  const latestTool = tools.at(-1);
  let snippet = thoughtSnippet();
  if (latestTool) {
    snippet = tools.length > 1
      ? t('typing.activeTools', '{title} · {count, plural, one {# active} other {# active}}', { title: latestTool.title, count: tools.length })
      : latestTool.title;
  }
  let line = el.querySelector('.typing-thought');
  if (!snippet) {
    line?.remove();
    return;
  }
  if (snippet.length > THOUGHT_LINE_MAX) snippet = snippet.slice(0, THOUGHT_LINE_MAX - 1) + '…';
  if (!line) {
    line = document.createElement('span');
    line.className = 'typing-thought';
    // The sr-only "Agent is thinking" already announces the state; rapidly
    // changing tool/thought text is visual-only to avoid screen-reader spam.
    line.setAttribute('aria-hidden', 'true');
    el.appendChild(line);
  }
  line.textContent = snippet;
  line.title = snippet;
  scrollToBottomIfNear();
}

/** Accumulate a thought chunk and show it when no tool operation is active. */
export function pushThought(chunk) {
  thoughtBuf += chunk;
  if (thoughtBuf.length > THOUGHT_BUF_MAX) thoughtBuf = thoughtBuf.slice(-THOUGHT_BUF_MAX);
  renderActivity();
}

/** Track ACP tool patches by ID so completed work no longer looks active. */
export function pushToolCall(tool) {
  const id = String(tool.id ?? tool.title ?? 'tool');
  const title = String(tool.title ?? id);
  if (TERMINAL_TOOL_STATUSES.has(tool.status)) activeTools.delete(id);
  else activeTools.set(id, { title });
  renderActivity();
  showTyping();
}
