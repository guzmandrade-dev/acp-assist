/**
 * Electron main (thin) for the unified Escribidore app: everything shared
 * lives in @acp-assist/panel createElectronMain; this file only supplies
 * the unified specifics — all three editor process names are watched for
 * the float-on-top follow, the server is the multi-app dispatcher, and
 * the `--app <id>` launch flag (app-arg.ts) opens a specific bundled app.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';
import { createElectronMain } from '@acp-assist/panel/electron';
import {
  writeCompanionRecord,
  removeCompanionRecord,
} from 'libreoffice-acp-assist/dist/bridge/client.js';
import { createServer, UNIFIED_APP_IDS } from '../server.js';
import { initUpdater } from './updater.js';
import { parseAppArg } from './app-arg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The app's own package.json (present in dev next to dist/ and inside the
// packaged asar): source of the version shown in the panel and compared
// against the latest GitHub release by the updater.
const pkg = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'),
) as { version: string; desktopName?: string; description?: string };
const appVersion = pkg.version;

// AppImage first-run desktop integration: the bundled AppImageKit runtime
// does not implement --appimage-integrate, so register the .desktop entry
// and icon ourselves. Only for AppImages (deb/rpm installs get the entry
// from the package manager); never blocks startup on failure.
ensureLinuxDesktopEntry();

function ensureLinuxDesktopEntry(): void {
  if (process.platform !== 'linux' || !app.isPackaged) return;
  if (!process.execPath.endsWith('.AppImage')) return;
  const desktopName = pkg.desktopName ?? 'acp-assist-unified';
  try {
    const home = app.getPath('home');
    const appsDir = path.join(home, '.local', 'share', 'applications');
    const iconDir = path.join(home, '.local', 'share', 'icons', 'hicolor', '256x256', 'apps');
    const desktopPath = path.join(appsDir, `${desktopName}.desktop`);
    const iconPath = path.join(iconDir, `${desktopName}.png`);
    const srcIcon = path.join(__dirname, '..', '..', 'build', 'icon-256.png');
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Escribidore',
      `Exec=${process.execPath} --no-sandbox %U`,
      'Terminal=false',
      `Icon=${desktopName}`,
      // Matches Electron's app_id (desktopName) so taskbars group the
      // running window with this launcher (KDE Plasma, GNOME Shell).
      `StartupWMClass=${desktopName}`,
      `Comment=${pkg.description ?? 'Escribidore'}`,
      'Categories=Office;',
      '',
    ].join('\n');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.writeFileSync(desktopPath, entry, { mode: 0o644 });
    if (fs.existsSync(srcIcon)) {
      fs.mkdirSync(iconDir, { recursive: true });
      fs.copyFileSync(srcIcon, iconPath);
    }
  } catch {
    // Desktop integration is best-effort.
  }
}

createElectronMain({
  windowTitle: 'Escribidore',
  appName: 'Escribidore',
  // One userData dir for the unified app; per-app histories live in
  // subdirectories of it (see the unified server).
  userDataDirName: 'acp-assist',
  // Float over whichever bundled editor is focused: LyX, soffice.bin
  // (ProcessName "soffice"), or ONLYOFFICE DesktopEditors.exe ("editors").
  watchedProcessName: ['LyX', 'soffice', 'editors'],
  appDistDir: __dirname,
  // The app's own logo.svg (all other panel assets are shared).
  assetsDir: path.join(__dirname, '..', '..', 'public'),
  // Fixed well-known port: the ONLYOFFICE in-editor plugin connects OUT
  // to the companion and cannot read a discovery record (its panel has
  // a port field; 8790 is the packaged default).
  listenPort: 8790,
  // `--app <id>` launch flag (parsed in app-arg.ts): opens that bundled
  // app directly; a second launch with the flag also switches the existing
  // window. Without the flag the server serves the last-used app.
  resolveAppArg: parseAppArg,
  createServer: (paths) =>
    createServer({
      publicDir: paths.publicDir,
      assetsDir: paths.assetsDir,
      userDataDir: paths.userDataDir,
      historyDir: paths.historyDir,
      attachmentsDir: paths.attachmentsDir,
      logDir: paths.logDir,
      locale: paths.locale,
      version: appVersion,
      // Packaged app: the oxt rides in extraResources; dev: the
      // libreoffice app's repo dir.
      oxtPath: oxtPath(),
      // Same for the ONLYOFFICE bridge plugin (the panel's Download bridge).
      pluginPath: pluginPath(),
    }),
  // Discovery record for the in-LibreOffice status panel (it reads the
  // hardcoded "LibreOffice ACP Assist" dir). The record's URL opens the
  // panel in LibreOffice mode and its token is app-scoped, so the
  // sidebar's /api/status probe routes to the LibreOffice sub-server.
  writeRecord: ({ url, port, token, exe }) =>
    writeCompanionRecord({
      pid: process.pid,
      port,
      url: `${url}/?app=libreoffice`,
      exe,
      token,
    }),
  removeRecord: () => removeCompanionRecord(),
});

// Warn on an invalid --app value. Placed AFTER createElectronMain so
// guardConsoleStreams() has already installed the EPIPE guards — a
// packaged GUI launch can leave stdout attached to a dead pipe.
if (
  !parseAppArg(process.argv) &&
  process.argv.some((a) => a === '--app' || a.startsWith('--app='))
) {
  console.warn(
    `acp-assist: ignoring invalid --app value; expected one of: ${UNIFIED_APP_IDS.join(', ')}`,
  );
}

// Release-update check + asset download (GitHub releases; Linux links
// to the releases page instead of downloading). Packaged builds only.
initUpdater(appVersion);

function oxtPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'acp-bridge.oxt')
    : path.join(__dirname, '..', '..', '..', 'libreoffice', 'acp-bridge.oxt');
}

function pluginPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'acp-bridge.plugin')
    : path.join(__dirname, '..', '..', '..', 'onlyoffice', 'acp-bridge.plugin');
}
