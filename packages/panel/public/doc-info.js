'use strict';

// The collapsible document-details block under the status row: the file
// path, the model badge, and the version-control pill live inside
// #doc-info, and the chevron toggle at the end of the status row
// hides/shows them so the panel can stay compact. The choice persists
// server-side as the agent setting `docInfoCollapsed` (the companion's
// random port makes localStorage unusable — see api.js), so the panel
// keeps the user's preferred density across launches.
//
// The "authorize saving" badge and the selection readout deliberately stay
// OUTSIDE the block: one is an action, the other transient context, and
// neither should hide behind a collapsed toggle.

import { docInfoEl, docInfoToggleBtn, state } from './state.js';
import { saveDocInfoCollapsed } from './api.js';
import { t } from './i18n.js';

function applyCollapsed(collapsed) {
  if (!docInfoEl || !docInfoToggleBtn) return;
  docInfoEl.hidden = collapsed;
  docInfoToggleBtn.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed
    ? t('status.showDocInfo', 'Show the document details (path, model, version control)')
    : t('status.hideDocInfo', 'Hide the document details (path, model, version control)');
  docInfoToggleBtn.title = label;
  docInfoToggleBtn.setAttribute('aria-label', label);
}

/**
 * Wire the toggle and apply the persisted preference. Called from app.js
 * start(), after loadSettings() has populated state.docInfoCollapsed and
 * initI18n() has loaded the catalogs (the toggle label is translated).
 */
export function setupDocInfoToggle() {
  if (!docInfoEl || !docInfoToggleBtn) return;
  applyCollapsed(state.docInfoCollapsed);
  docInfoToggleBtn.addEventListener('click', () => {
    // Visible now → collapse; hidden now → expand.
    const collapsed = !docInfoEl.hidden;
    applyCollapsed(collapsed);
    saveDocInfoCollapsed(collapsed);
  });
}
