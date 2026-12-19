// The daemon installs Codex by itself the first time a Codex sign-in or Codex
// chat needs it: no install button. npm is a stand-in that "installs" the fake
// app-server where `npm i --prefix` would put the real one.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeFakeCodex } from './codexFake.test.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-install-e2e-'));
const fakeBinDir = path.join(home, 'fake-codex-src');
const fakeCodex = writeFakeCodex(fakeBinDir);
const npmLog = path.join(home, 'npm-calls.log');
const fakeNpm = path.join(home, 'npm');
fs.writeFileSync(
  fakeNpm,
  `#!/bin/sh
# The daemon runs with PATH cut down to node's own directory; find the tools here.
PATH=/usr/bin:/bin
echo "$@" >> '${npmLog}'
prefix=""
while [ $# -gt 0 ]; do if [ "$1" = "--prefix" ]; then prefix="$2"; fi; shift; done
sleep 0.3
mkdir -p "$prefix/node_modules/.bin"
cp '${fakeCodex}' "$prefix/node_modules/.bin/codex"
`,
);
fs.chmodSync(fakeNpm, 0o755);
const installed = path.join(home, '.claude-persist', 'codex', 'node_modules', '.bin', 'codex');

let daemon: ChildProcess;
let port = 0;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

async function rpc(op: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const r = await fetch(`http://127.0.0.1:${port}/rpc`, { method: 'POST', body: JSON.stringify({ id: 1, op, ...args }) });
  return (await r.json()) as { ok: boolean; result?: unknown; error?: string };
}

before(async () => {
  port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_PERSIST_GATEWAY_PORT: String(port), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PERSIST_NPM: fakeNpm };
  delete env.CLAUDE_PERSIST_CODEX;
  // No codex on PATH: only node's own directory.
  env.PATH = path.dirname(process.execPath);
  daemon = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'main.js')], { env, stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('gateway never came up');
});

after(async () => {
  daemon?.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(home, { recursive: true, force: true });
});

test('e2e: before anything asks, Codex is not installed and nothing installs it', async () => {
  const status = (await rpc('codexStatus')).result as { installed: boolean };
  assert.equal(status.installed, false);
  assert.equal(fs.existsSync(npmLog), false, 'reading status does not download 400 MB');
});

test('e2e: the first Codex sign-in installs the pinned Codex, then answers with a device code', async () => {
  const [a, b] = await Promise.all([rpc('startCodexLogin', { name: 'work' }), rpc('listCodexModels')]);
  assert.equal(a.ok, true, String(a.error));
  assert.equal((a.result as { userCode: string }).userCode, 'ABCD-1234');
  assert.equal(b.ok, true, String(b.error));
  assert.ok(fs.existsSync(installed));
  const calls = fs.readFileSync(npmLog, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1, 'two first uses at once install once');
  assert.match(calls[0], /@openai\/codex@0\.179\.0/);
  assert.match(calls[0], new RegExp(`--prefix ${path.join(home, '.claude-persist', 'codex').replace(/[.]/g, '\\.')}`));
  assert.equal(((await rpc('codexStatus')).result as { installed: boolean }).installed, true);
});
