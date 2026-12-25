'use strict';

// Literal, case-insensitive search over the rendered conversation. The
// observer keeps matches current across history replay and streamed replies;
// it is disconnected while highlighting so our own mutations cannot loop.

import { t } from './i18n.js';

/** Return non-overlapping match offsets without interpreting regex syntax. */
export function findLiteralMatches(text, query) {
  if (!query) return [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const offsets = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    offsets.push(index);
    from = index + needle.length;
  }
  return offsets;
}

export function setupChatSearch() {
  const chat = document.getElementById('chat');
  const bar = document.getElementById('chat-search');
  const searchBtn = document.getElementById('search-chat');
  const searchInput = document.getElementById('chat-search-input');
  const countEl = document.getElementById('chat-search-count');
  const prevBtn = document.getElementById('chat-search-prev');
  const nextBtn = document.getElementById('chat-search-next');
  const closeBtn = document.getElementById('chat-search-close');
  if (!chat || !bar || !searchBtn || !searchInput || !countEl || !prevBtn || !nextBtn || !closeBtn) return;

  let matches = [];
  let activeIndex = -1;
  let refreshQueued = false;

  const observer = new MutationObserver(scheduleRefresh);

  function scheduleRefresh() {
    if (refreshQueued || bar.hidden || !searchInput.value) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (!bar.hidden) refreshSearch();
    });
  }

  function clearHighlights() {
    for (const mark of chat.querySelectorAll('mark.chat-search-match')) {
      const parent = mark.parentNode;
      mark.replaceWith(document.createTextNode(mark.textContent ?? ''));
      parent?.normalize();
    }
    matches = [];
  }

  function highlightTextNode(node, query) {
    const text = node.data;
    const offsets = findLiteralMatches(text, query);
    if (offsets.length === 0) return;
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const offset of offsets) {
      if (offset > last) fragment.appendChild(document.createTextNode(text.slice(last, offset)));
      const mark = document.createElement('mark');
      mark.className = 'chat-search-match';
      mark.textContent = text.slice(offset, offset + query.length);
      fragment.appendChild(mark);
      matches.push(mark);
      last = offset + query.length;
    }
    if (last < text.length) fragment.appendChild(document.createTextNode(text.slice(last)));
    node.replaceWith(fragment);
  }

  function updateActive({ scroll = false } = {}) {
    for (let i = 0; i < matches.length; i++) {
      const active = i === activeIndex;
      matches[i].classList.toggle('active', active);
      if (active) matches[i].setAttribute('aria-current', 'true');
      else matches[i].removeAttribute('aria-current');
    }

    const query = searchInput.value;
    const text = !query
      ? ''
      : matches.length === 0
        ? t('chatSearch.noMatches', 'No matches')
        : t('chatSearch.matchCount', '{current} / {total}', { current: activeIndex + 1, total: matches.length });
    if (countEl.textContent !== text) countEl.textContent = text;
    const label = matches.length > 0
      ? t('chatSearch.matchOf', 'Match {current} of {total}', { current: activeIndex + 1, total: matches.length })
      : text;
    if (countEl.getAttribute('aria-label') !== label) countEl.setAttribute('aria-label', label);
    prevBtn.disabled = matches.length === 0;
    nextBtn.disabled = matches.length === 0;

    if (!scroll || activeIndex < 0) return;
    const active = matches[activeIndex];
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    active.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
  }

  function refreshSearch({ scroll = false } = {}) {
    observer.disconnect();
    try {
      clearHighlights();
      const query = searchInput.value;
      if (query) {
        const containers = chat.querySelectorAll('.msg .text');
        for (const container of containers) {
          if (container.closest('[hidden]')) continue;
          const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
          const nodes = [];
          while (walker.nextNode()) nodes.push(walker.currentNode);
          for (const node of nodes) highlightTextNode(node, query);
        }
      }
      activeIndex = matches.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), matches.length - 1);
      updateActive({ scroll });
    } finally {
      if (!bar.hidden) observer.observe(chat, { childList: true, characterData: true, subtree: true });
    }
  }

  function jump(direction) {
    if (matches.length === 0) return;
    activeIndex = activeIndex < 0
      ? (direction > 0 ? 0 : matches.length - 1)
      : (activeIndex + direction + matches.length) % matches.length;
    updateActive({ scroll: true });
  }

  function openSearch() {
    if (bar.hidden) {
      bar.hidden = false;
      searchBtn.setAttribute('aria-expanded', 'true');
      refreshSearch();
    }
    searchInput.focus();
    searchInput.select();
  }

  function closeSearch() {
    if (bar.hidden) return;
    observer.disconnect();
    clearHighlights();
    activeIndex = -1;
    searchInput.value = '';
    bar.hidden = true;
    searchBtn.setAttribute('aria-expanded', 'false');
    updateActive();
    searchBtn.focus({ preventScroll: true });
  }

  searchBtn.addEventListener('click', () => {
    if (bar.hidden) openSearch();
    else closeSearch();
  });
  closeBtn.addEventListener('click', closeSearch);
  prevBtn.addEventListener('click', () => jump(-1));
  nextBtn.addEventListener('click', () => jump(1));
  searchInput.addEventListener('input', () => {
    activeIndex = 0;
    refreshSearch({ scroll: true });
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    jump(event.shiftKey ? -1 : 1);
  });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openSearch();
      return;
    }
    if (bar.hidden) return;
    if (event.key === 'F3') {
      event.preventDefault();
      jump(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape' && bar.contains(document.activeElement)) {
      event.preventDefault();
      closeSearch();
    }
  });
}
