// fleet/lib.mjs — shared helpers for the Claude fleet control plane.
// Pure Node, no deps. Safe to import from hooks (must never throw upward).
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  mkdirSync, readFileSync, writeFileSync, renameSync, rmSync,
  readdirSync, existsSync, appendFileSync, statSync,
  openSync, readSync, closeSync,
} from 'node:fs';

export const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const FLEET_ROOT = join(CONFIG_DIR, 'fleet');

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

// Delete stale session dirs under FLEET_ROOT: gone from the live agent registry
// AND untouched for over maxAgeMs. Shared by `fleet clean` (on demand) and the
// periodic background sweep in watch/ls — without it FLEET_ROOT (one dir per
// session, forever) makes listInstances()'s readdir+readJSON sweep grow unbounded.
// Never throws: a GC pass is best-effort housekeeping, not correctness-critical.
export function gcStaleDirs(maxAgeMs = 2 * 3600 * 1000) {
  let removed = 0;
  try {
    const live = new Set(listAgents().map((a) => a.sessionId));
    for (const i of listInstances()) {
      const closed = !live.has(i.session_id);
      const old = (Date.now() - new Date(i.updated_at || 0).getTime()) > maxAgeMs;
      if (closed && old) {
        try { rmSync(instanceDir(i.session_id), { recursive: true, force: true }); removed++; }
        catch { /* raced/locked */ }
      }
    }
  } catch { /* best-effort */ }
  return removed;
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
const _txCache = new Map();         // path -> { mtime, stats }
const TAIL_BYTES = 256 * 1024;      // transcripts can run tens of MB; only the tail matters

// Read the last `maxBytes` of a file as text. When the read doesn't start at
// byte 0 the leading line is partial (we landed mid-line) and is dropped.
function readTail(p, size, maxBytes) {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  if (len <= 0) return '';
  let fd;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return text;
  } catch { return ''; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* noop */ } } }
}

// Scan newest-to-oldest for the last assistant message carrying `usage` and
// return its context-window size (input + cache tokens). null = none found.
function scanCtxFromEnd(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || l.indexOf('"usage"') === -1) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const u = o.message && o.message.usage;
    if (!u) continue;
    return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  }
  return null;
}

export function tokenStats(id) {
  const p = findTranscript(id);
  if (!p) return null;
  let size, mtime;
  try { const st = statSync(p); size = st.size; mtime = st.mtimeMs; } catch { return null; }
  const hit = _txCache.get(p);
  if (hit && hit.mtime === mtime) return hit.stats;
  let ctx = scanCtxFromEnd(readTail(p, size, TAIL_BYTES));
  if (ctx == null) {
    // Tail window had no usage line (rare) — fall back to one full read; the
    // mtime cache above means this can't repeat on an unchanged file.
    let full;
    try { full = readFileSync(p, 'utf8'); } catch { return null; }
    ctx = scanCtxFromEnd(full) || 0;
  }
  const stats = { ctx };
  _txCache.set(p, { mtime, stats });
  return stats;
}

// --- Codex (OpenAI) rate limits ---
// Codex has no "get my quota" endpoint, and unlike Anthropic there is no OAuth
// usage API to call either: the numbers only ride along with real inference, as
// a `token_count` event carrying `rate_limits` inside the session rollout. So
// the freshest figure available offline is the last such event in the newest
// rollout — a SNAPSHOT from whenever codex last ran, NOT live state. The parsed
// result carries `observedAt` so the caller can show its age; a bare percentage
// would read as current when it can be days stale.
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
const CODEX_SESSIONS = join(CODEX_HOME, 'sessions');

// Scan newest-to-oldest for the last rate_limits payload and normalize it.
// Exported for tests: pure string in, plain object out (no ~/.codex needed).
export function parseCodexRateLimits(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || l.indexOf('"rate_limits"') === -1) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const rl = o.payload && o.payload.rate_limits;
    if (!rl) continue;
    // `resets_at` is epoch SECONDS here, while the Anthropic side of this
    // dashboard deals in ISO strings and teamclaude quota in epoch MILLIseconds.
    // Normalize on the way out or every consumer renders 1970 — the same unit
    // trap `normalizeExpiresAt` exists for upstream.
    const win = (w) => (w && w.used_percent != null) ? {
      percent: w.used_percent,
      windowMinutes: w.window_minutes ?? null,
      resetsAt: w.resets_at ? w.resets_at * 1000 : null,
    } : null;
    const primary = win(rl.primary), secondary = win(rl.secondary);
    if (!primary && !secondary) continue;        // block present but no window measured
    return {
      primary, secondary,
      planType: rl.plan_type || null,
      credits: rl.credits || null,
      reachedType: rl.rate_limit_reached_type || null,
      observedAt: o.timestamp ? new Date(o.timestamp).getTime() : null,
    };
  }
  return null;
}

// sessions/YYYY/MM/DD/rollout-<iso>-<uuid>.jsonl — the tree gains a directory
// per day forever, so descend newest-name-first (zero-padded names sort
// chronologically) and stop at the first day holding a rollout, rather than
// walking the whole history every tick.
function newestCodexRollout() {
  const dirsDesc = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
    } catch { return []; }
  };
  for (const y of dirsDesc(CODEX_SESSIONS)) {
    for (const m of dirsDesc(join(CODEX_SESSIONS, y))) {
      for (const d of dirsDesc(join(CODEX_SESSIONS, y, m))) {
        const dir = join(CODEX_SESSIONS, y, m, d);
        let names;
        try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
        // Within a day the newest NAME is not the newest WRITE — a session opened
        // in the morning keeps appending past one opened at noon — so use mtime.
        let best = null;
        for (const f of names) {
          const p = join(dir, f);
          try {
            const st = statSync(p);
            if (!best || st.mtimeMs > best.mtime) best = { path: p, mtime: st.mtimeMs, size: st.size };
          } catch { /* vanished mid-scan */ }
        }
        if (best) return best;
      }
    }
  }
  return null;
}

const _codexCache = { path: null, mtime: -1, value: null };

// Newest on-disk codex quota snapshot, or null when codex has never run here.
// mtime-cached, so the watch loop re-parses only after an actual codex turn.
export function getCodexUsage() {
  const f = newestCodexRollout();
  if (!f) return null;
  if (_codexCache.path === f.path && _codexCache.mtime === f.mtime) return _codexCache.value;
  let v = parseCodexRateLimits(readTail(f.path, f.size, TAIL_BYTES));
  if (!v && f.size > TAIL_BYTES) {
    // Tail window held no rate_limits (very long session) — pay one full read;
    // the mtime cache means this can't repeat on an unchanged file.
    try { v = parseCodexRateLimits(readFileSync(f.path, 'utf8')); } catch { /* keep null */ }
  }
  _codexCache.path = f.path; _codexCache.mtime = f.mtime; _codexCache.value = v;
  return v;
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

const TEAMCLAUDE_CLI = fileURLToPath(new URL('../index.js', import.meta.url));

export function teamclaudePort() {
  return readJSON(TEAMCLAUDE_CONFIG)?.proxy?.port || 3456;
}

// The operator key rides on every call when the config has one: a proxy with
// proxy.trustLoopback:false gates even localhost callers.
function proxyHeaders(extra = {}) {
  const key = readJSON(TEAMCLAUDE_CONFIG)?.proxy?.apiKey;
  return key ? { ...extra, 'x-api-key': key } : extra;
}

// Resolves to the status JSON ({ currentAccount, accounts: [...] }) or null.
// The accounts-array shape check keeps a foreign listener on the port from
// being mistaken for our proxy.
export function fetchProxyStatus(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({
      host: '127.0.0.1', port: teamclaudePort(), headers: proxyHeaders(),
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

// Recent proxy routing straight from the server's in-memory activity ring
// (GET /teamclaude/activity), replacing the old parse of the `--log-to` sink.
// Returns newest-first [{ time:'HH:MM:SS', method, path, account }] — the same
// shape the ACTIVITY region renders. Empty on any failure, including a 404 from
// a teamclaude older than the endpoint: no log-parsing fallback, so a stale
// server shows an empty region rather than silently different data.
export function fetchProxyActivity(n = 12, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get({
      host: '127.0.0.1', port: teamclaudePort(), headers: proxyHeaders(),
      path: '/teamclaude/activity', timeout: timeoutMs,
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve([]);
        let events;
        try { events = JSON.parse(d).events; } catch { return resolve([]); }
        if (!Array.isArray(events)) return resolve([]);
        const out = [];
        for (const e of events) {                    // already newest-first
          if (out.length >= n) break;
          if (!e?.account) continue;                 // never routed (rejected before pick)
          const path = String(e.path || '');
          // count_tokens preflights dominate — one per message roundtrip — and
          // would bury the /v1/messages inference the user actually watches.
          if (path.includes('/count_tokens')) continue;
          const t = new Date(e.ts);
          const time = Number.isNaN(t.getTime()) ? '--:--:--' : t.toTimeString().slice(0, 8);
          out.push({ time, method: e.method || '?', path, account: e.account });
        }
        resolve(out);
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

// POST one account control to the running proxy (/teamclaude/disable,
// /teamclaude/priority, /teamclaude/reload): the proxy writes its config under
// its own lock and reloads, so the change is live with no restart. Resolves
// { ok, result } or { ok:false, error, code }.
export function postProxyControl(path, body, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body || {}));
    const req = http.request({
      host: '127.0.0.1', port: teamclaudePort(),
      path, method: 'POST', timeout: timeoutMs,
      headers: proxyHeaders({ 'content-type': 'application/json', 'content-length': payload.length }),
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch { /* non-JSON error page */ }
        if (res.statusCode === 200 && j?.ok !== false) return resolve({ ok: true, result: j });
        resolve({ ok: false, code: res.statusCode, error: j?.error || `proxy returned ${res.statusCode}` });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'control request timed out' }); });
    req.end(payload);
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
  try {
    // This package's own CLI under this Node, not whatever `teamclaude` is first
    // on PATH, so the dashboard starts the proxy it was installed with. Output
    // goes to the log through an fd — no shell, so no quoting to get wrong.
    ensureDir(FLEET_ROOT);
    const log = openSync(logPath, 'a');
    spawn(process.execPath, [TEAMCLAUDE_CLI, 'server', '--headless'],
      { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
    closeSync(log);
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
// Fleet actions in teamclaude's own terms: pin = move to the front of the
// priority order (place:'first'), auto = back to the default priority 0 for
// every account that has one, disable/enable = the `disabled` flag. A running
// proxy applies them over its control endpoints. When it is DOWN the change goes
// through teamclaude's own config ops under its config lock — never a direct
// write here, which could race another teamclaude writer.

// Config-derived account list for selection UIs: name + rotation flags. Usage bars
// come separately from getProxyAccountsUsage()/fetchProxyStatus(). `priority` is
// null for the default 0, so only a real preference is shown as #n.
export function listProxyAccounts() {
  const cfg = readJSON(TEAMCLAUDE_CONFIG);
  const accts = Array.isArray(cfg?.accounts) ? cfg.accounts : [];
  return accts.map((a) => ({
    name: a.name,
    enabled: !a.disabled,
    priority: Number.isFinite(a.priority) && a.priority !== 0 ? a.priority : null,
  }));
}

// The control-endpoint calls for one action: [path, body] pairs, applied in
// order. `auto` needs the current list to know which priorities to reset.
// Exported for tests.
export function accountControlCalls(action, name, accounts = []) {
  switch (action) {
    case 'pin': return [['/teamclaude/priority', { account: name, place: 'first' }]];
    case 'auto': return accounts.filter((a) => a.priority != null)
      .map((a) => ['/teamclaude/priority', { account: a.name, priority: 0 }]);
    case 'disable': return [['/teamclaude/disable', { account: name, disabled: true }]];
    case 'enable': return [['/teamclaude/disable', { account: name, disabled: false }]];
    case 'sync': return [['/teamclaude/reload', {}]];
    default: return null;
  }
}

// The proxy-down path: the same edits through teamclaude's config ops, inside
// atomicConfigUpdate (its lock + atomic write). Imported lazily so the session
// hook, which also loads this module, never pays for it.
async function applyOffline(calls) {
  const { atomicConfigUpdate } = await import('../config.js');
  const { setAccountPriority, setAccountDisabled } = await import('../config-ops.js');
  await atomicConfigUpdate((cfg) => {
    for (const [path, body] of calls) {
      if (path === '/teamclaude/priority') setAccountPriority(cfg, body.account, body);
      else if (path === '/teamclaude/disable') setAccountDisabled(cfg, body.account, body.disabled);
    }
  });
}

// Apply an account-selection change by the best available route: the running
// proxy (instant, no downtime) or, when it's down, teamclaude's config ops the
// next start will read. Returns { ok, applied:'http'|'config', status, error }.
export async function applyAccountAction(action, name) {
  const calls = accountControlCalls(action, name, listProxyAccounts());
  if (!calls) return { ok: false, error: `unknown action "${action}"` };
  if (await fetchProxyStatus(600)) {
    for (const [path, body] of calls) {
      const r = await postProxyControl(path, body);
      if (!r.ok) return { ok: false, applied: 'http', error: r.error };
    }
    return { ok: true, applied: 'http', status: await fetchProxyStatus() };
  }
  if (action === 'sync') return { ok: true, applied: 'config', status: null };  // nothing running to reload
  if (!existsSync(TEAMCLAUDE_CONFIG)) return { ok: false, error: 'teamclaude not configured' };
  try { await applyOffline(calls); } catch (e) { return { ok: false, applied: 'config', error: e.message }; }
  return { ok: true, applied: 'config', status: null };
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
    // Anthropic subscriptions only: a Codex login or a third-party backend has
    // no /api/oauth/usage to ask.
    if (a.accessToken && a.type === 'oauth' && (!a.provider || a.provider === 'anthropic') && !a.upstream && !expired) {
      usage = await fetchUsageOnce(a.accessToken);   // null on any failure
    }
    return { name: a.name, type: a.type, usage, expired };
  }));
  _acctUsageCache = { t: Date.now(), data };
  return data;
}

// Spawn a NEW background agent via the official `claude --bg`. Returns immediately.
// shell:false + arg array => the task string can't break out into the shell.
export function spawnBackgroundAgent(task, cwd) {
  const r = spawnSync(CLAUDE_BIN, ['--bg', task], {
    cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error?.message };
}
