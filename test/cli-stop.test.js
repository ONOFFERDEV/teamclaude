import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `teamclaude stop` finds the server through the state file it writes next to
// the config (teamclaude.server.json) — the path Windows needs, where there is
// no launchd/systemd service to stop. It must never signal a pid it has not
// confirmed: a stale record can name a pid the OS has since reused.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

function closedPort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function writeConfig(port) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-stop-'));
  const configPath = join(dir, 'teamclaude.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    upstreamProxy: false,
    accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
  }));
  return { configPath, statePath: join(dir, 'teamclaude.server.json') };
}

const env = (/** @type {string} */ configPath) => ({ ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' });
// Async, not spawnSync: the foreign listener below lives in this process and
// must be able to answer while the CLI runs.
function runCli(/** @type {string} */ configPath, /** @type {string[]} */ args) {
  const child = spawn(process.execPath, [cliPath, ...args], { env: env(configPath), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', c => { stdout += c; });
  child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
  return new Promise(resolve => child.on('close', status => resolve({ status, stdout, stderr })));
}
const exists = (/** @type {string} */ p) => access(p).then(() => true, () => false);

test('stop finds the running server through its state file, stops it, and removes the record', async () => {
  const port = await closedPort();
  const { configPath, statePath } = await writeConfig(port);
  const child = spawn(process.execPath, [cliPath, 'server', '--headless'], { env: env(configPath), stdio: 'ignore' });
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    const deadline = Date.now() + 10_000;
    while (!(await exists(statePath))) {
      if (Date.now() > deadline) throw new Error('server never wrote its state file');
      await new Promise(r => setTimeout(r, 100));
    }
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(state.pid, child.pid);
    assert.equal(state.port, port);

    const r = await runCli(configPath, ['stop']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`Stopped TeamClaude server \\(pid ${child.pid}, port ${port}\\)`));
    await exited;
    assert.equal(await exists(statePath), false, 'the record goes with the server');
  } finally {
    child.kill('SIGKILL');
  }
});

test('a record whose pid is gone is cleaned up and nothing is signaled', async () => {
  const port = await closedPort();
  const { configPath, statePath } = await writeConfig(port);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  await writeFile(statePath, JSON.stringify({ pid: dead, port }));
  const r = await runCli(configPath, ['stop']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /No TeamClaude server is running/);
  assert.equal(await exists(statePath), false);
});

test('a foreign listener on the recorded port is never mistaken for the server', async () => {
  const foreign = http.createServer((_req, res) => res.end('{}'));
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const port = foreign.address().port;
  const { configPath, statePath } = await writeConfig(port);
  // The recorded pid is alive (this test process): signaling it on faith
  // would kill the test runner.
  await writeFile(statePath, JSON.stringify({ pid: process.pid, port }));
  try {
    const r = await runCli(configPath, ['stop']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No TeamClaude server is running/);
    assert.equal(await exists(statePath), true, 'a live pid keeps its record');
  } finally {
    await new Promise(resolve => foreign.close(resolve));
  }
});

test('restart stops the running server and serves from a fresh process on the same port', async () => {
  const port = await closedPort();
  const { configPath, statePath } = await writeConfig(port);
  const first = spawn(process.execPath, [cliPath, 'server', '--headless'], { env: env(configPath), stdio: 'ignore' });
  let second = null;
  const waitForPid = async (/** @type {number} */ pid) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      try { if (JSON.parse(await readFile(statePath, 'utf8')).pid === pid) return; } catch { /* not written yet */ }
      if (Date.now() > deadline) throw new Error(`state file never named pid ${pid}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  try {
    await waitForPid(first.pid);
    const firstExited = new Promise(resolve => first.on('exit', resolve));
    second = spawn(process.execPath, [cliPath, 'restart', '--headless'], { env: env(configPath), stdio: 'ignore' });
    await firstExited;
    await waitForPid(second.pid);
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, { headers: { 'x-api-key': 'tc-test' } });
    assert.equal(res.status, 200);
    const r = await runCli(configPath, ['stop']);
    assert.match(r.stdout, new RegExp(`pid ${second.pid}`));
  } finally {
    first.kill('SIGKILL');
    second?.kill('SIGKILL');
  }
});
