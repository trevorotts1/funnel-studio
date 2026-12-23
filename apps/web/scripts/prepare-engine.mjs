// Puts the pinned engine beside api/engine.py before a build: the function's own code from
// engine/, and only the engine folder of the pinned pack (Skills 6, 44 and 71 run in the sandbox).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../../engine/', import.meta.url));
const out = fileURLToPath(new URL('../api/_engine/', import.meta.url));
const noCache = (path) => !path.endsWith('__pycache__');

rmSync(out, { recursive: true, force: true });
for (const name of ['api', 'host', 'fetch_pack.py', 'pin.json']) {
  cpSync(join(source, name), join(out, 'engine', name), { recursive: true, filter: noCache });
}

// fetch_pack.py checks every digest against the pin and refuses to unpack inside a repository.
const temp = mkdtempSync(join(tmpdir(), 'ufa-pack-'));
try {
  const args = ['-I', join(source, 'fetch_pack.py'), '--dest', join(temp, 'pack')];
  if (process.env.UFA_PACK_SOURCE) args.push('--source', process.env.UFA_PACK_SOURCE);
  execFileSync('python3', args, { stdio: 'inherit' });
  cpSync(join(temp, 'pack', '86-ultimate-funnel-ai'), join(out, 'pack', '86-ultimate-funnel-ai'), { recursive: true });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
