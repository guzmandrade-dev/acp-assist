import { describe, expect, it } from 'vitest';
import {
  messageVariables,
  pluralVariables,
  readPoCatalog,
  referencedMessageIds,
} from './i18n-helpers.js';

const LOCALES = ['en', 'es', 'fr', 'pt'] as const;

describe('visible UI message catalogs', () => {
  it('covers every referenced renderer, config, and descriptor ID without stale entries', () => {
    const referenced = [...referencedMessageIds()].sort();
    const catalog = [...readPoCatalog('en').keys()].sort();
    expect(referenced).toEqual(catalog);
  });

  it.each(LOCALES)('has complete, ICU-compatible %s translations', (locale) => {
    const english = readPoCatalog('en');
    const translated = readPoCatalog(locale);
    expect([...translated.keys()].sort()).toEqual([...english.keys()].sort());

    for (const [id, source] of english) {
      const message = translated.get(id)!;
      expect(message.trim(), `${locale}:${id} is empty`).not.toBe('');
      expect([...messageVariables(message)].sort(), `${locale}:${id} variables`).toEqual(
        [...messageVariables(source)].sort(),
      );
      expect([...pluralVariables(message)].sort(), `${locale}:${id} plural arguments`).toEqual(
        [...pluralVariables(source)].sort(),
      );
      expect(message.startsWith(' '), `${locale}:${id} leading space`).toBe(source.startsWith(' '));
      expect(message.endsWith(' '), `${locale}:${id} trailing space`).toBe(source.endsWith(' '));
    }
  });
});
