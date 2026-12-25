/**
 * Parsing for the unified app's `--app <id>` launch flag. Kept free of
 * Electron imports so it is unit-testable (the electron main imports
 * `electron`, which cannot load under vitest).
 *
 * The parsed id is validated against the fixed UNIFIED_APP_IDS allowlist
 * before it is ever interpolated into a URL (the electron main also
 * encodeURIComponent's it) — a crafted argv cannot inject anything.
 */

import { UNIFIED_APP_IDS, type UnifiedAppId } from '../server.js';

/**
 * Returns the app id requested via `--app <id>` or `--app=<id>`, or null
 * when the flag is absent, valueless, or names an unknown app — in all
 * cases the caller falls back to the server's last-used default.
 * Unrelated argv entries (Electron/Chromium switches, the exec path) are
 * ignored; matching is exact and case-sensitive ('lyx', not 'LYX').
 * The first --app occurrence wins.
 */
export function parseAppArg(argv: string[]): UnifiedAppId | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    let value: string | null = null;
    if (arg === '--app') {
      value = argv[i + 1] ?? null;
    } else if (arg.startsWith('--app=')) {
      value = arg.slice('--app='.length);
    }
    if (value === null) continue;
    const id = value.trim();
    return (UNIFIED_APP_IDS as readonly string[]).includes(id)
      ? (id as UnifiedAppId)
      : null;
  }
  return null;
}
