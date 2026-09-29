import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexRateLimits } from '../src/fleet/lib.js';
import { codexWinLabel, vlen } from '../src/fleet/fleet.js';

// Codex quota is only ever learned from a `token_count` event inside a session
// rollout — there is no usage endpoint to poll — so this parse IS the feature:
// everything the dashboard shows is downstream of it, and every failure mode is
// silent (a 1970 reset column, a dropped 0%, a stale number read as live).

const ev = (o) => JSON.stringify(o);
const rateEvent = ({
  pct = 0, win = 10080, resets = 1786344717, plan = 'plus',
  ts = '2026-08-03T06:52:01.422Z', secondary = null, reached = null,
} = {}) => ev({
  timestamp: ts,
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: { total_tokens: 12752 }, model_context_window: 258400 },
    rate_limits: {
      limit_id: 'codex',
      primary: { used_percent: pct, window_minutes: win, resets_at: resets },
      secondary,
      credits: { has_credits: false, unlimited: false, balance: '0' },
      plan_type: plan,
      rate_limit_reached_type: reached,
    },
  },
});

test('reads the newest rate_limits event, not the first', () => {
  const text = [rateEvent({ pct: 4 }), '{"type":"response_item"}', rateEvent({ pct: 37 })].join('\n');
  assert.equal(parseCodexRateLimits(text).primary.percent, 37);
});

test('resets_at is epoch SECONDS and must come back as milliseconds', () => {
  // untilOf() does `new Date(t)`; handed seconds it lands in 1970, the reset is
  // in the past, and the column silently renders empty instead of "6d23h".
  const r = parseCodexRateLimits(rateEvent({ resets: 1786344717 }));
  assert.equal(r.primary.resetsAt, 1786344717 * 1000);
  assert.ok(r.primary.resetsAt > Date.parse('2026-08-01'), 'lands in 2026, not 1970');
});

test('0% is a measurement, not a missing value', () => {
  // used_percent 0 is falsy — a truthiness check here would drop the quota line
  // of a freshly reset week entirely.
  const r = parseCodexRateLimits(rateEvent({ pct: 0 }));
  assert.notEqual(r.primary, null);
  assert.equal(r.primary.percent, 0);
});

test('a null secondary window is dropped; a present one is kept', () => {
  assert.equal(parseCodexRateLimits(rateEvent()).secondary, null);
  const two = parseCodexRateLimits(rateEvent({
    secondary: { used_percent: 12, window_minutes: 300, resets_at: 1786000000 },
  }));
  assert.equal(two.secondary.percent, 12);
  assert.equal(two.secondary.windowMinutes, 300);
  assert.equal(two.secondary.resetsAt, 1786000000 * 1000);
});

test('plan, credits, limit-reached and observation time survive the parse', () => {
  const r = parseCodexRateLimits(rateEvent({ plan: 'pro', reached: 'weekly' }));
  assert.equal(r.planType, 'pro');
  assert.equal(r.credits.balance, '0');
  assert.equal(r.reachedType, 'weekly');
  assert.equal(r.observedAt, Date.parse('2026-08-03T06:52:01.422Z'));
});

test('absent, malformed and truncated input all yield null instead of throwing', () => {
  assert.equal(parseCodexRateLimits(''), null);
  assert.equal(parseCodexRateLimits(null), null);
  assert.equal(parseCodexRateLimits('{"payload":{"type":"token_count"}}'), null);
  assert.equal(parseCodexRateLimits('not json at all'), null);
});

test('a half-written final line does not poison the scan', () => {
  // The tail read can land mid-write, and codex appends while the dashboard polls.
  const text = [rateEvent({ pct: 9 }), '{"timestamp":"2026-08-03T07:00:00Z","payload":{"rate_li'].join('\n');
  assert.equal(parseCodexRateLimits(text).primary.percent, 9);
});

test('an empty rate_limits block falls through to the last measured one', () => {
  const blank = ev({
    timestamp: '2026-08-03T07:00:00Z',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: null, secondary: null } },
  });
  const text = [rateEvent({ pct: 22 }), blank].join('\n');
  assert.equal(parseCodexRateLimits(text).primary.percent, 22);
});

test('window labels are derived from the window length, not hardcoded', () => {
  // Plus reports weekly-only; other plans add a 5h primary. Nothing may assume.
  assert.equal(codexWinLabel(10080), 'wk');
  assert.equal(codexWinLabel(300), '5h');
  assert.equal(codexWinLabel(1440), '1d');
  assert.equal(codexWinLabel(20160), '2wk');
  assert.equal(codexWinLabel(45), '45m');
  assert.equal(codexWinLabel(null), 'quota');
});

test('the codex line uses no wide glyphs, so the header box cannot drift', () => {
  // A BMP emoji measured as 1 cell but drawn as 2 shifts the border one column
  // per glyph — the bug charW()/WIDE_BMP exists to fix. ASCII sidesteps it.
  for (const s of ['codex', 'plus', 'wk', '5h', 'limited:weekly']) {
    assert.equal(vlen(s), s.length, `${s} must measure exactly its ASCII length`);
  }
});
