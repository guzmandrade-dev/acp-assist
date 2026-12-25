// Build-time i18n assets for the shared panel. Run from the panel `build`
// script (after tsc). Outputs are gitignored build artifacts:
//   locales/*.mjs               compiled catalogs (lingui compile, ESM)
//   public/locales/*.mjs        copies served same-origin to the renderer
//   public/vendor/lingui-core.mjs  esbuild bundle of @lingui/core + deps
// The bundle exists because native browser ESM cannot resolve bare specifiers
// and the panel CSP deliberately forbids inline scripts (so no import map).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Invoke the CLI with Node directly: spawning npx.cmd with execFileSync
// fails on Windows (EINVAL), while the JS entry point is cross-platform.
const cliEntry = fileURLToPath(import.meta.resolve('@lingui/cli'));
const linguiCli = path.join(path.dirname(cliEntry), 'lingui.js');

// 1. Compile .po catalogs to ESM (config: lingui.config.mjs).
execFileSync(process.execPath, [linguiCli, 'compile'], { cwd: root, stdio: 'inherit' });

// 2. Bundle the Lingui runtime for the bundler-free renderer.
const coreEntry = fileURLToPath(import.meta.resolve('@lingui/core'));
mkdirSync(path.join(root, 'public', 'vendor'), { recursive: true });
await build({
  entryPoints: [coreEntry],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: path.join(root, 'public', 'vendor', 'lingui-core.mjs'),
  logLevel: 'warning',
});

// 3. Copy compiled catalogs next to the panel assets for dynamic import.
const localesDir = path.join(root, 'locales');
const outDir = path.join(root, 'public', 'locales');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const file of readdirSync(localesDir)) {
  if (file.endsWith('.mjs')) cpSync(path.join(localesDir, file), path.join(outDir, file));
}

console.log('i18n assets built: public/vendor/lingui-core.mjs + public/locales/*.mjs');
