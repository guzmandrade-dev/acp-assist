'use strict';

import { contextUsage, contextUsageLabel, contextUsageProgress } from './state.js';

function formatTokens(value) {
  if (value < 1000) return String(Math.round(value));
  if (value < 10000) return `${(value / 1000).toFixed(1)}k`;
  if (value < 1000000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1000000).toFixed(1)}M`;
}

/** Clear stale session data without implying that a new report has arrived. */
export function resetContextUsage() {
  contextUsageLabel.textContent = 'Context usage appears after the agent responds';
  contextUsage.title = 'The context window size and usage become available when the agent reports them.';
  contextUsageProgress.hidden = true;
  contextUsageProgress.removeAttribute('aria-valuetext');
  contextUsage.removeAttribute('data-usage-state');
}

/** Keep the latest ACP usage snapshot visible independently of chat bubbles. */
export function updateContextUsage(usage) {
  const used = usage?.used;
  const size = usage?.size;
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) return;
  const percentage = Math.round((used / size) * 100);
  const cost = usage.cost;
  const hasCost = cost && Number.isFinite(cost.amount) && cost.amount >= 0 && cost.currency;
  const detailed = `${formatTokens(used)} of ${formatTokens(size)} context tokens used (${percentage}%)`;
  contextUsageLabel.textContent = `Context ${formatTokens(used)}/${formatTokens(size)} · ${percentage}%`;
  if (hasCost) contextUsageLabel.textContent += ` · ${cost.amount} ${cost.currency}`;
  contextUsage.title = hasCost
    ? `${detailed}. Reported cost: ${cost.amount} ${cost.currency}.`
    : detailed;
  contextUsageProgress.max = 100;
  contextUsageProgress.value = Math.min(100, Math.max(0, percentage));
  // Expose the exact snapshot without announcing every streaming update.
  contextUsageProgress.setAttribute('aria-valuetext', detailed);
  contextUsageProgress.hidden = false;
  contextUsage.setAttribute('data-usage-state', 'available');
}
