// Puts the pinned engine beside api/engine.py before a build: the function's own code from
// engine/, the engine folder of the pinned pack, and Skill 44 for reading the account's lists inside a turn.
// Skills 6 and 71 and everything that writes run in the sandbox only.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../../engine/', import.meta.url));
const out = fileURLToPath(new URL('../api/_engine/', import.meta.url));
// F103's own check of every packed skill; it fails the build when one is not ready.
const listSkills = `
import json, sys
sys.path.insert(0, sys.argv[1])
from engine.host.toolbox import SkillPack
skills = SkillPack(sys.argv[2]).verify()["skills"].values()
json.dump([{"skill": s["relative_folder"], "ready": True} for s in skills], open(sys.argv[3], "w"))
`;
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
  for (const skill of ['86-ultimate-funnel-ai', '44-convert-and-flow-operator']) {
    cpSync(join(temp, 'pack', skill), join(out, 'pack', skill), { recursive: true });
  }
  execFileSync('python3', ['-I', '-B', '-c', listSkills, out, join(temp, 'pack'), join(out, 'skills.json')], { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
