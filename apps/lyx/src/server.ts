/**
 * Express API + session orchestration for the LyX ACP companion app.
 *
 * One session = one running LyX instance + one ACP agent. The LyXServer
 * pipe follows LyX's ACTIVE view, so documents are tracked dynamically:
 * every request re-reads `server-get-filename`, conversations are keyed
 * per document path, and the client can list/switch documents. All
 * document reads go through the pipe + the saved `.lyx` file; all writes
 * go through the pipe (`paste` via the `application/x-lyx` clipboard).
 *
 * The session lifecycle, shared routes, and the
 * multi-action message loop live in core `createCompanionServer`; this
 * file is the app's `CompanionBackend` — the pipe + clipboard + verified
 * paste choreographies, the save-consent gate, and the LyX-only
 * markup-retry step.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LyxServerClient, LyxPipeError, createWriteOnlyFallbacks } from './lyxserver/client.js';
import type { RawClipboard } from './clipboard/lyx-clipboard.js';
import { LyxClipboard } from './clipboard/lyx-clipboard.js';
import {
  buildDocumentContext,
  renderOutline,
  assemblePasteDocument,
  extractBodyLayouts,
  splitTopLevelParagraphs,
  stripTrackedDeletions,
  isEmptyParagraphBlock,
  topLevelBlockRanges,
  findMarkupProblems,
  extractFormulaContents,
  type DocumentContext,
} from './lyx/context.js';
import { NEWFILE_PLACEHOLDER_RE, discoverLyxEnvironment } from './lyxserver/pipe-config.js';
import { TIMINGS } from './timings.js';
import { parseAction, describeAction, type ActionOutcome } from './lyx/actions.js';
import {
  buildAutoPrompt,
  buildContinuationPrompt,
  buildMarkupRetryPrompt,
  extractAttachmentText,
  formatHistoryReplay,
  LYX_REPLAY_OPTIONS,
} from './lyx/prompts.js';
import { verifyParagraphSelection, normalizeForCompare, isLikelyMatch } from './lyx/verification.js';
import { findClassLayouts } from './lyx/layouts.js';
import { createGroupResolver, normalizeLyxPath, type DocumentGroup, type GroupMember, type GroupResolver } from './lyx/groups.js';
import {
  UNSAVED_KEY,
  contextOmittedNote,
  createAppLogger,
  createCompanionServer,
  createLogError,
  createWrap,
  isVersionControlled,
  listKnownDocuments as coreListKnownDocuments,
  loadHistory,
  pollUntil,
  sleep,
  type AppliedResult,
  type CompanionBackend,
  type CompanionSession,
  type ReadStepResult,
} from '@acp-assist/core';
import { panelPublicDir, type PanelConfig } from '@acp-assist/panel';
import type {
  AgentRunner,
  AgentSettings,
  Attachment,
  Turn,
  TurnMeta,
} from '@acp-assist/core';

export type {
  AgentSettings,
  Turn,
  TurnMeta,
  AgentRunner,
  Attachment,
} from '@acp-assist/core';

// Re-exported for the app's tests and dev tools; the implementations live
// in their focused modules under src/lyx/.
export {
  parseAction,
  describeAction,
  type ActionOutcome,
  buildAutoPrompt,
  buildContinuationPrompt,
  formatHistoryReplay,
  extractAttachmentText,
  normalizeForCompare,
  isLikelyMatch,
  verifyParagraphSelection,
  type ParagraphSelectionInput,
  type ParagraphVerification,
  findClassLayouts,
} from './lyx/index.js';


/**
 * Documents with a body larger than this attach only their outline to
 * prompts; the agent then reads/searches the saved file with its own
 * tools (lazy fetch, like a coding agent in a repository).
 */
const OUTLINE_ONLY_BODY_LIMIT = 16_000;

/** Parsed document snapshot (see LyxState.docSnapshot). */
export interface DocumentSnapshot {
  path: string;
  mtimeMs: number;
  raw: string;
  ctx: DocumentContext;
}


/**
 * The app backend's per-session state (opaque to the core server): the
 * pipe client (with write-only fallbacks), the clipboard adapter, the
 * active document path, the parsed document snapshot cache, and the
 * save-consent set.
 */
export interface LyxState {
  lyx: LyxServerClient;
  clipboard: LyxClipboard;
  /** Active document path, refreshed from LyX on every request. */
  documentPath: string | null;
  /**
   * Conversation key of the active document: the multi-file group's
   * topmost master path when the active file belongs to a master/child
   * group (master + chapters share ONE chat log), else the document path
   * (UNSAVED_KEY when unsaved). Set by refreshActiveDocument; read by the
   * backend's conversationKey (the core store's keyOf).
   */
  conversationKey: string;
  /**
   * The multi-file group of the active document (master + include
   * closure), or null when the file stands alone. Set by
   * refreshActiveDocument; drives the shared conversation key, the
   * group context section, and cross-file edit-target validation.
   */
  group: DocumentGroup | null;
  /**
   * Parsed document snapshot, cached per (path, mtimeMs). One request
   * parses the document ONCE: every save() bumps the file's mtime, so the
   * snapshot invalidates itself whenever the document actually changed
   * (see readDocumentSnapshot). Previously each step parsed the file
   * 3-4 times (context build, paragraph walk, verification, header).
   */
  docSnapshot?: DocumentSnapshot | null;
  /**
   * App-level undo stack for FILE-FIRST edits: the raw file content before
   * each successful splice. LyX's own undo stack may not survive
   * `buffer-reload`, so "Undo edit" restores these snapshots (write back +
   * clear + reload) instead of relying on the `undo` LFUN. Capped at 50.
   */
  fileUndoStack?: { path: string; raw: string }[];
  /** Cursor [pit, pos] captured at applyAction/undo start, restored after reloads. */
  preActionCursor?: [number, number] | null;
  /**
   * Set when the file-first fallback wrote the file but LyX's reload was
   * blocked (the "changed on disk" banner up). While the file on disk still
   * has this mtime, saveDocument must NOT buffer-write — LyX's buffer is
   * stale and saving would clobber the fallback edit (live-found
   * 2026-12-09: reverted edits shifted [pN] ids → "invalid target paragraph"
   * mid-run).
   */
  pendingExternalWrite?: { path: string; mtimeMs: number } | null;
  /**
   * Result of the last direct `paragraph-goto` jump probe for a document:
   * pit ids need not line up with the file outline when insets own
   * paragraphs (live-verified), so in such documents the jump lands wrong
   * and every action pays a wasted jump + clipboard verify before falling
   * back to the walk. Once a jump verifiably fails for a document path,
   * later actions on the SAME path (this session) skip the jump and go
   * straight to the walk. Keyed by document path — not by snapshot — so
   * the post-edit saves do not re-arm the probe.
   */
  jumpProbe?: { docPath: string; works: boolean } | null;
  /**
   * Document paths whose save conditions the user accepted this session
   * (save-consent gate; only asked for documents outside version control).
   */
  saveConsent: Set<string>;
  /**
   * Conversation key a save (`buffer-write`) was just issued for. When
   * LyX's reported filename changes across that save (Save As on an
   * unsaved buffer), the conversation migrates from this key to the new
   * path — see refreshActiveDocument / migrateIfSaveAs.
   */
  saveAsCandidate: string | null;
  /**
   * Restores the user's pre-run clipboard text at the end of a
   * message run; a no-op until readStep(1) saves the text (the choreography
   * clobbers the clipboard on every edit).
   */
  restoreClipboard: () => Promise<void>;
  /**
   * Conversation key of the document the current message run started on
   * (set by readStep(1)). The pipe dispatches to LyX's CURRENT buffer — the
   * focused window's document — so when the user focuses another LyX window
   * mid-run the active document silently changes and cursor/copy/paste would
   * hit the WRONG document. Runs are pinned to this key: readStep and
   * applyAction re-resolve the filename and refuse when it moved (see
   * ensureRunDocument).
   */
  runDocKey: string | null;
  /**
   * The document the current message run STARTED on (set by readStep(1),
   * alongside runDocKey). Cross-file runs move runDocKey to other group
   * members via [ACTION: edit-file]; when the run ends, afterRun switches
   * the editor back to this origin document.
   */
  runOriginKey: string | null;
  /**
   * File stamp (path + mtime) of the run document at the moment readStep
   * built the agent's context. applyAction refuses to edit when the file
   * changed on disk in between (mid-run staleness guard, live 2026-12-26:
   * the user edited/saved in LyX while the agent worked from an older
   * outline — verification still passed because it checks the CURRENT
   * file, not the agent's intent).
   */
  contextFileStamp?: { path: string; mtimeMs: number } | null;
  /**
   * One-shot note for the agent, appended to the next context block and
   * cleared: set when the app had to switch the editor back to the run's
   * document mid-run (another file of a multi-file document was opened in
   * LyX — by the agent or the user). Tells the agent to read other files
   * with its file tools instead of opening them in the editor.
   */
  agentNote?: string | null;
}

/**
 * How fresh a file's mtime must be to count as "just saved" when detecting
 * a save-as (the panel may poll minutes after the user completed the
 * dialog, so this is generous; it only ever applies to placeholder source
 * keys, so switching to an old document never migrates).
 */
const SAVE_AS_MTIME_WINDOW_MS = 10 * 60_000;

/** One step's data: the context block + selection read for that step. */
interface LyxStepData {
  contextText: string;
  selection: {
    hasSelection: boolean;
    lyxBody: string | null;
    text: string | null;
    layout: string | null;
  };
}

export interface ServerOptions {
  /**
   * The SHARED panel package's public dir (defaults to panelPublicDir()).
   * One panel for both apps, config-injected.
   */
  publicDir?: string;
  /**
   * Per-app asset overrides served BEFORE the shared panel dir (e.g. the
   * app's own logo.svg).
   */
  assetsDir?: string;
  /** Panel config injected into the served index.html. */
  panelConfig: PanelConfig;
  clipboard: RawClipboard;
  /** Directory for persisted chat history (per document). Optional. */
  historyDir?: string;
  /** Directory where uploaded attachments are stored. Optional. */
  attachmentsDir?: string;
  /** Directory for the persistent error log (errors.log). Optional. */
  logDir?: string;
  /**
   * Directory for UI settings persisted across runs (agent-settings.json).
   * Optional; when absent the settings routes return defaults.
   */
  settingsDir?: string;
  /**
   * API bearer token. Generated at boot when absent; exposed as
   * `app.locals.apiToken` for the record writers / dev tools.
   */
  apiToken?: string;
  /**
   * Idle-session GC: sessions with no activity for this long
   * are torn down (agent process + pipe client included) — an F5 or
   * crash-reload of the panel otherwise orphans them forever. Default
   * 30 minutes; the sweep interval is idleMs/10.
   */
  sessionIdleMs?: number;
}


export function createServer(options: ServerOptions & {
  /** Test hook: inject a fake agent process instead of spawning one. */
  agentFactory?: (settings: AgentSettings) => AgentRunner;
  /** Test hook: inject a fake LyXServerClient instead of the real pipe. */
  lyxFactory?: () => LyxServerClient;
}) {
  // Multi-file group detection, shared by the backend and the save-consent
  // route (consent is per GROUP: approving the master covers its chapters).
  const groups = createGroupResolver();
  return createCompanionServer({
    panelConfig: options.panelConfig,
    publicDir: options.publicDir ?? panelPublicDir(),
    assetsDir: options.assetsDir,
    historyDir: options.historyDir,
    attachmentsDir: options.attachmentsDir,
    logDir: options.logDir,
    settingsDir: options.settingsDir,
    apiToken: options.apiToken,
    sessionIdleMs: options.sessionIdleMs,
    extractText: extractAttachmentText,
    backend: createLyxBackend(options, groups),
    agentFactory: options.agentFactory,
    extraRoutes: (app, ctx) => {
      // --- save consent ------------------------------------------------------
      /**
       * Record that the user accepted the conditions for saving a document
       * that lives outside version control. Consent is per CONVERSATION
       * key: for a multi-file document the group key (the master's path),
       * so approving the master covers every included chapter — matching
       * the shared conversation. The disk save itself is only performed by
       * the message flow, so consent is purely a session-state flag.
       */
      app.post(
        '/api/session/:id/save-consent',
        ctx.wrap(async (req, res) => {
          const session = ctx.getSession(req.params['id']);
          const rawPath = (req.body?.path as string | undefined)?.trim();
          if (!rawPath) {
            res.status(400).json({ error: 'path is required' });
            return;
          }
          // Panel input: canonicalize so the consent key matches the
          // conversation key form (Windows CI, live 2026-12-26).
          const docPath = normalizeLyxPath(rawPath);
          const group = await groups.resolve(docPath).catch(() => null);
          const key = group ? group.key : docPath;
          session.state.saveConsent.add(key);
          res.json({ ok: true, path: docPath, key });
        }),
      );
    },
  });
}

/**
 * The LyX backend: pipe + clipboard + verified paste choreographies
 * behind the core contract. The helper functions below are the
 * pre-B2-lift server's helpers, operating on the core session whose
 * `state` carries this app's per-session data.
 */
function createLyxBackend(
  options: ServerOptions & {
    agentFactory?: (settings: AgentSettings) => AgentRunner;
    lyxFactory?: () => LyxServerClient;
  },
  groups: GroupResolver,
): CompanionBackend<LyxState, ActionOutcome> {
  // Edit-choreography failures are SSE frames + history meta, which never
  // reach errors.log — log them here so a dev (`npm start`) run leaves a
  // trace in <userData>/logs/errors.log.
  const logError = createLogError(options.logDir);
  const appLog = createAppLogger(options.logDir);

  // --- helpers -----------------------------------------------------------



  /** Re-read the active document path from LyX and track it. */
  /**
   * Pin a message run to the document it started on. The pipe dispatches
   * to LyX's CURRENT buffer — the focused window's document — so if the
   * user focuses another LyX window mid-run, getFilename() silently changes
   * and cursor/copy/paste would hit the WRONG document (live-observed
   * 2026-11-08: panel flipped to the other open document during thinking,
   * then "Could not copy the selected paragraph for verification"). When the
   * key moved, switch the editor BACK to the run's document (file-open)
   * and continue there — the run's edits belong to the run's document —
   * and refuse only when the switch-back fails. The one legitimate change
   * is a save-as of the unsaved buffer the run started on (placeholder
   * source key only — see migrateIfSaveAs), which we follow.
   */
  /**
   * Switch LyX's active buffer to `path` (file-open activates an
   * already-open buffer) and re-resolve the session's document state.
   * Returns true when the active document is `path` afterwards.
   */
  /** Canonical key of a raw getFilename reply (UNSAVED_KEY when empty). */
  function activeReplyKey(raw: string): string {
    return raw.trim() ? normalizeLyxPath(raw) : UNSAVED_KEY;
  }

  async function switchEditorTo(session: CompanionSession<LyxState>, path: string): Promise<boolean> {
    // Callers pass canonical paths (documentPath/runDocKey/group members);
    // normalize defensively so a native-form input still matches LyX's reply.
    const target = path === UNSAVED_KEY ? path : normalizeLyxPath(path);
    try {
      await session.state.lyx.request('file-open', target);
      const back = await pollUntil(async () => activeReplyKey(await session.state.lyx.getFilename().catch(() => '')) === target, {
        timeoutMs: TIMINGS.documentSwitchPollMs,
        intervalMs: 50,
      });
      if (back) {
        // Re-resolve so documentPath (context + fallback file write) targets
        // the run's document again; this also logs the switch-back.
        await refreshActiveDocument(session);
        return true;
      }
    } catch {
      /* fall through */
    }
    return false;
  }

  /** One-shot note telling the agent why the editor was switched back. */
  function noteEditorSwitchBack(session: CompanionSession<LyxState>, fromKey: string, runKey: string): void {
    session.state.agentNote =
      `Note: during this request the editor's active document moved to "${fromKey}" ` +
      `(another file of this multi-file document was opened in LyX — possibly by you). ` +
      `The app switched the editor back to the run's document "${runKey}". ` +
      `To read other files, use your file tools (fs/read_text_file or shell); to EDIT another ` +
      `member file, use [ACTION: edit-file @ name] — do NOT open files in the LyX editor ` +
      `yourself: [pN] addresses only the current working file, and edits dispatched while ` +
      `another buffer is active would target the wrong file.`;
  }

  async function ensureRunDocument(session: CompanionSession<LyxState>, key: string): Promise<void> {
    const runKey = session.state.runDocKey;
    if (runKey === null || key === runKey) return;
    if (runKey === UNSAVED_KEY) {
      session.state.runDocKey = key;
      return;
    }
    if (key !== UNSAVED_KEY) {
      // The run's edits must land on the run's document, so switch the
      // editor BACK to it (file-open activates an already-open buffer)
      // before refusing — live-found 2026-12-18: the agent opening another
      // chapter of a master/child document to read references moved the
      // active buffer mid-run and aborted otherwise-healthy runs.
      appLog.event(
        'lyx',
        `mid-run active document ${runKey} -> ${key}: switching the editor back to the run document`,
      );
      if (await switchEditorTo(session, runKey)) {
        noteEditorSwitchBack(session, key, runKey);
        return;
      }
    }
    throw new Error(
      `LyX's active document changed mid-run (this run started on "${runKey}", ` +
        `LyX now reports "${key}" and could not be switched back). Nothing was pasted — the session has ` +
        `switched to "${key}"; re-send your message to work on it.`,
    );
  }

  /**
   * Mid-choreography guard (live-found 2026-12-19): the active buffer can
   * move DURING a gotoParagraph walk or paste — the agent opened another
   * chapter in LyX while thinking and the flip lands after applyAction's
   * entry check — so the copy-verify then reads the wrong buffer and
   * targeting fails. Re-resolve the filename; when it moved away from the
   * run's document, switch back and return true so the caller can retry
   * the choreography once.
   */
  async function recoverRunDocument(session: CompanionSession<LyxState>): Promise<boolean> {
    const runKey = session.state.runDocKey;
    if (runKey === null || runKey === UNSAVED_KEY) return false;
    const raw = await session.state.lyx.getFilename().catch(() => '');
    const key = activeReplyKey(raw);
    if (key === runKey) return false;
    appLog.event(
      'lyx',
      `active document moved mid-choreography ${runKey} -> ${key}: switching back to retry`,
    );
    if (await switchEditorTo(session, runKey)) {
      noteEditorSwitchBack(session, key, runKey);
      return true;
    }
    return false;
  }

  async function refreshActiveDocument(session: CompanionSession<LyxState>): Promise<string | null> {
    const prevKey = session.state.documentPath ?? UNSAVED_KEY;
    const prevConvKey = session.state.conversationKey ?? prevKey;
    const raw = await session.state.lyx.getFilename();
    // LyX's empty reply (and the write-only fallback's unresolvable title)
    // mean an unsaved buffer — normalize to null so the conversation key
    // is the UNSAVED_KEY pseudo-key, never the empty string. Non-empty
    // replies are canonicalized (forward slashes) so every downstream
    // comparison and key is form-insensitive (Windows CI, live 2026-12-26).
    const path = raw.trim() ? normalizeLyxPath(raw) : null;
    const newKey = path ?? UNSAVED_KEY;
    session.state.documentPath = path;
    // Multi-file group: a master and its included children share ONE
    // conversation, keyed under the topmost master's path (lyx/groups.ts).
    // Resolution follows the actual include links, never directory
    // membership; failures degrade to "no group" (per-file keying).
    let group: DocumentGroup | null = null;
    if (path) {
      group = await groups.resolve(path).catch(() => null);
      if (group && group.candidates.length > 1) {
        appLog.event(
          'lyx',
          `multi-file group of ${path}: several masters include it ` +
            `(${group.candidates.join(', ')}); using ${group.key}`,
        );
      }
    }
    const convKey = group ? group.key : newKey;
    session.state.group = group;
    session.state.conversationKey = convKey;
    if (newKey !== prevKey) {
      // The pipe follows LyX's ACTIVE buffer — a change here is either the
      // user switching tabs/windows in LyX or a multi-instance setup where
      // the pipe-owning window shows a different document. Log it: a
      // mid-run change aborts the run (runDocKey pin), and without this
      // line the abort looks like the session "jumped" documents by itself.
      appLog.event('lyx', `active document: ${prevKey} -> ${newKey}`);
      await migrateIfSaveAs(session, prevConvKey, convKey);
    }
    if (path) {
      session.knownDocuments.add(path);
      // Group members join the selector too: switching to any chapter is
      // one file-open away, and they share this conversation.
      if (group) for (const m of group.members) session.knownDocuments.add(m.path);
    }
    await session.ensureConversation(convKey);
    return path;
  }

  /**
   * A save-as renames LyX's active document: an unsaved placeholder key
   * (the `(unsaved)` pseudo-key, or LyX's `newfileN.lyx` untitled-buffer
   * name) becomes the real saved path. Move the conversation to the new
   * key so the chat follows the file. Only placeholder source keys
   * qualify (a plain tab switch never migrates), the rename must come
   * from a save of that buffer (we issued buffer-write for it, or the new
   * path was created on disk moments ago), and the target's own history
   * is never clobbered.
   */
  async function migrateIfSaveAs(
    session: CompanionSession<LyxState>,
    fromKey: string,
    toKey: string,
  ): Promise<void> {
    if (fromKey === toKey) return;
    if (fromKey !== UNSAVED_KEY && !NEWFILE_PLACEHOLDER_RE.test(path.basename(fromKey))) return;
    const saveIssued = session.state.saveAsCandidate === fromKey;
    const justSaved = await fileModifiedRecently(toKey);
    if (!saveIssued && !justSaved) return;
    const fromTurns =
      session.conversations.get(fromKey) ??
      (options.historyDir ? await loadHistory(options.historyDir, fromKey) : []);
    if (fromTurns.length === 0) return;
    const toTurns =
      session.conversations.get(toKey) ??
      (options.historyDir ? await loadHistory(options.historyDir, toKey) : []);
    if (toTurns.length > 0) return;
    await session.migrateConversation(fromKey, toKey);
    session.state.saveAsCandidate = null;
  }

  /** True when `file` exists and was written very recently (a just-completed save). */
  async function fileModifiedRecently(file: string): Promise<boolean> {
    if (file === UNSAVED_KEY) return false;
    try {
      const st = await fs.stat(file);
      return Date.now() - st.mtimeMs < SAVE_AS_MTIME_WINDOW_MS;
    } catch {
      return false;
    }
  }

  function currentConversationKey(session: CompanionSession<LyxState>): string {
    // The group key when the active file belongs to a multi-file document
    // (set by refreshActiveDocument), else the document path.
    return session.state.conversationKey ?? session.state.documentPath ?? UNSAVED_KEY;
  }

  /** Panel-facing summary of the active document's multi-file group. */
  function groupInfo(session: CompanionSession<LyxState>) {
    const g = session.state.group;
    return g
      ? {
          key: g.key,
          master: g.master,
          members: g.members.map((m: GroupMember) => ({
            path: m.path,
            name: m.name,
            isMaster: m.isMaster,
          })),
        }
      : null;
  }

  /**
   * Get (creating if needed) the conversation for a key and remember how many
   * of its turns came from persisted history on disk. The in-memory list is
   * what the agent is told about (see buildHistoryPrefix): the agent keeps
   * its own context within a session, so replaying history it already saw
   * would only eat context — but after an app restart (or a reconnect) the
   * agent is a fresh process with NO memory, and it must be briefed on the
   * turns it missed. Awaits the persisted history load so callers
   * (sessionInfo) never observe a half-loaded turn list — the
   * fire-and-forget version raced and returned empty history.
   */












  /**
   * Save the buffer AND invalidate the document snapshot: the file is
   * about to change on disk, and filesystem timestamps can be too coarse
   * (same-tick writes) to detect rapid successive saves via mtime alone.
   */
  async function saveDocument(session: CompanionSession<LyxState>): Promise<void> {
    // buffer-write on an unsaved buffer opens Save As; if the user
    // completes it while the save runs, LyX's filename changes and the
    // conversation must follow the rename (see migrateIfSaveAs).
    session.state.saveAsCandidate = session.state.documentPath ?? UNSAVED_KEY;
    session.state.docSnapshot = null;
    // Never save a stale buffer over our own fallback write (see
    // pendingExternalWrite): the disk version is the newer one.
    const pending = session.state.pendingExternalWrite;
    if (pending && session.state.documentPath === pending.path) {
      const m = await fs.stat(pending.path).then((st) => st.mtimeMs).catch(() => 0);
      if (m === pending.mtimeMs) {
        await refreshActiveDocument(session).catch(() => {});
        return;
      }
      session.state.pendingExternalWrite = null;
    }
    await session.state.lyx.save();
    try {
      // Pick up a save-as that completed during the save. In write-only
      // mode this is a cheap title read; in pipe mode the open Save As
      // modal blocks the pipe, so this throws and later requests re-detect.
      await refreshActiveDocument(session);
    } catch {
      /* pipe busy (modal still open) — later requests retry the detection */
    }
  }

  /**
   * Read + parse the active document ONCE per (path, mtime): the snapshot
   * is cached on the session and re-read only when the file changed on
   * disk. Every app-driven save invalidates it explicitly (see
   * saveDocument); mtime covers external changes. stat() is cheap; the
   * full read + parse is what we avoid repeating 3-4 times per step.
   */
  async function readDocumentSnapshot(session: CompanionSession<LyxState>, path?: string): Promise<DocumentSnapshot> {
    const filePath = path ?? session.state.documentPath;
    if (!filePath) throw new Error('Document is not saved on disk.');
    // One open handle for both the stat and the read: stat()ing first and
    // reading after is a TOCTOU race (the file can change or vanish between
    // the two — js/file-system-race); fstat on the open handle describes
    // exactly the bytes read.
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(filePath, 'r');
    } catch {
      throw new Error(`Cannot read ${filePath}`);
    }
    try {
      const mtimeMs = (await handle.stat()).mtimeMs;
      const cached = session.state.docSnapshot;
      if (cached && cached.path === filePath && cached.mtimeMs === mtimeMs) {
        return cached;
      }
      const raw = await handle.readFile('utf8');
      const snapshot: DocumentSnapshot = {
        path: filePath,
        mtimeMs,
        raw,
        ctx: buildDocumentContext(raw),
      };
      session.state.docSnapshot = snapshot;
      return snapshot;
    } finally {
      await handle.close();
    }
  }

  async function readDocumentContext(session: CompanionSession<LyxState>, path?: string) {
    return (await readDocumentSnapshot(session, path)).ctx;
  }

  async function currentHeader(session: CompanionSession<LyxState>, path?: string): Promise<string | null> {
    try {
      // Reuses the session's document snapshot (see readDocumentSnapshot).
      const ctx = await readDocumentContext(session, path);
      return ctx.header || null;
    } catch {
      return null;
    }
  }

  async function buildContextBlock(session: CompanionSession<LyxState>): Promise<string> {
    try {
      const [ctx, layout] = await Promise.all([
        readDocumentContext(session),
        session.state.lyx.getLayout(),
      ]);
      const head =
        `Document context\n` +
        `================\n` +
        `File: ${session.state.documentPath}\n` +
        `Text class: ${ctx.textclass ?? 'unknown'}\n` +
        `LyX format: ${ctx.formatVersion ?? 'unknown'}\n` +
        `Cursor paragraph layout: ${layout || 'unknown'}\n\n` +
        `Document outline ([pN] ids with L<line> file anchors address paragraphs):\n${renderOutline(ctx.outline)}\n\n`;
      let contextText = head;
      if (session.state.agentNote) {
        // One-shot note (editor was switched back to the run's document
        // mid-run): ride along with the next context block, then clear.
        contextText += '\n' + session.state.agentNote + '\n';
        session.state.agentNote = null;
      }
      const classLayouts = ctx.textclass ? await findClassLayouts(ctx.textclass) : null;
      if (classLayouts) {
        contextText +=
          `Layouts defined by the document class "${ctx.textclass}" ` +
          `(use these names, or ones already in the outline, for new content):\n` +
          classLayouts.join(', ') + '\n\n';
      }
      if (ctx.body.length <= OUTLINE_ONLY_BODY_LIMIT) {
        // Small document: attach the full body for maximum fidelity.
        contextText += `Full body (.lyx markup):\n${ctx.body}\n`;
      } else {
        // Large document: outline only. The agent reads/searches the saved
        // file itself with its own tools (like a coding agent in a repo).
        contextText +=
          `The document is LARGE (${ctx.body.length} chars), so only the outline above is\n` +
          `attached. To see the exact text of any paragraph, read or search the saved\n` +
          `file "${session.state.documentPath}" with your file tools — it is the exact live\n` +
          `document, and it was saved moments ago. The [pN] ids correspond to the TOP-LEVEL\n` +
          `\\begin_layout blocks of the body in document order — layouts nested inside insets\n` +
          `do NOT count. Do not count \\begin_layout occurrences yourself: use the L<line>\n` +
          `anchor of each outline entry to map a file line to its [pN].\n`;
      }
      contextText += await buildGroupContextSection(session);
      return contextText;
    } catch (e) {
      return (
        `Document context\n================\nFile: ${session.state.documentPath ?? UNSAVED_KEY}\n` +
        `No .lyx file context available (document unsaved?): ${(e as Error).message}\n`
      );
    }
  }

  /** Layouts treated as headings in the group context section. */
  const HEADING_LAYOUT_RE =
    /^(part|chapter|section|subsection|subsubsection|paragraph|subparagraph|title|author|date|abstract)$/i;
  const GROUP_MEMBER_LIMIT = 12;
  const GROUP_HEADINGS_PER_MEMBER = 10;
  /** Member outline cache (path -> mtime-keyed summary), bounded. */
  const memberOutlineCache = new Map<
    string,
    { mtimeMs: number; count: number; headings: string[] }
  >();

  /**
   * The multi-file group section of the context block: member files with
   * their paragraph counts and heading anchors, so the agent can pick a
   * target file for [ACTION: edit-file @ name]. Full member outlines are
   * deliberately NOT attached (a thesis-sized group is ~60KB of outline);
   * the agent receives the target's fresh full outline after the switch.
   */
  async function buildGroupContextSection(session: CompanionSession<LyxState>): Promise<string> {
    const g = session.state.group;
    if (!g || g.members.length <= 1) return '';
    const active = session.state.documentPath;
    const lines = [
      'Multi-file document',
      '===================',
      `This file belongs to a multi-file document grouped under the master "${path.basename(g.master)}".`,
      'Member files (they share one conversation in the chat panel):',
    ];
    for (const m of g.members.slice(0, GROUP_MEMBER_LIMIT)) {
      if (m.path === active) {
        lines.push(
          `- ${m.name}${m.isMaster ? ' (master)' : ''} — ACTIVE file (its full outline is above)`,
        );
        continue;
      }
      let detail = '';
      try {
        const mtimeMs = (await fs.stat(m.path)).mtimeMs;
        let entry = memberOutlineCache.get(m.path);
        if (!entry || entry.mtimeMs !== mtimeMs) {
          const raw = await fs.readFile(m.path, 'utf8');
          const ctx = buildDocumentContext(raw);
          entry = {
            mtimeMs,
            count: ctx.outline.length,
            headings: ctx.outline
              .filter((e) => HEADING_LAYOUT_RE.test(e.layout))
              .map((e) => `[${e.id}] ${e.layout}${e.preview ? ` "${e.preview.slice(0, 60)}"` : ''}`),
          };
          if (memberOutlineCache.size > 50) memberOutlineCache.clear();
          memberOutlineCache.set(m.path, entry);
        }
        detail = ` — ${entry.count} paragraphs`;
        const shown = entry.headings.slice(0, GROUP_HEADINGS_PER_MEMBER);
        if (shown.length > 0) {
          detail += `; headings: ${shown.join(' | ')}`;
          if (entry.headings.length > shown.length) {
            detail += ` | … (${entry.headings.length - shown.length} more)`;
          }
        }
      } catch {
        detail = ' — could not be read';
      }
      lines.push(`- ${m.name}${m.isMaster ? ' (master)' : ''}${detail}`);
    }
    if (g.members.length > GROUP_MEMBER_LIMIT) {
      lines.push(`- … (${g.members.length - GROUP_MEMBER_LIMIT} more members)`);
    }
    lines.push(
      'To edit another member file, end your reply with [ACTION: edit-file @ name]',
      '(no fenced block; name exactly as listed above): the app opens that file',
      'in LyX and your next reply receives its fresh full outline. [pN] ids',
      'always address the CURRENT working file. The editor returns to this',
      'file when the request finishes.',
    );
    return '\n' + lines.join('\n') + '\n\n';
  }

  async function readSelectionFor(session: CompanionSession<LyxState>) {
    const stats = await session.state.lyx.getSelectionStats();
    let hasSelection = stats[0] > 0;
    let lyxBody: string | null = null;
    let text: string | null = null;
    let layout: string | null = null;
    if (hasSelection) {
      const copied = await session.state.lyx.copySelection();
      if (copied) {
        // Wait until the x-lyx payload lands on the clipboard (the copy
        // LFUN is dispatched asynchronously in LyX's event loop).
        const doc = await pollUntil(() => session.state.clipboard.readLyxDocument(), {
          timeoutMs: TIMINGS.clipboardPayloadPollMs,
          intervalMs: TIMINGS.pollIntervalMs,
        });
        if (doc) {
          lyxBody = extractBodyLayouts(doc) ?? doc;
          text = await session.state.clipboard.readText();
        }
      } else {
        // Stats claimed a selection but LyX refused to copy (stale/weird
        // state); report no selection instead of trusting a stale clipboard.
        hasSelection = false;
      }
      layout = await session.state.lyx.tryRequest('server-get-layout');
    }
    return { hasSelection, stats, lyxBody, text, layout };
  }

  /**
   * Position the cursor for a paragraph-addressed action, with target
   * verification (copy + normalized comparison against the outline
   * preview — a mis-targeted paste never happens; on mismatch we return
   * an error and nothing is pasted):
   * - mode 'rewrite': the whole paragraph [pN] stays SELECTED, so the
   *   subsequent paste replaces it.
   * - mode 'insert-after': the selection is collapsed to the paragraph's
   *   end and a fresh empty paragraph is created BELOW [pN], so the paste
   *   lands in it with its own layout (never merges into [pN]).
   *
   * Movement: ONE direct `paragraph-goto` jump first ([pN] -> pit N-1),
   * because LyX snaps its view to the cursor on EVERY dispatched LFUN
   * (live-verified) — the old buffer-begin + N-1 x paragraph-down walk
   * scrolled through every paragraph on the way. The verification copy
   * guards the jump (pit ids need not line up with the file outline when
   * insets own paragraphs); on any mismatch we fall back to the serial
   * walk, which is authoritative.
   */
  async function gotoParagraphOnce(
    session: CompanionSession<LyxState>,
    target: number | null,
    mode: 'rewrite' | 'insert-after',
    opts: { skipCopyVerify?: boolean } = {},
  ): Promise<{ target: number | null; error: string | null; payload: string | null }> {
    if (!target || target < 1) {
      return {
        target,
        error: `Agent chose an addressed action without a valid paragraph number.`,
        payload: null,
      };
    }
    const fail = async (error: string): Promise<{ target: number | null; error: string; payload: null }> => {
      // Our paragraph-select may have selected the wrong paragraph; a
      // selection persists in LyX and would pollute later commands.
      await session.state.lyx.clearSelection();
      return { target, error, payload: null };
    };
    let ctx;
    let raw: string;
    try {
      // One parse per step: the snapshot cache means the context build and
      // the header read of the same step reuse this parse.
      const snap = await readDocumentSnapshot(session);
      raw = snap.raw;
      ctx = snap.ctx;
    } catch (e) {
      return fail(`Cannot address paragraphs: ${(e as Error).message}`);
    }
    const entry = ctx.outline[target - 1];
    if (!entry) {
      return fail(`Paragraph [p${target}] does not exist (document has ${ctx.outline.length}).`);
    }
    // Select the target paragraph and verify the landing spot against the
    // SAVED file: copy the selection and compare its raw .lyx markup with
    // the file's paragraph (see verifyParagraphSelection — a mis-targeted
    // paste never happens).
    // One retry when the clipboard read comes back EMPTY (no x-lyx
    // payload, no text): that signature means the clipboard was contended
    // or clobbered between LyX's `copy` and our read (live-found
    // 2026-11-22: "landed on \"\"" on a correctly targeted paragraph;
    // errors.log also shows "PowerShell clipboard host is busy"), NOT a
    // wrong landing — a real mis-landing always copies *some* text. A busy
    // clipboard host surfaces as a THROWN read; treat that as empty too.
    const selectAndVerify = async (): Promise<{
      ok: boolean;
      payload: string | null;
      reason: 'select' | 'copy' | 'mismatch' | null;
      actual: string;
    }> => {
      for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
        // Clear the clipboard BEFORE the copy: the first poll read must not
        // accept a stale non-empty payload left by an earlier copy (live-found
        // 2026-12 Linux: the verifier compared against old copied text — even
        // the file header — because LyX's copy had not displaced the previous
        // owner yet when the first read ran). After a clear, a stale read is
        // null and the poll waits for the fresh payload.
        await session.state.clipboard.clear().catch(() => {});
        const selected = await session.state.lyx.paragraphSelect();
        if (!selected) return { ok: false, payload: null, reason: 'select', actual: '' };
        // Write-only (deaf pipe): skip the clipboard copy-verify — it is slow
        // and contended there — paste actions are verified post-paste from
        // the saved file instead (see verifyPasteLanded).
        if (opts.skipCopyVerify) return { ok: true, payload: null, reason: null, actual: '' };
        const copied = await session.state.lyx.copySelection();
        if (!copied) return { ok: false, payload: null, reason: 'copy', actual: '' };
        const timeoutMs =
          attemptNo === 1 ? TIMINGS.clipboardPayloadPollMs : TIMINGS.clipboardPayloadPollMs * 6;
        const payload = await pollUntil(
          () => session.state.clipboard.readLyxDocument().catch(() => null),
          { timeoutMs, intervalMs: TIMINGS.pollIntervalMs },
        );
        const clipboardText =
          payload === null ? await session.state.clipboard.readText().catch(() => '') : null;
        const verify = verifyParagraphSelection({
          payload,
          clipboardText,
          diskRaw: raw,
          index: target - 1,
          expectedPreview: entry.preview,
        });
        // Stale-read signature: the clipboard delivered a WHOLE-DOCUMENT
        // payload (many top-level blocks, header preview) instead of the
        // single selected paragraph — a leftover paste payload that LyX's
        // `copy` did not displace on the clipboard transport in use
        // (live-found 2026-12 Linux: the verifier then reported the file
        // header as the "landed on" text). Treat like an empty read: clear
        // and retry once with a longer poll window before declaring a
        // mismatch.
        const payloadBlocks = payload
          ? splitTopLevelParagraphs(extractBodyLayouts(stripTrackedDeletions(payload)) ?? '').length
          : 0;
        // Stale/corrupt signature: a verified PARAGRAPH selection must yield
        // exactly ONE top-level body block. Anything else — a whole-document
        // payload (many blocks), or a truncated/empty read (zero blocks, e.g.
        // the preview degrading to the "#LyX … \lyxformat" header lines,
        // live-found 2026-12 Linux) — is a stale clipboard read, not a landing.
        const staleWholeDoc = payload !== null && payloadBlocks !== 1;
        if (verify.ok || attemptNo === 2 || (verify.actual !== '' && !staleWholeDoc)) {
          return {
            ok: verify.ok,
            payload,
            reason: verify.ok ? null : 'mismatch',
            // A stale whole-document read is clipboard contention, not a
            // landing — report it as an empty read so the error says so.
            actual: verify.ok || !staleWholeDoc ? verify.actual : '',
          };
        }
        // Empty or stale read: clear the (possibly stale) selection and retry
        // once with a longer poll window before declaring a mismatch.
        await session.state.lyx.clearSelection();
      }
      return { ok: false, payload: null, reason: 'mismatch', actual: '' };
    };

    // Direct jump first when it is known to work for this document content
    // (jumpProbe); fall back to the walk when the jump is rejected or fails
    // verification. pit ids need not line up with the file outline when
    // insets own paragraphs, so a failed jump is remembered per snapshot and
    // not retried for the rest of that document version.
    const docKey = session.state.documentPath ?? UNSAVED_KEY;
    const probe = session.state.jumpProbe?.docPath === docKey ? session.state.jumpProbe : null;
    const viaJump = (probe ? probe.works : true) && (await session.state.lyx.paragraphGoto(target - 1, 0));
    let attempt = viaJump
      ? await selectAndVerify()
      : { ok: false, payload: null, reason: 'select' as const, actual: '' };
    if (attempt.ok) {
      session.state.jumpProbe = { docPath: docKey, works: true };
    } else {
      // Only a REAL mis-landing (non-empty actual) proves the jump wrong; an
      // empty read is clipboard contention and must not poison the probe.
      if (viaJump && attempt.reason === 'mismatch' && attempt.actual !== '') {
        session.state.jumpProbe = { docPath: docKey, works: false };
      }
      // If the jump landed on an identifiable paragraph, walk only the DELTA
      // from that row (paragraph-up when it overshot) instead of re-walking
      // the whole document from the top.
      if (!attempt.ok && viaJump && attempt.reason === 'mismatch' && attempt.actual !== '') {
        const actualNorm = normalizeForCompare(attempt.actual);
        const landedIdx = actualNorm
          ? ctx.outline.findIndex((e) => isLikelyMatch(normalizeForCompare(e.preview), actualNorm))
          : -1;
        if (landedIdx >= 0 && landedIdx + 1 !== target) {
          const delta = target - (landedIdx + 1);
          const func = delta > 0 ? ('paragraph-down' as const) : ('paragraph-up' as const);
          if (await session.state.lyx.walkBulk(func, Math.abs(delta))) {
            attempt = await selectAndVerify();
          }
        }
      }
      if (!attempt.ok) {
      // A wrong jump may have left a selection behind — selections persist
      // in LyX and would pollute the walk's paragraph-select.
      await session.state.lyx.clearSelection();
      const moved = await session.state.lyx.beginOfDocument();
      if (!moved) return fail('buffer-begin failed.');
      // Fast path: the whole walk in ONE pipe write (paragraphDownBulk).
      // The landing spot is verified below; on mismatch the serial walk
      // re-runs from the top as the authoritative fallback.
      const bulkOk = await session.state.lyx.paragraphDownBulk(target - 1);
      attempt = bulkOk
        ? await selectAndVerify()
        : { ok: false, payload: null, reason: 'select' as const, actual: '' };
      if (!attempt.ok) {
        await session.state.lyx.clearSelection();
        const reanchored = await session.state.lyx.beginOfDocument();
        if (!reanchored) return fail('buffer-begin failed.');
        let ok = true;
        for (let i = 1; i < target && ok; i++) ok = await session.state.lyx.paragraphDown();
        if (!ok) {
          return fail(`Could not reach paragraph [p${target}] (paragraph-down failed).`);
        }
        attempt = await selectAndVerify();
      }
      } // from-the-top walk fallback
    } // jump failed → walk branch
    // Beamer/inset-heavy documents can have a SYSTEMATIC outline-vs-walk
    // offset (live-found 2026-12, Diapositivas Candidatura.lyx: targeting
    // p153 landed on p147 — off by 6). When the landing spot is identifiable,
    // walk the delta and re-verify instead of failing outright.
    if (!attempt.ok && attempt.reason === 'mismatch' && attempt.actual !== '') {
      const actualNorm = normalizeForCompare(attempt.actual);
      const landedIdx = actualNorm
        ? ctx.outline.findIndex((e) => isLikelyMatch(normalizeForCompare(e.preview), actualNorm))
        : -1;
      if (landedIdx >= 0 && landedIdx + 1 !== target) {
        const delta = target - (landedIdx + 1);
        const func = delta > 0 ? ('paragraph-down' as const) : ('paragraph-up' as const);
        if (await session.state.lyx.walkBulk(func, Math.abs(delta))) {
          attempt = await selectAndVerify();
        }
      }
    }
    if (!attempt.ok) {
      logError(
        `[lyx] gotoParagraph p${target} mode=${mode} via=${viaJump ? 'jump-then-walk' : 'walk'} ` +
          `lyxMode=${session.state.lyx.mode} failed at ${attempt.reason}`,
        new Error(
          attempt.reason === 'mismatch'
            ? attempt.actual === ''
              ? 'clipboard read came back empty on both attempts (contention)'
              : `landed on "${attempt.actual.slice(0, 120)}"`
            : (attempt.reason ?? 'unknown'),
        ),
      );
      if (attempt.reason === 'select') return fail('paragraph-select failed.');
      if (attempt.reason === 'copy') {
        return fail('Could not copy the selected paragraph for verification.');
      }
      if (attempt.actual === '') {
        // The empty-read signature after the retry: the clipboard never
        // delivered the copied selection (contention/clobber), so the
        // landing spot could not be verified at all — say so, instead of
        // implying the cursor landed on an empty paragraph.
        return fail(
          `Paragraph targeting could not be verified for [p${target}] (expected to start with ` +
            `"${normalizeForCompare(entry.preview).slice(0, 60)}\u2026"): the clipboard read after ` +
            `copy came back empty on both attempts — the clipboard was busy or taken by another ` +
            `process between LyX's copy and the read. Nothing was pasted.`,
        );
      }
      return fail(
        `Paragraph targeting failed: [p${target}] should start with ` +
          `"${normalizeForCompare(entry.preview).slice(0, 60)}\u2026" but the cursor landed on ` +
          `"${attempt.actual.slice(0, 60)}\u2026". Nothing was pasted.`,
      );
    }
    const payload = attempt.payload;
    if (mode === 'insert-after') {
      // Collapse the selection to the end of [pN] and break a fresh empty
      // paragraph below it; the paste then merges into that empty
      // paragraph and keeps its own layout.
      const collapsed = await session.state.lyx.collapseSelectionForward();
      if (!collapsed) {
        return fail(`Could not move the cursor to the end of [p${target}].`);
      }
      const broke = await session.state.lyx.breakParagraph();
      if (!broke) {
        return fail(`Could not create a new paragraph below [p${target}].`);
      }
    }
    return { target, error: null, payload };
  }

  /**
   * Targeting with mid-choreography flip recovery (live-found 2026-12-19:
   * the agent opened capitulo02 in LyX while thinking; the buffer flip
   * landed DURING the p70 walk — after applyAction's entry check — so the
   * copy-verify read the wrong buffer and every delete-at failed). When the
   * first attempt fails AND the active document moved, switch back to the
   * run's document and retry the targeting once.
   */
  async function gotoParagraph(
    session: CompanionSession<LyxState>,
    target: number | null,
    mode: 'rewrite' | 'insert-after',
    opts: { skipCopyVerify?: boolean } = {},
  ): Promise<{ target: number | null; error: string | null; payload: string | null }> {
    const first = await gotoParagraphOnce(session, target, mode, opts);
    if (!first.error) return first;
    if (await recoverRunDocument(session)) {
      appLog.event('lyx', `gotoParagraph p${target} mode=${mode}: retried after switching back to the run document`);
      return await gotoParagraphOnce(session, target, mode, opts);
    }
    return first;
  }

  /**
   * Post-paste verification for write-only (deaf-pipe) mode, where the
   * pre-paste clipboard verify is skipped. Verifies in the BUFFER via the
   * clipboard (not the file: a blind buffer-write may lag or be lost on the
   * deaf pipe — live-found 2026-11-08, "content there but file unsaved").
   * Paste leaves the cursor in the last pasted paragraph, so: select it,
   * copy, and compare its text with the paste payload's blocks (plain-text
   * comparison — change tracking wraps pasted content in \change_inserted,
   * which would defeat markup-exact comparison). Returns null when
   * verified, an error message when not (the caller then sends `undo`).
   */
  /**
   * Post-paste verification for PIPE mode: save the buffer and re-parse the
   * file; the pasted top-level blocks must appear as a contiguous run.
   * Live-found 2026-12 (KDE Wayland): LyX accepts `paste` but a wl-copy
   * selection offering only application/x-lyx is not delivered, so the paste
   * lands EMPTY and leaves a shell paragraph — this check catches that.
   * Returns null when verified, an error message when not.
   */
  async function verifyPasteLandedInFile(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
    header: string,
  ): Promise<string | null> {
    let pasteCtx: DocumentContext;
    try {
      pasteCtx = buildDocumentContext(assemblePasteDocument(header, outcome.body ?? ''));
    } catch {
      return 'Paste verification failed: could not parse the paste payload.';
    }
    const want = pasteCtx.outline
      .map((o) => normalizeForCompare(o.preview ?? ""))
      .filter((t) => t.length > 0);
    if (want.length === 0) return 'Paste verification failed: empty payload.';
    await saveDocument(session);
    const snap = await readDocumentSnapshot(session);
    const disk = snap.ctx.outline.map((o) => normalizeForCompare(o.preview ?? ""));
    for (let i = 0; i + want.length <= disk.length; i++) {
      if (want.every((w, j) => isLikelyMatch(w, disk[i + j] ?? ""))) return null;
    }
    logError(
      `[lyx] paste verify (file) action=${outcome.action}: pasted blocks not found`,
      new Error(`want=${want.map((w) => w.slice(0, 60)).join(' | ')}`),
    );
    return 'Paste verification failed: the pasted content is not in the document.';
  }


  /**
   * Reload the buffer from disk WITHOUT yanking the view to the top:
   * buffer-reload drops the cursor at the document start, and every LFUN
   * snaps LyX's view to the cursor (AGENTS.md "LyX view disturbance"), so
   * capture the cursor pit/pos first and restore it after the reload.
   */
  async function reloadPreservingCursor(session: CompanionSession<LyxState>): Promise<boolean> {
    // Prefer the cursor captured when the action STARTED (before any goto
    // moved it), so the view returns to where the user was, not to the edit.
    const cursor = session.state.preActionCursor ?? (await session.state.lyx.getCursorPit());
    session.state.preActionCursor = null;
    await session.state.lyx.clearExternalModification();
    // A modal/infobar blocks the LFUN queue (AGENTS.md "Modal dialogs"):
    // if the reload was not executed, do NOT dispatch more LFUNs into the
    // blocked queue (live-found 2026-12-08: LyX crashed with the "changed on
    // disk" banner up) — report false and let the caller verify from disk.
    const reloaded = await session.state.lyx.reloadFromDisk();
    if (!reloaded) return false;
    session.state.pendingExternalWrite = null;
    if (cursor) {
      try {
        await session.state.lyx.paragraphGoto(cursor[0], cursor[1]);
      } catch {
        /* cursor restore is best-effort */
      }
    }
    return true;
  }

  /**
   * Clipboard-free fallback for PIPE mode (live-found 2026-12-07, KDE
   * Wayland without xclip: the wl-copy x-lyx selection is never delivered,
   * so every paste lands empty and there is no alternate transport to retry
   * with). Applies the edit by rewriting the document FILE directly — the
   * buffer is clean at this point because verifyPasteLandedInFile just saved
   * it — then tells LyX to clear the external-modification flag and reload.
   * The effect is verified from the re-read file, never from the reload
   * reply. Only paragraph-targeted actions are supported (the selection-
   * based rewrite/insert have no stable [pN] to splice at). Returns null on
   * success, an error message otherwise.
   */
  /**
   * Note attached to an applied SSE frame when the direct file-write
   * fallback was used and LyX's reload is still pending (the "changed on
   * disk" banner is up). The file on disk is correct and verified; the
   * buffer is stale. Direct file edits bypass LyX's change tracking —
   * review them with git diff instead.
   */
  const FILE_WRITE_RELOAD_PENDING_NOTE =
    'The edit is saved in the file and verified there, but the clipboard paste did not land, ' +
    'so LyX shows the "changed on disk" banner: reload the document in LyX (Document ▸ Reload) ' +
    'to see it. Direct file edits are not marked in LyX change tracking — use git diff to review them.';

  /** The document the current run is pinned to (fallback write target). */
  function runDocPath(session: CompanionSession<LyxState>): string | undefined {
    const runKey = session.state.runDocKey;
    return runKey && runKey !== UNSAVED_KEY ? runKey : undefined;
  }

  async function applyViaFileWrite(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
    header: string,
  ): Promise<{ error: string | null; reloadBlocked: boolean }> {
    try {
      return await applyViaFileWriteInner(session, outcome, header);
    } catch (e) {
      return {
        error: `direct-write fallback error: ${e instanceof Error ? e.message : String(e)}`,
        reloadBlocked: false,
      };
    }
  }

  async function applyViaFileWriteInner(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
    header: string,
  ): Promise<{ error: string | null; reloadBlocked: boolean }> {
    const fail = (error: string) => ({ error, reloadBlocked: false });
    // Pin the write to the RUN's document, not session.state.documentPath:
    // panel /documents polls re-resolve documentPath and can flip it to
    // another file mid-run (live-found 2026-12-19), and the fallback must
    // never splice the wrong file.
    const runKey = session.state.runDocKey;
    const filePath = runKey && runKey !== UNSAVED_KEY ? runKey : session.state.documentPath;
    if (!filePath) return fail('no saved document to rewrite');
    if (!outcome.body) return fail('no body to apply');
    const target = outcome.target ?? 0;
    let mode: 'replace' | 'after' | 'before' | 'empty-body';
    switch (outcome.action) {
      case 'rewrite-at':
        mode = 'replace';
        break;
      case 'insert-after':
        mode = 'after';
        break;
      case 'insert-before':
        mode = 'before';
        break;
      case 'insert-top':
        mode = 'before';
        break;
      case 'insert':
        // Plain insert has no [pN] anchor; it is only meaningful on an
        // EMPTY document (paste at the cursor in the single empty shell),
        // handled by the empty-body branch below.
        mode = 'empty-body';
        break;
      default:
        return fail(`the direct-write fallback does not support [ACTION: ${outcome.action}]`);
    }
    const snap = await readDocumentSnapshot(session, filePath);
    const outline = snap.ctx.outline;
    const idx = outcome.action === 'insert-top' ? 0 : target - 1;
    // Line surgery on the raw file. Scan the outermost \begin_layout …
    // \end_layout ranges directly (tracking nested layouts via \begin_deeper
    // and insets via \begin_inset depth) — splitTopLevelParagraphs splits at
    // nested \end_layout lines in beamer files, and the outline's `line` is
    // 0-based (parser), so neither is safe to splice by. Truly empty shells
    // are skipped so the ranges line up with the outline's [pN] ids.
    const lines = snap.raw.split('\n');
    const ranges = topLevelBlockRanges(lines);
    const bodyLines = outcome.body.replace(/\r?\n+$/, '').split('\n');
    if (ranges.length === 0) {
      // Empty document (live-found: a fresh file's body holds only a truly
      // empty shell, which both the outline and the splice scan skip, so
      // there is no [pN] anchor — "target [p0] is out of range (document
      // has 0 paragraphs)"). insert-top / plain insert splice right after
      // the body opening; a paragraph-targeted action still has no anchor.
      if (outcome.action !== 'insert-top' && outcome.action !== 'insert') {
        return fail(`target [p${target}] is out of range (document has ${outline.length} paragraphs)`);
      }
      const beginBody = lines.findIndex((l) => /^\\begin_body\b/.test(l));
      let endBody = -1;
      for (let i = lines.length - 1; i > beginBody; i--) {
        if (/^\\end_body\b/.test(lines[i] ?? '')) {
          endBody = i;
          break;
        }
      }
      if (beginBody < 0 || endBody <= beginBody) {
        return fail('could not locate the document body to splice into (\\begin_body/\\end_body missing)');
      }
      lines.splice(beginBody + 1, 0, '', ...bodyLines, '');
    } else {
      if (mode === 'empty-body') {
        return fail(`the direct-write fallback does not support [ACTION: ${outcome.action}] on a non-empty document`);
      }
      if (idx < 0 || idx >= outline.length) {
        return fail(`target [p${target}] is out of range (document has ${outline.length} paragraphs)`);
      }
      if (idx >= ranges.length) {
        return fail(`target [p${target}] is out of range (found ${ranges.length} spliceable paragraphs)`);
      }
      const range = ranges[idx]!;
      if (mode === 'replace') lines.splice(range.start, range.end - range.start + 1, ...bodyLines);
      else if (mode === 'after') lines.splice(range.end + 1, 0, ...bodyLines);
      else lines.splice(range.start, 0, ...bodyLines);
    }
    // From here on the file is modified: if anything fails, restore the
    // original content so the clipboard fallback path (and LyX's buffer)
    // still see a consistent document.
    const originalRaw = snap.raw;
    let reloadedOk = true;
    try {
      await fs.writeFile(filePath, lines.join('\n'), 'utf8');
      session.state.docSnapshot = null;
      // Give LyX's file watcher a beat to notice the change on a CLEAN
      // buffer (silent auto-reload, no modal) before we dispatch clear+reload.
      await sleep(400);
      // Never dispatch clear+reload into a DIFFERENT buffer: re-resolve the
      // active document and switch back to the file we just wrote when it
      // moved mid-write (live-found 2026-12-19).
      const activeNow = activeReplyKey(await session.state.lyx.getFilename().catch(() => ''));
      if (activeNow !== filePath) {
        appLog.event('lyx', `fallback wrote ${filePath} while active is ${activeNow}: switching back before reload`);
        await switchEditorTo(session, filePath);
      }
      const activeAfter = activeReplyKey(await session.state.lyx.getFilename().catch(() => ''));
      reloadedOk = activeAfter === filePath ? await reloadPreservingCursor(session) : false;
      // Verify from the file on disk (the reload reply is not trustworthy).
      const check = await readDocumentSnapshot(session, filePath);
    const wantCtx = buildDocumentContext(assemblePasteDocument(header, outcome.body));
    const want = wantCtx.outline.map((o) => normalizeForCompare(o.preview ?? '')).filter((t) => t.length > 0);
    const disk = check.ctx.outline.map((o) => normalizeForCompare(o.preview ?? ''));
      for (let i = 0; i + want.length <= disk.length; i++) {
        if (want.every((w, j) => isLikelyMatch(w, disk[i + j] ?? ''))) {
          // Verified: remember the pre-edit content for app-level undo.
          const stack = (session.state.fileUndoStack ??= []);
          stack.push({ path: filePath, raw: originalRaw });
          if (stack.length > 50) stack.splice(0, stack.length - 50);
          // If the reload was blocked (banner), the buffer is stale: mark
          // the disk write so the next saveDocument does not clobber it.
          if (!reloadedOk) {
            const m = await fs.stat(filePath).then((st) => st.mtimeMs).catch(() => 0);
            session.state.pendingExternalWrite = { path: filePath, mtimeMs: m };
          }
          return { error: null, reloadBlocked: !reloadedOk };
        }
      }
      logError(
        `[lyx] direct-write fallback action=${outcome.action}: edited blocks not found after file rewrite`,
        new Error(`want=${want.map((w) => w.slice(0, 60)).join(' | ')}`),
      );
      throw new Error('the direct file rewrite did not produce the expected paragraphs');
    } catch (e) {
      // Restore the pre-splice file so buffer and disk stay consistent.
      try {
        await fs.writeFile(filePath, originalRaw, 'utf8');
        session.state.docSnapshot = null;
      } catch {
        /* best effort */
      }
      throw e;
    }
  }

  /**
   * File-splice fallback for delete-at when cursor targeting could not be
   * verified because the copy-verify reads came back EMPTY (clipboard
   * contention — the Wayland signature). The [pN] address maps
   * deterministically to the saved file's top-level block (the same mapping
   * rewrite-at's file fallback uses), so the splice removes the addressed
   * paragraph from the FILE — no cursor involved. Verified from the re-read
   * file (the outline shrinks by exactly one and the removed block's preview
   * is gone from that position); the pre-edit raw file is pushed to the undo
   * stack; on any failure the original content is restored. A genuine
   * mis-landing (non-empty wrong read) still hard-fails — this fallback is
   * gated to the empty-read signature only.
   */
  async function applyViaFileWriteDelete(
    session: CompanionSession<LyxState>,
    target: number | null,
  ): Promise<{ error: string | null; reloadBlocked: boolean }> {
    const fail = (error: string) => ({ error, reloadBlocked: false });
    const filePath = runDocPath(session) ?? session.state.documentPath;
    if (!filePath) return fail('no saved document to rewrite');
    if (!target || target < 1) {
      return fail('Agent chose [ACTION: delete-at] without a valid paragraph number.');
    }
    const snap = await readDocumentSnapshot(session, filePath);
    const outline = snap.ctx.outline;
    if (target > outline.length) {
      return fail(`target [p${target}] is out of range (document has ${outline.length} paragraphs)`);
    }
    const lines = snap.raw.split('\n');
    const ranges = topLevelBlockRanges(lines);
    const idx = target - 1;
    if (idx >= ranges.length) {
      return fail(`target [p${target}] is out of range (found ${ranges.length} spliceable paragraphs)`);
    }
    const range = ranges[idx]!;
    const removedPreview = normalizeForCompare(outline[idx]?.preview ?? '');
    const originalRaw = snap.raw;
    const before = outline.length;
    const next = [...lines];
    next.splice(range.start, range.end - range.start + 1);
    try {
      await fs.writeFile(filePath, next.join('\n'), 'utf8');
      session.state.docSnapshot = null;
      // Same settle + active-buffer guard as the rewrite fallback.
      await sleep(400);
      const activeNow = activeReplyKey(await session.state.lyx.getFilename().catch(() => ''));
      if (activeNow !== filePath) {
        appLog.event(
          'lyx',
          `delete fallback wrote ${filePath} while active is ${activeNow}: switching back before reload`,
        );
        await switchEditorTo(session, filePath);
      }
      const activeAfter = activeReplyKey(await session.state.lyx.getFilename().catch(() => ''));
      const reloadedOk = activeAfter === filePath ? await reloadPreservingCursor(session) : false;
      // Verify from the re-read file, never from the reload reply.
      const check = await readDocumentSnapshot(session, filePath);
      const after = check.ctx.outline;
      const gone =
        after.length === before - 1 &&
        (removedPreview === '' ||
          normalizeForCompare(after[idx]?.preview ?? '') !== removedPreview);
      if (!gone) {
        throw new Error('the deleted paragraph is still present after the file rewrite');
      }
      const stack = (session.state.fileUndoStack ??= []);
      stack.push({ path: filePath, raw: originalRaw });
      if (stack.length > 50) stack.splice(0, stack.length - 50);
      if (!reloadedOk) {
        const m = await fs.stat(filePath).then((st) => st.mtimeMs).catch(() => 0);
        session.state.pendingExternalWrite = { path: filePath, mtimeMs: m };
      }
      return { error: null, reloadBlocked: !reloadedOk };
    } catch (e) {
      // Restore the pre-splice file so buffer and disk stay consistent.
      try {
        await fs.writeFile(filePath, originalRaw, 'utf8');
        session.state.docSnapshot = null;
      } catch {
        /* best effort */
      }
      return fail(e instanceof Error ? e.message : String(e));
    }
  }

  async function verifyPasteInBuffer(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
    header: string,
  ): Promise<string | null> {
    let pasteCtx: DocumentContext;
    try {
      pasteCtx = buildDocumentContext(assemblePasteDocument(header, outcome.body ?? ''));
    } catch {
      return 'Paste verification failed: could not parse the paste payload.';
    }
    const wantBlocks = pasteCtx.outline
      .map((o) => normalizeForCompare(o.preview ?? ""))
      .filter((t) => t.length > 0);
    if (wantBlocks.length === 0) return 'Paste verification failed: empty payload.';
    // Re-position to the paragraph the paste SHOULD have landed in. After a
    // blind paste the cursor position is not trustworthy (the paste command
    // may have been processed out of order or lost), so selecting the
    // cursor's paragraph can read back the wrong one and fail a good paste.
    // Index map (0-based): rewrite-at pN -> pN-1; insert-after pN -> the new
    // paragraph below pN = pN; insert-before pN -> pN-1; insert-top -> 0;
    // plain insert -> unknown, use the cursor as-is.
    let landIndex: number | null = null;
    if (outcome.action === 'rewrite-at' && outcome.target) landIndex = outcome.target - 1;
    else if (outcome.action === 'insert-after' && outcome.target) landIndex = outcome.target;
    else if (outcome.action === 'insert-before' && outcome.target) landIndex = outcome.target - 1;
    else if (outcome.action === 'insert-top') landIndex = 0;
    if (landIndex !== null) {
      const pos = await gotoParagraph(session, landIndex + 1, 'rewrite', { skipCopyVerify: true });
      if (pos.error) return `Paste verification failed: could not re-position (${pos.error}).`;
    } else {
      await session.state.lyx.paragraphSelect();
    }
    const copied = await session.state.lyx.copySelection();
    if (!copied) {
      return 'Paste verification failed: could not read back the pasted paragraph (the edit was undone). Please try again.';
    }
    const payload = await pollUntil(() => session.state.clipboard.readLyxDocument(), {
      timeoutMs: TIMINGS.clipboardPayloadPollMs,
      intervalMs: TIMINGS.pollIntervalMs,
    });
    let actual = '';
    if (payload) {
      // Formula content must survive the paste byte-for-byte. The preview
      // comparison below cannot see math corruption (previews drop formula
      // content): LyX reads a doubled backslash in math as a line break, so
      // an agent writing `$\\rho$` mangles the equation into literal text
      // ('rho') and the read-back still previews identically. Compare the
      // raw Formula inset contents instead — the read-back paragraph's
      // formulas must all come from the paste payload (sub-multiset, so a
      // multi-paragraph paste verified on its first block still passes).
      const wantFormulas = extractFormulaContents(outcome.body ?? '');
      if (wantFormulas.length > 0) {
        const gotFormulas = extractFormulaContents(payload);
        const remaining = new Map<string, number>();
        for (const f of wantFormulas) remaining.set(f, (remaining.get(f) ?? 0) + 1);
        const allFromPaste = gotFormulas.every((g) => {
          const c = remaining.get(g) ?? 0;
          if (c <= 0) return false;
          remaining.set(g, c - 1);
          return true;
        });
        if (gotFormulas.length > 0 && !allFromPaste) {
          logError(
            `[lyx] paste verify: formula mangled action=${outcome.action} landIndex=${landIndex}`,
            new Error(`want=${JSON.stringify(wantFormulas)} got=${JSON.stringify(gotFormulas)}`),
          );
          return (
            'Paste verification failed: a Formula inset was altered by the paste, so the ' +
              'equation would lose its format (the edit was undone). Re-issue the edit with ' +
              'SINGLE backslashes inside Formula insets ($\\rho$, never $\\\\rho$).'
          );
        }
      }
      try {
        actual = normalizeForCompare(buildDocumentContext(payload).outline[0]?.preview ?? '');
      } catch {
        actual = normalizeForCompare(payload);
      }
    } else {
      actual = normalizeForCompare(await session.state.clipboard.readText());
    }
    if (wantBlocks.some((w) => isLikelyMatch(w, actual))) return null;
    logError(
      `[lyx] paste verify mismatch action=${outcome.action} landIndex=${landIndex}`,
      new Error(`want=${wantBlocks.map((w) => w.slice(0, 60)).join(' | ')} actual=${actual.slice(0, 120)}`),
    );
    return (
      'Paste verification failed: the pasted content is not in the document ' +
        '(the edit was undone). Please try again.'
    );
  }

  /**
   * Merge paragraph [pN] with [p(N+1)] into one paragraph (the user-quoted
   * M must equal N+1 — only adjacent paragraphs can merge). Choreography:
   * gotoParagraph(pN) selects and verifies it, the selection is collapsed
   * to the paragraph's end, then `char-delete-forward` deletes the
   * paragraph break so [p(N+1)]'s text is appended into [pN]. The merged
   * paragraph keeps [pN]'s layout; one undo reverts the merge.
   */
  async function mergeParagraph(
    session: CompanionSession<LyxState>,
    n: number | null,
    m: number | null,
  ): Promise<{ target2: number | null; error: string | null }> {
    const fail = (error: string): { target2: number | null; error: string } => ({
      target2: m,
      error,
    });
    if (!n || n < 1) {
      return fail('Agent chose [ACTION: merge] without a valid first paragraph number.');
    }
    if (m === null || m !== n + 1) {
      return fail(
        '[ACTION: merge pN pM] requires two ADJACENT paragraphs (M = N+1). ' +
          'Merge the pair one at a time.',
      );
    }
    let ctx;
    try {
      ctx = await readDocumentContext(session);
    } catch (e) {
      return fail(`Cannot address paragraphs: ${(e as Error).message}`);
    }
    if (n >= ctx.outline.length) {
      return fail(
        `Paragraph [p${n + 1}] does not exist (document has ${ctx.outline.length}).`,
      );
    }
    const gotoResult = await gotoParagraph(session, n, 'rewrite');
    if (gotoResult.error) return fail(gotoResult.error);
    const collapsed = await session.state.lyx.collapseSelectionForward();
    if (!collapsed) {
      return fail(`Could not move the cursor to the end of paragraph [p${n}].`);
    }
    const merged = await session.state.lyx.mergeWithNextParagraph();
    if (!merged) {
      return fail(`LyX could not merge paragraph [p${n}] with [p${m}].`);
    }
    return { target2: m, error: null };
  }

  /**
   * Move paragraph [pN] to the position right after paragraph [pM]
   * (pM = 0 -> the very top). Verified choreography:
   * 1. gotoParagraph(pN) selects and verifies it; the verification copy
   *    leaves its x-lyx payload on the clipboard, which we capture.
   * 2. Delete [pN] with the delete-at choreography.
   * 3. Re-save the buffer so the .lyx file on disk matches the shrunken
   *    document — gotoParagraph verifies destinations against the FILE,
   *    and a stale file would mis-target the paste.
   * 4. Walk to the adjusted destination (M >= N -> M-1 after removal)
   *    and paste the captured paragraph there (insert-after / insert-top
   *    choreographies keep its layout).
   */
  async function moveParagraph(
    session: CompanionSession<LyxState>,
    from: number | null,
    to: number | null,
  ): Promise<{ target2: number | null; error: string | null }> {
    const fail = (error: string): { target2: number | null; error: string } => ({
      target2: to,
      error,
    });
    if (!from || from < 1) {
      return fail('Agent chose [ACTION: move] without a valid source paragraph number.');
    }
    if (to === null || to < 0) {
      return fail('Agent chose [ACTION: move] without a valid destination paragraph number (p0 = top).');
    }
    let ctx;
    try {
      ctx = await readDocumentContext(session);
    } catch (e) {
      return fail(`Cannot address paragraphs: ${(e as Error).message}`);
    }
    const count = ctx.outline.length;
    if (from > count) {
      return fail(`Paragraph [p${from}] does not exist (document has ${count}).`);
    }
    if (to > count) {
      return fail(`Destination [p${to}] does not exist (document has ${count}).`);
    }
    // Already in place: moving pN after itself or after its predecessor
    // is a no-op — report success without touching the document.
    if (to === from || to === from - 1) return { target2: to, error: null };

    // 1. Select + verify [pN]; the verification copy leaves its x-lyx on
    //    the clipboard (gotoParagraph captured the payload).
    const gotoResult = await gotoParagraph(session, from, 'rewrite');
    if (gotoResult.error) return fail(gotoResult.error);
    const copied = gotoResult.payload ?? (await session.state.clipboard.readLyxDocument());
    const body = copied ? extractBodyLayouts(copied) : null;
    if (!body) {
      await session.state.lyx.clearSelection();
      return fail(`Could not read paragraph [p${from}] from the clipboard; nothing was moved.`);
    }

    // 2. Delete [pN].
    const deleted = await session.state.lyx.deleteSelection();
    if (!deleted) {
      await session.state.lyx.clearSelection();
      return fail(`LyX could not delete paragraph [p${from}]; nothing was moved.`);
    }
    await session.state.lyx.mergeAwayParagraph();

    // 3. Keep the file on disk in sync (see the doc comment).
    await saveDocument(session);

    // 4. Position at the adjusted destination, then paste.
    const dest = to === 0 ? 0 : to < from ? to : to - 1;
    if (dest === 0) {
      const moved = await session.state.lyx.beginOfDocument();
      if (!moved) return fail('Could not move the cursor to the start of the document (buffer-begin failed).');
      // buffer-begin lands INSIDE the first paragraph; break first so the
      // paste lands in a fresh empty paragraph and keeps its layout.
      const broke = await session.state.lyx.breakParagraph();
      if (!broke) return fail('Could not create a paragraph at the top of the document.');
    } else {
      const gotoDest = await gotoParagraph(session, dest, 'insert-after');
      if (gotoDest.error) return fail(gotoDest.error);
    }
    if (session.cancelRequested) {
      return fail('Cancelled before the paste; the paragraph was deleted — undo in LyX to restore it.');
    }
    const header = (await currentHeader(session)) ?? FALLBACK_HEADER;
    const doc = assemblePasteDocument(header, body);
    const written = await session.state.clipboard.writeLyxDocumentVerified(doc, body);
    if (!written) {
      return fail(
        'The .lyx payload could not be written to the clipboard; the paragraph ' +
          'was deleted but not re-inserted. Undo in LyX to restore it.',
      );
    }
    // The clipboard write above is verified by read-back, so the payload is
    // already globally visible — no settle wait is needed before the paste.
    await session.state.lyx.paste();
    return { target2: to, error: null };
  }

  /**
   * [ACTION: edit-file @ name]: switch the run to another member of the
   * multi-file group. The app opens the target in LyX (file-open), the run
   * pin MOVES to it (runDocKey), and the next readStep hands the agent the
   * target's fresh full outline — [pN] ids always address the current
   * working file, so the verified choreographies apply unchanged. Targets
   * are validated against the group members only, never arbitrary paths.
   */
  async function applyEditFileSwitch(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
  ): Promise<AppliedResult> {
    const fail = (error: string): AppliedResult => ({ ok: false, error, description: '' });
    const qualifier = outcome.targetFile;
    if (!qualifier) {
      return fail('Agent chose [ACTION: edit-file] without a file name (@ name).');
    }
    const group = session.state.group;
    if (!group) {
      return fail(
        'This document is not part of a multi-file group; edit-file only works ' +
          'inside one (a master with included chapters).',
      );
    }
    const found = groups.findMember(group, qualifier);
    if (!found.ok) return fail(found.error);
    const target = found.member.path;
    const runKey = session.state.runDocKey;
    if (target === runKey || target === session.state.documentPath) {
      return {
        ok: true,
        description: `${describeAction(outcome)} (already the active file)`,
        targetFile: target,
      };
    }
    // Switching makes the target the run document, and the next readStep
    // SAVES it — a non-VCS target needs the group consent first.
    if (!(await isVersionControlled(target)) && !session.state.saveConsent.has(group.key)) {
      return fail(
        `"${found.member.name}" is not under version control and save consent is not ` +
          'registered for this document group yet. Approve saving (the panel\'s ' +
          'start-working modal or the "authorize saving" badge) and re-send the message.',
      );
    }
    appLog.event('lyx', `edit-file: switching the run from ${runKey} to ${target}`);
    if (!(await switchEditorTo(session, target))) {
      return fail(
        `Could not open "${found.member.name}" in LyX (file-open did not activate the ` +
          'buffer). Nothing was changed.',
      );
    }
    // The run MOVES to the target file: the pin follows, so every later
    // [pN] addresses the target's own outline.
    session.state.runDocKey = target;
    return { ok: true, description: describeAction(outcome), targetFile: target };
  }

  async function applyActionInner(
    session: CompanionSession<LyxState>,
    outcome: ActionOutcome,
    stepData: unknown,
    step: number,
  ): Promise<AppliedResult> {      session.state.preActionCursor = await session.state.lyx.getCursorPit().catch(() => null);
      const selection = (stepData as LyxStepData).selection;
      const fail = (error: string): AppliedResult => ({ ok: false, error, description: '' });

      // The agent thinks for a while between readStep and this apply: if
      // the user focused another LyX window in between, the pipe now
      // reaches THAT buffer — refuse instead of editing the wrong document.
      const rawNow = await session.state.lyx.getFilename();
      try {
        await ensureRunDocument(session, activeReplyKey(rawNow));
      } catch (e) {
        logError('[lyx] message run aborted (active document changed)', e);
        throw e;
      }

      if (outcome.action === 'delete-at') {
        // Delete needs no ```lyx block: walk, verify, select, delete the
        // text, then merge the leftover empty paragraph away.
        const gotoResult = await gotoParagraph(session, outcome.target, 'rewrite');
        if (gotoResult.error) {
          // Clipboard contention (empty copy-verify reads — the Wayland
          // signature): the cursor landing is unverified, but the [pN]
          // address maps deterministically to the saved file's block, so a
          // file splice can delete the addressed paragraph and verify the
          // result from disk. A genuine mis-landing (non-empty wrong read)
          // still hard-fails — no blind delete on an unverified target.
          if (gotoResult.error.includes('came back empty on both attempts')) {
            const fb = await applyViaFileWriteDelete(session, outcome.target);
            if (!fb.error) {
              return {
                ok: true,
                description:
                  describeAction(outcome) +
                  (fb.reloadBlocked
                    ? ' (targeting clipboard was busy; deleted by direct file write — reload pending in LyX)'
                    : ' (targeting clipboard was busy; deleted by direct file write + reload)'),
                note: fb.reloadBlocked ? FILE_WRITE_RELOAD_PENDING_NOTE : undefined,
                target: outcome.target,
                target2: outcome.target2,
              };
            }
            return fail(
              gotoResult.error + ' The direct file-write delete fallback also failed: ' + fb.error,
            );
          }
          return fail(
            gotoResult.error +
              ' The direct file-write delete fallback only covers clipboard-contention targeting ' +
              'failures (empty copy reads), not a genuine mis-landing. On Wayland the usual cause is ' +
              'the clipboard: run LyX with QT_QPA_PLATFORM=xcb and set clipboardTransport=x11, or ask ' +
              'the agent to rewrite the paragraph instead of deleting it.',
          );
        }
        const deleted = await session.state.lyx.deleteSelection();
        if (!deleted) {
          return fail(`LyX could not delete paragraph [p${outcome.target}].`);
        }
        await session.state.lyx.mergeAwayParagraph();
        return {
          ok: true,
          description: describeAction(outcome),
          target: outcome.target,
          target2: outcome.target2,
        };
      }
      if (outcome.action === 'merge') {
        // Merge needs no ```lyx block: walk + verify + collapse to the end
        // of [pN], then delete-forward merges [p(N+1)] into it.
        const result = await mergeParagraph(session, outcome.target, outcome.target2);
        if (result.error) return fail(result.error);
        return {
          ok: true,
          description: describeAction(outcome),
          target: outcome.target,
          target2: outcome.target2,
        };
      }
      if (outcome.action === 'move') {
        // Move needs no ```lyx block: capture the paragraph via the
        // clipboard, delete it, then re-paste at the adjusted destination.
        const result = await moveParagraph(session, outcome.target, outcome.target2);
        if (result.error) return fail(result.error);
        return {
          ok: true,
          description: describeAction(outcome),
          target: outcome.target,
          target2: outcome.target2,
        };
      }

      // A write action. FILE-FIRST (2026-12-08 redesign): paragraph-targeted
      // edits are applied by splicing the document file and reloading — no
      // clipboard involved, identical on Linux/Windows/macOS. The clipboard
      // paste choreography below remains only as a fallback (and for the
      // selection-based rewrite/insert, which have no [pN] to splice at).
      if (!outcome.body) {
        return fail(`Agent chose [ACTION: ${outcome.action}] but returned no \`\`\`lyx block.`);
      }
      // Clipboard-first: position the cursor, then paste. (The direct
      // file write is only the FALLBACK when the clipboard path fails —
      // live-reported 2026-12-08: running file-first raised LyX's "changed
      // on disk" banner and the blocked reload aborted otherwise-good runs.)
      // Clipboard path: position the cursor, then paste.
      let positionError: string | null = null;
      let target = outcome.target;
      // Deaf pipe: skip the (slow, contended) pre-paste clipboard verify for
      // paste actions; they are verified post-paste from the saved file.
      const writeOnly = session.state.lyx.mode === 'write-only';
      if (outcome.action === 'rewrite' && !selection.hasSelection) {
        positionError = 'Agent chose [ACTION: rewrite] but LyX has no active selection.';
      } else if (outcome.action === 'insert' && selection.hasSelection) {
        // A selection is active: paste would REPLACE it. The agent chose
        // plain insert, not rewrite — collapse the selection so the
        // user's text survives and the paste lands at the cursor.
        await session.state.lyx.collapseSelection();
      } else if (outcome.action === 'insert-top') {
        const moved = await session.state.lyx.beginOfDocument();
        if (!moved) {
          positionError = 'Could not move the cursor to the start of the document (buffer-begin failed).';
        } else {
          // buffer-begin lands INSIDE the first paragraph: a paste there
          // would merge into it and drop the pasted layout. Break the
          // paragraph first so the paste lands in a fresh empty paragraph.
          await session.state.lyx.breakParagraph();
        }
      } else if (outcome.action === 'rewrite-at') {
        const gotoResult = await gotoParagraph(session, outcome.target, 'rewrite', { skipCopyVerify: writeOnly });
        target = gotoResult.target;
        positionError = gotoResult.error;
      } else if (outcome.action === 'insert-after') {
        const gotoResult = await gotoParagraph(session, outcome.target, 'insert-after', { skipCopyVerify: writeOnly });
        target = gotoResult.target;
        positionError = gotoResult.error;
      } else if (outcome.action === 'insert-before') {
        // Insert-before pN = insert-after p(N-1), reusing the fully
        // verified insert-after choreography (walk, verify, collapse,
        // break a fresh paragraph). For p1 it degenerates to the
        // insert-top choreography; the reported target stays pN.
        if (outcome.target === 1) {
          const moved = await session.state.lyx.beginOfDocument();
          if (!moved) {
            positionError = 'Could not move the cursor to the start of the document (buffer-begin failed).';
          } else {
            await session.state.lyx.breakParagraph();
          }
        } else {
          const gotoResult = await gotoParagraph(session, (outcome.target ?? 0) - 1, 'insert-after', { skipCopyVerify: writeOnly });
          positionError = gotoResult.error;
        }
      }
      if (positionError) {
        // Clipboard contention during targeting (the copy-verify read came
        // back empty both attempts — live-found 2026-12-07 KDE): the cursor
        // landing spot is unverified, but paragraph-targeted edits do not
        // need the cursor at all — apply them via the direct file write.
        if (
          positionError.includes('came back empty on both attempts') &&
          outcome.body &&
          (outcome.action === 'rewrite-at' ||
            outcome.action === 'insert-after' ||
            outcome.action === 'insert-before' ||
            outcome.action === 'insert-top')
        ) {
          const fbHeader = (await currentHeader(session, runDocPath(session))) ?? FALLBACK_HEADER;
          const fb = await applyViaFileWrite(session, outcome, fbHeader);
          if (!fb.error) {
            return {
              ok: true,
              description:
                describeAction(outcome) +
                (fb.reloadBlocked
                  ? ' (targeting clipboard was busy; applied by direct file write — reload pending in LyX)'
                  : ' (targeting clipboard was busy; applied by direct file write + reload)'),
              note: fb.reloadBlocked
                ? FILE_WRITE_RELOAD_PENDING_NOTE
                : undefined,
              target,
              target2: outcome.target2,
            };
          }
          return fail(positionError + ' The direct file-write fallback also failed: ' + fb.error);
        }
        return fail(positionError);
      }
      const header = (await currentHeader(session, runDocPath(session))) ?? FALLBACK_HEADER;
      const doc = assemblePasteDocument(header, outcome.body);
      const written = await session.state.clipboard.writeLyxDocumentVerified(doc, outcome.body);
      if (!written) {
        return fail(
          'The .lyx payload could not be written to the clipboard; ' +
            'nothing was pasted. Please try again.',
        );
      }
      // Live-found 2026-12-07 (KDE, clipboard MIME not visible to LyX): the
      // paste command itself can be REJECTED ("Command disabled" = LyX sees
      // an empty/unusable clipboard). Treat a rejected paste exactly like a
      // lost paste and route it into the same recovery chain below.
      let pasteRejected: string | null = null;
      try {
        await session.state.lyx.paste(); // replaces the active selection if any
      } catch (e) {
        pasteRejected = e instanceof Error ? e.message : String(e);
      }
      // Deaf pipe (write-only): the pre-paste copy-verify was skipped, so
      // verify in the BUFFER via clipboard now (the file save may lag/be
      // lost on a deaf pipe). On mismatch, undo and report.
      if (session.state.lyx.mode === 'write-only') {
        const verr = await verifyPasteInBuffer(session, outcome, header);
        if (verr) {
          await session.state.lyx.undo();
          return fail(verr);
        }
      } else {
        // Pipe mode: verify the paste actually LANDED (live-found 2026-12
        // KDE Wayland: LyX accepts the paste but the wl-copy x-lyx selection
        // is not delivered — empty shells). On failure: undo, retry once via
        // the alternate clipboard transport when the adapter has one, and if
        // it still fails, fall back to a direct file write.
        let verr =
          pasteRejected ?? (await verifyPasteLandedInFile(session, outcome, header));
        if (verr) {
          await session.state.lyx.undo();
          if (await session.state.clipboard.writeLyxDocumentAlternate(doc, outcome.body)) {
            try {
              await session.state.lyx.paste();
              verr = await verifyPasteLandedInFile(session, outcome, header);
            } catch (e) {
              verr = e instanceof Error ? e.message : String(e);
            }
            if (verr) await session.state.lyx.undo();
          }
        }
        if (verr) {
          // No alternate clipboard transport helped (or none exists, e.g.
          // Wayland without xclip): apply the edit by rewriting the document
          // file directly and having LyX reload it — the clipboard is not
          // involved at all. (A pipe `file-insert` LFUN exists but CRASHES
          // LyX 2.5.3 over the server pipe — Undo.cpp:307 assertion,
          // live-verified 2026-12-12 — so it must not be dispatched.)
          const fb = await applyViaFileWrite(session, outcome, header);
          if (!fb.error) {
            return {
              ok: true,
              description:
                describeAction(outcome) +
                (fb.reloadBlocked
                  ? ' (clipboard paste delivered nothing; applied by direct file write — reload pending in LyX)'
                  : ' (clipboard paste delivered nothing; applied by direct file write + reload)'),
              note: fb.reloadBlocked
                ? FILE_WRITE_RELOAD_PENDING_NOTE
                : undefined,
              target,
              target2: outcome.target2,
            };
          }
          return fail(
            verr +
              ' The paste channel delivered nothing to LyX, and the direct file-write fallback failed: ' +
              fb.error +
              ' On KDE Wayland the empty paste happens when the clipboard manager strips the custom MIME ' +
              'type: disable klipper clipboard sync (System Settings > Clipboard) or run LyX under X11 ' +
              'with xclip installed.',
          );
        }
      }
      return {
        ok: true,
        description: describeAction(outcome),
        target,
        target2: outcome.target2,
      };
  }

  return {
    acp: { appName: 'lyx-acp-assist', writerName: 'LyX' },
    mapStatus: (err) => (err instanceof LyxPipeError ? 503 : 500),
    promptTimeoutMs: TIMINGS.promptTimeoutMs,
    replayOptions: LYX_REPLAY_OPTIONS,

    async createSessionState({ knownDocuments }) {
      // Tests may inject a fake LyX pipe client so the whole multi-action
      // loop can be exercised without live processes. The write-only
      // fallback's filename resolution sees the session's known-documents
      // set grow over its lifetime (same set instance).
      const lyx = options.lyxFactory
        ? options.lyxFactory()
        : new LyxServerClient({
            fallbacks: createWriteOnlyFallbacks(options.clipboard, () => knownDocuments),
            // Linux only: on the shared .out FIFO a reply addressed to another
            // client name means a second process holds the LyX pipe open and
            // readers are stealing each other's replies (live-found
            // 2026-12-26). On Windows foreign replies are normal broadcast.
            onForeignReply:
              process.platform === 'win32'
                ? undefined
                : (line) =>
                    appLog.event(
                      'lyx',
                      `pipe reply for another client arrived on this reader (another process shares the LyX pipe — replies are being stolen): ${line}`,
                    ),
          });
      await lyx.start();
      if (lyx.mode === 'write-only') {
        console.warn(
          'LyXServer pipe is deaf (LyX resets every .out connection; see ' +
            'AGENTS.md "Live-test debugging trail"). Running in write-only ' +
            'fallback mode: commands work, replies are substituted from ' +
            'the window title, session file, and clipboard.',
        );
      }
      return {
        lyx,
        clipboard: new LyxClipboard(options.clipboard),
        documentPath: null,
        conversationKey: UNSAVED_KEY,
        group: null,
        docSnapshot: null,
        fileUndoStack: [],
        saveConsent: new Set(),
        saveAsCandidate: null,
        restoreClipboard: async () => {},
        runDocKey: null,
        runOriginKey: null,
        agentNote: null,
      };
    },

    teardownSession(state) {
      state.lyx.stop();
    },

    conversationKey(session) {
      return currentConversationKey(session);
    },

    // The stream announces the run's document as its first frame so the
    // panel can follow an active-buffer switch (outline navigation to an
    // included chapter) even if it missed the editor-side refresh. The
    // frame carries BOTH the active file (label) and the conversation key
    // (group key for multi-file documents — the chat follows the group,
    // not the file).
    announceDocument: true,

    announceFrame(session) {
      return {
        document: session.state.documentPath ?? UNSAVED_KEY,
        conversationKey: currentConversationKey(session),
      };
    },

    /**
     * Seed the document selector with the group members of every known
     * document: history files are keyed under the group master, so the
     * chapters would otherwise be missing from the selector after a
     * restart until each is activated once.
     */
    async expandKnownDocuments(_session, keys) {
      const expanded = new Set<string>(keys);
      for (const key of keys) {
        const group = await groups.resolve(key).catch(() => null);
        if (group) for (const m of group.members) expanded.add(m.path);
      }
      return [...expanded];
    },

    async statusSummary() {
      const probe = new LyxServerClient();
      return { lyxPipeAvailable: probe.isAvailable() };
    },

    async documents(session) {
      const active = await refreshActiveDocument(session);
      return {
        active,
        versionControlled: active ? await isVersionControlled(active) : null,
        documents: [...session.knownDocuments],
        conversationKey: currentConversationKey(session),
        group: groupInfo(session),
      };
    },

    /**
     * Switch LyX's active tab/window to the given document (it must be
     * already open). The pipe has no "list buffers" LFUN, so switching is
     * done via file-open, which activates an already-open buffer.
     */
    async switchDocument(session, target) {
      // Panel input: canonicalize so the poll comparison is form-insensitive.
      const canon = target.trim() ? normalizeLyxPath(target) : target;
      await session.state.lyx.request('file-open', canon);
      // Wait until LyX actually switched (bounded poll instead of a fixed
      // sleep); on timeout we fall through and report whatever is active.
      await pollUntil(async () => activeReplyKey(await session.state.lyx.getFilename().catch(() => '')) === canon, {
        timeoutMs: TIMINGS.documentSwitchPollMs,
        intervalMs: 50,
      });
      const active = await refreshActiveDocument(session);
      return {
        active,
        versionControlled: active ? await isVersionControlled(active) : null,
        documents: [...session.knownDocuments],
        conversationKey: currentConversationKey(session),
        group: groupInfo(session),
      };
    },

    async selection(session) {
      return await readSelectionFor(session);
    },

    async undo(session, opts) {
      session.state.preActionCursor = await session.state.lyx.getCursorPit().catch(() => null);
      const beforePath = await refreshActiveDocument(session);
      let docPath = beforePath;
      let returnTo: string | null = null;
      // Cross-file runs: the bubble's edit may have landed in another file
      // (the run has already switched back). Route the undo there, then
      // return the editor to the previously active file.
      const rawRequested = opts?.path?.trim();
      // Panel input: canonicalize so the knownDocuments lookup and the
      // snapshot matching below are form-insensitive (Windows CI 2026-12-26).
      const requested = rawRequested ? normalizeLyxPath(rawRequested) : '';
      if (requested && requested !== beforePath) {
        if (!session.knownDocuments.has(requested)) {
          throw new Error(`Refusing to undo in an unknown document: ${requested}`);
        }
        returnTo = beforePath;
        if (!(await switchEditorTo(session, requested))) {
          throw new Error(`Could not open ${requested} in LyX to undo the edit there.`);
        }
        docPath = requested;
      }
      try {
        // File-first edits may not be revertable via LyX's undo LFUN (the
        // buffer-reload can clear the undo stack): restore the pre-edit file
        // snapshot instead. Falls back to the LFUN for clipboard-path edits.
        // Cross-file runs interleave snapshots of several files: take the
        // topmost snapshot of THIS file and never discard the others.
        const stack = session.state.fileUndoStack ?? [];
        let idx = -1;
        if (docPath) {
          for (let i = stack.length - 1; i >= 0; i--) {
            if (stack[i]!.path === docPath) {
              idx = i;
              break;
            }
          }
        }
        if (idx >= 0 && docPath) {
          const [top] = stack.splice(idx, 1);
          await fs.writeFile(docPath, top!.raw, 'utf8');
          session.state.docSnapshot = null;
          await reloadPreservingCursor(session); // false = banner up; file is restored, LyX picks it up
          return { ok: true };
        }
        await session.state.lyx.undo();
        return { ok: true };
      } finally {
        if (returnTo) {
          await switchEditorTo(session, returnTo).catch(() => {});
        }
      }
    },

    async sessionInfo(session, opts) {
      const docPath = await refreshActiveDocument(session);
      let outline = '';
      let layout = '';
      try {
        layout = await session.state.lyx.getLayout();
        if (opts.outline) {
          const ctx = await readDocumentContext(session);
          outline = renderOutline(ctx.outline);
        }
      } catch {
        /* document may be unsaved; outline unavailable */
      }
      return {
        sessionId: session.id,
        documentPath: docPath,
        documents: [...session.knownDocuments],
        versionControlled: docPath ? await isVersionControlled(docPath) : null,
        layout,
        outline,
        lyxMode: session.state.lyx.mode,
        conversationKey: currentConversationKey(session),
        group: groupInfo(session),
        conversation: session.conversations.get(currentConversationKey(session)) ?? [],
      };
    },

    async readStep(session, step): Promise<ReadStepResult<LyxStepData>> {
      await refreshActiveDocument(session);
      const key = session.state.documentPath ?? UNSAVED_KEY;
      if (step === 1) {
        session.state.runDocKey = key;
        session.state.runOriginKey = key;
      } else {
        await ensureRunDocument(session, key);
      }
      if (step === 1) {
        // Save-consent gate: the save below overwrites the file on disk
        // with the assistant's edits. In a VCS working tree the previous
        // state is recoverable; outside one it is not, so the user must
        // have accepted that condition first (modal in the panel UI; the
        // client retries after POSTing /save-consent). Consent is per
        // CONVERSATION key — for a multi-file document the group key, so
        // approving the master covers every included chapter.
        const docPath = session.state.documentPath;
        const consentKey = currentConversationKey(session);
        if (
          docPath &&
          !(await isVersionControlled(docPath)) &&
          !session.state.saveConsent.has(consentKey)
        ) {
          return {
            blocked: {
              status: 409,
              body: {
                error: 'This document is not under version control. Accept that the assistant saves changes to the file before sending a message.',
                code: 'save-consent-required',
                documentPath: docPath,
                conversationKey: consentKey,
              },
            },
          };
        }
        // Read path per architecture: save the buffer first so the outline
        // and body parsed from disk match the live document. Only for saved
        // buffers — buffer-write on an untitled buffer opens a Save As
        // dialog.
        if (session.state.documentPath) await saveDocument(session);
        // The clipboard is both write channel and verification
        // channel — every choreography clobbers the user's clipboard. Save
        // the pre-run TEXT flavor (non-text flavors cannot be preserved by
        // the adapter) and restore it when the run ends (see afterRun).
        const savedClipboardText = await session.state.clipboard.readText().catch(() => '');
        session.state.restoreClipboard = async () => {
          await session.state.clipboard.writeText(savedClipboardText).catch(() => {
            /* restoration is best-effort; never break the stream */
          });
        };
      } else {
        if (session.state.documentPath) await saveDocument(session);
      }
      const contextText = await buildContextBlock(session);
      const selection = await readSelectionFor(session);
      // Mid-run staleness guard stamp: record the file state this context
      // was built from (after this step's save). applyAction refuses to
      // edit when the file changed on disk in between.
      if (session.state.documentPath) {
        const mtimeMs = await fs
          .stat(session.state.documentPath)
          .then((st) => st.mtimeMs)
          .catch(() => null);
        session.state.contextFileStamp =
          mtimeMs === null ? null : { path: session.state.documentPath, mtimeMs };
      } else {
        session.state.contextFileStamp = null;
      }
      return { data: { contextText, selection } };
    },

    // The outline context block is the big re-sendable part of the prompt;
    // the core loop hashes it and omits it while the document is unchanged.
    contextBlock(stepData) {
      return (stepData as LyxStepData).contextText ?? null;
    },

    async buildAutoPrompt(session, stepData, message, attachments, historyPrefix, _maxActions, opts) {
      const s = stepData as LyxStepData;
      const contextText = opts?.contextOmitted
        ? contextOmittedNote(session.state.documentPath ?? UNSAVED_KEY)
        : s.contextText;
      return buildAutoPrompt(contextText, s.selection, message, attachments, historyPrefix);
    },

    async buildContinuationPrompt(_session, stepData, originalMessage, completed, maxActions) {
      const s = stepData as LyxStepData;
      return buildContinuationPrompt(s.contextText, s.selection, originalMessage, completed, maxActions);
    },

    parseAction(_session, reply) {
      return parseAction(reply);
    },

    /**
     * The LyX-only markup step: validate the ```lyx markup and, when it has
     * problems, prompt the agent once with a corrective retry. Returns
     * the reply to record and re-parse (the retried one when it ran).
     */
    async retryReply(session, outcome, reply, send, step) {
      if (!session.cancelRequested && outcome.action !== 'none' && outcome.action !== 'continue' && outcome.body) {
        const problems = findMarkupProblems(outcome.body);
        if (problems.length > 0) {
          const retry = buildMarkupRetryPrompt(outcome.action, problems);
          return await session.agent.prompt(session.id, [{ type: 'text', text: retry }], {
            onChunk: (chunk) => send({ text: `\n${chunk}`, ...(step > 1 ? { step } : {}) }),
            onThought: (chunk) => send({ thought: chunk, ...(step > 1 ? { step } : {}) }),
            onToolCall: (tool) => send({ tool }),
            // Same budget as the main prompt (this call originally had NO
            // timeoutMs, so a stuck retry could hang the stream).
            timeoutMs: TIMINGS.promptTimeoutMs,
          });
        }
      }
      return reply;
    },

    async applyAction(session, outcome, stepData, step): Promise<AppliedResult> {
      // Mid-run staleness guard: if the run document changed on disk since
      // readStep built the context, the agent's [pN] addresses may be stale
      // (verification checks the CURRENT file, not the agent's intent) —
      // abort before anything is applied.
      const stamp = session.state.contextFileStamp;
      const runPath =
        session.state.runDocKey && session.state.runDocKey !== UNSAVED_KEY
          ? session.state.runDocKey
          : session.state.documentPath;
      if (stamp && runPath && stamp.path === runPath) {
        const mtimeMs = await fs.stat(runPath).then((st) => st.mtimeMs).catch(() => null);
        if (mtimeMs !== null && mtimeMs !== stamp.mtimeMs) {
          return {
            ok: false,
            error:
              'The document changed on disk since this run read its context ' +
              '(saved or edited in LyX while the agent was thinking?), so the paragraph ' +
              'addresses may be stale. Nothing was applied — re-send your message for a ' +
              'fresh outline.',
            description: '',
          };
        }
      }
      // Cross-file switch action (multi-file document groups).
      if (outcome.action === 'edit-file') {
        return await applyEditFileSwitch(session, outcome);
      }
      if (outcome.targetFile) {
        return {
          ok: false,
          error:
            'The @ file qualifier is only valid on [ACTION: edit-file @ name]. ' +
            'Switch to the file first, then emit the edit against its own outline.',
          description: '',
        };
      }
      const result = await applyActionInner(session, outcome, stepData, step);
      // Stamp the file the edit landed in (the run document at apply time)
      // so the panel can route Undo to the right file after cross-file runs.
      if (result.ok) {
        const runKey = session.state.runDocKey;
        if (runKey && runKey !== UNSAVED_KEY) result.targetFile = runKey;
      }
      return result;
    },

    frame(_session, ctx) {
      const stepField = ctx.step > 1 ? { step: ctx.step } : {};
      switch (ctx.kind) {
        case 'afterParse':
          // Near-miss action tags (typos like "[AACTION:") are
          // auto-corrected by the tolerant parser; tell the panel so the
          // user sees it.
          return ctx.outcome.tagNote ? { tagNote: ctx.outcome.tagNote, ...stepField } : null;
        case 'none':
          return { action: 'none', ...stepField };
        case 'applied': {
          const outcome = ctx.outcome;
          return {
            applied: outcome.action,
            target: ctx.applied?.target ?? outcome.target ?? null,
            ...(outcome.target2 !== null && outcome.target2 !== undefined
              ? { target2: outcome.target2 }
              : {}),
            ...(ctx.applied?.targetFile ? { targetFile: ctx.applied.targetFile } : {}),
            ...(ctx.applied?.note ? { note: ctx.applied.note } : {}),
            ...stepField,
          };
        }
        case 'appliedStep':
          return {
            appliedStep: ctx.step,
            action: ctx.outcome.action,
            target: ctx.applied?.target ?? ctx.outcome.target ?? null,
            target2: ctx.applied?.target2 ?? ctx.outcome.target2 ?? null,
            ...(ctx.applied?.targetFile ? { targetFile: ctx.applied.targetFile } : {}),
          };
      }
    },

    metaExtras(session, outcome) {
      // targetFile: the file the edit landed in (the run document at apply
      // time) — routes Undo and labels cross-file edits in history replay.
      const runKey = session.state.runDocKey;
      return {
        target2: outcome.target2,
        ...(runKey && runKey !== UNSAVED_KEY ? { targetFile: runKey } : {}),
      };
    },

    async afterRun(session) {
      // Best-effort restore of the user's pre-run clipboard
      // text; a no-op until readStep(1) saved something.
      await session.state.restoreClipboard();
      // Cross-file runs (edit-file switches) return the editor to the
      // document the run STARTED on — the user asked from there.
      const origin = session.state.runOriginKey;
      const current = session.state.runDocKey;
      if (
        origin &&
        current &&
        origin !== current &&
        origin !== UNSAVED_KEY &&
        current !== UNSAVED_KEY
      ) {
        appLog.event(
          'lyx',
          `run ended on ${current}: switching the editor back to the run's origin ${origin}`,
        );
        if (await switchEditorTo(session, origin)) {
          session.state.runDocKey = origin;
        }
      }
    },
  };
}

// --- history persistence ---------------------------------------------------

/**
 * Document paths that have persisted chat history, for seeding the document
 * selector on a fresh session. The LyXServer pipe has no "list open
 * buffers" LFUN, so this is the only way to show other tabs after an app
 * restart. Skips the unsaved pseudo-key and paths that no longer exist on
 * disk (file-open on a stale path would reopen or fail in LyX).
 */
export async function listKnownDocuments(historyDir: string): Promise<string[]> {
  return coreListKnownDocuments(historyDir, {
    exists: async (key) => {
      try {
        await fs.access(key);
        return true;
      } catch {
        return false;
      }
    },
  });
}

/** Minimal header used when the document has never been saved. */
// Paste-document header when the real document header is unavailable
// (unsaved buffer; LyX UPGRADES older
// \lyxformat documents on read, so a slightly older pinned format is
// safe across future LyX versions — no discovery needed).
const FALLBACK_HEADER = [
  '#LyX 2.5 created this file. For more info see https://www.lyx.org/',
  '\\lyxformat 643',
  '\\begin_document',
  '\\begin_header',
  '\\textclass article',
  '\\use_default_options true',
  '\\language american',
  '\\end_header',
].join('\n');

