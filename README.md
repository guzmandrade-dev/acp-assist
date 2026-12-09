<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-acp-dark.svg">
    <img src="docs/logo-acp.svg" alt="ACP" height="40">
  </picture>
  Assist
</h1>

[![Tests](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/test.yml/badge.svg)](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/test.yml)
[![Build](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/build.yml/badge.svg)](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/build.yml)
[![Security scanning](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/security.yml/badge.svg)](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/security.yml)
[![Scanners](https://img.shields.io/badge/scanners-CodeQL%20%C2%B7%20Semgrep%20%C2%B7%20Gitleaks%20%C2%B7%20Trivy%20%C2%B7%20OSV--Scanner-blue)](https://github.com/guzmandrade-dev/acp-assist/actions/workflows/security.yml)

**[Website](https://guzmandrade-dev.github.io/acp-assist/) ·
[Download](https://github.com/guzmandrade-dev/acp-assist/releases) ·
[Documentation](#documentation)**

ACP Assist is one floating desktop companion for **LyX, LibreOffice,
ONLYOFFICE, and structured PDF review**. It reads the active document, chats,
and—outside PDF mode—writes through the editor's own APIs. Reasoning is
delegated to an external agent over the
[Agent Client Protocol](https://agentclientprotocol.com/) (ACP); the app does
not bundle an LLM or require a provider API key of its own.

| Mode | What it covers |
|---|---|
| **LyX** | Document-aware chat and edits through LyXServer and the native LyX clipboard format |
| **LibreOffice** | Writer, Calc, and Impress through an in-process UNO bridge |
| **ONLYOFFICE** | Documents, Spreadsheets, and Presentations through an in-editor plugin |
| **PDF Review** | Read-only PDF chat, page-grounded suggestions, viewer jumps, and downloadable HTML/JSON reports |

One installer includes every mode. Switch modes in the app; each editor and
document keeps its own conversation history.

## Install and set up

1. Download **ACP Assist** for Windows, macOS, or Linux from
   [Releases](https://github.com/guzmandrade-dev/acp-assist/releases).
   Releases include NSIS/portable/ZIP packages on Windows, DMG/ZIP on macOS,
   and AppImage/DEB/RPM/tar.gz on Linux.
2. Install and configure an ACP-compatible agent, such as `vibe-acp`,
   `copilot --acp`, or `goose acp`, in **Agent settings**. Authentication and
   model access are handled by that agent.
3. Complete the one-time editor setup in the relevant guide below. The
   release also provides `acp-bridge.oxt` for LibreOffice and
   `acp-bridge.plugin` for ONLYOFFICE; both are bundled with the app.
4. Open a saved document, choose its mode in ACP Assist, and start chatting.

Node.js is **not** required to run a packaged release.

## What you can do

- Ask questions about the active document, selection, sheet, or slides.
- Insert, rewrite, move, and delete content through the editor, with one undo
  step per edit where the editor supports it.
- Attach PDF, Office, image, and text files for additional context.
- Follow streamed replies and agent operations, cancel a run, and see the
  latest agent-reported context usage above the composer.
- Return to per-document conversations and export conversation history.
- Search chat messages with Ctrl/Cmd+F, then jump between highlighted matches
  with Enter and Shift+Enter.
- Review a PDF without modifying it, then download a self-contained report.

## Documentation

These are the canonical guides; editor-specific action vocabularies,
requirements, and limitations live here rather than being duplicated across
the website and repository.

| Guide | Start here for |
|---|---|
| [Unified app](apps/acp-assist/README.md) | Installation, app switching, updates, ports, and PDF Review |
| [LyX](apps/lyx/README.md) | LyXServer setup, clipboard requirements, actions, and platform status |
| [LibreOffice](apps/libreoffice/README.md) | UNO bridge installation and Writer/Calc/Impress actions |
| [ONLYOFFICE](apps/onlyoffice/README.md) | Plugin installation, connection settings, actions, and limitations |
| [Development](#development) | Workspace commands, validation, and source builds |

## Privacy and security

Document context, selections, conversation history, and converted attachments
are sent to the **external agent and model/provider you configure**. Their
own credentials, retention, and data policies apply. PDF Review sends PDF text
and, when enabled, page images as well.

The local panel API uses per-app bearer tokens and loopback Host checks. The
ONLYOFFICE plugin uses separate loopback-only bridge endpoints because its
sandbox cannot receive the panel token. The current ACP client auto-approves
agent tool-permission requests and permits agent-requested text-file reads;
only use agents and models you trust with the documents you open.

## Platform support

The repository builds packages for Windows, macOS, and Linux. Automated tests
run on Ubuntu and Windows, and CI packages all three operating systems. Live
LyX pipe/clipboard round-trip validation is currently documented on Windows;
Linux/macOS adapters and packages exist, but that does not substitute for
live editor validation. See each editor guide for its specific status and
limitations.

## Repository layout

```
packages/core/    @acp-assist/core: shared ACP client, types, attachment
                  conversion, chat-history persistence, restart replay
packages/panel/   @acp-assist/panel: the shared companion panel UI + Electron/
                  standalone shell hosts
packages/lyx-mcp/  @acp-assist/lyx-mcp: stdio MCP server (lyx-mcp) exposing LyX
                  to any MCP-capable agent — outline/read/apply-edit/undo
                  over the LyXServer pipe with verified file-first writes
apps/acp-assist/  Unified companion: one app, in-app switcher between the
                  three editors and the PDF-review mode (multi-backend host
                  around the same servers)
apps/lyx/         LyX companion (Electron + read-only .lyx parser + pipe client)
apps/libreoffice/  LibreOffice companion (Electron + UNO bridge + module adapters)
apps/onlyoffice/  ONLYOFFICE companion (Electron + in-editor .plugin bridge)
```

npm workspaces: install once at the root (`npm install`), then develop,
test, and package from any app's directory. `@acp-assist/core` rides along
as a regular workspace dependency. CI packages and releases **only the
unified app** (`apps/acp-assist`) — one installer for all three editors plus
PDF review; the per-editor apps remain in the repo for development, testing,
and documentation. See each app's README for requirements and usage.

## Development

Node.js 22+ is required for source builds. Install once at the repository
root, then use the npm workspaces:

```bash
npm ci
npm test
npm run typecheck
npm start -w apps/acp-assist
npm run package -w apps/acp-assist
```

CI releases only the unified app. The per-editor workspaces remain available
for focused development and testing; their guides document app-specific
commands and fixtures.

## History

This repository absorbed the full histories of the former standalone
repositories `lyx-acp-assist` and `libreoffice-acp-assist`. Earlier commits
were rewritten so their file paths match this layout; commit messages,
authorship, and ordering are preserved. SHAs differ from the old
repositories. It also absorbed the structured-review loop of the former
`visual-research-pal` repository (now archived read-only on GitHub).