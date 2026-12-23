import assert from 'node:assert/strict';

// Node's assert.ok (seen on 20.20.2) builds its failure message by parsing the source at
// the raw (tsx-compiled) position; with TypeScript files that parse can stall
// for minutes. Giving assert.ok a message skips that lookup entirely.
// Every unit test file imports this; add the import to new test files too.
const originalOk = assert.ok;

(assert as { ok: typeof assert.ok }).ok = ((value: unknown, message?: string | Error) => {
  return originalOk(value, message == null ? 'assert.ok value is falsy' : message);
}) as typeof assert.ok;
