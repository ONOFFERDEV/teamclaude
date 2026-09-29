// src/fleet/fleet.js — the control tower (ported from ~/.claude/fleet/fleet.mjs).
//
// Fuses two sources:
//   1. `claude agents --json`  -> authoritative liveness/pid/status/kind for EVERY
//      claude session (foreground + background), independent of our hook.
//   2. our fleet hook status.json -> last_prompt, activity, and the inbox (control).
//
//   teamclaude watch          live dashboard
//   teamclaude ls             one-shot table
//   teamclaude send <prefix> <message...>   queue a command to one session
//   teamclaude all <message...>             broadcast to every live session
//   teamclaude bg <task...>                 spawn a NEW background agent (claude --bg)
//   teamclaude clean          forget closed sessions (hook dirs) not seen in >2h
//
// <prefix> matches the start of session id / background name / project folder.
// Exports fleetMain(argv) instead of self-executing; see the dispatch table at
// the bottom of this file and src/index.js for how each subcommand is wired.
import readline from 'node:readline';
import {
  listInstances, listAgents, spawnBackgroundAgent, gcStaleDirs,
  pushInbox, shortId, unreadCount, labelFromCwd,
  getUsageLimits, tokenStats, getCodexUsage,
  fetchProxyStatus, ensureProxyServer, teamclaudePort, getProxyAccountsUsage,
  fetchProxyActivity, listProxyAccounts, applyAccountAction,
} from './lib.js';
import { isSubscriptionHealthy, nextRenewalEstimate, daysUntil } from '../subscription.js';

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m',
  blue: '\x1b[34m', gray: '\x1b[90m', cyan: '\x1b[36m', mag: '\x1b[35m',
};

// Fixed dashboard width (visible cells) + a braille spinner for live/busy rows.
// _frame advances once per watch redraw so working/bg-run rows show a turning glyph.
const W = 100;
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
let _frame = 0;

// --- display-width helpers (CJK/emoji = 2 cells) ---
// Emoji that predate the U+1F000 planes live in the BMP symbol blocks and are
// East_Asian_Width=Wide — a terminal draws them 2 cells wide even though they
// are a single UTF-16 unit. Counting them as 1 made every line holding one
// (⏳ U+23F3, ⚪ U+26AA, ⚡ U+26A1 …) measure short, so the box border drifted
// one column right per glyph. Ranges below are the EAW=W entries in U+2300–2BFF.
const WIDE_BMP = [
  [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
  [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be],
  [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd],
  [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c],
  [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
];
function charW(cp) {
  // Zero-width: ZWJ and the variation selectors that only re-style the glyph
  // before them (VS16 makes a text symbol render as a wide emoji).
  if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) return 0;
  if (cp >= 0x1100 && (
    cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f000)
  )) return 2;
  if (cp >= 0x231a && cp <= 0x2b55) {
    for (const [lo, hi] of WIDE_BMP) if (cp >= lo && cp <= hi) return 2;
  }
  return 1;
}
const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');
// Exported for the width regression test — the box border drifts one column per
// glyph this measures wrong, and that is invisible until someone eyeballs it.
export function vlen(s) { let w = 0; for (const ch of stripAnsi(s)) w += charW(ch.codePointAt(0)); return w; }
function cell(s, n) {
  s = String(s ?? '');
  if (vlen(s) <= n) return s + ' '.repeat(n - vlen(s));
  let out = '', w = 0;
  for (const ch of stripAnsi(s)) {
    const cw = charW(ch.codePointAt(0));
    if (w + cw > n - 1) break;
    out += ch; w += cw;
  }
  return out + '…' + ' '.repeat(Math.max(0, n - w - 1));
}
// Clamp one rendered line to EXACTLY w visible cells: ANSI-aware truncate if it
// overflows, right-pad with spaces if it's short. The padding keeps every row's
// right edge flush and — crucially in the alt-screen watch — wipes any longer
// glyphs left over from a previous frame (\x1b[0J only clears BELOW the cursor,
// not stale text to the right of each redrawn line).
function fitLine(s, w = W) {
  const v = vlen(s);
  if (v <= w) return s + ' '.repeat(w - v);
  let out = '', width = 0, i = 0; const str = String(s);
  while (i < str.length && width < w) {
    if (str[i] === '\x1b') {                        // copy color escapes verbatim (0 width)
      const m = str.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    const cp = str.codePointAt(i), ch = String.fromCodePoint(cp), cw = charW(cp);
    if (width + cw > w) break;
    out += ch; width += cw; i += ch.length;
  }
  return out + C.reset + ' '.repeat(Math.max(0, w - width));
}
function ageOf(t) {
  if (!t) return '—';
  const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60); if (m < 60) return `${m}m`;
  const h = Math.round(m / 60); if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
function ktok(n) {
  if (!n) return '—';
  if (n < 1000) return `${n}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
// time-until a future ISO timestamp, compact: 4h12m / 6d5h / <1m
function untilOf(t) {
  if (!t) return '';
  const ms = new Date(t).getTime() - Date.now();
  if (!(ms > 0)) return '';
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d > 0) return `${d}d${h % 24}h`;
  if (h > 0) return `${h}h${m % 60}m`;
  return `${m}m`;
}
// A slim, background-filled percent bar (borrowed from teamclaude's TUI): the fill
// is green<70 / yellow<90 / red, the empty tail is dim-gray, and the number is
// centered on top. Width is w VISIBLE cells; stripAnsi() in vlen()/cell() sees
// through the bg codes, so the box still pads correctly. null → dashes.
function bar(p, w = 10) {
  if (p == null) return `${C.gray}${'┈'.repeat(w)}${C.reset}`;
  p = Math.max(0, Math.min(100, Math.round(p)));
  const f = Math.round((p / 100) * w);
  const bg = p >= 90 ? 41 : p >= 70 ? 43 : 42;   // red / yellow / green background
  const label = `${p}%`;
  const pad = w - label.length, lp = Math.max(0, pad >> 1), rp = Math.max(0, pad - lp);
  const chars = (' '.repeat(lp) + label + ' '.repeat(rp)).slice(0, w);
  const filled = chars.slice(0, f), empty = chars.slice(f);
  return (filled ? `\x1b[${bg};97m${filled}` : '') + (empty ? `\x1b[100;37m${empty}` : '') + C.reset;
}
// One-line account rate-limit summary for the header. `u` = getUsageLimits() result.
function usageLine(u) {
  if (!u || !u.data) return `${C.dim}usage: n/a${C.reset}`;
  const d = u.data;
  const seg = (label, p, reset) => {
    if (p == null) return '';
    const r = untilOf(reset);
    return `${C.dim}${label}${C.reset} ${bar(p, 8)}${r ? ` ${C.dim}${r}${C.reset}` : ''}`;
  };
  const parts = [
    seg('5h', d.fiveHourPercent, d.fiveHourResetsAt),
    seg('wk', d.weeklyPercent, d.weeklyResetsAt),
    seg('opus', d.opusWeeklyPercent, d.opusWeeklyResetsAt),
    seg('sonnet', d.sonnetWeeklyPercent),
  ].filter(Boolean);
  const tag = u.stale ? `${C.dim}*${ageOf(Date.now() - (u.ageMs || 0))} old${C.reset}` : '';
  return `${C.dim}⏳${C.reset} ${parts.join('  ')}${tag ? '  ' + tag : ''}`;
}

// Fleet-wide aggregate of every ENABLED proxy account's rate limits, shown in
// the header instead of the single logged-in account when the proxy pool is
// known. % = equal-weight mean per window (the pool is same-tier Max accounts);
// reset = the SOONEST among the pool (when the next slice of capacity returns).
// Per-account OAuth usage first, proxy-observed quota as fallback — same
// precedence as proxyLines(). Returns null when no accounts → caller falls
// back to usageLine(_limits).
function fleetUsageLine() {
  const proxyByName = new Map((_proxy?.accounts || []).map((a) => [a.name, a]));
  const accts = (_acctUsage.length ? _acctUsage
    : (_proxy?.accounts || []).map((a) => ({ name: a.name, usage: null })))
    .filter((a) => !proxyByName.get(a.name)?.disabled);
  if (!accts.length) return null;
  const agg = (uKey, qKey, rKey, qrKey) => {
    const vs = [], rs = [];
    for (const a of accts) {
      let v = a.usage?.[uKey];
      const q = qKey ? proxyByName.get(a.name)?.quota : null;
      if (v == null && q?.[qKey] != null) v = Math.round(q[qKey] * 100);
      if (v != null) vs.push(v);
      const r = a.usage?.[rKey] ?? (qrKey ? proxyByName.get(a.name)?.quota?.[qrKey] : null);
      if (r) rs.push(new Date(r).getTime());     // ISO string or epoch ms — both parse
    }
    if (!vs.length) return null;
    return {
      p: Math.round(vs.reduce((s, v) => s + v, 0) / vs.length),
      reset: rs.length ? Math.min(...rs) : null,
    };
  };
  const seg = (label, s) => s
    ? `${C.dim}${label}${C.reset} ${bar(s.p, 8)}${s.reset ? ` ${C.dim}${untilOf(s.reset)}${C.reset}` : ''}`
    : '';
  const parts = [
    seg('5h', agg('fiveHourPercent', 'unified5h', 'fiveHourResetsAt', 'unified5hReset')),
    seg('wk', agg('weeklyPercent', 'unified7d', 'weeklyResetsAt', 'unified7dReset')),
    seg('opus', agg('opusWeeklyPercent', null, 'opusWeeklyResetsAt', null)),
  ].filter(Boolean);
  if (!parts.length) return null;
  return `${C.dim}⏳${C.reset} ${C.bold}avg×${accts.length}${C.reset} ${parts.join('  ')}  ${C.dim}(reset=soonest)${C.reset}`;
}

// Window label derived from its length in minutes: 300 → 5h, 10080 → wk. Codex
// reports the window rather than naming it, and the shape differs by plan
// (weekly-only on Plus; a 5h primary appears on others), so nothing is hardcoded.
export function codexWinLabel(m) {
  if (!m) return 'quota';
  if (m === 10080) return 'wk';
  if (m % 10080 === 0) return `${m / 10080}wk`;
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

// Codex (OpenAI) usage. Unlike the Anthropic rows this is NOT live — it is the
// snapshot the last codex run left in its session rollout (there is no usage
// endpoint to poll), so the observation age is always rendered beside it.
// Deliberately no emoji marker: an ASCII label keeps this line clear of the
// BMP-width class of box-drift bugs charW() exists to fix.
function codexLine() {
  const c = _codex;
  if (!c) return null;
  const seg = (w) => {
    if (!w) return '';
    const r = untilOf(w.resetsAt);
    return `${C.dim}${codexWinLabel(w.windowMinutes)}${C.reset} ${bar(w.percent, 8)}${r ? ` ${C.dim}${r}${C.reset}` : ''}`;
  };
  const parts = [seg(c.primary), seg(c.secondary)].filter(Boolean);
  if (!parts.length) return null;
  const plan = c.planType ? ` ${C.dim}${c.planType}${C.reset}` : '';
  const hit = c.reachedType ? `  ${C.red}limited:${c.reachedType}${C.reset}` : '';
  return `${C.mag}codex${C.reset}${plan}  ${parts.join('  ')}${hit}  ${C.dim}*${ageOf(c.observedAt)} old${C.reset}`;
}

// --- fuse official agents with hook data ---
function dispState(a, h) {
  const hookFresh = h.updated_at && (Date.now() - new Date(h.updated_at).getTime() < 60000);
  if (h.state === 'waiting' && hookFresh) return 'waiting';      // hook saw a permission/input prompt
  if (a.kind === 'background') {
    if (a.state === 'blocked') return 'bg-wait';
    return a.status === 'busy' ? 'bg-run' : 'bg-idle';
  }
  return a.status === 'busy' ? 'working' : 'idle';
}
const META = {
  waiting:  { icon: '🟡', c: C.yellow },
  working:  { icon: '🟢', c: C.green },
  idle:     { icon: '⚪', c: C.gray },
  'bg-wait':{ icon: '🟡', c: C.yellow },
  'bg-run': { icon: '🟢', c: C.green },
  'bg-idle':{ icon: '🔵', c: C.blue },
};
const RANK = { waiting: 0, 'bg-wait': 1, working: 2, 'bg-run': 3, idle: 4, 'bg-idle': 5 };

function buildRows() {
  const agents = listAgents();
  const hookById = new Map(listInstances().map((i) => [i.session_id, i]));
  const seen = new Set();
  const rows = agents.map((a) => {
    seen.add(a.sessionId);
    const h = hookById.get(a.sessionId) || {};
    return {
      sessionId: a.sessionId,
      kind: a.kind === 'background' ? 'bg' : 'fg',
      label: a.name || labelFromCwd(a.cwd),
      startedAt: a.startedAt,
      seenAt: h.updated_at,
      inbox: unreadCount(a.sessionId),
      tok: tokenStats(a.sessionId),
      _disp: dispState(a, h),
    };
  });
  // A live `claude -p` run registers as kind:interactive in the official registry
  // (so it's already captured above as an fg row, CTX included) and disappears the
  // moment it exits. Closed windows (hook status frozen, gone from registry) are
  // intentionally NOT shown — only live foreground/background sessions appear.
  return rows.sort((a, b) => (RANK[a._disp] - RANK[b._disp]) ||
    (new Date(b.startedAt || 0).getTime() - new Date(a.startedAt || 0).getTime()));
}

// Account rate-limit snapshot, refreshed out-of-band so render() stays sync.
let _limits = null;
async function refreshLimits() { try { _limits = await getUsageLimits(); } catch { /* keep last */ } }

// Codex quota is a local file read (no network), but it still walks the session
// tree, so it rides the 5s tick rather than every 1s frame.
let _codex = null;
function refreshCodex() { try { _codex = getCodexUsage(); } catch { /* keep last */ } }

// teamclaude proxy snapshot (null = down/not installed) + per-account usage
// (from each account's own OAuth token, so it fills in without proxy traffic).
let _proxy = null;
let _acctUsage = [];
let _routing = [];
async function refreshProxy() {
  try {
    const [status, usage, routing] = await Promise.all([
      fetchProxyStatus(), getProxyAccountsUsage(), fetchProxyActivity(12),
    ]);
    _proxy = status; _acctUsage = usage; _routing = routing;
  } catch { /* keep last good */ }
}

// The account rows the dashboard shows, in render order. The key handler and the
// renderer MUST agree on this list or the selection cursor points at a different
// account than the one an action hits — hence one function, called by both.
function proxyAccounts() {
  return _acctUsage.length ? _acctUsage
    : (_proxy?.accounts || []).map((a) => ({ name: a.name, usage: null, expired: false }));
}

// Arrow-key control state for `watch` (TTY only). `_sel` indexes proxyAccounts();
// `_flash` is a transient result line — in the alt-screen a console.log would
// corrupt the frame, so action feedback has to be rendered, not printed.
let _keys = false;
let _sel = 0;
let _busy = false;
let _flash = null;                                  // { text, until }
function flash(text, ms = 4000) { _flash = { text, until: Date.now() + ms }; }
function flashLine() {
  if (!_flash || Date.now() > _flash.until) return null;
  return _flash.text;
}

// Proxy section: a header line + ONE LINE PER ACCOUNT, each with its own
// 5h / weekly / opus utilization. Usage comes from the per-account OAuth call
// first (available immediately), then falls back to the proxy's observed quota.
function proxyLines() {
  const port = teamclaudePort();
  const up = !!_proxy;
  const proxyByName = new Map((_proxy?.accounts || []).map((a) => [a.name, a]));
  const accts = proxyAccounts();
  if (_sel >= accts.length) _sel = Math.max(0, accts.length - 1);
  if (!up && !accts.length) {
    return [`${C.cyan}⇄${C.reset} ${C.dim}proxy :${port} ${C.red}down${C.reset}${C.dim} · start: teamclaude server${C.reset}`];
  }
  const switchHint = _keys
    ? `${C.dim}· ↑/↓ select ${C.reset}${C.bold}Enter${C.reset}${C.dim} pin ${C.reset}${C.bold}e${C.reset}${C.dim} on/off ${C.reset}${C.bold}a${C.reset}${C.dim} auto${C.reset}`
    : `${C.dim}=pinned · switch: fleet use <acct>${C.reset}`;
  const head = up
    ? `${C.cyan}⇄${C.reset} ${C.dim}proxy :${port}${C.reset}  ${C.green}▶${C.reset}${C.dim}=active${C.reset}  ${C.mag}#n${C.reset}${switchHint}`
    : `${C.cyan}⇄${C.reset} ${C.dim}proxy :${port} ${C.red}down${C.reset}${C.dim} (usage below is live account data)${C.reset}`;
  const lines = [head];
  // Each window shows `label [bar] <until-reset>`. The reset is padded to a fixed
  // width (blank when unknown) so every account's columns stay aligned. Opus has
  // no reset column — it is the last field and usually unmeasured anyway.
  const seg = (label, v, reset) =>
    `${C.dim}${label}${C.reset} ${bar(v, 9)} ${C.dim}${cell(untilOf(reset), 6)}${C.reset}`;
  for (const [i, a] of accts.entries()) {
    const p = proxyByName.get(a.name);
    const active = up && a.name === _proxy.currentAccount;
    const cur = _keys && i === _sel;
    const nm = (a.name || '?').split('@')[0];
    // per-account OAuth usage first, then proxy's observed quota (epoch ms there,
    // ISO strings in the OAuth payload — untilOf() parses either)
    let p5 = a.usage?.fiveHourPercent;
    let p7 = a.usage?.weeklyPercent;
    const po = a.usage?.opusWeeklyPercent;
    if (p5 == null && p?.quota?.unified5h != null) p5 = Math.round(p.quota.unified5h * 100);
    if (p7 == null && p?.quota?.unified7d != null) p7 = Math.round(p.quota.unified7d * 100);
    const r5 = a.usage?.fiveHourResetsAt ?? p?.quota?.unified5hReset ?? null;
    const r7 = a.usage?.weeklyResetsAt ?? p?.quota?.unified7dReset ?? null;
    const mark = active ? `${C.green}▶${C.reset}` : ' ';
    // Rotation priority (lower = preferred; 0 is everyone's default, so only a
    // real preference is shown). `fleet use` pins by moving an account first.
    const pin = p?.priority ? ` ${C.mag}#${p.priority}${C.reset}` : '';
    const state = p?.disabled ? ` ${C.dim}off${C.reset}`
      : p?.rateLimitedUntil ? ` ${C.red}⏸throttled${C.reset}`
      : a.expired ? ` ${C.yellow}tok?${C.reset}`
      : '';
    // The cursor replaces the leading blank, so a selected row costs no extra
    // width — the box border stays put as the selection moves.
    const lead = cur ? `${C.cyan}❯${C.reset}` : ' ';
    const name = cur ? `${C.bold}${cell(nm, 12)}${C.reset}` : cell(nm, 12);
    const sub = subscriptionBadge(p);
    lines.push(`${lead} ${mark} ${name}  ${seg('5h', p5, r5)}  ${seg('wk', p7, r7)}  ${C.dim}opus${C.reset} ${bar(po, 9)}${sub ? ` ${sub}` : ''}${pin}${state}`);
  }
  const f = flashLine();
  if (f) lines.push(`  ${f}`);
  return lines;
}

// Plan badge + estimated renewal for one /teamclaude/status account: "20x ~D-12",
// or the billing status in red once it is anything but healthy. The renewal is
// an estimate (the profile carries only the subscription's creation date), hence
// the "~". Empty for accounts with no subscription data (API keys, backends).
export function subscriptionBadge(p, now = new Date()) {
  if (!p) return '';
  const w = p.tier?.weight;
  const tier = w === 20 || w === 5 ? `${w}x` : w === 1 ? 'Pro' : '';
  if (!isSubscriptionHealthy(p.subscriptionStatus)) return `${tier ? tier + ' ' : ''}${C.red}${p.subscriptionStatus}${C.reset}`;
  const d = daysUntil(nextRenewalEstimate(p.subscriptionCreatedAt, now), now);
  const renew = d == null ? '' : `${C.dim}~D-${d === 0 ? 'day' : d}${C.reset}`;
  return [tier, renew].filter(Boolean).join(' ');
}

function render(fill = false) {
  const rows = buildRows();
  const counts = rows.reduce((m, r) => ((m[r._disp] = (m[r._disp] || 0) + 1), m), {});
  const out = [];
  const title = ` CLAUDE FLEET ${C.dim}·${C.reset}${C.bold} ${rows.length} session(s) `;
  const time = `${C.dim}${new Date().toLocaleTimeString()}${C.reset} `;
  out.push(`${C.cyan}╭${'─'.repeat(W - 2)}╮${C.reset}`);
  out.push(`${C.cyan}│${C.bold}${C.cyan}${title}${' '.repeat(Math.max(1, W - 2 - vlen(title) - vlen(time)))}${time}${C.cyan}│${C.reset}`);
  const order = ['waiting', 'bg-wait', 'working', 'bg-run', 'idle', 'bg-idle', 'closed'];
  const summary = order.filter((s) => counts[s])
    .map((s) => `${META[s].icon} ${META[s].c}${counts[s]} ${s}${C.reset}`).join('  ') || `${C.dim}none${C.reset}`;
  out.push(`${C.cyan}│${C.reset}  ${summary}${' '.repeat(Math.max(0, W - 4 - vlen(summary)))}${C.cyan}│${C.reset}`);
  const usage = fleetUsageLine() || usageLine(_limits);
  out.push(`${C.cyan}│${C.reset}  ${usage}${' '.repeat(Math.max(0, W - 4 - vlen(usage)))}${C.cyan}│${C.reset}`);
  const codex = codexLine();
  if (codex) out.push(`${C.cyan}│${C.reset}  ${codex}${' '.repeat(Math.max(0, W - 4 - vlen(codex)))}${C.cyan}│${C.reset}`);
  for (const line of proxyLines()) {
    out.push(`${C.cyan}│${C.reset}  ${line}${' '.repeat(Math.max(0, W - 4 - vlen(line)))}${C.cyan}│${C.reset}`);
  }
  out.push(`${C.cyan}╰${'─'.repeat(W - 2)}╯${C.reset}`);
  const G = ' '; // column gutter
  out.push(C.dim + '  ' + [cell('ID', 9), cell('KIND', 4), cell('STATE', 10),
    cell('PROJECT / TASK', 28), cell('CTX', 6), cell('UP', 5), 'BOX'].join(G) + C.reset);
  out.push(C.dim + ' ' + '─'.repeat(W - 2) + C.reset);
  for (const r of rows) {
    const m = META[r._disp];
    const mark = r._disp === 'waiting' || r._disp === 'bg-wait' ? `${C.yellow}▸${C.reset}`
      : r._disp === 'working' || r._disp === 'bg-run' ? `${C.green}${SPINNER[_frame % SPINNER.length]}${C.reset}`
      : r.kind === 'bg' ? `${C.mag}⚡${C.reset}` : ' ';
    out.push(
      mark + ' ' + [
        cell(shortId(r.sessionId), 9),
        cell(r.kind === 'bg' ? `${C.mag}bg${C.reset}` : `${C.dim}fg${C.reset}`, 4),
        cell(`${m.icon} ${m.c}${r._disp}${C.reset}`, 10),
        cell(r.label, 28),
        cell(r.tok ? `${(r.tok.ctx >= 160000 ? C.red : r.tok.ctx >= 100000 ? C.yellow : C.dim)}${ktok(r.tok.ctx)}${C.reset}` : `${C.dim}·${C.reset}`, 6),
        cell(ageOf(r.startedAt), 5),
        (r.inbox ? `${C.yellow}✉${r.inbox}${C.reset}` : `${C.dim}·${C.reset}`),
      ].join(G),
    );
  }

  // ── ACTIVITY region ─────────────────────────────────────────────────────────
  // A live tail of the teamclaude proxy's per-request routing: which upstream call
  // was sent to which rotating Max account. Fed by fetchProxyActivity(), i.e. the
  // server's own in-memory activity ring over HTTP. Newest first, each line reads
  // as `HH:MM:SS  <METHOD> <path> → <account>`. Empty until traffic flows through
  // the proxy (or if the proxy is down / predates the endpoint).
  out.push('');
  const aLabel = ` ACTIVITY · proxy routing · ${_routing.length} recent `;
  out.push(`${C.cyan}${C.bold} ACTIVITY${C.reset}${C.dim} · proxy routing · ${_routing.length} recent ${'─'.repeat(Math.max(1, W - vlen(aLabel)))}${C.reset}`);
  if (!_routing.length) {
    out.push(`${C.dim}   · 아직 프록시 경유 요청 없음 — 트래픽이 흐르면 채워집니다${C.reset}`);
  } else {
    for (const ev of _routing) {
      // visible layout: ' '(1)+time(8)+'  '(2)+method+' '(1)+path+' → '(3)+account
      const avail = Math.max(8, W - 15 - ev.method.length - vlen(ev.account));
      const path = cell(ev.path, avail).trimEnd();   // truncate long paths; arrow hugs the path
      out.push(` ${C.dim}${ev.time}${C.reset}  ${C.bold}${ev.method}${C.reset} ${C.cyan}${path}${C.reset} ${C.dim}→${C.reset} ${C.green}${ev.account}${C.reset}`);
    }
  }

  // Footer pinned to the terminal's bottom row in watch (fill=true): pad the body
  // with blank lines so the hint sits at the last row instead of floating right
  // under the table. One-shot `ls` (fill=false) just prints body+footer as-is.
  const footer = [
    '',
    _keys
      ? `${C.dim} accounts: ${C.reset}${C.bold}↑/↓${C.reset}${C.dim} select  ${C.reset}${C.bold}Enter${C.reset}${C.dim} pin  ${C.reset}${C.bold}e${C.reset}${C.dim} on/off  ${C.reset}${C.bold}a${C.reset}${C.dim} auto  ${C.reset}${C.bold}r${C.reset}${C.dim} refresh  ·  send: fleet send <id> "msg"  ·  ${C.reset}${C.bold}q${C.reset}${C.dim} quit${C.reset}`
      : `${C.dim} ⚡=background(attach via 'claude agents')  ·  send: fleet send <id> "msg"  ·  spawn: fleet bg "task"  ·  acct: fleet use <a>  ·  Ctrl-C${C.reset}`,
  ];
  // Pin the footer to the bottom in watch (fill=true). Two ways this scrolls if we're
  // naive — both make the footer visibly creep upward every frame:
  //  · body TALLER than the viewport → writing >H lines scrolls the screen each redraw.
  //    Clamp the body (drop the oldest ACTIVITY tail) instead of overflowing.
  //  · writing the very LAST viewport row can trip auto-wrap on some terminals, which
  //    also scrolls. So target H-1 and leave the bottom row empty as a wrap guard.
  if (fill) {
    const H = (process.stdout.rows || 24) - 1;
    const bodyMax = Math.max(0, H - footer.length);
    if (out.length > bodyMax) out.length = bodyMax;   // overflow: truncate, never scroll
    else while (out.length < bodyMax) out.push('');   // underflow: grow to pin footer down
  }
  out.push(...footer);
  return out.map((l) => fitLine(l)).join('\n');
}

function matchRows(prefix) {
  const p = String(prefix).toLowerCase();
  return buildRows().filter((r) =>
    (r.sessionId || '').toLowerCase().startsWith(p) ||
    (r.label || '').toLowerCase().startsWith(p));
}

async function cmdLs() {
  try { gcStaleDirs(); } catch { /* never let housekeeping break a one-shot ls */ }
  refreshCodex();                                        // local file read, no network
  await Promise.all([refreshLimits(), refreshProxy()]);  // ls only reports; it never starts the server
  process.stdout.write(render() + '\n');
}
function cmdWatch() {
  // Use the alternate screen buffer: the dashboard stays pinned on one screen
  // and refreshes in place (no scrollback build-up). Restored on exit.
  const enter = '\x1b[?1049h\x1b[?25l';        // alt screen + hide cursor
  const leave = '\x1b[?25h\x1b[?1049l';        // show cursor + restore screen
  // Each frame: home the cursor, redraw, then clear anything left below.
  const draw = () => { _frame = (_frame + 1) % SPINNER.length; process.stdout.write('\x1b[H' + render(true) + '\x1b[0J'); };
  try { gcStaleDirs(); } catch { /* never let housekeeping break the dashboard */ }
  process.stdout.write(enter);
  refreshLimits().then(draw);                  // first usage fetch, then repaint
  // Boot (or adopt) the teamclaude proxy once at dashboard start; afterwards
  // only *observe* it, so a manual `teamclaude stop` isn't fought.
  ensureProxyServer().then((r) => { _proxy = r.status || null; draw(); });
  refreshProxy().then(draw);                    // seed quota bars + routing tail before the 5s tick
  refreshCodex();                               // codex snapshot is a sync file read — seed it inline
  draw();
  const t = setInterval(draw, 1000);
  const tu = setInterval(refreshLimits, 60000); // refresh account limits every 60s
  const tp = setInterval(() => { refreshCodex(); refreshProxy(); }, 5000); // proxy bars + codex snapshot every 5s
  const tg = setInterval(() => { try { gcStaleDirs(); } catch { /* best-effort */ } }, 6 * 3600 * 1000); // sweep stale dirs every 6h
  const quit = () => {
    clearInterval(t); clearInterval(tu); clearInterval(tp); clearInterval(tg);
    if (_keys) { try { process.stdin.setRawMode(false); } catch { /* already restored */ } process.stdin.pause(); }
    process.stdout.write(leave);
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('exit', () => process.stdout.write(leave));

  // ── arrow-key account control ──────────────────────────────────────────────
  // Same keys as the teamclaude TUI (↑/↓ select, Enter pin, e enable/disable),
  // so the two dashboards don't teach different muscle memory. Raw mode only
  // when stdin is a real terminal — piped into a pager or a CI log, watch stays
  // a read-only view instead of eating the input stream.
  if (!process.stdin.isTTY) return;
  _keys = true;
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  // One action at a time: each is an HTTP round-trip, and a second Enter before
  // the first returns would race two writers onto the same config.
  const act = async (action, label) => {
    if (_busy) return;
    const accts = proxyAccounts();
    const name = accts[_sel]?.name;
    if (action !== 'auto' && !name) { flash(`${C.dim}no account selected${C.reset}`); draw(); return; }
    _busy = true;
    flash(`${C.dim}⟳ ${label}…${C.reset}`, 30000);
    draw();
    const r = await applyAccountAction(action, name);
    _busy = false;
    flash(r.ok
      ? `${C.green}✓${C.reset} ${label}${r.applied === 'config' ? `  ${C.dim}(proxy down — saved to config)${C.reset}` : ''}`
      : `${C.red}✗${C.reset} ${label} — ${r.error || 'failed'}`);
    await refreshProxy();
    draw();
  };
  process.stdin.on('keypress', (str, key) => {
    if (!key) return;
    if (key.ctrl && key.name === 'c') return quit();
    const accts = proxyAccounts();
    const live = (_proxy?.accounts || []).find((x) => x.name === accts[_sel]?.name);
    const intent = accountKeyIntent(keyNameOf(str, key), { count: accts.length, sel: _sel, enabled: live ? !live.disabled : undefined });
    switch (intent.type) {
      case 'quit': return quit();
      case 'move': _sel = intent.sel; draw(); return;
      case 'refresh': refreshProxy().then(draw); refreshLimits().then(draw); return;
      case 'act': {
        const name = accts[_sel]?.name;
        const label = intent.action === 'pin' ? `pinned ${name} (first in priority order)`
          : intent.action === 'auto' ? 'priorities reset to 0 → auto rotation'
          : `${intent.action}d ${name}`;
        return void act(intent.action, label);
      }
      default: return;
    }
  });
}

const JAMO2SET = {
  'ㅏ': 'k', 'ㅓ': 'j', 'ㄴ': 's', 'ㄷ': 'e', 'ㅁ': 'a',
  'ㄱ': 'r', 'ㅂ': 'q', 'ㄸ': 'e', 'ㄲ': 'r', 'ㅃ': 'q',
};

// Korean IME mode delivers letter keys as jamo with no key.name; arrows and
// Enter are unaffected, so only the dashboard's letter bindings otherwise die.
export function keyNameOf(str, key) {
  return key?.name || JAMO2SET[str];
}

/**
 * Map a keypress to what the dashboard should do. Split out as a pure function
 * because the alternative — driving a real PTY — isn't testable here, and the
 * parts that actually break (wrap-around at the list edges, which way `e`
 * toggles, an empty account list) are all in this mapping.
 * `enabled` is the SELECTED account's live enabled flag; undefined means unknown,
 * which is treated as enabled (the proxy's own default) so `e` turns it off.
 * @param {string|undefined} name
 * @param {{ count?: number, sel?: number, enabled?: boolean }} [opts]
 */
export function accountKeyIntent(name, { count = 0, sel = 0, enabled } = {}) {
  const wrap = (i) => (count ? ((i % count) + count) % count : 0);
  switch (name) {
    case 'up': case 'k': return count ? { type: 'move', sel: wrap(sel - 1) } : { type: 'none' };
    case 'down': case 'j': return count ? { type: 'move', sel: wrap(sel + 1) } : { type: 'none' };
    case 'return': case 'enter': case 's': return count ? { type: 'act', action: 'pin' } : { type: 'none' };
    case 'e': return count ? { type: 'act', action: enabled === false ? 'enable' : 'disable' } : { type: 'none' };
    case 'a': return { type: 'act', action: 'auto' };   // clearing pins needs no selection
    case 'r': return { type: 'refresh' };
    case 'q': case 'escape': return { type: 'quit' };
    default: return { type: 'none' };
  }
}

function cmdSend(prefix, text) {
  if (!prefix || !text) { console.error('usage: fleet send <id|project> "<message>"'); process.exit(1); }
  const targets = matchRows(prefix).filter((r) => r._disp !== 'closed');
  if (!targets.length) { console.error(`no live session matches "${prefix}"`); process.exit(1); }
  if (targets.length > 1) {
    console.error(`"${prefix}" matches ${targets.length} sessions — be more specific:`);
    for (const t of targets) console.error(`  ${shortId(t.sessionId)}  ${t.kind}  ${t.label}`);
    process.exit(1);
  }
  const t = targets[0];
  pushInbox(t.sessionId, { from: 'control', text });
  const note = t.kind === 'bg'
    ? `delivered when it next runs its hook (background agent — for instant input use 'claude agents').`
    : `delivered on its next turn boundary.`;
  console.log(`→ queued for ${shortId(t.sessionId)} (${t.label}). ${note}`);
}

function cmdAll(text) {
  if (!text) { console.error('usage: fleet all "<message>"'); process.exit(1); }
  const live = buildRows().filter((r) => r._disp !== 'closed');
  for (const r of live) pushInbox(r.sessionId, { from: 'control', text });
  console.log(`→ broadcast queued to ${live.length} live session(s).`);
}

async function cmdBg(task, cwd) {
  if (!task) { console.error('usage: fleet bg "<task>" [cwd]'); process.exit(1); }
  const pr = await ensureProxyServer();
  if (pr.started) console.log(`⇄ teamclaude proxy started on :${teamclaudePort()}`);
  else if (pr.error && pr.error !== 'teamclaude not configured') console.log(`⇄ proxy unavailable: ${pr.error}`);
  console.log(`spawning background agent: "${task}"${cwd ? ` @ ${cwd}` : ''} …`);
  const r = spawnBackgroundAgent(task, cwd);
  if (r.error || r.status !== 0) { console.error(`failed: ${r.error || r.stderr || 'exit ' + r.status}`); process.exit(1); }
  console.log(`✓ started. ${(r.stdout || '').trim()}`);
  console.log(`  watch it with: fleet   (it will appear as a ⚡bg row)`);
}

// ── account selection ────────────────────────────────────────────────────────
// Pick / pin / toggle which Max account the teamclaude proxy routes through, right
// from fleet. A running proxy applies the change in place over its control plane —
// no restart, no downtime; a stopped one just gets its config edited (see
// applyAccountAction() in lib.js). Default verb for `fleet use <acct>` is PIN
// (move it first in the priority order): least destructive, keeps the rest as
// fallback. `auto` resets every priority to the default 0.
function reportApply(r, what) {
  if (!r.ok) { console.error(`✗ ${what} — ${r.error || 'failed'}`); process.exit(1); }
  console.log(`✓ ${what}`);
  if (r.applied === 'http') {
    const act = r.status?.currentAccount ? ` · active: ${r.status.currentAccount}` : '';
    console.log(`  proxy :${teamclaudePort()}에 즉시 적용됨 (재기동 없음)${act}`);
  } else {
    console.log('  프록시가 꺼져 있어 설정에만 기록 — 다음 기동 때 적용됩니다');
  }
}

async function cmdAccount(sub, arg) {
  const accounts = listProxyAccounts();
  if (!accounts.length) {
    console.error('teamclaude not configured (or no accounts). config: ~/.config/teamclaude.json');
    process.exit(1);
  }
  // fuzzy-resolve an account arg to a unique full name (exact / prefix on full email
  // or on the local-part), mirroring `fleet send`'s prefix UX.
  const resolve = (q) => {
    const s = String(q || '').toLowerCase();
    if (!s) return [];
    return accounts.filter((a) => {
      const n = a.name.toLowerCase(), lp = n.split('@')[0];
      return n === s || n.startsWith(s) || lp === s || lp.startsWith(s);
    });
  };

  // no sub → just list (read-only, never restarts)
  if (!sub) {
    await refreshProxy();
    const active = _proxy?.currentAccount;
    console.log(`teamclaude accounts (proxy :${teamclaudePort()}${_proxy ? '' : ' — down'}):`);
    const sorted = accounts.slice().sort((x, y) => (x.priority ?? 0) - (y.priority ?? 0));
    for (const a of sorted) {
      const mark = a.name === active ? '▶' : ' ';
      const pin = a.priority != null ? ` #${a.priority}` : '';
      const off = a.enabled ? '' : ' [disabled]';
      console.log(`  ${mark} ${a.name}${pin}${off}`);
    }
    console.log('');
    console.log('  pick interactively (↑/↓+Enter): fleet use');
    console.log('  pin as the account to use:      fleet use <acct>');
    console.log('  back to auto (use-or-lose):     fleet use auto');
    console.log('  take out / back into pool:      fleet disable|enable <acct>');
    return;
  }

  const verb0 = String(sub).toLowerCase();
  // `fleet use auto|clear|none` → drop every pin, pure use-or-lose rotation
  if (['auto', 'clear', 'none'].includes(verb0)) {
    const r = await applyAccountAction('auto');
    return reportApply(r, 'priorities reset to 0 → auto rotation');
  }

  // decide verb + target. `fleet use disable X` / `use enable X` take an explicit
  // arg (the top-level `teamclaude disable|enable X` is the documented spelling —
  // this is the shorthand that keeps working); anything else (`fleet use X`)
  // treats the token itself as the account to PIN.
  let verb = 'pin', target = sub;
  if (['disable', 'off', 'enable', 'on'].includes(verb0)) { verb = verb0; target = arg; }

  const m = resolve(target);
  if (!target || !m.length) { console.error(`no account matches "${target ?? ''}"`); process.exit(1); }
  if (m.length > 1) {
    console.error(`"${target}" matches ${m.length} accounts — be more specific:`);
    for (const x of m) console.error(`  ${x.name}`);
    process.exit(1);
  }
  const name = m[0].name;

  if (verb === 'pin') {
    const r = await applyAccountAction('pin', name);
    return reportApply(r, `pinned ${name} (first in priority order)`);
  }
  if (verb === 'disable' || verb === 'off') {
    const r = await applyAccountAction('disable', name);
    return reportApply(r, `disabled ${name} (out of rotation)`);
  }
  // enable / on
  const r = await applyAccountAction('enable', name);
  return reportApply(r, `enabled ${name} (back in rotation)`);
}

// ── interactive account picker ───────────────────────────────────────────────
// `fleet use` with no arg → a raw-mode picker: ↑/↓ move a cursor over the proxy
// accounts (+ an "auto" row), Enter PINS the highlighted account (moves it
// first in the priority order) live on the running proxy, q/Esc/Ctrl-C cancels.
// Kept OUT of the live `watch` monitor on purpose (watch is a passive alt-screen
// redraw loop; a blocking cursor would fight the 1s tick). Renders in the normal
// buffer (no alt-screen) so the ✓/✗ result survives in scrollback after exit.
async function cmdPick() {
  const accounts = listProxyAccounts();
  if (!accounts.length) {
    console.error('teamclaude not configured (or no accounts). config: ~/.config/teamclaude.json');
    process.exit(1);
  }
  // Non-interactive stdin (piped/redirected) can't drive a cursor → static list.
  if (!process.stdin.isTTY || !process.stdout.isTTY) return cmdAccount(undefined, undefined);

  await refreshProxy();
  const active = _proxy?.currentAccount;
  const rows = accounts.slice()
    .sort((x, y) => (x.priority ?? 0) - (y.priority ?? 0) || x.name.localeCompare(y.name))
    .map((a) => ({ kind: 'acct', a }));
  rows.push({ kind: 'auto' });                         // last row = clear pins → rotation
  let sel = rows.findIndex((r) => r.kind === 'acct' && r.a.name === active);
  if (sel < 0) sel = 0;

  const title = `⇄ teamclaude 계정 선택  (proxy :${teamclaudePort()}${_proxy ? '' : ' — down'})`;
  const hint = '↑/↓ 이동 · Enter 적용(핀) · q/Esc 취소';
  let drawn = 0;
  const frame = () => {
    const out = [`${C.cyan}${title}${C.reset}`];
    rows.forEach((r, i) => {
      const cur = i === sel;
      const arrow = cur ? `${C.cyan}❯${C.reset} ` : '  ';
      let label;
      if (r.kind === 'auto') {
        label = `${C.dim}⟳${C.reset} auto (use-or-lose 로테이션 · 핀 해제)`;
      } else {
        const a = r.a;
        const mark = a.name === active ? `${C.green}▶${C.reset}` : ' ';
        const pin = a.priority != null ? ` ${C.mag}#${a.priority}${C.reset}` : '';
        const off = a.enabled ? '' : ` ${C.dim}[disabled]${C.reset}`;
        label = `${mark} ${a.name}${pin}${off}`;
      }
      out.push(cur ? `${arrow}${C.bold}${label}${C.reset}` : `${arrow}${label}`);
    });
    out.push(`${C.dim}${hint}${C.reset}`);
    let s = drawn ? `\x1b[${drawn}A` : '';             // rewind to top of prior block
    s += out.map((l) => `\r\x1b[K${l}`).join('\n') + '\n';
    process.stdout.write(s);
    drawn = out.length;
  };
  frame();

  await new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const cleanup = () => {
      process.stdin.removeListener('keypress', onKey);
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      process.stdin.pause();
    };
    const onKey = async (str, key) => {
      if (!key) return;
      const n = keyNameOf(str, key);
      if ((key.ctrl && n === 'c') || n === 'escape' || n === 'q') {
        cleanup();
        process.stdout.write(`${C.dim}취소됨 — 변경 없음.${C.reset}\n`);
        resolve();
        return;
      }
      if (n === 'up' || n === 'k') { sel = (sel - 1 + rows.length) % rows.length; frame(); return; }
      if (n === 'down' || n === 'j') { sel = (sel + 1) % rows.length; frame(); return; }
      if (n === 'return' || n === 'enter') {
        cleanup();
        const r = rows[sel];
        process.stdout.write(`${C.dim}⟳ 적용 중…${C.reset}\n`);
        let res, what;
        if (r.kind === 'auto') {
          res = await applyAccountAction('auto');
          what = 'priorities reset to 0 → auto rotation';
        } else {
          const name = r.a.name;
          res = await applyAccountAction('pin', name);
          what = `pinned ${name} (first in priority order)`;
        }
        reportApply(res, what);                        // exits 1 on failure; logs ✓ on success
        resolve();
      }
    };
    process.stdin.on('keypress', onKey);
  });
}

function cmdClean() {
  const removed = gcStaleDirs();
  console.log(`cleaned ${removed} closed session dir(s) (gone from registry & >2h old).`);
}

// Entry point used by src/index.js's CLI dispatcher (dynamic import — see the
// `watch`/`ls`/`send`/... cases there). Does nothing at import time; only this
// function has side effects. `account`/`accounts` are intentionally NOT wired
// here — teamclaude's own `accounts`/`disable`/`enable`/`priority` commands own
// that namespace now. `use`/`pick` still work: they call cmdAccount/cmdPick
// directly, reusing the same proxy-account-selection helpers.
export async function fleetMain(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case 'watch':
      cmdWatch();
      break;
    case 'ls': case 'list':
      await cmdLs();
      break;
    case 'send':
      cmdSend(rest[0], rest.slice(1).join(' '));
      break;
    case 'all': case 'broadcast':
      cmdAll(rest.join(' '));
      break;
    case 'bg': case 'spawn':
      await cmdBg(rest[0], rest[1]);
      break;
    // bare `fleet use` / `fleet pick` → interactive arrow-key picker; `fleet use <acct>` → direct pin.
    case 'use':
      rest[0] ? await cmdAccount(rest[0], rest[1]) : await cmdPick();
      break;
    case 'pick':
      await cmdPick();
      break;
    case 'clean':
      cmdClean();
      break;
    default:
      console.error(`unknown command: ${cmd}\n  fleet [watch|ls|send|all|bg|use|pick|clean]`);
      process.exit(1);
  }
}
