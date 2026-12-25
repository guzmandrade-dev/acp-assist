'use strict';

// Bridge install affordances: LibreOffice gets the one-click .oxt
// installer (hasInstallFlow — inert when false); ONLYOFFICE gets a
// "Download bridge" button (bridgeDownload) that hands the user the
// bundled acp-bridge.plugin for manual install/update via the editor's
// Plugin Manager — sideloaded plugins have no auto-update, and the
// editor's hash registry blocks anything but the Plugin Manager from
// installing them.

import {
  CONFIG,
  state,
  installBtn,
} from './state.js';

import { api } from './api.js';

import { setStatusText } from './status.js';
import { t } from './i18n.js';

/** Show the install button only when the server can actually run it. */
export async function refreshInstallable() {
  if (!installBtn) return;
  if (CONFIG.bridgeDownload) return refreshBridgeDownloadable();
  if (!CONFIG.hasInstallFlow) return;
  try {
    const pre = await api('/api/bridge/install/preflight');
    installBtn.hidden = !pre.canInstall;
  } catch {
    installBtn.hidden = true;
  }
}

export function hideInstallButton() {
  if (installBtn) installBtn.hidden = true;
}

// --- ONLYOFFICE: download the bundled .plugin + show the install steps ----

async function refreshBridgeDownloadable() {
  if (!installBtn || !CONFIG.bridgeDownload) return;
  try {
    const info = await api('/api/bridge/plugin');
    installBtn.hidden = !info.available;
    if (info.available) {
      installBtn.title = info.updateNeeded
        ? t('install.bridgeDownloadUpdateTitle', 'Download acp-bridge.plugin v{version} — the connected plugin is v{connectedVersion}; reinstall to update', { version: info.version, connectedVersion: info.connectedVersion })
        : t('install.bridgeDownloadTitle', 'Download the bundled acp-bridge.plugin (v{version}) to install/update the bridge in {app}', { version: info.version ?? '?', app: targetAppLabel() });
    }
  } catch {
    installBtn.hidden = true;
  }
}

async function downloadBridgePlugin() {
  if (state.installBusy || !installBtn || !CONFIG.bridgeDownload) return;
  state.installBusy = true;
  installBtn.disabled = true;
  setStatusText(t('install.downloadingPlugin', 'Downloading bridge plugin…'));
  try {
    const res = await fetch('/api/bridge/plugin/download', {
      headers: window.__ACP_TOKEN__ ? { authorization: `Bearer ${window.__ACP_TOKEN__}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `${res.status} ${res.statusText}`);
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'acp-bridge.plugin';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    const info = await api('/api/bridge/plugin');
    showPluginInstructions(info);
    setStatusText(t('install.pluginDownloaded', 'Bridge plugin downloaded — see the install steps.'));
  } catch (e) {
    setStatusText(t('install.downloadFailed', 'Download failed: {error}', { error: String(e.message ?? e) }));
  } finally {
    state.installBusy = false;
    installBtn.disabled = false;
  }
}

/** Label of the target app picked in the target-app picker (fallback: the app itself). */
function targetAppLabel() {
  const targets = CONFIG.targetApps;
  if (Array.isArray(targets) && targets.length > 0) {
    const active = targets.find((target) => target.id === state.targetApp) ?? targets[0];
    return active.labelId ? t(active.labelId, active.label) : active.label;
  }
  return CONFIG.appName ?? t('install.editorFallback', 'the editor');
}

/** Post-download dialog: the manual install steps (server-provided). */
function showPluginInstructions(info) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const h = document.createElement('h2');
  h.textContent = t('install.pluginInstallTitle', 'Install the bridge plugin in {app}', { app: targetAppLabel() });
  const p = document.createElement('p');
  const code = document.createElement('code');
  code.textContent = 'acp-bridge.plugin';
  p.append(
    t('install.downloadedPrefix', 'Downloaded '),
    code,
    t('install.downloadedSuffix', ' (v{version} — the version this app ships). Then:', { version: info.version ?? 'unknown' }),
  );
  const ol = document.createElement('ol');
  if (Array.isArray(info.instructionMessages)) {
    for (const descriptor of info.instructionMessages) {
      const li = document.createElement('li');
      li.textContent = t(descriptor.messageId, descriptor.message, descriptor.values ?? {});
      ol.appendChild(li);
    }
  } else {
    // Older companions only provide the English string array.
    for (const step of info.instructions ?? []) {
      const li = document.createElement('li');
      li.textContent = step;
      ol.appendChild(li);
    }
  }
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const ok = document.createElement('button');
  ok.className = 'modal-primary';
  ok.textContent = t('install.gotIt', 'Got it');
  ok.addEventListener('click', () => backdrop.remove());
  actions.appendChild(ok);
  modal.append(h, p, ol, actions);
  backdrop.appendChild(modal);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  document.body.appendChild(backdrop);
}

// --- LibreOffice: one-click .oxt install (touches the REAL profile) --------

async function installBridgeExtension(alreadyConfirmed = false) {
  if (state.installBusy || !installBtn || !CONFIG.hasInstallFlow) return;
  // This touches the user's REAL LibreOffice profile — confirm first,
  // stating the full blast radius: the cache wipe is profile-wide, not
  // extension-specific.
  const okToRun = alreadyConfirmed || window.confirm(
    t('install.confirmInstall',
      'Install the ACP Assist bridge extension into your LibreOffice?\n' +
      'This modifies your LibreOffice profile. Only the ACP Assist extension ' +
      'is removed and re-added, but the extension-cache clear (uno_packages/cache ' +
      'and uno_packages.pmap) covers ALL extensions in this profile — ' +
      'LibreOffice rebuilds it on the next launch and re-registers them. ' +
      'Close LibreOffice first if it is running.'),
  );
  if (!okToRun) return;
  state.installBusy = true;
  installBtn.disabled = true;
  setStatusText(t('install.installingExtension', 'Installing bridge extension…'));
  try {
    const r = await api('/api/bridge/install', { method: 'POST' });
    const installedId = String(r.message ?? '').includes('Package cache cleared')
      ? 'install.extensionInstalledCacheCleared'
      : 'install.extensionInstalled';
    setStatusText(r.message
      ? t(installedId, r.message)
      : t('install.extensionInstalled', 'Extension installed. Restart LibreOffice, then use menu ACP Assist > Start bridge.'));
    hideInstallButton();
  } catch (e) {
    if (e.status === 409) {
      setStatusText(t('install.installFailedOfficeRunning', 'Install failed: the office application is running — see the dialog.'));
      showOfficeRunningModal(() => installBridgeExtension(true));
    } else {
      setStatusText(t('install.installFailed', 'Install failed: {error}', { error: String(e.message ?? e) }));
    }
  } finally {
    state.installBusy = false;
    installBtn.disabled = false;
  }
}

/**
 * Modal shown when the install is refused with 409: the office must be
 * FULLY stopped — closing the last window often leaves a background
 * soffice.bin (Quickstarter / tray icon). Explains per-OS how to quit and
 * offers to force-quit for the user (after which the install retries).
 */
async function showOfficeRunningModal(onQuit) {
  let platform = '';
  try {
    const pre = await api('/api/bridge/install/preflight');
    if (typeof pre.platform === 'string') platform = pre.platform;
  } catch { /* fall back to navigator below */ }
  if (!platform) {
    platform = /win/i.test(navigator.platform) ? 'win32' : /mac/i.test(navigator.platform) ? 'darwin' : 'linux';
  }
  const steps = platform === 'win32'
    ? [
        t('install.officeRunningStepWinClose', 'Close every LibreOffice window.'),
        t('install.officeRunningStepWinTray', 'If the LibreOffice icon is still in the system tray, right-click it and choose Quit — or open Task Manager, Details tab, and end "soffice.bin".'),
      ]
    : platform === 'darwin'
      ? [
          t('install.officeRunningStepMac', 'Press Cmd+Q in LibreOffice, or quit "soffice.bin" from Activity Monitor.'),
        ]
      : [
          t('install.officeRunningStepLinuxExit', 'Use File ▸ Exit (Ctrl+Q) in any LibreOffice window.'),
          t('install.officeRunningStepLinuxQuickstarter', 'No window left but it still reports running? The Quickstarter keeps a background process — in a terminal run: pkill -x soffice.bin'),
        ];

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const h = document.createElement('h2');
  h.textContent = t('install.officeRunningTitle', 'LibreOffice is still running');
  const p = document.createElement('p');
  p.textContent = t('install.officeRunningBody', 'The bridge installer needs the office fully stopped — closing the last window is not always enough, a background process can remain. Save your documents first: force-quitting discards unsaved changes.');
  const ol = document.createElement('ol');
  for (const step of steps) {
    const li = document.createElement('li');
    li.textContent = step;
    ol.appendChild(li);
  }
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const quit = document.createElement('button');
  quit.className = 'modal-primary';
  quit.textContent = t('install.quitNow', 'Quit LibreOffice now');
  const cancel = document.createElement('button');
  cancel.textContent = t('common.cancel', 'Cancel');
  cancel.addEventListener('click', () => backdrop.remove());
  quit.addEventListener('click', async () => {
    quit.disabled = true;
    quit.textContent = t('install.quitting', 'Quitting…');
    try {
      const r = await api('/api/bridge/office/quit', { method: 'POST' });
      if (r.killed) {
        backdrop.remove();
        setStatusText(t('install.officeClosedInstalling', 'LibreOffice closed — installing bridge…'));
        await onQuit();
      } else {
        quit.disabled = false;
        quit.textContent = t('install.quitNow', 'Quit LibreOffice now');
        setStatusText(t('install.officeStillRunning', 'The office is still running — close it manually, then retry.'));
      }
    } catch (e) {
      quit.disabled = false;
      quit.textContent = t('install.quitNow', 'Quit LibreOffice now');
      setStatusText(t('install.quitFailed', 'Quit failed: {error}', { error: String(e.message ?? e) }));
    }
  });
  actions.append(quit, cancel);
  modal.append(h, p, ol, actions);
  backdrop.appendChild(modal);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  document.body.appendChild(backdrop);
}

export function applyInstallButtonLocale() {
  if (!installBtn || !CONFIG.bridgeDownload) return;
  installBtn.textContent = t('install.downloadBridgeButton', 'Download bridge…');
  installBtn.title = t('install.downloadBridgeTitle', 'Download the bundled acp-bridge.plugin to install/update the bridge in {app}', { app: targetAppLabel() });
}

if (installBtn) {
  installBtn.addEventListener('click', () => {
    if (CONFIG.bridgeDownload) void downloadBridgePlugin();
    else void installBridgeExtension();
  });
}
