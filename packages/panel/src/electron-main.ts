/**
 * Shared Electron main: both companion apps' mains were
 * ~190 lines differing only in window title, watched foreground process
 * name, the server construction, and the discovery record. The app's
 * main.ts shrinks to a createElectronMain(options) call.
 *
 * NOTE: preload.ts intentionally stays per-app (5 identical lines): it is
 * compiled per-app by tsconfig.preload.json into the dist directory the
 * packaged main.js expects — moving it would complicate the packaging
 * layout for no maintenance win.
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, screen, session } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { guardConsoleStreams, panelPublicDir } from './index.js';
import { initNodeI18n, resolveUiLocale, tNode } from './i18n.js';
import { listenWithFallback } from './listen.js';
import { shouldFloatWindow } from './floating.js';

export interface ElectronMainOptions {
  /** Window/taskbar title. */
  windowTitle: string;
  /** Log-line prefix (app name). */
  appName: string;
  /**
   * The userData directory name under the OS appData root
   * (e.g. 'lyx-acp-assist', 'LibreOffice ACP Assist'). REQUIRED in
   * practice: run unpackaged (`npm start` / electron ./dist/...), BOTH
   * apps would otherwise share Electron's DEFAULT userData folder
   * (Roaming/Electron) — one shared history dir cross-seeds the
   * document selectors with the OTHER app's documents (live-found
   * 2026-10-26: the LO dropdown listed .lyx files), and the settings +
   * companion records collide. setPath is applied before anything
   * reads userData; packaged runs land on the same directory
   * electron-builder already uses.
   */
  userDataDirName: string;
  /**
   * Foreground process name(s) that float the window ('LyX' | 'soffice';
   * the unified app passes all editor process names: ['LyX', 'soffice',
   * 'editors']).
   */
  watchedProcessName: string | string[];
  /**
   * The APP's compiled-electron directory (its main.ts `__dirname`) —
   * preload.cjs and the window icon live there; the panel assets come
   * from this package.
   */
  appDistDir: string;
  /** Per-app asset overrides (logo.svg); passed through to createServer. */
  assetsDir?: string;
  /**
   * Preferred listen port (used when the PORT env override is absent).
   * Default: 0 = OS-assigned. The ONLYOFFICE app pins a well-known port
   * because its in-editor plugin connects OUT to the companion and
   * cannot read a discovery record. A pinned port is only a PREFERENCE:
   * if it is taken (or shared with a foreign process — Windows duplicate
   * binds do not raise EADDRINUSE), the server falls back to an
   * OS-assigned port and the actual port lands in the discovery record
   * (see listen.ts). Single-instance lock below means our own second
   * launch never binds at all — it just focuses the first window.
   */
  listenPort?: number;
  /**
   * Optional resolver mapping a process argv array to an app id to open
   * (the unified app's `--app <id>` launch flag). Used for the initial
   * window URL and for second-instance launches: a second launch carrying
   * a valid id focuses the existing window AND switches it to that app.
   * Absent in the standalone apps (their single-app servers ignore
   * ?app=). The resolver must validate against a fixed allowlist — the
   * id is interpolated into a URL (encodeURIComponent'd at the use site).
   */
  resolveAppArg?: (argv: string[]) => string | null;
  /** Build the app's Express server (paths under userData provided). */
  createServer: (paths: {
    publicDir: string;
    assetsDir?: string;
    /** Resolved env/OS fallback; the renderer applies any persisted choice. */
    locale: string;
    userDataDir: string;
    historyDir: string;
    attachmentsDir: string;
    logDir: string;
  }) => import('express').Express;
  /** Write the companion discovery record once listening. */
  writeRecord: (info: {
    url: string;
    port: number;
    token: string;
    exe: string | null;
    userDataDir: string;
  }) => Promise<void>;
  /** Optional cleanup on quit (e.g. remove the discovery record). */
  removeRecord?: () => Promise<void>;
}

export function createElectronMain(options: ElectronMainOptions): void {
  // First statement of main: a packaged GUI launch can leave stdout/stderr
  // attached to a dead pipe, and any console.* write would then crash the
  // main process with an uncaught `write EPIPE` (red error dialog). Swallow
  // EPIPE on both streams for the whole process (idempotent).
  guardConsoleStreams();
  // One companion process per app: a second launch focuses the existing
  // window instead of binding the port again (a duplicate bind on Windows
  // can silently share the port and route requests to the wrong process).
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // Per-app userData BEFORE anything reads it (see the option's comment).
  // Must run before app ready; safe as the first statement of main.
  app.setPath('userData', path.join(app.getPath('appData'), options.userDataDirName));
  const watchedProcesses = new Set(
    Array.isArray(options.watchedProcessName) ? options.watchedProcessName : [options.watchedProcessName],
  );
  let mainWindow: BrowserWindow | null = null;
  let httpServer: import('node:http').Server | null = null;
  /** Base http URL of the companion server (set in startApp); the
   * second-instance handler uses it to switch apps on a `--app` launch. */
  let baseUrl: string | null = null;
  /** When false (default), the window never floats on top; the pin toggle enables it. */
  let followMode = false;
  let focusWatcher: ChildProcess | null = null;
  /** Last foreground process name seen by the watcher. */
  let watcherLastState: string | null = null;
  /** Last always-on-top value actually applied (avoid redundant Win32 calls). */
  let lastAppliedTop: boolean | null = null;
  /**
   * Active powerSaveBlocker id while the panel holds "keep awake" (the
   * user opted in via the keepAwakeWhileBusy setting and a run is in
   * flight — long multi-edit runs / reviews must not die to the OS sleep
   * timer). Null when released.
   */
  let powerBlockerId: number | null = null;

  function applyAlwaysOnTop(top: boolean): void {
    if (top === lastAppliedTop) return;
    lastAppliedTop = top;
    mainWindow?.setAlwaysOnTop(top);
  }

  /**
   * Emulate "always-on-top only for the editor": poll the Windows
   * foreground window with one persistent PowerShell process; float when
   * it belongs to the watched editor process. When our own window is
   * focused, keep the current state.
   */
  function startFocusWatcher(): void {
    if (process.platform !== 'win32' || focusWatcher) return;
    const script = [
      'Add-Type @"',
      'using System;using System.Runtime.InteropServices;',
      'public class FG{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();',
      '[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);}',
      '"@',
      'while($true){',
      '  $h=[FG]::GetForegroundWindow(); $fgPid=[uint32]0; [FG]::GetWindowThreadProcessId($h,[ref]$fgPid)|Out-Null',
      '  $proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue',
      '  if($proc -eq $null){ Write-Output "OTHER" } else { Write-Output $proc.ProcessName }',
      '  Start-Sleep -Milliseconds 500',
      '}',
    ].join('\n');

    focusWatcher = spawn('powershell', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true });
    let lastState: string | null = null;
    focusWatcher.stdout?.setEncoding('utf8');
    focusWatcher.stdout?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const state = line.trim();
        if (!state) continue;
        // React only on state CHANGES; ignore our own Electron process.
        if (state === lastState || state === 'electron') continue;
        lastState = state;
        watcherLastState = state;
        applyAlwaysOnTop(shouldFloatWindow(process.platform, followMode, watchedProcesses.has(state)));
      }
    });
    focusWatcher.on('error', (e) => console.error('focus watcher failed:', e.message));
    focusWatcher.on('exit', () => {
      focusWatcher = null;
      lastAppliedTop = null;
      mainWindow?.setAlwaysOnTop(false);
    });
  }

  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      // A second launch carrying `--app <id>` also switches the existing
      // window to that app (the shortcut-per-connector flow).
      const id = options.resolveAppArg?.(argv) ?? null;
      if (id && baseUrl) {
        mainWindow
          .loadURL(`${baseUrl}/?app=${encodeURIComponent(id)}`)
          .catch(() => undefined);
      }
    }
  });

  app.on('before-quit', () => {
    focusWatcher?.kill();
    if (powerBlockerId !== null) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
    }
    options.removeRecord?.().catch(() => undefined);
  });

  async function startApp(): Promise<void> {
    const publicDir = panelPublicDir();
    if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
      throw new Error(`panel public dir not found at ${publicDir}`);
    }
    const userDataDir = app.getPath('userData');
    // UI locale: explicit persisted choice > env > OS > en, then the
    // regional -> base -> en catalog fallback. The renderer reads the same
    // setting before its first render; native dialogs/menus re-resolve it
    // when opened so a selector change needs no process restart.
    const automaticLocaleSources = () => ({
      envLocale: process.env.ACP_ASSIST_LOCALE,
      osLocale: app.getLocale(),
    });
    const localeSources = () => ({
      ...automaticLocaleSources(),
      settingsFile: path.join(userDataDir, 'agent-settings.json'),
    });
    // Native copy uses the current persisted choice. The boot config gets
    // only the env/OS fallback, so clearing a choice to Auto cannot resurrect
    // the previously saved locale before the next process start.
    const locale = resolveUiLocale(localeSources());
    const automaticLocale = resolveUiLocale(automaticLocaleSources());
    await initNodeI18n(locale);
    const server = options.createServer({
      publicDir,
      assetsDir: options.assetsDir,
      locale: automaticLocale,
      userDataDir,
      historyDir: path.join(userDataDir, 'history'),
      attachmentsDir: path.join(userDataDir, 'attachments'),
      logDir: path.join(userDataDir, 'logs'),
    });

    // Dynamic port by default (discovery-first rule): bind :0 and report
    // the URL; PORT overrides for tests. listenPort = an app's PREFERRED
    // fixed port (the ONLYOFFICE plugin connects to a well-known port) —
    // if that port is taken or shared, fall back to an OS-assigned one.
    const preferredPort = process.env.PORT
      ? Number.parseInt(process.env.PORT, 10)
      : (options.listenPort ?? 0);
    const listened = await listenWithFallback(
      server,
      preferredPort,
      (server.locals.apiToken as string) || undefined,
    );
    httpServer = listened.server;
    if (listened.fellBack) {
      console.warn(
        `${options.appName}: preferred port ${preferredPort} is in use by another process; ` +
          `using OS-assigned port ${listened.port} instead. ` +
          `Point the ONLYOFFICE bridge plugin's port field at ${listened.port} if it should reach this instance.`,
      );
    }
    const url = `http://127.0.0.1:${listened.port}`;
    baseUrl = url;
    console.log(`${options.appName} server at ${url}`);

    // Discovery record: external tools (dev drivers, the LO sidebar) read
    // the port + API bearer token from it.
    options
      .writeRecord({
        url,
        port: listened.port,
        token: (server.locals.apiToken as string) ?? '',
        exe: app.isPackaged ? process.execPath : null,
        userDataDir,
      })
      .catch(() => undefined);

    await app.whenReady();

    // Spellcheck languages. The composer textarea is spellcheck-enabled (no
    // spellcheck="false" in index.html), so input is checked against these
    // languages — with only the default en-US, Spanish text was all red.
    // On Linux/Windows Electron spellchecks with Hunspell .bdic dictionaries,
    // downloaded once from the Chromium CDN into <userData>/Dictionaries and
    // cached there (offline afterwards); on macOS the native OS spellchecker
    // is used. GNOME's enchant/aspell dictionaries cannot be plugged in —
    // Electron exposes no API for that backend/dictionary format.
    // Default: OS locale + en-US + es; override with
    // ACP_ASSIST_SPELLCHECK_LANGS="en-US,es,de". Set it to "off" (or 0/false)
    // to disable the spellchecker entirely for users who do not want it.
    const envLangsRaw = (process.env.ACP_ASSIST_SPELLCHECK_LANGS ?? '').trim();
    if (['off', '0', 'false', 'none'].includes(envLangsRaw.toLowerCase())) {
      session.defaultSession.setSpellCheckerEnabled(false);
    } else {
      const envLangs = envLangsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const spellLangs =
        envLangs.length > 0 ? envLangs : [...new Set([app.getLocale(), 'en-US', 'es'])];
      session.defaultSession.setSpellCheckerEnabled(true);
      session.defaultSession.setSpellCheckerLanguages(spellLangs);
    }

    ipcMain.on('window/toggle-always-on-top', () => {
      followMode = !followMode;
      const watchedAppActive = watcherLastState !== null && watchedProcesses.has(watcherLastState);
      applyAlwaysOnTop(shouldFloatWindow(process.platform, followMode, watchedAppActive));
    });

    // Panel → shell: hold/release a power-save blocker around long runs
    // (keepAwakeWhileBusy setting; the panel calls this on run start/end).
    ipcMain.handle('power:keep-awake', (_event, on: unknown) => {
      if (on && powerBlockerId === null) {
        powerBlockerId = powerSaveBlocker.start('prevent-display-sleep');
      } else if (!on && powerBlockerId !== null) {
        powerSaveBlocker.stop(powerBlockerId);
        powerBlockerId = null;
      }
      return powerBlockerId !== null;
    });

    // PDF-review mode: native "open a PDF" picker. Resolves to the chosen
    // file's ABSOLUTE path on disk (the real file — not an uploaded copy),
    // or null when the dialog is cancelled.
    ipcMain.handle('acp:pick-pdf', async (): Promise<string | null> => {
      await initNodeI18n(resolveUiLocale(localeSources()));
      const opts = {
        title: tNode('pdf.openDialogTitle', 'Open a PDF to review'),
        properties: ['openFile' as const],
        filters: [{ name: tNode('pdf.openDialogFilter', 'PDF documents'), extensions: ['pdf'] }],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    });

    // Window/taskbar icon: the 256px raster next to the app bundle. Absent in
    // unpackaged CI checkouts (build/ is gitignored), so degrade silently.
    const windowIcon = path.join(options.appDistDir, '..', '..', 'build', 'icon-256.png');
    const windowIconOpt = fs.existsSync(windowIcon) ? { icon: windowIcon } : {};

    // Open slightly right of center (a centered window sits at 50% of the
    // free space; 62% nudges it toward the right edge without docking) —
    // the panel is designed to live beside the editor. Display nearest the
    // cursor + work area = taskbar/dock-aware on Windows, macOS and Linux.
    const windowWidth = 420;
    const windowHeight = 680;
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const windowX = workArea.x + Math.round((workArea.width - windowWidth) * 0.62);
    const windowY = workArea.y + Math.round((workArea.height - windowHeight) / 2);

    mainWindow = new BrowserWindow({
      width: windowWidth,
      height: windowHeight,
      x: windowX,
      y: windowY,
      // Framed window: frameless has cross-platform issues (Linux/macOS).
      alwaysOnTop: false, // managed by the editor-follow watcher below
      ...windowIconOpt,
      // On a port fallback the title carries the actual port — the
      // ONLYOFFICE plugin's port field must point here.
      title: listened.fellBack
        ? `${options.windowTitle} ${tNode('window.titlePortFallback', '(port {port})', { port: listened.port })}`
        : options.windowTitle,
      webPreferences: {
        contextIsolation: true,
        preload: path.join(options.appDistDir, 'preload.cjs'),
      },
    });
    // Launch flag: `--app <id>` opens that app directly; without it the
    // plain URL lets the server serve the last-used app (active-app.json).
    const initialApp = options.resolveAppArg?.(process.argv) ?? null;
    await mainWindow.loadURL(
      initialApp ? `${url}/?app=${encodeURIComponent(initialApp)}` : url,
    );
    // Electron shows no context menu unless the app builds one. Without this,
    // right-click was dead and users could not paste into the composer.
    mainWindow.webContents.on('context-menu', async (_event, params) => {
      await initNodeI18n(resolveUiLocale(localeSources()));
      Menu.buildFromTemplate([
        { label: tNode('menu.cut', 'Cut'), role: 'cut', enabled: params.editFlags.canCut },
        { label: tNode('menu.copy', 'Copy'), role: 'copy', enabled: params.editFlags.canCopy },
        { label: tNode('menu.paste', 'Paste'), role: 'paste', enabled: params.editFlags.canPaste },
        { label: tNode('menu.selectAll', 'Select All'), role: 'selectAll', enabled: params.editFlags.canSelectAll },
      ]).popup({ window: mainWindow ?? undefined });
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    startFocusWatcher();
  }

  app.on('window-all-closed', () => {
    app.quit();
  });

  startApp().catch((err) => {
    console.error(err);
    app.quit();
  });
}
