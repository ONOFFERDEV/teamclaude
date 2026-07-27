import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vlen } from '../src/fleet/fleet.js';

// The dashboard draws a fixed 100-cell box and pads each line to fit using
// vlen(). A glyph measured one cell short pushes that line's right border one
// column past every other line — a drift nothing else catches, since the string
// itself is well-formed. These are the glyphs the dashboard actually renders.

test('BMP emoji outside the U+1F000 planes measure two cells', () => {
  // These are East_Asian_Width=Wide but a single UTF-16 unit, so a naive
  // "surrogate pair = wide" rule counts them as one. ⏳ sits in the header's
  // usage line and ⚪/⚡ in the session table.
  assert.equal(vlen('⏳'), 2, 'U+23F3 hourglass');
  assert.equal(vlen('⚪'), 2, 'U+26AA white circle');
  assert.equal(vlen('⚡'), 2, 'U+26A1 high voltage');
});

test('astral-plane emoji and CJK measure two cells', () => {
  assert.equal(vlen('🟢'), 2, 'U+1F7E2 green circle');
  assert.equal(vlen('🟡'), 2, 'U+1F7E1 yellow circle');
  assert.equal(vlen('🔵'), 2, 'U+1F535 blue circle');
  assert.equal(vlen('한글'), 4, 'Hangul syllables');
});

test('narrow glyphs the dashboard uses stay one cell', () => {
  // Drawing/arrow characters render single-width; counting them as 2 would pull
  // the border the other way.
  for (const ch of ['│', '╭', '─', '▸', '⇄', '✉', '⏸', '⠋', 'a', '%']) {
    assert.equal(vlen(ch), 1, `${ch} (U+${ch.codePointAt(0).toString(16).toUpperCase()})`);
  }
});

test('zero-width modifiers and ANSI colors do not add width', () => {
  assert.equal(vlen('‍'), 0, 'zero-width joiner');
  assert.equal(vlen('️'), 0, 'variation selector-16');
  assert.equal(vlen('\x1b[32mok\x1b[0m'), 2, 'color codes are invisible');
});

test('a mixed header line measures the sum of its parts', () => {
  // Regression shape: the real summary line. Emoji + spaces + ASCII must total
  // what the padder assumes, or the box border drifts by exactly this delta.
  const line = '  🟢 7 working  ⚪ 2 idle';
  assert.equal(vlen(line), 2 + 2 + 1 + '7 working'.length + 2 + 2 + 1 + '2 idle'.length);
});
