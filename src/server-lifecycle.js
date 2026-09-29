// `teamclaude stop` / `restart` without a service manager — the path Windows
// needs, since `teamclaude service` covers only launchd and systemd.
//
// A running server records { pid, port, host } in a state file next to the
// config (teamclaude.server.json) and removes it on exit. `stop` never signals
// a pid on faith: it first confirms a TeamClaude-shaped server answers on the
// recorded port, then prefers the socket's owner from lsof (macOS/Linux), and
// only falls back to the recorded pid (Windows, or no lsof) when that pid is
// alive and was recorded for the same port. A stale file — a SIGKILL, or a
// Windows stop, which terminates without running exit handlers — is detected
// as dead and cleaned up.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { getConfigPath, loadConfig } from './config.js';

export function getServerStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.server.json') : cfg + '.server';
}

/** Record this process as the running server; the file goes away on exit. */
export function recordServerState({ port, host = null }) {
  const path = getServerStatePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ pid: process.pid, port, host, startedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  } catch (err) {
    console.error(`[TeamClaude] Cannot write ${path} (${err.code || err.message}); \`teamclaude stop\` will not find this server`);
    return;
  }
  process.on('exit', () => {
    // Only our own record: a second server started against the same config
    // may have replaced it since.
    if (readServerState()?.pid === process.pid) clearServerState();
  });
}

export function readServerState() {
  try { return JSON.parse(readFileSync(getServerStatePath(), 'utf-8')); } catch { return null; }
}

export function clearServerState() {
  try { unlinkSync(getServerStatePath()); } catch { /* already gone */ }
}

const delay = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Is a pid alive? EPERM = alive but not ours; ESRCH = gone. */
export function isPidAlive(/** @type {number|null|undefined} */ pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (/** @type {any} */ e) { return e.code === 'EPERM'; }
}

async function waitForExit(/** @type {number} */ pid, /** @type {number} */ timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(150);
  }
  return !isPidAlive(pid);
}

/** Where to reach a server bound to `host` from this machine. */
function probeHost(/** @type {string|null|undefined} */ host) {
  return !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
}

/**
 * Does a TeamClaude proxy answer on this port? Checks the status payload's
 * shape, not just a 200, so a foreign listener is never mistaken for ours.
 */
export async function probeServer(/** @type {number|undefined} */ port, { host = null, apiKey = null, timeoutMs = 1500 } = {}) {
  if (!port) return false;
  const h = probeHost(host);
  try {
    const res = await fetch(`http://${h.includes(':') ? `[${h}]` : h}:${port}/teamclaude/status`, {
      headers: apiKey ? { 'x-api-key': apiKey } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data?.accounts) && typeof data?.switchThreshold === 'number';
  } catch { return false; }
}

/** The pid listening on a TCP port (macOS/Linux via lsof), or null. */
function lsofPid(/** @type {number} */ port) {
  if (process.platform === 'win32') return null;
  try {
    const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    const pid = parseInt((r.stdout || '').trim().split('\n')[0], 10);
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

/**
 * Locate the running server for this config: { pid, port } (pid null when it
 * cannot be determined safely), or null when nothing answers. The recorded
 * port is tried first — it may differ from the config after an edit.
 * @param {any} config
 */
export async function findRunningServer(config) {
  const state = readServerState();
  const apiKey = config?.proxy?.apiKey || null;
  const candidates = [];
  if (state?.port) candidates.push({ port: state.port, host: state.host });
  const configPort = config?.proxy?.port;
  if (configPort && configPort !== state?.port) candidates.push({ port: configPort, host: config.proxy.host });

  for (const { port, host } of candidates) {
    if (!(await probeServer(port, { host, apiKey }))) continue;
    const owner = lsofPid(port);
    if (owner) return { pid: owner, port };
    if (state?.pid && state.port === port && isPidAlive(state.pid)) return { pid: state.pid, port };
    return { pid: null, port };
  }
  // Nothing answers. Drop the record only when its pid is gone too, so a server
  // that is merely slow to answer keeps its discovery record.
  if (state && !isPidAlive(state.pid)) clearServerState();
  return null;
}

/**
 * Stop the running server: SIGTERM, wait, then SIGKILL. On Windows both
 * terminate at once (no signal handlers run), so the quota state saved on a
 * graceful shutdown is only as fresh as the last periodic save (one minute).
 * @returns {Promise<{ stopped: boolean, reason?: string, pid?: number|null, port?: number }>}
 */
export async function stopRunningServer() {
  const config = await loadConfig();
  const found = await findRunningServer(config);
  if (!found) return { stopped: false, reason: 'not-running' };
  const { pid, port } = found;
  if (!pid) return { stopped: false, reason: 'no-pid', port };
  try {
    process.kill(pid, 'SIGTERM');
  } catch (/** @type {any} */ e) {
    if (e.code === 'ESRCH') { clearServerState(); return { stopped: true, pid, port }; }
    if (e.code === 'EPERM') return { stopped: false, reason: 'eperm', pid, port };
    throw e;
  }
  if (!(await waitForExit(pid, 6000))) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* may have just exited */ }
    await waitForExit(pid, 2000);
  }
  if (isPidAlive(pid)) return { stopped: false, reason: 'failed', pid, port };
  clearServerState();
  return { stopped: true, pid, port };
}

/** Human-readable reason a stop did not happen (for stop and restart). */
export function describeStopFailure(/** @type {{ reason?: string, pid?: number|null, port?: number }} */ r) {
  switch (r.reason) {
    case 'no-pid':
      return `A server answers on port ${r.port} but its pid is unknown (no state file, no lsof). Stop it by hand once; the next start records its pid.`;
    case 'eperm':
      return `No permission to signal pid ${r.pid}.`;
    default:
      return `Failed to stop pid ${r.pid} on port ${r.port}.`;
  }
}

/**
 * Wait until nothing answers on the config port, so a restart can re-bind.
 * @param {any} config
 */
export async function waitForPortRelease(config) {
  for (let i = 0; i < 20 && await probeServer(config?.proxy?.port, { host: config?.proxy?.host, apiKey: config?.proxy?.apiKey, timeoutMs: 500 }); i++) {
    await delay(150);
  }
}
