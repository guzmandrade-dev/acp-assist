/**
 * Unit tests for the `--app <id>` launch-flag parser (src/electron/app-arg.ts).
 * The flag opens a specific bundled app; absent/invalid means the caller
 * falls back to the server's last-used default (active-app.json).
 */
import { describe, expect, it } from 'vitest';
import { parseAppArg } from '../src/electron/app-arg.js';

describe('parseAppArg (--app launch flag)', () => {
  it('returns null when the flag is absent', () => {
    expect(parseAppArg(['electron', '.'])).toBeNull();
    expect(parseAppArg(['app', '--no-sandbox'])).toBeNull();
    expect(parseAppArg([])).toBeNull();
  });

  it('parses --app <id> and --app=<id> for every bundled app', () => {
    expect(parseAppArg(['app', '--app', 'lyx'])).toBe('lyx');
    expect(parseAppArg(['app', '--app=libreoffice'])).toBe('libreoffice');
    expect(parseAppArg(['app', '--app', 'onlyoffice'])).toBe('onlyoffice');
    expect(parseAppArg(['app', '--app=pdf'])).toBe('pdf');
  });

  it('ignores unrelated flags around it', () => {
    expect(parseAppArg(['app', '--no-sandbox', '--app=lyx', '--foo'])).toBe('lyx');
    expect(parseAppArg(['app', '--app', 'pdf', '--no-sandbox'])).toBe('pdf');
  });

  it('returns null for an unknown app id (caller falls back to last-used)', () => {
    expect(parseAppArg(['app', '--app', 'notepad'])).toBeNull();
    expect(parseAppArg(['app', '--app=LYX'])).toBeNull(); // exact lowercase ids
    expect(parseAppArg(['app', '--app='])).toBeNull();
    expect(parseAppArg(['app', '--app', '  '])).toBeNull();
  });

  it('returns null when --app has no value', () => {
    expect(parseAppArg(['app', '--app'])).toBeNull();
  });

  it('does not mistake other flags starting with "app" for the flag', () => {
    // main.ts references --appimage-integrate in a comment; it must not parse.
    expect(parseAppArg(['app', '--appimage-integrate'])).toBeNull();
    expect(parseAppArg(['app', '--application-x'])).toBeNull();
  });

  it('first --app occurrence wins', () => {
    expect(parseAppArg(['app', '--app', 'lyx', '--app', 'pdf'])).toBe('lyx');
    expect(parseAppArg(['app', '--app', 'nope', '--app', 'lyx'])).toBeNull();
  });
});
