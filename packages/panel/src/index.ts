/**
 * Shared panel assets + config. The two companion apps'
 * panels were ~85% identical; the shared `public/` here is served by
 * express.static exactly like the per-app copies were, parameterized by
 * a small config injected same-origin into index.html together with the
 * API bearer token — no bundler, no extra fetch, synchronous boot.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type express from 'express';

/**
 * Everything app-specific about the panel. The shared app.js reads it
 * from `window.__ACP_PANEL_CONFIG__` at boot.
 */
export interface PanelConfig {
  /** User-facing editor name ('LyX' | 'LibreOffice'). */
  appName: string;
  /** Empty-state / window title. */
  appTitle: string;
  /** Fenced content-block language(s) the agent writes ('lyx' or
   * '(?:writer|calc|impress)'). */
  fenceRe: string;
  /** /api/status field reporting the editor connection. */
  statusKey: string;
  /** Status line text when the editor is unreachable (English fallback). */
  statusMissing: string;
  /** Explicit catalog id for statusMissing; lets the renderer localize config text. */
  statusMissingId?: string;
  /** Cursor context word: 'layout' (LyX) | 'style' (LibreOffice). */
  cursorTerm: string;
  /** Explicit catalog id for the cursor context word. */
  cursorTermId?: string;
  /** LyX-only: save-consent modal + VCS warning badge. */
  hasSaveConsent: boolean;
  /** LO-only: one-click bridge installer. */
  hasInstallFlow: boolean;
  /** LyX-on-Linux only: show the clipboard-transport picker (auto /
   * Wayland / X11) in the agent settings. */
  hasClipboardTransport?: boolean;
  /** OO-only: "Download bridge" button offering the bundled
   *  acp-bridge.plugin for manual install/update via the editor's own
   *  Plugin Manager (sideloaded plugins have no auto-update). */
  bridgeDownload?: boolean;
  /** Refresh the selection on composer interaction (LO: yes; LyX: NO —
   * the selection read clobbers the user's clipboard). */
  composerRefreshSelection: boolean;
  /**
   * The "talking to the editor" busy label shown while requests that
   * dispatch into the editor are in flight (e.g. 'talking to LyX…').
   */
  busyText: string;
  /** Explicit catalog id for busyText; applied after the renderer catalog loads. */
  busyTextId?: string;
  /**
   * The server pushes refresh frames (the bridge's /events feed) over a
   * per-session SSE channel; the panel refreshes on them INSTEAD of the
   * composer-typing/focus heuristics. LO: true. LyX: false (no push
   * source — the pipe is polled; the heuristics stay).
   */
  eventPush: boolean;
  /** CSS theme class on <html> (e.g. 'theme-lyx'); null = default. */
  theme: string | null;
  /**
   * Target applications within this app's family, offered by the
   * toolbar's target-app picker (the icon button right of the editor
   * dropdown): e.g. LibreOffice / Apache OpenOffice / Collabora Office
   * for the LibreOffice app, ONLYOFFICE / Euro-Office for the ONLYOFFICE
   * app. The chosen id persists server-side as the agent setting
   * `targetApp`. Absent or a single entry = the picker stays hidden
   * (the app has no meaningful target choice).
   */
  targetApps?: {
    id: string;
    label: string;
    hint?: string;
    /** Optional catalog ids for visible label/hint copy (product names need none). */
    labelId?: string;
    hintId?: string;
  }[];
  /**
   * Unified-app only: this panel instance's app id ('lyx' |
   * 'libreoffice' | 'onlyoffice'). When set, the served index.html
   * loads the boot script with `?app=<id>` so the multi-app host can
   * route the initial page load (and issue an app-scoped token).
   * Absent in the standalone apps (their server IS the only app).
   */
  appId?: string;
  /**
   * Unified-app only: when present, the toolbar renders an app switcher
   * and the panel reloads with `?app=<id>` on change (one app active at
   * a time; per-app sessions and histories live server-side).
   */
  switcher?: {
    current: string;
    apps: { id: string; label: string; labelId?: string }[];
  };
  /**
   * PDF-review mode (unified app's "PDF Review" entry): the "document"
   * is a read-only PDF, so the composer shows the Review… and
   * Open-in-viewer buttons instead of Undo, and the review dialog has no
   * target picker (the active PDF is the only target).
   */
  pdfMode?: boolean;
  /**
   * The companion APP's own version (e.g. '1.16.0'), shown in the
   * settings popover next to the update check. Set by the packaged
   * unified app from its package.json; absent in the standalone dev
   * hosts (the row stays hidden).
   */
  version?: string;
  /**
   * Resolved automatic UI locale (BCP-47) injected by the host. The renderer
   * applies an explicit persisted locale over this before first render, then
   * falls back to navigator.language when the host injects none.
   */
  locale?: string;
}

/** The panel package's public/ directory (shared assets). */
export function panelPublicDir(): string {
  // dist/index.js -> ../public
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
}

let consoleStreamsGuarded = false;

/**
 * Swallow `write EPIPE` on process.stdout/stderr, once per process.
 *
 * A packaged GUI app launched from a desktop launcher (or from a terminal
 * that then exits) can have stdout/stderr attached to a pipe whose reader
 * is already gone. Node then raises EPIPE from any `console.*` write as an
 * UNCAUGHT exception in the main process (Electron shows its red error
 * dialog): asynchronously on POSIX via the stream 'error' event with no
 * listener, synchronously on Windows pipes. Console output is best-effort
 * in a GUI app — file logs are unaffected — so EPIPE is ignored here; any
 * other stream error keeps the default (crash) behavior. Idempotent.
 * Exported for tests and for @acp-assist/core's logger.
 */
export function guardConsoleStreams(): void {
  if (consoleStreamsGuarded) return;
  consoleStreamsGuarded = true;
  for (const stream of [process.stdout, process.stderr]) {
    stream?.on('error', (err: NodeJS.ErrnoException) => {
      if (err?.code === 'EPIPE') return; // reader gone; console output is best-effort
      throw err;
    });
  }
}

/**
 * The boot script served at /panel-boot.js: assigns the token + config
 * and applies the theme class. It is an EXTERNAL same-origin script on
 * purpose — the panel's tight CSP (`default-src 'self'`, no
 * 'unsafe-inline') blocks inline scripts, and an injected inline
 * <script> silently never ran (found by a live browser
 * check). A cross-origin page still cannot read this response.
 */
export function createPanelBootScript(options: {
  token: string;
  config: PanelConfig;
}): express.RequestHandler {
  const theme = options.config.theme
    ? `document.documentElement.classList.add(${JSON.stringify(options.config.theme)});`
    : '';
  // Window/taskbar title per app: the static <title> in index.html carries
  // only the product name, and Electron follows document.title after load —
  // without this every window would show the product name regardless of the
  // active app. appTitle is the per-app title ('Escribidore — LyX', …);
  // the product name lives in these per-app panel-config strings.
  const title = `document.title = ${JSON.stringify(options.config.appTitle)};`;
  const js =
    `window.__ACP_TOKEN__ = ${JSON.stringify(options.token)};` +
    `window.__ACP_PANEL_CONFIG__ = ${JSON.stringify(options.config)};` +
    title +
    theme;
  return (_req, res) => {
    res.type('application/javascript').send(js);
  };
}

/**
 * Serve the panel's index.html with the boot script reference injected
 * (same-origin; see createPanelBootScript). Read once, cached; a read
 * failure serves a loud 500.
 */
export function createPanelIndexHandler(
  publicDir: string,
  options: { token: string; config: PanelConfig },
): express.RequestHandler {
  let html: Promise<string> | null = null;
  const load = () => {
    html ??= fs
      .readFile(path.join(publicDir, 'index.html'), 'utf8')
      .then((raw) =>
        raw.replace(
          '</head>',
          `<script src="/panel-boot.js${options.config.appId ? `?app=${encodeURIComponent(options.config.appId)}` : ''}"></script>\n</head>`,
        ),
      );
    return html;
  };
  return async (_req, res) => {
    try {
      res.type('html').send(await load());
    } catch {
      res.status(500).send('panel index.html not found');
    }
  };
}
export { createStandaloneServer, type StandaloneServerOptions } from './standalone.js';
