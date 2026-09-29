// Subscription watch: each Anthropic subscription's billing status and plan,
// refreshed from the OAuth profile on a slow timer, so a lapsing subscription
// (payment failure, cancellation) is noticed before the account starts failing
// requests, and a dashboard can show tier and an estimated renewal date.
// Display and alerting only — none of this feeds routing.
import { fetchProfile } from './oauth.js';
import { providerOf } from './provider.js';

/** Default sweep interval: subscription state changes rarely. */
export const DEFAULT_SUBSCRIPTION_REFRESH_SECONDS = 6 * 3600;

/**
 * Is a subscription status healthy (billing intact)? `null`/unknown counts as
 * healthy — an account whose profile has not been fetched yet must not render
 * as broken. Anything else (past_due, canceled, unpaid, incomplete, paused…)
 * is a problem.
 * @param {string|null|undefined} status
 */
export function isSubscriptionHealthy(status) {
  return status == null || status === 'active' || status === 'trialing';
}

/**
 * ESTIMATED next renewal date (local midnight), from the subscription's
 * creation instant: monthly billing renews on the same day of the month,
 * clamped to shorter months (Jan 31 → Feb 28/29). The profile exposes no
 * period end, and an annual plan or a mid-cycle plan change shifts the real
 * date, so callers must present it as approximate. Today still counts as next.
 * @param {string|null|undefined} createdAtIso
 * @param {Date} [now]
 * @returns {Date|null}
 */
export function nextRenewalEstimate(createdAtIso, now = new Date()) {
  if (!createdAtIso) return null;
  const created = new Date(createdAtIso);
  if (isNaN(created.getTime())) return null;
  const day = created.getDate();
  const clampDay = (/** @type {number} */ y, /** @type {number} */ m) => Math.min(day, new Date(y, m + 1, 0).getDate());
  let y = now.getFullYear();
  let m = now.getMonth();
  let candidate = new Date(y, m, clampDay(y, m));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (candidate < today) {
    m += 1;
    if (m > 11) { m = 0; y += 1; }
    candidate = new Date(y, m, clampDay(y, m));
  }
  return candidate;
}

/**
 * Whole days from today until `date` (local midnight to local midnight), or
 * null when absent/unparsable. 0 means today.
 * @param {Date|string|number|null|undefined} date
 * @param {Date} [now]
 */
export function daysUntil(date, now = new Date()) {
  if (date == null) return null;
  const target = new Date(date);
  if (isNaN(target.getTime())) return null;
  const a = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((a.getTime() - b.getTime()) / 86400000);
}

/**
 * One sweep: fetch each Anthropic subscription's profile and fold it in
 * (AccountManager.applyProfileData). Sequential, so N accounts never burst N
 * requests; a failed fetch keeps the previous profile. Same targets as the
 * quota probe: in rotation, a live refresh token, no third-party upstream.
 *
 * Alerting is transition-scoped: a change INTO an unhealthy status warns —
 * including the first fetch, since finding a dead subscription is the point —
 * and a recovery logs once; an unchanged status is silent.
 * @param {any} am  AccountManager
 * @param {(token: string, routing: any) => Promise<Record<string, any>>} [fetchFn]
 * @returns {Promise<number>} accounts updated
 */
export async function refreshSubscriptions(am, fetchFn = fetchProfile) {
  let updated = 0;
  for (const account of am.accounts) {
    if (providerOf(account) !== 'anthropic' || account.type !== 'oauth' || account.upstream || account.disabled) continue;
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) continue;
    try {
      await am.ensureTokenFresh(account.index);
      if (!account.credential) continue;
      const profile = await fetchFn(account.credential, account.routing ?? null);
      if (!profile || profile.error) continue;
      const prev = account.subscriptionStatus ?? null;
      am.applyProfileData(account.index, profile);
      updated++;
      const next = account.subscriptionStatus ?? null;
      if (next === prev) continue;
      if (!isSubscriptionHealthy(next)) {
        console.error(`[TeamClaude] Subscription for "${account.name}": ${prev ?? 'unknown'} → ${next} — check billing before the account stops serving`);
      } else if (prev != null && !isSubscriptionHealthy(prev)) {
        console.log(`[TeamClaude] Subscription for "${account.name}" recovered: ${prev} → ${next}`);
      }
    } catch { /* keep the previous profile; retried next sweep */ }
  }
  return updated;
}

/**
 * Sweep now and every `seconds` (0 disables). Overlapping sweeps are skipped.
 * Returns a stop function.
 * @param {any} am
 * @param {{ seconds?: number, fetchFn?: any }} [opts]
 */
export function startSubscriptionWatch(am, { seconds = DEFAULT_SUBSCRIPTION_REFRESH_SECONDS, fetchFn = fetchProfile } = {}) {
  if (!(seconds > 0)) return () => {};
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try { await refreshSubscriptions(am, fetchFn); } finally { running = false; }
  };
  const first = setTimeout(sweep, 0);
  const timer = setInterval(sweep, seconds * 1000);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
