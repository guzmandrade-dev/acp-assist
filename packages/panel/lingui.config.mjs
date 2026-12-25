// Lingui configuration for the shared panel (renderer + Node main share these catalogs).
// Source catalogs: locales/{locale}.po (committed, translator-facing).
// Compiled catalogs: produced by `npx lingui compile` (gitignored build artifacts),
// copied into public/locales/ for the renderer by scripts/build-i18n.mjs.
import { defineConfig } from '@lingui/cli'
import { formatter } from '@lingui/format-po'

export default defineConfig({
  locales: ['en', 'es', 'fr', 'pt'],
  catalogs: [
    {
      path: 'locales/{locale}',
      include: ['public'],
    },
  ],
  format: formatter({ lineNumbers: false }),
  compileNamespace: 'es',
})
