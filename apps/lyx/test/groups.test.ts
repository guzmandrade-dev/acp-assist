/**
 * Multi-file group detection tests (src/lyx/groups.ts): master/child
 * resolution from `CommandInset include` insets, forward (master ->
 * children) and reverse (child -> master) lookups, nested masters,
 * unrelated files in the same directory, missing include targets, and
 * member-qualifier matching for cross-file edit targets.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createGroupResolver,
  isSafeIncludeName,
  normalizeLyxPath,
  parseIncludeFilenames,
  type GroupResolver,
} from '../src/lyx/groups.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
  );
});

async function makeDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-groups-'));
  tmpDirs.push(dir);
  return dir;
}

const HEADER = [
  '#LyX 2.5 created this file. For more info see https://www.lyx.org/',
  '\\lyxformat 643',
  '\\begin_document',
  '\\begin_header',
  '\\textclass article',
  '\\end_header',
  '',
  '\\begin_body',
  '',
].join('\n');

const FOOTER = ['', '\\end_body', '\\end_document', ''].join('\n');

function paragraph(text: string, layout = 'Standard'): string {
  return `\\begin_layout ${layout}\n${text}\n\\end_layout\n`;
}

function includeInset(filename: string): string {
  return [
    '\\begin_layout Standard',
    '\\begin_inset CommandInset include',
    'LatexCommand include',
    `filename "${filename}"`,
    'literal "true"',
    '',
    '\\end_inset',
    '\\end_layout',
    '',
  ].join('\n');
}

async function writeDoc(dir: string, name: string, body: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, HEADER + body + FOOTER, 'utf8');
  return file;
}

describe('normalizeLyxPath', () => {
  it('canonicalizes Windows-form paths deterministically on any host OS', () => {
    // Live 2026-12-26: Windows CI failed because group keys (normalized)
    // were compared against native-form paths. path.win32 resolution makes
    // the canonical form host-independent, so these assertions hold on
    // Linux, macOS and Windows runners alike.
    expect(normalizeLyxPath('C:\\Users\\x\\master.lyx')).toBe('C:/Users/x/master.lyx');
    expect(normalizeLyxPath('C:/Users/x/./master.lyx')).toBe('C:/Users/x/master.lyx');
    expect(normalizeLyxPath('C:\\Users\\x\\sub\\..\\master.lyx')).toBe('C:/Users/x/master.lyx');
    expect(normalizeLyxPath('\\\\server\\share\\doc.lyx')).toBe('//server/share/doc.lyx');
    // Already-canonical input is a fixed point.
    expect(normalizeLyxPath('C:/Users/x/master.lyx')).toBe('C:/Users/x/master.lyx');
  });

  it('canonicalizes host-native absolute paths to forward slashes', () => {
    // Host-agnostic invariant: canonical form = forward-slash absolute.
    // (A root-relative '/tmp/...' input resolves against the current drive
    // on Windows, so assert on the host-native absolute form instead.)
    const p = path.resolve('/tmp/x/master.lyx');
    expect(normalizeLyxPath(p)).toBe(p.replace(/\\/g, '/'));
  });
});

describe('parseIncludeFilenames', () => {
  it('extracts include and input inset filenames', () => {
    const raw = [
      'prose before',
      includeInset('child-a.lyx'),
      '\\begin_inset CommandInset input',
      'LatexCommand input',
      'filename "sub/child-b.lyx"',
      '\\end_inset',
      includeInset('child-c.lyx'),
    ].join('\n');
    expect(parseIncludeFilenames(raw)).toEqual(['child-a.lyx', 'sub/child-b.lyx', 'child-c.lyx']);
  });

  it('returns [] for documents without includes', () => {
    expect(parseIncludeFilenames(HEADER + paragraph('hello') + FOOTER)).toEqual([]);
  });

  it('ignores other CommandInset types (ref, citation)', () => {
    const raw = [
      '\\begin_inset CommandInset ref',
      'LatexCommand ref',
      'reference "sec:one"',
      '\\end_inset',
    ].join('\n');
    expect(parseIncludeFilenames(raw)).toEqual([]);
  });
});

describe('createGroupResolver.resolve', () => {
  it('groups a master with its children (forward lookup)', async () => {
    const dir = await makeDir();
    const master = await writeDoc(
      dir,
      'master.lyx',
      paragraph('Master body') + includeInset('child-a.lyx') + includeInset('child-b.lyx'),
    );
    const childA = await writeDoc(dir, 'child-a.lyx', paragraph('A'));
    const childB = await writeDoc(dir, 'child-b.lyx', paragraph('B'));
    await writeDoc(dir, 'unrelated.lyx', paragraph('unrelated'));

    const group = await createGroupResolver().resolve(master);
    expect(group).not.toBeNull();
    expect(group!.key).toBe(normalizeLyxPath(master));
    expect(group!.members.map((m) => m.path).sort()).toEqual(
      [master, childA, childB].map(normalizeLyxPath).sort(),
    );
    expect(group!.members[0]!.isMaster).toBe(true);
    expect(group!.members.find((m) => m.path === normalizeLyxPath(childA))!.name).toBe('child-a.lyx');
  });

  it('reverse-resolves a child to its master (same directory scan)', async () => {
    const dir = await makeDir();
    const master = await writeDoc(dir, 'master.lyx', includeInset('child-a.lyx'));
    const childA = await writeDoc(dir, 'child-a.lyx', paragraph('A'));
    await writeDoc(dir, 'unrelated.lyx', paragraph('unrelated'));

    const group = await createGroupResolver().resolve(childA);
    expect(group).not.toBeNull();
    expect(group!.key).toBe(normalizeLyxPath(master));
    expect(group!.members.map((m) => m.path).sort()).toEqual(
      [master, childA].map(normalizeLyxPath).sort(),
    );
  });

  it('returns null for a standalone document', async () => {
    const dir = await makeDir();
    const solo = await writeDoc(dir, 'solo.lyx', paragraph('alone'));
    await writeDoc(dir, 'other.lyx', paragraph('other'));
    expect(await createGroupResolver().resolve(solo)).toBeNull();
  });

  it('returns null for a missing file', async () => {
    const dir = await makeDir();
    expect(await createGroupResolver().resolve(path.join(dir, 'nope.lyx'))).toBeNull();
  });

  it('follows nested includes (child of a child) into one group', async () => {
    const dir = await makeDir();
    const master = await writeDoc(dir, 'master.lyx', includeInset('child-b.lyx'));
    const childB = await writeDoc(dir, 'child-b.lyx', paragraph('B') + includeInset('grandchild.lyx'));
    const grandchild = await writeDoc(dir, 'grandchild.lyx', paragraph('G'));

    const resolver = createGroupResolver();
    const group = await resolver.resolve(master);
    expect(group!.members.map((m) => m.path).sort()).toEqual(
      [master, childB, grandchild].map(normalizeLyxPath).sort(),
    );
    // Reverse from the grandchild also lands on the same master.
    const reverse = await resolver.resolve(grandchild);
    expect(reverse!.key).toBe(normalizeLyxPath(master));
  });

  it('walks up to the topmost master when masters are nested', async () => {
    const dir = await makeDir();
    const top = await writeDoc(dir, 'top.lyx', includeInset('mid.lyx'));
    const mid = await writeDoc(dir, 'mid.lyx', includeInset('leaf.lyx'));
    const leaf = await writeDoc(dir, 'leaf.lyx', paragraph('L'));

    const resolver = createGroupResolver();
    // The mid master itself resolves to the TOP master's group.
    const midGroup = await resolver.resolve(mid);
    expect(midGroup!.key).toBe(normalizeLyxPath(top));
    expect(midGroup!.members.map((m) => m.path).sort()).toEqual(
      [top, mid, leaf].map(normalizeLyxPath).sort(),
    );
    const leafGroup = await resolver.resolve(leaf);
    expect(leafGroup!.key).toBe(normalizeLyxPath(top));
  });

  it('skips include targets that do not exist on disk', async () => {
    const dir = await makeDir();
    const master = await writeDoc(
      dir,
      'master.lyx',
      includeInset('ghost.lyx') + includeInset('real.lyx'),
    );
    const real = await writeDoc(dir, 'real.lyx', paragraph('R'));
    const group = await createGroupResolver().resolve(master);
    expect(group!.members.map((m) => m.path)).toEqual(
      [master, real].map(normalizeLyxPath),
    );
  });

  it('picks a deterministic master when several include the same child', async () => {
    const dir = await makeDir();
    const masterA = await writeDoc(dir, 'a-master.lyx', includeInset('shared.lyx'));
    await writeDoc(dir, 'b-master.lyx', includeInset('shared.lyx'));
    const shared = await writeDoc(dir, 'shared.lyx', paragraph('S'));

    const group = await createGroupResolver().resolve(shared);
    expect(group!.key).toBe(normalizeLyxPath(masterA));
    expect(group!.candidates.length).toBe(2);
  });

  it('caches file scans by mtime (a save invalidates only that file)', async () => {
    const dir = await makeDir();
    const master = await writeDoc(dir, 'master.lyx', includeInset('child-a.lyx'));
    const childA = await writeDoc(dir, 'child-a.lyx', paragraph('A'));
    const resolver = createGroupResolver();
    expect((await resolver.resolve(childA))!.key).toBe(normalizeLyxPath(master));

    // A new master appears later: the directory rescan picks it up, and the
    // child now resolves to the sorted-first master.
    const aMaster = await writeDoc(dir, 'a-new-master.lyx', includeInset('child-a.lyx'));
    const group = await resolver.resolve(childA);
    expect(group!.key).toBe(normalizeLyxPath(aMaster));
  });
});

describe('createGroupResolver.findMember', () => {
  /** Unwrap a successful findMember result (fails the test otherwise). */
  function memberOf(result: ReturnType<GroupResolver['findMember']>) {
    if (!result.ok) throw new Error(`expected a member, got error: ${result.error}`);
    return result.member;
  }

  async function makeGroup() {
    const dir = await makeDir();
    const master = await writeDoc(dir, 'master.lyx', includeInset('child-a.lyx') + includeInset('sub/child-b.lyx'));
    await writeDoc(dir, 'child-a.lyx', paragraph('A'));
    await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
    await writeDoc(path.join(dir, 'sub'), 'child-b.lyx', paragraph('B'));
    const group = (await createGroupResolver().resolve(master))!;
    return { dir, master, group };
  }

  it('matches by master-relative name, basename, and absolute path', async () => {
    const { master, group } = await makeGroup();
    const resolver = createGroupResolver();
    expect(memberOf(resolver.findMember(group, 'child-a.lyx')).path).toBe(
      normalizeLyxPath(path.join(path.dirname(master), 'child-a.lyx')),
    );
    expect(memberOf(resolver.findMember(group, 'sub/child-b.lyx')).name).toBe('sub/child-b.lyx');
    expect(memberOf(resolver.findMember(group, 'child-b.lyx')).name).toBe('sub/child-b.lyx');
    expect(memberOf(resolver.findMember(group, master)).isMaster).toBe(true);
    expect(memberOf(resolver.findMember(group, `"child-a.lyx"`)).name).toBe('child-a.lyx');
  });

  it('rejects unknown files with the member list', async () => {
    const { group } = await makeGroup();
    const resolver = createGroupResolver();
    const result = resolver.findMember(group, 'evil.lyx');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('not a member');
      expect(result.error).toContain('child-a.lyx');
    }
  });

  it('rejects ambiguous basenames', async () => {
    const dir = await makeDir();
    const master = await writeDoc(
      dir,
      'master.lyx',
      includeInset('one/dup.lyx') + includeInset('two/dup.lyx'),
    );
    await fs.mkdir(path.join(dir, 'one'), { recursive: true });
    await fs.mkdir(path.join(dir, 'two'), { recursive: true });
    await writeDoc(path.join(dir, 'one'), 'dup.lyx', paragraph('1'));
    await writeDoc(path.join(dir, 'two'), 'dup.lyx', paragraph('2'));
    const group = (await createGroupResolver().resolve(master))!;
    const resolver = createGroupResolver();
    const amb = resolver.findMember(group, 'dup.lyx');
    expect(amb.ok).toBe(false);
    if (!amb.ok) expect(amb.error).toContain('several');
    // The relative form disambiguates.
    expect(memberOf(resolver.findMember(group, 'two/dup.lyx')).name).toBe('two/dup.lyx');
  });
});

describe('include filename safety (code-scanning #154/#155/#159)', () => {
  it('accepts plain relative names, rejects absolute/drive-qualified/.. names', () => {
    expect(isSafeIncludeName('child-a.lyx')).toBe(true);
    expect(isSafeIncludeName('sub/child-b.lyx')).toBe(true);
    expect(isSafeIncludeName('./child.lyx')).toBe(true);
    expect(isSafeIncludeName('..child.lyx')).toBe(true); // a filename, not a parent segment
    expect(isSafeIncludeName('')).toBe(false);
    expect(isSafeIncludeName('/etc/passwd')).toBe(false);
    expect(isSafeIncludeName('\\etc\\passwd')).toBe(false);
    expect(isSafeIncludeName('\\\\server\\share\\x.lyx')).toBe(false);
    expect(isSafeIncludeName('C:\\x.lyx')).toBe(false);
    expect(isSafeIncludeName('C:/x.lyx')).toBe(false);
    expect(isSafeIncludeName('C:x.lyx')).toBe(false); // drive-relative
    expect(isSafeIncludeName('../secret.lyx')).toBe(false);
    expect(isSafeIncludeName('..\\secret.lyx')).toBe(false);
    expect(isSafeIncludeName('a/../../b.lyx')).toBe(false);
    expect(isSafeIncludeName('sub/../x.lyx')).toBe(false);
  });

  it('resolve() skips unsafe includes, so a malicious document cannot pull in outside files', async () => {
    const dir = await makeDir();
    const outsideDir = await makeDir();
    const secret = await writeDoc(outsideDir, 'secret.lyx', paragraph('secret'));
    const master = await writeDoc(
      dir,
      'master.lyx',
      paragraph('Master') +
        includeInset('child-a.lyx') +
        includeInset(`../${path.basename(outsideDir)}/secret.lyx`) +
        includeInset('/etc/passwd') +
        includeInset('C:/Windows/win.ini'),
    );
    const childA = await writeDoc(dir, 'child-a.lyx', paragraph('A'));

    const group = await createGroupResolver().resolve(master);
    expect(group).not.toBeNull();
    expect(group!.members.map((m) => m.path).sort()).toEqual(
      [master, childA].map(normalizeLyxPath).sort(),
    );
    expect(group!.members.some((m) => m.path === normalizeLyxPath(secret))).toBe(false);
  });

  it('a document whose only include is unsafe stands alone (no group)', async () => {
    const dir = await makeDir();
    const outsideDir = await makeDir();
    await writeDoc(outsideDir, 'secret.lyx', paragraph('secret'));
    const master = await writeDoc(
      dir,
      'master.lyx',
      includeInset(`../${path.basename(outsideDir)}/secret.lyx`),
    );
    expect(await createGroupResolver().resolve(master)).toBeNull();
  });
});
