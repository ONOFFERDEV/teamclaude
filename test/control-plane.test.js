import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// node --test runs each file in its own process, so pointing TEAMCLAUDE_CONFIG at
// a temp file here never touches the developer's real ~/.config/teamclaude.json.

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function okUpstream() {
  return http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
}

const ACCOUNTS = [
  { name: 'a@x.com', accountUuid: 'uuid-a', type: 'oauth', accessToken: 'tok-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  { name: 'b@x.com', accountUuid: 'uuid-b', type: 'oauth', accessToken: 'tok-b', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
];

function makeAM() {
  return new AccountManager(ACCOUNTS.map(a => ({ ...a })), 0.98);
}

function makeProxy(am, upstreamPort, hooks = {}, extra = {}) {
  return createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false, // no background probes racing the assertions
    accounts: ACCOUNTS.map(a => ({ ...a })), // the in-memory copy a TUI would save from
    ...extra,
  }, hooks);
}

// A temp config the control plane can persist into. Returns { dir, path, restore }.
async function tempConfig() {
  const dir = await mkdtemp(join(tmpdir(), 'tc-ctl-'));
  const path = join(dir, 'teamclaude.json');
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  await writeFile(path, JSON.stringify({
    proxy: { port: 1 },
    accounts: ACCOUNTS.map(a => ({ ...a })),
  }, null, 2) + '\n', { mode: 0o600 });
  return {
    path,
    read: async () => JSON.parse(await readFile(path, 'utf-8')),
    restore: async () => {
      if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG;
      else process.env.TEAMCLAUDE_CONFIG = prev;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function post(port, body) {
  return fetch(`http://127.0.0.1:${port}/teamclaude/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// ── activity ring ───────────────────────────────────────────────────────────

test('activity ring records a completed request and serves it newest-first', async () => {
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [] }),
      });
      await r.text();
    }

    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/activity`);
    assert.equal(res.status, 200); // localhost skips the proxy-api-key gate
    const { events } = await res.json();
    assert.equal(events.length, 2);
    // Newest first — the count_tokens call was sent last.
    assert.equal(events[0].path, '/v1/messages/count_tokens');
    assert.equal(events[1].path, '/v1/messages');

    const ev = events[1];
    assert.equal(ev.method, 'POST');
    assert.equal(ev.status, 200);
    assert.equal(ev.retry, 0);
    assert.ok(ACCOUNTS.some(a => a.name === ev.account), `routed account recorded, got ${ev.account}`);
    assert.ok(Number.isFinite(ev.ts) && ev.ts > 0);
    // Credential-free by construction: no more than the documented fields.
    assert.deepEqual(Object.keys(ev).sort(), ['account', 'method', 'path', 'retry', 'status', 'ts']);
  } finally {
    proxy.close(); upstream.close();
  }
});

test('activity ring caps at 120 entries, dropping the oldest', async () => {
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    for (let i = 0; i < 130; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/messages?i=${i}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [] }),
      });
      await r.text();
    }
    const { events } = await (await fetch(`http://127.0.0.1:${port}/teamclaude/activity`)).json();
    assert.equal(events.length, 120);
    assert.equal(events[0].path, '/v1/messages?i=129');   // newest kept
    assert.equal(events[119].path, '/v1/messages?i=10');  // oldest 10 dropped
  } finally {
    proxy.close(); upstream.close();
  }
});

test('activity endpoint does not disturb the status response shape', async () => {
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    const status = await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`)).json();
    assert.ok(Array.isArray(status.accounts));
    assert.equal(status.accounts.length, 2);
    assert.equal(status.events, undefined); // activity lives on its own route
  } finally {
    proxy.close(); upstream.close();
  }
});

// ── POST /teamclaude/accounts ───────────────────────────────────────────────

test('POST disable/enable applies to the live manager and persists to config', async () => {
  const cfg = await tempConfig();
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    const res = await post(port, { action: 'disable', name: 'b@x.com' });
    assert.equal(res.status, 200);
    const status = await res.json();
    assert.equal(status.accounts.find(a => a.name === 'b@x.com').enabled, false);

    assert.equal(am.accounts.find(a => a.name === 'b@x.com').enabled, false);
    const onDisk = await cfg.read();
    assert.equal(onDisk.accounts.find(a => a.name === 'b@x.com').enabled, false);
    // The other account is untouched.
    assert.equal(onDisk.accounts.find(a => a.name === 'a@x.com').enabled, undefined);

    await post(port, { action: 'enable', name: 'b@x.com' });
    assert.equal(am.accounts.find(a => a.name === 'b@x.com').enabled, true);
    assert.equal((await cfg.read()).accounts.find(a => a.name === 'b@x.com').enabled, true);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});

test('POST pin ranks one account and clears the rest; auto clears them all', async () => {
  const cfg = await tempConfig();
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  am.accounts.find(a => a.name === 'a@x.com').priority = 7; // a stale rank to clear
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    const status = await (await post(port, { action: 'pin', name: 'b@x.com' })).json();
    assert.equal(status.accounts.find(a => a.name === 'b@x.com').priority, 0);
    assert.equal(status.accounts.find(a => a.name === 'a@x.com').priority, null);

    let onDisk = await cfg.read();
    assert.equal(onDisk.accounts.find(a => a.name === 'b@x.com').priority, 0);
    assert.equal(onDisk.accounts.find(a => a.name === 'a@x.com').priority, null);

    await post(port, { action: 'auto' });
    assert.equal(am.accounts.find(a => a.name === 'b@x.com').priority, null);
    onDisk = await cfg.read();
    assert.equal(onDisk.accounts.find(a => a.name === 'b@x.com').priority, null);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});

test('POST priority sets an explicit rank and null clears it', async () => {
  const cfg = await tempConfig();
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    await post(port, { action: 'priority', name: 'a@x.com', priority: 3 });
    assert.equal(am.accounts.find(a => a.name === 'a@x.com').priority, 3);
    assert.equal((await cfg.read()).accounts.find(a => a.name === 'a@x.com').priority, 3);

    await post(port, { action: 'priority', name: 'a@x.com', priority: null });
    assert.equal(am.accounts.find(a => a.name === 'a@x.com').priority, null);
    assert.equal((await cfg.read()).accounts.find(a => a.name === 'a@x.com').priority, null);

    const bad = await post(port, { action: 'priority', name: 'a@x.com', priority: 'high' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /priority must be/);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});

test('a control change is mirrored into the in-memory config the TUI saves from', async () => {
  const cfg = await tempConfig();
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  // Hold the same config object the server gets, as index.js does.
  const memConfig = {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    accounts: ACCOUNTS.map(a => ({ ...a })),
  };
  const proxy = createProxyServer(am, memConfig, {});
  const port = await listen(proxy);
  try {
    await post(port, { action: 'disable', name: 'a@x.com' });
    // Without this mirror, a later TUI saveConfig would spread the pre-change
    // value back over disk and silently revert the control-plane change.
    assert.equal(memConfig.accounts.find(a => a.name === 'a@x.com').enabled, false);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});

test('POST sync runs the same disk reload the TUI R key does', async () => {
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  let called = 0;
  const proxy = makeProxy(am, upstreamPort, { syncAccounts: async () => { called++; return 0; } });
  const port = await listen(proxy);
  try {
    const res = await post(port, { action: 'sync' });
    assert.equal(res.status, 200);
    assert.equal(called, 1);
    assert.ok(Array.isArray((await res.json()).accounts));
  } finally {
    proxy.close(); upstream.close();
  }
});

test('POST rejects an unknown action, an unknown account and a malformed body', async () => {
  const cfg = await tempConfig();
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    const unknown = await post(port, { action: 'nuke', name: 'a@x.com' });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).error, /unknown action/);

    const missing = await post(port, { action: 'disable', name: 'nobody@x.com' });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /not found/);

    const nameless = await post(port, { action: 'pin' });
    assert.equal(nameless.status, 400);
    assert.match((await nameless.json()).error, /requires a "name"/);

    const junk = await post(port, 'not json');
    assert.equal(junk.status, 400);
    assert.match((await junk.json()).error, /valid JSON/);

    // Nothing was applied by any of the rejected commands.
    assert.equal(am.accounts.find(a => a.name === 'a@x.com').enabled, true);
    assert.equal(am.accounts.find(a => a.name === 'a@x.com').priority, null);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});

test('POST sync without the hook wired reports it instead of silently succeeding', async () => {
  const upstream = okUpstream();
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort); // no hooks
  const port = await listen(proxy);
  try {
    const res = await post(port, { action: 'sync' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /sync is unavailable/);
  } finally {
    proxy.close(); upstream.close();
  }
});

test('a control request is never forwarded upstream', async () => {
  const cfg = await tempConfig();
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const am = makeAM();
  const proxy = makeProxy(am, upstreamPort);
  const port = await listen(proxy);
  try {
    await post(port, { action: 'disable', name: 'a@x.com' });
    await fetch(`http://127.0.0.1:${port}/teamclaude/activity`);
    assert.equal(upstreamHits, 0);
    // …and neither shows up in the activity ring (they aren't proxied requests).
    const { events } = await (await fetch(`http://127.0.0.1:${port}/teamclaude/activity`)).json();
    assert.equal(events.length, 0);
  } finally {
    proxy.close(); upstream.close(); await cfg.restore();
  }
});
