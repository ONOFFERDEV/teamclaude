import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { isSubscriptionHealthy, nextRenewalEstimate, daysUntil, refreshSubscriptions, startSubscriptionWatch } from '../src/subscription.js';
import { subscriptionBadge } from '../src/fleet/fleet.js';

// The subscription watch reads each subscription's billing status and plan
// from its OAuth profile, keeps them in the state file, reports them in
// /teamclaude/status and warns when one starts to lapse. The fleet dashboard
// renders them as a badge. Display and alerting only — never routing.

const HOUR = 3600_000;

function makeAM(n = 2) {
  return new AccountManager(Array.from({ length: n }, (_, i) => ({
    name: `a${i}`, type: 'oauth', accessToken: `tok-${i}`, refreshToken: `rt-${i}`, expiresAt: Date.now() + HOUR,
  })), 0.98);
}

async function captureConsole(fn) {
  const lines = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { console.log = origLog; console.error = origErr; }
  return lines;
}

const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

test('isSubscriptionHealthy: active/trialing/unknown are healthy, billing failures are not', () => {
  assert.equal(isSubscriptionHealthy('active'), true);
  assert.equal(isSubscriptionHealthy('trialing'), true);
  assert.equal(isSubscriptionHealthy(null), true, 'no data yet must not render as broken');
  assert.equal(isSubscriptionHealthy(undefined), true);
  for (const bad of ['past_due', 'canceled', 'unpaid', 'incomplete', 'paused']) {
    assert.equal(isSubscriptionHealthy(bad), false, bad);
  }
});

test('nextRenewalEstimate: the creation day of month, this month or next', () => {
  let d = nextRenewalEstimate('2024-07-05T08:04:31Z', new Date(2026, 7, 1)); // Aug 1
  assert.deepEqual([d.getMonth(), d.getDate()], [7, 5]);
  d = nextRenewalEstimate('2024-07-05T08:04:31Z', new Date(2026, 7, 20)); // Aug 20 → Sep 5
  assert.deepEqual([d.getMonth(), d.getDate()], [8, 5]);
  d = nextRenewalEstimate('2024-07-05T00:00:00', new Date(2026, 7, 5)); // today counts
  assert.deepEqual([d.getMonth(), d.getDate()], [7, 5]);
  d = nextRenewalEstimate('2024-12-10T00:00:00', new Date(2026, 11, 20)); // wraps the year
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate()], [2027, 0, 10]);
});

test('nextRenewalEstimate: a day-31 anchor clamps to shorter months; bad input is null', () => {
  assert.equal(nextRenewalEstimate('2024-01-31T00:00:00', new Date(2026, 1, 10)).getDate(), 28);
  assert.equal(nextRenewalEstimate('2024-01-31T00:00:00', new Date(2026, 3, 1)).getDate(), 30);
  assert.equal(nextRenewalEstimate(null), null);
  assert.equal(nextRenewalEstimate('not-a-date'), null);
});

test('daysUntil counts whole local days; today is 0', () => {
  const now = new Date(2026, 7, 5, 18, 30);
  assert.equal(daysUntil(new Date(2026, 7, 5, 1), now), 0);
  assert.equal(daysUntil(new Date(2026, 7, 17), now), 12);
  assert.equal(daysUntil(null, now), null);
  assert.equal(daysUntil('garbage', now), null);
});

test('a sweep fetches subscriptions sequentially and skips API keys, disabled and Codex accounts', async () => {
  const am = new AccountManager([
    { name: 'a0', type: 'oauth', accessToken: 'tok-0', refreshToken: 'rt-0', expiresAt: Date.now() + HOUR },
    { name: 'key', type: 'apikey', apiKey: 'sk-ant-x' },
    { name: 'off', type: 'oauth', accessToken: 'tok-off', refreshToken: 'rt', expiresAt: Date.now() + HOUR, disabled: true },
    { name: 'cx', type: 'oauth', provider: 'codex', accessToken: 'tok-cx', refreshToken: 'rt', accountId: 'acc', expiresAt: Date.now() + HOUR },
    { name: 'a3', type: 'oauth', accessToken: 'tok-3', refreshToken: 'rt-3', expiresAt: Date.now() + HOUR },
  ], 0.98);
  const fetched = [];
  let inFlight = 0;
  const n = await refreshSubscriptions(am, async tok => {
    assert.equal(++inFlight, 1, 'never two profile requests at once');
    fetched.push(tok);
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    return { subscriptionStatus: 'active', subscriptionCreatedAt: '2024-07-05T08:04:31Z', rateLimitTier: 'default_claude_max_20x' };
  });
  assert.equal(n, 2);
  assert.deepEqual(fetched, ['tok-0', 'tok-3']);
  assert.equal(am.accounts[0].subscriptionStatus, 'active');
  assert.equal(am.accounts[4].subscriptionCreatedAt, '2024-07-05T08:04:31Z');
  assert.equal(am.accounts[1].subscriptionStatus, undefined);
});

test('a failed fetch keeps the previous subscription state', async () => {
  const am = makeAM(1);
  await refreshSubscriptions(am, async () => ({ subscriptionStatus: 'active' }));
  assert.equal(await refreshSubscriptions(am, async () => ({ error: 'HTTP 500' })), 0);
  assert.equal(am.accounts[0].subscriptionStatus, 'active');
});

test('alerts fire on a transition into an unhealthy status (first fetch included), and once on recovery', async () => {
  const am = makeAM(1);
  const fetchAs = status => async () => ({ subscriptionStatus: status });
  let lines = await captureConsole(() => refreshSubscriptions(am, fetchAs('past_due')));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"a0": unknown → past_due/);
  lines = await captureConsole(() => refreshSubscriptions(am, fetchAs('past_due')));
  assert.deepEqual(lines, [], 'a steady broken state does not repeat every sweep');
  lines = await captureConsole(() => refreshSubscriptions(am, fetchAs('active')));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /recovered: past_due → active/);
  lines = await captureConsole(() => refreshSubscriptions(makeAM(1), fetchAs('active')));
  assert.deepEqual(lines, [], 'a healthy first fetch is silent');
});

test('the watch sweeps at start and then on its interval; 0 disables it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const am = makeAM(1);
  let calls = 0;
  const stop = startSubscriptionWatch(am, { seconds: 60, fetchFn: async () => { calls++; return { subscriptionStatus: 'active' }; } });
  t.mock.timers.tick(0);
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 1);
  t.mock.timers.tick(60_000);
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 2);
  stop();
  const noop = startSubscriptionWatch(am, { seconds: 0, fetchFn: async () => { calls++; return {}; } });
  t.mock.timers.tick(120_000);
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 2);
  noop();
});

test('subscription state survives a restart through the state file and shows in status', async () => {
  const am = makeAM(1);
  am.accounts[0].accountUuid = 'uuid-0';
  am.applyProfileData(0, { subscriptionStatus: 'past_due', subscriptionCreatedAt: '2024-07-05T08:04:31Z', rateLimitTier: 'default_claude_max_5x' });
  const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
  const restored = new AccountManager([{ name: 'a0', type: 'oauth', accessToken: 't', accountUuid: 'uuid-0' }], 0.98);
  restored.restoreQuotaState(saved);
  const row = restored.getStatus().accounts[0];
  assert.equal(row.subscriptionStatus, 'past_due');
  assert.equal(row.subscriptionCreatedAt, '2024-07-05T08:04:31Z');
  assert.equal(row.tier.weight, 5, 'the same tier resolution as /teamclaude/quota');
});

test('the fleet badge shows plan and estimated renewal, or the billing problem', () => {
  const now = new Date(2026, 7, 1);
  const base = { tier: { weight: 20 }, subscriptionStatus: 'active', subscriptionCreatedAt: '2024-07-05T08:04:31Z' };
  assert.equal(stripAnsi(subscriptionBadge(base, now)), '20x ~D-4');
  assert.equal(stripAnsi(subscriptionBadge({ ...base, subscriptionCreatedAt: '2024-07-01T00:00:00' }, now)), '20x ~D-day');
  assert.equal(stripAnsi(subscriptionBadge({ ...base, tier: { weight: 1 }, subscriptionCreatedAt: null }, now)), 'Pro');
  assert.equal(stripAnsi(subscriptionBadge({ ...base, subscriptionStatus: 'past_due' }, now)), '20x past_due');
  assert.equal(subscriptionBadge({ tier: { weight: null }, subscriptionStatus: null, subscriptionCreatedAt: null }, now), '', 'an API key shows nothing');
  assert.equal(subscriptionBadge(undefined, now), '');
});
