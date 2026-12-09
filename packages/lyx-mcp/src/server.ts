/**
 * lyx-mcp — MCP server exposing LyX to any MCP-capable agent.
 *
 * Install: `npm install -g @acp-assist/lyx-mcp` (or run via npx), then add
 * to the agent's MCP config, e.g.:
 *   { "mcpServers": { "lyx": { "command": "lyx-mcp" } } }
 * Requires LyX running with a saved document and the LyXServer pipe
 * enabled (Preferences -> Paths). Tools: lyx_status, lyx_outline,
 * lyx_read_paragraph, lyx_apply_edit, lyx_use_document, lyx_undo.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { LyxService } from './service.js';

export function createServer(service: LyxService = new LyxService()): McpServer {
  const server = new McpServer({ name: 'lyx-mcp', version: '0.1.0' });

  server.registerTool(
    'lyx_status',
    { title: 'LyX connection status', description: 'Pipe availability, client mode, and the active LyX document.' },
    async () => ({ content: [{ type: 'text', text: JSON.stringify(await service.status(), null, 2) }] }),
  );

  server.registerTool(
    'lyx_outline',
    { title: 'Document outline', description: 'The active document as [pN] paragraph ids with layout, preview, and file line anchor.' },
    async () => ({ content: [{ type: 'text', text: await service.outline() }] }),
  );

  server.registerTool(
    'lyx_read_paragraph',
    {
      title: 'Read paragraph',
      description: 'Raw .lyx layout block of paragraph [pN].',
      inputSchema: { target: z.number().int().min(1).describe('1-based paragraph id, e.g. 12 for [p12]') },
    },
    async ({ target }) => ({ content: [{ type: 'text', text: await service.readParagraph(target) }] }),
  );

  server.registerTool(
    'lyx_apply_edit',
    {
      title: 'Apply edit',
      description:
        'Apply a paragraph-targeted edit file-first (splice + buffer-reload, verified from disk; no clipboard). ' +
        'action: rewrite-at | insert-after | insert-before | insert-top | delete-at. body: the ```lyx block(s) for insert/rewrite actions.',
      inputSchema: {
        action: z.enum(['rewrite-at', 'insert-after', 'insert-before', 'insert-top', 'delete-at']),
        target: z.number().int().min(1).optional().describe('1-based paragraph id (not needed for insert-top)'),
        body: z.string().optional().describe('LyX layout block(s) for the edit'),
      },
    },
    async (input) => ({ content: [{ type: 'text', text: JSON.stringify(await service.applyEdit(input), null, 2) }] }),
  );

  server.registerTool(
    'lyx_use_document',
    {
      title: 'Pin the active document',
      description:
        'Deliberately switch the session pin to a document (absolute path, must exist), or to LyX\'s currently ' +
        'focused document when path is omitted. The session refuses to read/edit any other document until re-pinned.',
      inputSchema: { path: z.string().optional().describe('Absolute path of the .lyx file to pin to') },
    },
    async ({ path }) => ({ content: [{ type: 'text', text: JSON.stringify(await service.useDocument(path), null, 2) }] }),
  );

  server.registerTool(
    'lyx_undo',
    { title: 'Undo last edit', description: 'Restore the pre-edit file snapshot of the most recent lyx_apply_edit.' },
    async () => ({ content: [{ type: 'text', text: JSON.stringify(await service.undo(), null, 2) }] }),
  );

  return server;
}

// Run as a script (not when imported by tests). The bundle is CJS, so
// require.main === module works even when the bin is a symlink.
declare const require: { main?: unknown } & ((id: string) => unknown);
declare const module: { id: string };
const isMain = typeof require !== 'undefined' && require.main === module;
if (isMain) {
  void (async () => {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    console.error('lyx-mcp running on stdio');
  })();
}
