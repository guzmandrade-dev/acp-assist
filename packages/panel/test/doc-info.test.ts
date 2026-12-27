import { beforeEach, describe, expect, it, vi } from 'vitest';

// Behavioral test for the collapsible document-details toggle, using the
// same hand-rolled mock pattern as locale-settings.test.ts (no DOM library
// in this workspace). The elements are minimal stand-ins carrying exactly
// the surface doc-info.js touches.

const mocks = vi.hoisted(() => {
  const mkEl = () => {
    const listeners: Record<string, Array<() => void>> = {};
    const attrs: Record<string, string> = {};
    return {
      hidden: false,
      title: '',
      attrs,
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
      getAttribute(name: string) {
        return attrs[name] ?? null;
      },
      addEventListener(type: string, fn: () => void) {
        (listeners[type] ??= []).push(fn);
      },
      click() {
        for (const fn of listeners['click'] ?? []) fn();
      },
      resetListeners() {
        for (const key of Object.keys(listeners)) delete listeners[key];
      },
    };
  };
  return {
    docInfoEl: mkEl(),
    docInfoToggleBtn: mkEl(),
    state: { docInfoCollapsed: false } as { docInfoCollapsed: boolean },
    saved: [] as boolean[],
  };
});

vi.mock('../public/state.js', () => ({
  docInfoEl: mocks.docInfoEl,
  docInfoToggleBtn: mocks.docInfoToggleBtn,
  state: mocks.state,
}));

vi.mock('../public/api.js', () => ({
  saveDocInfoCollapsed: (collapsed: boolean) => {
    mocks.state.docInfoCollapsed = collapsed;
    mocks.saved.push(collapsed);
  },
}));

vi.mock('../public/i18n.js', () => ({
  t: (_id: string, message: string) => message,
}));

import { setupDocInfoToggle } from '../public/doc-info.js';

describe('collapsible document-details toggle', () => {
  beforeEach(() => {
    // setupDocInfoToggle attaches a click listener per call; the real panel
    // calls it once, so reset the mock's listeners between tests.
    mocks.docInfoEl.resetListeners();
    mocks.docInfoToggleBtn.resetListeners();
    mocks.docInfoEl.hidden = false;
    mocks.docInfoEl.title = '';
    mocks.docInfoToggleBtn.attrs = {};
    mocks.docInfoToggleBtn.title = '';
    mocks.state.docInfoCollapsed = false;
    mocks.saved.length = 0;
  });

  it('applies the persisted preference on setup (expanded by default)', () => {
    setupDocInfoToggle();
    expect(mocks.docInfoEl.hidden).toBe(false);
    expect(mocks.docInfoToggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(mocks.docInfoToggleBtn.title).toContain('Hide');
  });

  it('starts collapsed when the persisted preference says so', () => {
    mocks.state.docInfoCollapsed = true;
    setupDocInfoToggle();
    expect(mocks.docInfoEl.hidden).toBe(true);
    expect(mocks.docInfoToggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(mocks.docInfoToggleBtn.title).toContain('Show');
  });

  it('clicking toggles the block and persists each choice', () => {
    setupDocInfoToggle();
    mocks.docInfoToggleBtn.click();
    expect(mocks.docInfoEl.hidden).toBe(true);
    expect(mocks.docInfoToggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(mocks.saved).toEqual([true]);
    mocks.docInfoToggleBtn.click();
    expect(mocks.docInfoEl.hidden).toBe(false);
    expect(mocks.docInfoToggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(mocks.saved).toEqual([true, false]);
  });
});
