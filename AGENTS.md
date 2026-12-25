# ACP Assist — repo working rules

Monorepo: `apps/lyx` + `apps/libreoffice` + `apps/onlyoffice` +
`apps/acp-assist` over npm workspaces, shared code in `packages/core`
(`@acp-assist/core`) and `packages/panel` (`@acp-assist/panel`).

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
   icons regenerated on the Windows runner), and a
   `release` job that publishes a DRAFT GitHub Release
   (`softprops/action-gh-release`, `draft: false` (published directly so the in-app updater's `releases/latest` check can see them), generated notes) with
   all artifacts incl. the bridge .oxt/.plugin. Verify on GitHub after the
   tag push; the workflow run is the gate.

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

## i18n with Lingui (spike 2026-12-25)

- Standard-library i18n via Lingui v6: `@lingui/core` runtime (panel dep),
  `@lingui/cli` + `@lingui/format-po` + `esbuild` (panel devDeps). Catalogs
  are gettext **.po** files in `packages/panel/locales/{en,es,fr,pt}.po` with
  **explicit message ids** (`#. js-lingui-explicit-id`, e.g.
  `composer.placeholder`) so source edits don't churn ids. Config:
  `packages/panel/lingui.config.mjs` (`compileNamespace: 'es'`).
- Locale resolution: env `ACP_ASSIST_LOCALE` > OS locale (`app.getLocale()`)
  > `en`; BCP-47 fallback chain regional -> base -> en (`es-MX` -> `es` ->
  `en`), implemented once in `packages/panel/public/i18n-chain.js` (shared by
  renderer + Node via sibling `.d.ts`; sanitized against path traversal since
  chain entries feed dynamic import paths).
- Renderer: `packages/panel/public/i18n.js` — `initI18n()` is awaited first
  in `app.js` `start()`; `t(id, sourceMessage, values)` falls back to the
  English source until initialized. The runtime is vendored at build time to
  `public/vendor/lingui-core.mjs` (esbuild bundle: native browser ESM cannot
  resolve bare specifiers and the panel CSP forbids inline import maps);
  compiled catalogs are copied to `public/locales/*.mjs`. Both are gitignored
  artifacts from `packages/panel/scripts/build-i18n.mjs`, wired into the panel
  `build` script (`tsc && node scripts/build-i18n.mjs`) so every workspace
  build and the packaged app get them automatically.
- Node main: `packages/panel/src/i18n.ts` — `initNodeI18n(locale)` runs in the
  shared `createElectronMain` before `createServer`; `tNode(id, source,
  values)` localizes Node-side strings (e.g. the PDF dialog title). The
  resolved locale reaches the renderer via createServer `paths.locale` ->
  unified `UnifiedServerOptions.locale` -> `PanelConfig.locale` boot config;
  standalone hosts don't inject it (renderer falls back to
  `navigator.language`).
- Try it: `ACP_ASSIST_LOCALE=es npm start -w acp-assist-unified` (or `fr`,
  `pt`; regional variants such as `fr-CA` and `pt-BR` use the base catalog).
  The spike translates 4 strings in English, Spanish, French, and Portuguese
  (composer placeholder, empty-state hint with
  interpolation, selection word-count plural — also fixes the latent
  "1 words" bug — and the PDF open-dialog title). Tests:
  `packages/panel/test/i18n-chain.test.ts` + `i18n-node.test.ts` (compiles the
  real catalogs in beforeAll) + unified `server.test.ts` locale boot-config
  assertion. Phase B (not done): full catalog (~67 panel string sites +
  index.html labels + status/busy config strings + server messages), persisted
  locale setting in the UI, extraction automation. Phase C: locale-aware
  date/number formats.
