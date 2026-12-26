/**
 * Curated LyX markup knowledge attached to agent prompts.
 *
 * LLMs know LaTeX well but NOT the .lyx internal format. This cheat-sheet
 * closes that gap (the "specialize the agent" piece, in the spirit of
 * domain-focused tools like WordPress Studio): every construct here was
 * verified against LyX 2.5 output. Keep it short — it ships with every
 * Insert/Rewrite prompt.
 *
 * The SPACES AROUND INSETS and URL examples carry SIGNIFICANT trailing /
 * leading spaces. Trailing spaces are written as ${' '} interpolation so
 * editors cannot strip them; tests in test/context.test.ts guard them.
 */

export const LYX_MARKUP_KNOWLEDGE = `LyX internal markup (.lyx) cheat-sheet — you MUST follow these conventions:

STRUCTURE
- Paragraphs are: \\begin_layout <Name>\\n...content...\\n\\end_layout
- Common layout names: Standard, Section, Subsection, Itemize, Enumerate, Description, Quote.
- Lists: wrap items in \\begin_deeper ... \\end_deeper inside the list layout.
- Escape a literal backslash in text as \\backslash on its own line.

EMPHASIS (token format, NEVER LaTeX \\emph{...})
  \\emph on
  emphasized text
  \\emph default
   normal text continues
Similarly: \\series bold on ... \\series default; \\shape italic on ... \\shape default.

MATH (inline)
  \\begin_inset Formula $x^2 + y^2$
  \\end_inset
  Formula content is LaTeX with SINGLE backslashes:
  \\begin_inset Formula $\\rho: \\wp(Fm) \\mapsto [0,1]$
  \\end_inset
  NEVER double the backslashes ($\\\\rho$): in math \\\\ is a line
  break, so the command name renders as literal letters and the equation
  loses its format (live bug: $P:Fm\\\\mapsto\\\\mathbb{R}$ pasted as
  the plain text "Fmmapstomathbb{R}").

FOOTNOTE
  \\begin_inset Foot
  status collapsed

  \\begin_layout Plain Layout
  The footnote text.
  \\end_layout

  \\end_inset

NOTE (the yellow inset)
  \\begin_inset Note Note
  status open

  \\begin_layout Plain Layout
  The note text.
  \\end_layout

  \\end_inset

NOTE WITH A FORMULA INSIDE (keep the Formula inset NESTED inside the
note's Plain Layout — raw $...$ text inside a note renders literally and
the equation loses its format)
  \\begin_inset Note Note
  status open

  \\begin_layout Plain Layout
  TODO: verify${' '}
  \\begin_inset Formula $x^2$
  \\end_inset
  ${' '}here.
  \\end_layout

  \\end_inset

URL / HYPERLINK
  \\begin_layout Standard
  See${' '}
  \\begin_inset Flex URL
  status collapsed

  \\begin_layout Plain Layout
  https://example.org
  \\end_layout

  \\end_inset
   for details.
  \\end_layout

CITATION (bibliography reference — use the keys in \\bibliography or cite insets already in the document)
  \\begin_inset CommandInset citation
  LatexCommand citep
  key "author2024"

  \\end_inset

  (Other LatexCommand values: citet, citeauthor, citeyear. Use a real key
  from the document; never invent one.)

NAMED REFERENCE TO A LABEL
  \\begin_inset CommandInset ref
  LatexCommand formatted
  reference "sec:method"

  \\end_inset


INCLUDE (multi-file master documents — pull a child .lyx file into the master)
  \\begin_layout Standard
  \\begin_inset CommandInset include
  LatexCommand include
  filename "chapter1.lyx"
  literal "true"

  \\end_inset
  \\end_layout

- The inset type is CommandInset include — NEVER a bare "\\begin_inset Include"
  and NEVER a raw LaTeX \\include{...} command (those render as literal text
  or error boxes, not as an include; live bug 2026-12-26).
- The child file name goes in the filename "..." property, relative to the
  master file, exactly as written on disk. The child file must ALREADY EXIST:
  create child .lyx files with your shell tools (complete valid .lyx documents
  with their own header and body) or ask the user — the app's file bridge
  refuses direct .lyx writes. LyX may normalize the inset properties on save.
- Include insets have NO inner Plain Layout and NO preview/status properties.

SPACES AROUND INSETS (the format has NO implicit spaces)
- A newline before \\begin_inset or after \\end_inset — and the blank line
  LyX itself writes after insets — is a separator, NOT a space:
  "word\\n\\begin_inset Formula $x$\\n\\end_inset\\n." renders as "wordx."
  The missing space is invisible in the raw markup.
- The space must be an explicit SPACE CHARACTER in the text: end the
  text line before the inset with a space, start the text line after it
  with one:
  \\begin_layout Standard
  The energy is${' '}
  \\begin_inset Formula $E=mc^{2}$
  \\end_inset
  ${' '}and it is conserved.
  \\end_layout
- Exceptions: no space next to punctuation (a "." right after
  \\end_inset), and a Foot inset attaches to its word like a footnote
  marker.

LINE BREAKS ARE NEVER SPACES (plain text, same rule)
- A newline between two text lines inside a paragraph renders as
  NOTHING: "First sentence.\\nSecond sentence" renders as
  "First sentence.Second sentence" (live bug 2026-11-22 — a missing
  space after "." is invisible in the raw markup).
- Always put the space as a real SPACE CHARACTER at the line edge: end
  the first line with a space or start the next line with one:
  \\begin_layout Standard
  First sentence.${' '}
  Second sentence
  \\end_layout

EVERY \\begin_inset with a body (Note, Foot, URL, ...) MUST contain a
\\begin_layout Plain Layout ... \\end_layout block inside it — an inset
without its inner layout renders EMPTY in LyX.`;

/** Full knowledge base for Chat context (includes addressing rules). */
export const CHAT_KNOWLEDGE = `${LYX_MARKUP_KNOWLEDGE}

ADDRESSING
- The document outline lists paragraphs as [pN] ids with layouts and a
  file-line anchor (L<line>).
- The [pN] ids are the ONLY valid paragraph addresses. Count top-level
  paragraphs exactly as the outline does — inset-inner layouts are NOT
  counted, and neither are TRULY EMPTY paragraphs (no text and no inset;
  LyX's cursor walk skips those too, e.g. shells left by deletions) — and
  never derive your own numbering from raw line counts. If
  you read the file by lines, map a line to its [pN] via the L<line>
  anchors, not by counting \\begin_layout occurrences.
- To suggest an edit, quote the [pN] id and show the replacement in a
  \`\`\`lyx fenced block.
- The [pN] ids address the CURRENT working file only (the "File:" line of
  the document context). In a multi-file document (a master with included
  chapters — the context lists the member files), READ the other files
  with your file tools, and when the user's request needs EDITS in another
  member file, first SWITCH to it with [ACTION: edit-file @ name]: the app
  opens that file in LyX and your next reply receives its fresh full
  outline, so its [pN] ids are exact. Never guess another file's paragraph
  numbers, and never open files in the LyX editor yourself: if the
  editor's active document moves mid-request unexpectedly, the app switches
  it back before applying your edit.`;