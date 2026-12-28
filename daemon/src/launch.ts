/**
 * Starts this version of the daemon: `node launch.js`.
 *
 * With nothing running it simply starts. With an older version running it
 * takes over from it without interrupting a chat (see handover.ts).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { versionsDir } from './paths.js';
import { stage } from './stage.js';

const daemonDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = stage(daemonDir, versionsDir, (m) => console.error(m));
const version = /claude-persist-vscode-(\d+\.\d+\.\d+)/.exec(daemonDir)?.[1];
const child = spawn(process.execPath, [entry], {
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_PERSIST_TAKEOVER: '1', ...(version ? { CLAUDE_PERSIST_VERSION: version } : {}) },
});
child.once('spawn', () => {
  console.log(`started ${entry} (pid ${child.pid})`);
  child.unref();
});
child.once('error', (err) => {
  console.error(String(err));
  process.exitCode = 1;
});
