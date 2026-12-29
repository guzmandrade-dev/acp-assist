/**
 * LyX service behind the MCP server: pipe connection + verified file-first
 * edits. Reuses the battle-tested pieces of the companion app — the
 * LyXServer pipe client (EPIPE recovery, deaf-pipe detection), the .lyx
 * parser, and the beamer-safe block splicer — so agents get the same
 * safety rails (from-disk verification, undo snapshots, never dispatching
 * into a blocked modal queue) without the custom UI.
 */
import fs from 'node:fs/promises';
import { sleep } from '@acp-assist/core';
import { LyxServerClient } from 'lyx-acp-assist/lyxserver';
import { discoverLyxEnvironment } from 'lyx-acp-assist/pipe-config';
import {
  assemblePasteDocument,
  buildDocumentContext,
  renderOutline,
  topLevelBlockRanges,
  type DocumentContext,
} from 'lyx-acp-assist/context';
import { isLikelyMatch, normalizeForCompare } from 'lyx-acp-assist/verification';

export type EditAction = 'rewrite-at' | 'insert-after' | 'insert-before' | 'insert-top' | 'delete-at';

export interface ApplyEditInput {
  action: EditAction;
  target?: number;
  body?: string;
}

export interface ApplyEditResult {
  ok: boolean;
  applied?: string;
  target?: number | null;
  verified: boolean;
  reloaded: boolean;
  error?: string;
}

const UNDO_CAP = 50;

/**
 * Strip the trailing newline run of an agent-supplied lyx body — the same
 * suffix `/\r?\n+$/` used to remove, but computed linearly: that regex
 * backtracks quadratically on a long run of newlines followed by other text
 * (code-scanning #150), and the body arrives straight from the tool call.
 * Semantics preserved exactly, edge cases included (a lone trailing `\r`
 * stays; `\n\r\n` loses only the final `\r\n`).
 */
export function stripTrailingNewlines(body: string): string {
  let end = body.length;
  while (end > 0 && body.charCodeAt(end - 1) === 10) end--; // the \n run
  if (end < body.length && end > 0 && body.charCodeAt(end - 1) === 13) end--; // one \r before it
  return body.slice(0, end);
}

export class LyxService {
  private readonly client: LyxServerClient;
  private readonly undoStack: { path: string; raw: string }[] = [];
  private started = false;
  /**
   * Session pin: the first tool call that resolves a document pins it, and
   * every later call refuses if LyX's focused buffer moved elsewhere. Edits
   * can take minutes, and the pipe always dispatches to the CURRENT buffer,
   * so without the pin a focus change mid-conversation would silently
   * retarget [pN] addresses at a different file. Switch deliberately with
   * useDocument() (the lyx_use_document tool).
   */
  private pinnedDocument: string | null = null;
  /**
   * The focused document as of the moment the pin was set. Calls are allowed
   * while focus is either on the pinned document or still where it was when
   * pinned (so useDocument can pin a non-focused file); focus moving anywhere
   * else is an unexpected alt-tab and refuses the call.
   */
  private pinFocus: string | null = null;

  constructor(client?: LyxServerClient) {
    this.client = client ?? new LyxServerClient({});
  }

  /** Connect to the pipe (idempotent). Throws a clear error when LyX is not running. */
  async start(): Promise<void> {
    if (this.started) return;
    const env = discoverLyxEnvironment();
    void env;
    await this.client.start();
    this.started = true;
  }

  async status() {
    await this.start();
    const available = this.client.isAvailable();
    let document: string | null = null;
    try {
      document = (await this.client.getFilename()).trim() || null;
    } catch {
      document = null;
    }
    return { available, mode: this.client.mode, document, pinned: this.pinnedDocument };
  }

  /**
   * Deliberately (re)pin the session to a document. With no path, pins to
   * LyX's currently focused document; with a path, the file must exist.
   * Note the pipe still dispatches buffer LFUNs to the focused buffer, so
   * prefer focusing the document in LyX as well.
   */
  async useDocument(file?: string): Promise<{ pinned: string; active: string | null }> {
    await this.start();
    let target = file?.trim();
    if (!target) {
      target = (await this.client.getFilename()).trim() || undefined;
      if (!target) throw new Error('LyX has no active saved document to pin to.');
    } else {
      const st = await fs.stat(target).catch(() => null);
      if (!st?.isFile()) throw new Error(`No such file: ${target}`);
    }
    this.pinnedDocument = target;
    this.pinFocus = (await this.client.getFilename().catch(() => '')).trim() || null;
    return { pinned: target, active: this.pinFocus };
  }

  private async activeDocument(): Promise<string> {
    await this.start();
    const name = (await this.client.getFilename()).trim();
    if (!name) throw new Error('LyX has no active saved document.');
    if (this.pinnedDocument) {
      if (name === this.pinnedDocument) {
        this.pinFocus = name;
      } else if (name !== this.pinFocus) {
        throw new Error(
          `LyX's active document changed (now "${name}", pinned to "${this.pinnedDocument}"). ` +
            'Nothing was read or edited. Call lyx_use_document to switch deliberately.',
        );
      }
      return this.pinnedDocument;
    }
    this.pinnedDocument = name;
    this.pinFocus = name;
    return name;
  }

  private async readCtx(): Promise<{ path: string; raw: string; ctx: DocumentContext }> {
    const path = await this.activeDocument();
    const raw = await fs.readFile(path, 'utf8');
    return { path, raw, ctx: buildDocumentContext(raw) };
  }

  async outline(): Promise<string> {
    const { ctx } = await this.readCtx();
    return renderOutline(ctx.outline);
  }

  async readParagraph(target: number): Promise<string> {
    const { raw } = await this.readCtx();
    const lines = raw.split('\n');
    const ranges = topLevelBlockRanges(lines);
    const idx = target - 1;
    if (idx < 0 || idx >= ranges.length) {
      throw new Error(`[p${target}] is out of range (document has ${ranges.length} paragraphs).`);
    }
    const r = ranges[idx]!;
    return lines.slice(r.start, r.end + 1).join('\n');
  }

  /**
   * File-first apply: buffer-write to flush LyX, splice the file, write it,
   * then clear + reload (skipped silently when a banner blocks the queue),
   * and verify from the re-read file. The clipboard is never involved.
   */
  async applyEdit(input: ApplyEditInput): Promise<ApplyEditResult> {
    const { action } = input;
    const target = input.target ?? 0;
    if (action === 'delete-at') {
      return this.deleteAt(target);
    }
    if (!input.body) {
      return { ok: false, verified: false, reloaded: false, error: 'A ```lyx body is required for this action.' };
    }
    const path = await this.activeDocument();
    // Flush LyX's buffer first so the splice is not clobbered by a stale save.
    await this.client.save().catch(() => {});
    const raw = await fs.readFile(path, 'utf8');
    const ctx = buildDocumentContext(raw);
    const lines = raw.split('\n');
    const ranges = topLevelBlockRanges(lines);
    const idx = action === 'insert-top' ? 0 : target - 1;
    const bodyLines = stripTrailingNewlines(input.body).split('\n');
    if (ranges.length === 0) {
      // Empty document (same fix as the app, commit 779939d): the body holds
      // only a truly empty shell, which the splice scan skips, so there is no
      // [pN] anchor. insert-top splices right after \begin_body; anything
      // paragraph-targeted still has no anchor.
      if (action !== 'insert-top') {
        return {
          ok: false,
          verified: false,
          reloaded: false,
          error: `[p${target}] is out of range (document has 0 paragraphs).`,
        };
      }
      const beginBody = lines.findIndex((l) => /^\\begin_body\b/.test(l));
      let endBody = -1;
      for (let i = lines.length - 1; i > beginBody; i--) {
        if (/^\\end_body\b/.test(lines[i] ?? '')) {
          endBody = i;
          break;
        }
      }
      if (beginBody < 0 || endBody <= beginBody) {
        return { ok: false, verified: false, reloaded: false, error: 'could not locate the document body to splice into.' };
      }
      lines.splice(beginBody + 1, 0, '', ...bodyLines, '');
    } else {
      if (idx < 0 || idx >= ranges.length) {
        return {
          ok: false,
          verified: false,
          reloaded: false,
          error: `[p${target}] is out of range (document has ${ranges.length} paragraphs).`,
        };
      }
      const range = ranges[idx]!;
      let mode: 'replace' | 'after' | 'before';
      if (action === 'rewrite-at') mode = 'replace';
      else if (action === 'insert-after') mode = 'after';
      else mode = 'before';
      if (mode === 'replace') lines.splice(range.start, range.end - range.start + 1, ...bodyLines);
      else if (mode === 'after') lines.splice(range.end + 1, 0, ...bodyLines);
      else lines.splice(range.start, 0, ...bodyLines);
    }
    const originalRaw = raw;
    await fs.writeFile(path, lines.join('\n'), 'utf8');
    // Let the file watcher react first (clean buffer -> silent auto-reload).
    await sleep(400);
    await this.client.clearExternalModification();
    const reloaded = await this.client.reloadFromDisk();
    // Verify from disk, never from the reload reply.
    const checkRaw = await fs.readFile(path, 'utf8');
    const check = buildDocumentContext(checkRaw);
    const want = buildDocumentContext(assemblePasteDocument(ctx.header, input.body))
      .outline.map((o) => normalizeForCompare(o.preview ?? ''))
      .filter((t) => t.length > 0);
    const disk = check.outline.map((o) => normalizeForCompare(o.preview ?? ''));
    let verified = false;
    for (let i = 0; i + want.length <= disk.length; i++) {
      if (want.every((w, j) => isLikelyMatch(w, disk[i + j] ?? ''))) {
        verified = true;
        break;
      }
    }
    if (!verified) {
      // Restore the pre-edit file: never leave a half-applied edit.
      await fs.writeFile(path, originalRaw, 'utf8');
      return { ok: false, verified: false, reloaded, error: 'The edit did not verify from disk; the file was restored.' };
    }
    this.undoStack.push({ path, raw: originalRaw });
    if (this.undoStack.length > UNDO_CAP) this.undoStack.splice(0, this.undoStack.length - UNDO_CAP);
    return { ok: true, applied: action, target, verified, reloaded };
  }

  private async deleteAt(target: number): Promise<ApplyEditResult> {
    const path = await this.activeDocument();
    await this.client.save().catch(() => {});
    const raw = await fs.readFile(path, 'utf8');
    const lines = raw.split('\n');
    const ranges = topLevelBlockRanges(lines);
    const idx = target - 1;
    if (idx < 0 || idx >= ranges.length) {
      return { ok: false, verified: false, reloaded: false, error: `[p${target}] is out of range.` };
    }
    const r = ranges[idx]!;
    lines.splice(r.start, r.end - r.start + 1);
    await fs.writeFile(path, lines.join('\n'), 'utf8');
    await sleep(400);
    await this.client.clearExternalModification();
    const reloaded = await this.client.reloadFromDisk();
    const diskRanges = topLevelBlockRanges((await fs.readFile(path, 'utf8')).split('\n'));
    const ok = diskRanges.length === ranges.length - 1;
    if (!ok) {
      await fs.writeFile(path, raw, 'utf8');
      return { ok: false, verified: false, reloaded, error: 'Delete did not verify; file restored.' };
    }
    this.undoStack.push({ path, raw });
    return { ok: true, applied: 'delete-at', target, verified: true, reloaded };
  }

  /** Restore the pre-edit snapshot of the most recent apply (one step per call). */
  async undo(): Promise<{ ok: boolean; restored: boolean }> {
    const top = this.undoStack[this.undoStack.length - 1];
    if (!top) return { ok: true, restored: false };
    this.undoStack.pop();
    await fs.writeFile(top.path, top.raw, 'utf8');
    await this.client.clearExternalModification();
    await this.client.reloadFromDisk();
    return { ok: true, restored: true };
  }
}
