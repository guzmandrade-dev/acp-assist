import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeClipboard, readTransport } from '../src/clipboard/native-clipboard.js';

describe('readTransport (clipboardTransport setting)', () => {
  it('defaults to auto when no settings file is configured', () => {
    expect(readTransport(undefined)).toBe('auto');
  });

  it('defaults to auto when the file is missing or unreadable', () => {
    expect(readTransport(path.join(os.tmpdir(), 'acp-test-no-such-settings.json'))).toBe('auto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-clip-'));
    const bad = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(bad, '{not json', 'utf8');
    expect(readTransport(bad)).toBe('auto');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads wayland/x11 and falls back to auto for unknown values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-clip-'));
    const file = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(file, JSON.stringify({ clipboardTransport: 'x11' }), 'utf8');
    expect(readTransport(file)).toBe('x11');
    fs.writeFileSync(file, JSON.stringify({ clipboardTransport: 'wayland' }), 'utf8');
    expect(readTransport(file)).toBe('wayland');
    fs.writeFileSync(file, JSON.stringify({ clipboardTransport: 'bogus' }), 'utf8');
    expect(readTransport(file)).toBe('auto');
    fs.writeFileSync(file, JSON.stringify({ command: 'vibe-acp' }), 'utf8');
    expect(readTransport(file)).toBe('auto');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// Linux dual-transport reads (live-found 2026-12-15 GNOME: LyX under X11 puts
// its `copy` selection on the X11 clipboard while the app's primary read
// transport was Wayland — the verify read came back empty and paragraph edits
// were routed to the direct file-write fallback even though a paste would
// have landed). Reads are side-effect-free, so both transports are consulted.
describe('linux clipboard dual-transport read/clear', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string | undefined) => {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of Object.keys(savedEnv)) delete savedEnv[k];
  });

  function makeStubBin(dir: string, logFile: string) {
    const write = (name: string, body: string) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, body, 'utf8');
      fs.chmodSync(p, 0o755);
    };
    // Wayland side: nothing on the Wayland clipboard (the selection lives on
    // X11 in this scenario). Writers consume stdin like the real tools (they
    // block serving the selection), so an early-exit EPIPE cannot race.
    write('wl-paste', `#!/bin/sh\necho "wl-paste $*" >> "${logFile}"\nexit 1\n`);
    write('wl-copy', `#!/bin/sh\necho "wl-copy $*" >> "${logFile}"\ncat >/dev/null 2>&1 || true\nexit 0\n`);
    // X11 side: serves the x-lyx payload and text.
    write(
      'xclip',
      `#!/bin/sh\necho "xclip $*" >> "${logFile}"\ncase "$*" in\n  *"-t application/x-lyx"*) printf '%s' "$FAKE_XLYX"; exit 0;;\n  *"-o"*) printf '%s' "$FAKE_TEXT"; exit 0;;\n  *) cat >/dev/null 2>&1 || true; exit 0;;\nesac\n`,
    );
  }

  it('readFormat/readText fall back to the other transport; clear clears both', async () => {
    if (process.platform !== 'linux') return; // linux adapter only
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-clipbin-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const logFile = path.join(dir, 'calls.log');
    makeStubBin(bin, logFile);
    setEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    setEnv('WAYLAND_DISPLAY', 'wayland-0'); // auto -> wl-copy primary, xclip alternate
    setEnv('FAKE_XLYX', '\\begin_layout Standard\nfake x-lyx payload\n\\end_layout');
    setEnv('FAKE_TEXT', 'fake text');
    try {
      const clip = createNativeClipboard(); // no settingsFile -> transport 'auto'
      // The x-lyx payload is only on the X11 transport: the read must still
      // find it (dual read).
      const payload = await clip.readFormat('application/x-lyx');
      expect(payload).not.toBeNull();
      expect(payload!.toString('utf8')).toContain('fake x-lyx payload');
      expect(await clip.readText()).toBe('fake text');
      // clear() must clear BOTH transports, or a stale payload on the other
      // one survives and the dual read picks it up.
      await clip.clear();
      const calls = fs.readFileSync(logFile, 'utf8');
      expect(calls).toContain('wl-copy --clear');
      expect(calls).toContain('xclip -selection clipboard');
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a forced single transport (x11) does not touch the other one', async () => {
    if (process.platform !== 'linux') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-clipbin-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const logFile = path.join(dir, 'calls.log');
    makeStubBin(bin, logFile);
    const settings = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(settings, JSON.stringify({ clipboardTransport: 'x11' }), 'utf8');
    setEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    setEnv('WAYLAND_DISPLAY', 'wayland-0');
    setEnv('FAKE_XLYX', 'payload-x11');
    setEnv('FAKE_TEXT', 'text-x11');
    try {
      const clip = createNativeClipboard({ settingsFile: settings });
      const payload = await clip.readFormat('application/x-lyx');
      expect(payload!.toString('utf8')).toBe('payload-x11');
      await clip.clear();
      const calls = fs.readFileSync(logFile, 'utf8');
      expect(calls).toContain('xclip -selection clipboard');
      expect(calls).not.toContain('wl-paste');
      expect(calls).not.toContain('wl-copy');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
