# CLAUDE.md

Guidance for Claude Code in this repository. It is a fork of
[KarpelesLab/teamclaude](https://github.com/KarpelesLab/teamclaude); the notes
below cover only what the fork adds. Everything else follows upstream — keep
edits to the core files (`src/server.js`, `src/index.js`,
`src/account-manager.js`) small so upstream syncs stay easy, and put new
behavior in its own module.

## Commands

```bash
npm test                     # node --test (tests in test/)
npx eslint .                 # lint
npm run typecheck            # tsc over the JSDoc; must stay clean
TEAMCLAUDE_CONFIG=./config.json node src/index.js server   # throwaway config
```

On Windows about 19 upstream tests fail on every run (POSIX file modes, shell
rc files, symlinks, /opt/homebrew paths). Compare against that set, not zero.

## Fork additions

- **Fleet dashboard** — `src/fleet/{fleet,lib,hook}.js`, CLI verbs `watch`,
  `ls`, `send`, `all`, `bg`, `use`, `pick`, `clean` (also `teamclaude fleet
  <verb>`). Shows every Claude Code session on the machine from
  `claude agents --json` plus status files the hook writes under
  `~/.claude/fleet/<sessionId>/`. **`src/fleet/hook.js` must not move**:
  Claude Code settings invoke it by absolute path. The hook must always exit 0.
- **Fleet account control uses the proxy's own endpoints** —
  `POST /teamclaude/priority` (pin = `place: 'first'`, auto = priority 0),
  `POST /teamclaude/disable`, `/teamclaude/reload`. With the proxy down it
  goes through `config-ops.js` inside `atomicConfigUpdate` (the config lock);
  never write the config file directly.
- **`GET /teamclaude/activity`** — last 120 completed requests
  (`{ts, method, path, account, status}` only), same auth as `/status`.
- **`teamclaude stop` / `restart`** (`src/server-lifecycle.js`) — works on
  Windows, where `teamclaude service` does not. The server records its pid in
  `teamclaude.server.json` next to the config; `stop` signals only a server it
  confirmed answers on that port. On Windows the stop is a hard kill.
- **Subscription watch** (`src/subscription.js`) — billing status and plan
  per subscription, every `subscriptionRefreshSeconds` (default 21600, 0 off),
  kept in the state file and reported in `/teamclaude/status`. Display and
  alerting only; never routing. The fleet dashboard shows it as `20x ~D-12`.
- **Login waits 10 minutes** for the browser callback (`LOGIN_TIMEOUT_MS`).

## Conventions

- Code comments and commit messages in English.
- Tests: one focused test per declared behavior, in the style of the
  neighboring test file. No `test.skip`/`.only`.
