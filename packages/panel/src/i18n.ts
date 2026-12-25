/**
 * Node-side i18n helper (Electron main process / Express servers).
 * Shares the .po catalogs and the locale chain with the renderer
 * (public/i18n-chain.js); loads the compiled ESM catalogs from the panel
 * package's locales/ directory (a sibling of both src/ and dist/, so the
 * relative path works in dev and packaged runs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { i18n, type Messages, type Values } from '@lingui/core';
import { localeChain } from '../public/i18n-chain.js';

let active = 'en';

function catalogDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locales');
}

export interface LocaleSources {
  /** agent-settings.json for this app/userData dir; unreadable = no choice. */
  settingsFile?: string;
  /** ACP_ASSIST_LOCALE (already read from the environment by the caller). */
  envLocale?: string;
  /** Electron app.getLocale(), the Intl default locale, or another OS source. */
  osLocale?: string;
}

/** Best-effort read of the explicit UI locale; empty/absent means Auto. */
export function readPersistedLocale(settingsFile?: string): string {
  if (!settingsFile) return '';
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { locale?: unknown };
    return typeof raw?.locale === 'string' ? raw.locale.trim() : '';
  } catch {
    return '';
  }
}

/** Explicit persisted choice > environment > OS > English (before catalog fallback). */
export function resolveLocaleRequest(sources: LocaleSources): string {
  return readPersistedLocale(sources.settingsFile)
    || sources.envLocale?.trim()
    || sources.osLocale?.trim()
    || 'en';
}

/** Resolve a requested BCP-47 tag to an available compiled catalog. */
export function resolveCatalogLocale(requested?: string): string {
  for (const locale of localeChain(requested)) {
    if (fs.existsSync(path.join(catalogDir(), `${locale}.mjs`))) return locale;
  }
  return 'en';
}

/** Resolve persisted/env/OS precedence and then the available catalog. */
export function resolveUiLocale(sources: LocaleSources): string {
  return resolveCatalogLocale(resolveLocaleRequest(sources));
}

/**
 * Resolve and activate a locale. The BCP-47 fallback chain (regional -> base
 * -> en) decides which compiled catalog actually loads. Returns the locale
 * that was activated.
 */
export async function initNodeI18n(requested?: string): Promise<string> {
  for (const locale of localeChain(requested)) {
    try {
      const url = pathToFileURL(path.join(catalogDir(), `${locale}.mjs`)).href;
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
