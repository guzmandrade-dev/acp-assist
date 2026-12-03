/**
 * Package the bridge plugin: zip the bridge-plugin folder and rename
 * the archive to .plugin (the ONLYOFFICE Plugin Manager's install
 * format). Output: apps/onlyoffice/acp-bridge.plugin.
 *
 * Cross-platform: pure Node via jszip — the previous PowerShell
 * Compress-Archive call only worked on Windows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'bridge-plugin');
const out = path.join(here, '..', 'acp-bridge.plugin');

if (fs.existsSync(out)) fs.rmSync(out);

const zip = new JSZip();
function addDir(dir, zipPath) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = zipPath ? `${zipPath}/${entry.name}` : entry.name;
    if (entry.isDirectory()) addDir(full, rel);
    else zip.file(rel, fs.readFileSync(full));
  }
}
addDir(src, '');

const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
fs.writeFileSync(out, buf);
console.log(`packaged ${out} (${(fs.statSync(out).size / 1024).toFixed(1)} KB)`);
