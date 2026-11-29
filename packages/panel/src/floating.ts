/** Windows follows the watched editor; other platforms use ordinary always-on-top. */
export function shouldFloatWindow(
  platform: NodeJS.Platform,
  pinned: boolean,
  watchedAppActive: boolean,
): boolean {
  return pinned && (platform !== 'win32' || watchedAppActive);
}
