'use strict';

// Editor context: active document (tab selector) and selection readout.

import {
  CONFIG,
  state,
  docEl,
  docSelect,
  selectionEl,
  consentWarnEl,
  APP,
} from './state.js';
import { api } from './api.js';
import { addSystemMessage, renderConversation } from './messages.js';
import { maybeSetBusyFromError, withbridgeBusy, refreshStatus } from './status.js';
import { maybeShowDocIntro, reopenDocIntro, setDocInfo } from './save-consent.js';
import { applyDocIntroChoice } from './conversation.js';
import { t } from './i18n.js';

export async function refreshSelection() {
  if (!state.sessionId || !selectionEl) return;
  try {
    const r = await withbridgeBusy(api(`/api/session/${state.sessionId}/selection`));
    if (r.hasSelection && r.stats && r.stats[0] > 0) {
      selectionEl.textContent = t('selection.wordsSelected', '{count, plural, one {# word selected} other {# words selected}}', { count: r.stats[0] });
      selectionEl.hidden = false;
    } else {
      selectionEl.hidden = true;
    }
  } catch {
    selectionEl.hidden = true;
  }
}

export function updateDocSelector(active, documents) {
  docSelect.innerHTML = '';
  docSelect.title = CONFIG.pdfMode
    ? t('documents.activePdf', 'Active PDF')
    : t('documents.activeAppDocument', 'Active {app} document', { app: APP });
  for (const p of documents) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p.split(/[\\/]/).pop();
    opt.title = p;
    if (p === active) opt.selected = true;
    docSelect.appendChild(opt);
  }
  docSelect.hidden = documents.length === 0;
}

/** Switch the editor's active document to `path` and re-render around it. */
export async function switchDocument(path) {
  if (!state.sessionId || state.busy) return;
  try {
    const r = await withbridgeBusy(
      api(`/api/session/${state.sessionId}/documents/switch`, {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),
    );
    docEl.textContent = r.active ?? t('documents.unsavedDocument', '(unsaved document)');
    docEl.title = r.active ?? '';
    setDocInfo(r.active, r.versionControlled);
    // Each document has its own conversation history — after switching,
    // re-render the chat from the newly active document's history.
    await refreshChatForDocument(r.active);
    await refreshStatus();
    await refreshDocuments();
    await refreshSelection();
  } catch (e) {
    maybeSetBusyFromError(e);
    addSystemMessage(t('feedback.error', 'error: {message}', { message: e.message }), true);
  }
}

docSelect.addEventListener('change', () => {
  if (!state.sessionId || state.busy) {
    // Clicking this dropdown also fires a reconnect (see app.js): while that
    // reconnect is tearing the old session down there is no session to
    // switch on, so park the picked document — reconnect() applies it to the
    // fresh session once connect() has re-read the document list.
    if (state.connecting && docSelect.value) state.pendingDocSwitch = docSelect.value;
    return;
  }
  switchDocument(docSelect.value);
});

/**
 * Each document has its own conversation history. Track which document's
 * conversation is rendered; when the editor's active document changes (dropdown
 * switch, tab change in the editor, file open), reload that document's history.
 * A no-op when the active document hasn't changed.
 *
 * `opts.intro: false` skips the start-working modal — used by the pre-send
 * refresh, where the modal would race the message (the server-side consent
 * gate re-asks via the 409 path instead).
 * `opts.chat: false` skips the conversation re-render — used by the
 * post-send refresh: when the active document changed MID-RUN (the run
 * refused with "active document changed mid-run"), re-rendering to the new
 * document would wipe the just-finished run's bubbles, including the error
 * that explains what happened. The label/dropdown still follow; the chat
 * syncs on the next composer interaction / window focus.
 */
export async function refreshChatForDocument(active, opts = {}) {
  const key = active ?? '(unsaved)';
  if (key === state.chatDocKey) return;
  const info = await withbridgeBusy(api(`/api/session/${state.sessionId}`));
  // The fetch re-reads the active document — trust its answer over the
  // caller's (possibly stale) snapshot.
  state.chatDocKey = info.documentPath ?? '(unsaved)';
  renderConversation(info.conversation ?? []);
  if (opts.intro === false) return;
  // The active document changed: show the start-working modal for it (once
  // per document per panel session) and apply the conversation choice in
  // place — no reconnect, so pending attachments and composer text survive.
  const intro = await maybeShowDocIntro();
  if (intro?.accepted) await applyDocIntroChoice(intro.choice);
}

export async function refreshDocuments(opts = {}) {
  if (!state.sessionId) return;
  try {
    const r = await withbridgeBusy(api(`/api/session/${state.sessionId}/documents`));
    updateDocSelector(r.active, r.documents);
    setDocInfo(r.active, r.versionControlled);
    if (r.active) {
      docEl.textContent = r.active;
      docEl.title = r.active;
    }
    if (opts.chat !== false) await refreshChatForDocument(r.active, opts);
  } catch {
    /* ignore */
  }
}

// The consent badge (status bar): reopens the start-working modal so a
// cancelled decision can be changed without restarting the app — e.g.
// after cancelling the "authorize saving" modal that appeared when an
// included chapter file was opened via the editor's outline.
if (consentWarnEl) {
  consentWarnEl.addEventListener('click', async () => {
    if (state.consentResolver || state.busy) return;
    const result = await reopenDocIntro();
    if (result?.accepted) await applyDocIntroChoice(result.choice);
  });
}
