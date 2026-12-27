'use strict';

// Panel entry point: composer wiring, window-level event hooks, and the
// boot sequence. The real logic lives in the modules next to this file
// (state, api, markdown, messages, typing, status, save-consent,
// install, documents, events, conversation, attachments).

import {
  CONFIG,
  APP,
  state,
  input,
  sendBtn,
  stopBtn,
  undoBtn,
  pinBtn,
  reconnectBtn,
  newSessionBtn,
  sessionsBtn,
  cmdEl,
  localeEl,
  docSelect,
  fileInput,
  selectionEl,
  bridgeBusyText,
  appSelect,
  targetSettingsEl,
  targetAppListEl,
  targetAppHintEl,
  showFullHistoryEl,
  maxActionsEl,
  autoContinueEl,
  keepAwakeEl,
  keepAwakeRow,
  clipboardTransportEl,
  clipboardTransportRow,
  reviewBtn,
  openViewerBtn,
} from './state.js';
import { api, loadSettings, saveLocale, saveSettings, saveTargetApp } from './api.js';
import { addSystemMessage, rerenderAssistantTexts, showEmpty } from './messages.js';
import {
  maybeSetBusyFromError,
  setStatusText,
  updateComposerState,
  withbridgeBusy,
} from './status.js';
import { connect, reconnect, send, newSession, openSessionPicker } from './conversation.js';
import { setupDocInfoToggle } from './doc-info.js';
import { refreshDocuments, refreshSelection } from './documents.js';
import { applyInstallButtonLocale } from './install.js';
import './review.js';
import './pdf.js';

import { setupUpdateRow } from './update.js';
import { setupChatSearch } from './chat-search.js';
import { initI18n, localizeDom, t } from './i18n.js';

// Refresh the editor context (active document tab + selection indicator) only
// when the user interacts with the composer — never on a timer. Every pipe
// command dispatched into the editor makes it snap its view back to the cursor, so
// even a 2s status poll breaks wheel-scrolling an unfocused
// editor window (Windows scrolls inactive windows under the cursor). The
// authoritative context is re-read server-side when a message is sent.
// With CONFIG.eventPush (LO) this whole heuristic is REPLACED by the
// server-push refresh channel (events.js).
function refreshEditorContext() {
  if (!state.sessionId || state.busy) return;
  refreshDocuments();
  // LyX deliberately does NOT refresh the selection on composer
  // interaction: the selection read dispatches a `copy` LFUN that
  // clears/overwrites the system clipboard — wiping whatever the user
  // copied to paste into the composer.
  if (CONFIG.composerRefreshSelection) refreshSelection();
}
if (!CONFIG.eventPush) {
  input.addEventListener('input', () => {
    if (state.editorContextRefreshTimer) clearTimeout(state.editorContextRefreshTimer);
    state.editorContextRefreshTimer = setTimeout(refreshEditorContext, 400);
  });
  input.addEventListener('focus', refreshEditorContext);

  // One document refresh per window focus: the pipe has no "list open
  // buffers" LFUN, so this is how tabs opened/switched in the editor get discovered
  // after an app restart. A single LFUN on a deliberate focus change — unlike
  // a poll, it never fires while the user scrolls an unfocused editor window (scrolling does not change focus). Documents only: refreshing the
  // selection dispatches a `copy` LFUN that overwrites the system clipboard,
  // which we don't want on a passive window focus.
  window.addEventListener('focus', () => {
    if (!state.sessionId || state.busy) return;
    refreshDocuments();
  });
}

sendBtn.addEventListener('click', send);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

stopBtn.addEventListener('click', async () => {
  if (!state.busy || !state.sessionId) return;
  state.currentAbort?.abort();
  try {
    await api(`/api/session/${state.sessionId}/cancel`, { method: 'POST' });
  } catch {
    /* the stream ends with the abort anyway */
  }
});

undoBtn.addEventListener('click', async () => {
  if (state.busy || !state.sessionId) return;
  try {
    await withbridgeBusy(api(`/api/session/${state.sessionId}/undo`, { method: 'POST' }));
    addSystemMessage(t('feedback.undoSent', 'Undo sent to {app}', { app: APP }));
  } catch (e) {
    addSystemMessage(t('feedback.undoFailed', 'Undo failed: {error}', { error: e.message }), true);
  }
});

reconnectBtn.addEventListener('click', reconnect);

// New session: archive this conversation and start a fresh agent session
// in place — no app restart (see conversation.js newSession()).
newSessionBtn.addEventListener('click', newSession);

// Sessions…: reopen the start-working modal's previous-conversation picker
// mid-session (see conversation.js openSessionPicker). Hidden in PDF mode,
// where the modal's edit-notice copy does not apply.
if (sessionsBtn) {
  sessionsBtn.addEventListener('click', openSessionPicker);
}

// Clicking the file dropdown means "show me the open documents", but the
// list is only as fresh as the last connect — and the editor pipe (LyX/LO)
// can answer slowly after an app restart. So opening the dropdown also
// fires the Reconnect action (the button disables while it runs), which
// re-reads the document list. reconnect() no-ops while a turn is streaming
// or a (re)connect is already in flight; a document picked from the
// dropdown during that reconnect is parked and applied to the new session
// (see documents.js / conversation.js).
docSelect.addEventListener('mousedown', () => {
  reconnect();
});

pinBtn.addEventListener('click', () => {
  state.followMode = !state.followMode;
  pinBtn.setAttribute('aria-pressed', String(state.followMode));
  pinBtn.title = state.followMode
    ? t('toolbar.pinTooltipEnabled', 'Keep this window on top')
    : t('toolbar.pinTooltipDisabledShort', 'Floating disabled');
  pinBtn.setAttribute('aria-label', pinBtn.title);
  window.electron?.toggleAlwaysOnTop?.();
});

// Unified app only: CONFIG.switcher lists the bundled editor apps. The
// switch reloads the panel with ?app=<id> — the host serves that app's
// config/token and routes every API call to that app's backend, so one
// editor app is active at a time while its history stays on disk.
function setupAppSwitcher() {
  const switcher = CONFIG.switcher;
  if (!appSelect || !switcher || !Array.isArray(switcher.apps) || switcher.apps.length < 2) return;
  for (const app of switcher.apps) {
    const opt = document.createElement('option');
    opt.value = app.id;
    opt.textContent = app.labelId ? t(app.labelId, app.label) : app.label;
    appSelect.appendChild(opt);
  }
  appSelect.value = switcher.current;
  appSelect.hidden = false;
  appSelect.addEventListener('change', () => {
    const url = new URL(window.location.href);
    url.searchParams.set('app', appSelect.value);
    window.location.href = url.toString();
  });
}

// Target-application picker: the icon button right of the editor dropdown.
// CONFIG.targetApps lists this app family's targets (LibreOffice/OpenOffice,
// ONLYOFFICE/Euro-Office); the choice persists server-side as the agent
// setting `targetApp` and takes effect on the next reconnect/install.
function setupTargetAppPicker() {
  const targets = CONFIG.targetApps;
  if (!targetSettingsEl || !targetAppListEl || !Array.isArray(targets) || targets.length < 2) return;
  for (const target of targets) {
    const label = document.createElement('label');
    label.className = 'settings-check';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'target-app';
    radio.value = target.id;
    radio.checked = state.targetApp === target.id || (!state.targetApp && target.id === targets[0].id);
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      saveTargetApp(target.id);
      if (targetAppHintEl) {
        targetAppHintEl.textContent = target.hintId
          ? t(target.hintId, target.hint ?? '')
          : (target.hint ?? '');
      }
    });
    const small = document.createElement('small');
    small.textContent = target.labelId ? t(target.labelId, target.label) : target.label;
    label.append(radio, small);
    targetAppListEl.appendChild(label);
  }
  const active = targets.find((target) => target.id === (state.targetApp || targets[0].id));
  if (targetAppHintEl) {
    targetAppHintEl.textContent = active?.hintId
      ? t(active.hintId, active.hint ?? '')
      : (active?.hint ?? '');
  }
  targetSettingsEl.hidden = false;
}

async function start() {
  // Resolve + load the UI locale before first render so t() never shows a
  // half-translated panel (t() falls back to the English source meanwhile).
  await initI18n();
  localizeDom();
  if (bridgeBusyText) {
    bridgeBusyText.textContent = t(
      CONFIG.busyTextId ?? 'status.talkingToEditor',
      CONFIG.busyText ?? 'talking to the editor…',
    );
  }
  applyInstallButtonLocale();
  setupChatSearch();
  setupDocInfoToggle();
  setupAppSwitcher();
  setupTargetAppPicker();
  setupUpdateRow();
  // The Sessions… picker button: everywhere the start-working modal applies
  // (not PDF mode, whose "document" is read-only).
  if (sessionsBtn && !CONFIG.pdfMode) sessionsBtn.hidden = false;
  input.placeholder = t('composer.placeholder', 'Ask the agent. It reads the document and your selection, then decides: reply here, insert at the cursor, or rewrite what you selected.');
  // PDF-review mode: the "document" is a read-only PDF, so the composer
  // swaps Undo for Review… and gains Open-in-viewer; the agent only ever
  // replies in prose there.
  if (CONFIG.pdfMode) {
    undoBtn.hidden = true;
    reviewBtn.hidden = false;
    openViewerBtn.hidden = false;
    // PDF review is prose-only: the edits-per-message limit does not apply.
    const maxActionsRow = document.getElementById('max-actions-row');
    if (maxActionsRow) maxActionsRow.hidden = true;
    const autoContinueRow = document.getElementById('auto-continue-row');
    if (autoContinueRow) autoContinueRow.hidden = true;
    if (targetSettingsEl) targetSettingsEl.hidden = true;
    input.placeholder = t('composer.pdfPlaceholder', 'Ask about the PDF — the agent answers in prose. Use Review… for the structured report.');
    const hint = document.getElementById('composer-hint');
    if (hint) hint.textContent = t('composer.pdfHint', 'The agent answers in prose — the PDF is never edited. Open in viewer shows the PDF beside this panel.');
  }
  if (selectionEl) selectionEl.hidden = true;
  showEmpty();
  stopBtn.style.display = '';
  fileInput.style.display = '';
  sendBtn.title = t('composer.sendTooltip', 'Send message (Enter)');
  reconnectBtn.title = t('toolbar.reconnectTooltip', 'Reconnect: restart the agent session and re-read the document');
  pinBtn.setAttribute('aria-pressed', 'false');
  pinBtn.title = t('toolbar.pinTooltipDisabledShort', 'Floating disabled');
  if (localeEl) {
    localeEl.addEventListener('change', async () => {
      const previous = localeEl.dataset.current ?? '';
      const next = localeEl.value;
      localeEl.disabled = true;
      try {
        const saved = await saveLocale(next);
        if (saved.locale !== next) throw new Error('locale was not persisted');
        // Re-read settings + catalogs from scratch only after the PUT wins.
        window.location.reload();
      } catch (e) {
        localeEl.value = previous;
        localeEl.disabled = false;
        setStatusText(t('settings.localeSaveFailed', 'Could not save language: {error}', {
          error: String(e.message ?? e),
        }));
      }
    });
  }
  cmdEl.addEventListener('blur', saveSettings);
  if (showFullHistoryEl) {
    showFullHistoryEl.addEventListener('change', () => {
      state.showFullHistory = showFullHistoryEl.checked;
      saveSettings();
      rerenderAssistantTexts();
    });
  }
  // Keep-awake only exists in the Electron shell (powerSaveBlocker via the
  // preload bridge); in the standalone browser host the row stays hidden.
  if (keepAwakeRow && typeof window.electron?.keepAwake === 'function') {
    keepAwakeRow.hidden = false;
  }
  // Clipboard transport picker: LyX-on-Linux only (CONFIG.hasClipboardTransport).
  if (clipboardTransportRow && CONFIG.hasClipboardTransport) {
    clipboardTransportRow.hidden = false;
  }
  if (clipboardTransportEl) {
    clipboardTransportEl.addEventListener('change', () => saveSettings());
  }
  if (keepAwakeEl) {
    keepAwakeEl.addEventListener('change', () => {
      state.keepAwakeWhileBusy = keepAwakeEl.checked;
      saveSettings();
    });
  }
  if (maxActionsEl) {
    maxActionsEl.addEventListener('change', saveSettings);
  }
  if (autoContinueEl) {
    autoContinueEl.addEventListener('change', () => {
      state.autoContinueEdits = autoContinueEl.checked;
      saveSettings();
    });
  }
  const settingsDetails = document.querySelector('.agent-settings');
  document.addEventListener('pointerdown', (e) => {
    for (const details of [settingsDetails, targetSettingsEl]) {
      if (details instanceof HTMLDetailsElement && details.open
          && !details.contains(e.target)) {
        details.open = false;
      }
    }
  });
  updateComposerState();
  connect().catch((e) => {
    maybeSetBusyFromError(e);
    if (!state.bridgeBusy) {
      setStatusText(t('status.connectFailed', 'failed to connect: {error}', { error: e.message }));
      const statusEl = document.getElementById('status');
      statusEl.className = 'status bad';
    }
    const details = document.querySelector('.agent-settings');
    if (details && typeof details.open === 'boolean') details.open = true;
  });
}

// Settings load is async (server round-trip); connect must wait for it so the
// first session uses the persisted agent command instead of the HTML defaults.
loadSettings().finally(() => {
  start().catch((e) => console.error('panel start failed', e));
});