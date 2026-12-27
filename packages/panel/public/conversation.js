'use strict';

// The conversation itself: the applied-edit feedback line under each
// reply, the streaming message reader, send (with the save-consent
// gate), connect, and reconnect.

import {
  APP,
  CONFIG,
  LIVE_RENDER_MS,
  state,
  chat,
  cmdEl,
  docEl,
  input,
  reconnectBtn,
  newSessionBtn,
  statusEl,
  setKeepAwake,
} from './state.js';
import { api, parseAgentCommand, saveSettings } from './api.js';
import { addMessage, addSystemMessage, renderConversation, showEmpty, hideEmpty } from './messages.js';
import { renderAssistantText } from './markdown.js';
import {
  maybeSetBusyFromError,
  setBusy,
  setStatusText,
  updateComposerState,
  withbridgeBusy,
  refreshStatus,
} from './status.js';
import { showTyping, hideTyping, scheduleTypingResume, pushThought, pushToolCall, resetThoughts, setTypingHint } from './typing.js';
import { resetContextUsage, updateContextUsage } from './usage.js';
import { updateAgentModel } from './model.js';
import { scrollToBottomIfNear } from './messages.js';
import {
  HAS_SAVE_CONSENT,
  fetchConversations,
  maybeShowDocIntro,
  reopenDocIntro,
  requestSaveConsent,
  setDocInfo,
} from './save-consent.js';
import { updateDocSelector, refreshDocuments, refreshSelection, switchDocument } from './documents.js';
import { closeEventChannel, openEventChannel } from './events.js';
import { renderChips } from './attachments.js';
import { t } from './i18n.js';

/**
 * The feedback line under an assistant reply: what was applied where
 * ("Inserted after [p5] · Undo edit"), an error, or the stopped note.
 */
export function renderFeedback(msgDiv, { applied, target, target2, address, module, cancelled, error, tagNote, appliedNote, targetFile }) {
  const feedback = document.createElement('div');
  let prefix = '';
  let undoLabel = t('common.undoEdit', 'Undo edit');
  let showUndo = false;
  const slides = module === 'impress' || module === 'draw';

  if (error) {
    feedback.className = 'feedback error';
    prefix = t('feedback.notApplied', 'Not applied: {error}', { error });
  } else if (cancelled) {
    feedback.className = 'feedback stopped';
    prefix = t('feedback.stoppedBeforeApplying', 'Stopped before applying');
  } else if (applied === 'none') {
    feedback.className = 'feedback none';
    prefix = t('feedback.documentUnchanged', 'Replied in chat — document unchanged');
  } else if (applied) {
    feedback.className = 'feedback applied';
    showUndo = true;
    switch (applied) {
      case 'insert':
        prefix = t('feedback.insertedAtCursor', 'Inserted at the cursor in {app}', { app: APP });
        break;
      case 'insert-top':
        prefix = t('feedback.insertedAtTop', 'Inserted at the top of the document');
        undoLabel = t('feedback.undoEditTwice', 'Undo edit (×2)');
        break;
      case 'insert-after':
        prefix = slides
          ? (target === 0
              ? t('feedback.slideInsertedAtStart', 'Inserted a new slide at the very start of the deck')
              : t('feedback.slideInsertedAfter', 'Inserted a new slide after s{target} in {app}', { target: target ?? '?', app: APP }))
          : t('feedback.insertedAfter', 'Inserted after [p{target}] in {app}', { target: target ?? '?', app: APP });
        break;
      case 'insert-before':
        prefix = t('feedback.insertedBefore', 'Inserted before [p{target}] in {app}', { target: target ?? '?', app: APP });
        break;
      case 'rewrite':
        prefix = slides
          ? t('feedback.replacedFrame', 'Replaced the selected frame in {app}', { app: APP })
          : t('feedback.replacedSelection', 'Replaced the selection in {app}', { app: APP });
        break;
      case 'rewrite-slide':
        prefix = t('feedback.replacedSlide', 'Replaced slide s{target} in {app}', { target: target ?? '?', app: APP });
        break;
      case 'write-cells':
        prefix = t('feedback.wroteCells', 'Wrote cells at {address} in {app}', { address: address ?? t('feedback.theSelection', 'the selection'), app: APP });
        break;
      case 'insert-rows':
        prefix = t('feedback.insertedRowAbove', 'Inserted a row above {address} in {app}', { address: address ?? t('feedback.theSelection', 'the selection'), app: APP });
        break;
      case 'insert-cols':
        prefix = t('feedback.insertedColumnLeft', 'Inserted a column left of {address} in {app}', { address: address ?? t('feedback.theSelection', 'the selection'), app: APP });
        break;
      case 'rewrite-at':
        prefix = t('feedback.replacedAt', 'Replaced [p{target}] in {app}', { target: target ?? '?', app: APP });
        break;
      case 'delete-at':
        prefix = t('feedback.deletedAt', 'Deleted [p{target}] from {app}', { target: target ?? '.', app: APP });
        break;
      case 'merge':
        prefix = t('feedback.merged', 'Merged [p{target}] with [p{target2}] in {app}', { target: target ?? '?', target2: target2 ?? '?', app: APP });
        break;
      case 'move':
        prefix = t('feedback.moved', 'Moved [p{target}] to after [p{target2}] in {app}', { target: target ?? '?', target2: target2 ?? '?', app: APP });
        break;
      case 'edit-file':
        // Cross-file switch inside a multi-file document: no document edit
        // happened, so there is nothing to undo here.
        prefix = t('feedback.switchedFile', 'Switched the editor to {file}', { file: (targetFile ?? '?').split(/[\\/]/).pop() });
        showUndo = false;
        break;
      default:
        prefix = t('feedback.appliedGeneric', 'Applied {applied}', { applied });
    }
  } else {
    feedback.className = 'feedback none';
    prefix = t('feedback.documentUnchanged', 'Replied in chat — document unchanged');
  }

  // Cross-file runs: the edit landed in a different file than the one
  // currently active — say which file.
  if (applied && applied !== 'none' && applied !== 'edit-file' && targetFile) {
    const targetBase = targetFile.split(/[\\/]/).pop();
    const activeBase = (state.activeDocPath ?? '').split(/[\\/]/).pop();
    if (targetBase && targetBase !== activeBase) {
      prefix += ` — ${t('feedback.inFile', 'in {file}', { file: targetBase })}`;
    }
  }
  // The server auto-corrects near-miss action tags (typos like
  // "[AACTION:") so the edit still applies; tell the user it happened.
  if (tagNote) {
    prefix += ` — ${t('feedback.tagAutoCorrected', 'action tag auto-corrected from “{tag}”', { tag: tagNote })}`;
  }
  // Extra server note on an applied edit (e.g. the file-write fallback
  // landed on disk but the editor's reload is still pending).
  if (appliedNote) {
    prefix += ` — ${appliedNote}`;
  }

  feedback.appendChild(document.createTextNode(prefix));
  if (showUndo) {
    feedback.appendChild(document.createTextNode(' · '));
    const btn = document.createElement('button');
    btn.className = 'link';
    btn.textContent = undoLabel;
    btn.addEventListener('click', async () => {
      if (!state.sessionId || state.busy) return;
      try {
        await withbridgeBusy(api(`/api/session/${state.sessionId}/undo`, {
          method: 'POST',
          // Cross-file runs: route the undo to the file the edit landed in.
          ...(targetFile ? { body: JSON.stringify({ path: targetFile }) } : {}),
        }));
        addSystemMessage(t('feedback.undoSent', 'Undo sent to {app}', { app: APP }));
      } catch (e) {
        addSystemMessage(t('feedback.undoFailed', 'Undo failed: {error}', { error: e.message }), true);
      }
    });
    feedback.appendChild(btn);
  }
  msgDiv.appendChild(feedback);
}

/**
 * Stream one message: POST to the SSE endpoint, parse the {"text"},
 * {"thought"}, {"tool"}, {"applied"}, and {"appliedStep"} frames, and render
 * the reply live. Returns the turn outcome for the caller.
 */
export async function streamMessage(message) {
  // Hold a power-save blocker for the whole run when the user opted in
  // (long multi-edit runs must not die to the OS sleep timer).
  await setKeepAwake(true);
  try {
    return await streamMessageInner(message);
  } finally {
    await setKeepAwake(false);
  }
}

async function streamMessageInner(message) {
  let { div, textDiv } = addMessage('assistant', '');
  const ctrl = new AbortController();
  state.currentAbort = ctrl;
  setBusy(true);
  state.generationStart = Date.now();
  state.agentStart = 0;
  showTyping();
  resetThoughts();

  let res;
  try {
    // The response headers arrive only after the server has finished reading
    // the document context from the editor (save + outline + selection), so this
    // fetch window is exactly the "talking to the editor" phase — and its end
    // is when the agent gets prompted (state.agentStart drives the hint label).
    res = await withbridgeBusy(
      fetch(`/api/session/${state.sessionId}/message/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(window.__ACP_TOKEN__ ? { authorization: `Bearer ${window.__ACP_TOKEN__}` } : {}),
        },
        body: JSON.stringify({ message }),
        signal: ctrl.signal,
      }),
    );
  } catch (e) {
    if (e.name === 'AbortError') {
      // The user pressed Stop before the stream even started (the fetch
      // was still waiting for response headers). Give the turn its
      // "Stopped before applying" feedback instead of a silent bubble.
      hideTyping();
      state.generationStart = 0;
      textDiv.innerHTML = renderAssistantText(t('stream.noResponse', '(no response)'));
      renderFeedback(div, {
        applied: null, target: null, target2: null, address: null,
        module: null, cancelled: true, error: null,
      });
      setBusy(false);
      return { full: '', applied: null, cancelled: true, error: null };
    }
    maybeSetBusyFromError(e);
    hideTyping();
    state.generationStart = 0;
    setBusy(false);
    throw e;
  }

  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error ?? `${res.status} ${res.statusText}`);
    // Machine-readable save-consent refusal (LyX; see send()).
    err.code = body.code;
    err.documentPath = body.documentPath;
    maybeSetBusyFromError(err);
    hideTyping();
    state.generationStart = 0;
    setBusy(false);
    throw err;
  }

  // Headers received: the editor round-trip is done and the agent prompt is
  // on its way — from here on the elapsed time is agent time.
  state.agentStart = Date.now();
  setTypingHint();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let applied = null;
  let appliedNote = null;
  let target = null;
  let target2 = null;
  let targetFile = null;
  let address = null;
  let module = null;
  let tagNote = null;
  let cancelled = false;
  let error = null;
  let stopReason = null;
  let started = false;
  const usedTools = [];
  let toolLine = null;
  // Multi-action runs: close one assistant bubble per applied edit and
  // start a fresh bubble for the next agent step in the same request.
  const streamSteps = [];

  const setToolLine = (text) => {
    if (!toolLine) {
      toolLine = document.createElement('div');
      toolLine.className = 'tools';
      div.appendChild(toolLine);
    }
    toolLine.textContent = text;
  };

  // Throttled live render (see LIVE_RENDER_MS): one full fence-aware
  // render per burst of chunks instead of one per chunk.
  let liveRenderTimer = null;
  const cancelLiveRender = () => {
    if (liveRenderTimer !== null) {
      clearTimeout(liveRenderTimer);
      liveRenderTimer = null;
    }
  };
  const renderLive = () => {
    liveRenderTimer = null;
    div._rawText = full; // for the copy/quote actions
    textDiv.innerHTML = renderAssistantText(full, applied);
    scrollToBottomIfNear();
    scheduleTypingResume();
  };
  const scheduleLiveRender = () => {
    if (liveRenderTimer === null) {
      liveRenderTimer = setTimeout(renderLive, LIVE_RENDER_MS);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!frame.startsWith('data: ')) continue;
        let payload;
        try {
          payload = JSON.parse(frame.slice(6));
        } catch {
          continue;
        }
        if (payload.error) {
          error = payload.error;
          maybeSetBusyFromError({ message: error });
        } else if (payload.thought) {
          // Streamed reasoning (agent_thought_chunk): a live one-line tail
          // in the typing indicator — shown until the reply text starts.
          pushThought(String(payload.thought));
          if (!started) showTyping();
        } else if (payload.text) {
          full += payload.text;
          started = true;
          hideTyping();
          scheduleLiveRender();
        } else if (payload.tool) {
          const tool = payload.tool;
          pushToolCall(tool);
          if (tool.status === 'completed') {
            if (!usedTools.includes(tool.title)) usedTools.push(tool.title);
            setToolLine(t('stream.usedTools', 'Used {tools}', { tools: usedTools.join(', ') }));
          } else if (tool.status === 'failed' || tool.status === 'cancelled') {
            // Raw agent tool title + internal status enum: intentionally left untranslated.
            setToolLine(`${tool.title}: ${tool.status}`);
          } else {
            setToolLine(t('stream.usingTool', 'Using {title}…', { title: tool.title }));
          }
          scrollToBottomIfNear();
        } else if (payload.usage) {
          // Keep the latest snapshot above the composer, not in a scrolling bubble.
          updateContextUsage(payload.usage);
        } else if (payload.applied) {
          applied = payload.applied;
          appliedNote = payload.note ?? null;
          target = payload.target ?? null;
          target2 = payload.target2 ?? null;
          targetFile = payload.targetFile ?? null;
          address = payload.address ?? null;
          module = payload.module ?? null;
          tagNote = payload.tagNote ?? null;
          div._applied = applied; // quote strips the ```writer block like the render does
        } else if (payload.appliedStep) {
          // Boundary between two edits of one multi-action run: close the
          // current bubble (with its feedback) and start a fresh one below
          // for the next agent step (whose thinking starts from scratch).
          cancelLiveRender();
          resetThoughts();
          div._rawText = full;
          div._applied = applied;
          textDiv.innerHTML =
            renderAssistantText(full, applied) || (started ? '' : renderAssistantText(t('stream.noResponse', '(no response)')));
          renderFeedback(div, { applied, target, target2, address, module, cancelled, error, tagNote, appliedNote, targetFile });
          streamSteps.push({ div, textDiv, text: full, applied, target, target2, address, module, error, cancelled, tagNote, targetFile });
          const next = addMessage('assistant', '');
          div = next.div;
          textDiv = next.textDiv;
          toolLine = null;
          usedTools.length = 0;
          applied = null;
          target = null;
          target2 = null;
          targetFile = null;
          address = null;
          module = null;
          tagNote = null;
          error = null;
          cancelled = false;
          full = '';
          started = false;
        } else if (payload.tagNote) {
          // LyX server shape: the near-miss tag note arrives as its own
          // frame; LO attaches it to the applied/none frames. Handle both.
          tagNote = payload.tagNote;
        } else if (payload.action === 'none') {
          applied = 'none';
          tagNote = payload.tagNote ?? null;
        } else if (payload.cancelled) {
          cancelled = true;
        } else if (payload.stopped) {
          stopReason = payload.stopped;
        } else if (payload.document) {
          // First frame of every stream: the document the SERVER resolved
          // for this run (the pipe follows the editor's active buffer).
          // `document` is the active FILE (drives the label);
          // `conversationKey` is the conversation the turn is recorded
          // under — the GROUP key inside a multi-file document, so the
          // chat follows the group, not the file.
          const doc = String(payload.document);
          const convKey = payload.conversationKey ? String(payload.conversationKey) : doc;
          state.chatDocKey = convKey;
          if (doc !== state.docFileKey) {
            state.docFileKey = doc;
            // '(unsaved)' stays the internal key; only the display label is translated.
            const unsaved = doc === '(unsaved)';
            const unsavedLabel = t('documents.unsavedDocument', '(unsaved document)');
            docEl.textContent = unsaved ? unsavedLabel : doc;
            docEl.title = unsaved ? '' : doc;
            const name = unsaved ? unsavedLabel : doc.split(/[\\/]/).pop();
            addSystemMessage(t('documents.activeChanged', 'Active document is now {name} — this message works on that file', { name }));
          }
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      // The user pressed Stop: the fetch was aborted client-side. Fall
      // through to the final render so the turn gets its "Stopped before
      // applying" feedback instead of a silent empty bubble.
      cancelLiveRender();
      cancelled = true;
    } else {
      cancelLiveRender();
      if (started) {
        // Show everything streamed so far: the throttled render may be
        // up to LIVE_RENDER_MS behind.
        div._rawText = full;
        textDiv.innerHTML = renderAssistantText(full, applied);
      }
      maybeSetBusyFromError(e);
      hideTyping();
      state.generationStart = 0;
      setBusy(false);
      throw e;
    }
  }

  hideTyping();
  state.generationStart = 0;
  cancelLiveRender();
  if (toolLine) {
    if (usedTools.length > 0) setToolLine(t('stream.usedTools', 'Used {tools}', { tools: usedTools.join(', ') }));
    else toolLine.remove();
  }
  div._rawText = full; // final raw text for the copy/quote actions
  div._applied = applied;
  textDiv.innerHTML = renderAssistantText(full, applied) || (started ? '' : renderAssistantText(t('stream.noResponse', '(no response)')));
  // The final bubble of a multi-action run is usually the agent's summary
  // continuation (its [ACTION: none] step — the {action: none} frame sets
  // applied = 'none', which is truthy): the run-level note below
  // ("Finished after N edit(s)") is the accurate outcome, and a per-bubble
  // "document unchanged" here would contradict the edits applied in the
  // earlier bubbles.
  const summaryContinuation =
    streamSteps.length > 0 && (applied === null || applied === 'none')
    && !cancelled && !error && !tagNote;
  if (!summaryContinuation) {
    renderFeedback(div, { applied, target, target2, address, module, cancelled, error, tagNote, appliedNote, targetFile });
  }
  if (stopReason) {
    const appliedCount = streamSteps.filter((s) => s.applied && s.applied !== 'none').length + (applied && applied !== 'none' ? 1 : 0);
    const note = document.createElement('div');
    note.className = 'feedback none';
    const labels = {
      done: null,
      none: appliedCount > 0
        ? t('run.finishedAfterEdits', 'Finished after {count, plural, one {# edit} other {# edits}}', { count: appliedCount })
        : null,
      cancelled: t('run.stoppedByUser', 'Stopped by user after {count, plural, one {# edit} other {# edits}}', { count: appliedCount }),
      error: t('run.stoppedEditFailed', 'Stopped because an edit failed ({count, plural, one {# earlier edit} other {# earlier edits}} applied)', { count: appliedCount }),
      limit: t('run.stoppedSafetyLimit', 'Stopped after the safety limit of {count, plural, one {# edit} other {# edits}} — send "continue" for more', { count: appliedCount }),
    };
    // 'none'/'done' carry no run note for a plain chat reply — the
    // per-bubble "document unchanged" label already says it.
    const text =
      stopReason === 'none' || stopReason === 'done'
        ? labels.none
        : labels[stopReason] ?? t('run.stoppedUnknown', 'Stopped ({reason})', { reason: stopReason });
    if (text) {
      note.textContent = text;
      if (stopReason === 'limit') {
        // One-click "continue" after the edits-per-message safety limit,
        // instead of typing the word into the composer.
        const btn = document.createElement('button');
        btn.className = 'continue-btn';
        btn.textContent = t('run.continueButton', 'Continue');
        btn.title = t('run.continueHint', 'Send "continue" so the agent applies more edits');
        btn.addEventListener('click', () => {
          void sendText('continue');
        });
        note.appendChild(btn);
      }
      div.appendChild(note);
    }
  }
  scrollToBottomIfNear();
  setBusy(false);
  return { full, applied, cancelled, error };
}

/**
 * Send a message: the save-consent gate, the user bubble, the stream,
 * and the post-send refreshes.
 */
export async function send() {
  if (state.busy || !state.sessionId || state.bridgeBusy || state.consentResolver) return;
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  await sendText(message);
}

/** Send a fixed message (used by the composer's send() and the Continue button). */
export async function sendText(message) {
  if (state.busy || !state.sessionId || state.bridgeBusy || state.consentResolver) return;
  if (!message.trim()) return;
  // The editor's active document may have changed since the last refresh
  // (e.g. the user navigated to an included chapter via the editor's
  // outline): re-read it NOW so the chat, document label and consent state
  // follow the file this message will actually run on. The start-working
  // modal is skipped here — the server-side consent gate re-asks via the
  // 409 path in the catch below if this document needs consent.
  if (state.editorContextRefreshTimer) {
    clearTimeout(state.editorContextRefreshTimer);
    state.editorContextRefreshTimer = null;
  }
  await refreshDocuments({ intro: false });
  // The start-working modal (edit notice + conversation picker) runs at
  // connect / document-select time, not here. Non-VCS documents still hit
  // the server-side consent gate (409) on the first save — handled in the
  // catch below.
  // Snapshot the pending attachments for this turn BEFORE the stream
  // consumes them — the user bubble shows what was attached.
  const attachmentNames = state.pendingAttachments.map((a) => a.name);
  addMessage('user', message, { attachments: attachmentNames });
  try {
    await streamMessage(message);
    // Attachments were consumed by this message.
    state.pendingAttachments.length = 0;
    renderChips();
  } catch (e) {
    if (e.name === 'AbortError') {
      /* user stop — no extra message */
    } else if (HAS_SAVE_CONSENT && e.code === 'save-consent-required') {
      // Server-side gate (the client's VCS state was stale): ask now and
      // retry the same message once after acceptance.
      const docPath = e.documentPath ?? state.activeDocPath;
      if (docPath && (await requestSaveConsent(docPath))) {
        try {
          await streamMessage(message);
          state.pendingAttachments.length = 0;
          renderChips();
        } catch (e2) {
          if (e2.name !== 'AbortError') addSystemMessage(t('feedback.error', 'error: {message}', { message: e2.message }), true);
        }
      } else {
        addSystemMessage(t('send.notSentSaveDeclined', 'Not sent: saving was not accepted.'), true);
      }
    } else {
      addSystemMessage(t('feedback.error', 'error: {message}', { message: e.message }), true);
    }
  } finally {
    // The three refreshes are independent — run them in parallel instead
    // of serially after every message. chat:false keeps the just-finished
    // run's bubbles (incl. a mid-run "active document changed" error) from
    // being wiped by a re-render to whatever document is active NOW; the
    // label/dropdown still update, and the chat syncs on the next
    // interaction/focus.
    await Promise.allSettled([
      refreshStatus(),
      refreshDocuments({ intro: false, chat: false }),
      refreshSelection(),
    ]);
  }
}

/** Create the session and render its initial state. */
export async function connect() {
  // One (re)connect at a time: the boot connect and a reconnect fired by the
  // file dropdown (see app.js) must not race two /api/session POSTs.
  if (state.connecting) return;
  state.connecting = true;
  try {
    await doConnect();
  } finally {
    state.connecting = false;
    // Re-derive the composer state now that the flag cleared: doConnect's
    // own refresh ran while connecting was still true, which left New
    // session / Sessions… disabled after every connect until an unrelated
    // event (message send, bridge-busy change) refreshed them.
    updateComposerState();
  }
}

async function doConnect() {
  await refreshStatus();
  saveSettings();
  const { command, args } = parseAgentCommand(cmdEl.value);
  const cmd = command || 'vibe-acp';
  const info = await api('/api/session', {
    method: 'POST',
    body: JSON.stringify({ agent: { command: cmd, args } }),
  });
  state.sessionId = info.sessionId;
  updateAgentModel(info.agentModel);
  state.chatDocKey = info.conversationKey ?? info.documentPath ?? '(unsaved)';
  state.docFileKey = info.documentPath ?? '(unsaved)';
  state.activeGroup = info.group ?? null;
  setDocInfo(info.documentPath, info.versionControlled, info.conversationKey);
  // PDF mode has no unsaved-document concept — the label says how to open one.
  const emptyDocLabel = CONFIG.pdfMode
    ? t('documents.noPdfOpen', '(no PDF open — attach one with +)')
    : t('documents.unsavedDocument', '(unsaved document)');
  docEl.textContent = info.documentPath ?? emptyDocLabel;
  docEl.title = info.documentPath ?? '';
  updateDocSelector(info.documentPath, info.documents ?? []);
  const turns = info.conversation ?? [];
  const cursorTerm = CONFIG.cursorTermId
    ? t(CONFIG.cursorTermId, CONFIG.cursorTerm)
    : (CONFIG.cursorTerm ?? 'style');
  renderConversation(turns);
  if (turns.length === 0) {
    // Fresh conversation: show the quiet empty state, not a chat message.
    showEmpty();
  } else {
    addMessage(
      'assistant',
      info.outline
        ? t('connect.connectedWithOutline', 'Connected. Cursor {cursorTerm}: {layout}. The agent decides itself whether to reply or write into the document.', { cursorTerm, layout: info.layout })
        : CONFIG.pdfMode
          ? t('connect.connectedPdfMode', 'Connected. Attach a PDF with + (or pick a previous one in the dropdown above), then ask — or press Review… for the structured report.')
          : t('connect.connectedUnsavedDoc', 'Connected to {app} (document unsaved — outline unavailable).', { app: APP }),
    );
    hideEmpty();
  }
  updateComposerState();
  openEventChannel();
  // The start-working modal (edit notice + VCS status + previous-conversation
  // picker) appears here — once the connection and document are selected,
  // once per document per panel session. The choice is applied in place
  // (no reconnect), so composer text and pending attachments survive.
  const intro = await maybeShowDocIntro();
  if (intro?.accepted) await applyDocIntroChoice(intro.choice);
}

/**
 * Apply the conversation choice made in the start-working modal
 * ('__new__' or an archived file name; '__current__' is a no-op). NO
 * reconnect: at connect time the agent process is still fresh, and a
 * document switch mid-session re-keys the conversation anyway — so pending
 * attachments and the composer text survive untouched. The server archives
 * the active conversation (nothing is deleted) and re-seeds the replay
 * handoff for a switched-in history.
 */
export async function applyDocIntroChoice(choice) {
  if (!choice || choice === '__current__' || !state.sessionId) return;
  try {
    if (choice === '__new__') {
      await api(`/api/session/${state.sessionId}/conversation/reset`, { method: 'POST' });
      chat.innerHTML = '';
      showEmpty();
    } else {
      const r = await api(`/api/session/${state.sessionId}/conversation/switch`, {
        method: 'POST',
        body: JSON.stringify({ file: choice }),
      });
      renderConversation(r.conversation ?? []);
      if ((r.conversation ?? []).length === 0) showEmpty();
      else hideEmpty();
    }
  } catch (e) {
    addSystemMessage(t('feedback.error', 'error: {message}', { message: e.message }), true);
  }
}

/**
 * Start a NEW session without restarting the app: archive the active
 * conversation on the current session (nothing is deleted — it stays
 * listed among the document's previous conversations), then reconnect so
 * a fresh agent process starts and the chat begins empty. The new session
 * finds no active history file for the document, so nothing old is
 * replayed into the agent. Composer text survives; pending attachments
 * do not (they lived on the old session) — reconnect() clears them.
 */
export async function newSession() {
  if (state.busy || state.connecting) return;
  if (!state.sessionId) {
    await connect();
    return;
  }
  if (newSessionBtn) newSessionBtn.disabled = true;
  try {
    try {
      await api(`/api/session/${state.sessionId}/conversation/reset`, { method: 'POST' });
    } catch {
      /* history not configured or the session already gone — reconnect anyway */
    }
    await reconnect();
  } finally {
    // Re-derive the disabled state from the (possibly failed) connect.
    updateComposerState();
  }
}

/**
 * Open the start-working modal on demand from the composer "Sessions…"
 * button — the same previous-conversation picker shown at connect, so a
 * wrong choice can be fixed mid-session. Unlike the connect-time path
 * (applyDocIntroChoice, which applies the choice in place because the agent
 * process is still fresh), applying a choice here RE-CONNECTS: a mid-session
 * switch must start a fresh agent process, otherwise the switched-in history
 * would be replayed on top of the old conversation still in the agent's
 * context (the server re-seeds the replay handoff on switch; only a fresh
 * session replays it into a clean agent).
 */
export async function openSessionPicker() {
  if (state.busy || state.connecting || state.consentResolver || !state.sessionId) return;
  const conversations = await fetchConversations();
  if (conversations.length === 0) {
    addSystemMessage(t('composer.noPreviousSessions', 'No previous conversations are saved for this document yet.'));
    return;
  }
  const result = await reopenDocIntro(conversations);
  if (!result?.accepted) return;
  const choice = result.choice;
  if (!choice || choice === '__current__') return;
  if (choice === '__new__') {
    // Same flow as the New session button: archive the current conversation
    // and reconnect so a fresh agent process starts.
    await newSession();
    return;
  }
  try {
    await api(`/api/session/${state.sessionId}/conversation/switch`, {
      method: 'POST',
      body: JSON.stringify({ file: choice }),
    });
  } catch (e) {
    addSystemMessage(t('feedback.error', 'error: {message}', { message: e.message }), true);
    return;
  }
  await reconnect();
}

/** Tear down the current session (agent process included) and start a new one. */
export async function reconnect() {
  if (state.busy || state.connecting) return;
  state.connecting = true;
  reconnectBtn.disabled = true;
  resetContextUsage();
  try {
    if (state.sessionId) {
      try {
        await api(`/api/session/${state.sessionId}`, { method: 'DELETE' });
      } catch {
        /* session already gone */
      }
      closeEventChannel();
      state.sessionId = null;
    }
    chat.innerHTML = '';
    state.pendingAttachments.length = 0;
    renderChips();
    showEmpty();
    await doConnect();
    // A document picked from the dropdown while this reconnect was tearing
    // the old session down was parked by the change handler — apply it now
    // that the fresh session has re-read the editor's document list.
    if (state.pendingDocSwitch) {
      const path = state.pendingDocSwitch;
      state.pendingDocSwitch = null;
      await switchDocument(path);
    }
  } catch (e) {
    maybeSetBusyFromError(e);
    if (!state.bridgeBusy) {
      setStatusText(t('status.connectFailed', 'failed to connect: {error}', { error: e.message }));
      statusEl.className = 'status bad';
    }
    const details = document.querySelector('.agent-settings');
    if (details && typeof details.open === 'boolean') details.open = true;
  } finally {
    state.connecting = false;
    reconnectBtn.disabled = false;
    // Same post-connect refresh as connect(): doConnect's refresh ran while
    // the connecting flag was still set.
    updateComposerState();
  }
}