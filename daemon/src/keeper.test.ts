import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EngineProcess, Engines, fieldsOf, freeze, setFields, thaw, type EngineRef } from './engines.js';
import { askedAgain } from './session.js';
import { Keeper, lines, questionIn, type KeeperOptions } from './keeper.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-keep-'));
const undo: Array<() => void> = [];
after(() => {
  for (const u of undo.reverse()) u();
  fs.rmSync(dir, { recursive: true, force: true });
});
const until = async <T>(what: string, get: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> => {
  for (const end = Date.now() + ms; ; ) {
    const v = await get();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

let n = 0;
async function keeper(opts: KeeperOptions = {}) {
  const file = path.join(dir, `${n++}.sock`);
  const state = { done: false };
  const k = new Keeper(file, () => (state.done = true), opts);
  undo.push(() => !state.done && k.stop());
  await until('it listens', () => fs.existsSync(file));
  const connect = (): Promise<net.Socket> => new Promise((r) => { const s = net.connect(file, () => r(s)); });
  /** An engine that echoes its input as `{"got":...}` and says what `script` says. */
  const start = (script: string, claude = false): EngineProcess => {
    const id = `e${n++}`;
    const p = new EngineProcess({ file, id, engine: 'x' }, connect(), { start: { id, session: 's', engine: 'x', command: process.execPath, args: ['-e', script], cwd: dir, env: process.env } }, { claude });
    undo.push(() => { try { process.kill(p.pid!, 'SIGKILL'); } catch { /* it has ended */ } });
    return p;
  };
  const join = (ref: EngineRef): EngineProcess => new EngineProcess(ref, connect(), { join: ref.id });
  return { file, state, start, join };
}
const read = (p: EngineProcess): string[] => {
  const got: string[] = [];
  p.onLine = (l) => got.push(l);
  return got;
};
const ECHO = `process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => process.exit(7));`;
const count = (every: number): string => `let i=0; setInterval(() => console.log(JSON.stringify({ i: i++ })), ${every}); process.stdin.resume();`;
const numbers = (got: string[]): number[] => got.map((l) => (JSON.parse(l) as { i: number }).i);

test('it talks to an engine as to a child process, to its end', async () => {
  const k = await keeper();
  const p = k.start(ECHO);
  const got = read(p);
  let exit: unknown[] = [];
  p.on('exit', (...a) => (exit = a));
  p.stdin.write('{"a":1}\n{"b"');
  p.stdin.write(':"żółć"}\n');
  await until('both', () => got.length === 2);
  assert.deepEqual(got, ['{"a":1}', '{"b":"żółć"}']);
  assert.ok(p.pid);
  p.stdin.end();
  await until('its end', () => exit.length);
  assert.deepEqual(exit, [7, null]);
});

test('an engine that cannot be started says why', async () => {
  const k = await keeper();
  const p = new EngineProcess(
    { file: k.file, id: 'none', engine: 'x' },
    new Promise((r) => { const s = net.connect(k.file, () => r(s)); }),
    { start: { id: 'none', session: 's', engine: 'x', command: '/nowhere/claude', args: [], cwd: dir, env: {} } },
  );
  const err = await new Promise<NodeJS.ErrnoException>((r) => p.on('error', r));
  assert.equal(err.code, 'ENOENT');
});

test('let go of and taken up: every line once, and the state that belongs to them', async () => {
  const k = await keeper();
  const p = k.start(count(3));
  const got = read(p);
  p.snapshot = () => ({ last: numbers(got).at(-1) });
  await until('some', () => got.length > 10);
  const ref = (await p.leave())!;
  await new Promise((r) => setTimeout(r, 60));
  const q = k.join(ref);
  const more = read(q);
  await until('more', () => more.length > 30);
  assert.equal((ref.state as { last: number }).last, numbers(got).at(-1));
  assert.deepEqual(numbers([...got, ...more]), [...got, ...more].map((_, i) => i));
  q.kill('SIGKILL');
});

test('an owner that dies: the next gets the last state said, and what came after it', async () => {
  const k = await keeper();
  const p = k.start(count(3));
  const got = read(p);
  p.snapshot = () => ({ last: numbers(got).at(-1) });
  await until('some', () => got.length > 60);
  (p as unknown as { socket: net.Socket }).socket.destroy();
  const engines = new Engines(dir);
  const e = await until('it to be free', async () => (await engines.list()).find((x) => x.file === k.file)!.engines.find((x) => !x.owned));
  const last = (e.state as { last: number }).last;
  assert.ok(last > 0);
  const q = k.join({ file: k.file, id: e.id, engine: 'x', state: e.state });
  const more = read(q);
  await until('more', () => more.length > 5);
  assert.equal(numbers(more)[0], last + 1);
  q.kill('SIGKILL');
});

test('a question not answered is asked again of the next owner, an answered one is not', async () => {
  const k = await keeper();
  const p = k.start(`console.log('{"id":1,"method":"a","params":{}}'); console.log('{"id":"1","method":"b","params":{}}'); process.stdin.on('data', () => console.log('{"heard":1}'));`);
  const got = read(p);
  await until('both', () => got.length === 2);
  p.stdin.write('{"id":1,"result":{}}\n');
  await until('it heard', () => got.length === 3);
  // Our own request with the same number answers nothing.
  p.stdin.write('{"id":"1","method":"mine","params":{}}\n');
  await until('it heard', () => got.length === 4);
  const q = k.join((await p.leave())!);
  const again = read(q);
  await until('the question', () => again.length > 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(again.filter((l) => l.includes('"b"')).length, 1);
  assert.ok(!again.some((l) => l.includes('"a"')));
  q.kill('SIGKILL');
});

for (const acked of [false, true]) test(`a tool call the last owner may have begun (${acked ? 'dealt with, it said' : 'and said nothing of'}): the board gets it again, the Mac does not`, async () => {
  const k = await keeper();
  const call = (id: string, server_name: string): string =>
    JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'mcp_message', server_name, message: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run' } } } });
  const p = k.start(`console.log(${JSON.stringify(call('m', 'mac'))}); console.log(${JSON.stringify(call('b', 'taskboard'))});
    process.stdin.on('data', (d) => d.toString().split('\\n').filter(Boolean).forEach((l) => console.log(JSON.stringify({ type: 'heard', l }))));`, true);
  const got = read(p);
  await until('both', () => got.length === 2);
  const { ref } = p as unknown as { ref: EngineRef };
  if (acked) await new Promise((r) => setTimeout(r, 1500));
  (p as unknown as { socket: net.Socket }).socket.destroy();
  await new Promise((r) => setTimeout(r, 100));
  const q = new EngineProcess(ref, new Promise((r) => { const s = net.connect(k.file, () => r(s)); }), { join: ref.id }, { claude: true, again: askedAgain });
  const more: string[] = [];
  q.stdout.setEncoding('utf8').on('data', lines((l) => more.push(l)));
  const heard = await until('the answer', () => more.find((l) => l.includes('"heard"')));
  const said = JSON.parse((JSON.parse(heard) as { l: string }).l) as { response: { request_id: string; response: { mcp_response: { id: number; result: { isError: boolean } } } } };
  assert.equal(said.response.request_id, 'm');
  assert.deepEqual([said.response.response.mcp_response.id, said.response.response.mcp_response.result.isError], [5, true]);
  assert.ok(more.some((l) => l.includes('"request_id":"b"')), 'the board is asked');
  assert.ok(!more.some((l) => l.startsWith('{"type":"control_request","request_id":"m"')), 'the Mac is not');
  q.kill('SIGKILL');
});

test('a question Claude asks again while it is still open is passed on once', async () => {
  const k = await keeper();
  const line = (id: string): string => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool' } });
  const p = k.start(`for (const l of ${JSON.stringify([line('q'), line('q'), line('last')])}) console.log(l); process.stdin.resume();`, true);
  const got: string[] = [];
  p.stdout.setEncoding('utf8').on('data', lines((l) => got.push(l)));
  await until('the last', () => got.includes(line('last')));
  assert.deepEqual(got, [line('q'), line('last')]);
});

test("Claude's questions are told from its words", () => {
  assert.deepEqual(questionIn('{"type":"control_request","request_id":"r","request":{}}', 'engine'), { asks: 'r' });
  assert.deepEqual(questionIn('{"type":"control_cancel_request","request_id":"r"}', 'engine'), { settles: 'r' });
  assert.deepEqual(questionIn('{"type":"control_response","response":{"request_id":"r"}}', 'owner'), { settles: 'r' });
  assert.deepEqual(questionIn('{"type":"assistant","message":{"id":"m"},"id":"x","method":"y"}', 'engine'), {});
});

test('an engine nobody comes back for is ended, and a keeper with nothing left goes', async () => {
  const k = await keeper({ unownedMs: 100, emptyMs: 200 });
  const p = k.start(count(10));
  const got = read(p);
  await until('it runs', () => got.length > 2 && p.pid);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!k.state.done, 'not while it is somebody’s');
  await p.leave();
  await until('the keeper gone', () => k.state.done);
  assert.throws(() => process.kill(p.pid!, 0));
});

test('an engine that talks to nobody is held up, not cut short', async () => {
  const k = await keeper({ maxWaiting: 200_000 });
  const p = k.start(`for (let i = 0; i < 3000; i++) console.log(JSON.stringify({ i, pad: 'x'.repeat(1000) }));process.stdin.resume();`);
  const got = read(p);
  await until('it starts', () => got.length > 0);
  const ref = (await p.leave())!;
  const q = k.join(ref);
  const more = read(q);
  await until('all of it', () => got.length + more.length === 3000, 10_000);
  assert.deepEqual(numbers([...got, ...more]), [...Array(3000).keys()]);
  q.kill('SIGKILL');
});

test('lines come whole however they are cut', () => {
  const got: string[] = [];
  const feed = lines((l) => got.push(l));
  for (const c of ['ab', 'c\nd', '\n\ne', 'f\ng\n']) feed(c);
  assert.deepEqual(got, ['abc', 'd', 'ef', 'g']);
});

test('state goes through JSON whole', () => {
  const from = { map: new Map([['a', new Set([1, 2])]]), list: [{ x: undefined, y: null }], gone: undefined, n: 0 };
  const to = { map: new Map(), list: [], gone: 'as it was', n: 5, other: 1 };
  const map = to.map;
  setFields(to, ['map', 'list', 'gone', 'n'], JSON.parse(JSON.stringify(fieldsOf(from, ['map', 'list', 'gone', 'n']))));
  assert.deepEqual(to, { map: from.map, list: [{ y: null }], gone: 'as it was', n: 0, other: 1 });
  assert.equal(to.map, map);
  assert.deepEqual(thaw(freeze(from.map)), from.map);
});
