// fleet/lib.mjs — shared helpers for the Claude fleet control plane.
// Pure Node, no deps. Safe to import from hooks (must never throw upward).
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import {
  mkdirSync, readFileSync, writeFileSync, renameSync,
  readdirSync, existsSync, appendFileSync, statSync,
  openSync, readSync, closeSync, unlinkSync,
} from 'node:fs';

export const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const FLEET_ROOT = join(CONFIG_DIR, 'fleet');
// teamclaude `--log-to` sink: one .log per proxied request (see readProxyRouting).
export const PROXY_LOG_DIR = join(FLEET_ROOT, 'proxy-logs');

export function ensureDir(p) { mkdirSync(p, { recursive: true }); }
export function instanceDir(id) { return join(FLEET_ROOT, id); }
export function statusPath(id) { return join(instanceDir(id), 'status.json'); }
export function inboxPath(id) { return join(instanceDir(id), 'inbox.jsonl'); }

export function readJSON(p, fallback = null) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; }
}

// Atomic write: write tmp then rename, so the TUI never reads a half-written file.
export function writeJSONAtomic(p, obj) {
  ensureDir(dirname(p));
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, p);
}

export function nowISO() { return new Date().toISOString(); }
export function shortId(id) { return (id || '').slice(0, 8); }
export function labelFromCwd(cwd) { return cwd ? basename(cwd) || cwd : '?'; }

// Is a process still alive? signal 0 = existence check.
// On Windows, EPERM also means "exists but no permission".
export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

export function listInstances() {
  if (!existsSync(FLEET_ROOT)) return [];
  return readdirSync(FLEET_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => readJSON(statusPath(d.name)))
    .filter(Boolean);
}

// Merge a partial status update onto whatever is on disk for this instance.
export function updateStatus(id, patch) {
  const prev = readJSON(statusPath(id), {}) || {};
  const next = { ...prev, ...patch, id, updated_at: nowISO() };
  // Backfill started_at on first sighting so uptime works even for sessions
  // that were already running before the fleet hook was installed.
  if (!next.started_at) next.started_at = next.updated_at;
  writeJSONAtomic(statusPath(id), next);
  return next;
}

// --- inbox (control plane -> instance) ---
export function pushInbox(id, msg) {
  ensureDir(instanceDir(id));
  const line = JSON.stringify({ ts: nowISO(), read: false, ...msg });
  appendFileSync(inboxPath(id), line + '\n');
}

// Return unread messages and mark every message read (single consumption).
export function drainInbox(id) {
  const p = inboxPath(id);
  if (!existsSync(p)) return [];
  const msgs = readFileSync(p, 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  const unread = msgs.filter((m) => !m.read);
  if (unread.length) {
    const rewritten = msgs.map((m) => JSON.stringify({ ...m, read: true })).join('\n') + '\n';
    writeFileSync(p, rewritten);
  }
  return unread;
}

export function unreadCount(id) {
  const p = inboxPath(id);
  if (!existsSync(p)) return 0;
  let n = 0;
  for (const l of readFileSync(p, 'utf8').split('\n')) {
    if (!l) continue;
    try { if (!JSON.parse(l).read) n++; } catch { /* ignore */ }
  }
  return n;
}

// --- official background-agent registry (`claude agents --json`) ---
// This is the authoritative liveness/pid/status source for ALL claude sessions
// (interactive foreground AND background agents), independent of our hook.
const CLAUDE_BIN = process.env.CLAUDE_BIN || (process.platform === 'win32' ? 'claude.exe' : 'claude');
let _agentsCache = { t: -1e12, data: [] };
export function listAgents(maxAgeMs = 2500) {
  if (Date.now() - _agentsCache.t < maxAgeMs) return _agentsCache.data;
  let data = [];
  try {
    const r = spawnSync(CLAUDE_BIN, ['agents', '--json'], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
    });
    if (r.status === 0 && r.stdout) data = JSON.parse(r.stdout);
  } catch { data = _agentsCache.data; /* keep last good on failure */ }
  _agentsCache = { t: Date.now(), data };
  return data;
}

// --- per-session token usage (from the transcript JSONL) ---
// Claude Code writes each session to ~/.claude/projects/<encoded-cwd>/<id>.jsonl.
// The transcript has per-message `usage`; the LAST assistant message tells us how
// full the context window currently is. NOTE: account-level remaining quota
// (the 5h/weekly rate limit) is NOT in any file — only `/status` shows it.
const PROJECTS_ROOT = join(CONFIG_DIR, 'projects');
const _txPath = new Map();          // sessionId -> transcript path (or null)
function findTranscript(id) {
  if (_txPath.has(id)) {
    const p = _txPath.get(id);
    if (p && existsSync(p)) return p;
  }
  if (!existsSync(PROJECTS_ROOT)) return null;
  for (const d of readdirSync(PROJECTS_ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = join(PROJECTS_ROOT, d.name, `${id}.jsonl`);
    if (existsSync(p)) { _txPath.set(id, p); return p; }
  }
  _txPath.set(id, null);
  return null;
}
// Max context window for a model id (the 1M-context variants carry "[1m]").
function maxCtxFor(model) {
  if (model && /\[1m\]|1m|1000000/i.test(model)) return 1_000_000;
  return 200_000;
}
const _txCache = new Map();         // path -> { mtime, stats }
export function tokenStats(id) {
  const p = findTranscript(id);
  if (!p) return null;
  let mtime;
  try { mtime = statSync(p).mtimeMs; } catch { return null; }
  const hit = _txCache.get(p);
  if (hit && hit.mtime === mtime) return hit.stats;
  let ctx = 0, out = 0, model = '';
  try {
    const lines = readFileSync(p, 'utf8').split('\n');
    for (const l of lines) {
      if (!l || l.indexOf('"usage"') === -1) continue;
      let o; try { o = JSON.parse(l); } catch { continue; }
      const u = o.message && o.message.usage;
      if (!u) continue;
      out += u.output_tokens || 0;
      // last assistant message wins for the live context-window size
      ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (o.message.model) model = o.message.model;
    }
  } catch { return null; }
  const stats = { ctx, out, model, max: maxCtxFor(model), pct: 0 };
  stats.pct = stats.max ? Math.round((ctx / stats.max) * 100) : 0;
  _txCache.set(p, { mtime, stats });
  return stats;
}

// --- account-level rate limits (5h / weekly quota) ---
// Unlike per-session tokens, the rate limit is account-wide and lives ONLY in
// Anthropic's OAuth usage API (no local file holds the live number). We call the
// same endpoint Claude Code/OMC use, then cache so the 1s watch loop never
// hammers it. On any failure we fall back to OMC's HUD cache (may be stale).
const CREDS_PATH = join(CONFIG_DIR, '.credentials.json');
const FLEET_USAGE_CACHE = join(FLEET_ROOT, '.usage-cache.json');
const OMC_USAGE_CACHE = join(CONFIG_DIR, 'plugins', 'oh-my-claudecode', '.usage-cache-anthropic.json');
const USAGE_POLL_MS = 60_000;       // rate limits move slowly; 1/min is plenty

function readOAuthToken() {
  const c = readJSON(CREDS_PATH);
  if (!c) return null;
  const o = c.claudeAiOauth || c;
  if (!o.accessToken) return null;
  return { token: o.accessToken, expiresAt: o.expiresAt, plan: o.subscriptionType };
}

// Normalize the raw /api/oauth/usage payload to the few fields we display.
function parseUsage(r) {
  if (!r) return null;
  const pct = (x) => (x == null ? null : Math.max(0, Math.min(100, Math.round(x))));
  const out = {
    fiveHourPercent: pct(r.five_hour?.utilization),
    fiveHourResetsAt: r.five_hour?.resets_at || null,
    weeklyPercent: pct(r.seven_day?.utilization),
    weeklyResetsAt: r.seven_day?.resets_at || null,
    opusWeeklyPercent: pct(r.seven_day_opus?.utilization),
    opusWeeklyResetsAt: r.seven_day_opus?.resets_at || null,
    sonnetWeeklyPercent: pct(r.seven_day_sonnet?.utilization),
  };
  return Object.values(out).some((v) => v != null) ? out : null;
}

function fetchUsageOnce(token) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/api/oauth/usage', method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
      }, timeout: 8000,
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(parseUsage(JSON.parse(d))); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// Best-effort: serve fresh fleet cache, else fetch live, else fall back to any
// cache (fleet's own, then OMC's). Always resolves to { data, stale } | null.
export async function getUsageLimits() {
  const fleetCache = readJSON(FLEET_USAGE_CACHE);
  if (fleetCache?.data && Date.now() - (fleetCache.timestamp || 0) < USAGE_POLL_MS) {
    return { data: fleetCache.data, stale: false };
  }
  const cred = readOAuthToken();
  const expired = cred?.expiresAt != null && cred.expiresAt <= Date.now();
  if (cred && !expired) {
    const data = await fetchUsageOnce(cred.token);
    if (data) {
      try { writeJSONAtomic(FLEET_USAGE_CACHE, { timestamp: Date.now(), data }); } catch { /* */ }
      return { data, stale: false };
    }
  }
  // live fetch unavailable → newest cache we can find, flagged stale
  const omc = readJSON(OMC_USAGE_CACHE);
  const candidates = [fleetCache, omc].filter((c) => c?.data);
  if (!candidates.length) return null;
  const best = candidates.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];
  return { data: best.data, stale: true, ageMs: Date.now() - (best.timestamp || 0) };
}

// --- teamclaude multi-account proxy (optional integration) ---
// fleet ensures the proxy is up so sessions launched via `teamclaude run` can
// rotate across accounts. Port comes from teamclaude's own config; liveness is
// probed via its credential-free /teamclaude/status endpoint. Everything here
// is best-effort: fleet works fine when teamclaude isn't installed.
const TEAMCLAUDE_CONFIG = process.env.TEAMCLAUDE_CONFIG ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'teamclaude.json');

export function teamclaudePort() {
  return readJSON(TEAMCLAUDE_CONFIG)?.proxy?.port || 3456;
}

// Resolves to the status JSON ({ currentAccount, accounts: [...] }) or null.
// The accounts-array shape check keeps a foreign listener on the port from
// being mistaken for our proxy.
export function fetchProxyStatus(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({
      host: 'localhost', port: teamclaudePort(),
      path: '/teamclaude/status', timeout: timeoutMs,
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          const j = JSON.parse(d);
          resolve(Array.isArray(j.accounts) ? j : null);
        } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// Start `teamclaude server` detached unless one already answers. Only called
// from explicit entry points (dashboard start, bg spawn) — never from a poll
// loop, so a deliberate `teamclaude stop` isn't fought.
export async function ensureProxyServer() {
  if (!existsSync(TEAMCLAUDE_CONFIG)) return { running: false, started: false, error: 'teamclaude not configured' };
  const before = await fetchProxyStatus();
  if (before) return { running: true, started: false, status: before };
  const logPath = join(FLEET_ROOT, 'teamclaude-server.log');
  ensureDir(PROXY_LOG_DIR);                        // --log-to sink for the routing tail
  try {
    // shell:true passes the redirect line verbatim (cmd /d /s /c … on Windows,
    // sh -c … elsewhere). An args-array spawn would backslash-escape the inner
    // quotes, which cmd does not understand — the server then silently never starts.
    // --log-to writes one file per proxied request (gated on logDir only, not TTY),
    // which readProxyRouting() tails for the ACTIVITY region.
    spawn(`teamclaude server --log-to "${PROXY_LOG_DIR}" > "${logPath}" 2>&1`,
      { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (e) {
    return { running: false, started: false, error: e.message };
  }
  for (let i = 0; i < 12; i++) {                 // allow ~6s for first boot
    await new Promise((r) => setTimeout(r, 500));
    const status = await fetchProxyStatus();
    if (status) return { running: true, started: true, status };
  }
  return { running: false, started: false, error: `no answer on :${teamclaudePort()} (see ${logPath})` };
}

// --- account SELECTION on the fleet-managed (headless) proxy ---
// The proxy fleet spawns is detached (no TTY) → it has NO interactive TUI, so the
// only in-server path that hot-applies config edits (the TUI 'R' → syncAccountsFromDisk)
// is unreachable, and teamclaude exposes no HTTP mutation endpoint. Therefore a
// `priority`/`enabled` change only takes effect after a server RESTART. We make that
// restart atomic (see applyProxyAccountChange) so a session that itself routes through
// :3456 never straddles the downtime across a model turn.

// Write teamclaude's config in ITS on-disk format (2-space JSON + trailing newline,
// mode 0600), atomically (tmp+rename) so a reader never sees a half-written file.
function writeTeamclaudeConfig(cfg) {
  const tmp = `${TEAMCLAUDE_CONFIG}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, TEAMCLAUDE_CONFIG);
}

// Config-derived account list for selection UIs: name + rotation flags. Usage bars
// come separately from getProxyAccountsUsage()/fetchProxyStatus().
export function listProxyAccounts() {
  const cfg = readJSON(TEAMCLAUDE_CONFIG);
  const accts = Array.isArray(cfg?.accounts) ? cfg.accounts : [];
  return accts.map((a) => ({
    name: a.name,
    enabled: a.enabled !== false,
    priority: Number.isFinite(a.priority) ? Math.floor(a.priority) : null,
  }));
}

// Targeted stop: `teamclaude stop` signals ONLY the server pid recorded in
// teamclaude.server.json — never a broad node sweep (protects this very process).
// Then poll /status until the port stops answering, so a relaunch can't collide
// with the still-dying server. Returns { wasUp, released }.
async function stopProxyAndWaitReleased() {
  if (!(await fetchProxyStatus(600))) return { wasUp: false, released: true };
  try {
    // shell:true → `teamclaude` resolves via PATH (the .cmd shim on Windows).
    spawnSync('teamclaude stop', { shell: true, encoding: 'utf8', timeout: 15000, windowsHide: true });
  } catch { /* fall through to the poll; maybe it died anyway */ }
  for (let i = 0; i < 25; i++) {                 // ~5s for a clean port release
    await new Promise((r) => setTimeout(r, 200));
    if (!(await fetchProxyStatus(600))) return { wasUp: true, released: true };
  }
  return { wasUp: true, released: false };
}

// Apply an account-selection edit to the headless proxy, atomically:
//   stop → confirm port released → (server now down, so NO token-refresh writer to
//   race) read-modify-write config → detached relaunch (inherits --log-to) → confirm
//   listening. `mutate(accounts)` edits the accounts array in place (pin/auto/toggle).
// Token fields are never touched here → teamclaude's rotating refresh token stays
// intact (READ-ONLY contract). Returns { ok, relaunched, wasUp, status, error }.
export async function applyProxyAccountChange(mutate) {
  if (!existsSync(TEAMCLAUDE_CONFIG)) return { ok: false, error: 'teamclaude not configured' };
  const { wasUp, released } = await stopProxyAndWaitReleased();
  if (wasUp && !released) {
    return { ok: false, error: `proxy on :${teamclaudePort()} would not stop — config left unchanged` };
  }
  const cfg = readJSON(TEAMCLAUDE_CONFIG);
  if (!cfg || !Array.isArray(cfg.accounts)) return { ok: false, error: 'teamclaude config unreadable' };
  try { mutate(cfg.accounts); } catch (e) { return { ok: false, error: `mutate failed: ${e.message}` }; }
  try { writeTeamclaudeConfig(cfg); } catch (e) { return { ok: false, error: `config write failed: ${e.message}` }; }
  const r = await ensureProxyServer();           // detached relaunch (+ poll listening)
  return { ok: !!r.running, relaunched: !!r.started, wasUp, status: r.status || null, error: r.error };
}

// Per-account usage via each account's OWN OAuth token, straight from the same
// /api/oauth/usage endpoint the header uses — independent of whether any traffic
// has flowed through the proxy (proxy /teamclaude/status quota stays "—" until a
// request warms each account; this fills it in immediately).
//
// READ-ONLY on teamclaude's tokens: we never refresh/rotate them here. teamclaude
// owns token lifecycle; an independent refresh could rotate the refresh token out
// from under its stored copy and break the account. An expired access token just
// yields usage:null (shown as `tok?`) until teamclaude refreshes it.
let _acctUsageCache = { t: -1e12, data: [] };
export async function getProxyAccountsUsage(maxAgeMs = 60_000) {
  if (Date.now() - _acctUsageCache.t < maxAgeMs) return _acctUsageCache.data;
  const cfg = readJSON(TEAMCLAUDE_CONFIG);
  const accounts = Array.isArray(cfg?.accounts) ? cfg.accounts : [];
  const data = await Promise.all(accounts.map(async (a) => {
    // expiresAt is ms in teamclaude config, but tolerate a seconds value too.
    const expMs = a.expiresAt == null ? null : (a.expiresAt < 1e12 ? a.expiresAt * 1000 : a.expiresAt);
    const expired = expMs != null && expMs <= Date.now();
    let usage = null;
    if (a.accessToken && a.type === 'oauth' && !expired) {
      usage = await fetchUsageOnce(a.accessToken);   // null on any failure
    }
    return { name: a.name, type: a.type, usage, expired };
  }));
  _acctUsageCache = { t: Date.now(), data };
  return data;
}

// Read just the first bytes of a file (the REQUEST section sits at the very top),
// so we never pull heavy request/response bodies into memory to parse a header.
function readLogHead(p, bytes = 2048) {
  let fd;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.alloc(bytes);
    const read = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* noop */ } } }
}

// Tail the teamclaude `--log-to` sink into per-request routing events for the
// ACTIVITY region. Each proxied attempt writes one `YYYYMMDD_HHMMSS.mmm_NNNNN.log`
// whose first section is `=== REQUEST (account: <email>, retry: <n>) ===` followed
// by a `<METHOD> <upstreamUrl>` line. Returns newest-first
// [{ time:'HH:MM:SS', method, path, account }]. Prunes the sink to the newest
// KEEP_LOGS so heavy bodies can't accumulate. Purely READ-ONLY on teamclaude.
const KEEP_LOGS = 40;
export function readProxyRouting(n = 12) {
  let files;
  try {
    files = readdirSync(PROXY_LOG_DIR).filter((f) => f.endsWith('.log'));
  } catch { return []; }                        // dir absent → no traffic yet
  files.sort();                                  // zero-padded ts ⇒ lexical == chronological
  if (files.length > KEEP_LOGS) {                // prune oldest, keep the sink bounded
    for (const f of files.slice(0, files.length - KEEP_LOGS)) {
      try { unlinkSync(join(PROXY_LOG_DIR, f)); } catch { /* raced/locked */ }
    }
    files = files.slice(files.length - KEEP_LOGS);
  }
  const out = [];
  // Newest-first over the WHOLE window (not a pre-sliced tail): count_tokens
  // preflight calls dominate — one per message roundtrip — and would bury the
  // /v1/messages inference the user actually watches. Skipping them here fills
  // the region with n REAL routing events. One-line revert: delete the
  // `path.includes('/count_tokens')` guard below.
  for (const fn of files.slice().reverse()) {    // all files, newest first
    if (out.length >= n) break;
    const head = readLogHead(join(PROXY_LOG_DIR, fn));
    if (!head) continue;
    const lines = head.split('\n');
    let hIdx = -1, account = '';
    for (let i = 0; i < lines.length; i++) {     // keep LAST header (final routed account on retries)
      const m = lines[i].match(/^=== REQUEST \(account: (.+?),/);
      if (m) { hIdx = i; account = m[1]; }
    }
    if (hIdx < 0) continue;
    const reqLine = (lines[hIdx + 1] || '').trim();
    const sp = reqLine.indexOf(' ');
    const method = sp > 0 ? reqLine.slice(0, sp) : reqLine;
    const url = sp > 0 ? reqLine.slice(sp + 1) : '';
    let path = url;
    try { const u = new URL(url); path = u.pathname + u.search; }
    catch { path = url.replace(/^https?:\/\/[^/]+/, '') || url; }
    if (path.includes('/count_tokens')) continue; // preflight noise → skip
    const time = `${fn.slice(9, 11)}:${fn.slice(11, 13)}:${fn.slice(13, 15)}`;
    out.push({ time, method, path, account });
  }
  return out;
}

// Spawn a NEW background agent via the official `claude --bg`. Returns immediately.
// shell:false + arg array => the task string can't break out into the shell.
export function spawnBackgroundAgent(task, cwd) {
  const r = spawnSync(CLAUDE_BIN, ['--bg', task], {
    cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error?.message };
}
