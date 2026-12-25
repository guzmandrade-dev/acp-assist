/**
 * Express API + session orchestration for the ONLYOFFICE ACP companion.
 *
 * Same architecture as the LibreOffice app: one session = one editor
 * connection + one ACP agent; every read and write goes through the
 * in-editor plugin bridge (bridge-plugin/), which is deliberately dumb.
 * The transport direction is inverted from LO (AGENTS.md rule 1): the
 * plugin connects OUT to this companion, so the PluginBridge hosts the
 * plugin-facing endpoints on THIS app instead of discovering them.
 *
 * v1 scope: Writer, Spreadsheet (active sheet), and Presentation
 * documents — the plugin detects the editor type and the backend
 * dispatches to the matching module adapter; one active document per
 * session (conversation keyed UNSAVED — the plugin sandbox cannot read
 * the file path).
 *
 * The session lifecycle, shared routes, and the multi-action message
 * loop live in core `createCompanionServer`; this file is the app's
 * `CompanionBackend`.
 */

import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  actionTagNote,
  buildAttachmentBlock,
  contextOmittedNote,
  createAttachmentExtractor,
  createAgentSettings,
  createLogError,
  createParseActionTag,
  createWrap,
  createCompanionServer,
  MAX_ACTIONS_PER_MESSAGE,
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
  type WrapFn,
} from '@acp-assist/core';
import { panelPublicDir, type PanelConfig } from '@acp-assist/panel';
import {
  PluginBridge,
  BridgeError,
  type EditorDocument,
  type WriterDocument,
  type CellDocument,
  type SlideDocument,
} from './bridge/plugin-bridge.js';
import { readPluginVersion } from './bridge/plugin-package.js';
import { writerAdapter, type WriterOutcome } from './modules/writer.js';
import { calcAdapter, parseCalcAction, type CalcOutcome } from './modules/calc.js';
import { impressAdapter, parseImpressAction, type ImpressOutcome } from './modules/impress.js';
import { extractContentBlock, parseContentBlock, parseTableBlock, parseImageBlock, ACTION_TAG_LINE } from './modules/markdown.js';
import { TIMINGS } from './timings.js';

export type {
  AgentSettings,
  Turn,
  TurnMeta,
  AgentRunner,
  Attachment,
} from '@acp-assist/core';

export interface ServerOptions {
  /** The SHARED panel package's public dir (defaults to panelPublicDir()). */
  publicDir?: string;
  /** Per-app asset overrides served BEFORE the shared panel dir. */
  assetsDir?: string;
  /** Panel config injected into the served index.html. */
  panelConfig: PanelConfig;
  historyDir?: string;
  attachmentsDir?: string;
  logDir?: string;
  settingsDir?: string;
  /** API bearer token. Generated at boot when absent. */
  apiToken?: string;
  /** Idle-session GC; see createCompanionServer. */
  sessionIdleMs?: number;
  /** Test hook: inject a fake plugin bridge instead of the real one. */
  pluginBridge?: PluginBridge;
  /** The bundled acp-bridge.plugin for the panel's "Download bridge"
   * flow (packaged: resources/acp-bridge.plugin; dev: the repo copy). */
  pluginPath?: string;
}

/** The app's parsed action: whichever module's vocabulary the reply used. */
export type OoOutcome = WriterOutcome | CalcOutcome | ImpressOutcome;

/** The module an editor maps to (writer/calc/impress adapters). */
export type OoModule = 'writer' | 'calc' | 'impress';

/** One step's data: ONE plugin `context` read serves the whole step. */
interface OoStepData {
  doc: EditorDocument;
  module: OoModule;
  contextText: string;
  selection: { hasSelection: boolean; text: string | null };
}

export function createServer(options: ServerOptions & {
  /** Test hook: inject a fake agent process instead of spawning one. */
  agentFactory?: (settings: AgentSettings) => AgentRunner;
}) {
  const bridge = options.pluginBridge ?? new PluginBridge();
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
    backend: createOoBackend(bridge, options),
    agentFactory: options.agentFactory,
    // The plugin's long-poll endpoints sit BEFORE the auth guard: the
    // in-editor plugin is a file:// iframe with no secret delivery
    // channel, so it cannot hold the bearer token (v1 trade-off; the
    // server binds 127.0.0.1 only — see the core option's comment).
    preAuthRoutes: (expressApp) => bridge.register(expressApp),
    extraRoutes: (expressApp, { wrap }) => registerPluginRoutes(expressApp, wrap, options, bridge),
  });
  return app;
}

// --- "Download bridge" routes (manual .plugin install/update path) -----------

/** Install instructions for the panel's post-download dialog (ONLYOFFICE). */
export const PLUGIN_INSTALL_INSTRUCTIONS: readonly string[] = [
  'In ONLYOFFICE Desktop Editors open the Plugins tab → Plugin Manager → "Install plugin manually" and pick the downloaded acp-bridge.plugin. The same plugin GUID replaces the old version — no editor restart needed.',
  'Reopen the "ACP Assist Bridge" plugin from the Plugins tab so it reconnects. If it looks connected but this panel disagrees, press Reconnect inside the plugin.',
  'Keep the plugin tab open while chatting. For beta versions, download the .plugin asset from the release page instead of this bundled file.',
];

/** Optional renderer-localization metadata; the string array above remains the API contract. */
interface InstructionMessage {
  messageId: string;
  message: string;
  values: Record<string, string>;
}

const PLUGIN_INSTALL_MESSAGES: InstructionMessage[] = [
  { messageId: 'install.pluginStep1', message: PLUGIN_INSTALL_INSTRUCTIONS[0]!, values: {} },
  { messageId: 'install.pluginStep2', message: PLUGIN_INSTALL_INSTRUCTIONS[1]!, values: {} },
  { messageId: 'install.pluginStep3', message: PLUGIN_INSTALL_INSTRUCTIONS[2]!, values: {} },
];

function formatInstruction({ message, values }: InstructionMessage): string {
  return message.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

/** The bridge plugin's GUID folder name inside an editor's sdkjs-plugins dir. */
export const BRIDGE_PLUGIN_GUID_DIR = '{7E2F9A41-6B3C-4D58-9E7A-1F4B8C6D2E39}';

/**
 * Best-effort detection of Euro-Office's install-tree sdkjs-plugins dir
 * (the ONLY place its 9.3.x desktop build loads plugins from). The release
 * does NOT ship that folder (Euro-Office/DesktopEditors#128 — it must be
 * created with admin rights), so detection anchors on the install root's
 * `editors/web-apps` marker and returns the sdkjs-plugins path to create.
 * Returns null when Euro-Office is not found at a standard spot.
 */
export async function detectEuroOfficePluginsDir(): Promise<string | null> {
  const roots: string[] = [];
  if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES ?? 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    for (const root of ['Euro-Office', 'Nextcloud Office']) {
      roots.push(path.join(pf, root, 'DesktopEditors'));
      roots.push(path.join(pf86, root, 'DesktopEditors'));
    }
  } else if (process.platform === 'darwin') {
    roots.push('/Applications/Euro-Office.app/Contents');
    roots.push('/Applications/Nextcloud Office.app/Contents');
  } else {
    roots.push('/opt/euro-office/DesktopEditors');
    roots.push('/opt/euro-office');
    roots.push('/usr/lib/euro-office');
  }
  for (const root of roots) {
    try {
      const marker = path.join(root, 'editors', 'web-apps');
      if (await fs.stat(marker).then(() => true).catch(() => false)) {
        return path.join(root, 'editors', 'sdkjs-plugins');
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Install instructions when the panel's target-app picker is set to
 * Euro-Office: its desktop build (9.3.x) loads plugins ONLY from the
 * install-tree editors/sdkjs-plugins/ (per-user sdkjs-plugins is ignored,
 * Euro-Office/DesktopEditors#128), so there is no Plugin Manager upload —
 * the .plugin (a zip) must be extracted into the install tree with admin
 * rights, and the Plugins tab appears after a full editor restart.
 * The target path is the detected install-tree dir when found, else
 * per-platform examples.
 */
function euroOfficeInstallMessages(pluginsDir: string | null): InstructionMessage[] {
  const target = pluginsDir
    ? `${path.join(pluginsDir, BRIDGE_PLUGIN_GUID_DIR)} (on this machine)`
    : `the editors/sdkjs-plugins/ folder of your Euro-Office install — e.g. C:\\Program Files\\Euro-Office\\DesktopEditors\\editors\\sdkjs-plugins\\${BRIDGE_PLUGIN_GUID_DIR} on Windows, /opt/euro-office/DesktopEditors/editors/sdkjs-plugins/${BRIDGE_PLUGIN_GUID_DIR} on Linux — folder name ${BRIDGE_PLUGIN_GUID_DIR}`;
  return [
    {
      messageId: 'install.euroOfficeStep1',
      message: 'Extract the downloaded acp-bridge.plugin (it is a plain zip) and copy the extracted folder to {target}. Writing there needs admin/root rights. Euro-Office 9.3.x loads plugins only from this install tree (per-user sdkjs-plugins is ignored, Euro-Office/DesktopEditors#128), so there is no Plugin Manager upload.',
      values: { target },
    },
    {
      messageId: 'install.euroOfficeStep2',
      message: 'Fully restart Euro-Office — the Plugins tab appears only once a plugin is present in the install tree. Open the "ACP Assist Bridge" plugin from the Plugins tab so it connects (the bridge also auto-starts with the editor).',
      values: {},
    },
    {
      messageId: 'install.euroOfficeStep3',
      message: 'Keep the plugin tab open while chatting. The bundled .plugin is self-contained (the sdkjs loader shim is vendored under v1/), so no download from onlyoffice.github.io is needed.',
      values: {},
    },
  ];
}

export function euroOfficeInstallInstructions(pluginsDir: string | null): string[] {
  return euroOfficeInstallMessages(pluginsDir).map(formatInstruction);
}

function registerPluginRoutes(
  app: express.Express,
  wrap: WrapFn,
  options: ServerOptions,
  bridge: PluginBridge,
): void {
  app.get(
    '/api/bridge/plugin',
    wrap(async (_req, res) => {
      const pluginPath = options.pluginPath ?? null;
      let available = false;
      let version: string | null = null;
      if (pluginPath) {
        version = await readPluginVersion(pluginPath);
        available = version !== null || (await fs.stat(pluginPath).then(() => true).catch(() => false));
      }
      const hello = bridge.connectedHello;
      const connectedVersion = hello?.version ?? null;
      // The post-download steps depend on the target app picked in the
      // panel's target-app picker (persisted as the targetApp setting).
      const agentSettings = createAgentSettings(options.settingsDir);
      const targetApp = (await agentSettings.read()).targetApp;
      const instructionMessages = targetApp === 'euro-office'
        ? euroOfficeInstallMessages(await detectEuroOfficePluginsDir())
        : PLUGIN_INSTALL_MESSAGES;
      res.json({
        available,
        path: pluginPath,
        version,
        connected: bridge.isConnected(),
        connectedVersion,
        targetApp: targetApp ?? null,
        // Only claim an update when both versions are known and differ.
        updateNeeded: available && version !== null && connectedVersion !== null && version !== connectedVersion,
        // Keep the original string array for existing clients; the optional
        // descriptors let the panel translate the same instructions.
        instructions: instructionMessages.map(formatInstruction),
        instructionMessages,
      });
    }),
  );

  app.get(
    '/api/bridge/plugin/download',
    wrap(async (_req, res) => {
      const pluginPath = options.pluginPath;
      if (!pluginPath) throw new Error('Bridge plugin package is not configured on this app.');
      try {
        await fs.access(pluginPath);
      } catch {
        res.status(404).json({ error: `bridge plugin not found at ${pluginPath}` });
        return;
      }
      const version = await readPluginVersion(pluginPath);
      if (version) res.setHeader('X-ACP-Plugin-Version', version);
      res.download(path.resolve(pluginPath), 'acp-bridge.plugin');
    }),
  );
}

/** The ONLYOFFICE backend: plugin bridge + the per-module adapters. */
function createOoBackend(
  bridge: PluginBridge,
  options: ServerOptions,
): CompanionBackend<Record<string, never>, OoOutcome> {
  const logError = createLogError(options.logDir);
  void logError; // reserved for future app-level error logging

  return {
    acp: { appName: 'onlyoffice-acp-assist', writerName: 'ONLYOFFICE' },
    mapStatus: (err) => (err instanceof BridgeError ? 503 : 500),
    promptTimeoutMs: TIMINGS.promptTimeoutMs,
    replayOptions: OO_REPLAY_OPTIONS,

    async createSessionState() {
      return {};
    },

    conversationKey() {
      // v1: one active document; the plugin sandbox cannot read the
      // file path, so history lives under the shared UNSAVED key.
      return UNSAVED_KEY;
    },

    async statusSummary() {
      return { bridgeAvailable: bridge.isConnected() };
    },

    async documents() {
      return { active: UNSAVED_KEY, documents: [] };
    },

    async switchDocument() {
      // v1: a single document per session; switching is a no-op.
      return { active: UNSAVED_KEY, documents: [] };
    },

    async selection() {
      const sel = await bridge.op<{ selectionType: string; selectedText: string }>('selection');
      const text = sel.selectedText.trim() ? sel.selectedText.replace(/\r+/g, '') : null;
      const words = text ? text.trim().split(/\s+/).length : 0;
      return {
        hasSelection: sel.selectionType === 'text' && text !== null,
        text,
        stats: [words],
      };
    },

    async undo() {
      try {
        const r = await bridge.op<{ undone?: boolean; reason?: string; error?: string }>('undo');
        if (r.undone) return { ok: true };
        // The plugin's undo probe failed (no API route in this editor
        // version): degrade to the always-works manual hint.
        return {
          ok: false,
          reason: 'Undo is not available — use Ctrl+Z in ONLYOFFICE (each edit is one undo step).',
        };
      } catch (e) {
        return {
          ok: false,
          reason:
            e instanceof BridgeError && !bridge.isConnected()
              ? 'editor not connected'
              : 'Undo is not available — use Ctrl+Z in ONLYOFFICE (each edit is one undo step).',
        };
      }
    },

    async sessionInfo(session, opts) {
      let outline = '';
      if (opts.outline && bridge.isConnected()) {
        try {
          const doc = await bridge.op<EditorDocument>('context');
          if (doc.editor === 'word') {
            outline = doc.texts
              .map((text, i) => `[p${i + 1}] ${text}`)
              .join('\n');
          } else if (doc.editor === 'cell') {
            outline = calcAdapter.renderOutline(doc);
          } else if (doc.editor === 'slide') {
            outline = impressAdapter.renderOutline(doc);
          }
        } catch {
          /* plugin between polls; report what we have */
        }
      }
      const conversation: Turn[] = session.conversations.get(UNSAVED_KEY) ?? [];
      return {
        sessionId: session.id,
        documentPath: UNSAVED_KEY,
        documents: [],
        layout: null,
        outline,
        conversation,
      };
    },

    async readStep(_session): Promise<ReadStepResult<OoStepData>> {
      const doc = await bridge.op<EditorDocument>('context');
      // Validate the plugin payload before the adapters touch it — a
      // malformed read (e.g. a PDF viewer tab, no document API) used to
      // surface as an opaque TypeError ("reading 'texts'") deep in an
      // adapter; refuse with a clear message instead (live-seen 2026-11-07).
      if (!doc || typeof doc.editor !== 'string') {
        return {
          blocked: {
            status: 400,
            body: {
              error:
                'The bridge plugin returned no document context — is the active ONLYOFFICE tab an ' +
                'editable document (a PDF viewer tab has no document API)? Switch to a document tab and retry.',
            },
          },
        };
      }
      if (doc.editor === 'word' && !Array.isArray(doc.texts)) {
        return {
          blocked: {
            status: 400,
            body: { error: 'The plugin returned a Writer context without paragraph texts (the read failed inside the editor). Retry the message.' },
          },
        };
      }
      const selection = { hasSelection: false, text: null as string | null };
      let module: OoModule;
      let contextText: string;
      switch (doc.editor) {
        case 'word': {
          module = 'writer';
          const sel = doc.selection;
          if (sel.selectionType === 'text' && sel.selectedText.trim().length > 0) {
            selection.hasSelection = true;
            selection.text = sel.selectedText.trim().replace(/\r+/g, '');
          }
          contextText = writerAdapter.buildContextBlock(doc, doc.styles);
          break;
        }
        case 'cell': {
          module = 'calc';
          // The selection grid is already part of the calc context block.
          contextText = calcAdapter.buildContextBlock(doc);
          break;
        }
        case 'slide': {
          module = 'impress';
          if (doc.selectionText && doc.selectionText.trim().length > 0) {
            selection.hasSelection = true;
            selection.text = doc.selectionText.trim().replace(/\r+/g, '');
          }
          contextText = impressAdapter.buildContextBlock(doc);
          break;
        }
        default:
          return {
            blocked: {
              status: 400,
              body: {
                error:
                  `This version supports Writer, Spreadsheet, and Presentation ` +
                  `documents; the active editor is "${(doc as { editor: string }).editor}".`,
              },
            },
          };
      }
      return { data: { doc, module, contextText, selection } };
    },

    // The context block (outline or full body) is the big re-sendable part
    // of the prompt; the core loop hashes it and omits it while the
    // document is unchanged.
    contextBlock(stepData) {
      return (stepData as OoStepData).contextText ?? null;
    },

    async buildAutoPrompt(_session, stepData, message, attachments, historyPrefix, _maxActions, opts) {
      const s = stepData as OoStepData;
      const contextText = opts?.contextOmitted
        ? contextOmittedNote(`the active ONLYOFFICE ${s.module} document`)
        : s.contextText;
      return buildAutoPrompt(contextText, s.selection, message, attachments, historyPrefix, s.module);
    },

    async buildContinuationPrompt(_session, stepData, originalMessage, completed, maxActions) {
      const s = stepData as OoStepData;
      return buildContinuationPrompt(s.contextText, s.selection, originalMessage, completed, s.module, maxActions);
    },

    parseAction(_session, reply, stepData): OoOutcome {
      const module = (stepData as OoStepData | undefined)?.module;
      switch (module) {
        case 'calc':
          return parseCalcAction(reply);
        case 'impress':
          return parseImpressAction(reply);
        default:
          return parseAction(reply);
      }
    },

    async applyAction(_session, outcome, stepData): Promise<AppliedResult> {
      const s = stepData as OoStepData;
      let description: string;
      switch (outcome.module) {
        case 'calc':
          description = await calcAdapter.applyAction(bridge, s.doc as CellDocument, outcome);
          break;
        case 'impress':
          description = await impressAdapter.applyAction(bridge, s.doc as SlideDocument, outcome);
          break;
        default:
          description = await writerAdapter.applyAction(
            bridge,
            s.doc as WriterDocument,
            s.selection.hasSelection,
            outcome,
          );
          break;
      }
      return { ok: true, description, target: outcome.target };
    },

    frame(_session, ctx) {
      const outcome = ctx.outcome;
      const step = ctx.step;
      const stepField = step > 1 ? { step } : {};
      const target = outcome.module === 'impress' && outcome.target !== null
        ? `s${outcome.target}`
        : outcome.target;
      switch (ctx.kind) {
        case 'none':
          return {
            action: 'none',
            ...(outcome.tagNote ? { tagNote: outcome.tagNote } : {}),
            ...stepField,
          };
        case 'applied':
          return {
            applied: outcome.action,
            target,
            address: outcome.module === 'calc' ? outcome.address : undefined,
            module: outcome.module,
            ...(outcome.tagNote ? { tagNote: outcome.tagNote } : {}),
            ...stepField,
          };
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

    metaExtras(_session, outcome) {
      return {
        module: outcome.module,
        ...(outcome.module === 'calc' ? { address: outcome.address } : {}),
      };
    },

    watchEvents(_session, push) {
      return bridge.onEvent(push);
    },
  };
}

export function notConnectedError() {
  return new BridgeError(
    'ONLYOFFICE editor not connected. The bridge starts automatically when the ' +
      'editor opens — if it is not running, open the ACP Assist Bridge plugin from ' +
      'the editor\u2019s Plugins tab (or re-enable auto-start in the plugin panel / ' +
      'the editor\u2019s Background Plugins list).',
  );
}

// --- action parsing -----------------------------------------------------------

/** Writer grammar: [ACTION: name] or [ACTION: name pN] + ```writer block. */
const parseTag = createParseActionTag({
  actions: 'delete-at|rewrite-at|insert-after|insert-top|insert-table|insert-image|add-comment|page-break|rewrite|insert|none|continue',
  targetPattern: '(?:\\s+p(\\d+))?',
});

export function parseAction(reply: string): WriterOutcome {
  const tag = parseTag(reply);
  const action = tag.action as WriterOutcome['action'];
  const target = tag.target !== null ? Number.parseInt(tag.target, 10) : null;
  const contentActions: string[] = ['insert', 'insert-top', 'insert-after', 'rewrite', 'rewrite-at', 'insert-table', 'insert-image', 'add-comment'];
  const needsContent = contentActions.includes(action);
  const rawBlock = needsContent ? extractContentBlock(reply) : null;
  return {
    module: 'writer' as const,
    action,
    target,
    block:
      needsContent && action !== 'insert-table' && action !== 'insert-image' && action !== 'add-comment'
        ? (rawBlock !== null ? parseContentBlock(rawBlock) : null)
        : null,
    table: action === 'insert-table' && rawBlock !== null ? parseTableBlock(rawBlock) : null,
    image: action === 'insert-image' && rawBlock !== null ? parseImageBlock(rawBlock) : null,
    comment:
      action === 'add-comment' && rawBlock !== null
        ? rawBlock.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '' && !ACTION_TAG_LINE.test(l)).join('\n').trim()
        : null,
    tagNote: actionTagNote(tag.rawTag ?? undefined, `[ACTION: ${action}${target !== null ? ` p${target}` : ''}]`),
  };
}

// --- prompt building ------------------------------------------------------------

const MODULE_FENCE: Record<OoModule, string> = {
  writer: '```writer',
  calc: '```calc',
  impress: '```impress',
};

/** Per-module chat knowledge: undo semantics + the content fence. */
function moduleKnowledge(module: OoModule): string {
  return [
    'ADDRESSING AND EDITS',
    '- Edits are applied to the LIVE document. ONLYOFFICE has no',
    '  change tracking: each edit is a single undo step the user can revert',
    '  with Ctrl+Z in the editor.',
    `- Content for actions goes in ONE fenced content block: ${MODULE_FENCE[module]}.`,
  ].join('\n');
}

/** Per-module line about what shifts between steps of one message. */
function freshAddressesLine(module: OoModule): string {
  switch (module) {
    case 'calc':
      return 'cell addresses and the selection may have changed because of the edit.';
    case 'impress':
      return 'slide numbers ([sN]) may have shifted because of the edit.';
    default:
      return 'paragraph addresses ([pN]) may have shifted because of the edit.';
  }
}

/** The action instructions block for the step's module. */
function actionInstructionsFor(module: OoModule): string {
  switch (module) {
    case 'calc':
      return calcAdapter.buildActionInstructions();
    case 'impress':
      return impressAdapter.buildActionInstructions();
    default:
      return writerAdapter.buildActionInstructions();
  }
}

export function buildAutoPrompt(
  contextText: string,
  selection: { hasSelection: boolean; text: string | null },
  message: string,
  attachments: Attachment[] = [],
  historyPrefix = '',
  module: OoModule = 'writer',
): string {
  const parts: string[] = [
    'You are assisting an author working in ONLYOFFICE. Your ' +
      'reply is shown in a chat panel, and you can also write content ' +
      'directly into the live ONLYOFFICE document.',
    '',
    actionInstructionsFor(module),
    '',
    moduleKnowledge(module),
    '',
    contextText,
  ];
  if (selection.hasSelection && selection.text) {
    parts.push(
      '',
      'Current selection (the user may ask you to rewrite it):',
      '```text',
      selection.text,
      '```',
    );
  }
  if (historyPrefix) parts.push(historyPrefix);
  parts.push('', 'User message:', message);
  parts.push(...buildAttachmentBlock(attachments));
  return parts.join('\n');
}

export function buildContinuationPrompt(
  contextText: string,
  selection: { hasSelection: boolean; text: string | null },
  originalMessage: string,
  completed: string[],
  module: OoModule = 'writer',
  maxActions = MAX_ACTIONS_PER_MESSAGE,
): string {
  const parts = [
    'You are continuing the SAME user request after one edit was applied ' +
      'to the live ONLYOFFICE document. The document context below is ' +
      `FRESH: ${freshAddressesLine(module)}`,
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
    actionInstructionsFor(module),
    '',
    moduleKnowledge(module),
    '',
    contextText,
  ];
  if (selection.hasSelection && selection.text) {
    parts.push(
      '',
      'Current selection (the user may ask you to rewrite it):',
      '```text',
      selection.text,
      '```',
    );
  }
  return parts.join('\n');
}

/** Replay rendering shared by the history wrapper and the conversation store. */
export const OO_REPLAY_OPTIONS = {
  blockPattern: /```(?:writer|calc|impress)[\s\S]*?```/g,
  describeTarget: (m: TurnMeta) =>
    m.module === 'impress' && m.target ? ` s${m.target}` : m.target ? ` p${m.target}` : m.address ? ` ${m.address}` : '',
};

export function formatHistoryReplay(turns: Turn[], unseen: number): string {
  return coreFormatHistoryReplay(turns, unseen, OO_REPLAY_OPTIONS);
}

// --- attachments -----------------------------------------------------------------

/** Extensions the app can read as text directly (no converter needed). */
const extractAttachmentText = createAttachmentExtractor({
  extensions: [
    'txt', 'md', 'markdown', 'docx', 'xlsx', 'pptx', 'csv', 'tsv', 'json',
    'xml', 'bib', 'log', 'htm', 'html', 'yaml', 'yml', 'py', 'js', 'ts',
  ],
  envVar: 'OO_MARKITDOWN',
});