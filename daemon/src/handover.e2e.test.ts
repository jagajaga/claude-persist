// Updating the daemon while a chat works, with real daemons and a stand-in
// Codex whose turn goes on until it is told to finish: the turn must not
// notice, and nobody following it may lose a word.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { makesWay } from './handover.js';
import type { PersistedEvent, SessionInfo } from '@claude-persist/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
type Msg = Record<string, unknown>;
const undo: Array<() => void | Promise<void>> = [];
after(async () => {
  for (const f of undo.reverse()) await f();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, get: () => T | undefined | false | null | Promise<T | undefined | false | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await get();
    if (got) return got;
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await sleep(25);
  }
}
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch {
    return false;
  }
};

async function machine(env: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-live-'));
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  const bin = path.join(home, 'codex');
  fs.writeFileSync(bin, `#!/bin/sh\nFAKE_CODEX_WORK=${work} exec ${process.execPath} ${path.join(here, '..', 'fixtures', 'fake-codex.mjs')} "$@"\n`, { mode: 0o755 });
  // Claude Code is found on PATH, Antigravity by its setting.
  for (const kind of ['claude', 'agy']) {
    fs.writeFileSync(path.join(home, kind), `#!/bin/sh\nENGINE_WORK=${work} exec ${process.execPath} ${path.join(here, '..', 'fixtures', 'working-engine.mjs')} ${kind} "$@"\n`, { mode: 0o755 });
  }
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const pids: number[] = [];
  undo.push(async () => {
    for (const p of pids) if (running(p)) process.kill(p, 'SIGKILL');
    // The keeper and the engines, which outlive them.
    for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number)) {
      try {
        if (fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(`HOME=${home}\0`)) process.kill(p, 'SIGKILL');
      } catch {
        // gone, or not ours
      }
    }
    await sleep(200);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const log = (): string => {
    try {
      return fs.readFileSync(path.join(home, '.claude-persist', 'daemon.log'), 'utf8');
    } catch {
      return '';
    }
  };
  const start = (version: string, takeover: boolean): ChildProcess => {
    const child = spawn(process.execPath, [path.join(here, 'main.js')], {
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PERSIST_GATEWAY_PORT: String(port), CLAUDE_PERSIST_CODEX: bin, CLAUDE_PERSIST_AGY: path.join(home, 'agy'), PATH: `${home}:${process.env.PATH ?? ''}`, CLAUDE_PERSIST_VERSION: version, ...env, ...(takeover ? { CLAUDE_PERSIST_TAKEOVER: '1' } : {}) },
      stdio: 'ignore',
    });
    pids.push(child.pid!);
    return child;
  };
  /** A phone: connects again by itself, as the app does, and keeps all it is sent. */
  const phone = () => {
    const got: Msg[] = [];
    const waiting = new Map<number, (m: Msg) => void>();
    let ws: WebSocket;
    let id = 1;
    let over = false;
    let connects = 0;
    const connect = (): void => {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('open', () => connects++);
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as Msg;
        if (m.kind === 'response') waiting.get(m.id as number)?.(m);
        else got.push(m);
      });
      ws.on('error', () => undefined);
      ws.on('close', () => {
        // As the app does: what was not answered is given up at once, and asked again.
        for (const [n, tell] of [...waiting]) tell({ id: n, ok: false, error: 'connection lost' });
        if (!over) setTimeout(connect, 50);
      });
    };
    connect();
    undo.push(() => {
      over = true;
      ws.terminate();
    });
    const call = async <T = Msg>(op: string, args: Msg = {}): Promise<T> => {
      await until('a connection', () => ws.readyState === ws.OPEN);
      const n = id++;
      const m = await new Promise<Msg>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no answer to ${op}`)), 10_000);
        waiting.set(n, (x) => {
          waiting.delete(n);
          clearTimeout(t);
          resolve(x);
        });
        ws.send(JSON.stringify({ id: n, op, ...args }));
      });
      if (!m.ok) throw new Error(String(m.error));
      return m.result as T;
    };
    return { got, call, connects: () => connects };
  };
  return {
    home, work, port, log, start, phone, pids,
    pidServing: async (p: ReturnType<typeof phone>): Promise<number> => (await p.call<{ pid: number }>('hello', { protocolVersion: 0 })).pid,
    turns: (): string[] => (fs.existsSync(path.join(work, 'turns')) ? fs.readFileSync(path.join(work, 'turns'), 'utf8').trim().split('\n') : []),
    finish: (text: string): void => fs.writeFileSync(path.join(work, `finish-${text}`), ''),
    events: (chat: string): PersistedEvent[] =>
      fs.readFileSync(path.join(home, '.claude-persist', 'sessions', `${chat}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as PersistedEvent),
  };
}

const ticks = (got: Msg[], chat: string): number[] =>
  got.filter((m) => m.kind === 'delta' && m.sessionId === chat).flatMap((m) => [...String(m.text).matchAll(/tick(\d+)/g)].map((x) => Number(x[1])));

test('an update during a turn: it goes on, is followed as before, and the chat moves when it is done', { timeout: 150_000 }, async () => {
  const m = await machine();
  const old = m.start('1.0.1', false);
  const phone = m.phone();
  const chat = async (title: string): Promise<string> => (await phone.call<SessionInfo>('createSession', { cwd: m.work, title, engine: 'codex' })).id;
  const [busy, idle, untouched] = [await chat('busy'), await chat('idle'), await chat('untouched')];
  await phone.call('sendMessage', { sessionId: idle, text: 'short' });
  m.finish('short');
  await until('the short turn', () => m.events(idle).some((e) => e.event.type === 'result'));
  await phone.call('attach', { sessionId: busy, sinceSeq: 0 });
  await phone.call('macHello', { run: 'r1', name: 'MacBook' });
  await phone.call('sendMessage', { sessionId: busy, text: 'long' });
  await until('ticks', () => ticks(phone.got, busy).length > 3);
  // On the Mac when the update comes.
  fs.writeFileSync(path.join(m.work, 'call-mac.json'), JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run', arguments: { command: 'uname', why: 'x' } } }));
  const asked = await until('the Mac asked', () => phone.got.find((p) => p.kind === 'mac_call'));

  const next = m.start('1.0.2', true);
  await until('the new one serving', async () => (await m.pidServing(phone).catch(() => 0)) === next.pid);
  assert.ok(running(old.pid!), 'the old one still works on the chat');
  assert.equal(phone.connects(), 2, 'the phone connected once more, and that was all');
  // The list of chats has one writer, or the old one's copy would undo what the new one adds.
  const writers = new Set<string>();
  const watching = fs.watch(path.join(m.home, '.claude-persist'), (_, file) => {
    const pid = /^registry\.json\.tmp-(\d+)$/.exec(file ?? '')?.[1];
    if (pid) writers.add(pid);
  });

  // The list, and the chat, as if nothing had happened.
  const list = await phone.call<SessionInfo[]>('listSessions');
  assert.deepEqual(list.map((s) => s.title).sort(), ['busy', 'idle', 'untouched']);
  assert.equal(list.find((s) => s.id === busy)?.status, 'running');
  const seen = m.events(busy).length;
  const attached = await phone.call<{ events: PersistedEvent[] }>('attach', { sessionId: busy, sinceSeq: 0 });
  assert.deepEqual(attached.events.map((e) => e.seq), [...Array(seen).keys()]);
  const from = phone.got.length;
  await until('ticks through the new one', () => ticks(phone.got.slice(from), busy).length > 5);

  // The Mac is back with the new one, and its answer reaches the turn that asked before.
  assert.deepEqual(await phone.call('macHello', { run: 'r1', name: 'MacBook' }), { calls: [asked.callId] });
  await phone.call('macResult', { callId: asked.callId, text: 'Darwin' });
  assert.match(await until('the answer in the turn', () => fs.existsSync(path.join(m.work, 'answer-mac.json')) && fs.readFileSync(path.join(m.work, 'answer-mac.json'), 'utf8')), /Darwin/);
  // And a call made after the update.
  phone.got.length = 0;
  fs.rmSync(path.join(m.work, 'answer-mac.json'));
  fs.writeFileSync(path.join(m.work, 'call-mac.json'), JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'devices', arguments: {} } }));
  const again = await until('the Mac asked again', () => phone.got.find((p) => p.kind === 'mac_call'));
  assert.equal(again.title, 'busy');
  await phone.call('macResult', { callId: again.callId, text: 'a stick' });
  await until('that answer too', () => fs.existsSync(path.join(m.work, 'answer-mac.json')));

  // Its task board, written by the turn and followed from the phone.
  await phone.call('watchBoard', { sessionId: busy });
  fs.writeFileSync(path.join(m.work, 'call-taskboard.json'), JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update', arguments: { note: 'half way' } } }));
  await until('the board', () => phone.got.some((p) => p.kind === 'board' && JSON.stringify(p.board).includes('half way')));

  // A change to it from here is the holder's to make, and shows here.
  await phone.call('renameSession', { sessionId: busy, title: 'renamed' });
  assert.equal((await phone.call<SessionInfo[]>('listSessions')).find((s) => s.id === busy)?.title, 'renamed');

  // The other chats are the new one's already.
  await until('the idle chat moved', () => m.log().includes(`session ${idle} moved here`));
  await phone.call('sendMessage', { sessionId: idle, text: 'second' });
  m.finish('second');
  await until('a turn in the moved chat', () => m.events(idle).filter((e) => e.event.type === 'result').length === 2);
  await phone.call('sendMessage', { sessionId: untouched, text: 'third' });
  m.finish('third');

  assert.ok(running(old.pid!));
  m.finish('long');
  await until('the old one leaving', () => !running(old.pid!), 80_000);
  watching.close();
  assert.deepEqual([...writers], [String(next.pid)]);
  const types = m.events(busy).map((e) => e.event.type);
  assert.equal(types.filter((t) => t === 'result').length, 1);
  assert.ok(!JSON.stringify(m.events(busy)).includes('restarted'), 'nothing says it was cut off');
  assert.ok(phone.got.some((p) => p.kind === 'event' && p.sessionId === busy && (p.event as PersistedEvent).event.type === 'result'), 'the phone saw it end');
  assert.equal(m.turns().filter((t) => t.endsWith(' long')).length, 1, 'the turn ran once');

  // It is an ordinary chat of the new one now: same conversation, numbered on.
  await phone.call('sendMessage', { sessionId: busy, text: 'after' });
  m.finish('after');
  await until('a turn after the move', () => m.events(busy).filter((e) => e.event.type === 'result').length === 2);
  for (const id of [busy, idle, untouched]) assert.deepEqual(m.events(id).map((e) => e.seq), m.events(id).map((_, i) => i), 'no event lost or written twice');
  assert.equal((await phone.call<SessionInfo[]>('listSessions')).find((s) => s.id === busy)?.title, 'renamed');
  assert.deepEqual(fs.readdirSync(path.join(m.home, '.claude-persist', 'held')), []);
  assert.ok(!/uncaught|unhandled/.test(m.log()), m.log());
});

test('idle chats open at an update are the new version\'s from then on: the old one opens none of them again as it leaves', { timeout: 60_000 }, async () => {
  const m = await machine();
  const old = m.start('1.0.1', false);
  const phone = m.phone();
  const chats: string[] = [];
  for (let i = 0; i < 5; i++) chats.push((await phone.call<SessionInfo>('createSession', { cwd: m.work, title: `idle ${i}`, engine: 'codex' })).id);
  for (const sessionId of chats) await phone.call('attach', { sessionId, sinceSeq: 0 });
  // One at work keeps the old one for a second: long enough for what the others left behind to go off.
  await phone.call('sendMessage', { sessionId: chats[0], text: 'long' });
  await until('ticks', () => ticks(phone.got, chats[0]!).length > 3);
  // Opening a chat counts its archives and leaves the count behind: that shows who was opened.
  const file = (chat: string, end: string): string => path.join(m.home, '.claude-persist', 'sessions', `${chat}.${end}`);
  for (const chat of chats) fs.writeFileSync(file(chat, 'jsonl.1'), '\n');
  const next = m.start('1.0.2', true);
  await until('the new one serving', async () => (await m.pidServing(phone).catch(() => 0)) === next.pid);
  assert.ok(running(old.pid!));
  assert.ok(fs.existsSync(file(chats[0]!, 'counts.json')), 'counted before it took over');
  for (const chat of chats) fs.rmSync(file(chat, 'counts.json'), { force: true });
  await until('the old one leaving', () => !running(old.pid!), 20_000);
  assert.deepEqual(chats.slice(1).filter((chat) => fs.existsSync(file(chat, 'counts.json'))), []);
  await until('word of it', () => / has left/.test(m.log()));
  assert.doesNotMatch(m.log(), /still open/);
  assert.doesNotMatch(m.log(), /uncaught|unhandled/);
  for (const sessionId of chats) await phone.call('attach', { sessionId, sinceSeq: 0 });
});

test('two updates in a row, and an older version that crashes: its turn is taken up again', { timeout: 150_000 }, async () => {
  const m = await machine({ CLAUDE_PERSIST_KEEPER: '0' });
  const first = m.start('1.0.1', false);
  const phone = m.phone();
  const a = (await phone.call<SessionInfo>('createSession', { cwd: m.work, title: 'a', engine: 'codex' })).id;
  await phone.call('sendMessage', { sessionId: a, text: 'one' });
  await until('a working', () => m.turns().length === 1);
  const second = m.start('1.0.2', true);
  await until('second serving', async () => (await m.pidServing(phone).catch(() => 0)) === second.pid);
  const b = (await phone.call<SessionInfo>('createSession', { cwd: m.work, title: 'b', engine: 'codex' })).id;
  await phone.call('sendMessage', { sessionId: b, text: 'two' });
  await until('b working', () => m.turns().length === 2);
  const third = m.start('1.0.3', true);
  await until('third serving', async () => (await m.pidServing(phone).catch(() => 0)) === third.pid);
  assert.ok(running(first.pid!) && running(second.pid!), 'each still finishes its own chat');
  const status = async (id: string): Promise<string | undefined> => (await phone.call<SessionInfo[]>('listSessions')).find((s) => s.id === id)?.status;
  assert.deepEqual([await status(a), await status(b)], ['running', 'running']);
  m.finish('two');
  await until('the second leaving', () => !running(second.pid!), 60_000);
  assert.equal(await status(a), 'running');

  first.kill('SIGKILL');
  await until('the turn queued to go on', () => fs.existsSync(path.join(m.home, '.claude-persist', 'sessions', `${a}.jsonl`)) && JSON.stringify(m.events(a)).includes('sent automatically'));
  assert.deepEqual(m.events(a).map((e) => e.seq), m.events(a).map((_, i) => i));
  assert.ok(running(third.pid!));
});

test('the new version dies while the old one still works: it is started again, and nothing stops', { timeout: 150_000 }, async () => {
  const m = await machine({ CLAUDE_PERSIST_KEEPER: '0' });
  const old = m.start('1.0.1', false);
  const phone = m.phone();
  const id = (await phone.call<SessionInfo>('createSession', { cwd: m.work, title: 'a', engine: 'codex' })).id;
  await phone.call('sendMessage', { sessionId: id, text: 'one' });
  await until('working', () => m.turns().length === 1);
  const next = m.start('1.0.2', true);
  await until('the new one serving', async () => (await m.pidServing(phone).catch(() => 0)) === next.pid);
  next.kill('SIGKILL');
  const pid = await until('somebody serving again', async () => {
    const p = await m.pidServing(phone).catch(() => 0);
    return p !== next.pid && p;
  }, 40_000);
  m.pids.push(pid);
  assert.notEqual(pid, old.pid);
  assert.equal((await phone.call<{ version: string }>('hello', { protocolVersion: 0 })).version, '1.0.2');
  assert.equal((await phone.call<SessionInfo[]>('listSessions'))[0]?.status, 'running');
  m.finish('one');
  await until('the turn done', () => m.events(id).some((e) => e.event.type === 'result'));
  assert.equal(m.turns().length, 1);
  assert.ok(!JSON.stringify(m.events(id)).includes('restarted'));
});

test('a version that cannot hand over, or none at all, is simply started or left alone', { timeout: 30_000 }, async () => {
  const m = await machine();
  const only = m.start('1.0.1', true);
  const phone = m.phone();
  await until('serving', async () => (await m.pidServing(phone).catch(() => 0)) === only.pid);
  const late = m.start('1.0.1', false);
  await until('the second one giving way', () => !running(late.pid!));
  assert.equal(await m.pidServing(phone), only.pid);
  // Each window that reconnects in the moment between two daemons starts one.
  const [next, ...more] = ['1.0.2', '1.0.2', '1.0.2', '1.0.1'].map((v) => m.start(v, true));
  await until('all but one giving way', () => [next!, ...more].filter((c) => running(c.pid!)).length === 1 && !running(only.pid!));
  assert.equal(m.log().split('handing over to').length - 1, 1, m.log());
  const again = m.start('1.0.2', true);
  await until('one more giving way', () => !running(again.pid!)).catch((e: Error) => { throw new Error(`${e.message}; started ${[only, late, next!, ...more, again].map((c) => `${c.pid}${running(c.pid!) ? ' (runs)' : ''}`).join(', ')}\n${m.log()}`); });
  assert.equal(m.log().split('handing over to').length - 1, 1);
  await assert.rejects(phone.call('handover', { pid: process.pid, entry: '', version: null }), /cannot hand over/, 'not for a phone to ask');
});

type Engine = 'claude' | 'codex' | 'gemini';
/** What the server goes through under a turn: when it is over, `m.serving` is another daemon. */
const under: Record<string, (m: Awaited<ReturnType<typeof machine>>, old: ChildProcess) => ChildProcess> = {
  update: (m) => m.start('1.0.2', true),
  restart: (m, old) => {
    old.kill('SIGTERM');
    old.once('exit', () => (after_ = m.start('1.0.1', false)));
    return old;
  },
  crash: (m, old) => {
    old.once('exit', () => (after_ = m.start('1.0.1', false)));
    old.kill('SIGKILL');
    return old;
  },
};
let after_: ChildProcess | null = null;

for (const engine of ['claude', 'codex', 'gemini'] as Engine[]) {
  for (const what of Object.keys(under)) {
    test(`${what} in the middle of a ${engine} turn: the turn goes on in the new server, with its open question`, { timeout: 150_000 }, async () => {
      after_ = null;
      const m = await machine();
      const old = m.start('1.0.1', false);
      const phone = m.phone();
      const id = (await phone.call<SessionInfo>('createSession', { cwd: m.work, title: 'a', engine })).id;
      await phone.call('attach', { sessionId: id, sinceSeq: 0 });
      await phone.call('sendMessage', { sessionId: id, text: 'one' });
      await until('ticks', () => ticks(phone.got, id).length > 3);
      fs.writeFileSync(path.join(m.work, 'ask'), 'x');
      const card = (await until('the question', () => m.events(id).find((e) => e.event.type === 'permission_request'))).event as { requestId: string };
      if (engine === 'claude') {
        fs.writeFileSync(path.join(m.work, 'fork'), '');
        await until('a subagent', () => phone.got.some((g) => g.kind === 'agents' && (g.agents as unknown[]).length === 1));
      }
      await sleep(300);

      const started = under[what]!(m, old);
      const next = await until('the next daemon', () => after_ ?? (what === 'update' ? started : null));
      await until('it serving', async () => (await m.pidServing(phone).catch(() => 0)) === next.pid);
      await until('the old one gone, long before the turn is', () => !running(old.pid!), 5_000);

      const info = (await phone.call<SessionInfo[]>('listSessions')).find((s) => s.id === id)!;
      assert.equal(info.status, 'running', m.log() + JSON.stringify(info));
      const from = phone.got.length;
      await phone.call('attach', { sessionId: id, sinceSeq: 0 });
      if (engine === 'claude') {
        await until('the subagent in the new server', () => phone.got.slice(from).some((g) => g.kind === 'agents' && (g.agents as Array<{ description: string }>)[0]?.description === 'Look around'));
        fs.writeFileSync(path.join(m.work, 'forked'), '');
        await until('its end', () => phone.got.slice(from).some((g) => g.kind === 'agents' && (g.agents as unknown[]).length === 0));
      }
      const seen = await until('ticks from the new server', () => {
        const t = ticks(phone.got.slice(from), id);
        return t.length > 5 && t;
      });
      assert.deepEqual(seen, seen.map((_, i) => seen[0]! + i), 'none lost or repeated');

      // The question is the one already in the chat, and its answer reaches the turn.
      assert.equal(m.events(id).filter((e) => e.event.type === 'permission_request').length, 1, 'not asked twice');
      await phone.call('permission', { sessionId: id, requestId: card.requestId, allow: true });
      assert.equal(await until('the answer', () => fs.existsSync(path.join(m.work, 'answered')) && fs.readFileSync(path.join(m.work, 'answered'), 'utf8')), 'allow');

      m.finish('one');
      await until('the end of the turn', () => m.events(id).some((e) => e.event.type === 'result'));
      const events = m.events(id);
      assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i));
      const count = (type: string): number => events.filter((e) => e.event.type === type).length;
      assert.deepEqual([count('user_message'), count('tool_use'), count('tool_result'), count('permission_resolved'), count('result')], [1, 1, 1, 1, 1], JSON.stringify(events.map((e) => e.event.type)));
      assert.ok(!JSON.stringify(events).includes('restart'), 'nothing says it was cut off');
      assert.equal(m.turns().length, 1, 'the turn ran once');
      const said = events.filter((e) => e.event.type === 'assistant_text').map((e) => (e.event as { text: string }).text).join('');
      assert.match(said, /Done with one\.$/);
      if (engine === 'gemini') assert.deepEqual([...said.matchAll(/tick(\d+)/g)].map((x) => Number(x[1])).slice(0, 10), [...Array(10).keys()], 'the text has its beginning');

      // And the next message.
      await phone.call('sendMessage', { sessionId: id, text: 'two' });
      m.finish('two');
      await until('another turn', () => m.events(id).filter((e) => e.event.type === 'result').length === 2);
      if (what === 'update') {
        // Quiet now: the old engine makes way, and the chat goes on in a new one.
        const enginePid = (): number[] => m.turns().map((t) => Number(t.split(' ')[0]));
        const oldEngine = enginePid().at(-1)!;
        await until('the old engine gone', () => !running(oldEngine), 75_000).catch((e: Error) => { throw new Error(`${e.message}\n${m.log()}`); });
        await phone.call('sendMessage', { sessionId: id, text: 'three' });
        m.finish('three');
        await until('a turn of the new engine', () => m.events(id).filter((e) => e.event.type === 'result').length === 3);
        assert.ok(enginePid().at(-1) !== oldEngine);
      }
      assert.ok(!/uncaught|unhandled|could not go on/.test(m.log()), m.log());
    });
  }
}

test('the machine restarts in the middle of a turn: engines gone, it is carried on as before', { timeout: 60_000 }, async () => {
  const m = await machine();
  const old = m.start('1.0.1', false);
  const phone = m.phone();
  const [busy, idle] = await Promise.all(['a', 'b'].map(async (title) => (await phone.call<SessionInfo>('createSession', { cwd: m.work, title, engine: 'claude' })).id)) as [string, string];
  await phone.call('sendMessage', { sessionId: idle, text: 'short' });
  m.finish('short');
  await until('the short turn', () => m.events(idle).some((e) => e.event.type === 'result'));
  await phone.call('sendMessage', { sessionId: busy, text: 'one' });
  await until('working', () => m.turns().length === 2);
  await sleep(300);
  old.kill('SIGTERM');
  await until('it gone', () => !running(old.pid!));
  const keeper = Number(/keeper started \(pid (\d+)\)/.exec(m.log())![1]);
  process.kill(keeper, 'SIGKILL');
  const engine = Number(m.turns()[1]!.split(' ')[0]);
  await until('the engine gone with it', () => !running(engine));

  m.start('1.0.1', false);
  await until('it saying so', () => JSON.stringify(m.events(busy)).includes('restarted mid-turn'), 10_000);
  await sleep(500);
  assert.equal((await phone.call<SessionInfo[]>('listSessions')).find((s) => s.id === busy)?.status, 'running');
  assert.ok(fs.existsSync(path.join(m.home, '.claude-persist', 'sessions', `${busy}.pending.json`)), 'it is to be sent again');
  assert.ok(!JSON.stringify(m.events(idle)).includes('restarted'), 'nothing was under way there');
});

for (const update of [false, true]) {
  test(`the port is still taken after ${update ? 'an update' : 'a restart'}: the chats go on without it, and phones are back once it is free`, { timeout: 60_000 }, async () => {
    const m = await machine(update ? {} : { CLAUDE_PERSIST_KEEPER: '0' });
    const old = m.start('1.0.1', false);
    const phone = m.phone();
    const id = (await phone.call<SessionInfo>('createSession', { cwd: m.work, title: 'a', engine: 'claude' })).id;
    await phone.call('sendMessage', { sessionId: id, text: 'one' });
    await until('working', () => m.turns().length === 1);
    // Whoever has the port next, before the new daemon does.
    let next: ChildProcess;
    const other = net.createServer((s) => s.destroy());
    const take = (async () => {
      for (;;) {
        const got = await new Promise<boolean>((r) => other.once('error', () => r(false)).listen(m.port, '127.0.0.1', () => r(true)));
        if (got) return;
      }
    })();
    undo.push(() => void other.close());
    if (update) next = m.start('1.0.2', true);
    else {
      old.kill('SIGTERM');
      await take;
      next = m.start('1.0.1', false);
    }
    await take;
    await until('it serving', () => m.log().includes(`(pid ${next.pid})`));
    if (update) m.finish('one');
    // Cut off and sent again, or simply gone on: either way without the port.
    await until('the chat going on', () => (update ? m.events(id).some((e) => e.event.type === 'result') : m.turns().length === 2), 20_000);
    assert.ok(!m.log().split('listening on http')[2], 'the port was not had yet');
    assert.ok(!/uncaught|unhandled/.test(m.log()), m.log());
    other.close();
    await until('the phone back', async () => (await m.pidServing(phone).catch(() => 0)) === next.pid, 10_000);
  });
}

test('a version gives way only to a newer one', () => {
  assert.deepEqual(
    [['1.0.9', '1.0.10'], ['1.0.9', '1.1.0'], ['1.0.9', '1.0.9'], ['1.0.10', '1.0.9'], ['2.0.0', '1.9.9'], [null, '1.0.0'], ['1.0.0', null]].map(([a, b]) => makesWay(a ?? null, b ?? null)),
    [true, true, false, false, false, true, true],
  );
});
