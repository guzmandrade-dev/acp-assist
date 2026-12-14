/**
 * LyX environment discovery: where is the server pipe, and what else can the
 * app learn from LyX's configuration without the pipe?
 *
 * The LyXServer pipe path is USER-CONFIGURABLE (LyX: Preferences -> Paths ->
 * LyXServer pipe). On Windows LyX keeps its configuration in a versioned
 * user directory (%APPDATA%\LyX<version>\preferences, key `\serverpipe`);
 * the stored form uses forward slashes ("//./pipe/lyxpipe"), which must be
 * normalized to \\.\pipe\lyxpipe for the Win32 namespace.
 *
 * The same user directory holds the `session` file with recently opened
 * documents (full paths), used by the write-only fallback (see client.ts)
 * to resolve the active document without pipe replies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { psHostCommand } from '../clipboard/native-clipboard.js';

export interface LyxEnvironment {
  /** Resolved pipe base (no .in/.out suffix), e.g. `\\.\pipe\lyxpipe`. */
  pipeBase: string;
  /** LyX user directory (e.g. `%APPDATA%\LyX2.5`), when found. */
  userDir: string | null;
}

/** Match `LyX2.5`, `LyX2.4.1`, ... in an app-data directory listing. */
const WINDIR_RE = /^LyX(\d+(?:\.\d+)*)$/i;

/** `\serverpipe "..."` from a LyX preferences file (multiline). */
const SERVERPIPE_RE = /^\\serverpipe\s+"(.+)"\s*$/m;

export function parseServerPipe(content: string): string | null {
  return SERVERPIPE_RE.exec(content)?.[1] ?? null;
}

/**
 * Document paths from LyX's `session` file: last-opened (ordered by their
 * slot number) first, then the recent-files list. Written by LyX at exit,
 * so entries can lag the live session; callers treat them as candidates.
 */
export function parseSessionFilePaths(content: string): string[] {
  const lastOpened: Array<{ n: number; p: string }> = [];
  const recent: string[] = [];
  let section = '';
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1]?.toLowerCase() ?? '';
      continue;
    }
    if (section === 'last opened files') {
      const m = /^(\d+)\s*,\s*(.+)$/.exec(line);
      const slot = m?.[1];
      const p = m?.[2];
      if (slot !== undefined && p !== undefined) {
        lastOpened.push({ n: Number.parseInt(slot, 10), p: p.trim() });
      }
    } else if (section === 'recent files') {
      recent.push(line);
    }
  }
  return [...lastOpened.sort((a, b) => a.n - b.n).map((e) => e.p), ...recent];
}

export interface ParsedWindowTitle {
  fileName: string;
  /** Directory hint shown in the title, e.g. `~\Documents`. */
  dirHint: string | null;
}

/**
 * LyX titles an unsaved (untitled) buffer `newfileN.lyx` with NO directory
 * hint. That name is a PLACEHOLDER, not a real path — it must never be
 * resolved against existing files (known documents, the session file),
 * or an unsaved buffer would alias a same-named document on disk. A saved
 * document carries the directory hint unless it sits in LyX's own working
 * directory (rare; documented in AGENTS.md).
 */
export const NEWFILE_PLACEHOLDER_RE = /^newfile\d*\.lyx$/i;

/**
 * Parse a LyX main-window title. Live format (Windows, LyX 2.5):
 *   "sample.lyx (~\Documents) - LyX"
 *   "doc.lyx - LyX"            (no directory hint)
 *   "LyX"                      (no document)
 */
export function parseWindowTitle(title: string): ParsedWindowTitle | null {
  const m = /^(.+?)\s+-\s+LyX(?:\s*[\d.]+)?$/i.exec(title.trim());
  const rest = m?.[1]?.trim();
  if (rest === undefined) return null;
  // Qt window-modification marker: GuiView sets the title to
  // "<display name>[*] - LyX" (GuiView.cpp updateWindowTitle) and Qt
  // substitutes "[*]" with "*" while the buffer is dirty ("doc.lyx
  // (~\Docs)* - LyX") and strips it when clean. Without this, a dirty
  // buffer (one paste into an unsaved document) makes the write-only
  // filename fallback unresolvable and breaks multi-action runs.
  const clean = rest.replace(/\s*(?:\[\*\]|\*)$/, '');
  const paren = /^(.+?)\s*\((.+)\)$/.exec(clean);
  const fileName = paren?.[1]?.trim();
  const dirHint = paren?.[2]?.trim();
  if (fileName !== undefined && dirHint !== undefined) return { fileName, dirHint };
  return { fileName: clean, dirHint: null };
}

/**
 * Resolve the LyX pipe base and user directory:
 *   1. LyX's own preferences (`\serverpipe`), newest version first
 *   2. platform default (`\\.\pipe\lyxpipe` on Windows, `~/.lyx/lyxpipe` else — on Unix LyX keeps the server pipe inside its user dir, not directly in $HOME)
 * The LYX_PIPE env override is applied by the caller (client default).
 */
export function discoverLyxEnvironment(options?: {
  appDataDir?: string;
  homeDir?: string;
}): LyxEnvironment {
  const home = options?.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? '~';
  const defaultBase = process.platform === 'win32' ? '\\\\.\\pipe\\lyxpipe' : `${home}/.lyx/lyxpipe`;

  // Windows layout: %APPDATA%\LyX<version>\preferences.
  const appData = options?.appDataDir ?? process.env.APPDATA;
  if (appData && fs.existsSync(appData)) {
    const dirs = fs
      .readdirSync(appData)
      .map((name) => ({ name, m: WINDIR_RE.exec(name) }))
      .filter((e): e is { name: string; m: RegExpExecArray } => e.m !== null)
      .sort((a, b) => compareVersionsDesc(a.m[1] ?? '', b.m[1] ?? ''));
    for (const dir of dirs) {
      const userDir = path.join(appData, dir.name);
      const serverPipe = readPreferencesServerPipe(userDir);
      if (serverPipe !== null) {
        return {
          pipeBase: process.platform === 'win32' ? serverPipe.replace(/\//g, '\\') : serverPipe,
          userDir,
        };
      }
    }
    const newest = dirs[0]?.name;
    if (newest) return { pipeBase: defaultBase, userDir: path.join(appData, newest) };
  }

  // Unix layout: ~/.lyx/preferences — or a VERSIONED userdir ~/.lyx2.6/
  // (newer LyX builds may use one; the pipe then lives at <userdir>/lyxpipe).
  // Live-found 2026-12-12: a patched LyX 2.6 used ~/.lyx2.6 and the app could
  // not connect because only ~/.lyx was probed. Candidates are checked
  // newest-version-first; a userdir whose pipe file actually EXISTS wins over
  // a stale \serverpipe pref in an older userdir (only the running instance
  // creates the pipe).
  let unixCandidates: { name: string; m: RegExpExecArray }[] = [];
  try {
    unixCandidates = fs
      .readdirSync(home)
      .map((name) => ({ name, m: /^\.lyx(\d+(?:\.\d+)*)?$/.exec(name) }))
      .filter((e): e is { name: string; m: RegExpExecArray } => e.m !== null)
      .sort((a, b) => compareVersionsDesc(a.m[1] ?? '0', b.m[1] ?? '0'));
  } catch {
    /* home unreadable: fall through to the default */
  }
  let firstPref: { pipeBase: string; userDir: string } | null = null;
  for (const dir of unixCandidates) {
    const userDir = path.join(home, dir.name);
    const serverPipe = readPreferencesServerPipe(userDir);
    if (serverPipe !== null) {
      if (fs.existsSync(`${serverPipe}.in`)) return { pipeBase: serverPipe, userDir };
      firstPref ??= { pipeBase: serverPipe, userDir };
      continue;
    }
    // Default pipe location inside the userdir: LyX <= 2.5 used
    // <userdir>/lyxpipe, LyX 2.6+ uses <userdir>/.lyxpipe (see the comment in
    // LyX's src/Server.cpp) — check both.
    for (const base of ['.lyxpipe', 'lyxpipe']) {
      if (fs.existsSync(path.join(userDir, `${base}.in`))) {
        return { pipeBase: path.join(userDir, base), userDir };
      }
    }
  }
  if (firstPref) return firstPref;

  return { pipeBase: defaultBase, userDir: null };
}

function readPreferencesServerPipe(userDir: string): string | null {
  try {
    return parseServerPipe(fs.readFileSync(path.join(userDir, 'preferences'), 'utf8'));
  } catch {
    return null;
  }
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Main-window title of the running LyX process (Windows; the write-only
 * fallback's substitute for `server-get-filename`). Null when LyX is not
 * running or has no titled window (e.g. only a splash document).
 */
export async function readLyxWindowTitle(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  // Via the shared persistent PowerShell host (one spawn per call was
  // ~200-600ms; the host answers in ~2ms warm) — see native-clipboard.ts.
  try {
    const line = await psHostCommand({ op: 'title' });
    if (line === 'NONE') return null;
    if (!line.startsWith('DATA ')) throw new Error(`Unexpected host reply: ${line.slice(0, 100)}`);
    return Buffer.from(line.slice(5), 'base64').toString('utf8');
  } catch {
    return null;
  }
}