# ACP Assist — repo working rules

Monorepo: `apps/lyx` + `apps/libreoffice` + `apps/onlyoffice` +
`apps/acp-assist` over npm workspaces, shared code in `packages/core`
(`@acp-assist/core`) and `packages/panel` (`@acp-assist/panel`).

- Every workspace typechecks its TESTS as well as `src`: each has a
  `tsconfig.test.json` (extends the base config, `noEmit`, `rootDir: "."`,
  `noUncheckedIndexedAccess` off for test ergonomics) wired into the
  workspace `typecheck` script after the src check. The base tsconfigs
  only `include: src/**` (their `rootDir: ./src` would break build output
  if widened) — keep the two configs in sync when compiler options
  change. Added 2026-12-26 after a broken test import sailed through
  because test files were never typechecked.

- Do not commit or open PRs without explicit user approval; do not create
  worktrees; work on the user's local branch. Finish tasks with changes
  ready to commit.
- **Commit per task, not per session.** Split a working-tree change into
  one commit per logical unit — a feature, a fix, its tests, its docs —
  so `git log` and blame stay useful for reference. Group only what is
  truly inseparable (e.g. a source change and the tests that cover it).
  Never bundle unrelated cleanup into a fix.
- `next-steps.md` (repo root) is an untracked session handoff — never
  commit it.

## AGENTS.md convention

- This root `AGENTS.md` holds repo-wide rules (the ones above).
- Each `apps/*/AGENTS.md` holds that app's live-verified findings
  (pipe/bridge/UNO/plugin rules, pitfalls, probe results) — the source
  of truth for app behavior. Keep them per app: every `AGENTS.md` on
  the path from a file up to the repo root is active, and the one
  closest to the file wins on conflict, so working under `apps/lyx/`
  automatically loads the LyX findings without stuffing them into the
  root file. Do not merge them into the root; move only genuinely
  shared rules up.
- Repository layout (what lives in `packages/` vs `apps/`) is
  documented in the root `README.md` — keep it in sync with moves.

## Release process (recorded 2026-11-26, after v1.15.0)

Releases are tag-driven; CI does the building. Steps:

1. `main` green (`npm test` + `npm run typecheck` at the root) and the
   working tree committed — one commit per logical unit (see above);
   never commit `next-steps.md`.
2. Bump the version in ALL of: root `package.json`,
   `apps/acp-assist/package.json`, and every `"version": "X.Y.Z"` line in
   `package-lock.json` (three spots: root entry plus the
   `acp-assist` / `acp-assist-unified` workspace entries).
3. Commit `chore: Bump version to X.Y.Z` (plain message — the commit-msg
   hook strips any Mistral trailer lines, do not add them).
4. Annotated tag on the bump commit: `git tag -a vX.Y.Z -m "vX.Y.Z"`.
5. Push (ask first; one push per branch per session unless pre-authorized):
   `git push origin main` then `git push origin vX.Y.Z`.
6. `.github/workflows/build.yml` fires on `v*` tag pushes
   (`permissions: contents: write`): a `test` matrix (lyx + libreoffice on
   ubuntu + windows: `npm ci`, `npm test`, `npm run typecheck`), an
   `assets` job rebuilding the LO bridge .oxt and ONLYOFFICE .plugin, a
   3-OS `build` matrix packaging ONLY the unified app (`apps/acp-assist`)
   per OS (nsis Setup on Windows, dmg/zip on macOS, AppImage on Linux;
   icons are committed in `apps/acp-assist/build/` and passed to the build
   jobs as an artifact — the assets job uploads them, each build job
   downloads them before packaging), and a
   `release` job that publishes a DRAFT GitHub Release
   (`softprops/action-gh-release`, `draft: false` (published directly so the in-app updater's `releases/latest` check can see them), generated notes) with
   all artifacts incl. the bridge .oxt/.plugin, generates `checksums.txt`
   (SHA-256 of every asset, verified by the in-app updater before opening a
   download), and prunes releases older than the 10 newest immediately
   after publishing. Verify on GitHub after the tag push; the workflow run
   is the gate. (Releases published via GITHUB_TOKEN never fire the
   `release` event, so the pruning lives in this job;
   `.github/workflows/release-retention.yml` remains as the manual +
   daily-schedule backstop.)

## Local leftovers

- `state/` was an empty runtime leftover dir; it is removed and
  git-ignored. `.worktrees/` may hold linked worktrees of OTHER repos
  — never delete or commit it.

## App logging (added 2026-12-04)

- `@acp-assist/core` `createAppLogger(logDir)` (src/logger.ts) writes one
  sanitized line per entry (CR/LF collapsed, control chars escaped — no log
  injection) to `<logDir>/app.log` (key events) and `<logDir>/errors.log`
  (errors). `createLogError` delegates to it. Logging never throws into the
  request path.
- Silent rotation, no setting: once per process, `*.log*` files older than 60
  days are deleted and an active log over 5 MB rotates to a single `.1`
  generation. Logs live in `<userData>/logs` (packaged) or the dev data dir.
- Key events logged: session created/torn down (core companion), bridge
  discovery, install preflight/start/result (full unopkg steps + outputs),
  install 409 refusal, office quit (LO app).
- The console mirror of log lines is EPIPE-hardened (2026-12-17, live bug:
  packaged GUI launch with a dead stdout pipe crashed the main process with
  an uncaught `write EPIPE` from `console.log` in logger.js): panel's
  `guardConsoleStreams()` swallows EPIPE on process.stdout/stderr (called
  first thing in `createElectronMain` and in `createAppLogger`), and the
  logger wraps the console write in try/catch for the sync Windows-pipe
  case. File logs are unaffected.

## ACP session config options & the model badge (added 2026-12-19)

- Model selection IS part of the ACP spec as generic **session config
  options**: the agent advertises `configOptions` in the `session/new`
  response (each with a semantic `category`: "mode" | "model" |
  "model_config" | "thought_level"), the client changes them with
  `session/set_config_option`, and the agent can push
  `config_option_update` notifications mid-session. The SDK
  (`@agentclientprotocol/sdk` ^2.12.1, v1/stable schema) has all of it;
  the v1 `ActiveSession` wrapper exposes `newSessionResponse.configOptions`
  but no setConfigOption helper — send the raw request via
  `connection.agent.request('session/set_config_option', { sessionId,
  configId, value })`.
- Implementation is **agent-dependent** (live-probed 2026-12-19):
  `vibe-acp` advertises mode + model (6 Mistral/hosted models) + thinking,
  and `session/set_config_option` switches model and thinking mid-session
  (verified). Goose and OpenCode implement config options with known rough
  edges (their issue trackers: category-vs-id matching bugs, version
  regressions dropping configured models from the advertised list); other
  agents lag or don't implement it. Probe any agent in ~30 s: spawn it,
  connect the SDK client, `buildSession(cwd).start()`, read
  `newSessionResponse.configOptions`.
- The app shows a **read-only model badge** (a switching dropdown was
  considered and deliberately deferred): `AcpClient.modelInfo` captures the
  category-"model" option at `createSession` (helper
  `modelInfoFromConfigOptions`, kept current by `config_option_update`);
  the companion merges it into every session-info response as `agentModel`
  (`sessionInfoWithAgent` in companion.ts, both POST /api/session and GET
  /api/session/:id); the panel renders it via `public/model.js`
  (`updateAgentModel(info.agentModel)` in conversation.js `doConnect`).
  Agents that advertise no model option add no field and the badge stays
  hidden — never hardcode model lists. If a dropdown is ever added, drive
  it purely from the advertised `configOptions` and send `configId`
  exactly as the agent advertised it.
- Pinning the vibe-acp model without code: `active_model` in
  `~/.vibe/config.toml` or the `VIBE_ACTIVE_MODEL` env var — settable per
  app through the existing `env` field of `agent-settings.json`
  (e.g. `"env": { "VIBE_ACTIVE_MODEL": "mistral-5-0-flash" }`).

## Unified app launch flag & per-app window title (added 2026-12-25)

- `apps/acp-assist` accepts `--app <id>` / `--app=<id>` (`lyx` | `libreoffice` | `onlyoffice` | `pdf`). Parser: `src/electron/app-arg.ts` (`parseAppArg`), validated against `UNIFIED_APP_IDS` exported from `src/server.ts`; invalid values are ignored with a warning (logged after `createElectronMain` so the EPIPE guards are already installed). Without the flag the window opens on the **last-used app** — the server already persisted it in `<userData>/active-app.json` (atomic temp+rename writes) and `/` falls back to it.
- A second launch (single-instance lock) with a valid `--app` focuses the existing window AND switches it to that app — via the optional `resolveAppArg` option in `@acp-assist/panel`'s `createElectronMain` (standalone apps don't pass it).
- Window title is per app: the panel boot script (`createPanelBootScript`) sets `document.title = config.appTitle` ('Escribidore — LyX', 'Escribidore — PDF Review', …); Electron follows document.title after load, so the static index.html `<title>` no longer flattens every window to the product name. Known pre-existing quirk, not fixed here: on a port fallback the BrowserWindow constructor title's port suffix is likewise overridden by document.title after load.

## Product name (renamed 2026-12-25)

- User-facing product name is now **Escribidore** (was "ACP Assist"): `productName`/`description` in `apps/acp-assist/package.json`, `.desktop` `Name=` + `windowTitle`/`appName` in its electron main, the shared panel `<title>` + `messages.js` fallback + logo `aria-label`, and the four `appTitle` configs — now 'Escribidore — LyX' / '— LibreOffice' / '— ONLYOFFICE' / '— PDF Review' (these drive window titles via the boot script and the empty-state brand). Standalone apps' `windowTitle` strings updated to match. Root + app READMEs updated.
- Deliberately unchanged (internal/repo identity + bridge contracts): repo, package and directory names, `appId` (`com.guzma.acp-assist`), `desktopName`, userData dir names, `active-app.json`, and the bridge names — the LO extension menu ('ACP Assist > Start bridge'), the ONLYOFFICE plugin name, and the hardcoded LO discovery dir 'LibreOffice ACP Assist' that the in-LO sidebar reads. Log lines now use `appName` without the old hardcoded 'ACP Assist' suffix (this also fixes the unified app's doubled 'ACP Assist ACP Assist server at' log line).
- NOTE for future sessions: the repo is still `acp-assist`; remaining internal 'ACP Assist' strings are contracts, not leftovers — don't "clean them up" without checking what reads them.

## i18n with Lingui (full visible UI, 2026-12-25)

- Standard-library i18n via Lingui v6: `@lingui/core` runtime (panel dep),
  `@lingui/cli` + `@lingui/format-po` + `esbuild` (panel devDeps). Catalogs
  are gettext **.po** files in `packages/panel/locales/{en,es,fr,pt}.po` with
  **explicit message ids** (`#. js-lingui-explicit-id`, e.g.
  `composer.placeholder`) so source edits don't churn ids. Config:
  `packages/panel/lingui.config.mjs` (`compileNamespace: 'es'`). The catalogs
  cover app-authored visible UI copy in renderer JS/static HTML, native
  menus/dialogs, panel-config labels/hints, and install/review/consent/update/
  status/typing/usage/feedback flows. Logs, agent prompts, protocol/auth
  payloads, internal keys, raw agent/document content, generated reports, and
  deep backend diagnostics deliberately stay untranslated.
- Locale precedence is **persisted explicit `locale` > `ACP_ASSIST_LOCALE` >
  OS locale > `en`**, then BCP-47 regional -> base -> en (`es-MX` -> `es` ->
  `en`). The chain lives in `packages/panel/public/i18n-chain.js` (shared by
  renderer + Node via sibling `.d.ts`; sanitized against path traversal since
  entries feed dynamic import paths). Empty/absent persisted locale means
  **Auto**. `readAgentSettingsBody` accepts BCP-47-ish tags and preserves `''`.
- Renderer: `packages/panel/public/i18n.js` — `initI18n()` is awaited in
  `app.js` `start()` after the existing async `loadSettings()`. `loadSettings`
  applies a nonempty persisted locale over `PanelConfig.locale` (the injected
  automatic fallback), so no boot-script rewrite is needed. `t(id, source,
  values)` falls back to English until initialized; `localizeDom()` handles
  `data-i18n` text and `data-i18n-attr` attributes without unsafe innerHTML.
  Config-driven ids (`statusMissingId`, `cursorTermId`, `busyTextId`,
  `labelId`/`hintId`) and ONLYOFFICE `instructionMessages` cover dynamic copy.
- The settings popover has **Language: Auto / English / Español / Français /
  Português**. `saveLocale()` sends a single-field PUT; panel settings PUTs
  are serialized so a simultaneous blur save cannot clobber the choice. The
  page reloads only after the write succeeds; failures restore the selector
  and show `settings.localeSaveFailed`.
- Node main: `packages/panel/src/i18n.ts` provides `readPersistedLocale`,
  `resolveLocaleRequest`, `resolveCatalogLocale`, `resolveUiLocale`, and
  `initNodeI18n`. `createElectronMain` resolves at startup and re-resolves for
  the PDF dialog and context menu, so native copy follows a selector change
  without a process restart. `paths.locale` is computed from env/OS only (not
  the old persisted choice) and reaches the unified boot config and all
  standalone Electron/dev hosts, so clearing to Auto works immediately.
  Standalone OS locale comes from
  `Intl.DateTimeFormat().resolvedOptions().locale` (Node has no `os.locale()`).
- The Lingui runtime is vendored at build time to
  `public/vendor/lingui-core.mjs` (native browser ESM cannot resolve bare
  specifiers and panel CSP forbids inline import maps); compiled catalogs are
  copied to `public/locales/*.mjs`. Both are gitignored artifacts from
  `packages/panel/scripts/build-i18n.mjs`, wired into `npm run build -w
  @acp-assist/panel`. Never edit those generated files. The script invokes
  Lingui's resolved `dist/lingui.js` through `process.execPath`; do not
  reintroduce `npx`/`npx.cmd` (`execFileSync` produced `spawnSync npx.cmd
  EINVAL` on both Windows CI jobs, live 2026-12-25).
- Verification: `i18n-catalog.test.ts` compares every referenced JS/HTML/
  config/descriptor id against all four PO files and checks ICU variables,
  plurals, and edge whitespace; `i18n-node.test.ts` builds the real assets,
  formats every message through Node **and the vendored renderer runtime**,
  and tests precedence/live native re-resolution; `locale-settings.test.ts`
  covers renderer preference application and serialized single-field PUTs.
  Core units cover locale validation; LyX server tests cover persistence.
- Try Auto with no saved choice: `ACP_ASSIST_LOCALE=es npm start -w
  acp-assist-unified` (or `fr`, `pt`; regional variants use the base catalog).
  An explicit UI selection wins over this env var. Locale-aware date/number
  formatting remains future work; dates currently use the existing formatter.

## Logo (new mark, 2026-12-27)

- The user-facing mark is now the **Escribidore ape**: ink-slate rounded
  badge (#2e3a46) with a cream (#faf7f0) ape in round glasses, peeking over
  the page he is writing on (dog-ear + text lines), behind a typewriter
  (roller with fallen-T end caps, carriage lever, trapezoid keyboard).
  One ink colorway everywhere — per-app tints deliberately dropped (the
  unified app always served one logo for all modes anyway).
- Design source of truth: `design/logo-concepts/` (committed tooling —
  scripts + master SVGs + colorways; `iterations/`, `exports/` and the
  generated previews stay gitignored):
  `generate.py` emits every variant from one artwork, `wire_up.py` copies
  them into the repo slots, `render_icons.py` regenerates the committed
  build icons. Re-run these after editing the master; never hand-edit the
  generated SVGs under `apps/*/public/` or `docs/`.
- Slots: `apps/{acp-assist,lyx,libreoffice,onlyoffice}/public/logo.svg`
  (master badge; panel empty state renders it at 72px via messages.js) and
  `public/favicon.svg` (simplified 64-grid cut; panel `index.html` uses it
  for BOTH the favicon link and the 18px toolbar brand-mark). Rule: below
  ~64px always use the simplified cut — the master turns to mush.
- Build icons are COMMITTED for all four apps (`apps/*/build/icon.ico`,
  `icon-256.png`, `icon-512.png`), rendered from the SVGs by
  `design/logo-concepts/render_icons.py` (rsvg-convert + a Python ICO
  writer; ICO entries <128px use the simplified artwork, larger entries
  the master; per-app entry sizes preserved). LyX/LibreOffice `.gitignore`
  uses `build/*` + negations so only the three icon files are tracked.
  The old `scripts/generate-icon.ps1` (System.Drawing) pipeline was
  RETIRED 2026-12-27: packaging on any OS (incl. Windows) uses the
  committed icons, no Windows-only step remains (the original scripts
  remain in git history).
- Bridge icons: LO `scripts/generate-sidebar-icon.py` rewritten (PIL port of
  the favicon geometry; the dark badge keeps the rule-41 light-deck-bar
  contrast); OO `bridge-plugin/resources/icon.png` + `icon@2x.png`
  re-rendered from the simplified cut. `apps/onlyoffice/spike/` probe icons
  intentionally left on the old card.
- `docs/logo-{lyx,libreoffice,onlyoffice}.svg` now hold the simplified cut
  (the docs page shows them at 40px). `docs/logo-acp*.svg` is the ACP
  project's own logo, used deliberately on the README/landing page — not
  ours; do not "update" it to the Escribidore mark.

## Code scanning alerts (added 2026-12-29)

- Triage policy: the Security → Code scanning tab is kept meaningful — known
  false positives and mitigated residuals are DISMISSED on GitHub with a
  reason + comment (never left open). Comments are capped at 280 chars.
  Alert numbers change when code moves (re-analysis closes and reopens them
  at new lines), so re-list open alerts before dismissing anything.
- `.github/workflows/code-scanning-gate.yml` is the tripwire: it runs after
  every Security Scanning run on main and daily at 03:17 UTC, and FAILS when
  any alert is open on refs/heads/main. A gate failure means NEW alerts need
  triage — fix them or dismiss with a comment; the gate is not flaky. (SARIF
  processing can lag the scan run by minutes, so the daily schedule is the
  backstop, and the first run after a fix may fail once while CodeQL catches
  up.)
- When working on features/updates, check
  https://github.com/guzmandrade-dev/acp-assist/security/code-scanning for
  new alerts and triage them. One-time setup for notifications: repo →
  Watch → Custom → Security alerts.
- 2026-12-29 triage (31 alerts): the REAL/HARDENING findings were fixed in
  f8d55d4..b899e8b plus the #153 regex bound (groups.ts include-filename
  validation via isSafeIncludeName; updater IPC hardening + release
  checksums; lyx-mcp/context.ts quadratic regexes). CodeQL still flags some
  already-fixed flows because it cannot see custom sanitizers — those
  residuals are dismissed with comments pointing at the fixing commits.
- Watch items if the companion server's exposure ever changes (today:
  127.0.0.1 bind + bearer token + loopback Host guard): the PDF review
  route's `body.path` has only an extension check (packages/core/src/pdf.ts;
  copy the allowlist pattern from pdf-backend.ts), groups.ts directory-scan
  inputs, and the save-consent `body.path` flow.
