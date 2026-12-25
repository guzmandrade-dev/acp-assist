# Contributing to Escribidore

Thanks for helping improve Escribidore. Bug reports, feature ideas, documentation fixes, and translation corrections are all useful—even if you do not want to write code.

## Questions, bugs, and ideas

Use the regular GitHub Issues tracker for questions and reports:

- [Open an issue](https://github.com/guzmandrade-dev/acp-assist/issues/new/choose)
- [Bug report template](.github/ISSUE_TEMPLATE/bug_report.md)
- [Feature request template](.github/ISSUE_TEMPLATE/feature_request.md)
- [Translation correction or missing text](.github/ISSUE_TEMPLATE/translation.md)

Please search existing issues first. Do not paste API tokens, private document contents, or other secrets into an issue. Logs and screenshots are helpful when you can remove personal information from them.

## Set up the repository

Node.js 22 or newer is required for source builds. From the repository root:

```bash
npm ci
npm test
npm run typecheck
```

The project is an npm-workspaces monorepo. The shared UI is in `packages/panel`; shared companion code is in `packages/core`; the unified desktop app is in `apps/acp-assist`.

Useful focused checks while working on the panel:

```bash
npm test -w @acp-assist/panel
npm run typecheck -w @acp-assist/panel
npm run build -w @acp-assist/panel
```

## Pull requests

1. Create a focused branch from `main`.
2. Keep each commit to one logical change. Do not mix unrelated cleanup into a fix.
3. Fill in the **WHAT** and **WHY** sections in the pull request template. Link the related issue when there is one.
4. Run the relevant tests and `npm run typecheck` at the repository root before asking for review.
5. Explain any behavior that could not be tested, especially editor- or OS-specific behavior.

Do not commit `next-steps.md`, local logs, `dist/`, `dist-release/`, or other generated artifacts. The panel deliberately uses native browser ES modules without a bundler, and its Content Security Policy forbids inline scripts; keep boot code in external same-origin modules.

## Translations

The UI catalogs are standard gettext **PO files** in:

```text
packages/panel/locales/en.po
packages/panel/locales/es.po
packages/panel/locales/fr.po
packages/panel/locales/pt.po
```

The catalogs use explicit message IDs. For example:

```po
#. js-lingui-explicit-id
msgid "composer.placeholder"
msgstr "Ask the agent. …"
```

### If a translation is wrong or missing

You can report it with the [translation issue template](.github/ISSUE_TEMPLATE/translation.md), or fix it directly:

1. Find the message ID in the relevant `.po` file or at its call site in `packages/panel/public/`.
2. Edit the `msgstr` for the locale you want to change. Add the entry to every locale catalog when a message is new; use the English source as the `en` value.
3. Preserve ICU placeholders such as `{name}` and `{count}` exactly. Preserve plural constructs such as `{count, plural, one {# word} other {# words}}`, including `#` and the `one`/`other` branches.
4. Keep product names, filenames, keyboard shortcuts, and technical command names unchanged when they are data. Preserve meaningful leading or trailing spaces.
5. For static HTML, use `data-i18n="message.id"` for text or `data-i18n-attr="title:message.id"` for an attribute. For JavaScript, use the existing `t('message.id', 'English source', { values })` helper; Node-main strings use `tNode`.
6. Build and test:

   ```bash
   npm run build -w @acp-assist/panel
   npm test -w @acp-assist/panel
   npm test
   npm run typecheck
   ```

The build compiles the PO files and generates the renderer catalogs and vendored Lingui runtime. Do not edit generated `*.mjs` files, `packages/panel/public/locales/`, or `packages/panel/public/vendor/`; those are ignored build artifacts.

Users can choose **Language** in the app's settings popover; a saved choice persists and wins over the environment. To try a locale through the environment instead, leave the selector on **Auto** and run:

```bash
ACP_ASSIST_LOCALE=es npm start -w acp-assist-unified
```

Replace `es` with `fr` or `pt`. Regional locales fall back to their base catalog, so `es-MX` uses `es`, `fr-CA` uses `fr`, and `pt-BR` uses `pt`. If no explicit or environment locale is available, the app uses the OS locale and then English.

If you are unsure about wording, open a translation issue with the locale, message ID, current text, suggested text, and where the message appears. A screenshot or a short description of the screen is enough; private document contents are not needed.

## Releases

Releases are tag-driven and built by CI. Maintainers handle the version bump, annotated tag, and release publication; contributors normally only need to make sure the root tests and typecheck pass and that the pull request describes the change clearly.
