import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTransport } from '../src/clipboard/native-clipboard.js';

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
