import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The hashes of the licence keys that may follow the dev release channel, from the private release configuration
 * (`release-private/dev-key-hashes.txt`: one SHA-256 per line, `#` starts a comment). `licence.ts` imports this as a Bun
 * macro, so it runs when Bun reads that file (`bun run`, `bun test`, and `bun build` for the packed server) and the
 * list is written into the code. Without the file, as in the public source, there are none and nobody sees Dev.
 */
export function releaseDevKeyHashes(): string[] {
  let text = '';
  try { text = readFileSync(join(import.meta.dir, '../../release-private/dev-key-hashes.txt'), 'utf8'); } catch { return []; }
  return text.split('\n').map((line) => line.replace(/#.*/, '').trim().toLowerCase()).filter((line) => /^[0-9a-f]{64}$/.test(line));
}
