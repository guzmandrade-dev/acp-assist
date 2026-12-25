import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initNodeI18n, tNode } from '../src/i18n.js';
import { messageVariables, pluralVariables, readPoCatalog } from './i18n-helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

beforeAll(() => {
  // Build the real compiled Node catalogs, renderer catalogs, and vendored
  // Lingui runtime so both sides exercise the production pipeline.
  execFileSync(process.execPath, ['scripts/build-i18n.mjs'], {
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
    expect(tNode('composer.placeholder', 'Ask the agent.')).toContain("Interrogez l'agent");
    const hint = tNode('emptyState.hint', 'Select text in {editor}.', { editor: 'LyX' });
    expect(hint).toContain('Sélectionnez du texte dans LyX');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 mot sélectionné');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 mots sélectionnés');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Ouvrir un PDF à examiner');
  });

  it('loads Portuguese through the pt-BR regional fallback', async () => {
    await expect(initNodeI18n('pt-BR')).resolves.toBe('pt');
    expect(tNode('composer.placeholder', 'Ask the agent.')).toContain('Pergunte ao agente');
    const hint = tNode('emptyState.hint', 'Select text in {editor}.', { editor: 'LyX' });
    expect(hint).toContain('Selecione texto em LyX');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 1 })).toBe('1 palavra selecionada');
    expect(tNode('selection.wordsSelected', WORDS_SOURCE, { count: 5 })).toBe('5 palavras selecionadas');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Abrir um PDF para revisar');
  });

  it.each(['en', 'es', 'fr', 'pt'])('formats every compiled catalog message in %s', async (locale) => {
    await initNodeI18n(locale);
    const english = readPoCatalog('en');
    const translated = readPoCatalog(locale);
    for (const [id, source] of english) {
      const variables = messageVariables(source);
      const plurals = pluralVariables(source);
      const values = Object.fromEntries([...variables].map((name) => [
        name,
        plurals.has(name) || name === 'count' ? 2 : `${name}-value`,
      ]));
      const result = tNode(id, source, values);
      expect(result, `${locale}:${id}`).not.toBe('');
      expect(result, `${locale}:${id} has an unresolved ICU argument`).not.toMatch(/\{\s*[A-Za-z_]\w*/);
      if (variables.size === 0) expect(result, `${locale}:${id}`).toBe(translated.get(id));
    }
  });

  it.each(['en', 'es', 'fr', 'pt'])('loads the real renderer runtime and catalog in %s', async (locale) => {
    const previousWindow = (globalThis as any).window;
    const previousDocument = (globalThis as any).document;
    try {
      (globalThis as any).window = { __ACP_PANEL_CONFIG__: { locale } };
      (globalThis as any).document = { documentElement: { lang: '' } };
      const { initI18n, t } = await import('../public/i18n.js');
      await expect(initI18n()).resolves.toBe(locale);
      expect((globalThis as any).document.documentElement.lang).toBe(locale);
      expect(t('pdf.openDialogTitle', 'Open a PDF to review')).toBe(
        readPoCatalog(locale).get('pdf.openDialogTitle'),
      );
    } finally {
      (globalThis as any).window = previousWindow;
      (globalThis as any).document = previousDocument;
    }
  });

  it('falls back to en for locales without a catalog', async () => {
    await expect(initNodeI18n('de')).resolves.toBe('en');
    expect(tNode('pdf.openDialogTitle', 'Open a PDF to review')).toBe('Open a PDF to review');
  });
});
