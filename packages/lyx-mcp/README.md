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

### Vibe

```sh
vibe mcp add lyx --transport stdio --command "$(which lyx-mcp)"
```

or equivalently in `~/.vibe/config.toml`:

```toml
[[mcp_servers]]
name = "lyx"
transport = "stdio"
command = "/absolute/path/to/lyx-mcp" # e.g. ~/.npm-global/bin/lyx-mcp
# optional; helps the agent's tool search find this server:
prompt = "LyX documents: read, outline and edit .lyx files through the LyXServer pipe"
```

Use an absolute path for `command` so the server is found whatever `PATH`
the launching app has. The config is read when a session starts: open a
**new session** in Vibe Desktop, or `/reload` in the CLI and in editors
connected through ACP, after adding the server.

| Vibe surface | `lyx-mcp` available? |
| --- | --- |
| Vibe CLI, and Code mode (Desktop local sessions) | Yes — MCP servers in `~/.vibe/config.toml` load at session start |
| Editors connected through ACP (`vibe-acp`) | Yes — same app server and same `config.toml` |
| Work mode (Desktop) | Only when the organization enables local MCP tools in Work; the server then appears as the tool group `local_lyx` with per-call approval. Web, mobile, and scheduled Work chats never get it |

### Requirements and pipe discovery

Requires LyX running with a saved document and the LyXServer pipe enabled
(Preferences -> Paths). The server never launches LyX itself — start it
with whatever command you use; only the pipe matters. On Linux/macOS every
`~/.lyx*` user directory is probed newest-version-first (so a versioned
`~/.lyx2.6` from a local build is found), reading `\serverpipe` from its
`preferences` and checking both `<userdir>/.lyxpipe` (LyX 2.6+) and
`<userdir>/lyxpipe`; a user directory whose pipe file actually exists wins,
since only the running instance creates the pipe. Override everything with
the `LYX_PIPE` environment variable. Pipe files exist only while LyX runs —
`lyx_status` reports availability.

## Local and patched LyX builds

A locally built LyX — for example a patched development build installed as
`lyx2.6` with its own `~/.lyx2.6` user directory — needs no alias and no
extra configuration:

- The binary's name and location are irrelevant: the server talks to the
  pipe of the running instance and never executes the LyX binary.
- Versioned user directories are discovered automatically (see above), so
  `~/.lyx2.6` with its `.lyxpipe` is found as soon as that LyX is running.
- Only a non-standard user directory name or a custom pipe location needs
  the explicit override, e.g. `LYX_PIPE=~/.lyx2.6/.lyxpipe` in the
  environment of the MCP server process (with Vibe:
  `vibe mcp add lyx --transport stdio --command … --env LYX_PIPE=…`).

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
