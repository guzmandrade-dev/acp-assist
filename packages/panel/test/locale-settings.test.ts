import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { locale: 'fr' } as { locale?: string },
  localeEl: {
    options: [{ value: '' }, { value: 'en' }, { value: 'es' }, { value: 'fr' }, { value: 'pt' }],
    value: '',
    dataset: { current: '' },
  },
  state: {} as Record<string, unknown>,
}));

vi.mock('../public/state.js', () => ({
  CONFIG: mocks.config,
  localeEl: mocks.localeEl,
  autoContinueEl: null,
  clipboardTransportEl: null,
  cmdEl: null,
  keepAwakeEl: null,
  maxActionsEl: null,
  showFullHistoryEl: null,
  state: mocks.state,
}));

import { loadSettings, saveLocale } from '../public/api.js';

describe('persisted renderer locale setting', () => {
  beforeEach(() => {
    mocks.config.locale = 'fr';
    mocks.localeEl.value = '';
    mocks.localeEl.dataset.current = '';
    vi.stubGlobal('window', { __ACP_TOKEN__: 'token' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('applies regional and unsupported values, and restores the automatic fallback when cleared', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ locale: 'es-MX' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ locale: '' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ locale: 'de' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await loadSettings();
    expect(mocks.config.locale).toBe('es-MX');
    expect(mocks.localeEl.value).toBe('es');
    expect(mocks.localeEl.dataset.current).toBe('es');

    await loadSettings();
    expect(mocks.config.locale).toBe('fr');
    expect(mocks.localeEl.value).toBe('');
    expect(mocks.localeEl.dataset.current).toBe('');

    await loadSettings();
    expect(mocks.config.locale).toBe('de');
    expect(mocks.localeEl.value).toBe('en');
    expect(mocks.localeEl.dataset.current).toBe('en');
  });

  it('saves the locale as a single-field PUT', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ locale: 'pt' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveLocale('pt')).resolves.toEqual({ locale: 'pt' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/settings/agent');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ locale: 'pt' });
  });

  it('serializes concurrent settings PUTs in call order', async () => {
    let releaseFirst!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { releaseFirst = resolve; });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstResponse)
      .mockResolvedValueOnce(new Response(JSON.stringify({ locale: 'fr' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const first = saveLocale('es');
    const second = saveLocale('fr');
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledOnce();
    releaseFirst(new Response(JSON.stringify({ locale: 'es' }), { status: 200 }));
    await expect(first).resolves.toEqual({ locale: 'es' });
    await expect(second).resolves.toEqual({ locale: 'fr' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => JSON.parse(call[1].body))).toEqual([
      { locale: 'es' },
      { locale: 'fr' },
    ]);
  });
});
