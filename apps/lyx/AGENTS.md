# AGENTS.md — lyx-acp-assist

Important project context and decisions. Read this before doing any work here.

## What this project is

A Copilot-for-Word-style LLM assistant for **LyX**: an agent that reads, suggests,
and writes **directly into the live document** — not a diff/code-review tool on the
source. Companion architecture: LyX stays the editor; our app is a chat surface
plus context provider; all reasoning is delegated to an external **ACP agent over
stdio** (agent-agnostic — `vibe-acp`, `copilot --acp`, `goose acp`, etc.).
No LLM inside this app. **`opencode` is replaced by `vibe-acp` moving
forward** (security breach, decided 2026-10-18 in the sibling project); its
historical mentions in validation records stay as facts.

The design deliberately mirrors **Visual Research Pal** (`../visual-research-pal`),
the predecessor project by the same author: Electron + Express + TypeScript,
`@agentclientprotocol/sdk`, chat UI, agent config via JSON. Reuse its patterns
(ACP client, config loading, report/schema validation with Zod) where possible.
See that repo's README/AGENTS.md for conventions.

## Decided architecture (2026-10-03) — do not relitigate casually

**Pure LyXServer companion app.**

1. **Read path:** trigger `file-save` via the pipe, then parse the `.lyx` file
   from disk with a **pure-TypeScript, read-only parser**. Parsing exists only to
   build agent context and address content ("paragraph 3 of Section 2.4").
2. **Write path:** LyXServer named pipe (`server-insert`, selection replace via
   cut+insert/clipboard). **LyX is the single writer of truth.** The app never
   writes the `.lyx` file behind LyX's back. Consequence: a parser bug can degrade
   suggestion quality but can never corrupt the document.
3. **Selection context:** `copy` LFUN + read system clipboard.

### Master/child documents (live-verified)

- LyX's outline can show the headings of included children. Double-clicking a
  chapter row opens that child in a separate tab; a healthy pipe's
  `server-get-filename` and `server-get-layout` immediately switch to the child
  (verified with a five-chapter master and Chapter 1).
- App context is still scoped to the ACTIVE buffer only. `buildDocumentContext`
  does not recursively expand `CommandInset include`; `[pN]` addresses and all
  edits therefore refer only to the active file. (2026-12-26 update: groups are
  now detected and members share one conversation + gain the edit-file switch
  action — see "Multi-file groups" below; the active-buffer [pN] invariant
  itself is unchanged.) The master can expose its raw
  include directives when small, and an agent may read saved children with file
  tools, but that is discovery on demand, not automatic project-wide context.
  Verified end-to-end with `vibe-acp` on the five-chapter `Preliminal.lyx`
  master: the agent listed all five includes, read Chapter 3 through the ACP
  file bridge and shell tools, and returned its chapter plus four section
  headings. That confirms agent-driven child reads, not include expansion.
- LyX 2.5 tolerates noncanonical input that places `\begin_inset ...` after
  prose on the same physical line (observed in citation insets), then writes the
  prose and inset as separate blocks on save/export. Both parser modes accept
  that input by splitting the prose prefix from the inset without inserting
  synthetic lines; both nodes retain the original zero-based line index so
  `L<line>` anchors remain stable. All six files of the real master/child test
  document parsed strictly after this fix. LyX's canonical exports preserved
  exported plain text byte-for-byte; its math writer also normalized eight
  one-character subscripts such as `$p_i$` to `$p_{i}$`.

### Multi-file groups: shared conversation + cross-file editing (2026-12-26)

User-reported pain: with a master + chapters, chat history was per FILE, so
edits in chapter B asked from master A landed in A's log; and since [pN]
addresses only the active buffer, cross-file edits happened via direct file
writes (agent shell tools / the file-write fallback), bypassing LyX change
tracking. Two features shipped together:

- **Group detection** (`src/lyx/groups.ts`): parses `\begin_inset
  CommandInset include|input` + `filename "..."` insets from the raw file
  (regex scan, no full parse). Forward: a master's include closure (BFS,
  cycle-safe). Reverse: a child scans its OWN directory's *.lyx files for
  direct includers, then walks UP to the topmost master (nested masters
  share one group). Grouping follows include links, never directory
  membership (project dirs hold unrelated .lyx files). Cached per file
  mtime + dir mtime; a save invalidates only that file. Multiple masters
  including the same child: deterministic sorted-first topmost, logged.
- **Shared conversation**: `refreshActiveDocument` stores
  `state.conversationKey` (group key = topmost master path) SEPARATELY from
  `documentPath` (the file). The core store, history files
  (`<sha256(groupKey)>.json`), conversation routes, and the stream's first
  frame all follow the group key; the frame carries BOTH `document` (active
  file, panel label) and `conversationKey` (chat). sessionInfo/documents/
  switch responses carry `conversationKey` + `group` summary. Panel keys
  the chat by conversationKey (new `state.docFileKey` keeps the old
  file-key semantics for label/change detection); the start-working modal
  appears once per GROUP; the doc-label tooltip names the shared
  conversation. Existing per-file history files are left on disk; the
  master's own history becomes the group history (same key). Selector
  seeding expands group members (core `expandKnownDocuments` hook).
- **Save consent is per GROUP**: POST /save-consent maps the path to its
  group key; the readStep(1) gate checks the group key. Approving the
  master (or any chapter) covers all member files.
- **Cross-file editing = the edit-file switch action** (design decision,
  user-approved 2026-12-26): `[ACTION: edit-file @ name]` opens the target
  member in LyX (file-open via `switchEditorTo`), MOVES the run pin
  (`runDocKey = target`), and the next readStep hands the agent the
  target's fresh full outline — [pN] always addresses the current working
  file, so the verified choreographies apply unchanged. Per-edit @ file
  qualifiers were REJECTED: they would require attaching every member's
  full outline to every prompt (~60KB for a thesis group) and make deep
  [pN] targets unreliable. Targets are validated against group members
  only (`groups.findMember`: absolute path / master-relative name / unique
  basename; unknown or ambiguous → honest error). The context block gains
  a "Multi-file document" section listing members with paragraph counts +
  heading anchors (capped: 12 members, 10 headings each, mtime-cached) —
  full member outlines are deliberately NOT attached. `runOriginKey`
  (readStep(1)) remembers the start file; `afterRun` switches the editor
  back to it when the run moved. Non-VCS targets require group consent
  before the switch.
- **Undo across files**: applied frames + TurnMeta carry `targetFile`
  (the run document at apply time, stamped by the applyAction wrapper);
  the panel routes the Undo button with `{path}`; the undo route switches
  to that file, undoes, and returns. The fileUndoStack search takes the
  topmost snapshot of the TARGET file and never discards other files'
  snapshots (the old loop popped non-matching entries, which could discard
  another file's snapshot and then fire the undo LFUN on the wrong
  buffer). Unknown paths are refused.
- Tests: `test/groups.test.ts` (15), `test/edit-file.test.ts` (8,
  end-to-end over HTTP/SSE with a file-open-capable fake), group cases in
  `test/active-document.test.ts`, parse cases in `test/server.test.ts`.

### Live session findings + fixes (2026-12-26, test-multifile.lyx on Wayland)

First live run of the multi-file features (user's machine, native Wayland,
lyx2.6). The multi-file machinery itself worked end-to-end (edit-file
switch → insert-after in the child → applied, editor returned to origin).
Problems surfaced and their fixes:

- **Invalid include markup from the agent**: it emitted
  `\begin_inset Include \include{ch.lyx}` + a bogus `preview false`
  property (a LaTeX/Graphics hybrid). The cheat-sheet now has an INCLUDE
  section teaching the canonical `CommandInset include` + `filename "..."`
  form (child files must exist on disk — shell tools or the user create
  them; the ACP file bridge refuses .lyx writes), and `findMarkupProblems`
  flags bare-`Include` inset types and `\include{`/`\input{` on
  `\begin_inset` lines (ERT insets are not flagged — their LaTeX lives on
  later lines). Live correction (user, same session): LyX did NOT
  normalize the invalid markup — it rendered as empty paragraphs that
  vanished when the cursor was set on them; the user added the Include
  boxes manually (the canonical insets with `literal "false"` are
  lyx2.6 GUI-written). The linter + cheat-sheet fixes above are what
  keep the agent from emitting the invalid form again.
- **Preview pollution**: `preview false` property lines leaked into
  outline previews ("previewfalse" garbage), so paste/file-write
  verification compared nonsense (`want=previewfalse | ...` in errors.log).
  `INSET_PROP_LINE` now drops `preview false|true` inside insets.
- **delete-at had no fallback for empty copy-verify reads** (the Wayland
  clipboard signature): it hard-failed while rewrite-at fell back to the
  file splice. New `applyViaFileWriteDelete`: splices the addressed block
  out of the saved file (the [pN]→file-block mapping is deterministic, no
  cursor involved), verifies from the re-read file (outline shrinks by one,
  removed preview gone), pushes the undo snapshot, restores on failure.
  Gated to the empty-read signature only — a genuine mis-landing still
  hard-fails. Test: multi-action.test.ts "delete-at falls back to a
  verified file splice…".
- **Wayland clipboard empty reads are environmental, not a regression**:
  no clipboard-path code changed in the multi-file commits; the user
  confirmed QT_QPA_PLATFORM=xcb + xclip works. On Wayland, file-write
  fallback edits can leave the buffer stale (reload blocked) — the applied
  frame's note says so; the user must reload in LyX to see the edit.
  One unexplained LyX restart (EPIPE) occurred mid-session; cause unknown.
- **Mid-run staleness guard (defensive insurance; kept per user decision
  after correcting the record)**: this guard was originally motivated by
  a MISREADING of the session — the user did not edit while the agent was
  thinking. The actual sequence (user account, 2026-12-26): the agent
  emitted invalid include markup → LyX rendered it as empty paragraphs
  that vanished under the cursor, so "nothing" appeared after the run;
  replying to the agent, restarting app and LyX, and asking again
  produced the same invisible result; the user then reopened the file
  and added the Include boxes manually, and the agent — still following
  its earlier plan — deleted them with delete-at and re-emitted the
  invalid markup. The fix that matches THAT sequence is the linter +
  markup-retry above (`findMarkupProblems` flags the bad markup and
  `retryReply` sends the agent a corrective prompt mid-run). The guard
  itself is kept as insurance for the genuine mid-run case: if the user
  DOES edit/save in LyX while the agent works from an older outline,
  paste verification checks the CURRENT file, so a stale-address edit
  could land in the wrong paragraph and still "verify". Mechanism:
  `readStep` stamps the run document (`state.contextFileStamp` = path +
  mtime, taken after the step's save, when the context is built); the
  `applyAction` wrapper refuses to apply anything when the file's mtime
  changed in between, returning "The document changed on disk since this
  run read its context… re-send your message for a fresh outline."
  Test: multi-action.test.ts "mid-run staleness guard…" (agent override
  mutates the file mid-prompt; asserts the error frame, no applied
  frame, user's edit intact on disk).

### Windows CI path-form fix (2026-12-26, v1.26.0 release blocker)

The v1.26.0 tag push failed the `test (lyx, windows-latest)` job: 7 tests
(active-document 5, edit-file 2) — every failure the same root cause.
Group keys come from `normalizeLyxPath` (forward slashes, "like LyX's
replies") while `documentPath` flowed in whatever form the client
returned, so on Windows `C:\...` (native) never equaled `C:/...`
(canonical): conversationKey assertions mismatched, and the undo route's
`knownDocuments.has(nativePath)` lookup threw → HTTP 500. Linux was
green because native == canonical there.

Fix (one canonical form inside the server):
- `normalizeLyxPath` resolves Windows-form inputs (drive letter / UNC)
  through `path.win32` regardless of host OS, so the canonical form is
  deterministic and unit-testable everywhere (groups.test.ts covers
  `C:\...`, `C:/./...`, UNC, fixed-point).
- `refreshActiveDocument` canonicalizes the raw getFilename reply before
  storing `documentPath`; new `activeReplyKey` helper canonicalizes raw
  replies at every comparison site (switchEditorTo poll, recoverRunDocument,
  applyActionInner, both file-write fallbacks' active-buffer guards,
  switchDocument poll).
- External path inputs are canonicalized on entry: undo `opts.path`,
  save-consent `body.path`, switchDocument `target`.
- Test harnesses construct document paths via `normalizeLyxPath`
  (identity on POSIX) — active-document, edit-file, save-consent,
  save-as-history, conversations.

Rule: every path comparison inside the server must be form-insensitive
(canonical on both sides); harness document paths go through
`normalizeLyxPath`. multi-action.test.ts needed no changes (no
server-reported path assertions; comparisons are now form-insensitive).

### Rejected / deferred alternatives

- Standalone `.lyx` editor in Electron (rebuilds LyX, loses the actual editor).
- lq (`naivej/lq` on GitHub — Rust CLI that parses `.lyx` into a syntax tree and
  mutates/serializes it losslessly) as a **runtime dependency**: rejected —
  one-person project, would drag a Rust toolchain into an Electron/TS build.
  **lq is used only as a reference and as a source of fixture files** for
  building/testing our TS parser.
- Key insight that drove these choices: lq's hard problem is lossless *writing*;
  ours is only *reading*. Reads are forgiving; writes are not, so writes go
  through LyX itself.

## Environment facts (verified)

- LyX **2.5.3** installed at `C:\Program Files\LyX 2.5\bin\LyX.exe`.
- LyX user dir: `%APPDATA%\LyX2.5`. The preferences file header now says
  "LyX 2.5.3, Format 40" (after a GUI save; the stale Format 38 file written
  by 2.4.4 was replaced).
- **LyXServer pipe is configured and working.** No manual preference edit
  is needed for the app: it discovers the pipe from LyX's own
  `\serverpipe` preference (`%APPDATA%\LyX<version>\preferences`, newest
  version first), falling back to LyX's default (\\.\pipe\lyxpipe)
  — see pipe discovery in `src/lyxserver/pipe-config.ts`. Only when
  setting `\serverpipe` by hand in the preferences file, the value MUST
  use forward slashes: `\serverpipe "//./pipe/lyxpipe"` — backslashes
  cannot round-trip (LyX's config lexer eats them as escapes when
  reading, so `"\\\\.\\pipe\\lyxpipe"` silently becomes `\\.\pipe\lyxpipe`
  and no pipes are created; no error is shown). LyX normalizes the
  forward-slash form.
- Pipes: `\\.\pipe\lyxpipe.in` (client -> LyX) and `\\.\pipe\lyxpipe.out`
  (LyX -> client). They exist whenever LyX runs with a document open.
- The **lyxsocket** (`ServerSocket`, used by `lyxclient` on Linux) is
  **unavailable on Windows** (AF_UNIX build disabled — "lyx: Disabling LyX
  socket"). The named pipe is the only transport on Windows.
- No elevation mismatch blocks pipe access (both sides Medium integrity).

## LyXServer protocol (verified by Spike 1 — see `spikes/spike1-pipe.mjs`)

- Handshake: `LYXSRV:<client>:hello\n`; requests: `LYXCMD:<client>:<func>:<arg>\n`;
  replies: `INFO:<client>:<func>:<data>\n` or `ERROR:...` (all on `.out`).
- **Windows quirks the client must tolerate:**
  - LyX **disconnects each `.out` client after every reply it writes**
    (`resetPipe` on successful write) -> auto-reconnect after EOF/EPIPE.
  - Replies are broadcast into **per-instance buffers**, so a reply can
    arrive on a later connection than the request that made it, and the
    same reply can be delivered more than once -> use a **unique client
    name per session**, collect all lines, and match pending requests by
    `client:func` prefix.
  - The `.in` connection persists across multiple requests.
- **Valid LFUN names in LyX 2.5** (verified): `server-get-filename`,
  `server-get-layout`, `server-get-xy`, `server-get-statistics`,
  `server-goto-file-row`, `buffer-write` (save), `self-insert <STRING>`
  (type at cursor, replaces selection), `undo`, `window-raise`.
  Old names like `server-get-name`, `file-save`, `server-insert` return
  "Unknown action". Full catalog: `C:\Program Files\LyX 2.5\Resources\doc\LFUNs.lyx`.
- "Command disabled" in an ERROR reply usually means the command is a no-op
  in the current state (e.g. `buffer-write` with no changes) — not a failure
  of the transport.
- Spike script doubles as a CLI: `node spikes/spike1-pipe.mjs undo
  "self-insert:hello" server-get-filename` (colon separates func:arg).
- **Server internals (verified from LyX 2.5 source, 2026-10-22):**
  - `MAX_CLIENTS = 10`, `PIPE_BUFSIZE = 512` (src/Server.h). The Windows
    server is an overlapped-I/O thread (`LyXComm::pipeServer`) running
    10 inbound + 10 outbound pipe instances; commands are posted to the Qt
    main loop (`read_ready` -> `Server::callback`), replies are broadcast
    into every connected `.out` instance's buffer.
  - **`hello` consumes a client slot and only `bye` frees it** — the
    registry never dedupes by name. Our client now sends
    `LYXSRV:<client>:bye` on `stop()` so app restarts don't leak slots;
    after 10 leaks LyX ignores further handshakes (but still dispatches
    `LYXCMD`s) for the lifetime of that LyX process.
  - **A second LyX instance silently disables its server** if the pipe
    already exists (`openConnection`: `WaitNamedPipeA` check ->
    `pipename_.erase()`, error only on stderr). So "double-click a .lyx
    while LyX runs" produces a fully working editor whose pipe never
    answers — exactly the "No reply from LyX" symptom. Recovery: close
    all LyX instances, relaunch ONE (its startup must be the moment the
    pipes are created), then reconnect.
  - Replies are dropped wholesale if the un-read `outbuf_` exceeds
    `PIPE_BUFSIZE` (512) — a client that never reads `.out` eventually
    loses replies.
- **Linux shared-FIFO hazard + the cycle-lock fix (live-found 2026-12-26,
  "No reply from LyX for server-get-filename within 8000ms" storms).** On
  Windows LyX broadcasts every reply into each connected `.out` client's
  private buffer, so multiple clients coexist (each filters by client
  name). On Linux `.in`/`.out` are single shared FIFOs: each reply's bytes
  are delivered to EXACTLY ONE reader, and a reader whose client name
  doesn't match (or that has no waiter) drops the line — the addressee
  times out after 8s. Three readers were holding the user's pipe: (1) the
  app's live session client, (2) a ZOMBIE reader leaked by a torn-down
  session — `stop()` closed only `.in`, never the `.out` reader, and
  (3) **lyx-mcp**, spawned by the app's OWN agent process: the user's
  `~/.vibe/config.toml` registers `[[mcp_servers]] name = "lyx"`
  (`lyx-mcp`), so every `vibe-acp` the app spawns brings a second pipe
  client. Proven live by watching `/proc/<pid>/io` rchar: app requests
  timed out while lyx-mcp's rchar grew by exactly one reply line (+108
  bytes); a raw probe with a fresh client got instant correct replies
  (LyX healthy, no modal, pipe not deaf). Diagnosis recipe: `fuser -v
  <pipe>.in <pipe>.out` lists every process holding the pipe; compare
  `/proc/<pid>/io` rchar deltas across a failing request to identify the
  thief.
- **The cycle-lock design (shipped 2026-12-26, `LyxServerClient` Unix
  path) — app and lyx-mcp can now coexist.** Each request runs as a
  lock-held CYCLE: (a) an O_EXCL lockfile at `<pipeBase>.lock` (Node has
  no fs.flock) serializes clients across processes AND across instances in
  one process (same pid ⇒ same clientName ⇒ replies indistinguishable);
  stale locks (dead holder pid, or unparseable + >60s old) are cleared,
  and a live holder past the budget fails with a clear "LyX pipe busy"
  error; cycles of the SAME instance overlap freely on the held lock
  (shared dispatch/waiter namespace — the panel-poll-during-a-run case).
  (b) The `.out` reader is an **O_NONBLOCK fd polled with synchronous
  reads** (5ms interval), open only while the cycle holds the lock.
  Stream-based readers were tried first and REJECTED with a standalone
  reproduction: a closed `fs.ReadStream` keeps one read() blocked in the
  kernel (destroy() cannot cancel it), and that zombie read eats the next
  writer's data — the same theft class as the original bug, now
  self-inflicted on every cycle close. With O_NONBLOCK + readSync no read
  is ever in flight, so closing the fd is theft-free; EOF (0-byte read)
  means every writer closed (reply-then-close) and the poller reopens.
  The deaf-pipe probe (`probeOutCycled`) uses the same polled fd: any data
  = healthy, zero-byte read = empty-close (two in a row = deaf), EAGAIN
  silence = healthy-but-busy. Windows keeps the persistent `readLoop`
  (broadcast semantics, no contention). `stop()` closes both the cycle fd
  (Unix) and the readLoop stream (Windows). `dispatch()` reports
  foreign-client replies via `onForeignReply` (throttled 1/5s), wired in
  server.ts to `appLog` on non-Windows only — with the lock, foreign
  replies among cooperating clients should never happen; seeing one means
  a NON-cooperating (old-build) client holds the pipe. Tests:
  `lyxserver-mock.test.ts` "shared-FIFO cycle lock" (two clients taking
  turns, intra-client overlap, stale-lock recovery, pipe-busy error).
  **Deployment note:** the fix reaches the packaged app only via a new
  build, and lyx-mcp only via a global reinstall — until BOTH run the
  cycle-lock build, a mixed pair can still steal (the lock only works
  when every client cooperates).

## Live-test debugging trail (2026-10-22 — SOLVED: upstream LyX bug, not our code)

During the Phase B2 live regression, LyX's pipe went deaf: the app client,
raw Node, raw .NET, and the ORIGINAL pre-monorepo client build (Oct 16)
all connected to `.out` and got an instant 0-byte EOF; no `hello` echo, no
INFO/ERROR replies. Meanwhile `.in` worked perfectly (`self-insert:x`
dispatched and modified the document). Ruled out systematically: app
code (old build + raw probes), LyX binary (unchanged since Sep 13),
config, modals, zombie clients, two-instance silent disable, reboot
(fresh boot, single instance, still deaf), and every OS-primitive theory
(zero-length overlapped WriteFile, stale GetLastError after GOR — all
behave fine in isolation).

**Root cause (proven by a full instrumented replica of LyX's
`LyXComm::pipeServer`, see the reproduction below):**

1. The Windows updates of 2026-10-17 (KB5127690/KB5127846/KB5127839,
   Insider build 26220) changed named-pipe behavior: a **zero-length
   overlapped `WriteFile` now returns FALSE + ERROR_IO_PENDING** instead
   of completing immediately with TRUE.
2. LyX's server (`src/Server.cpp`, WRITING_STATE for output pipes)
   issues exactly such a zero-length write on every fresh `.out`
   connection (its reply buffer is empty until a command is answered).
3. The state machine's pending-tolerance branch is guarded by
   `if (success && (error == ERROR_IO_PENDING || error == NO_ERROR))` —
   `success` is WriteFile's return, which is now FALSE, so the branch can
   never fire for a pending zero-write. Control falls to the error path →
   `resetPipe(i, true)` → the `.out` client is disconnected instantly.
4. Every `.out` client hits this at connect → no reply can ever be
   delivered → the app's "No reply from LyX" timeout. The `.in` ReadFile
   path has different handling and keeps working — hence commands
   dispatch while replies never arrive.

The bug is LyX's fragile pattern (undefined zero-write/GetLastError
semantics); the OS update only triggered it. **No client-side workaround
exists** (the reset happens server-side deterministically at connect).
Fix options: upstream LyX patch (one line: skip `WriteFile` when
`iobuf` is empty, or tolerate FALSE+ERROR_IO_PENDING), or uninstalling
the Oct 17 updates. A ready-to-send upstream bug report with the minimal
repro is in the session handoff notes.

**Minimal reproduction** (pure C#/.NET, no LyX needed — replicates
`pipeServer()`'s outpipe loop verbatim): create an OUTBOUND overlapped
pipe; overlapped ConnectNamedPipe; let a client connect; issue
`WriteFile(h, <1-byte buffer>, 0, ..., &ov)` → observe `FALSE +
ERROR_IO_PENDING` (old expected behavior: completes TRUE/0); then
implement LyX's error logic verbatim → the client is reset on connect.
The full 20-instance replica reproduces the live symptom set exactly:
`.out` instant EOF, `.in` dispatch works, replies never delivered.

**Consequence for the app:** the live pipe round-trip cannot run on this
machine until LyX is patched or the updates are rolled back. All other
validation (mock suites, CI) is unaffected.

## Client-side mitigations (2026-10-22, independently verified + implemented)

The deaf-pipe root cause was re-verified live with three probes before
building the mitigations: (1) raw Node (no app code) against the real
`.out` → instant 0-byte EOF, `.in` still dispatches; (2) a P/Invoke
replica of the zero-length overlapped `WriteFile` → **FALSE +
ERROR_IO_PENDING** on build 26220 with the Oct 17 KBs, and LyX's
`success &&` tolerance branch provably cannot fire; (3) "queue a reply,
then connect `.out`" → still instant EOF, confirming no
reply-timing workaround exists. Two mitigations now ship in the client:

**1. Pipe discovery (`src/lyxserver/pipe-config.ts`).** The pipe base is
no longer hardcoded: resolution order is explicit option > `LYX_PIPE`
env > LyX's own `\serverpipe` from `%APPDATA%\LyX<version>\preferences`
(newest version first; `//./pipe/x` normalized to `\\.\pipe\x`) > LyX's
default. The same module parses LyX's `session` file and window titles
(used by the fallback below). On this machine the setting matches the
default, so discovery changes nothing here — but custom pipe names no
longer silently break the app. Unix: ALL `~/.lyx*` userdirs are probed
newest-version-first (`~/.lyx2.6` included — live-found 2026-12-12, a
patched LyX 2.6 used a versioned userdir and the app could not connect);
a userdir whose pipe file (`lyxpipe.in`) actually EXISTS wins over a
stale `\serverpipe` pref in an older userdir, since only the running
instance creates the pipe. Note LyX 2.6+ defaults to a DOTTED pipe name
`<userdir>/.lyxpipe` (see the comment in LyX's src/Server.cpp), older LyX to
`<userdir>/lyxpipe` — both are probed. `LYX_PIPE` env overrides everything.
Live-verified 2026-12-12 against the patched 2.6.0~devel binary
(~/.local/bin/lyx2.6, git a617ac74 = the three patches in patches/lyx/):
`file-insert` over the pipe now replies INFO and inserts richly without
crashing (patch 0001), and a wl-copy `application/x-lyx`-only selection +
pipe `paste` LANDS in the buffer on native Wayland (patch 0002 — confirms the
root cause was LyX's stale GuiClipboard cache, not the Qt6 QPA). Patch 0003
(Windows zero-length WriteFile) is Windows-only, unverifiable here.

**2. Write-only fallback mode (`client.ts`).** `start()` probes `.out`
while handshaking: fresh connection + hello via `.in`; any data →
healthy (the probe connection becomes the first readLoop stream — never
destroy a healthy connection mid-flight, the server-side write into a
dying client swallows one reply); zero-byte close twice → the deaf-pipe
signature → the client degrades to write-only:
- commands fire-and-forget over `.in` (150 ms grace; saves/paste 600 ms)
- `getFilename` → window title ("doc.lyx (~\Documents) - LyX") resolved
  via the dir hint, then known documents, then LyX's session file
  - **Dirty-title hazard (live-debugged 2026-10-24):** LyX's title carries
    Qt's modification placeholder — `GuiView::updateWindowTitle` appends
    `[*]` to the display name, and Qt substitutes it with `*` while the
    buffer is modified ("doc.lyx (~\Documents)* - LyX"). The fallback
    parsed the `*` as part of the name, resolved nothing, and returned
    `''` — so after the FIRST edit of a multi-action run (buffer dirty,
    not yet saved) `documentPath` went empty: save skipped, context
    build failed ("document unsaved?" — which the agent relayed as "the
    document needs to be saved"), and every paragraph verification broke
    the run. Symptom: exactly one applied edit per message, continuation
    turns recorded in the unsaved-keyed history. `parseWindowTitle`
    now strips the trailing `*`/`[*]` marker (regression tests in
    `pipe-config.test.ts`).
- `getSelectionStats`/`copySelection` → clear clipboard, `copy`, inspect
  (the clear is essential: a rejected copy leaves a stale payload that
  looks like a selection)
- `getLayout` → empty ("unknown"); no ERROR replies exist, so callers
  verify effects (disk re-read, clipboard comparison — the paragraph
  targeting verification in server.ts still works because it compares
  clipboard content, not replies)

Verified live end-to-end against the deaf LyX: write-only detected,
`getFilename` resolves the real document, stats probe reads the real
clipboard. Tradeoffs: the user's clipboard is cleared/overwritten on
selection reads (it already was overwritten in healthy mode), cursor
layout is unknown to the agent, and blind command chains cost ~150 ms per
command (a pN walk on a large document takes seconds). Mock transport
gained a `-Deaf` mode reproducing reset-at-connect (tested in
`lyxserver-write-only.test.ts`). When LyX is fixed upstream, the same
`start()` probe transparently picks the full protocol again.

## Clipboard protocol (verified by Spike 2)

LyX's `copy` LFUN puts the selection on the Windows clipboard in these
formats:

- **`application/x-lyx`** — a complete, valid `.lyx` document (header +
  body) containing the selection. This is the lossless structured form:
  layouts, emphasis, math insets, everything.
- `UnicodeText` / `Text` — flattened plain text.
- `HTML Format` — HTML with layout-provided styles.

**Read path (selection -> agent):** send `copy` over the pipe, then read
the `application/x-lyx` bytes from the clipboard.

**Write path (agent -> document):** write a full `.lyx` document to the
clipboard as a **UTF-8 byte stream** under `application/x-lyx`, then send
`paste`. LyX parses it and inserts rich content (verified: `\emph on/off`
survived the round-trip; the HTML flavor showed `<em>`).

- CRITICAL: the payload must be set as a **byte stream (UTF-8)**, not a
  string. Setting it as a string makes LyX silently fall back to the
  plain-text format.
- `paste` **replaces the active selection** — so "rewrite selection" is
  exactly: set clipboard + `paste`.
- Selections **persist across pipe commands** (`copy` does not clear the
  selection; `self-insert` also replaces the selection). Beware of stale
  whole-document selections — a later `self-insert` will wipe the doc.

## Modal dialogs (hazard)

A modal dialog in LyX **blocks the LFUN dispatch queue** — pipe requests
time out until the user dismisses it. Known triggers:
- `buffer-write` on an **unsaved/untitled buffer** opens Save As.
The real app must avoid dialog-triggering commands (operate only on
saved files) and detect request hangs (queue timeout + retry).

## Save consent (documents outside version control; 2026-10-24)

The message flow saves the live buffer to disk before parsing it (read
path). In a git working tree that save is recoverable; outside any VCS it
is not, so the save is consent-gated:

- `src/vcs.ts` — `isVersionControlled(file)`: walks up from the file's
  directory looking for `.git` (dir **or file** — linked worktrees),
  `.hg`, `.svn`; per-directory results are cached in-process.
- Session info, `GET /documents`, and `documents/switch` report
  `versionControlled` for the active document; the panel shows a
  "no version control" badge when false.
- `POST /message/stream` **refuses (409 `code: "save-consent-required"`
  + `documentPath`) before the first save** of a non-VCS document until
  `POST /save-consent {path}` registered acceptance (once per document
  path, per session). The panel asks via a modal before sending (using its
  cached status) and again on the 409 (stale state); nothing is ever
  saved silently — the gate is server-side, not UI-only.
- LibreOffice deliberately has **no such gate**: its bridge never writes
  or saves the file — edits are tracked changes in the live buffer and
  the user saves manually, so the user already controls every overwrite.
- **Cancelled consent modal is no longer a dead end (2026-12-15):** while
  the active non-VCS document lacks save consent, an "authorize saving"
  badge (`#consent-warn`, warning triangle) sits in the status row next to
  the "no version control" pill; clicking it reopens the start-working modal
  (`reopenDocIntro` in save-consent.js, wired in documents.js) — no app
  restart needed after cancelling by mistake. The badge visibility is
  recomputed in `updateConsentWarn()` on every `setDocInfo` and after
  every modal resolution.

## Selection statistics

`server-get-statistics` returns "words chars chars-with-spaces" of the
current selection when one exists (`3 19 21` seen), `0 0 0` when the
selection is empty. Useful as a cheap selection probe before `copy`.

## Spike plan (validate before building the real app)

- **Spike 1 — DONE (2026-10-03):** named-pipe round-trip from Node works.
  `server-get-filename`, `server-get-layout`, `buffer-write`, and
  `self-insert` all verified live against LyX 2.5.3. See the protocol
  section above and `spikes/spike1-pipe.mjs`.
- **Spike 2 — DONE (2026-10-03):** clipboard selection round-trip works,
  in both directions, losslessly. See the clipboard section below and
  `spikes/clipboard-inspect.ps1` / `spikes/clipboard-set-lyx.ps1`.
- **Spike 3 — DONE (2026-10-03):** read-only `.lyx` parser implemented in
  TypeScript (`src/lyx/parser.ts`), a faithful port of lq's grammar
  (strict + recovering modes, opaque preamble/Formula/ERT handling).
  37 vitest tests pass, including strict parses of 11 real fixture files
  copied from lq (MIT) into `test/fixtures/`. Node 22 + TS 5.9 + vitest
  scaffolded (`npm test`, `npm run typecheck`).

## House rules (user instructions)

- Do not commit or open PRs without explicit approval; leave changes ready.
- Do not create worktrees; work on the current branch/folder.
- Record important decisions and findings here (AGENTS.md is the
  single source of truth for architecture, protocol notes, and pitfalls;
  the old brainstorm in notes.md was folded into README.md and removed).

## Clipboard findings (critical; live-verified 2026-10-04)

- Electron 43+ replaced the synchronous clipboard API with an async
  W3C-style one (`clipboard.read()`, `clipboard.write([ClipboardItem])`).
- **Chromium wraps custom MIME types in the Web Custom Format spec**
  (magic header + name), which LyX cannot parse.
- **The `electron application/osclipboard;format="..."` escape hatch is
  UNRELIABLE and has been removed.** Live-verified failure: identical
  payloads pasted rich via a .NET/WinForms write but literal (plain-text
  fallback) via the escape hatch; read-back through Electron's own API
  succeeds (self-consistent wrapper), so in-app verification cannot
  detect the failure — only LyX sees it.
- **The app now bypasses Electron entirely**:
  `src/clipboard/native-clipboard.ts` (a RawClipboard implementation)
  uses .NET WinForms via PowerShell on Windows (verified against live
  LyX: Formula + Foot insets paste structured), `wl-copy`/`xclip` on
  Linux (custom MIME types are native there), NSPasteboard via
  `osascript` on macOS. No npm package supports arbitrary custom
  clipboard formats (checked `@mariozechner/clipboard`/`clipboard-rs`
  bindings: text/image/RTF/HTML/files only).
- `clipboard.has('application/x-lyx')` returns false for custom formats;
  attempt a read instead.
- Diagnosis recipe: if a paste comes out as literal markup, the x-lyx
  format was not readable by LyX — test the payload by writing it via
  `spikes/clipboard-set-lyx.ps1` (.NET) and pasting through the pipe;
  that isolates payload content from the write path.
- **Linux clipboard (live-verified 2026, first Linux run):** `wl-copy`/`xclip`
  FORK a background child to serve the selection, and that child inherits
  the spawned process's stdout/stderr pipes — so a Node `close`-based wait
  never resolves (verified: 20s+ hang) until the daemon dies (i.e. when
  another app takes the clipboard), at which point the follow-up read-back
  finds the x-lyx flavor gone and `writeLyxDocumentVerified` reports "could
  not be written to the clipboard". Fix in `native-clipboard.ts`: the
  daemonizing writes resolve on `exit` (`waitForClose: false`), check the
  exit code (with stderr in the error), map ENOENT to "install
  wl-clipboard/xclip", and fall back to whichever of wl-copy/xclip is on
  PATH. Readers (wl-paste/xclip -o) still wait for `close` so no output is
  lost. The opt-in live round-trip test (`LYX_LIVE_CLIPBOARD=1`) now also
  runs on Linux.
- **Action tag before the trailing fence degraded to chat-only (live-found
  2026-12, rpm v1.20.4, beamer doc):** vibe-acp emits
  "prose\n[ACTION: insert-before p373]\n```lyx\n…\n```" — the tag is neither
  the reply's last line nor inside the fence, so parseAction returned none and
  the announced edit never happened. `createParseActionTag` (core
  `action-tags.ts`) gained a third layer, `lastLineBeforeTrailingFence`: the
  last non-empty line directly above the final fenced block. Layer order stays
  last-line → inside-fence → before-fence, so a quoted example before the
  fence still loses to a real tag inside it. Tests in
  `apps/lyx/test/server.test.ts` ("agent action parsing").
- **Clear-before-copy in the pipe-mode verifier (live-found 2026-12 Linux,
  v1.20.5 run):** the p23 failure landed on text that is NOT in the saved
  file ("Hice estas diapositivas…") — the verification `copy` read a stale
  non-empty payload because LyX's copy had not displaced the previous
  clipboard owner when the first poll read ran (a stale read is non-null,
  so the poll accepted it immediately). `selectAndVerify` now CLEARS the
  clipboard before each copy: after a clear, a stale read is null and the
  poll waits for the fresh payload; if nothing arrives, the honest
  "could not be verified … clipboard busy" error fires instead of a fake
  mis-landing. Test: "persistent stale payload" in multi-action.test.ts.
- **Stale whole-document clipboard read misreported as a mis-landing
  (live-found 2026-12 Linux, Diapositivas Candidatura):** the verification
  `copy` read back a leftover whole-document paste payload (clipboard
  transport not displaced by LyX's copy), and the error printed the file
  header as "landed on …". `selectAndVerify` now detects a payload with
  >1 top-level block as a stale read: retries once like an empty read, and
  reports it as clipboard contention ("could not be verified"), never as a
  landing. Regression tests in `test/multi-action.test.ts`
  (`staleWholeDocCopyTimes` hook).
- **Beamer outline-vs-walk offset (live-found 2026-12, Diapositivas
  Candidatura.lyx, first beamer doc):** targeting [p153] deterministically
  landed on [p147] (off by 6) — the live `paragraph-down` walk counts rows the
  file outline does not (frame/inset-inner rows), so [pN] drifts on beamer
  documents. `gotoParagraph` now identifies the landed outline row from the
  verification copy and walks the DELTA (paragraph-down/up bulk) before
  failing; regression test in `test/multi-action.test.ts` ("systematic
  outline-vs-walk offset", fake rows marked WALKONLY are walk rows but not
  file rows). Nothing is pasted on a genuine mismatch — the verification guard
  stays authoritative.
- **Empty pastes on KDE Wayland (live-investigated 2026-12, first Linux run):**
  the write path was fine (wl-copy payload verified by read-back), but LyX's
  `paste` LFUN inserted nothing — a Qt app on a mixed Wayland/X11 session may
  read the XWayland selection, and a wl-copy selection offering ONLY
  `application/x-lyx` is not reliably picked up by Qt. Fix: the Linux adapter
  now mirrors the payload onto BOTH clipboard transports when both wl-copy and
  xclip are installed (wl-copy owns Wayland, xclip owns X11; each can serve
  only one MIME type, so the payload goes as `application/x-lyx` on both).
  If xclip is absent (as on the test machine) only the Wayland selection is
  written — install `xclip` for the dual write. Note for live debugging: a
  second LyX instance needs its own `\serverpipe` (set in its userdir
  `preferences`) because `~/.lyx/lyxpipe` is already owned by the first
  instance; and LyX single-instance handoff can be avoided with `lyx -n`.
- **Empty pastes on KDE Wayland, root cause + guard (live-investigated
  2026-12-07, beamer file):** two compounding causes — (1) LyX 2.5.3 does
  not pick up a wl-copy selection offering ONLY `application/x-lyx` (paste
  replies success, buffer unchanged — reproduced in an isolated lab LyX),
  and (2) klipper re-owns text-bearing selections and strips custom MIME
  types (`application/x-kde-onlyReplaceEmpty`). Remedies: disable klipper
  clipboard sync (System Settings → Clipboard) with a Wayland-native LyX,
  or run X11 LyX + xclip. Guard regardless of remedy: pipe mode now verifies
  every paste AFTER it lands — save, re-parse the file, and require the
  pasted blocks to appear as a contiguous run (`verifyPasteLandedInFile` in
  server.ts). On failure it undoes, optionally retries once through an
  alternate clipboard transport (`RawClipboard.writeAlternate`, served by
  the other of wl-copy/xclip when installed), and when that is unavailable
  or also fails it falls back to `applyViaFileWrite`: splice the edit into
  the document FILE directly (line surgery via the outline's `line`
  numbers — the buffer is clean because the verifier just saved), then
  `buffer-external-modification-clear` + `buffer-reload`, verified again
  from the re-read file. So on Wayland-without-xclip edits still land (no
  clipboard involved); only if every leg fails does the run report an
  honest "Paste verification failed …" instead of leaving empty frames.
  The fallback supports only paragraph-targeted actions (rewrite-at /
  insert-after / insert-before / insert-top); selection-based rewrite /
  insert still need a working clipboard. Related: the paste LFUN itself can
  be REJECTED with "Command disabled" (LyX sees an empty/unusable clipboard
  — live-found 2026-12-07 on KDE after the x-lyx MIME became invisible to
  LyX); a rejected paste is routed into the same undo → alternate-retry →
  direct-file-write chain as a silently lost paste, not treated as a hard
  failure. Likewise, when the TARGETING copy-verify read comes back empty
  on both attempts (clipboard busy between LyX's copy and the read — also
  live-found 2026-12-07 on KDE), paragraph-targeted edits skip the
  unverifiable cursor choreography entirely and go straight to
  applyViaFileWrite; only a genuine mismatch (cursor landed on the wrong
  paragraph) still hard-fails. The splice scans the raw file for outermost
  \begin_layout … \end_layout ranges with layout/inset depth tracking —
  do NOT splice by the outline's `line` (it is 0-based in the parser, live-
  found 2026-12-07) or via splitTopLevelParagraphs (it closes a block at
  the first NESTED \end_layout, which mis-splits beamer \begin_deeper
  frames; live-found 2026-12-07 on the beamer slides file, where the
  fallback wrote a corrupted file and verification failed). The "Revert to
  saved document?" modal LyX shows after the file write is expected — the
  buffer-external-modification-clear + buffer-reload pair handles it.

## Native Wayland clipboard: root causes + what shipped (live-verified 2026-12-12, Fedora 45 / GNOME, Qt6 LyX 2.5.3)

Same failure shape as the Windows deaf pipe, different layer: on native Wayland
the pipe works, but the rich `application/x-lyx` paste can never land.

- **Wayland root cause is LyX's stale clipboard cache, not the Qt6 QPA.**
  Early probe (windowless PySide6 app) suggested Qt6-Wayland hides
  custom-MIME-only selections (`formats() == []`), but a WINDOWED Qt6 6.12.1
  test app on Wayland reports `application/x-lyx` correctly in
  `QMimeData::formats()` and serves its data — so the QPA is fine. The real
  loss: `GuiClipboard`'s format cache is only refreshed on `dataChanged()`,
  which races the pipe notification, so a pipe-dispatched `paste` can run
  with a stale cache and miss an `application/x-lyx` selection offered by
  another client (e.g. wl-copy), landing empty while replying OK. Fixed
  upstream by patches/lyx/0002 (fall back to querying the live QClipboard on
  wayland). Until then: paste lands empty / "Command disabled" on native
  Wayland.
- **wl-clipboard 2.3.0 can serve only ONE MIME type per selection** (two `-t`
  flags: last wins), so the payload cannot be offered alongside `text/plain`
  with wl-copy. No xclip/xsel/copyq/cliphist on the test machine either.
- LyX 2.5.3 here links Qt6 and runs NATIVE Wayland on a Wayland session (both
  `libqwayland.so`/`libqxcb.so` Qt6 plugins installed; Qt6 picks wayland when
  WAYLAND_DISPLAY is set). So on this setup the clipboard paste always lands
  empty and every rich edit goes through the direct file-write fallback
  (splice + `buffer-external-modification-clear` + `buffer-reload`, verified
  from disk). If LyX's "changed on disk" banner blocks the LFUN queue, the
  reload never executes: the buffer stays stale (empty editor) while the file
  on disk is correct, and a later LyX-side save of the stale buffer prompts
  "overwrite?" — answer RELOAD, never overwrite. The app now reports this:
  the applied SSE frame carries a `note` ("The edit is saved in the file;
  reload the document in LyX…") rendered in the panel's feedback line
  (`reloadBlocked` from `applyViaFileWrite`; `pendingExternalWrite` still
  guards app-driven saves against clobbering).
- **Remedy for true no-reload paste: XWayland is NOT deprecated for apps**
  (only X11 login sessions are). Run LyX with `QT_QPA_PLATFORM=xcb` and install
  `xclip` — the X11 selection carries custom MIME types natively and XWayland
  bridges it into the Wayland session; works on GNOME and KDE alike. New agent
  setting `clipboardTransport` (`auto`/`wayland`/`x11`, persisted in
  agent-settings.json, read LIVE per clipboard op by
  `createNativeClipboard({ settingsFile })`) picks the transport: `auto`
  dual-writes wl-copy+xclip when both exist, `wayland`/`x11` force one.
  Panel picker shown for the LyX app only (`hasClipboardTransport`).
- **Reads are dual-transport too (live-found 2026-12-15 GNOME, AppImage
  v1.22.0, errors.log):** writes were dual (wl-copy+xclip) but READS used
  only the primary transport. With LyX under X11 (`QT_QPA_PLATFORM=xcb`,
  the remedy above) on a Wayland session, LyX's `copy` lands on the X11
  clipboard while the app read via wl-paste → the copy-verify came back
  empty on both attempts → paragraph edits were routed STRAIGHT to the
  direct file-write fallback (blue "changed on disk" banner, no change-
  tracking marks) even though the paste would have landed via xclip.
  `readFormat`/`readText` now fall back to the other transport when both
  tools exist, and `clear()` clears BOTH (a stale payload on the other
  transport would otherwise survive the clear and be picked up by the
  dual read). Forced `wayland`/`x11` settings still use exactly one
  transport. Tests: test/native-clipboard.test.ts (stub wl-*/xclip bins).
  The same log showed the mid-run flip: run started on
  `capitulo05-plee-llm.lyx`, 2s after the fallback's file write LyX
  reported `Preliminal.lyx` (the master watches the included chapter's
  file; the watcher/reload can move the active buffer) — the runDocKey pin
  correctly refused ("active document changed mid-run … re-send"), and the
  change is now logged to app.log (`active document: A -> B`).
- **`file-insert <FILE>` LFUN CRASHES LyX 2.5.3 over the server pipe** —
  `ASSERTION false VIOLATED IN Undo.cpp:307` via `BufferView::insertLyXFile`
  (live-probed 2026-12-12 on a scratch instance with its own `\serverpipe`,
  with and without `ignorelang`; `self-insert` works fine). NEVER dispatch
  `file-insert` from the app. (It looked like the pipe-native clipboard-free
  rich insert for native Wayland; it is not usable.)
- The MCP variant (`packages/lyx-mcp`) is FILE-FIRST — "the clipboard is never
  involved" in its applyEdit — so the Wayland clipboard limitation does NOT
  apply to it; it shares only the empty-document splice bug (fixed there too,
  same \begin_body splice as commit 779939d) and the reload-banner caveat
  (its result carries a `reloaded` flag; verify is from disk).

## Write-path order: clipboard-first, file-write as fallback (2026-12-08)

The 2026-12-08 redesign made file-first the PRIMARY path; reverted the same
day (live-reported): file-first raised LyX's "changed on disk" banner on
every edit and the blocked reload aborted otherwise-good runs. Current
order in pipe mode: gotoParagraph + clipboard paste + post-paste verify,
then undo → alternate-transport retry → applyViaFileWrite (splice +
buffer-external-modification-clear + buffer-reload, verified from disk).
The file write is the LAST resort, never the first move. Guards kept:
reloadPreservingCursor captures the cursor at action START (preActionCursor)
and restores it after a successful reload, but if the reload was NOT
executed (banner/modal blocking the LFUN queue) it returns false and NO
further LFUNs are dispatched into the blocked queue (LyX 2.5.3 crashed
dispatching reload into the "changed on disk" banner, live-found
2026-12-08); the edit is still verified from disk and the undo stack
records the pre-edit snapshot either way. Clobber cascade guard
(live-found 2026-12-09: runs died mid-way with "invalid target paragraph"
after several successful edits): when the fallback write's reload was
blocked, `pendingExternalWrite` records the disk mtime and saveDocument
SKIPS buffer-write while that mtime is current — otherwise the next step's
save writes LyX's stale buffer over the fallback edit, reverting it and
shifting every [pN] id the agent targets next.

## File-first write path (2026-12-08 redesign) — SUPERSEDED, kept for reference

The LyX pipe has NO structured-insert LFUN (only clipboard `paste` and
plain-text `self-insert`), so the clipboard was the only way to write —
and it fails per-environment (Windows deaf pipe, KDE/klipper MIME
stripping, LyX 2.5.3 ignoring wl-copy x-lyx-only selections). Since
2026-12-08, pipe mode applies paragraph-targeted actions (rewrite-at /
insert-after / insert-before / insert-top) FILE-FIRST: `buffer-write` to
flush LyX's buffer, splice the file via `topLevelBlockRanges`,
`buffer-external-modification-clear` + `buffer-reload`, verify from the
re-read file. No clipboard, no cursor walk — identical on every OS, and
the same shape as the LO/OnlyOffice UNO paths. The clipboard choreography
remains only as a fallback when the file write fails (the original file
content is RESTORED on failure so buffer and disk stay consistent) and
for selection-based rewrite/insert, which have no [pN] to splice at.
Write-only (deaf-pipe) mode keeps the clipboard path. Undo: since
`buffer-reload` may clear LyX's undo stack, every successful file-first
splice pushes the pre-edit raw file onto `state.fileUndoStack` (capped at
50) and the undo route restores those snapshots one at a time (write +
clear + reload), only falling back to the `undo` LFUN for clipboard-path
edits — so "Undo edit" steps back through each agent edit exactly. View
disturbance: `buffer-reload` drops the cursor at the document start and
every dispatched LFUN snaps LyX's view to the cursor (see "LyX view
disturbance"), so all reloads go through `reloadPreservingCursor` —
capture `server-get-xy` (pit/pos) before the reload and restore it with
`paragraph-goto` after (live-reported 2026-12-08: the view jumped to the
top after every file-first edit). Dead pipe: if LyX crashes mid-run the
.in write fails with EPIPE — send() now re-opens the pipe once (in case it
was re-created) and otherwise throws a clean LyxPipeError "LyX connection
lost … restart LyX", instead of leaking a raw EPIPE (live-found
2026-12-08). LyX crash root cause (live-found 2026-12-08, "edited
elsewhere" banner was up when it died): the file-first path wrote the file
externally and immediately dispatched buffer-external-modification-clear
+ buffer-reload while LyX's file-watcher modal was open — a modal blocks
the LFUN queue, and reload-into-modal crashed LyX 2.5.3. Guards now: the
save is awaited until its mtime lands on disk BEFORE splicing, a 400ms
settle lets the watcher auto-reload silently on a clean buffer, and
reloadPreservingCursor THROWS when buffer-reload was not executed (no more
disk-only verification of an edit LyX never saw).

## Pitfalls found while wiring the app (2026-10-03)

- **"Command disabled" is usually a no-op, not a failure** (per LyX). `undo`
  (nothing to undo) and `copy` (no usable selection, even when
  `server-get-statistics` claimed one) hit this in real use and aborted whole
  requests. `LyxServerClient` now tolerates it for `save`, `undo`, and
  `copySelection` (the latter returns false so the caller treats a possibly
  stale clipboard as "no selection").

- **JS escape bug:** in template literals `\begin_body` is a backspace
  escape — assembled payloads were silently malformed. Regression test:
  `assemblePasteDocument` output must strict-parse (`test/context.test.ts`).
- LyX buffers flag "modified externally" if the file changes on disk under
  them; pastes then fail with that error. Clear with
  `buffer-external-modification-clear`, or avoid rewriting open files
  (close the buffer first).
- **MULTI-INSTANCE pitfall (live-found 2026-10-26)**: the user runs LyX
  with `\single_instance false`, so every window is its own process.
  Only ONE instance can own `\\.\pipe\lyxpipe` — the app drives THAT
  instance's active buffer. If a SECOND instance has the SAME file open,
  the app's `buffer-write` rewrites the file under the second buffer and
  ITS file monitor raises "modified externally — reload?" in that window
  (the edits themselves apply correctly in the pipe-owning instance).
  This is inherent two-writers-same-file behavior, not an app bug; the
  remedy is to close the duplicate window (or answer reload). Related
  write-only hazard: `readLyxWindowTitle` picks the FIRST LyX process's
  title, so with multiple instances showing DIFFERENT documents the
  fallback may resolve the wrong file.
- Agents sometimes emit LaTeX-style inline commands (`\emph{...}`) instead
  of LyX token format (`\emph on/\emph default`); the app validates and
  retries once with a corrective prompt (`findMarkupProblems`).
- **Inset spacing (verified against LyX 2.5 file output, 2026-10-24):** in
  the `.lyx` format a newline — or the blank line LyX writes after
  `\end_inset` — is a separator, NOT a space. Spaces around an inline
  inset (Formula, ref, citation, URL) must be explicit space characters:
  trailing on the text line before `\begin_inset`, leading on the text
  line after `\end_inset`. Agents naturally write
  `word\n\begin_inset Formula $x$...` and the document renders "wordx"
  (live-reported: the spellchecker sees one word). The cheat-sheet
  teaches the rule; `findMarkupProblems` lints it (Foot insets attach to
  their word, labels are exempt).
- On Windows, `opencode` is a PowerShell shim: bare agent commands must
  spawn with `shell: true` (`@acp-assist/core` `src/acp/agent-process.ts`).

## Agent specialization (2026-10-03)

LLMs know LaTeX but not `.lyx` markup. Specialization is done with:
- **Knowledge base** (`src/lyx/knowledge.ts`): a verified cheat-sheet
  (insets with required inner `Plain Layout`, token-format emphasis,
  Formula/URL/citation examples, explicit spaces around inline insets)
  attached to every Insert/Rewrite/Chat prompt. This fixed real failures:
  empty yellow Note insets, malformed URL insets, words glued to
  formulas/references (missing spaces — invisible in the raw markup).
- **Validation + retry** (`findMarkupProblems`): LaTeX-style inline

## Doubled backslashes inside Formula insets (live-reported 2026-11-26, thesis main body)

The TODO-note equation loss was literal `$...$` text; the MAIN-BODY losses were a
different pattern: the agent inconsistently emitted formulas with DOUBLED
backslashes inside the Formula inset (`$P:Fm\\mapsto\\mathbb{R}$`). In math,
\\ is a LaTeX line break, so LyX parses the command name as literal letters and the
saved file keeps the inset but with the backslashes eaten: `$P:Fmmapstomathbb{R}$`
(verified byte-exact in `tesis-unam/Preliminal.lyx` HEAD; the agent's raw reply in the
conversation history provably had the doubled form — our paste pipeline preserves
backslashes verbatim, only LyX eats them). Fixes shipped:
- `findMarkupProblems` flags `\\\\` directly followed by a letter/backslash inside any
  Formula inset (a `\\\\` row break in display math is followed by newline/`$`/`&` and
  stays legal) → one corrective retry; `extractFormulaContents` (exported) is the extractor.
- `knowledge.ts` MATH section now says: single backslashes in formulas, never doubled.
- Defense in depth: `verifyPasteInBuffer` (write-only post-paste verify) now compares the
  raw Formula contents of the paste payload vs the read-back clipboard payload
  (sub-multiset) — the preview comparison cannot see math corruption because previews
  drop formula content. On mismatch the edit is undone and the run errors.
Note: pipe mode has no post-paste content verify (only the pre-paste target verify), so
the lint + knowledge entries are the primary guard there.
  commands, empty insets, insets missing their inner layout, words glued
  to inline insets (missing spaces) trigger one corrective retry.
- ACP has no `systemPrompt` field in this SDK version, so prompt-level
  injection is the portable mechanism across agents.

## Attachments (2026-10-04)

`POST /api/session/:id/attachments` (JSON base64 `{name, mime, data}`) stores
a file under `<userData>/attachments`, converts it to text, and queues it for
the next message (consumed then cleared, chat-app semantics). The prompt gets
each attachment's name, stored path, and extracted text (40k char cap) — if
extraction fails, the agent is told the path and asked to read the file with
its own tools.

- Conversion chain (`extractAttachmentText`, exported): textual extensions
  read directly; binary formats via the markitdown CLI, trying in order:
  `LYX_MARKITDOWN` env override, `markitdown` on PATH, `uvx markitdown`,
  then the markitdown-mcp venv (`~\.local\venvs\markitdown-mcp\Scripts\
  markitdown.exe` — the same install the markitdown MCP uses). All spawns
  use `shell: true` (Windows shim quirk).
- Live conversion is regression-tested against a real PDF shipped with LyX
  (skips if LyX/markitdown are absent). Hand-crafted "minimal PDFs" are NOT
  valid fixtures — pdfplumber rejects them ("No /Root object").
- Attachment excerpts are capped at 40k chars; the prompt tells the agent
  the excerpt MAY BE TRUNCATED and that it must read/search the full
  stored file before concluding content is absent — and to search with
  short distinctive substrings (users misspell/translate terms). Live
  failure that prompted this: the agent searched only the inlined excerpt
  of a 300KB .lyx attachment, found nothing, and gave up, although the
  stored file had the section.
- UI: `+` button + chips row in the composer; `DELETE .../attachments/:id`
  removes a pending file.

## Lazy document context (outline-only for large docs, 2026-10-04)

Like Claude Code / Copilot CLI treat a repo: attach a map, let the agent
search/read on demand.

- Bodies up to 16k chars (`OUTLINE_ONLY_BODY_LIMIT`) attach in full (max
  fidelity). Larger documents attach ONLY the outline + the saved file
  path + instructions to read/search the file with the agent's own file
  tools. The buffer is saved before parsing (see staleness rule), so the
  file the agent reads is the live document.
- The prompt explains the [pN] ↔ file mapping: [pN] ids correspond to
  `\begin_layout` blocks in body document order (inset inner layouts
  count too), so the agent can locate [pN] by counting occurrences.
- ACP client handlers registered in `AcpClient` (`onRequest`):
  - `fs/read_text_file`: served from disk (supports line/limit) — lazy
    fetch for agents that use ACP FS instead of their own tools.
  - `fs/write_text_file`: REFUSED — LyX is the single writer of the .lyx
    file; agents must reply with an [ACTION: ...] tag instead.
  - `session/request_permission`: auto-approves tool calls (this SDK
    version has NO custom client-tool channel, so the agent's own
    grep/read tools + the file path are the search mechanism; permission
    auto-approval keeps mid-turn tool calls from stalling).

## Custom textclass support (2026-10-04)

`findClassLayouts` (exported, `src/server.ts`) resolves the active
document's `\textclass` to its style vocabulary: the class `.layout` file
is searched in `%APPDATA%\LyX2.5\layouts` (custom/journal classes first),
then the install's `Resources\layouts`, then Linux paths
(`LYX_LAYOUTS_DIR` overrides). `Input`/`Include` chains are followed
recursively (article -> stdclass.inc -> stdsections.inc etc.), so
`article` yields 33 styles and `beamer` 51 (incl. Frame/PlainFrame).
`buildContextBlock` injects the list into every prompt, and the auto
prompt tells the agent to use only those names or ones in the outline
(never invent layouts) — that covers Beamer posters and ported journal
templates without any per-class work.

## CI worker aborts/hangs: DOUBLE fd CLOSE was the root cause (2026-11-26)

The ubuntu CI failure showed the true native crash: `Assertion failed:
(0) == (uv_fs_close(nullptr, &close_req, file, nullptr))` -> SIGABRT (exit 134);
the same race on Windows surfaced as 0xC0000409 / a wedged worker that looked
like a hang. Cause: `fs.closeSync(fd)` followed by `stream.destroy()` (which
closes the same fd again via the threadpool), and `closeSync(fd)` +
`handle.close()` on a FileHandle-owned fd. Fix: after closeSync, set
`stream.fd = null` before destroy; close FileHandle-owned fds ONLY via the
handle. Rule for this repo: an fd has exactly one owner; never closeSync a
stream's fd and then destroy the stream, never closeSync + handle.close.
  Follow-up: the remaining teardown hang (all tests green, then vitest stuck
  terminating the worker) was the transport child keeping the worker's stdio
  open — `MockLyxServer.stop()` now awaits the child's exit (SIGKILL after 2s).
  Pipe fds are opened via callback-style `fs.open` (raw fd, single owner,
  closeSync only) — never `fs.promises.open` (the FileHandle GC-closes the fd
  later = double close).

## CI hang on windows-latest: sync pipe opens can block the loop forever (2026-11-26)

Symptom: `test (lyx, windows-latest)` sat in "Run tests" for hours (runs
45824045623 / 45824048934, and already the cancelled v1.15.0 run) with zero
output after `lyxserver-write-only.test.ts` — i.e. `lyxserver-mock.test.ts`
never completed. Introduced by the v1.15.0-era bulk-walk work (809f192/62fd655):
`walkBulk` fires N commands in one write, so N rapid reply/reset/reconnect
cycles hit the mock's pipe pools under CI parallel load.

Root-cause class: the only event-loop-blocking calls in the test workers were
the SYNCHRONOUS pipe opens — `fs.openSync(inPath, 'w')` in
`LyxServerClient.send()` and `fs.openSync(ctl, 'w')` in `MockLyxServer.start()`.
A sync pipe open pends in the kernel when no server instance is listening; a
blocked loop means NO timer fires (testTimeout included), so the worker wedges
indefinitely. Fixes shipped (commit after v1.16.0):
- client `start()` opens `.in` up front with a BOUNDED async open
  (`openPipeWriteBounded`, 10s race); `send()` throws instead of ever doing a
  sync open. Keep the FileHandle alive — extracting `.fd` and dropping the
  handle GC-closes the fd (bit us once: "Closing file descriptor on garbage
  collection" + every write-only test failing).
- mock `start()` opens `.ctl` with the same bounded async open.
- `.github/workflows/test.yml` AND `.github/workflows/build.yml` test jobs now
  have `timeout-minutes: 30` so a wedged job fails fast instead of the 6h
  default (build.yml had its own unguarded matrix and hung the tag release the
  same way — both files must stay in sync).
- Do NOT enlarge the transport's `$PoolSize` past 4: with 16 armed `.out`
  instances the deaf-mode reset at connect never surfaced to the client probe
  (mode came back `pipe` instead of `write-only`) — pool size is load-bearing
  for the deaf detection timing.
- The pipe-mock suites (`lyxserver-mock.test.ts`, `lyxserver-write-only.test.ts`)
  are skipped on the windows-latest CI job via `LYX_SKIP_PIPE_MOCK=1` (set in
  test.yml AND build.yml): the PowerShell named-pipe transport wedged that job repeatedly
  (2026-11-26; an instrumented run showed the bulk-walk test never finishing).
  The same wire protocol stays covered on ubuntu CI (FIFO transport) and on
  local Windows runs.
- `apps/lyx/vitest.config.ts` pools per OS: threads on Windows, forks on Linux.
  The native aborts (0xC0000409 Windows / SIGABRT Linux, CI 2026-11-26) were the
  double-close bug above, not the pool; but the threads pool on Linux hangs at
  worker teardown after the pipe-mock suite, so Linux keeps forks (force-killed
  per file by vitest).
- **Bulk-walk flake, inner budget (2026-12-15, CI run 49464854945):** the
  `paragraphDownBulk` test failed on ubuntu at ~30.1s — `walkBulk`'s default
  budget is `max(timeoutMs, count*50+2s)` and the harness sets `timeoutMs=30s`,
  so 10 reply-then-reconnect cycles over the FIFO transport (re-queued, not lost,
  just slow on a saturated runner) blew the 30s INNER timeout. The 2026-12-09
  fix (ea31907) had raised only the TEST timeout to 60s. Fix: the test now
  passes explicit per-call budgets (120s for the 10-down walk) and a 240s
  test timeout. App code untouched — on a healthy pipe the bulk walk replies
  in milliseconds.
- **Bulk-walk flake, saturated runner (2026-12-15, CI runs 49464854945 AND
  49661810053):** per-call budgets alone were not enough — on the saturated
  ubuntu runner a single reply-then-reconnect cycle can stretch past 60s, so
  the 2-up `walkBulk` still returned false after its whole budget (test took
  60.5s). Raising budgets further is unbounded under load. Fix: the test now
  drives FEWER bulk cycles (6 downs instead of 10, overshoot 13 instead of 20)
  AND runs with vitest per-test `{ retry: 2, timeout: 300_000 }` — each retry
  re-runs `startMock`, which mints a fresh pipe base (`mkdtemp`-unique), so a
  wedged FIFO state never carries into the next attempt. Do NOT enlarge the
  mock transport pool to "fix" this — the pool size is load-bearing for the
  deaf-pipe detection tests.

## Round-trip fixture battery (2026-11-26)

- `test/fixtures/roundtrip.lyx` — one small representative document (Section/Subsection,
  emphasis tokens, inline + display Formula with a legit `\\` row break, a TODO/yellow
  Note with a NESTED Formula, Flex URL, CommandInset ref, Foot). `test/roundtrip.test.ts`
  drives it through every mangling layer: strict parse, outline/context (math markers, no
  inset-syntax leakage), `findMarkupProblems` must return [] (valid doc = no false
  positives, incl. the display `\\`), and a byte-exact clipboard payload round trip via
  `writeLyxDocumentVerified` against a byte-faithful in-memory RawClipboard. An opt-in
  LIVE OS clipboard round trip (real PowerShell host) runs with `LYX_LIVE_CLIPBOARD=1` on
  Windows only — it would have caught the 2026-10-04 Electron custom-format bug; skip it
  when another process persistently holds the clipboard (OpenClipboard fails 100%).
- The choreography half lives in `test/multi-action.test.ts` ("fixture round-trip battery"):
  the fixture is loaded into the fake LyX and rewritten over the real SSE endpoint —
  idempotent rewrite-at of the note paragraph must leave the saved file byte-identical, and
  integrating the note into the body must keep the equation a real Formula inset.
- The multi-action fake's `paste()` now extracts the pasted block via
  `splitTopLevelParagraphs` (nested insets own inner `\end_layout` lines — the old regex
  truncated at them), and has a `mangleDoubledBackslashes` hook simulating LyX eating `\\`
  inside formulas on paste (see "Doubled backslashes inside Formula insets" above).

## Fake-LyX test harness (2026-10-04)

`test/mock-lyx-server.ts` (`MockLyxServer`) regression-tests the full LFUN
choreography in vitest WITHOUT a live LyX: an in-memory document model
(paragraphs, cursor, selection, clipboard) behind REAL pipes speaking the
wire protocol. The transport is per-platform: `test/mock-lyx-transport.ps1`
(Win32 named pipes) on Windows, `test/mock-lyx-transport-fifo.mjs` (FIFOs)
on Linux/macOS; both expose the same stdout protocol and `<base>.ctl`
control channel, so `test/lyxserver-mock.test.ts` (handshake, selection
stats, disabled no-ops, insert-after / rewrite / insert-top sequences) and
`test/lyxserver-write-only.test.ts` (deaf-pipe fallback) run on every OS.
Use this harness when adding new action verbs — never debug choreography
only against live LyX.

Windows named-pipe findings (all live-verified while building this;
each cost a debugging round):

- Node's `net.Server` named pipes are DUPLEX instances; the client's
  `fs.ReadStream` opens read-only, which registers as an INSTANT
  half-close against a duplex server. LyX's pipes are OUTBOUND (.out) /
  INBOUND (.in); replicate with `NamedPipeServerStream` and matching
  `PipeDirection` — that interops perfectly with fs streams.
- `NamedPipeServerStream` expects the BARE pipe NAME. Passing the full
  `\\.\pipe\...` path "succeeds" but creates a pipe nothing else can
  open (client gets ENOENT forever).
- `[Console]::In.ReadLineAsync()` in PS 5.1 BLOCKS the success stream
  when spawned from Node — stdout vanishes after the first flush. Never
  read stdin in spawned PS helpers; the transport takes commands on a
  third control pipe (`<base>.ctl`) instead.
- The client's `isAvailable()` (`fs.accessSync`) opens GHOST connections
  that steal single-instance pipes (next open gets EBUSY/ENOENT). Like
  LyX, the transport keeps a POOL of listening instances (top-up on
  consume) and tolerates ghosts: failed writes drop+replace the instance.
- `StreamWriter.Dispose()` closes the underlying pipe; after
  `Disconnect()` a writer dispose throws "Pipe is in a disconnected
  state", which misclassified live clients as ghosts and caused an
  infinite reply-redelivery loop. Use leaveOpen ctor overloads and do
  NOT dispose writers after disconnecting.
- The duplicate/delayed reply delivery the mock exhibits matches the
  documented real-LyX per-instance-buffer quirk — the client's
  waiter-based matching is what makes it harmless in both.

FIFO findings (from the 2026-11-01 CI flake in `lyxserver-mock.test.ts`:
`serializes overlapping same-func requests` timed out at 20s on Ubuntu,
intermittently):

- A FIFO `open(O_WRONLY)` pairs with ANY open reader fd — including one
  that already saw EOF but has not closed yet. With reply-then-close,
  the NEXT round-trip's reply could be written into that dying reader
  and silently discarded when its fd closed (fs streams close via the
  thread pool, so the window stretches under CI's parallel test load);
  or the write EPIPEd, which the old transport DROPPED (WRITE-ERROR).
- Fixes, both deterministic rather than timing-tuned: (1) the client
  marks the .out reader possibly-dying on every dispatched reply and
  `roundTrip` waits for that cycle before sending the next command; the
  cycle handler closes the fd SYNCHRONOUSLY (`fs.closeSync`) before
  resolving, so a server writer can never pair with the dying reader.
  The wait is capped at 250ms so a server that keeps `.out` open (no
  per-reply reset) never stalls. (2) The FIFO transport re-queues a
  reply on write error instead of dropping it — the retried open blocks
  until the client's reconnect reader pairs, so it always delivers.

## Auto mode / intent inference (2026-10-04)

The manual Chat/Rewrite/Insert radio modes are GONE. One input box,
one endpoint: `POST /api/session/:id/message/stream` (SSE). The app reads
the selection (if any) + document context and lets the AGENT decide the
intent; the agent must end its reply with a trailing action tag:

- `[ACTION: none]` — prose reply, document untouched
- `[ACTION: insert]` — paste the ```lyx block at the cursor
- `[ACTION: insert-top]` — `buffer-begin` (cursor to document start) then
  paste; for titles/abstracts/front matter
- `[ACTION: insert-after pN]` — insert as its own paragraph(s) right after
  [pN]: walk + verify, collapse the selection to the paragraph end
  (`char-forward`), `paragraph-break` below it, paste into the fresh empty
  paragraph (no merge into [pN]); for "add a section/paragraph" requests
  where the position follows from the outline
- `[ACTION: insert-before pN]` — insert as its own paragraph(s) right
  before [pN]: implemented by REUSING the verified choreographies —
  p(N-1) insert-after walk for N > 1 (so verification and the fresh-empty-
  paragraph trick come for free), the insert-top choreography for p1
  (buffer-begin + paragraph-break). The reported target stays pN.
- `[ACTION: delete-at pN]` — delete paragraph [pN]: walk + verify + select,
  `char-delete-forward` (removes the text), then `mergeAwayParagraph()`
  (backspace merges the leftover empty paragraph into the previous one,
  delete-forward merges with the next when it was the first paragraph).
  tryRequest resolves successful empty-data replies to '' (falsy!) —
  always compare `!== null`.
- `[ACTION: move pN pM]` — move paragraph [pN] to right AFTER [pM]
  (pM = 0 -> very top; `moveParagraph` in server.ts). Choreography:
  gotoParagraph(pN) selects+verifies it and its verification `copy`
  leaves the x-lyx payload on the clipboard, which is captured via
  `readLyxDocument()`; then the delete-at choreography removes it;
  then `save()` — CRITICAL: the destination gotoParagraph verifies
  against the FILE on disk, which is stale after the deletion, so the
  buffer MUST be re-saved before walking to the destination (adjusted
  index: M > N -> M-1 after removal; M < N -> M; p0 -> insert-top
  choreography). Then writeLyxDocumentVerified + paste (the fresh
  empty paragraph keeps the pasted layout). Moving pN after p(N-1) or
  itself is a reported no-op. Cancel/clipboard-write failure after the
  deletion tells the user to undo in LyX (the paragraph is gone from
  the document but captured nowhere else).
- `[ACTION: rewrite]` — replace the active selection with the block
- **Write-only (deaf pipe) paste verification (2026-11-08):** in write-only
  mode the pre-paste clipboard copy-verify is SKIPPED for paste actions
  (rewrite-at/insert-after/insert-before — the copy probe is slow and
  contended there, measured 1.2-5s+ per copy). Instead the paste is verified
  POST-paste from the saved file (`verifyPasteLanded`: buffer-write, re-parse,
  the pasted top-level layout blocks must appear as a contiguous run);
  on mismatch the edit is undone (`undo` LFUN) and the run errors. Pipe mode
  keeps the pre-paste copy-verify (cheap there, prevents wrong pastes).
  probeSelection itself uses a text sentinel + up to 3 copy retries instead
  of Clear (Clear is the contended op) — verified 5/5 against live LyX.
- **Active-buffer switch mid-run (live-observed 2026-11-08):** the pipe
  dispatches to LyX's CURRENT buffer — the focused window's document — and
  `server-get-filename` follows it. With two LyX windows open, focusing the
  other window mid-run silently retargets every cursor/copy/paste LFUN (and
  flips the panel's document indicator). Symptom seen live: a run started on
  "PLEE article" failed with "Could not copy the selected paragraph for
  verification" after the user alt-tabbed to the "Poster Beamer" window
  while the agent thought. Fix: message runs are PINNED to the document they
  started on (`runDocKey`, set by readStep(1)); readStep(step>1) and
  applyAction re-resolve the filename and refuse with "LyX's active document
  changed mid-run … Nothing was pasted" when it moved (save-as of an unsaved
  start buffer is the only allowed change). The copy-verify still guards
  every paste, so a wrong-buffer edit can never land.
- `[ACTION: rewrite-at pN]` — replace entire paragraph [pN] (outline
  address): ONE direct `paragraph-goto <pit> 0` jump first ([pN] -> pit
  N-1; LyX snaps its view to the cursor on EVERY dispatched LFUN, so the
  old `buffer-begin` + N-1 × `paragraph-down` walk scrolled through every
  paragraph on the way — the jump snaps once), then `paragraph-select` and
  **verify** by copying and comparing the plain text with the outline
  preview — on mismatch (or when the LFUN is rejected, e.g. older LyX) we
  fall back to the serial walk and verify again; on a second mismatch
  nothing is pasted (mis-targeted pastes cannot happen) and the selection
  is cleared (selections persist in LyX and would pollute later commands).
  Note: `server-goto-file-row` is NOT usable for addressing (it maps rows
  of the generated TeX file, needs an export first). Pit ids need not line
  up with the file outline when insets own paragraphs — hence the
  verify-then-fallback, never trust the jump blindly.
  **Live-verified 2026-11-22 (PLEE article, p50 failure):** `paragraph-goto
  <n>` does NOT take a sequential pit index — LyX's LFUNs.lyx says the arg
  is a paragraph *id*, "not the sequential number seen on the screen… unique
  for all opened buffers"; probing `paragraph-goto 49 0` on a fresh instance
  landed on the Title. The serial walk (`buffer-begin` + N-1 ×
  `paragraph-down`) DOES match the file outline 1:1 (verified row-by-row;
  inset-inner Note/Box layouts are NOT walk rows). Also that day:
  **Live-verified 2026-11-23 (PLEE article run): `paragraph-down` does NOT
  stop on a TRULY EMPTY paragraph** (no text, no inset — probe doc
  Alpha/EMPTY/Beta/Gamma walks as 3 rows), while the file outline counted
  every `\begin_layout`. `delete-at` leaves exactly such an empty shell in
  the saved file when the merge-away is tracked/not applied, so every [pN]
  past a shell was off by one between outline and walk ("[p62] should start
  with X but the cursor landed on the NEXT paragraph" — p61/p139/p142 in
  that run; the p61 shell predated the run, left by an earlier session).
  Fix: the outline (`buildDocumentContext`) and `splitTopLevelParagraphs`
  now SKIP truly empty paragraphs (inset-only paragraphs like Newpage/
  Separator stay — they ARE walk rows), so [pN] matches the live walk 1:1
  and a lingering shell is harmless. `verifyParagraphSelection` filters the
  disk blocks the same way. Also that day:
  `gotoParagraph` failed with `landed on ""` on a correctly targeted
  paragraph — the empty signature means the CLIPBOARD READ after `copy`
  came back empty (contention/clobber; the multi-instance setup and
  "PowerShell clipboard host is busy" in errors.log), not a wrong landing.
  `selectAndVerify` now retries once with a longer poll on an empty read
  (a thrown/busy host read counts as empty) and reports a distinct
  "could not be verified … clipboard read came back empty" message. A
  paragraph STARTING with a Formula inset targets fine (walk row = outline
  pN; markup verify passes) — the outline preview just drops the formula
  text, so error messages show the preview without it.
- Plain `[ACTION: insert]` merges the first pasted paragraph into the
  cursor's paragraph (it takes that paragraph's layout — live-verified
  when a pasted Subsubsection swallowed the document Title). The prompt
  warns the agent about this, and the server collapses any active
  selection first so a paste can never silently replace selected text.

**Literal-markup paste (root cause found 2026-10-04):** the paste once
came out as LITERAL markup in the document — the agent's block
strict-parsed fine and a .NET write of the same constructs pasted rich,
so the culprit was Electron's clipboard API (see "Clipboard findings").
Fixed by the native clipboard adapter. `writeLyxDocumentVerified` still
reads the payload back and retries once, and the server refuses to paste
(clean error) if it cannot verify. Never paste after an unverified write.

**LyX view disturbance (live-reported, root-caused 2026-10-09):** any LFUN
dispatched into LyX makes LyX snap its view back to the cursor — this
visibly disturbed the caret while typing in LyX AND broke
wheel-scrolling an unfocused LyX window (Windows scrolls inactive
windows; the 2s `server-get-filename` document poll kept yanking the
view back). Fix: NO polling at all. The document tab refreshes only on
composer interaction (typing, debounced 400ms, and clicking into the
input) plus connect/send/document-switch/app window focus; the selection
indicator refreshes only on connect/send/document-switch. Composer
interaction deliberately does NOT refresh the selection: reading it
dispatches a `copy` LFUN that clears/overwrites the system clipboard,
wiping text the user copied to paste into the composer (live-reported
2026-10-22). The
authoritative document + selection context is re-read server-side at
message-send time (`refreshActiveDocument` + `save` + `buildContextBlock`
+ `readSelection`), so dropping the poll cannot send stale context. The
focus watcher only polls Win32 `GetForegroundWindow` — it never touches
LyX's pipe — and change-detects its `setAlwaysOnTop` calls (no
redundant z-order churn).

**Verification pitfall (live-verified):** comparing the outline preview
with the clipboard text verbatim FAILS on the same paragraph — the .lyx
file stores straight quotes/ASCII dashes, but LyX's clipboard UnicodeText
export uses typographic ones (“ ” — …). Worse, the export ALSO prepends
layout environment labels ("Abstract When a probability…") and renders
math insets inline ($P$ -> "P"), while the parser preview has no inset
content. `normalizeForCompare` strips to case-insensitive letters/digits
and `isLikelyMatch` (both exported, unit-tested on the live failures)
slides overlapping 16-char windows over the expected text, requiring
>= 60% of them to appear in the actual text — label prefixes and math
insertions are tolerated, disjoint paragraphs still rejected.

**Staleness rule:** `/message/stream` saves the buffer (`buffer-write`,
saved paths only — untitled buffers would open Save As) BEFORE parsing
the context from disk. Live verification in use: after inserting the
title without saving, the outline still said [p1] = old first paragraph,
so rewrite-at p1 landed on the Title and the verification aborted the
paste.

`parseAction` (exported, unit-tested in `test/server.test.ts`) extracts
the tag + block; markup problems trigger one corrective retry
(`buildMarkupRetryPrompt`). The app keeps the mechanical/unsafe part
(clipboard write + `paste`), the agent owns intent. SSE frames:
`{"text"}`, `{"thought"}` (agent_thought_chunk reasoning, shown as a
one-line tail in the panel's typing indicator), `{"tool": {title, status}}`
(agent tool activity), `{"applied":
"insert"|"insert-top"|"rewrite"}`, `{"action":"none"}`,
`{"cancelled":true}`, `{"error"}`, `{"done":true}`.

## Multi-action runs (2026-10-11)

ACP only signals that ONE response finished (`stop`); it has no event for
"the agent has more planned edits". Continuing across edits is therefore an
app-level loop in `/message/stream`, on the same ACP session:

- After each successfully applied document action, the server re-reads the
  active document, SAVES the buffer, rebuilds the context, and prompts the
  agent again with `buildContinuationPrompt`: the original request, the
  list of already-applied edits, and the FRESH outline (paragraph addresses
  shift after edits — never let the agent plan against a stale outline).
- The run stops when the agent replies `[ACTION: none]` (complete, or needs
  user input), when an action FAILS (no automatic retry — a LyX timeout
  such as a modal-blocked `paste` ends the run; earlier edits stay applied),
  when the user presses Stop, or after `MAX_ACTIONS_PER_MESSAGE` (10) edits.
- Each applied edit is recorded as its own assistant turn (with `meta.step`)
  and its own `{"applied": ...}` + `{"appliedStep": n}` SSE frames, so the UI
  shows one bubble + undo button per edit and history survives restarts.
- The prompt tells the agent to apply only the FIRST edit of a multi-edit
  request and let the app re-ask with fresh paragraph numbers.
- Regression tests: `test/multi-action.test.ts` (fake agent + fake LyX over
  the real SSE endpoint) covers multi-edit success, immediate completion,
  failure halting, user cancel between edits, and the 10-edit safety limit.

**Insert-top pitfall (live-verified failure):** `buffer-begin` puts the
cursor INSIDE the first paragraph; pasting there is an intra-paragraph
insert — LyX merges the pasted content into the existing paragraph and
DISCARDS its layout (a pasted `Title` paragraph came out as plain text
glued to the first paragraph). Fix: `buffer-begin` followed by
`paragraph-break`, which leaves an empty paragraph above the text; the
paste merges into it and keeps the layout. Undoing an insert-top takes
two undos (paste + paragraph break).

**Continuation-bubble feedback fix (2026-10-24, live-reported):** a run
that applies one edit and then stops with the agent's `[ACTION: none]`
summary step renders two bubbles; the final summary bubble previously
got the per-step feedback "Replied in chat — document unchanged", which
contradicted the edit visible in the first bubble. Fix (client): on the
final bubble, when earlier steps applied edits and this step has no
action/error/cancel, skip the per-bubble feedback — the run-level note
("Finished after N edit(s)") is the accurate outcome. Plain single-step
chat replies keep the "document unchanged" label. Verified with a mocked
SSE stream (applied → appliedStep → summary text → stopped:none): bubble
1 = content + "Inserted at the top of the document" + Undo, bubble 2 =
summary + "Finished after 1 edit", no contradiction.

**Correction + replay path (same day, live-reported):** the first guard
used `|| applied`, but the server's `{action: none}` frame sets
`applied = 'none'` — truthy — so the label still rendered on live runs
(the first mocked stream omitted that frame and masked the bug). The
guard now treats applied null/'none' as "no action". The same suppression
also covers HISTORY REPLAY: the summary step is persisted as
`{result: "applied", action: "none"}` and re-rendered by
renderConversation, so a none-action assistant turn preceded by an
applied non-none assistant turn gets no label (a genuine chat reply
keeps it). Also dropped the stray "Stopped (none)" run note under plain
chat replies — the label fallback fired on intentionally-null labels.
Re-verified live on both apps with the exact server frame sequence
(incl. `{action:'none', step:2}`), two-edit runs, error mid-run, the
safety-limit stop, and replayed histories.

## Stop / cancel + session teardown (2026-10-04)

- `AcpClient.cancel()` sends the `session/cancel` notification via the
  SDK's generic `connection.agent.notify('session/cancel', {sessionId})`
  (`ClientContext` has no typed `cancel` method in this SDK version).
- `POST /api/session/:id/cancel` stops the running generation; the
  server checks `session.cancelRequested` before the markup-retry and
  before pasting, so a cancelled rewrite is never pasted.
- `DELETE /api/session/:id` tears a session down (stops the agent
  process and LyX pipe client) — used by the UI's Reconnect button.
- UI: agent settings (single command line, split client-side into
  command + args) persist SERVER-side, Stop
  button aborts the fetch + sends cancel, animated typing indicator
  (the old `setBusy` left a permanent "thinking…" bubble — fixed).

## Agents (verified end-to-end)

- `opencode acp` (v1.18.4) and **Copilot CLI `copilot --acp`** (1.0.90,
  ACP public preview) both work as the app's agent.
- `goose acp` is also installed on this machine.
- Configurable at runtime via the app's "Agent settings" panel
  (a single command line like `copilot --acp`; the UI splits it into
  command + args for POST /api/session and the settings store).

## Performance note

Response latency is dominated by the agent model. Documents up to 16k body
chars attach in full every prompt; larger ones attach outline-only and the
agent lazily reads/searches the saved file (see "Lazy document context").

## Active-document follow at send time (2026-12-15)

- **Multi-file (master + included chapters):** the pipe follows the editor's
  ACTIVE buffer, so double-clicking a chapter row in the outline switches
  the session's document. The panel now also re-reads the editor context AT
  SEND TIME (`sendText` awaits `refreshDocuments({intro:false})` before
  posting — the composer-debounce/focus refresh alone could be missed on a
  fast Send), and the stream's first SSE frame is `{"document": <key>}`
  (core `announceDocument` flag, LyX-only) so the panel syncs its document
  label/chat key when the server resolved a different file than the panel
  last saw. Attachments queue on the SESSION (not the document) and survive
  a document switch; the consent 409 does not consume them either.
  A switch MID-RUN used to refuse outright (the `runDocKey` pin — pasting
  into the wrong buffer is never allowed); the error said the session
  had switched to the new file and to re-send the message there.
  Tests: `test/active-document.test.ts`.
- **Mid-run switch now switches the editor BACK to the run's document
  (2026-12-18, live-reported on the AppImage with the tesis master +
  chapters):** the agent opened `capitulo01-introduccion.lyx` in LyX to
  check bibliographic references while a run pinned to
  `capitulo05-plee-llm.lyx` was in flight; the run aborted with "active
  document changed mid-run" and the chap-5 edit fell back to the direct
  file write (app.log: `active document: ... -> ...` + the mid-run error
  in errors.log). Fix in `ensureRunDocument` (server.ts): when the active
  key moved mid-run, dispatch `file-open <runKey>` (activates the
  already-open buffer) and poll `server-get-filename` until it reports
  the run's document again (bounded by `TIMINGS.documentSwitchPollMs`),
  then re-resolve `documentPath` and CONTINUE the run there — the run's
  edits belong to the run's document, so "the agent opened another chapter
  to read it" no longer aborts the run or retargets the edit. Only when
  the switch-back fails (or the new key is the unsaved pseudo-key) does it
  still refuse, and the error now says the document "could not be switched
  back". The switch-back is logged to app.log (`mid-run active document A
  -> B: switching the editor back to the run document` plus the
  `active document:` flip back). The agent prompt (CHAT_KNOWLEDGE
  ADDRESSING) now also tells the agent that [pN] addresses the ACTIVE/run
  document and to READ other files of a multi-file document with its file
  tools instead of opening them in the editor. Tests:
  `test/multi-action.test.ts` ("switches the editor back to the run
  document when it moved mid-run", and the refusal case with the fake's
  file-open disabled).
- **Mid-choreography flips + fallback file pinning (2026-12-19, live on the
  updated AppImage with the tesis master + chapters):** the 2026-12-18 fix
  only guarded the run's CHECK points (readStep / applyAction entry); the
  agent opened `capitulo02-lenguaje-lprob.lyx` in LyX while thinking and
  the buffer flip landed DURING the p70 walk, so the copy-verify read the
  wrong buffer and all three `delete-at p70` attempts failed with
  "clipboard read came back empty on both attempts" (app.log flips at
  16:32:19/16:35:36/16:37:13 each ~1s after the targeting failure;
  errors.log has the three gotoParagraph p70 lines; the thesis git tree
  stayed clean — nothing was written). delete-at has NO file-write fallback
  by design (a blind delete on an unverified target could remove the wrong
  paragraph). Fixes in server.ts:
  (a) `gotoParagraph` is now a wrapper over `gotoParagraphOnce`: on failure
  it calls `recoverRunDocument` — re-resolve the filename, and when the
  active buffer moved away from the run's document, `switchEditorTo`
  (file-open + bounded poll + refresh) back and retry the targeting ONCE.
  (b) Every switch-back sets a one-shot `agentNote` (LyxState) that
  `buildContextBlock` appends to the next context block and clears: it
  tells the agent the editor was switched back and to READ other files
  with its file tools (fs/read_text_file or shell), not open them in LyX.
  (c) `applyViaFileWriteInner` now pins the write target to `runDocKey`
  (via `runDocPath`) instead of `session.state.documentPath` — panel
  /documents polls re-resolve documentPath mid-run and the old code could
  have spliced ANOTHER chapter's file (latent wrong-file write); the
  snapshot/header reads take an explicit path, and before dispatching
  clear+reload the active buffer is re-resolved and switched back, or the
  reload is skipped entirely (reloadBlocked note + pendingExternalWrite)
  so no LFUN ever mutates the wrong buffer.
  (d) delete-at's targeting-failure error now says the fallback does not
  cover delete-at (blind delete unsafe) and names the Wayland remedy
  (QT_QPA_PLATFORM=xcb + clipboardTransport=x11).
  Tests: `test/multi-action.test.ts` ("recovers when the active buffer
  flips mid-choreography…", "the direct-file fallback pins the write to
  the run document when documentPath flipped mid-run"; fake hooks
  `onGotoFlip` / `emptyCopyWhenFlipped` / `noFileOpen`). Note the standing
  environment trigger remains: on native Wayland with LyX 2.5.3 the
  copy-verify reads come back empty (clipboardTransport still "auto" on
  the user's machine) — the xcb+xclip switch is still the real remedy.
- **Live-reported 2026-12-15 (multi-file test, v1.22.0):** (a) on
  Wayland-without-working-x-lyx the clipboard paste lands nothing, so
  paragraph-targeted edits go through the direct file-write fallback —
  the user sees LyX's "changed on disk" banner and LyX change tracking
  does NOT mark those edits (buffer reload, not an edit; use git diff).
  The applied frame's `note` now says exactly that when the reload is
  still pending. Environment remedies stay: patched LyX 2.6 (patch 0002),
  xclip + `clipboardTransport: x11`, or disable klipper. (b) "the agent
  jumped to the master by itself and got stuck": the pipe follows the
  pipe-owning window's active buffer — with several LyX windows the app
  can see the master while the user edits a chapter in another window.
  Every active-document change is now logged to `<userData>/logs/app.log`
  (`active document: A -> B`), so a mid-run abort is diagnosable from the
  log. (c) The post-send panel refresh no longer re-renders the chat to a
  different document (`refreshDocuments({intro:false, chat:false})`) —
  previously a mid-run switch re-rendered away the run's error bubble,
  which read as "jumped and stuck".

## Multi-document, streaming, history (2026-10-03)

The LyXServer pipe follows LyX's ACTIVE view, so documents are handled
dynamically:
- Every request re-reads `server-get-filename`; conversations are keyed
  per document path (unsaved buffers share the `(unsaved)` key).
- The document selector refreshes only on composer interaction and on app
  window focus (no timer — see the "LyX view disturbance" note above),
  showing a tab selector; switching sends `file-open <path>` which
  activates an already-open buffer. The focus-time refresh is documents
  only (refreshing the selection would dispatch a `copy` LFUN that
  overwrites the system clipboard on a passive focus).
- The pipe has NO "list open buffers" LFUN (`window-list` -> "Unknown
  action", verified live), so the selector's tab list is seeded on session
  creation from the persisted history keys (`listKnownDocuments`, exported
  from server.ts): paths whose history file exists AND still exist on disk.
  Verified: historical keys and fresh `server-get-filename` replies both use
  LyX's forward-slash path form (`C:/Users/.../doc.lyx`).
- Reconnect is a toolbar icon button (always visible, works while
  connected); a "talking to LyX…" spinner + text shows in the status row
  while any LyX pipe request is in flight (counter-based, wraps
  documents/selection/switch/undo and the pre-stream context read).
- Chat history persists to `<userData>/history/<hash>.json` per document
  (Electron userData is `%APPDATA%/Electron` until we set an app id /
  package the app).
- **Multiple conversations per document (2026-11-23):** besides the active
  `<hash>.json`, "start a new conversation" archives it to
  `<hash>.<timestamp>.json` (nothing is deleted). Core routes (shared with
  the other apps): `GET /api/session/:id/conversations` (list with
  turnCount/preview/lastTimestamp/active), `POST …/conversation/reset`
  (archive active + clear in-memory/handoff), `POST …/conversation/switch`
  `{file}` (archive active, promote the chosen file, return its turns).
  The panel's start-working modal (the old save-consent modal, generalized
  to "we are going to edit this document now" + VCS line + session picker)
  shows at CONNECT time and whenever the active document changes — once per
  document per panel session, not on send. The choice is applied in place
  (no reconnect: the agent is still fresh at connect, and per-document
  histories are keyed), so pending attachments and composer text survive;
  the switch route re-seeds the replay handoff so a switched-in history is
  replayed on the next message.
- Chat streams via SSE (`POST /chat/stream`, `data: {"text": ...}` frames,
  ending `{"done": true}`); agent updates have a 240s timeout so a stuck
  agent surfaces an error instead of hanging silently.
- The ACP SDK's `ActiveSession.prompt()` resolves only at end-of-turn while
  `nextUpdate()` reads a queue that fills concurrently. Never await the prompt
  request before draining updates: doing so holds every thought/tool/text/usage
  callback until the turn is over. Start the request, consume updates
  immediately, then await its result on the queued stop message. A fixture
  completion marker regression covers this ordering. Live `vibe-acp` verification
  on the thesis master delivered first usage/thought/text/tool activity at
  5.7/7.3/11.5/13.1 seconds respectively during a 59.5-second turn; availability
  and cadence still depend on what the configured agent emits.

## Save-as conversation migration (2026-11-07)

- **Live-reported bug:** from a New File, sending a message prompted LyX's
  Save As; after saving as e.g. `CV ACP Assist.lyx` the conversation stayed
  keyed under the placeholder `newfile2.lyx` (persisted history confirmed:
  the whole run landed in the `newfile2.lyx`-keyed history file).
- **Placeholder titles are not paths:** LyX titles an unsaved buffer
  `newfileN.lyx` with NO directory hint (`NEWFILE_PLACEHOLDER_RE` in
  pipe-config.ts). The write-only `getFilename` fallback now returns ''
  for such titles instead of matching the name against known documents /
  the session file — previously an unsaved buffer could alias a real
  same-named file on disk (the user's `tesis-unam/newfile2.lyx` paper),
  which both keyed the chat under the wrong document AND made the
  message flow's `buffer-write` open Save As. A `newfileN.lyx` title WITH
  a dir hint is a genuinely saved file and still resolves. Trade-off: a
  saved file named `newfileN.lyx` sitting in LyX's own CWD (no hint) is
  reported as unsaved.
- **Empty filename replies are normalized:** `server-get-filename` (and
  the fallback) reply '' for an unsaved buffer; `refreshActiveDocument`
  now stores `null`, so the conversation key is the `(unsaved)`
  pseudo-key, never the empty string.
- **Migration on save-as:** when the active path changes, the backend
  moves the conversation to the new key ONLY when the old key is a
  placeholder (`(unsaved)` or a `newfileN.lyx` basename), the old key has
  turns, the new key has none (an existing document's history is never
  clobbered), and the rename came from a save of that buffer — either we
  just issued `buffer-write` for it (`saveAsCandidate`, set in
  `saveDocument`, which also re-reads the filename right after saving)
  or the new path was written to disk within the last 10 min (the user
  completed Save As / Ctrl+S manually; the window is generous because
  the panel may poll late). The move covers the in-memory turns, the
  unseen-history handoff counter, and the persisted history file
  (`ConversationStore.migrate` in core; the source file is deleted and a
  pending debounced write for it is cancelled). Plain tab switches
  between saved documents never migrate. Tests: `test/save-as-history.test.ts`.

## UI scroll fix (2026-10-10)

- **Scroll-into-empty-space bug (live-reported):** the chat `<main>` is a
  flex column with `overflow-y: auto`. The typing indicator (and empty
  state) are toggled with `.hidden = true`, but no CSS rule made the
  `hidden` attribute win over `display: flex` — a hidden `.typing` (or
  `.empty`) still occupied layout space, inflating `scrollHeight` so the
  user could scroll past the last message into blank space (worst while
  "talking to LyX…" kept the indicator present). Fix: a global
  `[hidden] { display: none !important; }` rule; `showEmpty()` now also
  re-appends the element so it stays the last child.

## Chat scroll UX: root-cause overscroll fix + question ticks (2026-10-24)

- **The blank space was still reachable via the DOCUMENT, not `main`**
  (live-verified with a static server + devtools): the typing indicator
  contains a `.sr-only` span (`position: absolute`), but no ancestor up
  its chain was positioned — so its containing block was the viewport and
  its static position sat ~content-height below the fold. While the
  indicator was visible (exactly "waiting for response"), it inflated
  `documentElement.scrollHeight`, making the whole page scrollable; wheel
  scroll chained from the chat to the document and scrolled past the last
  message into blank space. Fix: `main { position: relative; }` (main
  becomes the containing block and clips it) plus `overflow: hidden` on
  `html, body` as a safety net — the panel is a fixed window and the
  document must never scroll. The 2026-10-10 fix above was real but
  addressed a different inflation path.
- **Auto-follow was silently broken in long transcripts:** the old
  `scrollToBottomIfNear` re-measured "near bottom" AFTER the append — a
  single appended message (~82px bubble+gap) exceeds the 60px threshold,
  so a user parked at the bottom would not see their own question, the
  typing indicator, or streamed chunks arrive. Fix: a `followChat` flag
  maintained by a scroll listener (position of the last user scroll);
  `scrollToBottomIfNear` scrolls when following, does nothing when the
  user has scrolled up to read (no yanking mid-stream).
- **Question ticks (user request, GitHub-Copilot-style):** a 14px rail
  beside the chat (`#scroll-ticks` in a new `.chat-wrap` around `main`) —
  one small marker per user question, positioned proportionally to the
  transcript. Hover shows the question text, click smooth-scrolls it to
  the top. Hidden while the transcript fits the viewport. Updated by a
  MutationObserver on `main`'s direct children (messages, typing
  indicator visibility) + window resize — deliberately synchronous, not
  rAF-coalesced, because rAF is paused when the panel window is hidden
  (user switched to LyX) and would leave stale ticks. The rail lives in
  `.chat-wrap` (not inside `main`) so it stays fixed while content
  scrolls; `main` is `position: relative` so `.msg.offsetTop` is in
  `scrollTop`'s coordinate space.

## Action outcome persistence + error log (2026-10-10)

- Each assistant turn can carry `meta: { action, target, target2, result:
  "applied"|"error"|"cancelled", error? }` — recorded AFTER the action is
  applied (or fails), not when the agent replies. Persisted into the same
  per-document history JSON; the UI renders the outcome badge on reload, so
  a failed move/delete/rewrite survives an app restart. Old histories
  without `meta` load fine (field is absent).
- All API errors (wrapped routes AND the SSE stream catch) append a
  timestamped line to `<userData>/logs/errors.log` (best-effort; logging
  never breaks the request path). `logDir` is a new optional
  `ServerOptions` field, wired in `electron/main.ts`.

**Preview pollution fix (root cause of the 2026-10-10 move failure):**
`collectTexts` in `src/lyx/context.ts` was picking up inset FILE SYNTAX as
visible text — `status open` (a Note inset property) and `LatexCommand
citep` / `key "..."` / `literal "..."` (inline-inset arguments) are stored
by the parser as plain `text` children of the inset block. The outline
preview for every paragraph containing a Note was prefixed with
"status open …", shifting the fuzzy verification windows so
`isLikelyMatch` could pass on the WRONG paragraph (or fail on the right
one) — the walk landed one paragraph off and the move's destination
verification failed with "couldn't find the target".
Fix: `collectTexts` now takes an `insideInset` flag and drops
property-like lines (`status open|collapsed`, `key `, `literal `, `name `,
`target `, `LatexCommand `, `label `) ONLY when directly inside an inset
block — paragraph text that merely starts with those words survives.
Regression tests in `test/context.test.ts`.

**Preview pollution, round 2 (2026-10-10 live failure):** paragraph
targeting failed on the RIGHT paragraph ("Let [Formula] be the polynomial
justification for [ref eq:LotJ]…"): `CommandInset ref` arguments
(`reference "eq:LotJ"`, `plural "false"`, `caps "false"`, `noprefix
"false"`, `nolink "false"`) leaked into the preview as visible text
(~60 chars of invisible junk poisoning the fuzzy windows). Fix:
`INSET_QUOTED_PROP_LINE` in `src/lyx/context.ts` drops the exact
`name "quoted value"` property form inside insets (quoted form required,
so prose like "after the proof…" in a note survives).

**Structure-vs-structure paragraph verification (2026-10-10 refactor):**
formulas and complex formats are first-class for this user, so the whole
"preview vs rendered UnicodeText" comparison was replaced (the
normalizeForCompare/isLikelyMatch layer stays only as a fallback).
`verifyParagraphSelection` (exported, `src/server.ts`) now checks, in
order:
1. **'markup'** — exact whitespace-insensitive comparison of the copied
   selection's raw `application/x-lyx` payload (first top-level layout
   block via `splitTopLevelLayouts` / `normalizeMarkupBlock`, both
   exported from `src/lyx/context.ts` — inset-inner layouts do NOT
   split) against the SAVED file's block at index N-1. Lossless: Formula
   insets, refs, notes compare byte-for-byte; a pure display equation
   verifies as reliably as prose.
2. **'preview'** — same-parser fuzzy fallback (payload parsed by OUR
   parser, preview compared with the outline preview): tolerates
   cosmetic re-serialization by LyX, still rejects a different paragraph.
3. **'text'** — legacy UnicodeText fuzzy match, only when the clipboard
   holds no x-lyx payload.
`gotoParagraph` reads the payload (not UnicodeText) after the
verification copy and returns it as `payload` — `moveParagraph` reuses
it instead of a second clipboard read. The stale-file semantics are
unchanged: both sides compare against the SAVED file (the staleness rule
saves before parsing; move re-saves after its deletion).

**Pipe client rule (important):** never consume stale/unmatched replies
from the buffer — Windows broadcast duplicates of earlier requests would
be mistaken for fresh replies. Waiters are registered before sending, so
genuine replies always reach their waiter directly.

## Floating window UI (2026-10-03)

Frameless (`frame: false`) has cross-platform issues on Linux/macOS, so
we now use a normal framed window. It floats on top only while a LyX
window is the Windows foreground window (polled via PowerShell). The user
can still disable the floating behavior with the pin toggle in the toolbar.
UI calls Electron window controls through a preload bridge
(`window.electron`).

## Validated end-to-end (2026-10-03, opencode ACP agent)

Full flagship loop with the Electron app running against live LyX:
select in LyX -> `copy` -> structured read via osclipboard -> agent
rewrites -> markup validation -> raw clipboard write -> `paste` replaces
the selection -> `buffer-write`. Insert-at-cursor and undo also wired.

## Current state

- Project scaffolded: Node 22 + TS 5.9 + vitest + Express + Electron 43
  (`npm start` launches the companion app; `npm test`, `npm run typecheck`).
- `src/lyx/parser.ts` — read-only `.lyx` parser (lq grammar port).
- `src/lyx/context.ts` — outline/addressing, paste assembly, markup validation.
- `src/lyxserver/client.ts` — LyXServer pipe client (LFUN dispatch).
- `src/clipboard/lyx-clipboard.ts` + `src/clipboard/native-clipboard.ts` —
  x-lyx clipboard abstraction + cross-platform native adapter.
- ACP client, shared types, attachment conversion, and chat-history
  persistence live in the workspace package `@acp-assist/core`
  (`packages/core` at the monorepo root, shared with the LibreOffice app).
- `src/server.ts` — Express API: session (+ teardown), unified
  `/message/stream` (agent-decided intent: chat/insert/rewrite),
  documents, selection, undo, cancel. `src/electron/main.ts` + `public/` — UI.
- `src/standalone.ts` — headless dev entry (no Electron): serves the
  panel + API on a dynamic port (`PORT` env overrides); run
  `node dist/standalone.js` to drive the app from scripts/tools
  (same pattern as the LibreOffice app).
- `test/mock-lyx-server.ts` — fake LyXServer harness (see its section).
- 102 vitest tests green. Monorepo + shared core since 2026-10-22: this
  repo hosts both apps (`apps/lyx`, `apps/libreoffice`) over npm
  workspaces; shared code lives in `packages/core` (`@acp-assist/core`).
  The default agent command is `vibe-acp` everywhere (opencode retired).
- Tool-call progress in the stream is DONE (2026-10-04): `AcpClient.prompt`
  forwards `tool_call` session updates via `onToolCall`; the server emits
  `{"tool": {title, status}}` SSE frames; the UI shows one quiet muted line
  under the assistant bubble ("Using grep…" → "Used grep, read_file") instead
  of the typing indicator while tools run.
- Merge/split paragraph verbs DONE (2026-10-04): `[ACTION: merge pN pM]`
  (M must be N+1) = gotoParagraph(pN,'rewrite') + collapseSelectionForward
  + `mergeWithNextParagraph()` (char-delete-forward at the paragraph END
  deletes the break; the cursor MUST be at the end — at the start it just
  deletes a character). One undo reverts. Split needs NO new verb: rewrite-at
  pN with 2+ \\begin_layout paragraphs in the block splits it (verified
  mechanism all along). Tests: parseAction merge tag + mock merge choreography.
- Next: packaging.
- Packaging DONE (2026-10-04, cross-platform + CI 2026-10-10):
  `npm run package` -> electron-builder to `dist-release/` (gitignored).
  Targets: Windows `nsis` + `portable` + `zip`, macOS `dmg` + `zip`, Linux
  `AppImage` + `deb` + `tar.gz`. Icons: `build\icon.ico` (Windows installer
  + window icon) and `build\icon-256.png` (mac/linux dock + window icon),
  both generated by `scripts/generate-icon.ps1` (System.Drawing, needs
  Windows PowerShell) from the same design as `public/logo.svg`. The binaries
  are GITIGNORED; the CI Windows runner regenerates them via the script, and
  A dedicated `icons` CI job (Windows) regenerates them and uploads both as
  an artifact; every `build` job (mac/linux/windows) downloads that artifact
  into `build/` before packaging. `src/electron/main.ts` sets the
  BrowserWindow icon from `build/icon-256.png` when present and degrades
  silently in unpackaged checkouts.
  `.github/workflows/build.yml` (modeled on dap-gui's): `test` job (ubuntu,
  `npm ci` + `npm test` + `npm run typecheck`), then a 3-OS `build` matrix
  that generates icons on Windows and runs `npx electron-builder --publish
  never`, uploading per-OS artifacts; a `release` job publishes a DRAFT
  GitHub Release with all artifacts when a `v*` tag is pushed. The Windows-
  only pipe-mock test suite (`test/lyxserver-mock.test.ts`) and the
  markitdown live PDF test skip on non-Windows via `process.platform`
  guards. Packaging pitfalls found (each a debugging round):
  - Preload MUST be CommonJS: sandboxed preloads run outside the ESM
    pipeline ("Cannot use import statement outside a module"). Fixed by
    excluding src/electron/preload.ts from the ESM tsconfig and compiling
    it with tsconfig.preload.json; `npm run build` chains both.
  - The ACP SDK declares `zod` as a PEER dependency — it only worked in dev
    because npm hoisted vitest's zod; the packaged app crashed with
    ERR_MODULE_NOT_FOUND until `zod` was added to OUR dependencies.
  - A "JavaScript error" modal from an OLD build keeps appearing while the
    new build is still running — kill instances before re-testing.
  - The packaged app gets its own identity: userData is now
    `%APPDATA%\LyX ACP Assist` (appId com.guzma.lyx-acp-assist) instead of
    the generic `%APPDATA%\Electron`.
  - Verified end-to-end: packaged exe starts, serves the UI, `/api/status`
    reports the live LyX pipe, remote debugging (--remote-debugging-port)
    confirms the renderer loads our URL.
  - electron-builder reads the Electron version from
    apps/<app>/node_modules/electron/package.json — a DIRECT path, no
    upward walk — and, failing that, from the app package.json spec,
    which must be EXACT (`^44.x` ranges fail: "Cannot compute electron
    version ... not fixed in project"). The v1.4.0 CI builds broke when
    the Track C lock regen unified both apps' electron at 44.9.3 and
    npm hoisted it to the workspace ROOT (previously the apps resolved
    different versions, keeping electron workspace-local where
    electron-builder found it). Both apps now pin
    `"electron": "44.9.3"` — bump the pin deliberately when upgrading.
## Track A performance fixes (2026-10-26)

Audit-driven hot-path fixes (root `next-steps.md` section 3). All gated
on the mocked suite + typechecks; live LyX testing still blocked by the
upstream pipe bug, so clipboard/pipe behavior was verified by live OS
probes (real PowerShell + real Windows clipboard) rather than LyX.

- **Document snapshot (`src/server.ts`)**: the server caches a parsed
  snapshot `{path, mtimeMs, raw, ctx}` on the Session; every app-driven
  save goes through `saveDocument()` which nulls the snapshot BEFORE
  saving — mtime alone is NOT a safe invalidation (same-tick writes
  share a filesystem timestamp; the 10-edit safety-limit test caught
  this). mtime mismatch still covers external changes. One parse per
  step (context build, paragraph walk, verification, header all reuse
  it); a move choreography parses twice instead of five times.
- **Poll-verify, not fixed sleeps**: `pollUntil()` (in `@acp-assist/core`
  `history.ts`) — documents/switch polls `getFilename` (2s cap),
  copy→read polls the clipboard payload (500ms cap). The 100ms
  pre-paste sleeps are GONE: `writeLyxDocumentVerified` reads the
  payload back, so it is globally visible and the sleep guarded nothing.
  The write-only graces in `client.ts` (`request`/`probeSelection`)
  remain fixed sleeps.
- **Persistent PowerShell clipboard host (`src/clipboard/native-clipboard.ts`)**:
  ONE long-lived `powershell -NoProfile -STA` process serves all
  clipboard ops over a JSON line protocol (op in: write/readFormat/
  readText/clear; one line out: OK / ERR / NONE / DATA <base64>).
  PITFALL CORRECTION: the earlier "never read stdin in spawned PS
  helpers" rule is specific to `[Console]::In.ReadLineAsync()` — SYNC
  `[Console]::In.ReadLine()` in a loop streams one response per
  command from Node (live-probed). Two real pitfalls found instead:
  (1) host handles must be REF'd while a command is pending — an
  all-unref'd host drains the Node event loop during PowerShell's
  ~1.5s boot and Node exits (code 13, unsettled await) before the
  response arrives; idle hosts are unref'd again and die on stdin
  close at process exit. (2) `npm run build`'s tsc EMITS despite type
  errors unless `--noEmitOnError` — check for `error TS` in build
  output, not just the exit code. Live-probed: warm ops ~1.7ms each
  (was a 200-600ms spawn per op); `pipe-config.ts`'s window-title read
  still spawns per call (same host pattern would fit it later).
  (3) **Clipboard contention retry (live-found 2026-10-26)**: opening the
  clipboard fails transiently while another process holds it (the
  editor mid-copy, a clipboard manager, a second LyX instance) — a
  `readText` mid-selection killed a whole message with "Requested
  Clipboard operation did not succeed". Every clipboard-touching op in
  the host now retries 10×/30ms before surfacing the error (and the
  Node-side ERR decode was off by one — `slice(4)`, not `slice(5)`; it
  ate the "E" of "Exception"). Live-probed against an 80%-duty-cycle
  OpenClipboard hammer: 0 hard failures over 50 write+read pairs.
- **sessionInfo outline is opt-in**: `GET /api/session/:id` skips the
  full document read unless `?outline=1`; the session-creation response
  includes it. The core session route passes the flag; the panel's
  refresh chain uses the light GET.
- **Panel streaming render (`public/conversation.js`)**: SSE text chunks coalesce
  into one full fence-aware render at most every 100ms
  (`LIVE_RENDER_MS`); `appliedStep`/done/error/abort render immediately
  and cancel the pending timer; the abort path renders once more so a
  stopped bubble keeps everything streamed. Previously every chunk
  re-rendered the whole accumulated reply (O(n²)).
- **`unconsumed` reply buffer deleted** from `LyxServerClient`
  (unmatched lines are deliberately dropped — the pipe-client rule).
- **`findClassLayouts` memoized per textclass**; **`hasFormulaInset`**
  short-circuit walk replaces the JSON.stringify scan; action-tag
  regexes hoisted to module constants.
- **History persistence is debounced** (`@acp-assist/core`
  conversations store): 500ms per-key trailing debounce + `flush()`;
  the stream loop flushes at `{done:true}` and in the error path.

## API bearer-token auth (audit B1, 2026-10-26)

The companion API (127.0.0.1 + random port) now REQUIRES auth on every
`/api/*` request — any local process or a DNS-rebinding page could
previously `POST /api/session` with an arbitrary agent command (spawning
any executable). Shared implementation in `@acp-assist/core` `auth.ts`:

- Random 256-bit bearer token per server (option `apiToken` to pin it;
  exposed as `app.locals.apiToken`).
- Loopback Host-header check (DNS-rebinding guard).
- `express.json` limit cut 50mb → 5mb.
- The panel gets the token SAME-ORIGIN: `GET /` serves index.html with
  `window.__ACP_TOKEN__` injected (static assets stay unguarded — they
  are not sensitive; a cross-origin page can send requests but never
  READ responses, so it cannot obtain the token). Both panels' `api()`
  and the stream fetch send `Authorization: Bearer …`.
- External tools read the token from the companion record the server
  writes: LyX `<userData>/companion.json` (dev: `<tmp>/lyx-acp-assist-
  dev/`), LO `%APPDATA%/LibreOffice ACP Assist/companion.json` —
  `test/live_drive.mjs` reads it (`API_TOKEN` env overrides).
- TEST PITFALL: `fetch()` (undici) refuses to override the Host header,
  so the rebinding test uses a raw `http.request`.

## Track B robustness fixes (2026-10-26)

- **Action-tag anchoring (B5)**: all four tag parsers resolve in layers —
  the reply's LAST non-empty line wins (core `lastNonEmptyLine`); else a
  tag INSIDE a fenced content block still counts (core `lastFencedMatch`;
  live-observed 2026-10-24 — agents sometimes leave the tag inside the
  fence, and the strict form would silently drop those edits); bare prose
  is never searched. A quoted example mid-reply can no longer misparse.
- **Same-func pipe requests are serialized (B11)**: replies match by
  client:func only (no wire request id), so overlapping same-func requests
  cross-resolved; request() chains per-func. Tested with two concurrent
  round-trips over the named-pipe mock.
- **Idle-session GC (B2)**: sessions carry lastActive (per request + per
  SSE frame); a sweeper tears idle sessions down fully (pipe bye frees a
  client-registry slot + agent stop). Default 30min; `sessionIdleMs`
  option. Fixes the F5/crash-reload orphan leak.
- **Clipboard text save/restore (B4)**: the message stream saves the
  pre-run TEXT flavor and restores it at the end (best-effort; non-text
  flavors cannot be preserved by the adapter). RawClipboard gained
  `writeText()` on all three platforms (new `writeText` op on the
  PowerShell host; empty string clears) — live-probed on Windows.
- **Timings live in `src/timings.ts` (B8)**: TIMINGS feeds the pipe
  client defaults and the poll caps; the markup-retry prompt now has the
  same 240s timeoutMs as the main prompt (it previously had NONE).
- **Unpinned paths (B10)**: findClassLayouts discovers the user layouts
  dir via the version-globbing pipe discovery and probes every installed
  `LyX *` under Program Files newest-first; FALLBACK_HEADER's pinned
  \lyxformat 643 is version-safe (LyX upgrades older formats on read).

## Shared panel package (audit Track C, 2026-10-26)

The two ~85%-identical panels are now ONE panel in `@acp-assist/panel`
(`packages/panel`): shared `public/` assets — `app.js` (entry point) plus
ES modules (`state`, `api`, `markdown`, `messages`, `typing`, `status`,
`save-consent`, `install`, `documents`, `events`, `conversation`,
`attachments`) loaded via `<script type="module">` — and
`style.css`/`index.html`,
config-driven via a `PanelConfig` injected at boot (`src/panel-config.ts`
per app). LyX's config: fenceRe 'lyx', statusKey 'lyxPipeAvailable',
cursorTerm 'layout', hasSaveConsent true, hasInstallFlow false,
composerRefreshSelection FALSE (the clipboard-clobber rule),
theme 'theme-lyx' (the Warm Parchment palette lives in the shared CSS as
`:root.theme-lyx`).

- **CSP PITFALL (live-found)**: the panel's tight CSP
  (`default-src 'self'`) BLOCKS injected inline scripts — an inline
  `<script>window.__ACP_TOKEN__…</script>` silently never ran, so the
  browser panel had no token and every API call 401'd (masked until the
  Track C live browser check because the earlier B1 live runs drove the
  API directly). Token + config now ship via an EXTERNAL same-origin
  `/panel-boot.js`.
- The app's `public/` dir now holds ONLY logo.svg (served via
  `assetsDir` BEFORE the shared panel dir); the shared HTML carries both
  apps' optional elements hidden (consent modal, vcs-warn, install
  button).
- `src/electron/main.ts` and `src/standalone.ts` are thin calls into the
  panel package's `createElectronMain` / `createStandaloneServer`;
  preload.ts deliberately stays per-app (5 identical lines compiled
  into the packaged dist layout — see the panel package note).
- The companion record still lives at `<dev dataDir>/companion.json`
  (standalone) / `<userData>/companion.json` (packaged).
- Live browser check (Playwright): LyX panel boots with theme-lyx,
  correct config strings, the consent modal present-but-hidden, zero
  console errors.

Also (Track D start): all four action-tag parsers now share core
`createParseActionTag` (the B5 layering + captures); LyX's parseAction
keeps only its vocabulary + outcome shaping.

- **Per-app userData (live-found 2026-10-26)**: unpackaged runs
  (`npm start` / `electron ./dist/...`) would otherwise share
  Electron's DEFAULT userData folder (`Roaming/Electron`) with the LO
  app — one shared history dir cross-seeds each app's document
  selector with the OTHER app's documents (the LO dropdown listed
  .lyx files), and settings/companion records collide.
  `createElectronMain` now requires `userDataDirName` and applies
  `app.setPath('userData', appData/<name>)` before anything reads it;
  this app passes 'lyx-acp-assist' (the dir the packaged app already
  uses), LO passes 'LibreOffice ACP Assist'. The mixed
  `Roaming/Electron` data from pre-fix runs stays behind, ignored.

## Track D mechanical dedup (2026-10-26)

The audit's small Track D factories all live in `@acp-assist/core` now
(commit `a494936`); this app consumes three of them:

- `extractAttachmentText` (server.ts) is `createAttachmentExtractor({
  extensions: [...], envVar: 'LYX_MARKITDOWN' })` — the extension list
  (includes tex/lyx/sty/cls) is regex-equivalent to the old TEXTUAL_FILE;
  the env var is read per call, as before.
- The route `wrap` is core `createWrap({ logError, mapStatus })`; LyX
  maps `LyxPipeError` to 503.
- `isVersionControlled` moved from `apps/lyx/src/vcs.ts` to core
  (`vcs.ts`): the save-consent gate's VCS-ancestor detection is
  app-agnostic; LO may gain save-consent later.

Gates re-run in full: LyX 146/146, LO 76/76, core 20/20, panel 6/6,
typechecks clean; LO bridge e2e 47/47 + mechanics 13/13 (fresh oxt,
scratch profile, live LO) + a live vibe-acp run through the LO
standalone (Writer insert-after applied, UNO-verified, Undo reverted).
LyX live remains blocked by the upstream pipe bug — mocked suite only.

Remaining for Track D: the B2 lift itself (backend contract in core,
LO createServer lifted with the backend injected, the LyX write path
as an adapter — do not regress the LyX choreographies — unified
message/stream loop, LO session GC, /events consumption; root
next-steps.md section 2 + 3 Track D).

## Server-core unification (Phase B2, 2026-10-26) — DONE

The session lifecycle, shared routes, and the multi-action message
loop now live in ONE core `createCompanionServer`
(`packages/core/src/companion.ts`); this app is a `CompanionBackend`:
`createServer` is a thin call into core + the save-consent route via
`extraRoutes`. What stays app-side (`createLyxBackend` in server.ts):
the pipe client + write-only fallbacks, the clipboard choreographies,
gotoParagraph/merge/move with verified targeting, the document
snapshot cache, buildContextBlock + class layouts, the prompts, and
the LyX-only hooks — the save-consent gate in `readStep(1)` (blocked →
the original 409 body), the markup-retry (VRP) as `retryReply`, the B4
clipboard save/restore as readStep(1)/`afterRun`, and the app-shaped
SSE frames (`frame` hook: tagNote, applied with adjusted target2).

- The LyX idle-session GC (audit B2) moved into the core server
  (sessionIdleMs option); the sweeper calls `teardownSession` →
  `lyx.stop()` before `agent.stop()`, exactly as before.
- Conversation preloading: helpers call `session.ensureConversation(key)`
  (the core-owned store) on every active-document refresh.
- The shared panel's `eventPush` config is FALSE for LyX: the
  composer-typing/focus refresh heuristics stay (no push source; the
  pipe is polled). LO uses the server-push channel instead.
- Verified gates: LyX 146/146 (every choreography incl. merge/move,
  consent, markup retry, cancel-between-edits, GC), LO 77/77, core
  20/20, panel 6/6, typechecks; LIVE write-only probe against the
  running LyX (pipe bug, see root next-steps.md): session + consent
  409 + consent accept + a real vibe-acp reply on the unified loop.

- **Clipboard tool spawn: swallow stdin EPIPE (2026-12-15, CI run
  49654624384):** `runProcess` handled `child.on('error')` but not
  `child.stdin` EPIPE — a tool that exits before consuming stdin (fast-fail
  wl-copy, `xclip -o` readers) raced the stdin write and surfaced as an
  uncaught exception, failing the whole vitest run despite all tests
  passing. `child.stdin.on('error', () => {})` now swallows it; the exit
  code still decides the outcome.

## Logo swap (2026-12-27)

- `public/logo.svg` replaced with the shared Escribidore ape badge (one ink
  colorway everywhere; the LyX-blue card variant is gone) and
  `public/favicon.svg` added (simplified cut; panel `index.html` now uses it
  for the favicon link + 18px toolbar brand-mark; the empty state still uses
  `logo.svg` at 72px).
- Build icons are now COMMITTED (`build/icon.ico` with 16/32/48/64/256
  entries, `icon-256.png`, `icon-512.png`), rendered from the SVGs via
  `design/logo-concepts/render_icons.py`; `.gitignore` tracks only those
  three files under `build/` (`build/*` + negations). The
  `scripts/generate-icon.ps1` (System.Drawing) pipeline is RETIRED — this
  supersedes the ps1-based icon pipeline in the 2026-10 packaging notes
  above. `npm run package` on any OS (incl. Windows) uses the committed
  icons; no Windows-only step remains.
