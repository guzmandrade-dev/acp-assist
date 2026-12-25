'use strict';

import { contextUsage, contextUsageLabel, contextUsageProgress } from './state.js';
import { t } from './i18n.js';

function formatTokens(value) {
  if (value < 1000) return String(Math.round(value));
  if (value < 10000) return `${(value / 1000).toFixed(1)}k`;
  if (value < 1000000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1000000).toFixed(1)}M`;
}

/** Clear stale session data without implying that a new report has arrived. */
export function resetContextUsage() {
  contextUsageLabel.textContent = t('usage.awaitingReport', 'Context usage appears after the agent responds');
  contextUsage.title = t('usage.awaitingReportHint', 'The context window size and usage become available when the agent reports them.');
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
  const tokens = { used: formatTokens(used), size: formatTokens(size), percent: percentage };
  const detailed = t('usage.detailed', '{used} of {size} context tokens used ({percent}%)', tokens);
  contextUsageLabel.textContent = hasCost
    ? t('usage.labelWithCost', 'Context {used}/{size} · {percent}% · {amount} {currency}', {
      ...tokens,
      amount: cost.amount,
      currency: cost.currency,
    })
    : t('usage.label', 'Context {used}/{size} · {percent}%', tokens);
  contextUsage.title = hasCost
    ? t('usage.detailedWithCost', '{detailed}. Reported cost: {amount} {currency}.', {
      detailed,
      amount: cost.amount,
      currency: cost.currency,
    })
    : detailed;
  contextUsageProgress.max = 100;
  contextUsageProgress.value = Math.min(100, Math.max(0, percentage));
  // Expose the exact snapshot without announcing every streaming update.
  contextUsageProgress.setAttribute('aria-valuetext', detailed);
  contextUsageProgress.hidden = false;
  contextUsage.setAttribute('data-usage-state', 'available');
}
