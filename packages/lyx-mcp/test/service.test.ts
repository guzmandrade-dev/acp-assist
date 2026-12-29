import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LyxService, stripTrailingNewlines } from '../src/service.js';
import { buildDocumentContext, topLevelBlockRanges } from 'lyx-acp-assist/context';

const docText = (paragraphs: string[]) =>
  [
    '#LyX 2.5 created this file.',
    '\\lyxformat 643',
    '\\begin_document',
    '\\begin_header',
    '\\textclass article',
    '\\end_header',
    '',
    '\\begin_body',
    '',
    paragraphs.map((p) => `\\begin_layout Standard\n${p}\n\\end_layout`).join('\n\n'),
    '',
    '\\end_body',
    '\\end_document',
  ].join('\n');

/** Minimal LyxServerClient stub: only the LFUNs the service uses. */
function fakeClient(file: string, opts: { blockReload?: boolean } = {}) {
  return {
    mode: 'pipe' as const,
    isAvailable: () => true,
    start: async () => {},
    getFilename: async () => file,
    save: async () => {},
    clearExternalModification: async () => {},
    reloadFromDisk: async () => !opts.blockReload,
  };
}

type FakeClient = ReturnType<typeof fakeClient>;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function makeDoc(paragraphs: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-mcp-'));
  const file = path.join(dir, 'doc.lyx');
  await fs.writeFile(file, docText(paragraphs), 'utf8');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return file;
}

describe('LyxService', () => {
  it('outline lists the paragraphs as [pN]', async () => {
    const file = await makeDoc(['alpha', 'beta', 'gamma']);
    const svc = new LyxService(fakeClient(file) as never);
    const outline = await svc.outline();
    expect(outline).toContain('[p1]');
    expect(outline).toContain('alpha');
    expect(outline).toContain('[p3]');
  });

  it('readParagraph returns the raw block', async () => {
    const file = await makeDoc(['alpha', 'beta']);
    const svc = new LyxService(fakeClient(file) as never);
    expect(await svc.readParagraph(2)).toBe('\\begin_layout Standard\nbeta\n\\end_layout');
    await expect(svc.readParagraph(9)).rejects.toThrow(/out of range/);
  });

  it('applyEdit rewrite-at splices, verifies from disk, and undo restores', async () => {
    const file = await makeDoc(['alpha', 'beta']);
    const svc = new LyxService(fakeClient(file) as never);
    const res = await svc.applyEdit({
      action: 'rewrite-at',
      target: 2,
      body: '\\begin_layout Standard\nbeta rewritten\n\\end_layout',
    });
    expect(res).toMatchObject({ ok: true, applied: 'rewrite-at', target: 2, verified: true, reloaded: true });
    let raw = await fs.readFile(file, 'utf8');
    expect(raw).toContain('beta rewritten');
    expect(raw).not.toContain('\nbeta\n');
    // The file still parses and the outline reflects the edit:
    const ctx = buildDocumentContext(raw);
    expect(ctx.outline[1]!.preview).toBe('beta rewritten');
    expect(topLevelBlockRanges(raw.split('\n'))).toHaveLength(2);

    const undone = await svc.undo();
    expect(undone.restored).toBe(true);
    raw = await fs.readFile(file, 'utf8');
    expect(raw).toContain('\nbeta\n');
  });

  it('applyEdit insert-after inserts a new block and verifies', async () => {
    const file = await makeDoc(['alpha', 'beta']);
    const svc = new LyxService(fakeClient(file) as never);
    const res = await svc.applyEdit({
      action: 'insert-after',
      target: 1,
      body: '\\begin_layout Standard\ninserted\n\\end_layout',
    });
    expect(res.ok).toBe(true);
    const raw = await fs.readFile(file, 'utf8');
    const ctx = buildDocumentContext(raw);
    expect(ctx.outline.map((o) => o.preview)).toEqual(['alpha', 'inserted', 'beta']);
  });

  it('applyEdit with a blocked reload still verifies from disk', async () => {
    const file = await makeDoc(['alpha']);
    const svc = new LyxService(fakeClient(file, { blockReload: true }) as never);
    const res = await svc.applyEdit({
      action: 'rewrite-at',
      target: 1,
      body: '\\begin_layout Standard\nalpha v2\n\\end_layout',
    });
    expect(res).toMatchObject({ ok: true, verified: true, reloaded: false });
    expect(await fs.readFile(file, 'utf8')).toContain('alpha v2');
  });

  it('applyEdit insert-top works on an EMPTY document (no spliceable paragraph)', async () => {
    // Same case as the app fix (commit 779939d): a fresh file's body holds
    // only a truly empty shell, which the splice scan skips — insert-top
    // must splice right after \begin_body instead of erroring.
    const file = await makeDoc([]);
    const svc = new LyxService(fakeClient(file) as never);
    const res = await svc.applyEdit({
      action: 'insert-top',
      body: '\\begin_layout Standard\nfresh content\n\\end_layout',
    });
    expect(res).toMatchObject({ ok: true, verified: true });
    expect(await fs.readFile(file, 'utf8')).toContain('fresh content');
    // paragraph-targeted actions still have no anchor on an empty document:
    const file2 = await makeDoc([]);
    const svc2 = new LyxService(fakeClient(file2) as never);
    const res2 = await svc2.applyEdit({ action: 'rewrite-at', target: 1, body: '\\begin_layout Standard\nx\n\\end_layout' });
    expect(res2.ok).toBe(false);
    expect(res2.error).toMatch(/out of range/);
  });

  it('applyEdit restores the file when the target is out of range', async () => {
    const file = await makeDoc(['alpha']);
    const svc = new LyxService(fakeClient(file) as never);
    const before = await fs.readFile(file, 'utf8');
    const res = await svc.applyEdit({ action: 'rewrite-at', target: 99, body: '\\begin_layout Standard\nx\n\\end_layout' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/out of range/);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('pins the document on first use and refuses when focus moves', async () => {
    const fileA = await makeDoc(['alpha']);
    const fileB = await makeDoc(['beta']);
    let focused = fileA;
    const client = { ...fakeClient(fileA), getFilename: async () => focused };
    const svc = new LyxService(client as never);
    await svc.outline(); // pins to fileA
    const status = await svc.status();
    expect(status.pinned).toBe(fileA);

    focused = fileB; // user alt-tabs to another document mid-session
    await expect(svc.outline()).rejects.toThrow(/active document changed/);
    await expect(
      svc.applyEdit({
        action: 'rewrite-at',
        target: 1,
        body: '\\begin_layout Standard\nsneaky\n\\end_layout',
      }),
    ).rejects.toThrow(/active document changed/);
    // Neither file was touched by the refused edit:
    expect(await fs.readFile(fileA, 'utf8')).toContain('alpha');
    expect(await fs.readFile(fileB, 'utf8')).toContain('beta');
    expect(await fs.readFile(fileB, 'utf8')).not.toContain('sneaky');
  });

  it('lyx_use_document re-pins deliberately (by path or to the focused doc)', async () => {
    const fileA = await makeDoc(['alpha']);
    const fileB = await makeDoc(['beta']);
    let focused = fileA;
    const client = { ...fakeClient(fileA), getFilename: async () => focused };
    const svc = new LyxService(client as never);
    await svc.outline(); // pin fileA
    await expect(svc.readParagraph(1)).resolves.toContain('alpha');

    // Explicit switch by path, even while another buffer is focused:
    const pinned = await svc.useDocument(fileB);
    expect(pinned).toMatchObject({ pinned: fileB, active: fileA });
    expect(await svc.readParagraph(1)).toContain('beta');

    // Switch back to whatever is focused:
    focused = fileA;
    const rePinned = await svc.useDocument();
    expect(rePinned.pinned).toBe(fileA);
    expect(await svc.readParagraph(1)).toContain('alpha');

    await expect(svc.useDocument('/nonexistent/nope.lyx')).rejects.toThrow(/No such file/);
  });
});

describe('stripTrailingNewlines (code-scanning #150)', () => {
  it('preserves the old /\r?\n+$/ semantics exactly', () => {
    expect(stripTrailingNewlines('')).toBe('');
    expect(stripTrailingNewlines('abc')).toBe('abc');
    expect(stripTrailingNewlines('abc\n')).toBe('abc');
    expect(stripTrailingNewlines('abc\r\n')).toBe('abc');
    expect(stripTrailingNewlines('abc\n\n')).toBe('abc');
    expect(stripTrailingNewlines('abc\r\n\r\n')).toBe('abc\r\n');
    expect(stripTrailingNewlines('abc\n\r\n')).toBe('abc\n');
    expect(stripTrailingNewlines('abc\r')).toBe('abc\r'); // a lone trailing \r stays
    expect(stripTrailingNewlines('abc\n\r')).toBe('abc\n\r');
  });

  it('stays linear on a pathological mid-string newline run', () => {
    // The old regex backtracked over every start position of this run
    // (quadratic, seconds at 100k newlines); the linear scan reads only the
    // suffix, so this returns instantly.
    const body = 'x' + '\n'.repeat(200_000) + 'y';
    const start = Date.now();
    expect(stripTrailingNewlines(body)).toBe(body);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
