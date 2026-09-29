import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// The fleet dashboard reads "which call went to which account" from
// GET /teamclaude/activity instead of parsing a log off disk.

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('GET /teamclaude/activity lists completed requests newest first, without dropping the caller hook', async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'alice', type: 'apikey', apiKey: 'sk-ant-test' }], 0.98);
  const ended = [];
  const proxy = createProxyServer(am, { upstream: `http://127.0.0.1:${upstreamPort}` }, {
    onRequestEnd: (_id, info) => ended.push(info.path),
  });
  const port = await listen(proxy);
  try {
    for (const path of ['/v1/models', '/v1/messages/count_tokens']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-api-key': 'client-secret' } });
      await res.arrayBuffer();
    }
    const body = await (await fetch(`http://127.0.0.1:${port}/teamclaude/activity`)).json();
    assert.deepEqual(body.events.map(e => [e.method, e.path, e.account, e.status]), [
      ['GET', '/v1/messages/count_tokens', 'alice', 200],
      ['GET', '/v1/models', 'alice', 200],
    ]);
    assert.deepEqual(Object.keys(body.events[0]).sort(), ['account', 'method', 'path', 'status', 'ts'],
      'only routing fields — never headers or bodies');
    assert.deepEqual(ended, ['/v1/models', '/v1/messages/count_tokens'], 'the caller\'s own onRequestEnd still fires');
  } finally {
    proxy.close();
    upstream.close();
  }
});
