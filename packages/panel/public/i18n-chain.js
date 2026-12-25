'use strict';

// BCP-47 locale fallback chain, shared by the renderer (public/i18n.js) and
// the Node main process (src/i18n.ts, via the sibling .d.ts). Pure logic with
// no Lingui import, so it is unit-testable in plain node/vitest.
//
// Chain shape: regional -> base language -> English (source strings are
// English), e.g. es-MX -> es -> en. Lowercased because catalog filenames are
// lowercase.

const DEFAULT_LOCALE = 'en';

export function localeChain(locale) {
  // Sanitize hard: only BCP-47-ish characters survive, so the chain can never
  // be used for path traversal when interpolated into an import path.
  const norm = String(locale ?? '')
    .trim()
    .replace(/_/g, '-')
    .replace(/[^A-Za-z0-9-]/g, '')
    .toLowerCase();
  const chain = [];
  if (norm) {
    chain.push(norm);
    const base = norm.split('-')[0];
    if (base && base !== norm && !chain.includes(base)) chain.push(base);
  }
  if (!chain.includes(DEFAULT_LOCALE)) chain.push(DEFAULT_LOCALE);
  return chain;
}
