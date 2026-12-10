import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { AcpConnection } from './acp.js';

const noopHandlers = {
  notification() {},
  request: async () => ({}),
  exit() {},
};

const envProbeArgs = [
  '-e',
  `const readline = require('node:readline');
   const rl = readline.createInterface({ input: process.stdin });
   rl.on('line', (line) => {
     const msg = JSON.parse(line);
     process.stdout.write(JSON.stringify({
       jsonrpc: '2.0',
       id: msg.id,
       result: {
         session: process.env.CLAUDE_PERSIST_SESSION ?? null,
         hasPath: Boolean(process.env.PATH),
       },
     }) + '\\n');
   });`,
];

test('AcpConnection passes extraEnv to the spawned child without mutating process.env', async (t) => {
  const previous = process.env.CLAUDE_PERSIST_SESSION;
  const conn = new AcpConnection(
    { cmd: process.execPath, args: envProbeArgs },
    os.tmpdir(),
    noopHandlers,
    { CLAUDE_PERSIST_SESSION: 'sess-worktree-123' },
  );
  t.after(() => conn.close());

  const res = await conn.request<{ session: string | null; hasPath: boolean }>('probe', {});
  assert.equal(res.session, 'sess-worktree-123');
  assert.equal(res.hasPath, true);
  assert.equal(process.env.CLAUDE_PERSIST_SESSION, previous);
});

test('AcpConnection inherits process.env when extraEnv is omitted', async (t) => {
  const conn = new AcpConnection(
    { cmd: process.execPath, args: envProbeArgs },
    os.tmpdir(),
    noopHandlers,
  );
  t.after(() => conn.close());

  const res = await conn.request<{ session: string | null; hasPath: boolean }>('probe', {});
  assert.equal(res.session, process.env.CLAUDE_PERSIST_SESSION ?? null);
  assert.equal(res.hasPath, true);
});
