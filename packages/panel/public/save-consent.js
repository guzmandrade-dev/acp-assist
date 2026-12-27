'use strict';

// The "start working on this document" modal (LyX save-consent is the
// non-VCS special case of it).
//
// The server saves the live document to disk on every message. The modal
// tells the user that plainly ("we are going to edit this document starting
// right now"), states whether the document is under version control (the
// "no version control" pill in the status bar stays as the persistent
// indicator), and — when the document has previous conversations — lets
// the user pick one or start a new one. For documents outside version
// control the server additionally refuses the message (409
// save-consent-required) until the user accepts, once per document per
// session. A CANCELLED modal is not a dead end: the "authorize saving"
// badge in the status bar (updateConsentWarn) stays visible until consent
// is registered, and clicking it reopens the dialog (reopenDocIntro).
// Inert consent-wise when CONFIG.hasSaveConsent is false
// (LibreOffice never writes the file — its edits are tracked changes in
// the live buffer).

import {
  CONFIG,
  state,
  vcsWarnEl,
  consentWarnEl,
  consentBackdrop,
  consentPathEl,
  consentVcsEl,
  consentSessionsEl,
  consentSessionListEl,
  consentHintEl,
  consentAcceptBtn,
  consentCancelBtn,
} from './state.js';

import { api } from './api.js';
import { t } from './i18n.js';

export const HAS_SAVE_CONSENT = Boolean(CONFIG.hasSaveConsent) && Boolean(consentBackdrop);

/**
 * Toggle the "authorize saving" badge in the status bar: visible whenever
 * the active document is outside version control and its save consent is
 * NOT registered for this panel session — including after the user CANCELLED
 * the modal (the badge is the way back in; see reopenDocIntro, wired to its
 * click in documents.js).
 */
export function updateConsentWarn() {
  if (!consentWarnEl) return;
  const consentKey = state.activeConversationKey ?? state.activeDocPath;
  consentWarnEl.hidden = !(
    HAS_SAVE_CONSENT &&
    state.activeDocPath &&
    state.docVersionControlled === false &&
    !state.saveConsentPaths.has(consentKey)
  );
}

/** Track the active document + its VCS status; toggle the warning badges.
 *  The active path is tracked even without save-consent (PDF mode uses it
 *  as "the active PDF"); only the VCS warning is gated on HAS_SAVE_CONSENT.
 *  `conversationKey` is the consent mirror key (the group key for
 *  multi-file LyX documents — consent is per group, see the server). */
export function setDocInfo(docPath, versionControlled, conversationKey) {
  state.activeDocPath = docPath || null;
  state.activeConversationKey = conversationKey ?? docPath ?? null;
  if (!HAS_SAVE_CONSENT) return;
  state.docVersionControlled = versionControlled ?? null;
  if (vcsWarnEl) vcsWarnEl.hidden = !(state.activeDocPath && state.docVersionControlled === false);
  updateConsentWarn();
}

// --- the modal ---------------------------------------------------------------

/** Radio choice values with a special meaning (real files are file names). */
const CHOICE_CURRENT = '__current__';
const CHOICE_NEW = '__new__';

function fmtWhen(ts) {
  if (!ts) return t('consent.unknownDate', 'unknown date');
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? t('consent.unknownDate', 'unknown date') : d.toLocaleString();
}

function renderSessionChoices(conversations) {
  if (!consentSessionListEl) return;
  consentSessionListEl.innerHTML = '';
  const current = conversations.find((c) => c.active && c.turnCount > 0);
  const previous = conversations.filter((c) => !c.active);

  const mk = (value, checked, label, tooltip) => {
    const row = document.createElement('label');
    row.className = 'session-choice';
    if (tooltip) row.title = tooltip; // full first request on hover
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'session-choice';
    radio.value = value;
    radio.checked = checked;
    const text = document.createElement('small');
    text.textContent = label;
    row.appendChild(radio);
    row.appendChild(text);
    consentSessionListEl.appendChild(row);
  };

  if (current) {
    mk(CHOICE_CURRENT, true, t('consent.continueCurrent', 'Continue the current conversation ({count, plural, one {# turn} other {# turns}})', { count: current.turnCount }));
  }
  for (const c of previous) {
    const label = t('consent.previousSessionLabel', '{when} — {count, plural, one {# turn} other {# turns}} — “{preview}”', { when: fmtWhen(c.lastTimestamp), count: c.turnCount, preview: c.preview || '…' });
    // The row label ellipsizes visually; the tooltip carries the full text.
    mk(c.file, !current, label, c.preview || label);
  }
  mk(CHOICE_NEW, !current, t('consent.startNew', 'Start a new conversation'));
}

function selectedChoice() {
  const checked = consentSessionListEl?.querySelector('input[name="session-choice"]:checked');
  return checked ? String(checked.value) : CHOICE_CURRENT;
}

/**
 * Show the consolidated start-working modal; resolves
 * { accepted, choice } where choice is '__current__', '__new__', or an
 * archived conversation file name.
 */
function showDocModal(docPath, conversations) {
  return new Promise((resolve) => {
    if (consentPathEl) consentPathEl.textContent = docPath ?? t('documents.unsavedDocument', '(unsaved document)');

    // Version-control line: informational; the pill in the status bar keeps
    // showing the non-VCS state persistently.
    if (consentVcsEl) {
      if (state.docVersionControlled === true) {
        consentVcsEl.textContent = t('consent.vcsControlled',
          'This document is under version control (Git) — earlier states are recoverable from Git history.');
      } else if (state.docVersionControlled === false) {
        consentVcsEl.textContent = t('consent.vcsNotControlled',
          'This document is NOT in a version-controlled folder (no Git): saving overwrites the file, and a bad edit has no history to recover from. Keeping it in a Git repository (or making manual backups) is strongly recommended.');
      } else {
        consentVcsEl.textContent = t('consent.vcsUnknown', 'Version-control status unknown for this document.');
      }
    }

    // Previous conversations, when any are persisted for this document.
    const list = Array.isArray(conversations) ? conversations : [];
    if (consentSessionsEl) consentSessionsEl.hidden = list.length === 0;
    if (list.length > 0) renderSessionChoices(list);

    if (consentHintEl) {
      consentHintEl.textContent =
        state.docVersionControlled === false
          ? t('consent.hintNonVcs', 'Do you accept that this session may save changes to the file? Cancelled by mistake? Reopen this dialog anytime via the “authorize saving” badge in the status bar.')
          : t('consent.hintDefault', 'Shown once per document and session.');
    }
    if (consentAcceptBtn) {
      consentAcceptBtn.textContent = state.docVersionControlled === false
        ? t('consent.acceptAndStart', 'Accept and start')
        : t('consent.startButton', 'Start');
    }

    if (consentBackdrop) consentBackdrop.hidden = false;
    consentAcceptBtn?.focus();
    state.consentResolver = (accepted) => {
      if (consentBackdrop) consentBackdrop.hidden = true;
      state.consentResolver = null;
      resolve(accepted ? { accepted: true, choice: selectedChoice() } : { accepted: false, choice: null });
    };
  });
}

consentAcceptBtn?.addEventListener('click', () => state.consentResolver?.(true));
consentCancelBtn?.addEventListener('click', () => state.consentResolver?.(false));
consentBackdrop?.addEventListener('mousedown', (e) => {
  if (e.target === consentBackdrop) state.consentResolver?.(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.consentResolver) state.consentResolver(false);
});

/** POST the save-consent acceptance for a path on the CURRENT session.
 *  Returns the consent key the server registered (the group key for
 *  multi-file documents), or null when the POST failed. */
async function postSaveConsent(docPath) {
  try {
    const r = await api(`/api/session/${state.sessionId}/save-consent`, {
      method: 'POST',
      body: JSON.stringify({ path: docPath }),
    });
    return typeof r?.key === 'string' ? r.key : null;
  } catch {
    /* stale session: the server re-asks via the stream's 409 */
    return null;
  }
}

/** Register consent for a path on the client mirror + the server session.
 *  The mirror keys by the consent key (group key for multi-file
 *  documents), so approving the master clears the badge on every chapter. */
async function registerConsent(docPath) {
  const key = state.activeConversationKey ?? docPath;
  if (state.saveConsentPaths.has(key)) return;
  const serverKey = await postSaveConsent(docPath);
  state.saveConsentPaths.add(serverKey ?? key);
  updateConsentWarn();
}

/** Ask + register consent for a document path; false when declined. */
export async function requestSaveConsent(docPath) {
  const result = await showDocModal(docPath, []);
  if (!result.accepted) {
    updateConsentWarn();
    return false;
  }
  await registerConsent(docPath);
  return true;
}

/**
 * Fetch the persisted conversations of the session's current document key
 * (best-effort: [] when there is no session, the request fails, or history
 * is not configured server-side — the modal works without the list).
 */
export async function fetchConversations() {
  if (!state.sessionId) return [];
  try {
    const r = await api(`/api/session/${state.sessionId}/conversations`);
    return Array.isArray(r.conversations) ? r.conversations : [];
  } catch {
    return [];
  }
}

/**
 * Show the consolidated start-working modal (edit notice + VCS status +
 * previous-conversation picker) once per document key per panel session —
 * at connect time and whenever the active document changes, NOT on send.
 * Returns null when the modal was already shown for this document, else
 * { accepted, choice } where `choice` is '__current__', '__new__', or an
 * archived conversation file name. The CALLER applies the choice (see
 * applyDocIntroChoice in conversation.js). Non-VCS documents also register
 * save consent here; the server re-asks via 409 when state was stale.
 */
export async function maybeShowDocIntro() {
  const key = state.chatDocKey ?? state.activeDocPath ?? '(unsaved)';
  if (state.docIntroDone.has(key)) return null;
  state.docIntroDone.add(key);
  if (!consentBackdrop) return { accepted: true, choice: CHOICE_CURRENT };
  const conversations = await fetchConversations();
  const result = await showDocModal(state.activeDocPath, conversations);
  if (!result.accepted) {
    // Cancelled: the status-bar badge stays/becomes visible so the user can
    // reopen the dialog (reopenDocIntro) without restarting the app.
    updateConsentWarn();
    return { accepted: false, choice: CHOICE_CURRENT };
  }
  if (
    HAS_SAVE_CONSENT &&
    state.activeDocPath &&
    state.docVersionControlled === false
  ) {
    await registerConsent(state.activeDocPath);
  }
  updateConsentWarn();
  return result;
}

/**
 * Reopen the start-working modal for the ACTIVE document on demand — the
 * status-bar "authorize saving" badge click (documents.js) and the composer
 * "Sessions…" button (conversation.js openSessionPicker). Unlike
 * maybeShowDocIntro this is NOT once-per-document: a cancelled or wrong
 * decision must be changeable without an app restart. Returns
 * { accepted, choice } like maybeShowDocIntro, or null when there is no
 * modal to show. The caller applies the conversation choice.
 *
 * `conversations` may be prefetched by the caller (the Sessions button
 * checks for an empty list before opening); otherwise it is fetched here.
 * Save-consent registration stays the LyX special case (HAS_SAVE_CONSENT):
 * other apps never write the file, so there is nothing to register — but
 * their conversation picker works the same.
 */
export async function reopenDocIntro(conversations) {
  if (!consentBackdrop) return null;
  const list = conversations ?? (await fetchConversations());
  const result = await showDocModal(state.activeDocPath, list);
  if (!result.accepted) {
    updateConsentWarn();
    return result;
  }
  if (HAS_SAVE_CONSENT && state.activeDocPath && state.docVersionControlled === false) {
    await registerConsent(state.activeDocPath);
  }
  updateConsentWarn();
  return result;
}
