import { describe, expect, it } from 'vitest';
import {
  assemblePasteDocument,
  extractBodyLayouts,
  findMarkupProblems,
  buildDocumentContext,
  renderOutline,
  splitTopLevelLayouts,
  splitTopLevelParagraphs,
  isEmptyParagraphBlock,
  normalizeMarkupBlock,
  stripTrackedDeletions,
  extractFormulaContents,
} from '../src/lyx/context.js';
import { parse } from '../src/lyx/parser.js';
import { LYX_MARKUP_KNOWLEDGE } from '../src/lyx/knowledge.js';

const HEADER = [
  '#LyX 2.5 created this file. For more info see https://www.lyx.org/',
  '\\lyxformat 643',
  '\\begin_document',
  '\\begin_header',
  '\\textclass article',
  '\\end_header',
].join('\n');

describe('assemblePasteDocument', () => {
  it('produces a strict-parseable document (regression: \\b escape bug)', () => {
    const doc = assemblePasteDocument(HEADER, '\\begin_layout Standard\nHello\n\\end_layout');
    expect(doc).toContain('\\begin_body');
    expect(doc).toContain('\\end_body');
    expect(doc).toContain('\\end_document');
    expect(() => parse(doc)).not.toThrow();
  });
});

describe('extractBodyLayouts', () => {
  it('extracts from a ```lyx fenced block', () => {
    const reply =
      'Sure!\n```lyx\n\\begin_layout Standard\nHi\n\\end_layout\n```\nDone.';
    expect(extractBodyLayouts(reply)).toBe('\\begin_layout Standard\nHi\n\\end_layout');
  });

  it('extracts the body from a full document', () => {
    const doc = `${HEADER}\n\n\\begin_body\n\n\\begin_layout Standard\nHi\n\\end_layout\n\n\\end_body\n\\end_document\n`;
    expect(extractBodyLayouts(doc)).toBe('\\begin_layout Standard\nHi\n\\end_layout');
  });

  it('returns null when there is no lyx content', () => {
    expect(extractBodyLayouts('just prose, no markup')).toBeNull();
  });

  it('recovers an UNCLOSED ```lyx fence (truncated closing fence)', () => {
    const reply =
      'Sure!\n```lyx\n\\\\begin_layout Standard\nHi\n\\\\end_layout\n[ACTION: insert-top]';
    expect(extractBodyLayouts(reply)).toBe('\\\\begin_layout Standard\nHi\n\\\\end_layout\n[ACTION: insert-top]');
  });
});

describe('findMarkupProblems', () => {
  it('accepts valid LyX token format', () => {
    const body = '\\begin_layout Standard\n\\emph on\nHi\n\\emph default\n there\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('rejects LaTeX-style inline commands', () => {
    const body = '\\begin_layout Standard\n\\emph{Hi} there\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toMatch(/LaTeX-style/);
  });

  it('rejects content without layouts', () => {
    expect(findMarkupProblems('plain text')).toContainEqual(
      'No \\begin_layout block found.',
    );
  });

  it('rejects literal $...$ math in text (lost equation format inside notes)', () => {
    // Raw $x^2$ inside a Note's Plain Layout renders as plain characters.
    const body =
      '\\begin_layout Standard\n' +
      '\\begin_inset Note Note\nstatus open\n\n\\begin_layout Plain Layout\n' +
      'TODO: verify $x^2$ here.\n\\end_layout\n\n\\end_inset\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Literal $...$ math'))).toBe(true);
  });

  it('accepts a Formula inset nested inside a Note', () => {
    const body =
      '\\begin_layout Standard\n' +
      '\\begin_inset Note Note\nstatus open\n\n\\begin_layout Plain Layout\n' +
      'TODO: verify \n\\begin_inset Formula $x^2$\n\\end_inset\n here.\n' +
      '\\end_layout\n\n\\end_inset\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('rejects an inset missing its inner layout (renders empty)', () => {
    const body =
      '\\begin_layout Standard\n\\begin_inset Note Note\nstatus open\n\n\\end_inset\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('will render EMPTY'))).toBe(true);
  });

  it('rejects empty insets', () => {
    const body =
      '\\begin_layout Standard\n\\begin_inset Formula $x$\n\\end_inset\n\\end_layout';
    // Formula is opaque (content on the begin line) - fine.
    expect(findMarkupProblems(body)).toEqual([]);
    const empty =
      '\\begin_layout Standard\n\\begin_inset Note Note\n\\end_inset\n\\end_layout';
    expect(findMarkupProblems(empty).some((p) => p.includes('Empty inset'))).toBe(true);
  });

  it('accepts a well-formed Note inset', () => {
    const body = [
      '\\begin_layout Standard',
      '\\begin_inset Note Note',
      'status open',
      '',
      '\\begin_layout Plain Layout',
      'A note.',
      '\\end_layout',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('rejects malformed include insets (live bug 2026-12-26: bare Include type + LaTeX \\include on the begin line)', () => {
    // The agent emitted this hybrid; the paste "applied" but nothing
    // visible landed in LyX.
    const bad = [
      '\\begin_layout Standard',
      '\\begin_inset Include \\include{ch-overview.lyx}',
      'preview false',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    const problems = findMarkupProblems(bad);
    expect(problems.some((p) => p.includes('Malformed include inset'))).toBe(true);
    expect(problems.some((p) => p.includes('CommandInset include'))).toBe(true);
  });

  it('accepts a well-formed CommandInset include', () => {
    const good = [
      '\\begin_layout Standard',
      '\\begin_inset CommandInset include',
      'LatexCommand include',
      'filename "chapter1.lyx"',
      'literal "true"',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(good)).toEqual([]);
  });

  it('does not flag raw \\include inside an ERT inset (legitimate LaTeX)', () => {
    const ert = [
      '\\begin_layout Standard',
      '\\begin_inset ERT',
      'status collapsed',
      '',
      '\\begin_layout Plain Layout',
      '\\include{chapter1.lyx}',
      '\\end_layout',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(ert)).toEqual([]);
  });

  it('still flags a raw \\include{...} near the begin_inset line (bounded gap, #153)', () => {
    // The gap bound ({0,200}) must not lose realistic detections: the
    // live-observed bad markup had the \include right next to \begin_inset.
    const bad = [
      '\\begin_layout Standard',
      '\\begin_inset CommandInset ref \\input{chap.lyx}',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(bad).some((p) => p.includes('CommandInset include'))).toBe(true);
  });

  it('stays linear on a pathological single line with many begin_inset (#153)', () => {
    // The old unbounded [^\n]* backtracked over every start position of this
    // line (quadratic, seconds); the bounded gap scans at most 200 chars per
    // position. The near-miss \includeX at the end forces full backtracking
    // on the old regex.
    const line = '\\begin_inset '.repeat(8000) + '\\includeX';
    const body = '\\begin_layout Standard\n' + line + '\n\\end_layout';
    const start = Date.now();
    findMarkupProblems(body);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('findMarkupProblems — spaces around inline insets', () => {
  it('flags a word glued before an inline Formula', () => {
    const body =
      '\\begin_layout Standard\nThe value is\n\\begin_inset Formula $x$\n\\end_inset\n.\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space before'))).toBe(true);
  });

  it('flags a word glued after an inline Formula', () => {
    const body =
      '\\begin_layout Standard\nThe value is \n\\begin_inset Formula $x$\n\\end_inset\nand more text\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space after'))).toBe(true);
  });

  it('flags text glued to a cross-reference inset', () => {
    const body = [
      '\\begin_layout Standard',
      'See section',
      '\\begin_inset CommandInset ref',
      'LatexCommand ref',
      'reference "sec:x"',
      '',
      '\\end_inset',
      'for details',
      '\\end_layout',
    ].join('\n');
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space before'))).toBe(true);
    expect(problems.some((p) => p.includes('Missing space after'))).toBe(true);
  });

  it('accepts explicit spaces around an inline Formula', () => {
    const body =
      '\\begin_layout Standard\nThe value is \n\\begin_inset Formula $x$\n\\end_inset\n and more text\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('accepts punctuation directly after an inset', () => {
    const body =
      '\\begin_layout Standard\nThe value is \n\\begin_inset Formula $x$\n\\end_inset\n.\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('leaves Foot insets attached to their word', () => {
    const body = [
      '\\begin_layout Standard',
      'A claim',
      '\\begin_inset Foot',
      'status collapsed',
      '',
      '\\begin_layout Plain Layout',
      'The source.',
      '\\end_layout',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('leaves label insets glued to their heading', () => {
    const body = [
      '\\begin_layout Section',
      'My Section',
      '\\begin_inset CommandInset label',
      'LatexCommand label',
      'name "sec:x"',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('still flags when blank lines separate the text and the inset', () => {
    const body =
      '\\begin_layout Standard\nThe value is\n\n\\begin_inset Formula $x$\n\\end_inset\n\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space before'))).toBe(true);
  });
});

describe('findMarkupProblems — line breaks are not spaces', () => {
  it('flags a sentence glued across a line break (no edge space)', () => {
    // Live bug 2026-11-22: "probability space.\nThe central idea" pasted
    // as "probability space.The central idea" in the saved .lyx file.
    const body =
      '\\begin_layout Standard\nFirst sentence.\nSecond sentence\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space at a line break'))).toBe(true);
  });

  it('accepts a trailing space on the first line', () => {
    const body =
      '\\begin_layout Standard\nFirst sentence. \nSecond sentence\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('accepts a leading space on the second line', () => {
    const body =
      '\\begin_layout Standard\nFirst sentence.\n Second sentence\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('flags across a blank line too (blank line is a separator, not a space)', () => {
    const body =
      '\\begin_layout Standard\nFirst sentence.\n\nSecond sentence\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space at a line break'))).toBe(true);
  });

  it('does not flag inset property lines (status/key/LatexCommand are syntax)', () => {
    const body = [
      '\\begin_layout Standard',
      'See ',
      '\\begin_inset CommandInset citation',
      'LatexCommand citep',
      'key "Demey2014"',
      'literal "false"',
      '',
      '\\end_inset',
      ' for details.',
      '\\end_layout',
    ].join('\n');
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('flags a glued joint inside a Note inset inner layout', () => {
    const body = [
      '\\begin_layout Standard',
      '\\begin_inset Note Note',
      'status open',
      '',
      '\\begin_layout Plain Layout',
      'First note sentence.',
      'Second note sentence',
      '\\end_layout',
      '',
      '\\end_inset',
      '\\end_layout',
    ].join('\n');
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space at a line break'))).toBe(true);
  });

  it('does not double-flag joints already covered by the inset checks', () => {
    const body =
      '\\begin_layout Standard\nThe value is\n\\begin_inset Formula $x$\n\\end_inset\nand more\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Missing space at a line break'))).toBe(false);
    expect(problems.some((p) => p.includes('Missing space before'))).toBe(true);
    expect(problems.some((p) => p.includes('Missing space after'))).toBe(true);
  });
});

describe('LYX_MARKUP_KNOWLEDGE spacing rules', () => {
  it('teaches explicit spaces around inline insets (guard against editors stripping them)', () => {
    // "is" carries a trailing space before the inset (the ${' '} in the
    // template literal renders as one real space).
    expect(LYX_MARKUP_KNOWLEDGE).toMatch(/The energy is \n/);
    // "and" starts with a real leading space after \end_inset.
    expect(LYX_MARKUP_KNOWLEDGE).toMatch(/\\end_inset\n {3}and it is conserved\./);
    // The URL example shows the space between "See" and the inset.
    expect(LYX_MARKUP_KNOWLEDGE).toMatch(/See \n {2}\\begin_inset Flex URL/);
  });

  it('teaches that a line break is never a space (live bug 2026-11-22)', () => {
    expect(LYX_MARKUP_KNOWLEDGE).toMatch(/LINE BREAKS ARE NEVER SPACES/);
    // The example shows a real trailing space after the first sentence.
    expect(LYX_MARKUP_KNOWLEDGE).toMatch(/First sentence\. \n {2}Second sentence/);
  });
});

describe('buildDocumentContext', () => {
  const doc = [
    HEADER,
    '',
    '\\begin_body',
    '',
    '\\begin_layout Section',
    'Intro',
    '\\end_layout',
    '',
    '\\begin_layout Standard',
    'Body text here.',
    '\\end_layout',
    '',
    '\\end_body',
    '\\end_document',
    '',
  ].join('\n');

  it('builds an addressed outline', () => {
    const ctx = buildDocumentContext(doc);
    expect(ctx.outline).toEqual([
      expect.objectContaining({ id: 'p1', layout: 'Section', depth: 0 }),
      expect.objectContaining({ id: 'p2', layout: 'Standard', depth: 0, preview: 'Body text here.' }),
    ]);
    expect(ctx.textclass).toBe('article');
    expect(ctx.formatVersion).toBe('643');
  });

  it('renders the outline with ids', () => {
    const ctx = buildDocumentContext(doc);
    expect(renderOutline(ctx.outline)).toContain('[p1] (Section)');
    expect(renderOutline(ctx.outline)).toContain('[p2] (Standard)');
  });

  it('renders the outline with 1-based L<line> anchors', () => {
    const ctx = buildDocumentContext(doc);
    const out = renderOutline(ctx.outline);
    // doc: HEADER is 6 lines, blank (7), \begin_body (8), blank (9),
    // \begin_layout Section at 1-based line 10 (0-based index 9).
    expect(out).toContain('[p1] (Section) L10');
    expect(ctx.outline[0].line).toBe(9); // 0-based parser line
  });

  it('shows the LIVE text of a tracked-changed paragraph, not the deleted text', () => {
    // Live 2026-11-22: a tracked rewrite-at stores \change_deleted (old)
    // + \change_inserted (new) in one layout; the outline preview must be
    // the live (inserted) text — the cursor walk and clipboard see only that.
    const tracked = [
      HEADER,
      '',
      '\\begin_body',
      '',
      '\\begin_layout Standard',
      '',
      '\\change_deleted 563965142 1795369421',
      'Old text that was replaced.',
      '\\change_inserted 563965142 1795369421',
      'Fresh live text.',
      '\\change_unchanged',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
    ].join('\n');
    const ctx = buildDocumentContext(tracked);
    expect(ctx.outline).toHaveLength(1);
    expect(ctx.outline[0].preview).toBe('Fresh live text.');
  });

  it('skips truly empty paragraphs so [pN] matches the live paragraph walk (live-found 2026-11-23)', () => {
    // LyX's `paragraph-down` does not stop on an empty paragraph
    // (live-verified on LyX 2.5: Alpha/EMPTY/Beta/Gamma walks as 3 rows), and
    // delete-at leaves exactly such an empty shell in the saved file when
    // the merge-away is tracked/not applied. Counting shells in the outline
    // shifted every [pN] above them by one ("[p62] should start with X but
    // landed on the next paragraph" — PLEE article run 2026-11-23).
    const withShell = [
      HEADER,
      '',
      '\\begin_body',
      '',
      '\\begin_layout Standard',
      'Alpha one',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      'Beta two',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
      '',
    ].join('\n');
    const ctx = buildDocumentContext(withShell);
    expect(ctx.outline.map((e) => e.preview)).toEqual(['Alpha one', 'Beta two']);
    expect(ctx.outline.map((e) => e.id)).toEqual(['p1', 'p2']);
  });

  it('keeps inset-only paragraphs (Newpage/Separator) as outline rows', () => {
    // An inset is live buffer content: the walk stops there, so the outline
    // must count these even though the text preview is empty.
    const withInsetOnly = [
      HEADER,
      '',
      '\\begin_body',
      '',
      '\\begin_layout Standard',
      'Alpha one',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '\\begin_inset Separator plain',
      '\\end_inset',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      'Beta two',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
      '',
    ].join('\n');
    const ctx = buildDocumentContext(withInsetOnly);
    expect(ctx.outline.map((e) => e.preview)).toEqual(['Alpha one', '', 'Beta two']);
  });

  it('skips tracked-deleted shells (a change_deleted-only paragraph is empty in the live buffer)', () => {
    const shell = [
      HEADER,
      '',
      '\\begin_body',
      '',
      '\\begin_layout Standard',
      'Alpha one',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '\\change_deleted 563965142 1795369421',
      'Deleted Spanish note.',
      '\\change_unchanged',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      'Beta two',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
      '',
    ].join('\n');
    const ctx = buildDocumentContext(shell);
    expect(ctx.outline.map((e) => e.preview)).toEqual(['Alpha one', 'Beta two']);
  });

  it('stripTrackedDeletions drops deleted segments and markers, keeps inserted content', () => {
    const raw = [
      '\\begin_layout Standard',
      '\\change_deleted 1 2',
      'gone',
      '\\change_inserted 1 2',
      'kept',
      '\\change_unchanged',
      '\\end_layout',
      '',
      '\\change_deleted 1 2',
      '\\begin_layout Standard',
      'whole paragraph deleted',
      '\\end_layout',
      '\\change_accepted 1 2',
      '\\begin_layout Standard',
      'survivor',
      '\\end_layout',
    ].join('\n');
    expect(stripTrackedDeletions(raw)).toBe(
      ['\\begin_layout Standard', 'kept', '\\end_layout', '', '\\begin_layout Standard', 'survivor', '\\end_layout'].join('\n'),
    );
  });

  it('omits inset property syntax from previews (status / LatexCommand args)', () => {
    // Regression: the parser stores inset lines like `status open` and
    // `LatexCommand citep` / `key "..."` as plain text children of the
    // inset block; the preview must not show them (they shift the fuzzy
    // verification windows and broke paragraph targeting on real docs).
    const withNote =
      HEADER +
      [
        '',
        '\\begin_body',
        '',
        '\\begin_layout Standard',
        '\\begin_inset Note Note',
        'status open',
        '',
        '\\begin_layout Plain Layout',
        'This is the visible note text.',
        '',
        '\\end_layout',
        '',
        '\\end_inset',
        '\\end_layout',
        '',
        '\\begin_layout Standard',
        'Regular text with a citation',
        '\\begin_inset LatexCommand citep',
        'key "Fitting20051"',
        'literal "false"',
        '\\end_inset',
        ' trailing words.',
        '\\end_layout',
        '',
        '\\end_body',
        '\\end_document',
        '',
      ].join('\n');
    const ctx = buildDocumentContext(withNote);
    expect(ctx.outline[0].preview).toBe('This is the visible note text.');
    expect(ctx.outline[1].preview).toBe('Regular text with a citation trailing words.');
    // Sanity: neither preview leaks file syntax.
    for (const p of ctx.outline) {
      expect(p.preview).not.toMatch(/status open/);
      expect(p.preview).not.toMatch(/LatexCommand/);
      expect(p.preview).not.toMatch(/literal "false"/);
    }
  });

  it('keeps paragraph text that merely starts with inset-property-like words', () => {
    // Regression guard: the inset-syntax filter only applies INSIDE inset
    // blocks; a paragraph's own text starting with e.g. "Name of the
    // project" must survive.
    const doc2 =
      HEADER +
      '\n\n\\begin_body\n\n\\begin_layout Standard\nName of the project is important.\n\\end_layout\n\n\\end_body\n\\end_document\n';
    const ctx = buildDocumentContext(doc2);
    expect(ctx.outline[0].preview).toContain('Name of the project is important.');
  });

  it('omits quoted CommandInset arguments from previews (ref properties)', () => {
    // Regression (live failure, 2026-10-10): a paragraph "Let [Formula] be
    // the polynomial justification for [ref eq:LotJ]…" leaked
    // `reference "eq:LotJ"`, `plural "false"`, `caps "false"`,
    // `noprefix "false"`, `nolink "false"` into its preview. Those
    // invisible property lines poisoned the fuzzy verification windows
    // and paragraph targeting failed on the RIGHT paragraph.
    const doc3 =
      HEADER +
      [
        '',
        '\\begin_body',
        '',
        '\\begin_layout Standard',
        'Let ',
        '\\begin_inset Formula $S=\\big(a\\cdot t\\big)$',
        '\\end_inset',
        '',
        ' be the polynomial justification for ',
        '\\begin_inset CommandInset ref',
        'LatexCommand ref',
        'reference "eq:LotJ"',
        'plural "false"',
        'caps "false"',
        'noprefix "false"',
        'nolink "false"',
        '',
        '\\end_inset',
        '',
        ', the statement ',
        '\\begin_inset Formula $S:\\varphi$',
        '\\end_inset',
        '',
        ' is derivable, and it is possible to assign to it a probability.',
        '\\end_layout',
        '',
        '\\end_body',
        '\\end_document',
        '',
      ].join('\n');
    const ctx = buildDocumentContext(doc3);
    const preview = ctx.outline[0].preview;
    expect(preview).toBe(
      'Let be the polynomial justification for , the statement is derivable, and it is possible to assign to it a probability.',
    );
    for (const p of ctx.outline) {
      expect(p.preview).not.toMatch(/plural|noprefix|nolink|reference "eq/);
    }
  });

  it('keeps quoted prose inside insets that merely looks like a property', () => {
    // Only the exact `name "value"` property form is dropped; real prose
    // inside a note (e.g. "after the proof we …") must survive.
    const doc4 =
      HEADER +
      [
        '',
        '\\begin_body',
        '',
        '\\begin_layout Standard',
        '\\begin_inset Note Note',
        'status open',
        '',
        '\\begin_layout Plain Layout',
        'After the proof we can still say reference "eq:LotJ" in prose.',
        '\\end_layout',
        '',
        '\\end_inset',
        '\\end_layout',
        '',
        '\\end_body',
        '\\end_document',
        '',
      ].join('\n');
    const ctx = buildDocumentContext(doc4);
    expect(ctx.outline[0].preview).toContain('After the proof we can still say');
  });
});
describe('splitTopLevelLayouts / normalizeMarkupBlock', () => {
  const body = [
    '\\begin_layout Standard',
    'First paragraph ',
    '\\begin_inset Note Note',
    'status open',
    '',
    '\\begin_layout Plain Layout',
    'Inner note text.',
    '\\end_layout',
    '',
    '\\end_inset',
    ' trailing.',
    '\\end_layout',
    '',
    '\\begin_layout Section',
    'Second block',
    '\\end_layout',
  ].join('\n');

  it('splits top-level blocks but not inset-inner layouts', () => {
    const blocks = splitTopLevelLayouts(body);
    expect(blocks.length).toBe(2);
    expect(blocks[0]).toContain('\\begin_inset Note Note');
    expect(blocks[0]).toContain('\\begin_layout Plain Layout'); // stays inside block 1
    expect(blocks[0]).not.toContain('\\begin_layout Standard\\n'); // single start line
    expect(blocks[1]).toContain('Second block');
  });

  it('handles CRLF input like the Windows clipboard', () => {
    const blocks = splitTopLevelLayouts(body.replace(/\n/g, '\r\n'));
    expect(blocks.length).toBe(2);
  });

  it('normalizes markup blocks whitespace-insensitively', () => {
    const a = normalizeMarkupBlock('\\begin_layout Standard\r\nHi   \n \nthere.\n');
    const b = normalizeMarkupBlock('\\begin_layout Standard\nHi\nthere.');
    expect(a).toBe(b);
  });

  it('strips trailing tabs and unicode spaces per line (trimEnd semantics)', () => {
    // Code-scanning #144: the per-line strip must stay linear (trimEnd), not
    // a backtracking regex — semantics unchanged.
    const a = normalizeMarkupBlock('\\begin_layout Standard\nHi\t \u00a0\nthere.\n');
    const b = normalizeMarkupBlock('\\begin_layout Standard\nHi\nthere.');
    expect(a).toBe(b);
  });

  it('strips change-tracking markers when normalizing (tracked paste == plain paste)', () => {
    // With change tracking ON, LyX wraps pasted content in change_inserted —
    // the saved file block must still compare equal to the pasted payload block.
    const tracked = normalizeMarkupBlock(
      '\\begin_layout Standard\n\\change_inserted 563965142 1794167887\nTEST REWRITE\n\\end_layout',
    );
    const plain = normalizeMarkupBlock('\\begin_layout Standard\nTEST REWRITE\n\\end_layout');
    expect(tracked).toBe(plain);
  });

  it('round-trips paragraphs extracted from a full document', () => {
    const doc =
      HEADER +
      '\n\n\\begin_body\n\n' +
      body +
      '\n\n\\end_body\n\\end_document\n';
    const blocks = splitTopLevelLayouts(extractBodyLayouts(doc) ?? '');
    expect(blocks.length).toBe(2);
    const firstBlock = body.split('\n').slice(0, 12).join('\n');
    expect(normalizeMarkupBlock(blocks[0] ?? '')).toBe(normalizeMarkupBlock(firstBlock));
  });
});

describe('splitTopLevelParagraphs / isEmptyParagraphBlock', () => {
  it('drops empty and tracked-deleted blocks, keeps inset-only blocks', () => {
    const body = [
      '\\begin_layout Standard',
      'Alpha one',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '\\change_deleted 1 2',
      'gone',
      '\\change_unchanged',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '\\begin_inset Newpage newpage',
      '\\end_inset',
      '',
      '',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      'Beta two',
      '\\end_layout',
    ].join('\n');
    const blocks = splitTopLevelParagraphs(body);
    expect(blocks.length).toBe(3);
    expect(blocks[0]).toContain('Alpha one');
    expect(blocks[1]).toContain('\\begin_inset Newpage newpage');
    expect(blocks[2]).toContain('Beta two');
  });

  it('isEmptyParagraphBlock: text vs properties vs insets', () => {
    expect(isEmptyParagraphBlock('\\begin_layout Standard\n\n\\end_layout')).toBe(true);
    expect(isEmptyParagraphBlock('\\begin_layout Standard\n\\series bold\n\\end_layout')).toBe(true);
    expect(isEmptyParagraphBlock('\\begin_layout Standard\nHello.\n\\end_layout')).toBe(false);
    expect(
      isEmptyParagraphBlock('\\begin_layout Standard\n\\begin_inset Separator plain\n\\end_inset\n\\end_layout'),
    ).toBe(false);
    expect(
      isEmptyParagraphBlock('\\begin_layout Standard\n\\change_deleted 1 2\nGone.\n\\change_unchanged\n\\end_layout'),
    ).toBe(true);
  });
});

describe('findMarkupProblems — doubled backslashes in Formula insets', () => {
  it('rejects a doubled backslash inside an inline Formula (renders as letters)', () => {
    // Agent emitted a formula with doubled backslashes; LyX reads a doubled
    // backslash in math as a line break, so the command name renders as literal
    // letters — live-reported in the thesis main body: 'Fmmapstomathbb{R}'.
    const body =
      '\\begin_layout Standard\nLa función \n\\begin_inset Formula $P:Fm\\\\mapsto\\\\mathbb{R}$\n\\end_inset\n.\n\\end_layout';
    const problems = findMarkupProblems(body);
    expect(problems.some((p) => p.includes('Doubled backslash'))).toBe(true);
  });

  it('accepts single backslashes in a Formula inset', () => {
    const body =
      '\\begin_layout Standard\nLa función \n\\begin_inset Formula $\\rho: \\wp(Fm) \\mapsto [0,1]$\n\\end_inset\n.\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('accepts a legit display-math row break (doubled backslash before end-of-row $)', () => {
    const body =
      '\\begin_layout Plain Layout\n\\begin_inset Formula $\n\\[\n\\begin{alignedat}{1}a &= b\\\\$\n= & c$\n\\end{alignedat}$\n$\n\\end_inset\n\\end_layout';
    expect(findMarkupProblems(body)).toEqual([]);
  });

  it('extractFormulaContents reads inline and display formulas', () => {
    const body =
      '\\begin_layout Standard\n\\begin_inset Formula $x^2$\n\\end_inset\n\\end_layout\n\\begin_layout Plain Layout\n\\begin_inset Formula $\n$\n\\begin{alignedat}{1}a &= b$\n\\end{alignedat}$\n$\n\\end_inset\n\\end_layout';
    const formulas = extractFormulaContents(body);
    expect(formulas).toHaveLength(2);
    expect(formulas[0]).toBe('$x^2$');
    expect(formulas[1]).toContain('alignedat');
  });
});


describe('outline previews skip inset property lines', () => {
  it('drops "preview false" property lines inside insets (live bug 2026-12-26: previews read "previewfalse" and verification compared garbage)', () => {
    const doc = [
      HEADER,
      '',
      '\\begin_body',
      '',
      '\\begin_layout Standard',
      '\\begin_inset CommandInset include',
      'LatexCommand include',
      'filename "chapter1.lyx"',
      'literal "true"',
      'preview false',
      '',
      '\\end_inset',
      'Real visible text.',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
      '',
    ].join('\n');
    const ctx = buildDocumentContext(doc);
    expect(ctx.outline).toHaveLength(1);
    expect(ctx.outline[0]!.preview).not.toContain('preview');
    expect(ctx.outline[0]!.preview).not.toContain('LatexCommand');
    expect(ctx.outline[0]!.preview).not.toContain('filename');
    expect(ctx.outline[0]!.preview).toContain('Real visible text.');
  });
});
