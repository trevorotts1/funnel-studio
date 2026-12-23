import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';

test('safe assert: a failing assert.ok carries a plain message so Node 20 skips its source lookup', () => {
  let caught: unknown;
  try {
    assert.ok(false);
  } catch (error) {
    caught = error;
  }
  assert.equal(caught instanceof Error, true);
  assert.equal((caught as Error).message, 'assert.ok value is falsy');
  assert.ok(true);
  const own = new Error('own message');
  assert.throws(() => assert.ok(false, own), (error) => error === own);
  assert.throws(
    () => assert.ok(false, 'explicit message'),
    (error) => error instanceof Error && error.message === 'explicit message',
  );
});
