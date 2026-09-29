import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountKeyIntent, keyNameOf } from '../src/fleet/fleet.js';

// The dashboard's arrow-key controls need a real terminal to exercise end to
// end, so the part that actually breaks — where the cursor lands and which
// action a key means — is split into this pure mapping and pinned here.

test('Korean IME jamo resolve to dashboard key names', () => {
  assert.equal(keyNameOf('ㄷ', { name: undefined }), 'e');
  assert.equal(keyNameOf('e', { name: 'e' }), 'e');
  assert.equal(keyNameOf('ㅁ', {}), 'a');
  assert.equal(keyNameOf('ㅋ', {}), undefined);
});

test('arrows move the cursor and wrap at both ends', () => {
  assert.deepEqual(accountKeyIntent('down', { count: 3, sel: 0 }), { type: 'move', sel: 1 });
  assert.deepEqual(accountKeyIntent('down', { count: 3, sel: 2 }), { type: 'move', sel: 0 }, 'wraps past the end');
  assert.deepEqual(accountKeyIntent('up', { count: 3, sel: 0 }), { type: 'move', sel: 2 }, 'wraps before the start');
  assert.deepEqual(accountKeyIntent('k', { count: 3, sel: 2 }), { type: 'move', sel: 1 }, 'vim keys too');
  assert.deepEqual(accountKeyIntent('j', { count: 3, sel: 1 }), { type: 'move', sel: 2 });
});

test('a stale selection index is pulled back in range, never left out of bounds', () => {
  // Accounts can disappear between frames (removed, or the proxy went down).
  assert.deepEqual(accountKeyIntent('down', { count: 2, sel: 7 }), { type: 'move', sel: 0 });
  assert.deepEqual(accountKeyIntent('up', { count: 2, sel: 7 }), { type: 'move', sel: 0 });
});

test('Enter pins the selected account', () => {
  assert.deepEqual(accountKeyIntent('return', { count: 2, sel: 1 }), { type: 'act', action: 'pin' });
  assert.deepEqual(accountKeyIntent('s', { count: 2, sel: 0 }), { type: 'act', action: 'pin' });
});

test('e toggles against the account\'s live state, not a local flag', () => {
  assert.deepEqual(accountKeyIntent('e', { count: 1, enabled: true }), { type: 'act', action: 'disable' });
  assert.deepEqual(accountKeyIntent('e', { count: 1, enabled: false }), { type: 'act', action: 'enable' });
  // Unknown state (proxy down / account not in the live list) defaults to
  // enabled, matching the proxy's own default, so `e` turns it off.
  assert.deepEqual(accountKeyIntent('e', { count: 1 }), { type: 'act', action: 'disable' });
});

test('with no accounts, only the selection-free keys still act', () => {
  for (const k of ['up', 'down', 'return', 'e', 's']) {
    assert.deepEqual(accountKeyIntent(k, { count: 0 }), { type: 'none' }, `${k} is inert`);
  }
  assert.deepEqual(accountKeyIntent('a', { count: 0 }), { type: 'act', action: 'auto' }, 'clearing pins needs no selection');
  assert.deepEqual(accountKeyIntent('r', { count: 0 }), { type: 'refresh' });
  assert.deepEqual(accountKeyIntent('q', { count: 0 }), { type: 'quit' });
});

test('unmapped keys do nothing (typing in the dashboard is harmless)', () => {
  for (const k of ['x', 'space', 'f5', 'tab', undefined]) {
    assert.deepEqual(accountKeyIntent(k, { count: 3, sel: 1 }), { type: 'none' });
  }
});
