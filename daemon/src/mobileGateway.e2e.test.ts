// The real daemon, started with the gateway on, driven over a real WebSocket
// the way the phone will drive it. Unit tests cover each piece; this covers
// the wiring between them, which is where "every part passes and it does not
// work" lives.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { writeFakeAuth, writeFakeCodex } from './codexFake.test.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gw-e2e-'));
// A second account, so a chat can be moved to it.
fs.mkdirSync(path.join(home, '.claude-accounts', 'second'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude-accounts', 'second', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'not-a-real-token', expiresAt: 4102444800000 } }));
// Codex: a stand-in app-server, the default ~/.codex signed in, and a second account.
const fakeCodex = writeFakeCodex(path.join(home, 'fake-codex-bin'));
writeFakeAuth(path.join(home, '.codex'), 'me@example.com', 'ws-me');
writeFakeAuth(path.join(home, '.codex-accounts', 'second'), 'second@example.com', 'ws-second');
let daemon: ChildProcess;
let port = 0;
let ws: WebSocket;
let nextId = 1;
const pushes: Array<Record<string, unknown>> = [];
const waiting = new Map<number, (m: Record<string, unknown>) => void>();

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

/** A request, answered or failed within a few seconds -- never a hang. */
function call(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`no answer to ${op} within 10s`));
    }, 10_000);
    waiting.set(id, (m) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(m);
    });
    ws.send(JSON.stringify({ id, op, ...args }));
  });
}

async function waitForGateway(): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('gateway never came up');
}

before(async () => {
  port = await freePort();
  daemon = spawn(process.execPath, [path.join(__dirname_(), 'main.js')], {
    env: { ...process.env, HOME: home, CLAUDE_PERSIST_GATEWAY_PORT: String(port), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PERSIST_CODEX: fakeCodex },
    stdio: 'ignore',
  });
  await waitForGateway();
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as Record<string, unknown>;
    if (m.kind === 'response') waiting.get(m.id as number)?.(m);
    else pushes.push(m);
  });
});

after(async () => {
  ws?.close();
  daemon?.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
});

function __dirname_(): string {
  return path.dirname(new URL(import.meta.url).pathname);
}

test('e2e: the daemon answers hello over the gateway', async () => {
  const r = await call('hello', { protocolVersion: 0 });
  assert.equal(r.ok, true);
  assert.equal(typeof (r.result as { protocolVersion: number }).protocolVersion, 'number');
});

test('e2e: chats can be listed and created, with the directory chosen', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'project-'));
  const created = await call('createSession', { cwd: dir, title: 'from the phone' });
  assert.equal(created.ok, true, String(created.error));
  const list = await call('listSessions');
  const sessions = list.result as Array<{ title: string; cwd: string }>;
  assert.ok(sessions.some((s) => s.title === 'from the phone' && s.cwd === dir));
});

test('e2e: server stats come back with real numbers', async () => {
  await call('serverStats');
  const r = await call('serverStats');
  const s = r.result as { cores: number; memory: { totalBytes: number }; load: number[] };
  assert.ok(s.cores > 0);
  assert.ok(s.memory.totalBytes > 0);
  assert.equal(s.load.length, 3);
});

test('e2e: the file browser lists and reads', async () => {
  fs.writeFileSync(path.join(home, 'note.txt'), 'hi from disk');
  const list = await call('fsList', { path: home });
  assert.ok((list.result as { entries: Array<{ name: string }> }).entries.some((e) => e.name === 'note.txt'));
  const read = await call('fsRead', { path: path.join(home, 'note.txt') });
  assert.equal((read.result as { data: string }).data, 'hi from disk');
});

test('e2e: a bad path is an error answer, not a dead connection', async () => {
  const r = await call('fsList', { path: 'relative/path' });
  assert.equal(r.ok, false);
  assert.equal((await call('hello', { protocolVersion: 0 })).ok, true);
});

/**
 * The outbox's guarantee, end to end: a phone that never heard back sends the
 * same message again, and the transcript holds it once.
 */
test('e2e: a resent message with the same client id is recorded once', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'idem-'));
  const s = (await call('createSession', { cwd: dir, title: 'idempotency' })).result as { id: string };
  await call('attach', { sessionId: s.id, sinceSeq: 0 });
  const first = await call('sendMessage', { sessionId: s.id, text: 'once', clientMessageId: 'phone-1' });
  const again = await call('sendMessage', { sessionId: s.id, text: 'once', clientMessageId: 'phone-1' });
  assert.deepEqual(first.result, { duplicate: false });
  assert.deepEqual(again.result, { duplicate: true });
  const replay = (await call('attach', { sessionId: s.id, sinceSeq: 0 })).result as { events: Array<{ event: { type: string; text?: string } }> };
  const copies = replay.events.filter((e) => e.event.type === 'user_message' && e.event.text === 'once');
  assert.equal(copies.length, 1);
});

test('e2e: a file uploads in chunks and lands beside the session', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'upload-'));
  const s = (await call('createSession', { cwd: dir, title: 'upload target' })).result as { id: string };
  const chunk = (offset: number, text: string, done = false) =>
    call('uploadChunk', { sessionId: s.id, uploadId: 'u1', name: 'log.txt', offset, data: Buffer.from(text).toString('base64'), done });
  assert.deepEqual((await chunk(0, 'part one, ')).result, { received: 10 });
  const done = (await chunk(10, 'part two', true)).result as { received: number; path: string };
  assert.equal(fs.readFileSync(done.path, 'utf8'), 'part one, part two');
  assert.ok(done.path.includes(s.id));
  const bad = await call('uploadChunk', { sessionId: 'no-such-chat', uploadId: 'u', name: 'x', offset: 0, data: '' });
  assert.equal(bad.ok, false);
});

test('e2e: a chat says which branch it works on', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'repo-'));
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature-x\n');
  const s = (await call('createSession', { cwd: dir, title: 'in a repo' })).result as { id: string };
  const r = (await call('workPlaces', { sessionId: s.id })).result as { places: Array<{ name: string; branch: string; current: boolean; worktree: boolean }> };
  assert.equal(r.places.length, 1);
  assert.equal(r.places[0].branch, 'feature-x');
  assert.equal(r.places[0].current, true);
  assert.equal(r.places[0].worktree, false);
  const plain = (await call('createSession', { cwd: fs.mkdtempSync(path.join(home, 'plain-')), title: 'no repo' })).result as { id: string };
  assert.deepEqual((await call('workPlaces', { sessionId: plain.id })).result, { places: [] });
});

test('e2e: a chat moves to another folder, and only to a real one', async () => {
  const a = fs.mkdtempSync(path.join(home, 'from-'));
  const b = fs.mkdtempSync(path.join(home, 'to-'));
  const s = (await call('createSession', { cwd: a, title: 'mover' })).result as { id: string };
  const moved = (await call('setSessionCwd', { sessionId: s.id, cwd: b })).result as { cwd: string };
  assert.equal(moved.cwd, b);
  assert.equal((await call('setSessionCwd', { sessionId: s.id, cwd: path.join(b, 'nope') })).ok, false);
  assert.equal((await call('setSessionCwd', { sessionId: s.id, cwd: 'relative/dir' })).ok, false);
});

test('e2e: raw bytes upload over plain HTTP, resumable by offset', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'raw-'));
  const s = (await call('createSession', { cwd: dir, title: 'raw upload' })).result as { id: string };
  const put = (offset: number, body: Buffer, done: boolean) =>
    fetch(`http://127.0.0.1:${port}/proxy/7790/upload?sessionId=${s.id}&uploadId=raw1&name=photo.jpg&offset=${offset}${done ? '&done=1' : ''}`, { method: 'PUT', body })
      .then(async (r) => ({ status: r.status, body: (await r.json()) as { ok: boolean; result?: { received: number; path?: string }; error?: string } }));
  const first = await put(0, Buffer.from('JPEG-part-1;'), false);
  assert.deepEqual(first.body.result, { received: 12 });
  const again = await put(0, Buffer.from('JPEG-part-1;'), false);
  assert.equal(again.body.result?.received, 12, 'a repeat writes nothing and says where to go on');
  const done = await put(12, Buffer.from('part-2'), true);
  assert.equal(fs.readFileSync(done.body.result!.path!, 'utf8'), 'JPEG-part-1;part-2');
  const bad = await fetch(`http://127.0.0.1:${port}/proxy/7790/upload?sessionId=nope&uploadId=x&name=y&offset=0`, { method: 'PUT', body: 'x' });
  assert.equal(bad.status, 404);
});

test('e2e: history answers with older events, read-only', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'history-'));
  const s = (await call('createSession', { cwd: dir, title: 'history source' })).result as { id: string };
  const r = await call('history', { sessionId: s.id, beforeSeq: 0, limit: 50 });
  assert.equal(r.ok, true, String(r.error));
  assert.deepEqual(r.result, { events: [], hasEarlier: false });
});

test('e2e: the feed answers with recent events across chats', async () => {
  const r = await call('feed', { limit: 50 });
  assert.equal(r.ok, true);
  const items = r.result as Array<{ sessionId: string; event: { event: { type: string } } }>;
  assert.ok(items.some((i) => i.event.event.type === 'user_message'), 'the idempotency test left a message');
});

test('e2e: plain HTTP /rpc works when WebSockets do not', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/proxy/${port}/rpc`, {
    method: 'POST',
    body: JSON.stringify({ id: 1, op: 'listSessions' }),
  });
  const body = (await res.json()) as { ok: boolean; result: unknown[] };
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.result));
});

/**
 * The feed is live, not only a snapshot: a phone following every chat hears
 * about a new message in one it never opened.
 */
test('e2e: the feed delivers new messages from chats the client never attached', async () => {
  const feedWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r, j) => { feedWs.once('open', r); feedWs.once('error', j); });
  const seen: Array<Record<string, unknown>> = [];
  const answered = new Promise<void>((resolve) => {
    feedWs.on('message', (d) => {
      const m = JSON.parse(String(d)) as Record<string, unknown>;
      if (m.kind === 'response' && m.id === 1) resolve();
      else if (m.kind === 'event') seen.push(m);
    });
  });
  feedWs.send(JSON.stringify({ id: 1, op: 'feed', limit: 5 }));
  await answered;
  const dir = fs.mkdtempSync(path.join(home, 'feed-'));
  const s = (await call('createSession', { cwd: dir, title: 'feed source' })).result as { id: string };
  await call('sendMessage', { sessionId: s.id, text: 'news for the feed', clientMessageId: 'feed-1' });
  await new Promise((r) => setTimeout(r, 300));
  const hit = seen.find((m) => m.sessionId === s.id && (m.event as { event: { text?: string } }).event.text === 'news for the feed');
  assert.ok(hit, `feed got ${seen.length} events, none of them the new message`);
  feedWs.close();
});

test('e2e: a board reaches the phone following it, takes its answer, and goes to a fork', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'board-'));
  const s = (await call('createSession', { cwd: dir, title: 'boarded' })).result as { id: string };
  assert.equal((await call('watchBoard', { sessionId: s.id })).result, null);
  assert.deepEqual((await call('boardAgents', { sessionId: s.id })).result, []);
  assert.equal((await call('watchBoard', { sessionId: 'nobody' })).ok, false);

  // Only Claude can write one, so this one is put where the server keeps it, for a chat it has not read yet.
  const other = (await call('createSession', { cwd: dir, title: 'asked' })).result as { id: string };
  const board = {
    updatedAt: 1, changes: [], lastChange: 0,
    tasks: [{ id: 'a', title: 'A', status: 'working', stages: ['Plan', 'Build'], stage: 0, updatedAt: 1, chatSeq: 0 }],
    decisions: [{ id: 'colour', title: 'Which?', options: ['Red', 'Blue'], askedAt: 1 }],
  };
  fs.writeFileSync(path.join(home, '.claude-persist', 'sessions', `${other.id}.board.json`), JSON.stringify(board));
  assert.deepEqual((await call('watchBoard', { sessionId: other.id })).result, board);
  const head = async () => ((await call('chatHeads')).result as Array<{ sessionId: string }>).filter((h) => h.sessionId === other.id);
  assert.deepEqual(await head(), [{ sessionId: other.id, ask: 'Which?', askedAt: 1 }]);

  const answer = { sessionId: other.id, text: 'Blue', clientMessageId: 'board-1', boardAnswer: { decisionId: 'colour', option: 'Blue' } };
  assert.equal((await call('sendMessage', answer)).ok, true);
  const told = () => pushes.filter((p) => p.kind === 'board' && p.sessionId === other.id);
  assert.equal((told().at(-1)?.board as typeof board & { decisions: Array<{ answer?: string }> }).decisions[0].answer, 'Blue');
  assert.ok((await head()).every((h) => !('ask' in h)), 'an answered question is not asked in the list');

  const before = told().length;
  await call('unwatchBoard', { sessionId: other.id });
  await call('deleteSession', { sessionId: other.id });
  assert.equal(told().length, before, 'a phone that stopped following hears nothing more');
  assert.equal(fs.existsSync(path.join(home, '.claude-persist', 'sessions', `${other.id}.board.json`)), false);
});

test('e2e: a phone on the board is sent what was asked, without attaching to the chat', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'talk-'));
  const s = (await call('createSession', { cwd: dir, title: 'talking' })).result as { id: string };
  // A connection of its own: the shared one follows the feed, which carries chat events.
  const phone = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r, j) => { phone.once('open', r); phone.once('error', j); });
  const got: Array<Record<string, unknown>> = [];
  phone.on('message', (d) => got.push(JSON.parse(String(d)) as Record<string, unknown>));
  let id = 0;
  const ask = async (op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const mine = ++id;
    phone.send(JSON.stringify({ id: mine, op, ...args }));
    for (let i = 0; i < 200; i++) {
      const answer = got.find((m) => m.kind === 'response' && m.id === mine);
      if (answer) return answer;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no answer to ${op}`);
  };
  try {
    await ask('watchBoard', { sessionId: s.id });
    assert.deepEqual((await ask('talk', { sessionId: s.id, sinceSeq: -1 })).result, {
      replies: [], asked: [], activity: { running: false, agents: 0, background: 0, byTask: {}, work: {} },
    });
    await ask('sendMessage', { sessionId: s.id, text: 'How is it going?', clientMessageId: 'talk-1' });
    const talk = got.filter((m) => m.kind === 'talk' && m.sessionId === s.id);
    assert.deepEqual((talk.at(-1)?.asked as Array<{ text: string }>).map((m) => m.text), ['How is it going?']);
    assert.equal(got.some((m) => m.kind === 'event'), false, 'none of the chat itself');
    const after = (await ask('talk', { sessionId: s.id, sinceSeq: -1 })).result as { asked: unknown[] };
    assert.equal(after.asked.length, 1);
    assert.equal((await ask('talk', { sessionId: 'nobody', sinceSeq: -1 })).ok, false);
  } finally {
    phone.close();
  }
});

test('e2e: one chat moves to another account and the others stay where they are', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'acct-'));
  const a = (await call('createSession', { cwd: dir, title: 'stays' })).result as { id: string; account?: string };
  const b = (await call('createSession', { cwd: dir, title: 'moves' })).result as { id: string };
  const second = path.join(home, '.claude-accounts', 'second');
  const moved = await call('setSessionAccount', { sessionId: b.id, configDir: second });
  assert.equal(moved.ok, true, String(moved.error));
  const list = (await call('listSessions')).result as Array<{ id: string; account?: string; accountDir?: string | null }>;
  const of = (id: string) => list.find((s) => s.id === id);
  assert.equal(of(b.id)?.account, 'second');
  assert.equal(of(b.id)?.accountDir, second);
  assert.equal(of(a.id)?.accountDir, null, 'the other chat is still on the default');
  assert.equal((await call('setSessionAccount', { sessionId: b.id, configDir: '/nowhere' })).ok, false);
  // Choosing an account for everything brings every chat to it.
  await call('setAccount', { configDir: second });
  const after = (await call('listSessions')).result as Array<{ id: string; accountDir?: string | null }>;
  assert.equal(after.find((s) => s.id === a.id)?.accountDir, second);
  await call('setAccount', { configDir: null });
  const back = (await call('listSessions')).result as Array<{ id: string; accountDir?: string | null }>;
  assert.equal(back.find((s) => s.id === b.id)?.accountDir, null, 'and none keeps its own');
});

test('e2e: each account keeps the share of its plan it is told to', async () => {
  const second = path.join(home, '.claude-accounts', 'second');
  const set = await call('setAccountReserve', { configDir: second, percent: 20 });
  assert.equal(set.ok, true, String(set.error));
  const reserveOf = (list: unknown, dir: string | null) =>
    (list as Array<{ configDir: string | null; reservePercent?: number }>).find((a) => a.configDir === dir)?.reservePercent;
  assert.equal(reserveOf(set.result, second), 20);
  const listed = (await call('listAccounts')).result;
  assert.equal(reserveOf(listed, second), 20);
  assert.equal(reserveOf(listed, null), 0, 'the others keep none');
  // Out of range is brought into range; an account that does not exist is refused.
  assert.equal(reserveOf((await call('setAccountReserve', { configDir: second, percent: 500 })).result, second), 90);
  assert.equal((await call('setAccountReserve', { configDir: '/nowhere', percent: 10 })).ok, false);
  await call('setAccountReserve', { configDir: second, percent: 0 });
});

test('e2e: Codex accounts are listed, read, chosen per chat, and keep their reserve', async () => {
  const second = path.join(home, '.codex-accounts', 'second');
  const listed = (await call('listCodexAccounts')).result as Array<{ name: string; configDir: string | null; signedIn: boolean; email?: string }>;
  assert.deepEqual(
    listed.map((a) => [a.name, a.configDir, a.signedIn, a.email]),
    [
      ['default', null, true, 'me@example.com'],
      ['second', second, true, 'second@example.com'],
    ],
  );
  const status = (await call('codexStatus')).result as { installed: boolean; signedIn: boolean; limits: Array<{ window: string }> };
  assert.equal(status.installed, true);
  assert.equal(status.signedIn, true);
  assert.deepEqual(status.limits.map((l) => l.window), ['five_hour', 'weekly']);
  const models = (await call('listCodexModels')).result as Array<{ value: string }>;
  assert.deepEqual(models.map((m) => m.value), ['gpt-big', 'gpt-mini']);

  const set = await call('setCodexAccountReserve', { configDir: second, percent: 20 });
  assert.equal(set.ok, true, String(set.error));
  const reserveOf = (list: unknown, dir: string | null) =>
    (list as Array<{ configDir: string | null; reservePercent?: number }>).find((a) => a.configDir === dir)?.reservePercent;
  assert.equal(reserveOf(set.result, second), 20);
  const again = (await call('listCodexAccounts')).result;
  assert.equal(reserveOf(again, second), 20);
  assert.equal(reserveOf(again, null), 0, 'the others keep none');
  assert.equal(reserveOf((await call('setCodexAccountReserve', { configDir: second, percent: 500 })).result, second), 90);
  assert.equal((await call('setCodexAccountReserve', { configDir: '/nowhere', percent: 10 })).ok, false);
  await call('setCodexAccountReserve', { configDir: second, percent: 0 });
  assert.ok(pushes.some((p) => p.kind === 'codexAccounts'), 'clients hear of the change');

  const dir = fs.mkdtempSync(path.join(home, 'codex-acct-'));
  const a = (await call('createSession', { cwd: dir, title: 'codex stays' })).result as { id: string };
  const b = (await call('createSession', { cwd: dir, title: 'codex moves' })).result as { id: string };
  const moved = await call('setSessionCodexAccount', { sessionId: b.id, configDir: second });
  assert.equal(moved.ok, true, String(moved.error));
  assert.equal((moved.result as { codexAccount?: string }).codexAccount, 'second');
  const sessions = (await call('listSessions')).result as Array<{ id: string; codexAccountDir?: string | null }>;
  assert.equal(sessions.find((s) => s.id === b.id)?.codexAccountDir, second);
  assert.equal(sessions.find((s) => s.id === a.id)?.codexAccountDir, null, 'the other chat is still on the default');
  assert.equal((await call('setSessionCodexAccount', { sessionId: b.id, configDir: '/nowhere' })).ok, false);
  const chosen = (await call('setCodexAccount', { configDir: second })).result as Array<{ configDir: string | null; active: boolean }>;
  assert.equal(chosen.find((x) => x.active)?.configDir, second);
  const after = (await call('listSessions')).result as Array<{ id: string; codexAccountDir?: string | null }>;
  assert.equal(after.find((s) => s.id === a.id)?.codexAccountDir, second, 'choosing for everything brings every chat');
  await call('setCodexAccount', { configDir: null });
});

test('e2e: a Codex account signs in with a device code from the phone', async () => {
  const third = path.join(home, '.codex-accounts', 'third');
  const before = pushes.length;
  const started = await call('startCodexLogin', { name: 'third' });
  assert.equal(started.ok, true, String(started.error));
  const login = started.result as { loginId: string; url: string; userCode: string };
  assert.equal(login.url, 'https://auth.openai.com/codex/device');
  assert.equal(login.userCode, 'ABCD-1234');
  const deadline = Date.now() + 10_000;
  const signedIn = (): boolean =>
    pushes
      .slice(before)
      .some(
        (p) =>
          p.kind === 'codexAccounts' &&
          (p.accounts as Array<{ configDir: string | null; signedIn: boolean }>).some((a) => a.configDir === third && a.signedIn),
      );
  while (!signedIn() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(signedIn(), 'a codexAccounts push shows it signed in');
  const listed = (await call('listCodexAccounts')).result as Array<{ configDir: string | null; email?: string }>;
  assert.equal(listed.find((a) => a.configDir === third)?.email, 'new@example.com');
  assert.equal((await call('startCodexLogin', { name: 'Bad Name' })).ok, false);
});
