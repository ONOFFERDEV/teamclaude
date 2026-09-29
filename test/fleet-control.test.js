import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The fleet dashboard drives this proxy's own account controls: pin = move the
// account first in the priority order, auto = every priority back to 0,
// disable/enable = the `disabled` flag. Online they go to the control
// endpoints; with the proxy down they go through the config ops under the
// config lock — never a direct write. lib.js reads TEAMCLAUDE_CONFIG at load,
// so it is imported after the env is set.

const dir = await mkdtemp(join(tmpdir(), 'teamclaude-fleet-control-'));
const configPath = join(dir, 'teamclaude.json');
process.env.TEAMCLAUDE_CONFIG = configPath;
process.env.CLAUDE_CONFIG_DIR = dir;
const { accountControlCalls, applyAccountAction, listProxyAccounts } = await import('../src/fleet/lib.js');
const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

function closedPort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

async function writeConfig(port, accounts) {
  await writeFile(configPath, JSON.stringify({ proxy: { port, apiKey: 'tc-op' }, accounts }, null, 2));
}

const status = {
  currentAccount: 'a@x.com',
  switchThreshold: 0.98,
  accounts: [
    { name: 'a@x.com', priority: 0, disabled: false, quota: { unified5h: 0.5 } },
    { name: 'b@x.com', priority: -1, disabled: true, quota: {} },
  ],
};

async function fakeProxy() {
  const posts = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'GET' && req.url === '/teamclaude/status') return res.end(JSON.stringify(status));
      if (req.method === 'GET' && req.url === '/teamclaude/activity') return res.end('{"events":[]}');
      posts.push({ url: req.url, key: req.headers['x-api-key'], body: JSON.parse(body || '{}') });
      res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { posts, port: server.address().port, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}

test('each fleet action maps onto the proxy\'s own control endpoints', () => {
  assert.deepEqual(accountControlCalls('pin', 'a'), [['/teamclaude/priority', { account: 'a', place: 'first' }]]);
  assert.deepEqual(accountControlCalls('disable', 'a'), [['/teamclaude/disable', { account: 'a', disabled: true }]]);
  assert.deepEqual(accountControlCalls('enable', 'a'), [['/teamclaude/disable', { account: 'a', disabled: false }]]);
  assert.deepEqual(accountControlCalls('sync'), [['/teamclaude/reload', {}]]);
  // auto resets only the accounts that carry a preference.
  assert.deepEqual(accountControlCalls('auto', undefined, [
    { name: 'a', priority: null }, { name: 'b', priority: -2 }, { name: 'c', priority: 3 },
  ]), [['/teamclaude/priority', { account: 'b', priority: 0 }], ['/teamclaude/priority', { account: 'c', priority: 0 }]]);
  assert.equal(accountControlCalls('bogus', 'a'), null);
});

test('config reads use `disabled` and hide the default priority 0', async () => {
  await writeConfig(1, [{ name: 'a', priority: 0 }, { name: 'b', disabled: true, priority: -1 }, { name: 'c' }]);
  assert.deepEqual(listProxyAccounts(), [
    { name: 'a', enabled: true, priority: null },
    { name: 'b', enabled: false, priority: -1 },
    { name: 'c', enabled: true, priority: null },
  ]);
});

test('with the proxy up, actions POST to it with the operator key', async () => {
  const proxy = await fakeProxy();
  try {
    await writeConfig(proxy.port, [{ name: 'a@x.com' }, { name: 'b@x.com', priority: -1 }]);
    const r = await applyAccountAction('pin', 'a@x.com');
    assert.equal(r.ok, true);
    assert.equal(r.applied, 'http');
    assert.equal(r.status.currentAccount, 'a@x.com');
    assert.equal((await applyAccountAction('disable', 'b@x.com')).ok, true);
    assert.deepEqual(proxy.posts, [
      { url: '/teamclaude/priority', key: 'tc-op', body: { account: 'a@x.com', place: 'first' } },
      { url: '/teamclaude/disable', key: 'tc-op', body: { account: 'b@x.com', disabled: true } },
    ]);
    const onDisk = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(onDisk.accounts[0].priority, undefined, 'the online path never writes the file itself');
  } finally {
    await proxy.close();
  }
});

test('with the proxy down, actions go through the config ops and leave no lock behind', async () => {
  await writeConfig(await closedPort(), [{ name: 'a@x.com', priority: 2 }, { name: 'b@x.com' }]);
  assert.equal((await applyAccountAction('pin', 'b@x.com')).applied, 'config');
  let cfg = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(cfg.accounts[1].priority, -1, 'first = one below the lowest');
  await applyAccountAction('disable', 'a@x.com');
  await applyAccountAction('auto');
  cfg = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(cfg.accounts[0].disabled, true);
  assert.deepEqual(cfg.accounts.map(a => a.priority), [0, 0]);
  await assert.rejects(access(`${configPath}.lock`), 'the config lock is released');
  const r = await applyAccountAction('enable', 'nobody@x.com');
  assert.equal(r.ok, false, 'an unknown account is refused, not silently ignored');
});

test('`ls` renders status flags: off for disabled, #n only for a real priority', async () => {
  const proxy = await fakeProxy();
  try {
    await writeConfig(proxy.port, [{ name: 'a@x.com' }, { name: 'b@x.com' }]);
    const child = spawn(process.execPath, [cliPath, 'ls'], {
      env: { ...process.env, CLAUDE_BIN: join(dir, 'no-claude'), CODEX_HOME: join(dir, 'codex') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', c => { out += c; });
    const code = await new Promise(resolve => child.on('close', resolve));
    assert.equal(code, 0);
    const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
    const rowA = lines.find(l => / a {2,}/.test(l) && l.includes('5h'));
    const rowB = lines.find(l => / b {2,}/.test(l) && l.includes('5h'));
    assert.ok(rowA && rowB, out);
    assert.doesNotMatch(rowA, /#0|off/);
    assert.match(rowB, /#-1/);
    assert.match(rowB, /\boff\b/);
  } finally {
    await proxy.close();
  }
});
