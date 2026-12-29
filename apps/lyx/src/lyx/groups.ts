/**
 * Multi-file document groups for the LyX app: a master document and the
 * children it pulls in via `\begin_inset CommandInset include` (or `input`)
 * insets. Live-verified format (tesis-unam/Preliminal.lyx):
 *
 *   \begin_inset CommandInset include
 *   LatexCommand include
 *   filename "capitulo01-introduccion.lyx"
 *   literal "true"
 *   \end_inset
 *
 * Two features build on groups:
 * - Shared conversation: every member file of a group keys its chat history
 *   under the TOPMOST master's path, so master + chapters share one log
 *   (server.ts conversationKey / refreshActiveDocument).
 * - Cross-file editing: the agent can switch the run to another member file
 *   ([ACTION: edit-file @ name]); targets are validated against the group
 *   members only, never arbitrary paths.
 *
 * Group detection follows the actual include links, never directory
 * membership (a project directory usually holds unrelated .lyx files).
 * Resolution is cached per file mtime and per directory mtime — saving the
 * active chapter invalidates only that file's entry, not the whole scan.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export interface GroupMember {
  /** Normalized absolute path (forward slashes, like LyX's own replies). */
  path: string;
  /** Display name: path relative to the master's directory. */
  name: string;
  isMaster: boolean;
}

export interface DocumentGroup {
  /** Conversation key: the topmost master's path. */
  key: string;
  /** The topmost master's path (same as key). */
  master: string;
  /** Master first, then the include closure; only files that exist on disk. */
  members: GroupMember[];
  /**
   * Every master found that (transitively) includes the resolved file.
   * More than one means the file is shared by several masters; the group
   * key is the deterministic sorted-first topmost one.
   */
  candidates: string[];
}

export interface GroupResolver {
  /**
   * The group of `activePath`, or null when the file stands alone (no
   * includes of its own and no master in its directory includes it).
   */
  resolve(activePath: string): Promise<DocumentGroup | null>;
  /**
   * Match an agent-supplied file qualifier (@ name) against the group
   * members. Accepts an absolute path, a master-relative name, or a unique
   * basename. Returns an error string when unknown or ambiguous.
   */
  findMember(
    group: DocumentGroup,
    qualifier: string,
  ): { ok: true; member: GroupMember } | { ok: false; error: string };
}

/** Forward-slash normalization (LyX reports paths with forward slashes). */
function slash(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Absolute, normalized path comparison form (forward slashes, like LyX's own
 * replies). Windows-form inputs (drive letter or UNC) resolve through
 * path.win32 regardless of the host OS, so the canonical form is deterministic
 * and unit-testable on any platform — live-found 2026-12-26: Windows CI failed
 * because group keys (normalized) were compared against native-form paths.
 */
export function normalizeLyxPath(p: string): string {
  const win = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
  const resolved = win ? path.win32.resolve(p) : path.resolve(p);
  return slash(resolved);
}

/**
 * The include/input filenames declared by a raw .lyx document, unresolved
 * (exactly as written in the `filename "..."` lines). Regex scan only — no
 * full parse — so it stays cheap on large chapter files.
 */
export function parseIncludeFilenames(raw: string): string[] {
  const out: string[] = [];
  const blockRe = /\\begin_inset CommandInset (?:include|input)\b[\s\S]*?\\end_inset/g;
  for (const m of raw.matchAll(blockRe)) {
    const fn = /filename "([^"]+)"/.exec(m[0]);
    if (fn?.[1]) out.push(fn[1]);
  }
  return out;
}

/**
 * Whether an include `filename "..."` value may be resolved against the
 * including file's directory. Rejects rooted/UNC/drive-qualified names and
 * any `..` segment: a malicious .lyx document must not make the app stat or
 * read paths outside the document tree (code-scanning #154/#155/#159).
 * Rejected includes simply do not join the group.
 */
export function isSafeIncludeName(name: string): boolean {
  if (name.length === 0) return false;
  if (name.startsWith('/') || name.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split(/[\\/]/).includes('..');
}

/** Max upward walk when resolving the topmost master (nested masters). */
const MAX_MASTER_DEPTH = 5;

export function createGroupResolver(): GroupResolver {
  /** file path -> { mtimeMs, includes (resolved absolute paths) }. */
  const fileCache = new Map<string, { mtimeMs: number; includes: string[] }>();
  /** dir path -> { mtimeMs, *.lyx files (normalized absolute) }. */
  const dirCache = new Map<string, { mtimeMs: number; files: string[] }>();

  async function readIncludes(file: string): Promise<string[]> {
    const norm = normalizeLyxPath(file);
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(norm)).mtimeMs;
    } catch {
      return [];
    }
    const cached = fileCache.get(norm);
    if (cached && cached.mtimeMs === mtimeMs) return cached.includes;
    let raw = '';
    try {
      raw = await fs.readFile(norm, 'utf8');
    } catch {
      return [];
    }
    // Code-scanning #154/#155/#159: include filenames come from the document
    // itself, so only names that stay inside the document tree are resolved.
    const includes = parseIncludeFilenames(raw)
      .filter(isSafeIncludeName)
      .map((name) => normalizeLyxPath(path.resolve(path.dirname(norm), name)));
    fileCache.set(norm, { mtimeMs, includes });
    return includes;
  }

  async function listLyxFiles(dir: string): Promise<string[]> {
    const norm = normalizeLyxPath(dir);
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(norm)).mtimeMs;
    } catch {
      return [];
    }
    const cached = dirCache.get(norm);
    if (cached && cached.mtimeMs === mtimeMs) return cached.files;
    let entries: string[] = [];
    try {
      entries = (await fs.readdir(norm)).filter((e) => e.toLowerCase().endsWith('.lyx'));
    } catch {
      /* unreadable dir — no candidates */
    }
    const files = entries.map((e) => normalizeLyxPath(path.join(norm, e)));
    dirCache.set(norm, { mtimeMs, files });
    return files;
  }

  /** Direct includers of `file` among the .lyx files of its own directory. */
  async function findDirectMasters(file: string): Promise<string[]> {
    const files = await listLyxFiles(path.dirname(file));
    const masters: string[] = [];
    for (const f of files) {
      if (f === file) continue;
      if ((await readIncludes(f)).includes(file)) masters.push(f);
    }
    return masters.sort();
  }

  /** Include closure of a master (BFS, cycle-safe; missing files skipped). */
  async function includeClosure(master: string): Promise<string[]> {
    const seen = new Set<string>([master]);
    const queue = [master];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const inc of await readIncludes(cur)) {
        if (!seen.has(inc)) {
          seen.add(inc);
          queue.push(inc);
        }
      }
    }
    seen.delete(master);
    return [...seen];
  }

  async function resolve(activePath: string): Promise<DocumentGroup | null> {
    const active = normalizeLyxPath(activePath);
    try {
      if (!(await fs.stat(active)).isFile()) return null;
    } catch {
      return null;
    }

    // Forward: the active file is itself a master. Reverse: a file in its
    // directory includes it.
    const own = await readIncludes(active);
    const candidates = own.length > 0 ? [active] : await findDirectMasters(active);
    if (candidates.length === 0) return null;

    // Walk up to the TOPMOST master so nested masters (a master that is
    // itself included) share one group key with their children.
    const visited = new Set<string>();
    let top = candidates[0]!;
    for (let depth = 0; depth < MAX_MASTER_DEPTH; depth++) {
      if (visited.has(top)) break;
      visited.add(top);
      const up = (await findDirectMasters(top)).filter((m) => !visited.has(m));
      if (up.length === 0) break;
      top = up[0]!;
    }

    const masterDir = path.dirname(top);
    const children = await includeClosure(top);
    const members: GroupMember[] = [
      { path: top, name: path.basename(top), isMaster: true },
      ...children.map((c) => ({
        path: c,
        name: slash(path.relative(masterDir, c)),
        isMaster: false,
      })),
    ];
    // Only members that exist on disk are addressable/switchable.
    const existing: GroupMember[] = [];
    for (const m of members) {
      try {
        await fs.access(m.path);
        existing.push(m);
      } catch {
        /* included file missing on disk — not a member */
      }
    }
    return { key: top, master: top, members: existing, candidates };
  }

  function findMember(
    group: DocumentGroup,
    qualifier: string,
  ): { ok: true; member: GroupMember } | { ok: false; error: string } {
    const q = slash(qualifier.trim().replace(/^["']+|["']+$/g, ''));
    if (!q) return { ok: false, error: 'empty file name in the action tag' };
    const matches = group.members.filter((m) => {
      if (path.isAbsolute(q) || /^[A-Za-z]:\//.test(q)) {
        return m.path === normalizeLyxPath(q);
      }
      return (
        m.name === q ||
        path.basename(m.path) === q ||
        m.path.endsWith(`/${q}`)
      );
    });
    if (matches.length === 0) {
      return {
        ok: false,
        error:
          `"${qualifier.trim()}" is not a member of this multi-file document ` +
          `(members: ${group.members.map((m) => m.name).join(', ')}).`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error:
          `"${qualifier.trim()}" matches several member files ` +
          `(${matches.map((m) => m.name).join(', ')}); use the path relative to the master.`,
      };
    }
    return { ok: true, member: matches[0]! };
  }

  return { resolve, findMember };
}
