# AGENTS.md — ONLYOFFICE app (apps/onlyoffice)

Decisions, verified facts, and pitfalls for the ONLYOFFICE ACP Assist app.
Seeded 2026-11-01 from the Phase 0 probe session (user-approved). Product
build is NOT yet approved; `next-steps.md` (repo root) holds the plan and
current status. Everything below was live-verified against **ONLYOFFICE
Desktop Editors 10.0.0.169** (Qt5 + CEF/Chromium 109, Windows) using the
probe plugin (`spike/probe-plugin`, guid
`asc.{B4F7A1C2-3D4E-4F5A-9B6C-7D8E9F0A1B2C}` — still installed in the
user's editors) and the probe companion (`spike/probe-server/server.mjs`,
port 8791; log beside it).

## Environment facts

- Install dir: `C:\Program Files\ONLYOFFICE\DesktopEditors`
  (CEF shell `DesktopEditors.exe`; `editors\web-apps\` = the editor UI).
- User-installed plugins are extracted to
  `%LOCALAPPDATA%\ONLYOFFICE\DesktopEditors\data\sdkjs-plugins\{GUID}\`
  and load as iframes from a **file://** URL.
- The editor host page itself also runs from `file://`
  (`parentOrigin=file://`).
- `data\sdkjs-plugins\addons` is a small hash/registry FILE, not a folder:
  installed addons are pinned there by signature hashes → **manual
  sideloading by copying folders does not work; installs must go through
  the Plugin Manager .plugin upload.**

## Verified rules (numbered, LO-app convention)

1. **Transport works (the #1 unknown, resolved).** A plugin iframe
   (file:// origin) CAN `fetch()` a localhost companion over plain HTTP
   as long as the companion sends `Access-Control-Allow-Origin: *`.
   No mixed-content enforcement, no CORS pain. Measured ping RTT ~11ms.
   The companion owns the port — no discovery mechanism needed.
2. **Push channel: long-poll.** Plugin long-polls `GET /probe?wait=20`;
   companion queues commands via `POST /cmd`. Delivery latency ~5ms
   after queueing; full queue→execute→result-report round-trip ~60ms.
   This is the companion→plugin half of the bridge.
3. **`callCommand` callback: use the 4-arg form** —
   `callCommand(fn, false, false, cb)` — `cb` receives the value
   returned by `fn`. Worked on first call in 10.0. (3-arg form untested;
   probe had a timeout-based fallback that never fired.)
4. **One `callCommand` = one undo step.** After an insert via
   callCommand, the quick-access Undo button went disabled→enabled, and
   a single Ctrl+Z reverted the whole insert (verified by re-reading
   the document: 2 paragraphs → 1). The single-undo-edit principle from
   the LO app carries over.
5. **`attachEvent("onSelectionChange"|"onChangeContent"|"onCursorMove")`
   is a trap**: it accepts the names without throwing, but the events
   never fire — neither on callCommand edits nor on real user typing.
   Negative result, live-verified twice. Do not build on these.
6. **Live selection updates must come from polling** (or from config
   `events`, untested). A 2s poll of
   `executeMethod("GetSelectionType")` + `executeMethod("GetSelectedText")`
   works: both methods return values via callback, and change-detection
   + reporting to the companion was verified (baseline snapshot
   reported). GetSelectedText returns "" until an actual selection
   exists.
7. **Document reads:** inside callCommand,
   `Api.GetDocument().GetElementsCount()` +
   `GetElement(i).GetText()` yields indexed paragraphs — the [pN]
   addressing scheme of the LO app maps directly. Quirk: `GetText()`
   returns `\r\r\n` line endings on 10.0 — normalize when diffing.
8. **Insert at cursor:** `Api.CreateParagraph()` + `AddText()` +
   `oDocument.InsertContent([oParagraph])` inside one callCommand.
9. **Visual plugins mount a left sidebar** (`isVisual: true`,
   `isInsideMode: true` in config.json) — the chat-panel shape works
   out of the box; the plugin's iframe content (buttons, log) is
   exposed to Windows accessibility, so the editor UI is scriptable.
10. **Distribution needs no approval:** zip the plugin folder, rename
    the extension to `.plugin`, Plugin Manager → "Install plugin
    manually" → file dialog (already filtered to `*.plugin`) → the
    plugin is installed instantly, appears in the Plugins tab, no
    restart, no signing, no marketplace. (Marketplace listing is a
    separate, curated PR process — see root next-steps.md.)
11. **Automation gotcha:** the Plugin Manager dialog overlay covers the
    toolbar — close it before clicking toolbar buttons, or clicks land
    on the overlay.
12. **CEF/Qt automation gotcha (computer-use):** clicks into the web
    area do NOT register while the window is occluded/backgrounded;
    they work when the window is foreground. Drive the app only while
    it is visible/foreground.

## Bridge v0 (Phase 1) — verified 2026-11-01 night

Product code: `bridge-plugin/` (guid
`asc.{7E2F9A41-6B3C-4D58-9E7A-1F4B8C6D2E39}`, installed in the user's
editors as "ACP Assist Bridge"); test companion
`spike/bridge-server/server.mjs` (port 8792, stop after sessions —
restart with `node server.mjs`). Live-tested end-to-end in Writer:

13. **The bridge protocol works over the long-poll channel.** Wire
    surface: `POST /bridge/hello` (plugin announces editor type), `GET
    /bridge/next` (long-poll job `{id, op, args}`), `POST
    /bridge/result` (`{id, ok, data|error}`), `POST /bridge/event`
    (selection-change from the 2s poll). Drive→result round-trip is
    ~50–150ms per op.
14. **All Writer ops verified**: `insert` (InsertContent at cursor),
    `insertAfter {index}` (via `ApiDocument.AddElement(nPos, oElement)`
    — inherited from ApiDocumentContent), `rewriteAt {index}`
    (`RemoveElement(nPos)` + `AddElement(nPos, new)` inside ONE
    callCommand), `deleteAt {index}` (`RemoveElement(nPos)`),
    `rewriteSelection` (`executeMethod("PasteHtml", [html])` — the
    editor's own paste route; verified via Ctrl+A + replace).
    `context` returns paragraphs + selection + editor; `journal` keeps
    old text per op for a future panel Undo button.
15. **Single-undo-per-op verified for every op**: 4 ops → exactly 4
    Ctrl+Z restored the document byte-identical (read back via
    context); the compound rewriteAt counts as ONE step; PasteHtml
    selection rewrite is one step and restores the selection too.
16. **Editor detection inside callCommand**: `Api.GetSheets()` → cell,
    `Api.GetCurrentSlide()` → slide, else word (typeof-guarded). v0
    implements word ops only; cell/slide ops return a clean
    "not implemented for editor" error.
17. `GetText()` quirks confirmed again: paragraphs read with `\r\r\n`/
    `\r\n` endings — the bridge normalizes them before returning to
    the companion.

## Phase 2 companion (2026-11-01 night) — verified live end-to-end

Product code: `apps/onlyoffice` (npm workspace `onlyoffice-acp-assist`);
companion = core `createCompanionServer` + the OO `CompanionBackend`
(`src/server.ts`) + `src/bridge/plugin-bridge.ts` (the plugin-facing
endpoints). Bridge plugin v0.2 installed in the user's editors
(styles, port field, camelCase ops). **FULL E2E VERIFIED LIVE with
vibe-acp**: panel message → context read → agent reply with
`[ACTION: insert-top]` → heading+paragraph landed in the document
(agent re-read confirmed [p1] "Bridge Test Results", [p2] the body);
a second `[ACTION: none]` round-trip listed the document correctly.
18/18 vitest with a fake plugin bridge; LyX + LO suites still green.

18. **The core auth guard blocks non-/api routes too** — the plugin's
    long-poll endpoints sat behind the bearer token + the OPTIONS
    preflight (which never carries credentials) 401'd. Fix: core
    `CompanionServerOptions.preAuthRoutes` registers routes BEFORE the
    guard; the OO app registers `/bridge/*` there (v1 trade-off: the
    plugin is a file:// iframe with no secret delivery channel, so the
    bridge routes are unauthenticated; server binds 127.0.0.1 only;
    follow-up = deliver the token to the plugin via the served
    /panel-boot.js and re-enable auth).
19. **`executeCommand("command", "window.Asc.editor.asc_Undo();")` is
    a silent no-op**: it does not throw (the plugin's undo op reports
    `undone:true`) but the document is NOT reverted (verified live:
    panel Undo button said "Undo sent to ONLYOFFICE", paragraphs
    remained). v1's honest behavior should be `{undone:false}` so the
    companion shows the Ctrl+Z hint. NOT yet fixed — the plugin needs
    a v0.2.1 bump + reinstall. Ctrl+Z always works (one step per edit).
20. **Companion port is fixed 8790** (the plugin has a port field,
    default 8790, persisted in localStorage): Electron gets a pinned
    default via the new panel-package `listenPort` option (PORT env
    still overrides); dev runs use `PORT=8790 node dist/standalone.js`.
21. Editor restarts do NOT lose the connection: the v0.2 plugin
    re-hellos on its 3s retry loop and the companion's
    `isConnected()` (hello + fresh long-poll within 30s) flips true
    again. Killing a dev companion leaves stale keep-alive sockets —
    always find the LISTENING PID (`netstat -ano`) and kill by PID.
22. Panel shared strings were LO-hardcoded (doc-select title, composer
    hint, undo title, boot status text) — now parameterized
    (`CONFIG.appName`); the OO panel reads "ONLYOFFICE connected".

## Phase 3 module adapters — LIVE-VERIFIED 2026-11-02 (plugin v0.3.5)

All three editors are wired end to end and every new op was verified
live against Desktop Editors (spreadsheet + presentation open, bridge
plugin v0.3.5 installed, driven through `spike/bridge-server/server.mjs`
— now PORT-configurable; `drive.mjs` beside it drives single ops).
Companion gates: OO 28/28 vitest, LyX 147/147, LO 78/78, core 20/20,
panel 6/6, typechecks clean. The install/reinstall loop (5 rounds
v0.3.0→v0.3.5) surfaced these rules — all live-verified:

25. **ApiRange.GetRow()/GetCol() are 1-BASED** (rule 23a resolved):
   a used range of A1:B2 reports row 1 / col 1. GetRangeByNumber(r,c)
   is 0-based (writeCells A1 wrote exactly A1). GetRowsCount/
   GetColumnsCount are counts. The plugin now normalizes with
   GetRow()-1 / GetCol()-1; the data block read matches GetAddress().
26. **GetEntireRow().Insert('down') / GetEntireColumn().Insert('right')
   insert whole rows/columns** (rule 23b resolved): verified by
   reading back shifted values; the editor auto-adjusts formulas after
   inserts (=A2*2 became =A3*2 after a row insert). writeCells,
   insertRows, insertCols all verified end to end. The `undo` op
   returns {undone:false} and the companion shows the Ctrl+Z hint.
27. **Slide detection needs Api.GetPresentation()** — rule 16
   CORRECTED: `Api.GetCurrentSlide` is an ApiPresentation method, not
   global Api, so presentations fell through to "word" (a live v0.3.2
   bug). detectEditor now: GetSheets → cell, GetPresentation → slide,
   else word.
28. **ApiDocumentContent.AddElement takes (pos, element)** — a one-arg
   AddElement(el) call is a SILENT NO-OP (titles read back empty). The
   one-arg append is Push(el). setShapeParas pushes with an
   AddElement(count, el) fallback.
29. **An UNBOUNDED loop inside callCommand freezes the whole editor**
   (document thread + plugin iframe; only a process restart clears
   it). v0.3.2's `while (GetElementsCount() > 0) RemoveElement(0)`
   did this live. Every loop inside callCommand sources must be
   bounded (v0.3.3+); `cmd()` also rejects after a 30s timeout so a
   stuck callCommand can never wedge the long-poll loop permanently.
30. **Placeholder contents re-grow empty paragraphs around writes**:
   after RemoveAllElements + Push, titles read back as "\n\n<text>"
   (two leading empty paragraphs; also invisible empty body lines).
   setShapeParas trims leading empty paragraphs after writing (bounded
   loop; stops at the first non-empty or at lines.length).
31. **Slide ops verified live**: context (GetSlidesCount/
   GetSlideByIndex/GetCurSlideIndex + GetDrawingsByPlaceholderType
   'title'/'ctrTitle'/'body' + shape GetContent().GetElement(i)
   .GetText()); rewriteSlide (lookups BEFORE writes — a missing body
   placeholder errors atomically, nothing is written: verified by
   reading back the untouched title); insertSlideAfter (CreateSlide +
   two rect shapes with title/body placeholders + AddSlide + MoveTo —
   s0 → index 0 and sN==count → append at end both verified).
   Slide context reports hasTitle/hasBody so the agent sees which
   slides can take a body rewrite.
32. Reinstall gotchas (5 rounds learned): the Plugin Manager does NOT
   always replace a running install (verify the ON-DISK code, not the
   panel status); a plugin tab opened before the reinstall keeps
   running the OLD code until closed and reopened; the panel status
   line cannot tell versions — trust the hello (`version` in
   /bridge/hello). Editor restarts do not re-open plugin panels.
33. v1 slide limitation (by design): no selected-frame `rewrite` —
    the plugin sandbox cannot address a selected shape yet (needs an
    ApiSelection probe); the impress vocabulary is rewrite-slide +
    insert-after only. Calc is active-sheet-only (no sheet switching
    op). Both are documented in the action instructions themselves.

## Packaging (2026-11-03) — win-unpacked verified

electron-builder config added to package.json (mirrors the LO app:
nsis/portable/zip on win, dmg/zip on mac, AppImage/deb/tar.gz on
linux; `acp-bridge.plugin` rides along as an extraResource). The app
gained its own brand assets: `public/logo.svg` (ONLYOFFICE-orange
variant of the shared card+spark logo; wired as `assetsDir` in both
electron main and standalone) and `build/icon-256.png`/`icon-512.png`/
`icon.ico` (PIL-generated from the same design — regenerate with a
script, they are not exported from the SVG).

Packaged win-unpacked verified: asar bundles the app dist, the
`public/logo.svg` override, `@acp-assist/core` (incl. companion.js)
and the full `@acp-assist/panel` (dist + all 13 public modules); the
packaged exe boots, serves index/app.js/logo.svg//panel-boot.js (token
+ OO config) and answers `/api/status` with the bearer token.

34. **VS Code locks freshly packaged output INSIDE the repo**: a VS
    Code utility process (file watcher; identified via the Restart
    Manager API) holds an exclusive lock on extracted electron files
    (`default_app.asar`), so electron-builder's win-unpacked.tmp →
    win-unpacked rename fails with EPERM/EBUSY and the partial dirs
    cannot even be deleted. CI is unaffected. Workaround: package with
    the output directory OUTSIDE the VS Code-watched workspace —
    `npx electron-builder --dir --publish never
    -c.directories.output=<abs path outside the repo>` — or close VS
    Code first. The gitignored `dist-release/` default stays fine for
    CI and for users who don't keep the repo open in VS Code.

## Live agent round-trips + the v0.3.6 white-text bug (2026-11-03)

Both remaining live gates PASSED through the REAL companion (Electron
panel app on 8790) + vibe-acp: calc (write-cells "Region"/"Sales" at
A1/B1 — confirmed by the agent's own step-2 re-read; outline shows the
sheet's used range grew to A1:B1) and slides (insert-after — visually
confirmed by the user AFTER the v0.3.6 fix below). The slide round-trip
caught a real bug the Phase 3 read-backs could not see:

35. **Synthetic-shape text renders INVISIBLE — API reads cannot see
    rendering.** insertSlideAfter builds its slide from fresh
    Api.CreateShape('rect') shapes with a white solid fill, and the
    text written into those shapes rendered in an (apparently
    theme-default) WHITE color: the user saw empty slides/canvas while
    every bridge read returned the title text back "clean" — the exact
    reason Phase 3's read-only verification missed it. v0.3.6 fix:
    setShapeParas gained a forceBlack param — every run created for the
    SYNTHETIC shapes gets run.SetColor(0,0,0); themed placeholders
    (rewriteSlide) keep their theme color. Verified live: the
    re-inserted "Roadmap" slide is visibly black on canvas + thumbnail.
    RULE: any change touching how content RENDERS needs a human eyeball
    on the editor canvas; reads alone prove nothing about visibility.
    Caveat: rewriting a slide whose shapes came from a v0.3.5-era
    insert (synthetic, white text) keeps the invisible color — those
    decks should re-insert rather than rewrite, or delete the affected
    slide.
36. **Post-reinstall stall (beyond rule 32):** after Remove + manual
    .plugin install, a reopened bridge tab showed "connected" but its
    poll loop was dead — the panel-side /api/status stayed
    bridgeAvailable:false for minutes while an ESTABLISHED socket sat
    idle. Clicking the plugin's own Reconnect button revived it
    immediately. After any reinstall: click Reconnect (or close/reopen
    the tab) AND confirm the companion's status flips before testing.
37. **pluginStaleMs (30s) vs the 20s poll window is fragile, and CEF
    throttles plugin timers in a backgrounded editor window**: while
    ONLYOFFICE is backgrounded (the user chatting elsewhere), the
    long-poll cycle can gap > 30s → isConnected() false → the panel
    shows "not connected" and messages are refused with the misleading
    "open the plugin" error, even though the plugin is fine. Two real
    messages failed this way before "keep ONLYOFFICE foreground" fixed
    it. Follow-up candidates (not done): raise pluginStaleMs (e.g.
    90s), or drop the gate and let op()'s own 30s timeout decide.
38. The UNSAVED conversation key (v1, no file path in the sandbox) also
    shares chat HISTORY across editors: the slide session replayed the
    calc session's turns. Known v1 behavior, now concretely observed.

## P5 design-probe research (2026-11-03) — v0.4 "modern design + images"

Probed live against Desktop Editors 10.0.0.169 with the probe plugin
v0.2.1 (P5 command batch: slideInfo, insertImage, setBackground,
applyTheme, styleTitle, applyLayout, deleteSlide, addNotes,
setTransition) driven through `spike/probe-server/server.mjs`
(log beside it). All probes self-contained `new Function(...)` sources
— see rule 39.

39. **callCommand SERIALIZES the function source — closures do not
    survive.** A wrapper whose body referenced an outer `fn` variable
    executed as `ReferenceError` inside the document context and the
    callCommand callback fired with `undefined` (no error surfaced).
    Every callCommand body must be a self-contained source string
    (args via `Asc.scope`) — the bridge plugin's `new Function(src)`
    pattern is not a style choice, it is a hard requirement. Also:
    `typeof Api.GetPresentation` still throws if `Api` itself is
    undefined — guard with `typeof Api === 'undefined'` first.
40. **The whole design surface EXISTS in the desktop build** (P5
    slideInfo + live probes): `Api.CreateImage` (URL AND base64 data
    URI), `CreateBlipFill`, `slide.SetBackground`, `CreateTheme` +
    all scheme factories + `slide.ApplyTheme`, `ApplyLayout`,
    `slide.Delete`, `AddNotesText`, `Get/SetSlideShowTransition` +
    `Api.CreateSlideShowTransition`, run styling (`SetBold`/
    `SetFontSize`/`SetFontFamily`/`SetFill` on ApiRun; `SetColor`
    visually verified by the v0.3.6 fix). 11 layouts on the default
    master (enumerated bounded via `master.GetLayout(i)`; there is no
    count accessor).
41. **Images: stored correctly, rendered only after reopen.**
    `CreateImage` (URL) downloads and embeds byte-exact (ppt/media
    matched the source file size) and the data URI embeds too — but
    the LIVE canvas keeps showing EMPTY frames until the document is
    closed and reopened. Tab switching away/back does NOT repaint;
    an `ApplyLayout` "nudge" command does NOT repaint. Product
    implication: v0.4 image ops are viable, but the panel must tell
    the user images appear after save+reopen (or a live-repaint
    trigger needs more research — none of the three tried worked).
42. **`SetBackground` DOES repaint live** (radial gradient verified
    visible on canvas + thumbnail immediately). So the repaint gap is
    specific to raster-image content arriving asynchronously after
    the callCommand transaction.
43. **`ApplyTheme`/`ApplyLayout` apply but disturbed the existing
    slide's placeholders**: after applyLayout(0)+applyTheme the
    title/subtitle prompt text rendered OVERLAPPING (user-verified
    visual corruption). Not yet separated which of the two caused it
    — a follow-up probe must test them in isolation before either
    becomes a product op. Per-slide backgrounds + styled text are
    the safe design surface; whole-theme changes are NOT ready.
44. **Notes + transitions fully work**: `AddNotesText` visible in the
    notes pane immediately; `CreateSlideShowTransition` +
    `SetSlideShowTransition` apply cleanly. `slide.Delete()` works
    (1→0 slides, one undo step presumed — deck was discarded).
45. **The blank deck's title placeholder is `ctrTitle`**, not `title`
    — the P5 styleTitle probe missed it (the bridge already handles
    both, rule 31). Placeholder lookup in any new op must check
    `title` AND `ctrTitle`.

## v0.4 design surface (2026-11-03) — built from the P5 probe findings

Bridge plugin v0.4.0 + companion impress adapter (plugin + companion
ship together — the slide-content WIRE changed: title/body are now
{text, style?} objects, plain strings still tolerated plugin-side):

- **New impress actions**: `[ACTION: insert-image sN]` (http(s)/data-URI
  sources, `at:`/`size:` with %-/in-/EMU measurements, defaults 20%
  wide centered on the current slide), `[ACTION: set-background sN]`
  (solid/gradient/image), `[ACTION: add-notes sN]`,
  `[ACTION: delete-slide sN]`. Per-line run styling in every slide
  content line: `{bold; italic; size=28; color=#rrggbb; font=Georgia}`
  prefix (tolerant — unknown attrs ignored). The slide context now
  reports per-slide image counts.
- **setShapeParas v2** (plugin source): structured {t, st} lines, every
  run setter guarded, hex→RGB in-source; `forceBlack` (rule 35) now
  applies per line only when the line has NO explicit color — so a
  styled synthetic line with `color=` keeps its color.
- **insertImage op** embeds correctly but RENDERS only after save+
  reopen (rule 41) — the adapter's action description carries that
  hint and the agent instructions tell it to say so in the reply.
- **setBackground** repaints live (rule 42) — no reopen needed.
- **setTransition is NOT an action** (the factory's parameter shape is
  undocumented; probed only as availability). Theme/layout application
  stays OUT (rule 43 corruption).
- Gates: OO 34/34 vitest (+6: style prefix, image-block parsing +
  validation + defaults, background parsing, add-notes/delete-slide
  mapping, structured-line wire), typechecks clean.

## v0.4 LIVE VERIFICATION (2026-11-03, plugin v0.4.2 + companion fix)

Every new v0.4 action ran through the REAL companion (Electron, 8790)
+ vibe-acp and was VISUALLY verified (rule 35) in the user's editor:
styled rewrite-slide (title "Modern Deck": LARGE bold orange Georgia —
44pt now correct after the half-point fix, italic body line),
set-background s1 (white→ff6f3d radial gradient visible on canvas AND
thumbnail IMMEDIATELY — rule 42 confirmed in the product),
insert-image s1 (logo embedded; empty frame until save+reopen —
rule 41 confirmed; renders after reopen, user-verified),
add-notes s1 (visible in the notes pane), and delete-slide s1 (the
agent used it unprompted in a multi-action run — old blank slide
deleted, styled slide survived). The multi-action loop carried the
new actions cleanly.

The live pass caught three more real bugs — all fixed + re-verified:

46. **The /bridge/next poll-swallowing bug (COMPANION)**: the old
    timeout handler only responded `if (this.waiter)` — with two
    overlapping long-polls (a stale fetch from before a reconnect),
    the first timer nullified the second's waiter, so the second
    poll's fetch HUNG FOREVER: the plugin's poll loop died while its
    status text still said "connected", and the companion refused
    every message. Fix: every poll now gets EXACTLY ONE response
    from ITS OWN timer (`wrapper`/`mine` closures in
    plugin-bridge.ts); overlapping polls are safe (each responds on
    its own schedule). This likely explains several earlier
    "connected but bridgeAvailable:false" mysteries.
47. **cmd() timeouts must REJECT, never resolve as data (PLUGIN)**:
    the old 30s timeout resolved with {error: "..."} — detectEditor
    assigned that OBJECT to editorType, poisoning every op with
    "editor '[object Object]'" until a reinstall. Fix: the timeout
    now rejects (init's catch shows unreachable + retries), and init
    validates the detected editor id (word/cell/slide) before using
    it. An `initializing` guard also prevents stacked inits from the
    reconnect-button/unreachable-retry race.
48. **ApiRun.SetFontSize takes HALF-POINTS (hps), not points**: the
    agent's "44pt" landed as 22pt (smaller than the body!). The
    style prefix stays points (human/LLM friendly); the plugin's
    lineObj multiplies by 2 before SetFontSize.

## P6 Writer rich-content probes — LIVE-VERIFIED 2026-11-04 (Writer, Desktop Editors 10.0.0.169)

Driven live via CDP (`--force-renderer-accessibility
--remote-debugging-port=9222` on DesktopEditors.exe — the debug port
WORKS with these flags; plain launch exposes no CDP) into the probe
plugin iframe (`sdkjs-plugins/{B4F7A1C2-…}/index.html`), calling
`Asc.plugin.callCommand(new Function(src), false, false, cb)` directly
— no plugin reinstall needed for new probe code. The probe plugin's
long-poll channel (probe-server :8791) also works once the Plugins tab
is open (the plugin iframe loads ONLY when the Plugins panel is
visible; open the tab via DOM click on `li.ribtab` "Plugins" in the
documenteditor iframe, then click the plugin's toolbar button).
Scratch doc: `C:\Users\guzma\Temp\p6-probe.docx`. New rules:

49. **The whole Writer rich-content surface EXISTS** (all `function`
    live): `Api.CreateTable/CreateImage/CreateNumbering/CreateChart/
    CreateShape/CreateParagraph/CreateRun/AddComment/RGB/
    CreateSolidFill/CreateStroke`; `doc.Push/AddElement/InsertContent/
    GetAllTables/GetAllImages/GetAllParagraphs/GetAllComments/
    CreateNumbering/RemoveElement`; `para.AddDrawing/AddHyperlink/
    AddComment/AddPageBreak/AddColumnBreak/AddLineBreak/SetNumbering/
    GetNumbering/SetStyle/GetStyle/GetElement(sCount)/GetClassType`.
50. **`Api.CreateTable(a, b)` is empirically (rows, cols)** —
    `CreateTable(3,2)` gave `Rows.length=3`, `GetColumnsCount()=2`,
    each row 2 cells. The docs claim (nCol, nRow); trust the read-back
    (`Rows.length`/`GetColumnsCount()`), not the parameter names.
51. **Tables**: build + fill + insert in ONE callCommand =
    **ONE undo step** (single Ctrl+Z removed the whole table,
    verified by read-back). Fill: `cell.AddText(txt)` works;
    `cell.GetContent().GetElement(0).AddText(...)` also works.
    Cell styling: `SetBackgroundColor(Api.RGB(r,g,b))` (works),
    `SetShd`, `SetVerticalAlign`, `SetCellBorderTop/Bottom/Left/Right`,
    `SetCellMargin*`; table-level `SetTableBorder*` (e.g.
    `SetTableBorderTop`) exists, `SetBorders` does NOT. Insert at a
    position: `doc.AddElement(pos, table)` (table counts as ONE
    document element, `GetClassType()==="table"`); append: `doc.Push`.
    Read: `doc.GetAllTables()` → `t.Rows.length`, `t.GetRow(r).
    GetCellsCount()`, `GetCell(c).GetText()` — **cell text has a
    trailing `\t` or `\r\n` — normalize on read**.
52. **Images in Writer**: `Api.CreateImage(src, w, h)` (src = http(s)
    URL OR base64 data URI — both verified; w/h in EMU, 36000/in) +
    `para.AddDrawing(img)` inserts inline; read back via
    `doc.GetAllImages()` (classType "image"). **PITFALL: AddDrawing's
    RETURN VALUE is not returnByValue-serializable — including it in
    the callCommand result makes the whole result `undefined`** (the
    drawing still lands). Never return the AddDrawing value. One
    callCommand image insert = ONE Ctrl+Z (verified). **Images do NOT
    repaint live in Writer either** (screenshot pixel-scan: 7 images
    in doc, 0 red pixels on canvas — same as rule 41): they render
    after save+reopen; the action description must say so.
53. **Hyperlinks**: `para.AddHyperlink(url, screenTip)` appends a
    `hyperlink` element (element kinds: run/hyperlink/run). Read side:
    `GetDisplayedText()` + `GetScreenTipText()` exist; **`GetLink`/
    `GetHyperlink` are undefined** — the URL getter name is still
    unprobed (display text only for now).
54. **Real lists**: `doc.CreateNumbering("bullet"|"numbered")` →
    `num.GetLevel(0)` (classType "numberingLevel") →
    `para.SetNumbering(lvl)` (returns true); read `para.GetNumbering()`
    (truthy). Replaces LO's literal "• " prefix approach.
55. **Comments**: `para.AddComment("text")` → classType "comment";
    `doc.GetAllComments().length` counts them; `comment.GetText()`
    reads the text (`GetAuthor` unprobed/n/a).
56. **Breaks**: `para.AddLineBreak()/AddPageBreak()/AddColumnBreak()`
    all work (GetText shows `\r` for line break, `\r\r\r\n` for
    page/col breaks).
57. **Element classification for /document reads**:
    `doc.GetElement(i).GetClassType()` ∈ {"paragraph","table",...};
    a table is ONE element at its position; paragraphs read
    `GetText()` with `\r\r\n` quirks (rule 7/17 — normalize).

## Probe artifacts (spike/)

- `probe-plugin/` — the probe plugin sources (config.json, index.html,
  scripts/code.js: P1–P4 + P5 design-probe + P6 writer-rich-content
  command batch (2026-11-04), long-poll client, report()). **v0.2.1**
  installed in the user's editors; the P6 commands were also synced
  into the extracted copy under `%LOCALAPPDATA%\...\sdkjs-plugins\{B4F7A1C2-…}\scripts\code.js`
  (editing the extracted files IS picked up on next editor start — the
  `addons` hash is only enforced at Plugin-Manager install time).
- `acp-probe.plugin` — packaged artifact (Compress-Archive + rename).
  Repackage after editing probe sources. (A stray copy sits on the
  user's Desktop: `acp-probe-v0.2.plugin`.)
- `probe-server/server.mjs` — zero-dep Node companion (CORS-open,
  long-poll command channel, /report logging). Start with
  `node server.mjs`; logs to `probe-server.log`.
- The probe plugin remains installed in the user's Desktop Editors
  (Plugins tab → "ACP Assist Probe") for future sessions. Remove via
  Plugin Manager if needed.
## Writer rich content v0.5/v0.6 (built + live-verified 2026-11-05)

Bridge plugin v0.5.0/v0.6.0 + companion writer adapter (commits after
2026-11-04): `[ACTION: insert-table pN]`, `[ACTION: insert-image pN]`,
`[ACTION: add-comment pN]`, `[ACTION: page-break pN]`, inline
`[text](url)` link runs, and REAL lists (`- ` → List, `1. ` → Numbering 1
via doc.CreateNumbering). All live-verified through the spike
bridge-server on 10.0.0.169; one callCommand = one undo step for every
new op. New rules:

58. **Paragraph GetText() drops runs adjacent to hyperlink elements** —
    a paragraph "see [x](url) now" read back as "x now" (the run before
    the hyperlink vanished from GetText). Read links via the element walk
    (GetElement(i).GetClassType() === "hyperlink" + GetDisplayedText())
    when exact text matters; context previews may miss such runs.
59. **AddHyperlink(link, screenTip) creates an EMPTY hyperlink** — the
    display text is set separately via `hl.SetDisplayedText(text)`
    (rule 53 verified: display text reads back via GetDisplayedText).
60. **The plugin's extracted copy can be edited in place** for live
    testing: changes under
    `%LOCALAPPDATA%\...\sdkjs-plugins\{7E2F9A41-…}\scripts\code.js` are
    picked up on the next editor start (the `addons` hash is only
    enforced at Plugin-Manager install time). For the product, repackage
    `acp-bridge.plugin` (zip + rename) and install via Plugin Manager.

## Calc cell formatting — `formatCells` op (built 2026-11-07, plugin v0.7.0)

`[ACTION: format-cells]` / `[ACTION: format-cells B2]` /
`[ACTION: format-cells A1:B10]` with a ```calc block carrying ONE style
line `{bg=#fff2cc; color=#c00000; bold; italic; underline; size=14;
font=Arial}` — identical dialect to the LibreOffice app (both
`markdown.ts` copies carry the same `parseStyleSpec`). Set-only; values
untouched. Rules:

61. **`ApiRange` restyling in ONE callCommand**: `ws.GetRange("A1:B10")`
    (or the anchor cell, or `ws.GetSelection()` when neither is given)
    then `range.SetBackColor(Api.RGB(r,g,b))`, `SetFontColor`,
    `SetBold/SetItalic/SetUnderline(true)`, `SetFontSize`, `SetFontName`.
    One op = one undo step (same rule 4). Only attributes present in the
    style are set (flags only ever set true — no clearing in v1).
62. **`SetFontSize` on ranges is HALF-POINTS too** (same rule 48 as slide
    runs): the plugin's `styleWire()` multiplies the companion's points
    by 2 before the callCommand.
63. **The companion resolves the target** (tag range > tag cell >
    selection's first range, sheet prefix stripped) so the plugin stays
    dumb; it only validates the A1 syntax and runs the op. Style wire:
    `{bg:[r,g,b]|null, c:[r,g,b]|null, b,i,u, s(hps), f}` built by the
    top-level `hexRgb`/`styleWire` helpers (twins of the serialized ones
    inside SET_SHAPE_PARAS_SRC). NOT yet live-verified in a real editor —
    verify via the spike bridge-server + CDP before relying on it.

64. **Manual plugin update path = the panel's "Download bridge" button**
    (bridgeDownload in PanelConfig; install.js). The companion serves
    GET /api/bridge/plugin (bundled version read from the .plugin zip's
    config.json by src/bridge/plugin-package.ts — no zip dependency;
    connected version from /bridge/hello; updateNeeded when both known
    and different) and GET /api/bridge/plugin/download (res.download,
    X-ACP-Plugin-Version header). Both sit behind the API bearer guard.
    pluginPath is plumbed from the entry points: packaged =
    process.resourcesPath/acp-bridge.plugin, dev = the repo copy
    (apps/onlyoffice, or ../onlyoffice from the unified app). Sideloaded
    plugins have NO auto-update — reinstalling the same-GUID .plugin via
    the Plugin Manager replaces it; the `addons` hash registry blocks
    anything but the Plugin Manager from installing. Marketplace PR
    (onlyoffice.github.io; needs version/offered/store + CHANGELOG.md)
    is the only true auto-update path — deferred until the plugin is
    bullet-proof (user decision 2026-11-07).

65. **callCommand fires its callback with undefined when the function
    THROWS inside the editor or the return value fails to serialize**
    (rule 52 poison). v0.7.1: cmd() now REJECTS on undefined/null instead
    of resolving it — previously context crashed with an opaque
    "Cannot read properties of undefined (reading 'texts')" (live-seen
    2026-11-07: CV reformat run while a PDF tab was active; Api.GetDocument()
    has no GetElementsCount there) and result-ignoring ops silently
    "applied" nothing. The companion also validates the context payload
    in readStep (missing editor id / word doc without texts => clear 400
    before any adapter runs).

66. **v0.7.2 (live-seen again 2026-11-07, CV run): callCommand's callback
    fires with undefined when the op function THROWS inside the editor.
    cmd() now wraps the op body in try/catch INSIDE the editor and returns
    {__opError: message + stack} — the real error reaches the companion as
    "editor op failed: ..." (undefined fallback kept). detectEditor
    reports "none" when Api.GetDocument() lacks GetElementsCount (PDF
    viewer tab) so init shows "editor detection failed — switch to a
    document tab, then Reconnect"; op failures are also logged in the
    plugin's on-panel log (ui()). hello now reports the real PLUGIN_VERSION
    constant (was hardcoded "0.4.2" — that is why the Download-bridge
    version check always looked stale).

67. **v0.7.3 fixed a self-inflicted connect break (2026-11-07 night):**
    the v0.7.2 cmd() wrapper string literal contained a single-backslash
    
, which JS parses as a raw LF INSIDE the string value — the generated
    new Function source then had /<LF>/g -> "Invalid regular expression"
    -> cmd() rejected at construction -> detectEditor never resolved -> init
    looped "companion unreachable" and the bridge NEVER connected, even on
    real document tabs. node --check passes on the file (it is valid); only
    the runtime-generated source was broken. Lesson: escapes inside strings
    that are re-parsed via new Function need DOUBLE escaping; verify by
    eval-ing the literal and checking for raw control chars.

68. **v0.7.4: op error surfacing moved to the SOURCE level.** cmd() no
    longer extracts fn.toString() bodies to wrap them (fragile; v0.7.2's
    version of that also shipped an escape bug). Instead opFn(src) builds
    the op function from the source string with an editor-side try/catch:
    a throw comes back as {__opError: msg @ stack} -> companion sees
    "editor op failed: ...". The undefined-callback reject (kept as
    fallback) now reports the fn source length and the Asc.scope JSON
    size, so a failed Asc.scope transfer is distinguishable from an
    in-editor throw (live question 2026-11-07 night: CV insert-top still
    returned no data with v0.7.3 -- harness shows the wrapper works, so if
    it recurs the scope-size diagnostic will tell us). 20 call sites use
    cmd(opFn(...)); detectEditor/context keep plain literals (reads only).

69. **v0.8.0: the bridge auto-starts when the editor opens (built 2026-11-24 — live verification PENDING).**
    sdkjs (10.x) plugin model: a variation with `"type": "background"` plus
    `"autostart": true` is started by `CPluginsManager.register()` at editor
    start UNLESS its GUID is in the editor's localStorage
    `asc_plugins_background_stopped` (that list is what the editor's
    "Background Plugins" toolbar button toggles; `getUsedBackgroundPlugins`
    also auto-includes BUNDLED background plugins — Plugin-Manager installs
    land in `%LOCALAPPDATA%\ONLYOFFICE\DesktopEditors\data\sdkjs-plugins\{GUID}`,
    i.e. bundled). `config.json` now ships TWO variations of the same
    `index.html`: variations[0] = `{"type":"background","autostart":true}`
    (sdkjs only honors `autostart` on variations[0]), variations[1] =
    `{"type":"panel"}` so the plugin still appears in the Plugins tab and
    opens the side panel (status / port / Reconnect / auto-start checkbox).
    Because both variations load the same page, `code.js` keeps ONE polling
    instance: a localStorage claim (`acp-bridge-claim` = {id, ts}) is taken
    at init (`claimPollLoop`), refreshed on every poll + a 2s heartbeat,
    and a passive instance backs off when it sees a fresh foreign claim
    ("bridge handed over"). The checkbox (`#autostart`, default ON) writes
    the plugin's own `acp-bridge-autostart` flag AND the editor's
    `asc_plugins_background_stopped` list via `window.parent.localStorage`
    (Desktop Editors serves editor + plugin iframes from file://, same
    origin — wrapped in try/catch; if the parent write fails, the own flag
    still gates `startBridge(false)` so a disabled bridge stays down, and a
    manual Reconnect calls `startBridge(true)` and overrides for the run).
    Companion texts updated (`notConnectedError`, `statusMissing`).
    Tests: `test/plugin.test.ts` (config shape, version sync with
    PLUGIN_VERSION, code.js wiring + `node --check`, checkbox in
    index.html). STILL TO VERIFY LIVE on Desktop Editors 10.0: (a) the
    background variation's iframe really loads at editor start without
    opening the Plugins tab, (b) the plugin still lists in the Plugins tab
    via the panel variation, (c) opening the panel while the background
    instance runs does not double-poll (claim), (d) unchecking the box
    stops the auto-start from the next editor start, (e) reinstall of the
    same-GUID 0.8.0 .plugin via Plugin Manager replaces 0.7.5 in place.
    Reinstall path: `npm run package:plugin`, Plugin Manager → Install
    plugin manually → pick `acp-bridge.plugin`.

## Self-contained plugin runtime (2026-11-27) — Euro-Office decoupling

The bridge plugin no longer loads the sdkjs loader shim from
`https://onlyoffice.github.io/sdkjs-plugins/v1/plugins.js`: `v1/plugins.js`
+ `v1/plugins.css` are VENDORED verbatim into `bridge-plugin/v1/` (from
ONLYOFFICE/onlyoffice.github.io, AGPL-3.0 (c) Ascensio System SIA — headers
preserved, see `v1/NOTICE.md`), and `index.html` references them via
relative `./v1/plugins.js` / `./v1/plugins.css`. The shim is just a loader;
the real `window.Asc` / `Asc.plugin` API comes from the editor's own sdkjs
(Euro-Office keeps it — Euro-Office/plugins#1), so the plugin now works
offline and identically in ONLYOFFICE and Euro-Office. `package-plugin.mjs`
zips the whole `bridge-plugin/` dir, so `v1/` rides along automatically;
reguard in test/plugin.test.ts (no remote src/href in index.html, AGPL
header intact, shim self-contained).

Euro-Office desktop 9.3.8 facts (live-checked on the user's install at
`C:\Program Files\Euro-Office\DesktopEditors`): the plugin loader
(`sdk-all.js` CPluginsManager) uses ONLY the install-tree
`editors/sdkjs-plugins/` (`path="../../../../sdkjs-plugins/"`, loads
`plugins.json` from there) — the per-user
`%LOCALAPPDATA%\Euro-Office\DesktopEditors\data\sdkjs-plugins\` is NOT
scanned (Euro-Office/DesktopEditors#128), the install-tree sdkjs-plugins
folder is NOT shipped (must be created, admin rights), and the Plugins tab
only appears once a plugin folder exists there. The panel's post-download
instructions for targetApp=euro-office are built by
`euroOfficeInstallInstructions(detectEuroOfficePluginsDir())` in
server.ts: detection anchors on `<root>/editors/web-apps` per platform
(Win Program Files, /opt/euro-office on Linux, .app/Contents on mac) and
prints the concrete sdkjs-plugins path when found, else per-platform
example paths. NOTE: real in-editor behavior of the bridge
under Euro-Office 9.3.8 is NOT yet live-verified (9.3.x vs our verified
10.0.0.169) — re-run the spike bridge-server probes there before relying on
it.

## Logo swap (2026-12-27)

- `public/logo.svg` replaced with the shared Escribidore ape badge (the
  ONLYOFFICE-orange card variant is gone) and `public/favicon.svg` added.
- Committed `build/icon.ico` / `icon-256.png` / `icon-512.png` regenerated
  from the SVGs (ICO entries <128px use the simplified artwork, larger the
  master; entry sizes kept at 16/24/32/48/64/128). Rendered with
  `design/logo-concepts/render_icons.py` (rsvg-convert), not PIL.
- `bridge-plugin/resources/icon.png` (40px) + `icon@2x.png` (80px)
  re-rendered from the simplified cut. `spike/probe-plugin` icons left on
  the old card intentionally (probe spike, not shipped).
