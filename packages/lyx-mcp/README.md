# @acp-assist/lyx-mcp

A stdio [MCP](https://modelcontextprotocol.io) server that lets any
MCP-capable agent (Claude Code, Codex, Vibe, ...) read and edit LyX
documents — reusing the companion app's pipe client, .lyx parser, and
beamer-safe splicer, so edits are verified from disk and undoable.

## Install

From the GitHub release (stable URL, always the latest version — re-run
the same command to update):

```sh
npm install -g https://github.com/guzmandrade-dev/acp-assist/releases/latest/download/lyx-mcp-latest.tgz
```

or a specific version:

```sh
npm install -g https://github.com/guzmandrade-dev/acp-assist/releases/download/vX.Y.Z/acp-assist-lyx-mcp-<mcp-version>.tgz
```

## Configure an agent

```json
{ "mcpServers": { "lyx": { "command": "lyx-mcp" } } }
```

Requires LyX running with a saved document and the LyXServer pipe enabled
(Preferences -> Paths). The pipe base is auto-discovered from LyX's
preferences (`~/.lyx/lyxpipe` on Linux/macOS); override with `LYX_PIPE`.

## Tools

| Tool | Description |
| --- | --- |
| `lyx_status` | Pipe availability, client mode, active document |
| `lyx_outline` | Document as `[pN]` paragraph ids with layout/preview/line anchor |
| `lyx_read_paragraph` | Raw .lyx block of `[pN]` |
| `lyx_apply_edit` | `rewrite-at` / `insert-after` / `insert-before` / `insert-top` / `delete-at` — file-first splice + `buffer-reload`, verified from disk, no clipboard |
| `lyx_use_document` | Deliberately pin the session to a document (path, or the focused one). See "Document pinning" below |
| `lyx_undo` | Restore the pre-edit snapshot of the last apply |

## Document pinning

The pipe always dispatches to LyX's *currently focused* buffer, and edits can
take minutes — so the session pins the document on the first tool call and
refuses to read or edit anything else if focus moves (e.g. you alt-tab to
another LyX window mid-conversation). A refused call changes nothing. Switch
deliberately with `lyx_use_document` (pass a path, or omit it to pin the
focused document). For multi-file projects, focus the file you want to edit
in LyX — `[pN]` ids and edits are always scoped to that one file.

## How it works

The server speaks MCP over stdio. Writes never touch the OS clipboard:
`buffer-write` flushes LyX's buffer, the edit is spliced into the file
(`topLevelBlockRanges`, depth-tracked so beamer `\begin_deeper` frames
are safe), then `buffer-external-modification-clear` + `buffer-reload`,
and the result is verified by re-parsing the file on disk. If the reload
is blocked (the "changed on disk" banner), no further LFUNs are
dispatched into the blocked queue — the disk-verified edit stands and
LyX picks it up when the banner is dismissed. Failed verifications
restore the original file.
