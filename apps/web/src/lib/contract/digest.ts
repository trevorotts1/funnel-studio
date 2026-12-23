import { createHash } from 'node:crypto';
import { canonicalJson } from './common';
import type { MoveFile } from './cloud';

// Server-side helper kept out of the schema index so browser code never pulls
// in node:crypto. The digest rule is the engine's records.canonical rule:
// SHA-256 (lowercase hex) of the UTF-8 canonical JSON of the move file
// without its digest field. F116's Python side computes it the same way.
export function moveFileDigest(file: Omit<MoveFile, 'digest'>): string {
  const { version, from, to, company_id, exported_at, campaigns } = file;
  const payload = { version, from, to, company_id, exported_at, campaigns };
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}
