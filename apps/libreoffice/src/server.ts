/**
 * Express API + session orchestration for the LibreOffice ACP companion.
 *
 * One session = one bridge (one LibreOffice instance) + one ACP agent.
 * Documents are tracked dynamically: every request re-reads the bridge's
 * active document; conversations are keyed per document URL. All reads
 * and writes go through the in-LibreOffice bridge (extension/) — the
 * bridge is the only thing that touches UNO, and LibreOffice remains the
 * single writer of truth.
 *
 * The session lifecycle, shared routes, and the multi-action message loop
 * live in core `createCompanionServer`;
 * this file is the app's `CompanionBackend` (bridge + module adapters)
 * plus the LO-only bridge-extension install routes.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  BridgeClient,
  BridgeError,
  discoverBridges,
  readBridgeAutoStart,
  type BridgeDocument,
} from './bridge/client.js';
import {
  findUnopkg,
  installBridge,
  officeHasBundledPython,
  officePathForTargetApp,
  quitOffice,
  resolveOfficeTarget,
  sofficeRunning,
  type InstallResult,
  type QuitOfficeResult,
} from './bridge/install.js';
import { writerAdapter } from './modules/writer.js';
import { TIMINGS } from './timings.js';
import { calcAdapter, parseCalcAction } from './modules/calc.js';
import { impressAdapter, parseImpressAction } from './modules/impress.js';
import { genericAdapter } from './modules/generic.js';
import type { ModuleAdapter, AgentAction, ActionOutcome, SelectionInfo } from './modules/types.js';
import { extractContentBlock, parseContentBlock, parseTableBlock, parseImageBlock, ACTION_TAG_LINE } from './modules/markdown.js';
import {
  actionTagNote,
  buildAttachmentBlock,
  contextOmittedNote,
  createAgentSettings,
  createAttachmentExtractor,
  createAppLogger,
  createParseActionTag,
  createWrap,
  createCompanionServer,
  MAX_ACTIONS_PER_MESSAGE,
  pollUntil,
  sleep,
  loadHistory,
  UNSAVED_KEY,
  formatHistoryReplay as coreFormatHistoryReplay,
  type AppliedResult,
  type CompanionBackend,
  type CompanionSession,
  type ReadStepResult,
  type AgentSettings,
  type AgentRunner,
  type Attachment,
  type Turn,
  type TurnMeta,
} from '@acp-assist/core';
import { panelPublicDir, type PanelConfig } from '@acp-assist/panel';

export type {
  AgentSettings,
  Turn,
  TurnMeta,
  AgentRunner,
  Attachment,
} from '@acp-assist/core';
export { listKnownDocuments } from '@acp-assist/core';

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
  historyDir?: string;
  attachmentsDir?: string;
  logDir?: string;
  settingsDir?: string;
  /** Bridge .oxt for one-click install (absent = the flow is disabled). */
  oxtPath?: string;
  /** Test hook: override the unopkg probe (null = not found). */
  unopkgPath?: string | null;
  /** Test hook: override the running-office probe. */
  sofficeProbe?: () => Promise<boolean>;
  /** Test hook: replace the real force-quit of the office. */
  quitOffice?: () => Promise<QuitOfficeResult>;
  /** Test hook: replace the real unopkg run. */
  installBridge?: (unopkgPath: string, oxtPath: string, officePath?: string | null) => Promise<InstallResult>;
  /**
   * Test hook: how a stale bridge is recovered (default: pickBridge).
   * See createHealingBridge.
   */
  recoverBridge?: (failed: BridgeClient) => Promise<BridgeClient>;
  /**
   * API bearer token. Generated at boot when absent; exposed as
   * `app.locals.apiToken` for the companion record writers / dev tools.
   */
  apiToken?: string;
  /** Idle-session GC; see createCompanionServer. */
  sessionIdleMs?: number;
}

/** The app backend's per-session state (opaque to the core server). */
interface LoState {
  /** The healing proxy around this session's bridge. */
  bridge: BridgeClient;
  /** Active document {url,title,module}; refreshed from the bridge. */
  activeDoc: { url: string; title: string; module: string } | null;
}

/** One step's data: ONE /document read serves the whole step. */
interface LoStepData {
  doc: BridgeDocument;
  adapter: ModuleAdapter;
  contextText: string;
  selection: SelectionInfo;
}

export function createServer(options: ServerOptions & {
  /** Test hook: inject a fake agent process instead of spawning one. */
  agentFactory?: (settings: AgentSettings) => AgentRunner;
  /** Test hook: inject a fake bridge client instead of discovery. */
  bridgeFactory?: () => BridgeClient;
}) {
  const app = createCompanionServer({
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
    backend: createLoBackend(options),
    agentFactory: options.agentFactory,
  });
  registerInstallRoutes(app, options);
  return app;
}

/** The LibreOffice backend: bridge + module adapters behind the contract. */
function createLoBackend(
  options: ServerOptions & {
    agentFactory?: (settings: AgentSettings) => AgentRunner;
    bridgeFactory?: () => BridgeClient;
  },
): CompanionBackend<LoState, ActionOutcome> {
  const logger = createAppLogger(options.logDir);
  const logError = logger.error;

  // --- bridge discovery / healing ------------------------------------------

  /** Newest live bridge record, or throw a user-facing error. */
  async function pickBridge(): Promise<BridgeClient> {
    const bridges = await discoverBridges();
    logger.event('[bridge] discovered', `${bridges.length} live record(s)` +
      (bridges[0] ? ` — newest pid=${bridges[0].pid} port=${bridges[0].port}` : ''));
    if (bridges.length === 0) {
      const autoStart = await readBridgeAutoStart().catch(() => true);
      throw new BridgeError(
        'No LibreOffice bridge found. Start LibreOffice with the ACP Assist ' +
          'extension installed — the bridge starts automatically on launch' +
          (autoStart ? '' : ' (auto-start is disabled: use menu ACP Assist > Start bridge)') +
          '.',
      );
    }
    return new BridgeClient(bridges[0]!);
  }

  /**
   * A session used to pin its bridge record forever — restarting the
   * bridge from the LO sidebar (new port + token) broke the session until
   * a manual reconnect. This proxy wraps EVERY bridge call: on a
   * BridgeError it re-discovers once (default pickBridge), swaps the
   * target, and retries once. Non-bridge errors pass straight through,
   * and the fake-bridge tests are unaffected (their errors are not
   * BridgeErrors).
   */
  function createHealingBridge(initial: BridgeClient): BridgeClient {
    let target = initial;
    const recover = options.recoverBridge ?? pickBridge;
    return new Proxy(initial, {
      get(_t, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          try {
            return await (value as (...a: unknown[]) => unknown).apply(target, args);
          } catch (e) {
            if (!(e instanceof BridgeError)) throw e;
            target = await recover(target);
            const fresh = Reflect.get(target, prop, target);
            return (fresh as (...a: unknown[]) => unknown).apply(target, args);
          }
        };
      },
    }) as BridgeClient;
  }

  // --- document bookkeeping ------------------------------------------------

  /** Re-read the active document from the bridge and track it. */
  async function refreshActiveDocument(session: CompanionSession<LoState>): Promise<string | null> {
    const st = await session.state.bridge.status();
    return refreshFromStatus(session, st.active, st.url ?? '', st.title ?? '', st.module ?? 'unknown');
  }

  /**
   * Same bookkeeping as refreshActiveDocument, but from an already-fetched
   * `/document` payload (it carries active/module/title/url too) — avoids
   * the extra `/status` round-trip in the message loop.
   */
  async function refreshFromDocument(session: CompanionSession<LoState>, doc: BridgeDocument): Promise<string | null> {
    return refreshFromStatus(session, doc.active, doc.url ?? '', doc.title ?? '', doc.module ?? 'unknown');
  }

  async function refreshFromStatus(
    session: CompanionSession<LoState>,
    active: boolean,
    url: string,
    title: string,
    module: string,
  ): Promise<string | null> {
    const prevKey = conversationKeyOf(session);
    if (!active) {
      session.state.activeDoc = null;
      await session.ensureConversation(UNSAVED_KEY);
      return null;
    }
    session.state.activeDoc = { url, title, module };
    const key = url || title || UNSAVED_KEY;
    if (key !== prevKey) await migrateIfSaveAs(session, prevKey, key);
    if (key !== UNSAVED_KEY) session.knownDocuments.add(key);
    await session.ensureConversation(key);
    return key;
  }

  /**
   * A save-as renames the active document: an untitled placeholder key
   * (the `(unsaved)` pseudo-key, or LibreOffice's `Untitled N` title) becomes
   * the real `file:` URL. Move the conversation to the new key so the chat
   * follows the file. Only placeholder source keys qualify (a plain tab
   * switch between saved documents never migrates), the target must be a
   * real URL, the rename must come from a just-completed save (the LO app
   * never saves for the user — the user does — so the only signal is the
   * new file's mtime; the window is generous because the panel may refresh
   * late), and the target's own history is never clobbered. Same rule as
   * the LyX app's migrateIfSaveAs.
   */
  async function migrateIfSaveAs(
    session: CompanionSession<LoState>,
    fromKey: string,
    toKey: string,
  ): Promise<void> {
    if (fromKey === toKey) return;
    if (!isPlaceholderKey(fromKey)) return;
    if (!toKey || isPlaceholderKey(toKey)) return;
    if (!(await urlModifiedRecently(toKey))) return;
    const fromTurns =
      session.conversations.get(fromKey) ??
      (options.historyDir ? await loadHistory(options.historyDir, fromKey) : []);
    if (fromTurns.length === 0) return;
    const toTurns =
      session.conversations.get(toKey) ??
      (options.historyDir ? await loadHistory(options.historyDir, toKey) : []);
    if (toTurns.length > 0) return;
    await session.migrateConversation(fromKey, toKey);
  }

  /** True when `file` exists and was written very recently (a just-completed save). */
  async function urlModifiedRecently(url: string): Promise<boolean> {
    let file: string;
    try {
      file = fileURLToPath(url); // throws for non-file: schemes
    } catch {
      return false;
    }
    try {
      const st = await fs.stat(file);
      return Date.now() - st.mtimeMs < SAVE_AS_MTIME_WINDOW_MS;
    } catch {
      return false;
    }
  }

  return {
    acp: { appName: 'libreoffice-acp-assist', writerName: 'LibreOffice' },
    mapStatus: (err) => (err instanceof BridgeError ? 503 : 500),
    promptTimeoutMs: TIMINGS.promptTimeoutMs,
    replayOptions: LO_REPLAY_OPTIONS,

    async createSessionState() {
      return {
        bridge: options.bridgeFactory
          ? createHealingBridge(options.bridgeFactory())
          : createHealingBridge(await pickBridge()),
        activeDoc: null,
      };
    },

    conversationKey(session) {
      return conversationKeyOf(session);
    },

    async statusSummary() {
      if (options.bridgeFactory) {
        // Test hook: a fake bridge is injected; discovery is bypassed.
        return { bridgeAvailable: true };
      }
      try {
        // bridgeAutoStart is informational (the panel's status line can
        // explain a missing bridge when the user disabled auto-start).
        const bridgeAutoStart = await readBridgeAutoStart().catch(() => true);
        return { bridgeAvailable: (await discoverBridges()).length > 0, bridgeAutoStart };
      } catch (e) {
        logError('[api] status', e);
        return { bridgeAvailable: false, bridgeAutoStart: true };
      }
    },

    async documents(session) {
      const active = await refreshActiveDocument(session);
      return { active, documents: [...session.knownDocuments] };
    },

    async switchDocument(session, target) {
      await session.state.bridge.activate(target);
      // Wait until the switch actually landed (bounded poll instead of a
      // fixed sleep); on timeout fall through and report what is active.
      await pollUntil(
        async () => {
          const st = await session.state.bridge.status();
          return st.active && (st.url === target || st.title === target);
        },
        { timeoutMs: TIMINGS.documentSwitchPollMs, intervalMs: TIMINGS.pollIntervalMs },
      );
      const active = await refreshActiveDocument(session);
      return { active, documents: [...session.knownDocuments] };
    },

    async selection(session) {
      const sel = readSelection(await session.state.bridge.document());
      const words = sel.text ? sel.text.trim().split(/\s+/).length : 0;
      return { ...sel, stats: [words] };
    },

    async undo(session) {
      const r = await session.state.bridge.undo();
      return { ok: r.undone, ...(r.undone ? {} : { reason: r.reason ?? 'nothing to undo' }) };
    },

    async sessionInfo(session, opts) {
      const docKey = await refreshActiveDocument(session);
      let outline = '';
      let layout: string | null = null;
      let conversation: Turn[] = session.conversations.get(conversationKeyOf(session)) ?? [];
      if (opts.outline) {
        try {
          const doc = await session.state.bridge.document();
          const adapter = adapterFor(doc.module);
          outline = adapter.renderOutline?.(doc) ?? '';
          layout = doc.cursorStyle ?? null;
        } catch {
          /* bridge may be between documents; report what we have */
        }
      }
      return {
        sessionId: session.id,
        documentPath: docKey,
        documents: [...session.knownDocuments],
        layout,
        outline,
        conversation,
      };
    },

    async readStep(session): Promise<ReadStepResult<LoStepData>> {
      // ONE /document read serves the whole step: session bookkeeping
      // (active/module/url — /document carries everything /status does),
      // context building, and the selection.
      const doc = await session.state.bridge.document();
      await refreshFromDocument(session, doc);
      const adapter = adapterFor(doc.module);
      return {
        data: {
          doc,
          adapter,
          contextText: adapter.buildContextBlock(doc, doc.url || null),
          selection: readSelection(doc),
        },
      };
    },

    // The context block (outline or full body) is the big re-sendable part
    // of the prompt; the core loop hashes it and omits it while the
    // document is unchanged.
    contextBlock(stepData) {
      return (stepData as LoStepData).contextText ?? null;
    },

    async buildAutoPrompt(_session, stepData, message, attachments, historyPrefix, _maxActions, opts) {
      const s = stepData as LoStepData;
      const contextText = opts?.contextOmitted
        ? contextOmittedNote(s.doc?.url || s.doc?.title || 'the active document')
        : s.contextText;
      return buildAutoPrompt(contextText, s.adapter, s.selection, message, attachments, historyPrefix);
    },

    async buildContinuationPrompt(_session, stepData, originalMessage, completed, maxActions) {
      const s = stepData as LoStepData;
      return buildContinuationPrompt(s.contextText, s.adapter, s.selection, originalMessage, completed, maxActions);
    },

    parseAction(_session, reply, stepData) {
      return parseOutcome((stepData as LoStepData).adapter, reply);
    },

    async applyAction(session, outcome, stepData): Promise<AppliedResult> {
      const s = stepData as LoStepData;
      const applied = await s.adapter.applyAction(session.state.bridge, s.doc, s.selection, outcome);
      return { ok: true, description: applied.description, target: outcome.target };
    },

    frame(_session, ctx) {
      const outcome = ctx.outcome;
      const step = ctx.step;
      const stepField = step > 1 ? { step } : {};
      switch (ctx.kind) {
        case 'none':
          return {
            action: 'none',
            ...(outcome.tagNote ? { tagNote: outcome.tagNote } : {}),
            ...stepField,
          };
        case 'applied': {
          const s = ctx.stepData as LoStepData;
          return {
            applied: outcome.action,
            target: outcome.target,
            address: outcome.address,
            module: s.adapter.id === 'generic' ? 'other' : s.adapter.id,
            ...(outcome.tagNote ? { tagNote: outcome.tagNote } : {}),
            ...stepField,
          };
        }
        case 'appliedStep':
          return {
            appliedStep: step,
            action: outcome.action,
            target: ctx.applied?.target ?? outcome.target,
          };
        default:
          return null;
      }
    },

    metaExtras(_session, outcome, stepData) {
      if (stepData === undefined) return { address: outcome.address };
      const s = stepData as LoStepData;
      return {
        address: outcome.address,
        module: s.adapter.id === 'generic' ? 'other' : s.adapter.id,
      };
    },

    /**
     * The bridge's /events long-poll — the panel used to refresh on
     * composer/focus heuristics
     * instead. ONE long-poll per session now consumes the feed
     * (selection-changed, document-edited) and pushes {refresh} frames to
     * the panel's SSE channel. When the bridge dies the poll fails and
     * retries (see TIMINGS.eventRetryMs) — after a bridge restart
     * events flow again and the panel refreshes itself.
     */
    watchEvents(session, push) {
      let stopped = false;
      let since = 0;
      (async () => {
        while (!stopped) {
          try {
            const r = await session.state.bridge.events(since);
            since = r.last ?? since;
            if (!stopped && (r.events?.length ?? 0) > 0) {
              push({ refresh: true });
            }
          } catch {
            if (stopped) return;
            // Bridge down or between restarts: retry shortly.
            await sleep(TIMINGS.eventRetryMs);
          }
        }
      })();
      return () => {
        stopped = true;
      };
    },
  };
}

/** The conversation key for a session's active document. */
function conversationKeyOf(session: CompanionSession<LoState>): string {
  const doc = session.state.activeDoc;
  if (!doc) return UNSAVED_KEY;
  return doc.url || doc.title || UNSAVED_KEY;
}

/**
 * How fresh a file's mtime must be to count as "just saved" when detecting
 * a save-as (the panel may refresh minutes after the user completed the
 * dialog, so this is generous; it only ever applies to placeholder source
 * keys, so switching to an old document never migrates).
 */
const SAVE_AS_MTIME_WINDOW_MS = 10 * 60_000;

/** LibreOffice's default title for an unsaved document ("Untitled 1", …). */
const UNTITLED_TITLE_RE = /^untitled\s+\d+$/i;

/** True for conversation keys of unsaved documents (the save-as source). */
function isPlaceholderKey(key: string): boolean {
  return key === UNSAVED_KEY || UNTITLED_TITLE_RE.test(key);
}

// --- adapter selection -----------------------------------------------------------

function adapterFor(module: string): ModuleAdapter {
  if (module === 'writer') return writerAdapter;
  if (module === 'calc') return calcAdapter;
  if (module === 'impress' || module === 'draw') return impressAdapter;
  return genericAdapter;
}

/** Parse one agent reply with the active adapter's action grammar. */
function parseOutcome(adapter: ModuleAdapter, reply: string): ActionOutcome {
  if (adapter.id === 'calc') return parseCalcAction(reply);
  if (adapter.id === 'impress') return parseImpressAction(reply);
  return parseAction(reply);
}

// --- bridge extension install (one-click; touches the REAL profile) ---------------

function registerInstallRoutes(
  app: express.Express,
  options: ServerOptions,
): void {
  const logger = createAppLogger(options.logDir);
  const wrap = createWrap({
    logError: logger.error,
    mapStatus: (err) => (err instanceof BridgeError ? 503 : 500),
  });
  // The persisted agent settings carry the optional `officePath` (the
  // install target of the bridge .oxt — LibreOffice by default, but any
  // UNO-based suite such as Collabora Office or Apache OpenOffice), or a
  // `targetApp` picker id mapped to a standard install location. An
  // explicit officePath wins over the targetApp mapping.
  const agentSettings = createAgentSettings(options.settingsDir);
  const configuredOfficePath = async (): Promise<string | undefined> => {
    const s = await agentSettings.read();
    return s.officePath ? s.officePath : officePathForTargetApp(s.targetApp);
  };

  app.get(
    '/api/bridge/install/preflight',
    wrap(async (_req, res) => {
      if (!options.oxtPath) {
        res.json({ canInstall: false, reason: 'extension package not configured', platform: process.platform });
        return;
      }
      let oxtFound = false;
      try {
        await fs.access(options.oxtPath);
        oxtFound = true;
      } catch {
        oxtFound = false;
      }
      if (!oxtFound) {
        res.json({ canInstall: false, reason: `extension package not found at ${options.oxtPath}`, platform: process.platform });
        return;
      }
      const officePath = await configuredOfficePath();
      const target = officePath ? resolveOfficeTarget(officePath) : null;
      const unopkg = options.unopkgPath !== undefined ? options.unopkgPath : findUnopkg(officePath);
      if (!unopkg) {
        res.json({
          canInstall: false,
          platform: process.platform,
          reason: officePath
            ? `unopkg not found under configured officePath "${officePath}" — is the path correct?`
            : 'unopkg not found — is LibreOffice installed?',
        });
        return;
      }
      const running = options.sofficeProbe ? await options.sofficeProbe() : await sofficeRunning();
      logger.event(
        '[install] preflight',
        `canInstall=true unopkg=${unopkg} vendor=${target?.vendor ?? 'libreoffice'} sofficeRunning=${running}`,
      );
      res.json({
        canInstall: true,
        unopkg,
        officePath: officePath ?? null,
        vendor: target?.vendor ?? 'libreoffice',
        warning: officePath && !target
          ? `officePath "${officePath}" has no program/${path.basename(unopkg)} — falling back to auto-detected unopkg`
          : target && !officeHasBundledPython(target)
            ? 'this office bundles no Python (no program/python[.exe]) — install its Python-UNO bridge '
              + '(Apache OpenOffice: Setup > Modify > Optional Components > Python-UNO bridge; Linux: distro pyuno package), '
              + 'or point officePath at LibreOffice/Collabora Office, which bundle Python'
            : undefined,
        sofficeRunning: running,
        platform: process.platform,
      });
    }),
  );

  // Guided recovery for the 409 above: force-quit the office (background
  // soffice.bin / Quickstarter included) so the install can proceed.
  app.post(
    '/api/bridge/office/quit',
    wrap(async (_req, res) => {
      const quit = options.quitOffice ?? quitOffice;
      const result = await quit();
      logger.event('[office] quit', `killed=${result.killed}`);
      res.json(result);
    }),
  );

  app.post(
    '/api/bridge/install',
    wrap(async (_req, res) => {
      if (!options.oxtPath) throw new Error('Extension install is not configured (missing oxt path).');
      const officePath = await configuredOfficePath();
      const unopkg = options.unopkgPath !== undefined ? options.unopkgPath : findUnopkg(officePath);
      if (!unopkg) throw new Error('unopkg not found — install the office suite first (or set officePath).');
      const running = options.sofficeProbe ? await options.sofficeProbe() : await sofficeRunning();
      if (running) {
        logger.event('[install] refused', 'office application is running (409)');
        res.status(409).json({ error: 'The office application is running. Close it first, then retry.' });
        return;
      }
      const run = options.installBridge ?? installBridge;
      logger.event('[install] start', `unopkg=${unopkg} oxt=${options.oxtPath}`);
      const result = await run(unopkg, options.oxtPath, officePath);
      // Persist the full step log (commands + outputs) for debugging —
      // the panel only sees the summary message.
      logger.event(
        '[install] result',
        `ok=${result.ok} steps=${JSON.stringify(result.steps.map((s) => ({ command: s.command, ok: s.ok, output: s.output.slice(0, 400) })))}`,
      );
      if (!result.ok) {
        res.status(500).json({ error: result.message, steps: result.steps });
        return;
      }
      res.json(result);
    }),
  );
}

// --- selection -----------------------------------------------------------------------

/**
 * Extract the SelectionInfo from an already-fetched `/document` payload
 * (pure — no extra bridge round-trip; the document was read once per
 * step by the caller).
 */
function readSelection(doc: BridgeDocument): SelectionInfo {
  const texts = doc.selection ?? null;
  const text = texts && texts.length > 0 && typeof texts[0] === 'string'
    ? (texts as string[]).join('\n')
    : null;
  // Impress/Draw reuse the bridge's "selection" key with a different
  // payload shape: selected frames as {slide, shape, kind, text}.
  const slidesSelection =
    doc.module === 'impress' || doc.module === 'draw'
      ? ((doc.selection ?? null) as SelectionInfo['slidesSelection'])
      : null;
  return {
    hasSelection: Boolean(doc.calc?.selection || slidesSelection?.length || (text && text.length > 0)),
    text,
    cursorStyle: doc.cursorStyle ?? null,
    calc: doc.calc ?? null,
    slidesSelection,
  };
}

// --- action parsing -----------------------------------------------------------

/** Grammar: [ACTION: name] or [ACTION: name pN], with a ```writer block.
 * The header tolerates tag typos ("[AACTION:", doubled letters) and a
 * missing colon — tagNote reports the auto-correction. The B5 layered
 * resolution and capture extraction live in the core factory. */
const parseTag = createParseActionTag({
  actions: 'read-paragraph|delete-at|rewrite-at|insert-after|insert-top|insert-table|insert-image|add-comment|page-break|rewrite|insert|none|continue',
  targetPattern: '(?:\\s+p(\\d+))?',
});

export function parseAction(reply: string): ActionOutcome {
  const tag = parseTag(reply);
  const action = tag.action as AgentAction;
  const target = tag.target !== null ? Number.parseInt(tag.target, 10) : null;
  const contentActions: AgentAction[] = ['insert', 'insert-top', 'insert-after', 'rewrite', 'rewrite-at', 'insert-table', 'insert-image', 'add-comment'];
  const needsContent = contentActions.includes(action);
  const rawBlock = needsContent ? extractContentBlock(reply) : null;
  return {
    action,
    target,
    address: null,
    block:
      needsContent && action !== 'insert-table' && action !== 'insert-image' && action !== 'add-comment'
        ? (rawBlock !== null ? parseContentBlock(rawBlock) : null)
        : null,
    grid: null,
    table: action === 'insert-table' && rawBlock !== null ? parseTableBlock(rawBlock) : null,
    image: action === 'insert-image' && rawBlock !== null ? parseImageBlock(rawBlock) : null,
    comment:
      action === 'add-comment' && rawBlock !== null
        ? rawBlock
            .replace(/\r\n/g, '\n')
            .split('\n')
            .filter((l) => l.trim() !== '' && !ACTION_TAG_LINE.test(l))
            .join('\n')
            .trim()
        : null,
    tagNote: actionTagNote(tag.rawTag ?? undefined, `[ACTION: ${action}${target !== null ? ` p${target}` : ''}]`),
  };
}

// --- prompt building ------------------------------------------------------------

const CHAT_KNOWLEDGE = [
  'ADDRESSING AND EDITS',
  '- Edits are applied to the LIVE document as tracked changes (the user',
  '  accepts or rejects them in Edit > Track Changes), and each edit is a',
  '  single undo step.',
  '- Pending tracked changes are part of the context: content the user has',
  '  not accepted yet may still appear there. Do not re-delete or re-edit',
  '  content a previous edit already removed; the changes are waiting for',
  '  the user, not lost.',
  '- Content for actions goes in ONE fenced content block; the action',
  '  instructions above name its language (```writer or ```calc).',
].join('\n');

/** Impress/Draw have no change tracking: edits are undo-only. */
const SLIDES_CHAT_KNOWLEDGE = [
  'ADDRESSING AND EDITS',
  '- Edits are applied to the LIVE document. These modules have no change',
  '  tracking: each edit is a single undo step the user can revert with the',
  '  app\u2019s Undo button.',
  '- Content for actions goes in ONE fenced content block; the action',
  '  instructions above name its language (```impress).',
].join('\n');

function chatKnowledge(adapter: ModuleAdapter): string {
  return adapter.id === 'impress' ? SLIDES_CHAT_KNOWLEDGE : CHAT_KNOWLEDGE;
}

export function buildAutoPrompt(
  contextText: string,
  adapter: ModuleAdapter,
  selection: SelectionInfo,
  message: string,
  attachments: Attachment[] = [],
  historyPrefix = '',
): string {
  const parts: string[] = [
    'You are assisting an author writing a document in LibreOffice. Your ' +
      'reply is shown in a chat panel, and you can also write content ' +
      'directly into the live LibreOffice document.',
    '',
    adapter.buildActionInstructions(),
    '',
    chatKnowledge(adapter),
    '',
    contextText,
  ];
  const selBlock = adapter.buildSelectionBlock(selection);
  if (selBlock) parts.push(selBlock);
  if (historyPrefix) parts.push(historyPrefix);
  parts.push('', 'User message:', message);
  parts.push(...buildAttachmentBlock(attachments));
  return parts.join('\n');
}

export function buildContinuationPrompt(
  contextText: string,
  adapter: ModuleAdapter,
  selection: SelectionInfo,
  originalMessage: string,
  completed: string[],
  maxActions = MAX_ACTIONS_PER_MESSAGE,
): string {
  const parts = [
    'You are continuing the SAME user request after one edit was applied ' +
      'to the live LibreOffice document. The document context below is ' +
      'FRESH: paragraph addresses ([pN]) may have shifted because of the edit.',
    '',
    'Original user request:', originalMessage,
    '',
    'Edits already applied (do not repeat them):',
    ...completed.map((entry) => `- ${entry}`),
    '',
    'If the request needs MORE edits, END your reply with exactly one ' +
      'document action tag from the action list on its own last line, and ' +
      'include the content block when the action needs content.',
    'If the request is now complete, reply in prose only and end with [ACTION: none].',
    'If you are not sure whether more edits remain, ask one short question ' +
      'with [ACTION: none] instead of guessing.',
    `The app enforces a safety limit of ${maxActions} document ` +
      'edits per user message; if that limit is reached it stops and tells ' +
      'the user, who can ask you to continue in a follow-up message.',
    '',
    adapter.buildActionInstructions(),
    '',
    chatKnowledge(adapter),
    '',
    contextText,
  ];
  const selBlock = adapter.buildSelectionBlock(selection);
  if (selBlock) parts.push(selBlock);
  return parts.join('\n');
}

/** Replay rendering shared by the history wrapper and the conversation store. */
const LO_REPLAY_OPTIONS = {
  blockPattern: /```(?:writer|calc|impress)[\s\S]*?```/g,
  describeTarget: (m: TurnMeta) =>
    m.target ? ` p${m.target}` : m.address ? ` ${m.address}` : '',
};

export function formatHistoryReplay(turns: Turn[], unseen: number): string {
  return coreFormatHistoryReplay(turns, unseen, LO_REPLAY_OPTIONS);
}

// --- attachments -----------------------------------------------------------------

/** Extensions the app can read as text directly (no converter needed). */
const extractAttachmentText = createAttachmentExtractor({
  extensions: [
    'txt', 'md', 'markdown', 'odt', 'fodt', 'csv', 'tsv', 'json', 'xml',
    'bib', 'log', 'htm', 'html', 'yaml', 'yml', 'py', 'js', 'ts',
  ],
  envVar: 'LO_MARKITDOWN',
});
