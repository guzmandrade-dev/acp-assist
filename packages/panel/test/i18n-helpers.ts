import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const panelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const repoRoot = path.resolve(panelRoot, '..', '..');

/** Parse the simple msgid/msgstr catalogs used by the panel (including multiline strings). */
export function readPoCatalog(locale: string): Map<string, string> {
  const file = path.join(panelRoot, 'locales', `${locale}.po`);
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const entries = new Map<string, string>();
  let id: string | null = null;
  let message: string | null = null;
  let target: 'msgid' | 'msgstr' | null = null;

  const store = () => {
    if (id && message !== null) {
      if (entries.has(id)) throw new Error(`Duplicate message ID ${id} in ${file}`);
      entries.set(id, message);
    }
  };

  for (const line of lines) {
    if (line.startsWith('msgid ')) {
      store();
      id = JSON.parse(line.slice(6)) as string;
      message = null;
      target = 'msgid';
    } else if (line.startsWith('msgstr ')) {
      message = JSON.parse(line.slice(7)) as string;
      target = 'msgstr';
    } else if (line.startsWith('"') && target) {
      const value = JSON.parse(line) as string;
      if (target === 'msgid') id = (id ?? '') + value;
      else message = (message ?? '') + value;
    }
  }
  store();
  return entries;
}

/** Return all ICU argument names, including the argument of a plural block. */
export function messageVariables(message: string): Set<string> {
  return new Set([...message.matchAll(/\{\s*([A-Za-z_]\w*)/g)].map((match) => match[1]!));
}

export function pluralVariables(message: string): Set<string> {
  return new Set([...message.matchAll(/\{\s*([A-Za-z_]\w*)\s*,\s*plural\b/g)].map((match) => match[1]!));
}

function filesUnder(directory: string, extension: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['vendor', 'locales', 'dist', 'node_modules'].includes(entry.name)
        ? []
        : filesUnder(full, extension);
    }
    return entry.name.endsWith(extension) ? [full] : [];
  });
}

/**
 * IDs referenced by renderer calls/static HTML and by config or server
 * descriptors. Dynamic call sites whose IDs live in those descriptors are
 * covered by the field scans; the remaining dynamic IDs are listed explicitly.
 */
export function referencedMessageIds(): Set<string> {
  const files = [
    ...filesUnder(path.join(panelRoot, 'public'), '.js'),
    path.join(panelRoot, 'public', 'index.html'),
    path.join(panelRoot, 'src', 'electron-main.ts'),
    path.join(panelRoot, 'src', 'index.ts'),
    path.join(repoRoot, 'packages', 'core', 'src', 'pdf-backend.ts'),
    path.join(repoRoot, 'apps', 'acp-assist', 'src', 'server.ts'),
    ...['lyx', 'libreoffice', 'onlyoffice'].flatMap((app) => [
      path.join(repoRoot, 'apps', app, 'src', 'panel-config.ts'),
      path.join(repoRoot, 'apps', app, 'src', 'server.ts'),
    ]),
  ];
  const ids = new Set<string>([
    // Selected at runtime rather than passed as a literal t() first argument.
    'status.talkingToEditor',
    'status.bridgeNotFound',
    'install.extensionInstalledCacheCleared',
  ]);

  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const source = fs.readFileSync(file, 'utf8');
    if (file.endsWith('.html')) {
      for (const match of source.matchAll(/data-i18n="([^"]+)"/g)) ids.add(match[1]!);
      for (const match of source.matchAll(/data-i18n-attr="([^"]+)"/g)) {
        for (const pair of match[1]!.split(',')) {
          const colon = pair.indexOf(':');
          if (colon > 0) ids.add(pair.slice(colon + 1).trim());
        }
      }
      continue;
    }
    for (const match of source.matchAll(/\bt(?:Node)?\(\s*['"]([a-z][\w]*(?:\.[\w-]+)+)['"]/g)) {
      ids.add(match[1]!);
    }
    for (const match of source.matchAll(/\b(?:statusMissingId|cursorTermId|busyTextId|labelId|hintId|messageId)\s*:\s*['"]([^'"]+)['"]/g)) {
      ids.add(match[1]!);
    }
  }
  return ids;
}
