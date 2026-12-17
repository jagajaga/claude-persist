import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ChatEvent } from '@claude-persist/shared';
import { DONT_SEND, DONT_START, Hands, MAX_OPEN_ASKS, MAX_TASK_CHARS, SEND, START, START_FREELY, type ChatView, type HandsHost, type Question } from './hands.js';
import { dispatchHandsMessage, handsConfig, startHandsServer } from './handsMcp.js';

const KEY = 'k'.repeat(40);

function setup(file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hands-')), 'jobs.json')) {
  const chats = new Map<string, ChatView>();
  const cards = new Map<string, { chatId: string; question: Question; raised: boolean; settle: (allow: boolean, answer?: string) => void }>();
  const sent: Array<{ chatId: string; text: string }> = [];
  const stopped: string[] = [];
  const modes: string[] = [];
  const add = (id: string, title = id): ChatView => {
    const view: ChatView = { id, title, folder: '/work', lastActivityAt: 0, status: 'idle', busy: false, retryAt: null, waiting: [] };
    chats.set(id, view);
    return view;
  };
  const host: HandsHost = {
    chats: () => [...chats.values()],
    chat: (id) => chats.get(id) ?? null,
    create: (_folder, title) => add(`job-${chats.size}`, title).id,
    ask(chatId, requestId, question, settle, raised) {
      cards.set(requestId, { chatId, question, settle, raised });
      chats.get(chatId)!.waiting.push({ requestId, text: question.question });
    },
    withdraw(_chatId, requestId) {
      cards.get(requestId)!.settle(false);
      cards.delete(requestId);
    },
    send: (chatId, text) => void sent.push({ chatId, text }),
    stop: (chatId) => void stopped.push(chatId),
    setMode: (_chatId, mode) => void modes.push(mode),
    talk: () => ({ replies: [{ seq: 1, at: 0, text: 'All done.\nMore.', prompts: [] }], asked: [] }),
    board: () => null,
    isFolder: (f) => f === '/work',
  };
  const hands = new Hands(file, host, 'Suslik');
  const card = () => [...cards.values()].at(-1)!;
  const job = (title = 'Fix it', task = 'Do the thing.') => hands.askToStart({ title, folder: '/work', task }).chatId;
  let seq = 0;
  const event = (chatId: string, e: ChatEvent) => hands.onEvent(chatId, { seq: seq++, ts: 0, event: e });
  return { hands, host, chats, cards, sent, stopped, modes, add, card, job, event, file };
}

test('a job sends nothing until the owner presses Start, and the card shows all of it', () => {
  const s = setup();
  const id = s.job('Fix it', 'First line.\nSecond line.');
  assert.equal(s.sent.length, 0);
  assert.equal(s.hands.state(id).state, 'waiting for the owner to start it');
  assert.throws(() => s.hands.message(id, 'go on'), /not started/);
  for (const part of ['Suslik wants to start: Fix it', '/work', 'First line.\nSecond line.']) assert.ok(s.card().question.question.includes(part));
  s.card().settle(true, START);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /^Suslik: First line\.\nSecond line\./);
  assert.deepEqual(s.modes, ['default']);
  assert.equal(s.hands.message(id, 'and this'), 'sent');
  assert.equal(s.sent[1].text, 'Suslik: and this');
});

test('bypass is only ever the owner\'s own button', () => {
  const s = setup();
  s.job();
  s.card().settle(true, START_FREELY);
  assert.deepEqual(s.modes, ['bypassPermissions']);
});

test('no, a dismissal and the owner\'s own words never start a job', () => {
  for (const [allow, answer] of [[true, DONT_START], [false, undefined], [true, 'Start tomorrow'], [true, undefined], [false, START], [true, `${START}, ${DONT_START}`]] as const) {
    const s = setup();
    const id = s.job();
    s.card().settle(allow, answer);
    assert.equal(s.sent.length, 0, String(answer));
    assert.equal(s.hands.state(id).state, 'not started');
    assert.throws(() => s.hands.message(id, 'please'), /did not start/);
    s.card().settle(true, START); // a second answer changes nothing
    assert.equal(s.sent.length, 0);
  }
  const s = setup();
  const id = s.job();
  s.card().settle(true, 'Use the other folder');
  assert.match(s.hands.state(id).detail!, /Use the other folder/);
});

test('every message to a chat that is not its own needs a tap of its own', () => {
  const s = setup();
  s.add('his');
  assert.equal(s.hands.message('his', 'hello'), 'asked');
  assert.equal(s.hands.message('his', 'hello'), 'asked');
  assert.equal(s.cards.size, 1, 'the same message asks once');
  assert.equal(s.sent.length, 0);
  s.card().settle(true, SEND);
  assert.deepEqual(s.sent, [{ chatId: 'his', text: 'Suslik: hello' }]);
  assert.equal(s.hands.message('his', 'again'), 'asked');
  s.card().settle(true, DONT_SEND);
  assert.equal(s.sent.length, 1);
  assert.throws(() => s.hands.stop('his'), /only a job/);
  assert.equal(s.stopped.length, 0);
});

test('a withdrawn job can no longer be started', () => {
  const s = setup();
  const id = s.job();
  const { settle } = s.card();
  assert.equal(s.hands.stop(id), 'withdrawn');
  settle(true, START);
  assert.equal(s.sent.length, 0);
});

test('after a restart the card still works, is not shown twice, and started jobs stay its own', () => {
  const a = setup();
  const started = a.job('One', 'one');
  a.card().settle(true, START);
  const waiting = a.job('Two', 'two');
  const b = setup(a.file);
  b.add(started);
  b.add(waiting);
  b.hands.restore();
  assert.equal(b.cards.size, 1);
  assert.equal(b.card().raised, false);
  assert.equal(b.hands.message(started, 'more'), 'sent');
  b.card().settle(true, START);
  assert.equal(b.sent.length, 2);
});

test('what cannot be read on the card is refused or taken out', () => {
  const s = setup();
  assert.throws(() => s.job('T', 'x'.repeat(MAX_TASK_CHARS + 1)), /keep it under/);
  assert.throws(() => s.job('T', ' \u200b '), /empty/);
  assert.throws(() => s.hands.askToStart({ title: 'T', folder: '/nowhere', task: 'x' }), /no folder/);
  assert.throws(() => s.hands.askToStart({ title: 'T', folder: 'work', task: 'x' }), /full path/);
  s.job('T', 'safe\u202e\u2066hidden\u{e0041}');
  assert.ok(s.card().question.question.endsWith('safehidden'));
  s.card().settle(true, START);
  assert.match(s.sent[0].text, /^Suslik: safehidden\n/);
});

test('the same job asks once, and only so many wait at a time', () => {
  const s = setup();
  assert.equal(s.job('A', 'same'), s.job('A', 'same'));
  for (let i = 1; i < MAX_OPEN_ASKS; i++) s.job('B', `job ${i}`);
  assert.throws(() => s.job('C', 'one more'), /already wait/);
});

test('news: told once the chat rests, not while agents or the owner are at it', () => {
  const s = setup();
  const id = s.job();
  s.event(id, { type: 'result', summary: '' });
  assert.equal(s.hands.news(0).items.length, 0, 'a job not started has no news');
  s.card().settle(true, START);
  const chat = s.chats.get(id)!;
  s.event(id, { type: 'result', summary: '' });
  chat.busy = true;
  s.event(id, { type: 'status', status: 'idle' });
  assert.equal(s.hands.news(0).items.length, 0, 'agents are still at work');
  chat.busy = false;
  s.event(id, { type: 'status', status: 'idle' });
  s.event(id, { type: 'status', status: 'idle' });
  assert.deepEqual(s.hands.news(0).items.map((i) => [i.what, i.text]), [['finished', 'All done.']]);
  s.event(id, { type: 'permission_request', requestId: 'p', toolName: 'Bash', input: {} });
  s.event(id, { type: 'status', status: 'error', detail: 'broke' });
  s.hands.onDecision(id, 'Which one?');
  assert.deepEqual(s.hands.news(1).items.map((i) => i.what), ['needs the owner', 'stuck', 'needs the owner']);
  s.event(id, { type: 'user_message', text: 'mine now' });
  s.event(id, { type: 'result', summary: '' });
  s.event(id, { type: 'status', status: 'idle' });
  assert.equal(s.hands.news().last, 4);
  assert.deepEqual(s.hands.news().items, []);
});

test('wait comes back when the job ends or the time is up', async () => {
  const s = setup();
  const id = s.job();
  s.card().settle(true, START);
  const chat = s.chats.get(id)!;
  chat.waiting = [];
  chat.busy = true;
  assert.equal((await s.hands.wait(id, 30, 5)).state, 'running');
  setTimeout(() => (chat.busy = false), 20);
  assert.equal((await s.hands.wait(id, 5000, 5)).state, 'finished');
  chat.waiting = [{ requestId: 'x', text: 'Allow Bash?' }];
  assert.equal(s.hands.state(id).state, 'finished', 'left over from a stopped turn');
  chat.busy = true;
  assert.deepEqual(await s.hands.wait(id, 5000, 5), { state: 'needs the owner', detail: 'Allow Bash?' });
});

const call = async (hands: Hands, name: string, args: unknown) => {
  const { response } = await dispatchHandsMessage(hands, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return response as { error?: unknown; result: { isError?: boolean; content: Array<{ text: string }> } };
};

test('the tools are these and no others: nothing that approves, answers, deletes or changes settings', async () => {
  const s = setup();
  const { response } = await dispatchHandsMessage(s.hands, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = (response as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
  assert.deepEqual(names, ['list_chats', 'read_chat', 'start_job', 'send_message', 'wait_for_job', 'stop_job', 'news']);
  for (const name of ['permission', 'deleteSession', 'constructor', 'toString']) assert.ok((await call(s.hands, name, {})).error);
  const asked = await call(s.hands, 'start_job', { title: 'T', folder: '/work', task: 'x' });
  assert.match(asked.result.content[0].text, /cannot start it yourself/);
  assert.equal(s.sent.length, 0);
  assert.equal((await call(s.hands, 'start_job', { title: 'T' })).result.isError, true);
  assert.equal((await call(s.hands, 'read_chat', { chat: 'none' })).result.isError, true);
  assert.match((await call(s.hands, 'list_chats', {})).result.content[0].text, /your job/);
});

test('over HTTP: the key, the one path, and nothing else', async () => {
  const s = setup();
  const server = await startHandsServer({ port: 0, host: '127.0.0.1', key: KEY, name: 'Suslik' }, s.hands, () => undefined);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (p: string, authorization?: string) =>
      fetch(base + p, { method: 'POST', headers: authorization ? { authorization } : {}, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) });
    assert.equal((await post('/mcp')).status, 401);
    assert.equal((await post('/mcp', `Bearer ${KEY}x`)).status, 401);
    assert.equal((await post('/rpc', `Bearer ${KEY}`)).status, 404);
    const ok = await post('/mcp', `Bearer ${KEY}`);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name, 'claude-persist');
  } finally {
    server.close();
  }
});

test('the way in stays shut without a proper key file', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hands-')), 'hands.json');
  const said: string[] = [];
  const read = () => handsConfig(file, (m) => said.push(m));
  assert.equal(read(), null);
  assert.equal(said.length, 0, 'no file is simply off');
  fs.writeFileSync(file, JSON.stringify({ port: 7791, key: 'short' }), { mode: 0o600 });
  assert.equal(read(), null);
  fs.writeFileSync(file, JSON.stringify({ port: 7791, key: KEY }));
  assert.deepEqual(read(), { port: 7791, host: '127.0.0.1', key: KEY, name: 'Suslik' });
  fs.chmodSync(file, 0o644);
  assert.equal(read(), null);
  assert.equal(said.length, 2);
  assert.ok(!said.join().includes(KEY));
});
