// src/fleet/hook.js — single hook dispatcher wired into multiple Claude Code
// events (ported from ~/.claude/fleet/fleet-hook.mjs; settings.json invokes
// this file by absolute path).
// GOLDEN RULE: never break the host session. Always exit 0. Only emit JSON on
// the two delivery events. Everything is wrapped so a failure is a silent no-op.
import {
  updateStatus, drainInbox, labelFromCwd, readJSON, statusPath,
} from './lib.js';

const MAX_PROMPT = 120;
function trunc(s, n = MAX_PROMPT) {
  if (!s) return '';
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

async function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 800); // never hang the session
  });
}

function formatCommands(unread) {
  return unread.map((m) => `• ${m.from ? `(${m.from}) ` : ''}${m.text}`).join('\n');
}

(async () => {
  try {
    const evt = JSON.parse((await readStdin()) || '{}');
    const event = evt.hook_event_name || process.argv[2] || '';
    const id = evt.session_id;
    if (!id) return process.exit(0);

    const base = {
      session_id: id,
      pid: process.ppid,          // the Claude Code process that spawned this hook
      cwd: evt.cwd || process.cwd(),
      label: labelFromCwd(evt.cwd || process.cwd()),
      host: process.env.COMPUTERNAME || process.env.HOSTNAME || '',
    };

    switch (event) {
      case 'SessionStart': {
        updateStatus(id, { ...base, state: 'idle', activity: 'session start', started_at: new Date().toISOString() });
        break;
      }
      case 'UserPromptSubmit': {
        updateStatus(id, { ...base, state: 'working', last_prompt: trunc(evt.prompt), activity: 'thinking' });
        const unread = drainInbox(id);
        if (unread.length) {
          // Instance is actively in use: surface queued commands as context.
          console.log(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: `[FLEET 관제탑 메시지 ${unread.length}건]\n${formatCommands(unread)}`,
            },
          }));
        }
        break;
      }
      case 'PostToolUse': {
        // Throttle disk writes: skip if we refreshed within the last 2s while
        // already 'working'. Keeps heartbeat fresh without churning on every tool.
        const prev = readJSON(statusPath(id), {}) || {};
        const fresh = prev.updated_at && (Date.now() - new Date(prev.updated_at).getTime() < 2000);
        if (!(fresh && prev.state === 'working')) {
          updateStatus(id, { ...base, state: 'working', activity: evt.tool_name || 'tool' });
        }
        break;
      }
      case 'Notification': {
        // Permission prompt / idle-input: this instance needs human attention.
        updateStatus(id, { ...base, state: 'waiting', activity: trunc(evt.message) || 'needs input' });
        break;
      }
      case 'Stop': {
        updateStatus(id, { ...base, state: 'idle', activity: 'idle' });
        const unread = drainInbox(id);
        if (unread.length) {
          // Instance just went idle: hand it the queued command and make it act.
          console.log(JSON.stringify({
            decision: 'block',
            reason: `[FLEET 관제탑 지시 ${unread.length}건] 관제탑에서 도착한 다음 작업을 수행하세요:\n${formatCommands(unread)}`,
          }));
        }
        break;
      }
      default:
        break;
    }
  } catch { /* silent: never break the session */ }
  process.exit(0);
})();
