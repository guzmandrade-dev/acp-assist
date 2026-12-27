'use strict';

// Status line, the busy/composer state machine, and the "talking to the
// editor" indicator.

import {
  CONFIG,
  APP,
  state,
  statusEl,
  statusText,
  editorSpinner,
  bridgeBusyText,
  sendBtn,
  stopBtn,
  undoBtn,
  attachBtn,
  newSessionBtn,
  sessionsBtn,
  input,
} from './state.js';
import { api } from './api.js';
import { showTyping, hideTyping } from './typing.js';
import { hideInstallButton, refreshInstallable } from './install.js';
import { t } from './i18n.js';

export function setStatusText(text) {
  if (statusText) statusText.textContent = text;
  else if (statusEl) statusEl.textContent = text;
}

// "talking to the editor" indicator: shown while any request that dispatches into
// the editor's pipe is in flight (documents, selection, switch, undo, and the
// pre-stream context read when sending a message). Counter-based so
// overlapping requests keep it visible until the last one settles.
function bridgeBusyStart() {
  state.bridgeRequestCount++;
  if (editorSpinner) editorSpinner.hidden = false;
  if (bridgeBusyText) bridgeBusyText.hidden = false;
}
function bridgeBusyEnd() {
  state.bridgeRequestCount = Math.max(0, state.bridgeRequestCount - 1);
  if (state.bridgeRequestCount === 0) {
    if (editorSpinner) editorSpinner.hidden = true;
    if (bridgeBusyText) bridgeBusyText.hidden = true;
  }
}
export async function withbridgeBusy(promise) {
  bridgeBusyStart();
  try {
    return await promise;
  } finally {
    bridgeBusyEnd();
  }
}

function updateStatusClass() {
  if (!statusEl) return;
  let cls = 'status';
  if (state.bridgeBusy) cls += ' busy';
  else if (state.bridgeAvailable) cls += ' ok';
  else cls += ' bad';
  statusEl.className = cls;
}

export function updateComposerState() {
  const canSend = state.sessionId && !state.busy && !state.bridgeBusy;
  sendBtn.disabled = !canSend;
  undoBtn.disabled = !state.sessionId || state.busy;
  attachBtn.disabled = !state.sessionId || state.busy;
  if (newSessionBtn) newSessionBtn.disabled = !state.sessionId || state.busy || state.connecting;
  if (sessionsBtn) sessionsBtn.disabled = !state.sessionId || state.busy || state.connecting;
  stopBtn.hidden = !state.busy;
  // textarea stays enabled for typing per spec
  if (input) input.disabled = false;
}

export function setbridgeBusyState(busyState) {
  state.bridgeBusy = busyState;
  updateStatusClass();
  updateComposerState();
}

export function maybeSetBusyFromError(e) {
  if (e && typeof e.message === 'string' && /timeout/i.test(e.message)) {
    setbridgeBusyState(true);
    setStatusText(t('status.appBusy', '{app} is busy — dismiss any dialog in {app}', { app: APP }));
  }
}

export function setBusy(busyState) {
  state.busy = busyState;
  updateComposerState();
  if (busyState) {
    showTyping();
  } else {
    hideTyping();
    state.currentAbort = null;
  }
}

export async function refreshStatus() {
  try {
    const st = await api('/api/status');
    state.bridgeAvailable = Boolean(st[CONFIG.statusKey ?? 'bridgeAvailable']);
    if (state.bridgeAvailable) {
      setbridgeBusyState(false);
      setStatusText(t('status.appConnected', '{app} connected', { app: APP }));
      // OO: the Download-bridge button stays available while connected
      // (plugin updates are manual reinstalls); LO hides it once bridged.
      if (CONFIG.bridgeDownload) await refreshInstallable();
      else hideInstallButton();
    } else {
      setStatusText(t(
        CONFIG.statusMissingId ?? 'status.bridgeNotFound',
        CONFIG.statusMissing ?? 'Bridge not found — open the editor and start it',
      ));
      await refreshInstallable();
    }
    updateStatusClass();
  } catch {
    // Our own Express API is unreachable — that is not an editor dialog block.
    state.bridgeAvailable = false;
    state.bridgeBusy = false;
    updateStatusClass();
    setStatusText(t('status.serverUnreachable', 'server unreachable — restart the app'));
  }
}