import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-take-'));
process.env.HOME = home;
// After HOME: the socket's path is worked out when it is loaded.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DaemonClient } = require('./daemonClient.js') as typeof import('./daemonClient.js');

const PROTOCOL = Number(/EXPECTED_PROTOCOL = (\d+)/.exec(fs.readFileSync(path.join(__dirname, 'daemonClient.js'), 'utf8'))![1]);
const nothing = (): void => undefined;
const turns = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

/** A daemon of version 1.0.1 that can hand over, met by a window on 1.0.2. */
async function update(name: string, handsOver: boolean): Promise<{ old: ChildProcess; started: string }> {
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let serving = { version: '1.0.1', pid: old.pid! };
  const sockets = new Set<net.Socket>();
  fs.mkdirSync(path.join(home, '.claude-persist'), { recursive: true });
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on('error', nothing);
    s.on('data', (d) => {
      for (const line of String(d).trim().split('\n')) {
        const req = JSON.parse(line) as { id: number; op: string };
        const result = req.op === 'hello' ? { protocolVersion: PROTOCOL, handover: 1, ...serving } : [];
        s.write(JSON.stringify({ kind: 'response', id: req.id, ok: true, result }) + '\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(path.join(home, '.claude-persist', 'daemon.sock'), r));
  const entry = path.join(home, `${name}.js`);
  const started = path.join(home, `${name}.started`);
  fs.writeFileSync(entry, `require('fs').appendFileSync(${JSON.stringify(started)}, 'x')`);

  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const client = new DaemonClient(entry, { onEvent: nothing, onDelta: nothing, onAgents: nothing, onSessionsChanged: nothing, onModels: nothing, onRateLimits: nothing, onAccounts: nothing, onDisconnect: nothing }, '1.0.2');
    await client.connect();
    if (handsOver) {
      serving = { version: '1.0.2', pid: process.pid };
      for (const s of sockets) s.destroy();
      await turns();
      await client.connect();
    }
    for (let i = 0; i < 12; i++) {
      mock.timers.tick(8_000);
      await turns();
    }
  } finally {
    mock.timers.reset();
  }
  for (const s of sockets) s.destroy();
  await new Promise((r) => server.close(r));
  await new Promise((r) => setTimeout(r, 300));
  return { old, started };
}

test('a server that handed over is left to finish its chats', async () => {
  const { old, started } = await update('over', true);
  assert.equal(old.signalCode, null);
  assert.equal(fs.readFileSync(started, 'utf8'), 'x', 'the new version was started once');
  old.kill();
});

test('one that did not is replaced when nothing runs', async () => {
  const { old } = await update('stays', false);
  assert.equal(old.signalCode, 'SIGTERM');
  fs.rmSync(home, { recursive: true, force: true });
});
