/**
 * Unified Escribidore server: ONE Express host running the LyX,
 * LibreOffice, ONLYOFFICE, and PDF-review backends side by side, with one
 * app active in the panel at a time.
 *
 * Routing: the panel is served at /?app=<id> and the boot script carries
 * an APP-SCOPED bearer token ("<app>:<raw>"), so every /api request is
 * dispatched to the matching sub-server, which re-checks the raw token
 * with its own auth guard. The ONLYOFFICE in-editor plugin's /bridge/*
 * long-polls carry no token (file:// iframe, no secret delivery channel)
 * and always route to the ONLYOFFICE sub-server; the server binds
 * 127.0.0.1 only.
 *
 * Isolation: each sub-server keeps its own sessions and its own history
 * directory (history/<app>), so switching apps never cross-seeds
 * document conversations; agent settings are shared (userData root).
 */

import fsSync from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  createServer as createLyxServer,
  type AgentRunner,
  type AgentSettings,
} from 'lyx-acp-assist/dist/server.js';
import { createNativeClipboard } from 'lyx-acp-assist/dist/clipboard/native-clipboard.js';
import { PANEL_CONFIG as LYX_PANEL_CONFIG } from 'lyx-acp-assist/dist/panel-config.js';
import type { LyxServerClient } from 'lyx-acp-assist/dist/lyxserver/client.js';
import {
  createServer as createLoServer,
} from 'libreoffice-acp-assist/dist/server.js';
import { PANEL_CONFIG as LO_PANEL_CONFIG } from 'libreoffice-acp-assist/dist/panel-config.js';
import type { BridgeClient } from 'libreoffice-acp-assist/dist/bridge/client.js';
import {
  createServer as createOoServer,
} from 'onlyoffice-acp-assist/dist/server.js';
import { PANEL_CONFIG as OO_PANEL_CONFIG } from 'onlyoffice-acp-assist/dist/panel-config.js';
import type { PluginBridge } from 'onlyoffice-acp-assist/dist/bridge/plugin-bridge.js';
import {
  createCompanionServer,
  createLoopbackGuard,
  createAttachmentExtractor,
  createPdfBackend,
  createPdfExtraRoutes,
  PDF_PANEL_CONFIG,
  type PdfBackendState,
} from '@acp-assist/core';
import {
  createPanelBootScript,
  createPanelIndexHandler,
  panelPublicDir,
  type PanelConfig,
} from '@acp-assist/panel';

export type UnifiedAppId = 'lyx' | 'libreoffice' | 'onlyoffice' | 'pdf';

/** The bundled editor apps + the PDF-review mode, in switcher order. */
const APP_DEFS: { id: UnifiedAppId; label: string; labelId?: string }[] = [
  { id: 'libreoffice', label: 'LibreOffice' },
  { id: 'lyx', label: 'LyX' },
  { id: 'onlyoffice', label: 'ONLYOFFICE' },
  { id: 'pdf', label: 'PDF Review', labelId: 'panel.switcher.pdf' },
];

const DEFAULT_APP: UnifiedAppId = 'libreoffice';

/** Valid app ids, exported for launch-flag validation (electron/app-arg.ts). */
export const UNIFIED_APP_IDS: readonly UnifiedAppId[] = APP_DEFS.map((d) => d.id);

interface SubApp {
  id: UnifiedAppId;
  config: PanelConfig;
  server: express.Express;
}

export interface UnifiedServerOptions {
  /** The SHARED panel package's public dir (defaults to panelPublicDir()). */
  publicDir?: string;
  /** Per-app asset overrides served BEFORE the shared panel dir (logo.svg). */
  assetsDir?: string;
  /** Root userData dir; per-app history lives in <historyDir>/<app>. */
  userDataDir: string;
  historyDir?: string;
  attachmentsDir?: string;
  logDir?: string;
  /** LibreOffice bridge .oxt for the one-click install flow. */
  oxtPath?: string;
  /** ONLYOFFICE bridge .plugin for the panel's "Download bridge" flow. */
  pluginPath?: string;
  /** Idle-session GC; see createCompanionServer. */
  sessionIdleMs?: number;
  /** Test hook: fixed per-app bearer tokens. */
  apiTokens?: Partial<Record<UnifiedAppId, string>>;
  /** Test hook: inject a fake agent process into every sub-server. */
  agentFactory?: (settings: AgentSettings) => AgentRunner;
  /** Test hook: inject a fake LyXServerClient. */
  lyxFactory?: () => LyxServerClient;
  /** Test hook: inject a fake LibreOffice bridge client. */
  bridgeFactory?: () => BridgeClient;
  /** Test hook: inject a fake ONLYOFFICE plugin bridge. */
  pluginBridge?: PluginBridge;
  /**
   * The unified app's own version (from its package.json), injected into
   * every sub-app's panel config so the settings popover can show it and
   * offer the update check. Overrides any per-app config version.
   */
  version?: string;
  /**
   * Resolved UI locale (BCP-47) injected into every sub-app's panel config so
   * the renderer uses the same locale as the Node main process. Absent in
   * hosts that don't resolve one — the renderer then falls back to
   * navigator.language.
   */
  locale?: string;
}

export function createServer(options: UnifiedServerOptions): express.Express {
  const publicDir = options.publicDir ?? panelPublicDir();
  const userDataDir = options.userDataDir;
  const historyRoot = options.historyDir ?? path.join(userDataDir, 'history');

  const subs = new Map<UnifiedAppId, SubApp>();
  const add = (id: UnifiedAppId, config: PanelConfig, server: express.Express): void => {
    subs.set(id, {
      id,
      config: {
        ...config,
        appId: id,
        switcher: { current: id, apps: APP_DEFS },
        // The release version is the UNIFIED app's, not a sub-app's.
        ...(options.version ? { version: options.version } : {}),
        ...(options.locale ? { locale: options.locale } : {}),
      },
      server,
    });
  };

  add(
    'libreoffice',
    LO_PANEL_CONFIG,
    createLoServer({
      panelConfig: LO_PANEL_CONFIG,
      historyDir: path.join(historyRoot, 'libreoffice'),
      attachmentsDir: options.attachmentsDir,
      logDir: options.logDir,
      // Shared agent settings: one agent command for all editor apps.
      settingsDir: userDataDir,
      oxtPath: options.oxtPath,
      sessionIdleMs: options.sessionIdleMs,
      apiToken: options.apiTokens?.libreoffice,
      agentFactory: options.agentFactory,
      bridgeFactory: options.bridgeFactory,
    }),
  );
  add(
    'lyx',
    LYX_PANEL_CONFIG,
    createLyxServer({
      panelConfig: LYX_PANEL_CONFIG,
      clipboard: createNativeClipboard({
        settingsFile: path.join(userDataDir, 'agent-settings.json'),
      }),
      historyDir: path.join(historyRoot, 'lyx'),
      attachmentsDir: options.attachmentsDir,
      logDir: options.logDir,
      settingsDir: userDataDir,
      sessionIdleMs: options.sessionIdleMs,
      apiToken: options.apiTokens?.lyx,
      agentFactory: options.agentFactory,
      lyxFactory: options.lyxFactory,
    }),
  );
  add(
    'onlyoffice',
    OO_PANEL_CONFIG,
    createOoServer({
      panelConfig: OO_PANEL_CONFIG,
      historyDir: path.join(historyRoot, 'onlyoffice'),
      attachmentsDir: options.attachmentsDir,
      logDir: options.logDir,
      settingsDir: userDataDir,
      sessionIdleMs: options.sessionIdleMs,
      apiToken: options.apiTokens?.onlyoffice,
      agentFactory: options.agentFactory,
      pluginBridge: options.pluginBridge,
      pluginPath: options.pluginPath,
    }),
  );
  // PDF-review mode: prose-only chat about a read-only PDF, keyed by the
  // PDF path, plus the structured /review route and the external-viewer
  // open/jump routes from core.
  add(
    'pdf',
    PDF_PANEL_CONFIG,
    createCompanionServer<PdfBackendState>({
      panelConfig: PDF_PANEL_CONFIG,
      historyDir: path.join(historyRoot, 'pdf'),
      attachmentsDir: options.attachmentsDir,
      logDir: options.logDir,
      settingsDir: userDataDir,
      sessionIdleMs: options.sessionIdleMs,
      apiToken: options.apiTokens?.pdf,
      agentFactory: options.agentFactory,
      extractText: createAttachmentExtractor({
        extensions: ['txt', 'md', 'tex', 'bib', 'csv', 'json'],
      }),
      backend: createPdfBackend(),
      extraRoutes: createPdfExtraRoutes(),
    }),
  );

  // --- root host -----------------------------------------------------------

  const root = express();

  const scopedToken = (sub: SubApp): string =>
    `${sub.id}:${sub.server.locals.apiToken as string}`;

  const indexHandlers = new Map<UnifiedAppId, express.RequestHandler>();
  const bootHandlers = new Map<UnifiedAppId, express.RequestHandler>();
  for (const sub of subs.values()) {
    const token = scopedToken(sub);
    indexHandlers.set(sub.id, createPanelIndexHandler(publicDir, { token, config: sub.config }));
    bootHandlers.set(sub.id, createPanelBootScript({ token, config: sub.config }));
  }

  // The discovery record is read by the LibreOffice sidebar, which probes
  // /api/status — expose the app-scoped LibreOffice token for it.
  const loSub = subs.get('libreoffice');
  if (loSub) root.locals.apiToken = scopedToken(loSub);

  /** Last app the user had open (persisted across launches; re-read per
   * page load so a switch within this run is honored immediately). */
  const activeAppFile = path.join(userDataDir, 'active-app.json');
  const readDefaultApp = (): UnifiedAppId => {
    try {
      const saved = JSON.parse(fsSync.readFileSync(activeAppFile, 'utf8')) as { app?: string };
      if (saved.app && subs.has(saved.app as UnifiedAppId)) return saved.app as UnifiedAppId;
    } catch {
      /* first run */
    }
    return DEFAULT_APP;
  };
  /**
   * Serialized, atomic writer for active-app.json. Concurrent page loads
   * must not interleave writeFile calls on the same path — that race
   * garbled the file into e.g. '{"app":"lyx"}ffice"}' (seen in tests) —
   * and readers must never see a half-written file, so each write goes to
   * a temp file that is then renamed over the target (atomic on Windows,
   * macOS and Linux). The queue keeps one write in flight at a time.
   */
  let activeAppWrite: Promise<void> = Promise.resolve();
  const persistActiveApp = (id: UnifiedAppId): void => {
    activeAppWrite = activeAppWrite
      .then(() =>
        fsSync.promises
          .mkdir(userDataDir, { recursive: true })
          .then(() => {
            const tmpFile = `${activeAppFile}.${process.pid}.tmp`;
            return fsSync.promises
              .writeFile(tmpFile, JSON.stringify({ app: id }), 'utf8')
              .then(() => fsSync.promises.rename(tmpFile, activeAppFile));
          }),
      )
      .catch(() => undefined);
  };

  const requestedApp = (req: express.Request): UnifiedAppId | null => {
    const q = req.query['app'];
    if (typeof q === 'string' && subs.has(q as UnifiedAppId)) return q as UnifiedAppId;
    return null;
  };

  const loopbackGuard = createLoopbackGuard();
  root.get('/', loopbackGuard, (req, res, next) => {
    const id = requestedApp(req) ?? readDefaultApp();
    persistActiveApp(id);
    indexHandlers.get(id)?.(req, res, next);
  });

  root.get('/panel-boot.js', loopbackGuard, (req, res, next) => {
    const id = requestedApp(req);
    if (!id) {
      res.status(400).json({ error: 'app query parameter required' });
      return;
    }
    bootHandlers.get(id)?.(req, res, next);
  });

  if (options.assetsDir) {
    root.use(express.static(options.assetsDir, { maxAge: 0, etag: false, lastModified: false }));
  }
  root.use(express.static(publicDir, { maxAge: 0, etag: false, lastModified: false }));

  // Dispatch everything else to a sub-server. /bridge/* always goes to
  // ONLYOFFICE (the in-editor plugin has no token); /api/* goes to the
  // app encoded in the scoped bearer token, after re-checking the raw
  // token and stripping the prefix for the sub-server's own guard.
  root.use((req, res, next) => {
    if (req.path.startsWith('/bridge/')) {
      subs.get('onlyoffice')?.server(req, res, next);
      return;
    }
    const match = /^Bearer ([a-z]+):(.+)$/.exec(String(req.headers.authorization ?? ''));
    const sub = match ? subs.get(match[1] as UnifiedAppId) : undefined;
    if (!sub || match?.[2] !== (sub.server.locals.apiToken as string)) {
      res.status(401).json({ error: 'unauthorized: API bearer token required' });
      return;
    }
    req.headers.authorization = `Bearer ${match[2]}`;
    sub.server(req, res, next);
  });

  return root;
}
