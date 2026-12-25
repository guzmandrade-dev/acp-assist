/** LyX panel configuration: consumed by the shared
 * @acp-assist/panel assets via the injected index.html. */
import type { PanelConfig } from '@acp-assist/panel';

export const PANEL_CONFIG: PanelConfig = {
  appName: 'LyX',
  appTitle: 'Escribidore — LyX',
  fenceRe: 'lyx',
  statusKey: 'lyxPipeAvailable',
  statusMissing: 'LyX pipe not found — open LyX with a document',
  statusMissingId: 'panel.statusMissing.lyx',
  cursorTerm: 'layout',
  cursorTermId: 'cursorTerm.layout',
  hasSaveConsent: true,
  hasInstallFlow: false,
  hasClipboardTransport: true,
  // NEVER refresh the selection on composer interaction: the selection
  // read dispatches a `copy` LFUN that clobbers the user's clipboard.
  composerRefreshSelection: false,
  busyText: 'talking to LyX…',
  busyTextId: 'panel.busyText.lyx',
  eventPush: false,
  theme: 'theme-lyx',
};
