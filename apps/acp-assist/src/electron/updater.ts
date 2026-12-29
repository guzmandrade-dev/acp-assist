/**
 * Electron wiring for the "download the release asset" updater: IPC
 * handlers + the startup check + the asset download. The pure logic
 * (semver, asset picking, API shape) lives in updater-core.ts so tests
 * run in plain Node.
 *
 * Flow: on startup (and on the panel's manual "Check for updates") the
 * main process asks the GitHub releases API for the latest PUBLISHED
 * release; if it is newer than the running build, the panel offers the
 * matching installer asset (Windows nsis .exe / macOS .dmg) for download
 * into the user's Downloads folder — running it installs over the old
 * version. On Linux there is no safe auto-install, so the panel opens
 * the GitHub releases page instead.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import {
  buildCheckResult,
  fetchLatestRelease,
  findChecksumsAsset,
  parseChecksums,
  RELEASES_PAGE,
  type GhRelease,
  type UpdateCheckResult,
} from './updater-core.js';

export interface UpdaterStatus extends UpdateCheckResult {
  /** False in dev (`npm start`) — only packaged builds check for updates. */
  packaged: boolean;
}

export interface DownloadProgress {
  received: number;
  total: number | null;
  done: boolean;
  path?: string;
  error?: string;
}

/** Path of the last asset this process downloaded (the only path the
 * renderer may ask us to open — keeps `shell:open-path` honest). */
let lastDownloadedPath: string | null = null;
/**
 * The last check result and the release it came from, held main-side so
 * `updater:download` never trusts a renderer-supplied asset (code-scanning
 * #133: the IPC used to take {name, url} straight from the renderer).
 */
let lastCheck: UpdaterStatus | null = null;
let lastRelease: GhRelease | null = null;

function sendToPanel(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

async function checkForUpdates(currentVersion: string): Promise<UpdaterStatus> {
  if (!app.isPackaged) {
    // Dev runs have no release to compare against.
    lastRelease = null;
    lastCheck = { packaged: false, ...buildCheckResult(currentVersion, null, process.platform) };
    return lastCheck;
  }
  const release = await fetchLatestRelease().catch((err: unknown) => {
    console.warn('updater: release check failed:', err instanceof Error ? err.message : err);
    return null;
  });
  lastRelease = release;
  lastCheck = { packaged: true, ...buildCheckResult(currentVersion, release, process.platform) };
  return lastCheck;
}

/** Download the picked asset into the user's Downloads folder. */
async function downloadAsset(
  asset: { name: string; url: string },
  onProgress: (p: DownloadProgress) => void,
  expectedSha256: string | null,
): Promise<string> {
  let dir = app.getPath('downloads');
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
  }
  // Code-scanning #133: never let the asset name escape the download
  // directory, and only fetch over https.
  const dest = path.join(dir, path.basename(asset.name));
  if (!/^https:\/\//i.test(asset.url)) {
    throw new Error(`refusing non-https download URL: ${asset.url}`);
  }
  const res = await fetch(asset.url, {
    headers: { 'user-agent': 'acp-assist-updater' },
    redirect: 'follow',
  });
  if (!res.ok || !res.body) throw new Error(`download failed: ${res.status} ${res.statusText}`);
  const total = Number.parseInt(res.headers.get('content-length') ?? '', 10);
  const out = fs.createWriteStream(dest);
  let received = 0;
  try {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
      out.write(chunk);
      onProgress({ received, total: Number.isNaN(total) ? null : total, done: false });
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    fs.rmSync(dest, { force: true });
    throw err;
  }
  if (expectedSha256) {
    // Verify before the file can be opened: a mismatched download is
    // deleted and never becomes openable via shell:open-path.
    const actual = await sha256File(dest);
    if (actual !== expectedSha256.toLowerCase()) {
      fs.rmSync(dest, { force: true });
      throw new Error(`checksum mismatch for ${path.basename(dest)} — download deleted`);
    }
  }
  lastDownloadedPath = dest;
  onProgress({ received, total: Number.isNaN(total) ? null : total, done: true, path: dest });
  return dest;
}

/** Streamed SHA-256 of a file (installers can be large). */
async function sha256File(p: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(p);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

/**
 * The expected SHA-256 for an asset, when the release publishes a
 * checksums.txt asset (the release job has generated one since this fix).
 * Releases without one skip verification; when a checksums asset exists
 * but cannot be fetched or does not list the asset, fail closed.
 */
async function expectedChecksumFor(assetName: string): Promise<string | null> {
  const sums = findChecksumsAsset(lastRelease?.assets ?? []);
  if (!sums) return null;
  const res = await fetch(sums.url, { headers: { 'user-agent': 'acp-assist-updater' } });
  if (!res.ok) throw new Error(`checksums fetch failed: ${res.status} ${res.statusText}`);
  const expected = parseChecksums(await res.text()).get(assetName);
  if (!expected) throw new Error(`checksums.txt does not list ${assetName} — refusing to download`);
  return expected;
}

/**
 * Register the updater IPC handlers and schedule the one startup check.
 * Call once from the app's main.ts with the version from package.json.
 */
export function initUpdater(currentVersion: string): void {
  ipcMain.handle('app:version', () => currentVersion);

  ipcMain.handle('updater:check', () => checkForUpdates(currentVersion));

  // The renderer supplies NO asset here (code-scanning #133): the download
  // target is re-derived main-side from the last check, so a compromised
  // renderer cannot point the updater at an arbitrary URL or path.
  ipcMain.handle('updater:download', async (_event) => {
    try {
      const asset = lastCheck?.asset;
      if (!asset) throw new Error('no update asset available — run the update check first');
      const expectedSha256 = await expectedChecksumFor(asset.name);
      const dest = await downloadAsset(asset, (p) => sendToPanel('updater:progress', p), expectedSha256);
      return { ok: true, path: dest };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendToPanel('updater:progress', { received: 0, total: null, done: true, error: message });
      return { ok: false, error: message };
    }
  });

  // Open the downloaded installer/disk image (only ever the file this
  // process downloaded).
  ipcMain.handle('shell:open-path', async (_event, p: unknown) => {
    if (typeof p === 'string' && p === lastDownloadedPath && fs.existsSync(p)) {
      const err = await shell.openPath(p);
      return err || null;
    }
    return 'refused';
  });

  // Open an external https URL (the GitHub releases page on Linux).
  ipcMain.handle('shell:open-external', async (_event, url: unknown) => {
    if (typeof url === 'string' && /^https:\/\//.test(url)) {
      await shell.openExternal(url);
      return null;
    }
    return 'refused';
  });

  // One non-blocking check shortly after launch; the panel renders the
  // result when it arrives (and can re-check manually anytime).
  app.whenReady().then(() => {
    setTimeout(() => {
      void checkForUpdates(currentVersion).then((status) => {
        if (status.packaged) sendToPanel('updater:status', status);
      });
    }, 3000);
  });
}

export { RELEASES_PAGE };
