/** LibreOffice panel configuration: consumed by the shared
 * @acp-assist/panel assets via the injected index.html. */
import type { PanelConfig } from '@acp-assist/panel';

export const PANEL_CONFIG: PanelConfig = {
  appName: 'LibreOffice',
  appTitle: 'Escribidore — LibreOffice',
  fenceRe: '(?:writer|calc|impress)',
  statusKey: 'bridgeAvailable',
  statusMissing: 'Bridge not found — open LibreOffice (the bridge starts automatically on launch; menu ACP Assist > Start bridge forces it)',
  statusMissingId: 'panel.statusMissing.libreoffice',
  cursorTerm: 'style',
  cursorTermId: 'cursorTerm.style',
  hasSaveConsent: false,
  hasInstallFlow: true,
  composerRefreshSelection: true,
  busyText: 'talking to LibreOffice…',
  busyTextId: 'panel.busyText.libreoffice',
  eventPush: true,
  theme: null,
  // The bridge .oxt is plain Python-UNO, so it installs into any UNO-based
  // suite; the picker maps these ids to install paths (see
  // src/bridge/install.ts officePathForTargetApp). An explicit officePath
  // agent setting still wins over the picker's choice.
  targetApps: [
    { id: 'auto', label: 'Auto-detect (LibreOffice)', labelId: 'panel.targetApp.auto.label', hint: 'Standard LibreOffice install locations.', hintId: 'panel.targetApp.auto.hint' },
    { id: 'openoffice', label: 'Apache OpenOffice', hint: 'Installs the bridge into Apache OpenOffice instead (needs its Python-UNO bridge on Windows).', hintId: 'panel.targetApp.openoffice.hint' },
    { id: 'collabora', label: 'Collabora Office', hint: 'Installs the bridge into Collabora Office instead.', hintId: 'panel.targetApp.collabora.hint' },
  ],
};
