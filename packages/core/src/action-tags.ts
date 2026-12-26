/**
 * Tolerant agent action-tag parsing helpers, shared by both companion
 * apps. The agent ends each reply with a protocol tag like
 * "[ACTION: rewrite-at p3]"; live agents occasionally typo the tag
 * ("[AACTION:", "[ACTTION:") or drop the colon ("[ACTION insert]").
 * A silently unrecognized tag degrades the reply to "chat only" and the
 * requested edit never reaches the document, so the parsers accept
 * near-miss headers and report the auto-correction (tagNote).
 */

/**
 * Tolerant action-tag header for tag regexes: the opening bracket(s),
 * the word "ACTION" with any letter doubled, and an optional colon.
 * Compose as `${ACTION_HEADER}\\s*(<action names>)...`.
 */
export const ACTION_HEADER = '\\[+\\s*A+C+T+I+O+N+\\s*:?';

/**
 * The reply's last non-empty line — the ONLY line the action-tag parsers
 * consider (a quoted example mid-reply used to be misparsed as the
 * operative tag; the agent instructions already demand the tag be the
 * reply's last line).
 */
export function lastNonEmptyLine(reply: string): string {
  const lines = reply.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]?.trim() ?? '';
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * The LAST tag match INSIDE a fenced (``` ... ```) block. Live-observed
 * 2026-10-24: agents sometimes leave the action tag inside their content
 * fence with no trailing tag line — the parsers recover the action from
 * there. Prose OUTSIDE fences is never searched as a fallback (a quoted
 * example mid-reply must not be misparsed as the operative tag).
 */
export function lastFencedMatch(reply: string, tagRe: RegExp): RegExpMatchArray | null {
  let last: RegExpMatchArray | null = null;
  // matchAll needs the global flag; the caller's regex may be non-global.
  const flags = tagRe.flags.includes('g') ? tagRe.flags : `${tagRe.flags}g`;
  const re = new RegExp(tagRe.source, flags);
  // Fences are scanned manually (indexOf walk) instead of the regex
  // /```[^\n]*\n[\s\S]*?```/g: that pattern backtracks polynomially on
  // inputs with many ``` runs (js/polynomial-redos).
  let open = reply.indexOf('```');
  while (open !== -1) {
    const lineEnd = reply.indexOf('\n', open + 3);
    if (lineEnd === -1) break;
    const close = reply.indexOf('```', lineEnd + 1);
    if (close === -1) break;
    for (const m of reply.slice(open, close + 3).matchAll(re)) {
      last = m;
    }
    open = reply.indexOf('```', close + 3);
  }
  return last;
}

/**
 * Factory for the apps' action-tag parsers. The four
 * near-identical parsers (LyX, LO writer, calc, impress) differ only in
 * vocabulary and target grammar; the layered resolution (last
 * non-empty line, then inside a fence, never bare prose) and the
 * capture extraction live HERE once.
 *
 * `actions` is a pipe-separated alternation, longest-first when actions
 * share prefixes (e.g. `rewrite-at|rewrite`). `targetPattern` /
 * `target2Pattern` are OPTIONAL non-capturing-outer groups whose FIRST
 * capture group is the target (e.g. `(?:\s+p(\d+))?`).
 */
export interface ActionTagGrammar {
  actions: string;
  targetPattern?: string;
  target2Pattern?: string;
  /**
   * Optional file qualifier capture (LyX edit-file: `@ name`), parsed
   * after the paragraph targets. First capture group is the raw file name.
   */
  filePattern?: string;
}

export interface ParsedActionTag {
  /** Lowercased action name ('none' when no tag matched). */
  action: string;
  /** Raw first-target capture, or null. Callers parse to their own type. */
  target: string | null;
  /** Raw second-target capture, or null (LyX move). */
  target2: string | null;
  /** Raw file-qualifier capture, or null (LyX edit-file). */
  file: string | null;
  /** The matched raw tag text (trimmed), or null. */
  rawTag: string | null;
}

/**
 * The last non-empty line BEFORE the reply's trailing fenced block.
 * Live-observed 2026-12 (vibe-acp on a beamer doc): the agent emits
 * "prose\n[ACTION: insert-before p373]\n```lyx\n…\n```" — the tag sits on
 * the line before the payload fence, so it is neither the last line nor
 * inside the fence, and the reply degraded to chat-only. Prose is still
 * never searched: only the single line directly above the final fence.
 */
export function lastLineBeforeTrailingFence(reply: string, tagRe: RegExp): RegExpMatchArray | null {
  const close = reply.lastIndexOf('```');
  if (close === -1) return null;
  const open = reply.lastIndexOf('```', Math.max(0, close - 3));
  if (open === -1 || open === close) return null;
  const line = lastNonEmptyLine(reply.slice(0, open));
  return line ? line.match(tagRe) : null;
}

export function createParseActionTag(grammar: ActionTagGrammar): (reply: string) => ParsedActionTag {
  const re = new RegExp(
    `${ACTION_HEADER}\\s*(${grammar.actions})` +
      `${grammar.targetPattern ?? ''}${grammar.target2Pattern ?? ''}${grammar.filePattern ?? ''}\\s*\\]`,
    'i',
  );
  return (reply: string) => {
    const m =
      lastNonEmptyLine(reply).match(re) ??
      lastFencedMatch(reply, re) ??
      lastLineBeforeTrailingFence(reply, re);
    return {
      action: (m?.[1] ?? 'none').toLowerCase(),
      target: m?.[2] ?? null,
      target2: m?.[3] ?? null,
      file: m?.[4] ?? null,
      rawTag: m?.[0]?.trim() ?? null,
    };
  };
}

/**
 * Auto-correction note for one matched action tag: null when the raw tag
 * is the canonical form, otherwise the raw tag text so the UI can show
 * what was corrected.
 */
export function actionTagNote(raw: string | undefined, canonical: string): string | null {
  if (!raw) return null;
  const tag = raw.trim();
  return tag === canonical ? null : tag;
}
/**
 * Shared frame for the apps' action-tag instruction
 * blocks (the LibreOffice writer/calc/impress adapters were ~60%
 * identical prose). The builder assembles the fixed protocol frame —
 * the header, the [ACTION: none] line, the "Rules for document
 * actions:" section with the shared tag/apply/multi-edit rules — around
 * the module's own action descriptions and content-format lines.
 */
export interface ActionInstructionsSpec {
  /**
   * The module's action-tag lines, starting with its [ACTION: none]
   * line and followed by one entry per action (wrapped at ~76 chars).
   */
  actions: readonly string[];
  /** The "Content format (```...)" paragraph lines. */
  contentFormat: readonly string[];
  /**
   * How applied edits are recoverable: 'tracked-changes' (Writer/Calc:
   * recorded in Edit > Track Changes) or 'undo-only' (Impress/Draw: one
   * undo step per edit).
   */
  undoMode: 'tracked-changes' | 'undo-only';
  /**
   * Module-specific rules placed BEFORE the shared rules (e.g. the
   * "[pN] ids" context line).
   */
  leadRules?: readonly string[];
  /** Module-specific rules placed AFTER the shared rules. */
  rules?: readonly string[];
  /**
   * Tail of the shared multi-edit rule after "re-prompts you with" —
   * may embed '\n  ' continuation indents to keep the wrapped width
   * (e.g. 'fresh paragraph\n  numbers for the next edit.').
   */
  rePrompt: string;
}

export function actionInstructions(spec: ActionInstructionsSpec): string {
  const liveRule =
    spec.undoMode === 'tracked-changes'
      ? [
          '- The action is applied to the LIVE document, recorded as a tracked',
          '  change the user can accept or reject in Edit > Track Changes.',
        ]
      : [
          '- The action is applied to the LIVE document. These modules have no',
          '  change tracking: each edit is a single undo step the user can',
          '  revert with the app\u2019s Undo button.',
        ];
  return [
    'Decide yourself what the user wants, and END your reply with exactly one',
    'of these action tags on its own last line:',
    ...spec.actions,
    '',
    ...spec.contentFormat,
    '',
    'Rules for document actions:',
    ...(spec.leadRules ?? []),
    '- The action tag must be the very last line of your reply.',
    ...liveRule,
    ...(spec.rules ?? []),
    '- When one request needs SEVERAL edits, apply the FIRST edit now and',
    `  end with its action tag; the app re-prompts you with ${spec.rePrompt}`,
  ].join('\n');
}
