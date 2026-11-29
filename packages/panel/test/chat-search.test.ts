import { describe, expect, it } from 'vitest';
import { findLiteralMatches } from '../public/chat-search.js';

describe('chat history search matching', () => {
  it('finds every case-insensitive match in reading order', () => {
    expect(findLiteralMatches('One one ONE', 'one')).toEqual([0, 4, 8]);
  });

  it('treats regex punctuation as ordinary text', () => {
    expect(findLiteralMatches('a.b a?b a*b [x]', '.?*[]')).toEqual([]);
    expect(findLiteralMatches('a.b a?b a*b [x]', 'a?b')).toEqual([4]);
    expect(findLiteralMatches('a.b a?b a*b [x]', '[x]')).toEqual([12]);
  });

  it('returns non-overlapping matches', () => {
    expect(findLiteralMatches('aaaa', 'aa')).toEqual([0, 2]);
  });

  it('supports exact whitespace in a phrase', () => {
    expect(findLiteralMatches('two  spaces\ntwo  spaces', 'two  spaces')).toEqual([0, 12]);
  });

  it('ignores empty and absent queries', () => {
    expect(findLiteralMatches('some chat text', '')).toEqual([]);
    expect(findLiteralMatches('some chat text', 'missing')).toEqual([]);
  });
});
