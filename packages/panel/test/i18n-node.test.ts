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

  it('loads French through the fr-CA regional fallback', async () => {
    await expect(initNodeI18n('fr-CA')).resolves.toBe('fr');
    expect(tNode('composer.placeholder', 'Ask the agent.')).toContain('Demandez à l’agent');
    const hint = tNode('emptyState.hint', 'Select text in {editor}.', { editor: 'LyX' });
    expect(hint).toContain('Sélectionnez du texte dans LyX');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 mot sélectionné');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 mots sélectionnés');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Ouvrir un PDF à relire');
  });

  it('loads Portuguese through the pt-BR regional fallback', async () => {
    await expect(initNodeI18n('pt-BR')).resolves.toBe('pt');
    expect(tNode('composer.placeholder', 'Ask the agent.')).toContain('Pergunte ao agente');
    const hint = tNode('emptyState.hint', 'Select text in {editor}.', { editor: 'LyX' });
    expect(hint).toContain('Selecione texto no LyX');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 palavra selecionada');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 palavras selecionadas');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Abrir um PDF para revisar');
  });

  it('falls back to en for locales without a catalog', async () => {
    await expect(initNodeI18n('de')).resolves.toBe('en');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Open a PDF to review');
  });
});
