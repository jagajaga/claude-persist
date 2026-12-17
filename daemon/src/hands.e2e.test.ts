// The real daemon with the assistant let in: it asks over its own port, the
// owner answers over the phone's, and a restart in between loses nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const KEY = 'e2e-key-'.repeat(6);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-hands-e2e-'));
const work = path.join(home, 'work');
fs.mkdirSync(work);
fs.mkdirSync(path.join(home, '.claude-persist'));
let daemon: ChildProcess | undefined;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
const phonePort = await freePort();
const handsPort = await freePort();

async function up(): Promise<void> {
  daemon = spawn(process.execPath, [path.join(import.meta.dirname, 'main.js')], {
    env: { ...process.env, HOME: home, CLAUDE_PERSIST_GATEWAY_PORT: String(phonePort), CLAUDE_CONFIG_DIR: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${handsPort}/mcp`).then((r) => r.status === 401).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`the way in never opened: ${fs.readFileSync(path.join(home, '.claude-persist', 'daemon.log'), 'utf8')}`);
}

async function down(): Promise<void> {
  const d = daemon;
  daemon = undefined;
  if (!d || d.exitCode !== null) return;
  const gone = new Promise((r) => d.once('exit', r));
  d.kill('SIGTERM');
  await gone;
}

after(async () => {
  await down();
  fs.rmSync(home, { recursive: true, force: true });
});

async function assistant(name: string, args: unknown): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${handsPort}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return ((await r.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text;
}

async function phone<T>(op: string, args: object = {}): Promise<T> {
  const r = await fetch(`http://127.0.0.1:${phonePort}/rpc`, { method: 'POST', body: JSON.stringify({ id: 1, op, ...args }) });
  return ((await r.json()) as { result: T }).result;
}

type Stored = { event: { type: string; text?: string; requestId?: string; questions?: Array<{ question: string }> } };
const events = async (sessionId: string): Promise<Stored['event'][]> =>
  (await phone<{ events: Stored[] }>('attach', { sessionId, sinceSeq: 0 })).events.map((e) => e.event);

test('a job waits for the owner across a restart, then starts on his tap', { timeout: 60_000 }, async () => {
  fs.writeFileSync(path.join(home, '.claude-persist', 'hands.json'), JSON.stringify({ port: handsPort, key: KEY }), { mode: 0o600 });
  await up();
  const chat = /chat: (\S+)/.exec(await assistant('start_job', { title: 'Tidy up', folder: work, task: 'Write hello.' }))![1];
  assert.match(await assistant('send_message', { chat, text: 'go' }), /not started/);

  await down();
  await up();
  let all = await events(chat);
  const cards = all.filter((e) => e.type === 'question_request');
  assert.equal(cards.length, 1);
  assert.ok(!all.some((e) => e.type === 'user_message'));
  assert.match(await assistant('read_chat', { chat }), /waiting for the owner to start it/);

  // The card as the phone answers it.
  const { requestId, questions } = cards[0];
  await phone('permission', { sessionId: chat, requestId, allow: true, answers: { [questions![0].question]: 'Start' } });
  all = await events(chat);
  assert.match(all.find((e) => e.type === 'user_message')!.text!, /^Suslik: Write hello\./);
  assert.match(await assistant('send_message', { chat, text: 'and bye' }), /^Sent/);
  assert.ok((await events(chat)).some((e) => e.text === 'Suslik: and bye'));
});
