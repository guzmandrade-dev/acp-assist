/**
 * Node-side i18n helper (Electron main process / Express servers).
 * Shares the .po catalogs and the locale chain with the renderer
 * (public/i18n-chain.js); loads the compiled ESM catalogs from the panel
 * package's locales/ directory (a sibling of both src/ and dist/, so the
 * relative path works in dev and packaged runs).
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { i18n, type Messages, type Values } from '@lingui/core';
import { localeChain } from '../public/i18n-chain.js';

let active = 'en';

/**
 * Resolve and activate a locale. `requested` is typically
 * process.env.ACP_ASSIST_LOCALE || app.getLocale(); the BCP-47 fallback chain
 * (regional -> base -> en) decides which compiled catalog actually loads.
 * Returns the locale that was activated.
 */
export async function initNodeI18n(requested?: string): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const locale of localeChain(requested)) {
    try {
      const url = pathToFileURL(path.join(here, '..', 'locales', `${locale}.mjs`)).href;
      const catalog = (await import(url)) as { messages?: Messages; default?: Messages };
      i18n.load(locale, (catalog.messages ?? catalog.default) as Messages);
      i18n.activate(locale);
      active = locale;
      return locale;
    } catch {
      // Catalog missing or failed to load: try the next fallback.
    }
  }
  i18n.load('en', {});
  i18n.activate('en');
  active = 'en';
  return 'en';
}

export function nodeLocale(): string {
  return active;
}

/** Translate a Node-side message (dialog titles, server messages, logs). */
export function tNode(id: string, message: string, values?: Record<string, string | number>): string {
  return i18n._({ id, message, values: values as Values });
}
