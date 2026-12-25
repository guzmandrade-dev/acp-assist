import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initNodeI18n, tNode } from '../src/i18n.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

beforeAll(() => {
  // Compile the real .po catalogs so the tests exercise the real pipeline
  // (same command as scripts/build-i18n.mjs step 1).
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['lingui', 'compile'], {
    cwd: root,
    stdio: 'pipe',
  });
});

const WORDS_SOURCE = '{count, plural, one {# word selected} other {# words selected}}';

describe('node i18n (Lingui, real compiled catalogs)', () => {
  it('resolves es-MX through the fallback chain to the es catalog', async () => {
    await expect(initNodeI18n('es-MX')).resolves.toBe('es');
  });

  it('formats ICU plurals per locale (one/other)', async () => {
    await initNodeI18n('en');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 word selected');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 words selected');
    await initNodeI18n('es');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 palabra seleccionada');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 palabras seleccionadas');
  });

  it('interpolates values into the translated message', async () => {
    await initNodeI18n('es');
    const hint = tNode('emptyState.hint', 'Select text in {editor} or type a request.', { editor: 'LyX' });
    expect(hint).toContain('Selecciona texto en LyX');
  });

  it('falls back to en for locales without a catalog', async () => {
    await expect(initNodeI18n('fr')).resolves.toBe('en');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Open a PDF to review');
  });
});
