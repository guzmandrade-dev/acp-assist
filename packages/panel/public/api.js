'use strict';

// API client + agent settings persistence.

import { autoContinueEl, CONFIG, clipboardTransportEl, cmdEl, keepAwakeEl, localeEl, maxActionsEl, showFullHistoryEl, state } from './state.js';
import { localeChain } from './i18n-chain.js';

// Injected env/OS fallback, kept so clearing the explicit choice restores Auto.
const automaticLocale = CONFIG.locale;

// Blur/change handlers can fire together (notably when the locale selector
// takes focus). Serialize read-merge-write PUTs so an older full-settings save
// cannot overwrite a newer single-field choice such as locale.
let settingsWrite = Promise.resolve();
function putSettings(body) {
  const write = settingsWrite.then(() => api('/api/settings/agent', { method: 'PUT', body }));
  settingsWrite = write.catch(() => {});
  return write;
}

/** Persist only the target-app choice (PUT merges server-side). */
export function saveTargetApp(targetApp) {
  state.targetApp = targetApp;
  putSettings(JSON.stringify({ targetApp })).catch(() => {});
}

/** Persist only the UI locale; the caller reloads after this succeeds. */
export async function saveLocale(locale) {
  return putSettings(JSON.stringify({ locale }));
}

/** Persist only the document-details collapsed preference (PUT merges). */
export function saveDocInfoCollapsed(collapsed) {
  state.docInfoCollapsed = collapsed;
  putSettings(JSON.stringify({ docInfoCollapsed: collapsed })).catch(() => {});
}

/**
 * Fetch helper for the companion API: attaches the bearer token that the
 * boot script injected same-origin, decodes JSON error bodies into
 * thrown Errors carrying body.error.
 */
export async function api(path, init) {
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      // API bearer token, injected same-origin into index.html.
      ...(window.__ACP_TOKEN__ ? { authorization: `Bearer ${window.__ACP_TOKEN__}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error ?? `${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// Agent settings persist SERVER-side: the server listens on a random port each
// launch, so the page origin changes and localStorage would be wiped on restart.
// The UI uses ONE field holding the full command line ("copilot --acp");
// the split into a spawnable command + args happens on save/connect.

/** Split the single agent command line into a spawnable command + args. */
export function parseAgentCommand(raw) {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  return { command: tokens[0] ?? '', args: tokens.slice(1) };
}

/** Render persisted { command, args } back into the single input. */
export function formatAgentCommand(settings) {
  return [settings.command, ...(Array.isArray(settings.args) ? settings.args : [])]
    .join(' ')
    .trim();
}

export async function loadSettings() {
  try {
    const s = await api('/api/settings/agent');
    if (typeof s.command === 'string' && s.command) cmdEl.value = formatAgentCommand(s);
    if (typeof s.locale === 'string') {
      const requested = s.locale.trim();
      if (requested) CONFIG.locale = requested;
      else if (automaticLocale) CONFIG.locale = automaticLocale;
      else delete CONFIG.locale;
      if (localeEl) {
        const available = new Set(Array.from(localeEl.options).map((option) => option.value));
        // Show the effective base catalog for regional/unsupported manual
        // values (es-MX -> es, de -> en); empty remains the Auto choice.
        const effective = requested
          ? (localeChain(requested).find((locale) => available.has(locale)) ?? '')
          : '';
        localeEl.value = effective;
        localeEl.dataset.current = effective;
      }
    }
    if (typeof s.showFullHistory === 'boolean') {
      state.showFullHistory = s.showFullHistory;
      if (showFullHistoryEl) showFullHistoryEl.checked = s.showFullHistory;
    }
    if (typeof s.keepAwakeWhileBusy === 'boolean') {
      state.keepAwakeWhileBusy = s.keepAwakeWhileBusy;
      if (keepAwakeEl) keepAwakeEl.checked = s.keepAwakeWhileBusy;
    }
    if (typeof s.maxActionsPerMessage === 'number' && maxActionsEl) {
      maxActionsEl.value = String(s.maxActionsPerMessage);
    }
    if (typeof s.autoContinueEdits === 'boolean') {
      state.autoContinueEdits = s.autoContinueEdits;
      if (autoContinueEl) autoContinueEl.checked = s.autoContinueEdits;
    }
    if (typeof s.targetApp === 'string') state.targetApp = s.targetApp;
    if (typeof s.docInfoCollapsed === 'boolean') state.docInfoCollapsed = s.docInfoCollapsed;
    if ((s.clipboardTransport === 'auto' || s.clipboardTransport === 'wayland' || s.clipboardTransport === 'x11') && clipboardTransportEl) {
      clipboardTransportEl.value = s.clipboardTransport;
    }
  } catch {
    /* keep the HTML defaults */
  }
}

export function saveSettings() {
  const { command, args } = parseAgentCommand(cmdEl.value);
  // Only send maxActionsPerMessage when the input holds a usable number;
  // the server clamps to [1, 50] and falls back to the default otherwise.
  const maxActions = maxActionsEl ? Number(maxActionsEl.value) : NaN;
  const body = JSON.stringify({
    command,
    args,
    showFullHistory: showFullHistoryEl ? showFullHistoryEl.checked : state.showFullHistory,
    keepAwakeWhileBusy: keepAwakeEl ? keepAwakeEl.checked : state.keepAwakeWhileBusy,
    autoContinueEdits: autoContinueEl ? autoContinueEl.checked : state.autoContinueEdits,
    ...(state.targetApp ? { targetApp: state.targetApp } : {}),
    ...(clipboardTransportEl
      ? { clipboardTransport: clipboardTransportEl.value }
      : {}),
    ...(Number.isFinite(maxActions) && maxActions > 0
      ? { maxActionsPerMessage: maxActions }
      : {}),
  });
  // Fire-and-forget; a failed save must not break the UI.
  putSettings(body).catch(() => {});
}