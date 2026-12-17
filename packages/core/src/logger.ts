/**
 * App-level logging: one line per entry, sanitized against log injection,
 * written to `<logDir>/app.log` (key events) and `<logDir>/errors.log`
 * (errors). Logging must never break the request path.
 *
 * Rotation is silent and needs no setting: once per process, files matching
 * `*.log` / `*.log.N` older than 60 days are deleted, and an active log
 * larger than 5 MB is rotated to a single `.1` generation.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { guardConsoleStreams } from '@acp-assist/panel';

export interface AppLogger {
  error: (scope: string, err: unknown) => void;
  event: (scope: string, message: string) => void;
}

/** Rotated files are kept 60 days; active files rotate at 5 MB (one generation). */
export const LOG_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
export const LOG_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Collapse CR/LF and escape control chars so a message cannot forge log lines. */
function sanitize(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function line(scope: string, text: string): string {
  return `[${new Date().toISOString()}] ${scope}: ${sanitize(text)}\n`;
}

function append(logDir: string | undefined, file: string, text: string): void {
  if (!logDir) return;
  // appendFile does NOT create the directory — without this the log
  // silently no-ops whenever the log dir was never created.
  fs.mkdir(logDir, { recursive: true })
    .then(() => fs.appendFile(path.join(logDir, file), text, 'utf8'))
    .catch(() => {
      /* logging must never break the request path */
    });
}

/**
 * Silent rotation, best-effort, run once per process at logger creation:
 * delete `*.log*` files older than the retention window; rotate an active
 * (`app.log` / `errors.log`) file over the size cap to a single `.1`
 * generation. Exported for tests.
 */
export async function rotateLogs(logDir: string, now: number = Date.now()): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(logDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((e) => /\.log(\.\d+)?$/.test(e))
      .map(async (e) => {
        const p = path.join(logDir, e);
        try {
          const st = await fs.stat(p);
          if (now - st.mtimeMs > LOG_RETENTION_MS) {
            await fs.rm(p, { force: true });
            return;
          }
          if (!/\.log\.\d+$/.test(e) && st.size > LOG_MAX_FILE_BYTES) {
            await fs.rm(`${p}.1`, { force: true }).catch(() => undefined);
            await fs.rename(p, `${p}.1`).catch(() => undefined);
          }
        } catch {
          /* best-effort */
        }
      }),
  );
}

/**
 * console.* mirror of a log line. The async EPIPE case (dead stdout pipe in
 * a packaged GUI launch — reader gone, stream 'error' with no listener)
 * is handled by guardConsoleStreams(); the SYNC case (Windows pipes throw
 * from write() itself) is caught here. Logging must never throw.
 */
function safeConsole(write: () => void): void {
  try {
    write();
  } catch {
    /* best-effort console mirror only; the file log still lands */
  }
}

export function createAppLogger(logDir?: string): AppLogger {
  guardConsoleStreams();
  if (logDir) void rotateLogs(logDir).catch(() => undefined);
  return {
    error(scope, err) {
      const text = line(scope, err instanceof Error ? err.message : String(err));
      safeConsole(() => console.error(text.trim()));
      append(logDir, 'errors.log', text);
    },
    event(scope, message) {
      const text = line(scope, message);
      safeConsole(() => console.log(text.trim()));
      append(logDir, 'app.log', text);
    },
  };
}
