import { describe, expect, it } from 'vitest';
import { localeChain } from '../public/i18n-chain.js';

describe('localeChain (BCP-47 fallback, shared renderer/Node)', () => {
  it('falls back to en when no locale is given', () => {
    expect(localeChain(undefined)).toEqual(['en']);
    expect(localeChain('')).toEqual(['en']);
    expect(localeChain(null)).toEqual(['en']);
  });

  it('builds regional -> base -> en chains', () => {
    expect(localeChain('es-MX')).toEqual(['es-mx', 'es', 'en']);
    expect(localeChain('fr-CA')).toEqual(['fr-ca', 'fr', 'en']);
    expect(localeChain('pt-BR')).toEqual(['pt-br', 'pt', 'en']);
    expect(localeChain('en-US')).toEqual(['en-us', 'en']);
    expect(localeChain('es')).toEqual(['es', 'en']);
  });

  it('normalizes underscores and case', () => {
    expect(localeChain('es_MX')).toEqual(['es-mx', 'es', 'en']);
    expect(localeChain('ES-mx')).toEqual(['es-mx', 'es', 'en']);
  });

  it('always ends with en and never duplicates it', () => {
    expect(localeChain('en')).toEqual(['en']);
    expect(localeChain('fr')).toEqual(['fr', 'en']);
  });

  it('sanitizes path-hostile input (the chain is interpolated into import paths)', () => {
    for (const hostile of ['../../etc/passwd', '..%2F..%2Fes', 'es/../../x']) {
      for (const part of localeChain(hostile)) {
        expect(part).not.toContain('/');
        expect(part).not.toContain('.');
        expect(part).toMatch(/^[a-z0-9-]*$/);
      }
    }
  });
});
