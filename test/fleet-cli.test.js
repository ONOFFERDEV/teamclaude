import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The fleet verbs are wired into the teamclaude CLI both bare (`teamclaude
// clean`) and under `teamclaude fleet`, and Claude Code settings invoke
// src/fleet/hook.js by path. Everything runs against a throwaway
// CLAUDE_CONFIG_DIR, with CLAUDE_BIN pointed at nothing so no real session
// registry is read.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const hookPath = fileURLToPath(new URL('../src/fleet/hook.js', import.meta.url));

async function fleetEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-fleet-'));
  return {
    dir,
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: dir,
      CLAUDE_BIN: join(dir, 'no-such-claude'),
      TEAMCLAUDE_CONFIG: join(dir, 'teamclaude.json'),
    },
  };
}

test('fleet verbs dispatch bare and under `fleet`; an unknown verb fails', async () => {
  const { env } = await fleetEnv();
  for (const args of [['clean'], ['fleet', 'clean']]) {
    const r = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cleaned 0 closed session dir/);
  }
  const bad = spawnSync(process.execPath, [cliPath, 'fleet', 'bogus'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown command: bogus/);
});

test('the session hook records a SessionStart and always exits 0', async () => {
  const { dir, env } = await fleetEnv();
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'sess-1', cwd: dir });
  const r = spawnSync(process.execPath, [hookPath], { env, input, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0);
  const status = JSON.parse(await readFile(join(dir, 'fleet', 'sess-1', 'status.json'), 'utf8'));
  assert.equal(status.session_id, 'sess-1');
  assert.equal(status.state, 'idle');

  const garbage = spawnSync(process.execPath, [hookPath], { env, input: 'not json', encoding: 'utf8', timeout: 30_000 });
  assert.equal(garbage.status, 0, 'a malformed event never breaks the host session');
});
