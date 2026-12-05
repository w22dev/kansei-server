import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { format } from 'node:util';

const MAX_BYTES = 1_000_000;
const KEEP_BYTES = 200_000;

export const serviceLogPath = (home: string) => join(home, 'server.log');

/**
 * Also writes what Kansei prints to a file. A Kansei started in the background has no terminal, and its log is where
 * the Mac app (or the owner) reads why it did not start.
 */
export function logToFile(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Keep the end of a log that has grown long.
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) {
      writeFileSync(path, readFileSync(path, 'utf8').slice(-KEEP_BYTES).replace(/^[^\n]*\n/, ''));
    }
  } catch { return; }

  const write = (args: unknown[]) => {
    try { appendFileSync(path, `${new Date().toISOString()} ${format(...args)}\n`); } catch { /* the log is a convenience */ }
  };
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => { write(args); original(...args); };
  }
  // A failed start is the thing most worth reading about afterwards.
  process.on('uncaughtException', (error) => { write(['Kansei stopped:', error]); process.exit(1); });
  process.on('unhandledRejection', (error) => { write(['Kansei stopped:', error]); process.exit(1); });
}
