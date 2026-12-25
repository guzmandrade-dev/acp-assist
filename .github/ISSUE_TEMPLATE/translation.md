---
name: Translation correction or missing text
about: Report wrong or missing UI text, or suggest better wording
title: "[Translation]: "
assignees: ""
---

## Locale

<!-- en, es, fr, pt, or a regional locale such as es-MX, fr-CA, or pt-BR. -->

## Message ID or location

<!-- If you know it, include the ID (for example `composer.placeholder`) and the file. Catalogs are in `packages/panel/locales/`. A screenshot or screen description is fine if you do not know the ID. -->

## Current text

<!-- Quote the text you saw, or say that it is missing/falling back to English. -->

## Suggested text

<!-- Write the wording you would like to see. You do not need to edit code to submit this report. -->

## Context

<!-- Which app/editor and screen were you using? What were you trying to do? Do not include private document contents. -->

## If you want to fix it yourself

See [CONTRIBUTING.md](../../CONTRIBUTING.md#translations) for the `.po` editing steps. Preserve `{placeholders}`, ICU plural branches, `#`, product names, shortcuts, and meaningful spaces. Run `npm run build -w @acp-assist/panel` and the tests before opening a pull request. Do not edit generated `*.mjs` files.
