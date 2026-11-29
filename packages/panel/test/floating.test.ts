import { describe, expect, it } from 'vitest';
import { shouldFloatWindow } from '../src/floating.js';

describe('floating-window policy', () => {
  it('follows the watched editor only on Windows', () => {
    expect(shouldFloatWindow('win32', true, true)).toBe(true);
    expect(shouldFloatWindow('win32', true, false)).toBe(false);
    expect(shouldFloatWindow('win32', false, true)).toBe(false);
  });

  it.each(['linux', 'darwin'] as const)('supports ordinary always-on-top on %s', (platform) => {
    expect(shouldFloatWindow(platform, true, false)).toBe(true);
    expect(shouldFloatWindow(platform, false, true)).toBe(false);
  });
});
