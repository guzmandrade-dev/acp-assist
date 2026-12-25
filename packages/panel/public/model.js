'use strict';

// Agent-reported model badge: the model the ACP agent advertised for the
// session (session config option, category "model", from session/new).
// Agents that don't implement config options (or advertise no model option)
// leave the badge hidden — the panel never guesses.

import { agentModelEl } from './state.js';
import { t } from './i18n.js';

/**
 * Show the model the agent reported in the session-info response
 * (`agentModel: { value, name }`), or hide the badge when absent.
 * Called on every connect/reconnect, so the badge always reflects the
 * current session's agent.
 */
export function updateAgentModel(model) {
  if (!agentModelEl) return;
  if (!model || typeof model.name !== 'string' || !model.name) {
    agentModelEl.hidden = true;
    agentModelEl.textContent = '';
    agentModelEl.removeAttribute('title');
    return;
  }
  agentModelEl.textContent = model.name;
  agentModelEl.title = t(
    'model.reportedByAgent',
    'Model reported by the agent: {name} ({value}). Read-only: the agent owns model selection for the ACP session.',
    { name: model.name, value: model.value },
  );
  agentModelEl.hidden = false;
}
