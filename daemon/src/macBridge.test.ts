import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startGateway } from './gateway.js';
import { MAC_OFFLINE, MacBridge, type MacPush } from './macBridge.js';
import { MAC_TOOLS, macAllows, type MacUse } from './macMcp.js';
import { macOptions, macPermission } from './macTool.js';

type Client = { got: MacPush[] };
const client = (): Client => ({ got: [] });
const make = (answerMs = 30, graceMs = 40) =>
  new MacBridge<Client>({ send: (c, m) => void c.got.push(m), title: (id) => `chat ${id}`, answerMs, graceMs });
const info = (run = 'r1') => ({ run, name: 'MacBook' });
const callId = (c: Client, i = -1): string => c.got.at(i)!.callId;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('without a Mac a chat is told so', async () => {
  assert.deepEqual(await make().use('s', 'list', { path: '~' }), { text: MAC_OFFLINE, isError: true });
});

test('a call goes to the Mac with the chat it is from, and its answer comes back', async () => {
  const b = make(1000), mac = client();
  b.hello(mac, info());
  const answer = b.use('s1', 'read', { path: '~/a' });
  const { callId: id, ...sent } = mac.got[0] as Extract<MacPush, { kind: 'mac_call' }>;
  assert.deepEqual(sent, { kind: 'mac_call', sessionId: 's1', title: 'chat s1', tool: 'read', args: { path: '~/a' } });
  b.result(mac, id, { text: 'hello' });
  assert.deepEqual(await answer, { text: 'hello' });
});

test('a long call answers with an id, shows its output, and ends through wait', async () => {
  const b = make(), mac = client();
  b.hello(mac, info());
  const asking = b.use('s1', 'run', { command: 'adb logcat' });
  b.progress(mac, callId(mac), 'asking', undefined);
  assert.match((await asking).text, /being asked on the Mac/);
  const id = callId(mac);
  b.progress(mac, id, 'running', 'line 1');
  const running = await b.use('s1', 'wait', { id });
  assert.match(running.text, /Still running/);
  assert.match(running.text, /line 1/);
  const last = b.use('s1', 'wait', { id });
  b.result(mac, id, { text: 'finished' });
  assert.equal((await last).text, 'finished');
  assert.equal(mac.got.length, 1, 'waiting starts nothing again');
});

test('one chat cannot see or end what another started', async () => {
  const b = make(), mac = client();
  b.hello(mac, info());
  await b.use('s1', 'run', { command: 'x' });
  for (const tool of ['wait', 'stop']) assert.equal((await b.use('s2', tool, { id: callId(mac) })).isError, true);
  assert.equal(mac.got.length, 1);
});

test('stop and an interrupted turn both end it on the Mac', async () => {
  const b = make(1000), mac = client();
  b.hello(mac, info());
  const stopTurn = new AbortController();
  const p = b.use('s1', 'run', { command: 'x' }, stopTurn.signal);
  stopTurn.abort();
  await p;
  assert.deepEqual(mac.got.at(-1), { kind: 'mac_cancel', callId: callId(mac, 0) });
  const q = b.use('s1', 'stop', { id: callId(mac, 0) });
  assert.equal(mac.got.filter((m) => m.kind === 'mac_cancel').length, 2);
  b.result(mac, callId(mac, 0), { text: 'ended', isError: true });
  assert.equal((await q).text, 'ended');
});

test('a dropped connection loses nothing: the same app gets its open calls again', async () => {
  const b = make(1000, 1000), before = client(), after = client();
  b.hello(before, info());
  const p = b.use('s1', 'read', { path: 'a' });
  b.leave(before);
  assert.deepEqual(b.hello(after, info()), { calls: [callId(before)] });
  assert.deepEqual(after.got, before.got);
  b.result(before, callId(before), { text: 'from the dead connection' });
  b.result(after, callId(after), { text: 'yes' });
  assert.equal((await p).text, 'yes');
});

test('a Mac that restarted is not sent the old calls: a command must not run twice', async () => {
  const b = make(1000, 20), before = client(), after = client();
  b.hello(before, info('r1'));
  const p = b.use('s1', 'run', { command: 'x' });
  b.leave(before);
  assert.deepEqual(b.hello(after, info('r2')), { calls: [] });
  assert.deepEqual(after.got, []);
  const r = await p;
  assert.equal(r.isError, true);
  assert.match(r.text, /unknown/);
});

test('switched off on the Mac: open calls end at once and new ones are refused', async () => {
  const b = make(1000), mac = client();
  b.hello(mac, info());
  const p = b.use('s1', 'read', { path: 'a' });
  b.bye(mac);
  assert.match((await p).text, /turned off/);
  assert.equal((await b.use('s1', 'read', { path: 'a' })).text, MAC_OFFLINE);
});

test('another connection cannot answer for the Mac', async () => {
  const b = make(), mac = client(), other = client();
  b.hello(mac, info());
  const p = b.use('s1', 'read', { path: 'a' });
  b.result(other, callId(mac), { text: 'forged' });
  assert.doesNotMatch((await p).text, /forged/);
});

test('the chat lets every Mac tool through, except changes in plan mode', async () => {
  assert.equal(macAllows('mcp__mac__run', 'default'), true);
  assert.equal(macAllows('mcp_mac_run', undefined), true);
  assert.equal(macAllows('mcp__mac__run', 'plan'), false);
  assert.equal(macAllows('mcp__mac__write', 'plan'), false);
  assert.equal(macAllows('mcp__mac__read', 'plan'), true);
  for (const other of ['Bash', 'mcp__macro__run', 'mcp__mac__toString', 'mcp__other__run']) assert.equal(macAllows(other, 'default'), null);
  const ask = (tool_name: string, permission_mode: string) => macPermission({ tool_name, permission_mode } as never, undefined, {} as never);
  assert.deepEqual(await ask('mcp__mac__run', 'plan'), {});
  assert.match(JSON.stringify(await ask('mcp__mac__run', 'default')), /allow/);
  assert.ok(macOptions(async () => ({ text: '' })).mcpServers.mac);
});

test('the endpoint: tools are listed and called, pictures come through, and only this machine is let in', async (t) => {
  const seen: unknown[] = [];
  const use: MacUse = async (tool, args) => {
    seen.push([tool, args]);
    return { text: 'a picture', image: { data: 'QUJD', mimeType: 'image/png' } };
  };
  const gw = await startGateway({ port: 0, handlers: { open: () => ({}), request: () => null, close: () => undefined }, macMcp: (id) => (id === 's1' ? use : null) });
  t.after(() => gw.close());
  const post = async (id: string, method: string, params: unknown, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${gw.port}/mcp/mac/${id}`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { status: r.status, body: (await r.json()) as { result?: any; error?: any } };
  };
  const list = (await post('s1', 'tools/list', {})).body.result.tools;
  assert.deepEqual(list.map((x: { name: string }) => x.name), Object.keys(MAC_TOOLS));
  assert.deepEqual(list.find((x: { name: string }) => x.name === 'run').inputSchema.required, ['command', 'why']);
  const ok = (await post('s1', 'tools/call', { name: 'read', arguments: { path: '~/a.png' } })).body.result;
  assert.deepEqual(ok.content, [{ type: 'text', text: 'a picture' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }]);
  assert.equal((await post('s1', 'tools/call', { name: 'run', arguments: {} })).body.result.isError, true);
  assert.deepEqual(seen, [['read', { path: '~/a.png' }]]);
  assert.equal((await post('s1', 'tools/call', { name: 'constructor', arguments: {} })).body.error.code, -32602);
  assert.equal((await post('nope', 'tools/list', {})).status, 404);
  assert.equal((await post('s1', 'tools/list', {}, { 'x-forwarded-for': '1.2.3.4' })).status, 403);
});
