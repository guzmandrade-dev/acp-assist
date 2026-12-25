'use strict';

// Renderer i18n runtime (Lingui). Loading notes:
// - The Lingui runtime is vendored at build time into ./vendor/lingui-core.mjs
//   (esbuild bundle of @lingui/core + deps): native browser ESM cannot resolve
//   bare specifiers, and the panel CSP deliberately forbids inline scripts, so
//   an inline import map is not an option.
// - Catalogs are compiled from locales/*.po at build time and copied to
//   ./locales/*.mjs; loaded on demand with the BCP-47 fallback chain.
// - t() falls back to the English source message until initI18n() completes
//   (or if every catalog fails to load), so early renders never break.

import { localeChain } from './i18n-chain.js';

let i18n = null;
let activeLocale = 'en';

export async function initI18n(requested) {
  const { i18n: core } = await import('./vendor/lingui-core.mjs');
  i18n = core.i18n;
  const config = window.__ACP_PANEL_CONFIG__ ?? {};
  const chain = localeChain(requested || config.locale || navigator.language);
  for (const locale of chain) {
    try {
      const catalog = await import(`./locales/${locale}.mjs`);
      i18n.load(locale, catalog.messages ?? catalog.default);
      i18n.activate(locale);
      activeLocale = locale;
      document.documentElement.lang = locale;
      return locale;
    } catch {
      // Catalog missing or failed to load: try the next fallback.
    }
  }
  i18n.load('en', {});
  i18n.activate('en');
  activeLocale = 'en';
  document.documentElement.lang = 'en';
  return 'en';
}

export function activeI18nLocale() {
  return activeLocale;
}

// Translate a message. `message` is the English source (also the ICU fallback
// when the active catalog lacks the id); `values` feeds ICU interpolation and
// plurals. Returns the source unchanged until initI18n() has run.
export function t(id, message, values) {
  if (!i18n) return message;
  return i18n._({ id, message, values });
}
