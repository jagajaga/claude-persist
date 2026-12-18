// A chat on Gemini, driven end to end against a fake `agy acp` that replays a
// real recorded Antigravity session (fixtures/agy-acp-recording.jsonl). No
// test here reaches Google.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatEvent, PersistedEvent } from '@claude-persist/shared';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gemini-test-'));
fs.mkdirSync(path.join(tmpHome, '.claude-persist', 'sessions'), { recursive: true });
process.env.HOME = tmpHome;
after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const { DaemonSession } = await import('./session.js');
const { Boards } = await import('./board.js');
const { BOARD_INSTRUCTIONS, BOARD_SERVER } = await import('./boardMcp.js');
const { startGateway } = await import('./gateway.js');
const { assignWork, differences, taskWork } = await import('./taskWork.js');
type Session = InstanceType<typeof DaemonSession>;

const fakeAgy = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'fake-agy.mjs');
const RECORDED_ID = 'b223f45a-005c-4f47-a07a-bf5ef5352c2d';

interface Harness {
  session: Session;
  events: ChatEvent[];
  deltas: string[];
  thinking: string[];
  agents: Array<Array<{ id: string; description: string }>>;
  activityCalls: number;
  /** Everything the fake agy received, parsed. */
  received(): Array<Record<string, unknown>>;
  logs: string[];
}

let counter = 0;

function harness(
  over: {
    meta?: Record<string, unknown>;
    env?: Record<string, string>;
    geminiModels?: Array<{ value: string; displayName: string; effortLevels?: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'> }>;
    geminiAvailable?: boolean;
    command?: null;
    geminiCommand?: (sessionId?: string) => { cmd: string; args: string[] } | null;
    quotaBack?: number | null;
    claudeHasRoom?: boolean;
    onGeminiLimited?: (
      ownResetAt: number,
      sessionId: string,
      model?: string,
    ) => { retryAt: number; switchedTo: string | null; why: string };
    beforeGeminiRetry?: (sessionId: string, model?: string) => string | null;
    boardMcpUrl?: (id: string) => string | undefined;
  } = {},
): Harness {
  const id = `gem-${Date.now()}-${counter++}`;
  const logFile = path.join(tmpHome, `${id}.agy.jsonl`);
  const events: ChatEvent[] = [];
  const deltas: string[] = [];
  const thinking: string[] = [];
  const agents: Array<Array<{ id: string; description: string }>> = [];
  const logs: string[] = [];
  const h: Harness = {
    session: null as unknown as Session,
    events,
    deltas,
    thinking,
    agents,
    activityCalls: 0,
    logs,
    received: () =>
      fs.existsSync(logFile)
        ? fs
            .readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [],
  };
  const env = { FAKE_AGY_LOG: logFile, ...over.env };
  const meta = { id, title: 'Session 1', cwd: '/tmp', createdAt: 0, lastActivityAt: 0, engine: 'gemini' as const, ...over.meta };
  const session = new DaemonSession(meta as never, {
    onEvent: (_id: string, e: PersistedEvent) => events.push(e.event),
    onDelta: (_id: string, text: string) => deltas.push(text),
    onThinkingDelta: (_id: string, text: string) => thinking.push(text),
    onMetaChanged() {},
    onRetitled() {},
    siblingTitles: () => [],
    onModels() {},
    onRateLimit() {},
    onUsage() {},
    rateLimitWindows: () => ({}),
    log: (m: string) => logs.push(m),
    onLimited: (at: number) => ({ retryAt: at, switchedTo: null, why: 'all-limited' }),
    onAuthFailure: () => ({ retryAt: 0, switchedTo: null }),
    fetchOpenIncidents: async () => null,
    beforeRetry: () => {
      logs.push('beforeRetry');
      return null;
    },
    onAgents(_id: string, list: Array<{ id: string; description: string }>) {
      agents.push(list);
    },
    onActivity() {
      h.activityCalls++;
    },
    boardMcpUrl: over.boardMcpUrl,
    // The fake reads its knobs from its environment, fixed when it starts.
    geminiCommand:
      over.geminiCommand ??
      (() =>
        over.command === null
          ? null
          : { cmd: 'env', args: [...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, fakeAgy] }),
    geminiAvailable: () => over.geminiAvailable ?? false,
    geminiModels: () => over.geminiModels ?? [],
    geminiQuotaBack: () => over.quotaBack ?? null,
    claudeHasRoom: () => over.claudeHasRoom ?? false,
    onGeminiLimited: over.onGeminiLimited,
    beforeGeminiRetry: over.beforeGeminiRetry,
  });
  h.session = session;
  return h;
}

async function until(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const permissionOf = (h: Harness) => h.events.find((e) => e.type === 'permission_request') as Extract<ChatEvent, { type: 'permission_request' }> | undefined;

function append(session: Session, event: ChatEvent): void {
  (session as unknown as { appendEvent(e: ChatEvent): void }).appendEvent(event);
}

test('a Gemini turn becomes the same events a Claude turn makes', async (t) => {
  const h = harness();
  t.after(() => h.session.dispose());
  h.session.sendMessage('Create hello.txt and list the folder');
  assert.equal(h.session.status, 'running');
  await until('the permission prompt', () => !!permissionOf(h));
  const ask = permissionOf(h)!;
  assert.equal(ask.toolName, 'run_command');
  assert.deepEqual((ask.input as Record<string, unknown>).CommandLine, 'ls -la');
  h.session.resolvePermission(ask.requestId, true);
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  await until('idle', () => h.session.status === 'idle');

  const kinds = h.events.map((e) => e.type);
  // Thinking, a file write and its result, the command (asked, allowed, run), more thinking, then the answer.
  assert.deepEqual(
    kinds.filter((k) => k !== 'status'),
    ['user_message', 'thinking', 'tool_use', 'tool_result', 'tool_use', 'permission_request', 'permission_resolved', 'tool_result', 'thinking', 'assistant_text', 'result'],
  );
  const write = h.events.find((e) => e.type === 'tool_use') as Extract<ChatEvent, { type: 'tool_use' }>;
  // Shown as Claude's Write, with Claude's argument names.
  assert.equal(write.toolName, 'Write');
  assert.equal(write.toolUseId, 'call_4445742747467258796');
  const written = write.input as Record<string, unknown>;
  assert.equal(written.file_path, '/tmp/gacp/work/hello.txt');
  assert.equal(written.content, 'hi');
  const results = h.events.filter((e) => e.type === 'tool_result') as Array<Extract<ChatEvent, { type: 'tool_result' }>>;
  assert.equal(results[0].summary, 'Edited /tmp/gacp/work/hello.txt');
  assert.match(results[1].summary, /hello\.txt/);
  assert.equal(results[1].isError, false);
  // One assistant_text for the whole message, its chunks streamed as deltas.
  const answer = h.events.find((e) => e.type === 'assistant_text') as Extract<ChatEvent, { type: 'assistant_text' }>;
  assert.equal(answer.text, h.deltas.join(''));
  assert.match(answer.text, /^The directory contains only/);
  assert.ok(h.thinking.join('').includes('Target file path'));
  const result = h.events.find((e) => e.type === 'result') as Extract<ChatEvent, { type: 'result' }>;
  assert.equal(result.contextTokens, 9860);
  assert.equal(result.contextWindow, 1048576);
  assert.equal(result.summary, answer.text);
  // Antigravity's session is kept to resume, and its name taken.
  assert.equal(h.session.meta.geminiSessionId, RECORDED_ID);
  // With the project tag, as Claude chats name themselves.
  assert.equal(h.session.meta.title, 'tmp|Create And List File');
  // Gemini has seen the chat up to and including its result.
  assert.equal(h.session.meta.engineSeen?.gemini, h.events.findIndex((e) => e.type === 'result') + 1);
  // The answer to agy's prompt picked its allow option.
  const answered = h.received().find((m) => !m.method && m.id === '1');
  assert.deepEqual(answered?.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
});

test('a refused permission answers agy with its reject option', async (t) => {
  const h = harness();
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the permission prompt', () => !!permissionOf(h));
  h.session.resolvePermission(permissionOf(h)!.requestId, false);
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const answered = h.received().find((m) => !m.method && m.id === '1');
  assert.deepEqual(answered?.result, { outcome: { outcome: 'selected', optionId: 'deny' } });
});

test('in bypass mode agy is allowed without asking', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.equal(permissionOf(h), undefined);
  const answered = h.received().find((m) => !m.method && m.id === '1');
  assert.deepEqual(answered?.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
});

test('a name the person gave is kept', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', title: 'Mine', titleSetByUser: true } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.equal(h.session.meta.title, 'Mine');
});

test('a chat Gemini ran before resumes its Antigravity session, with the chosen model and effort', async (t) => {
  // Legacy combined `gemini-4-carbon-low` splits automatically into base model + thinking level.
  const h = harness({ meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'earlier-session', geminiModel: 'gemini-4-carbon-low' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('carry on');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const methods = h.received().map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.slice(0, 5), ['initialize', 'session/resume', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
  const resume = h.received().find((m) => m.method === 'session/resume');
  assert.equal((resume?.params as { sessionId: string }).sessionId, 'earlier-session');
  const configs = h.received().filter((m) => m.method === 'session/set_config_option').map((m) => m.params);
  assert.deepEqual(configs, [
    { sessionId: 'earlier-session', configId: 'model', value: 'gemini-4-carbon' },
    { sessionId: 'earlier-session', configId: 'thought_level', value: 'low' },
  ]);
  assert.equal(h.session.meta.geminiModel, 'gemini-4-carbon');
  assert.equal(h.session.meta.geminiEffort, 'low');
  assert.equal(h.session.geminiActiveModel, 'gemini-4-carbon');
  assert.equal(h.session.meta.geminiSessionId, 'earlier-session');
});

test('orchestrator models skip thought_level instead of failing', async (t) => {
  const h = harness({
    meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'earlier-session', geminiModel: 'gemini-pro-orchestrator', geminiEffort: 'high' },
  });
  t.after(() => h.session.dispose());
  h.session.sendMessage('plan it');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const configs = h.received().filter((m) => m.method === 'session/set_config_option').map((m) => m.params);
  assert.deepEqual(configs, [{ sessionId: 'earlier-session', configId: 'model', value: 'gemini-pro-orchestrator' }]);
  assert.ok(!h.events.some((e) => e.type === 'status' && /Could not set Gemini effort/.test(e.detail ?? '')));
});

test('without session/resume it reopens with session/load, and the history it replays is not shown again', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'earlier-session' }, env: { FAKE_AGY_NO_RESUME: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('carry on');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const methods = h.received().map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'session/resume', 'session/load', 'session/prompt']);
  assert.equal(h.session.meta.geminiSessionId, 'earlier-session');
  assert.ok(!h.events.some((e) => e.type === 'assistant_text' && /an old answer/.test(e.text)));
  assert.ok(!h.deltas.join('').includes('an old answer'));
});

test('a lost Antigravity session starts afresh and is told the chat so far', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'gone' }, env: { FAKE_AGY_RESUME_FAIL: '1' } });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'What is the plan for the parser?' });
  append(h.session, { type: 'assistant_text', text: 'Rewrite the tokenizer first.' });
  h.session.sendMessage('and then?');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const methods = h.received().map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.slice(0, 5), ['initialize', 'session/resume', 'session/load', 'session/new', 'session/prompt']);
  assert.equal(h.session.meta.geminiSessionId, RECORDED_ID);
  assert.ok(h.events.some((e) => e.type === 'status' && /could not be reopened/.test(e.detail ?? '')));
  const prompt = h.received().find((m) => m.method === 'session/prompt');
  const text = ((prompt?.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text) ?? '';
  assert.match(text, /User: What is the plan for the parser\?/);
  assert.match(text, /Assistant: Rewrite the tokenizer first\./);
  assert.match(text, /and then\?$/);
});

test('stop cancels the Gemini turn', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('count to a million');
  await until('the first words', () => h.deltas.length > 0);
  await h.session.interrupt();
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.ok(h.received().some((m) => m.method === 'session/cancel'));
  const result = h.events.find((e) => e.type === 'result') as Extract<ChatEvent, { type: 'result' }>;
  assert.equal(result.summary, 'Stopped');
  assert.equal(h.session.status, 'idle');
});

test('a mid-turn message on Gemini is sent to agy right away instead of queueing', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  await until('the first chunk', () => h.deltas.length > 0);

  // Second message arrives while the first prompt is still in flight.
  h.session.sendMessage('use subagents so you can answer');
  await until(
    'the second prompt reaches agy immediately',
    () => h.received().filter((m) => m.method === 'session/prompt').length === 2,
  );
  await until('the steered reaction streams back', () => h.deltas.join('').includes('Steered: use subagents so you can answer'));
  assert.equal(h.session.status, 'running');
  assert.equal(h.events.some((e) => e.type === 'result'), false);
});

test('interrupt while mid-turn messages are in flight cancels all of them cleanly', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('first turn');
  await until('the first chunk', () => h.deltas.length > 0);
  h.session.sendMessage('second mid-turn');
  await until('both prompts received', () => h.received().filter((m) => m.method === 'session/prompt').length === 2);

  await h.session.interrupt();
  await until('single Stopped result and idle', () => h.session.status === 'idle' && h.events.some((e) => e.type === 'result'));
  const results = h.events.filter((e) => e.type === 'result') as Array<Extract<ChatEvent, { type: 'result' }>>;
  assert.equal(results.length, 1);
  assert.equal(results[0].summary, 'Stopped');
});

test('images go to Gemini as ACP image blocks', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('what is this', [{ kind: 'image', name: 'shot.png', mediaType: 'image/png', data: 'iVBORw0KGgo=' }]);
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const prompt = h.received().find((m) => m.method === 'session/prompt');
  const blocks = (prompt?.params as { prompt: unknown[] }).prompt;
  assert.deepEqual(blocks[0], { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' });
  assert.deepEqual(blocks[1], { type: 'text', text: 'what is this' });
});

test('without agy the chat says so instead of hanging', () => {
  const h = harness({ command: null });
  h.session.sendMessage('hello');
  assert.equal(h.session.status, 'idle');
  assert.ok(h.events.some((e) => e.type === 'status' && /not installed/.test(e.detail ?? '')));
});

test('choosing a model and effort on a Gemini chat keeps Claude’s choices, and drops unsupported effort on switch', async () => {
  const h = harness({
    meta: { model: 'opus', effort: 'max' },
    geminiModels: [
      { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
      { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', effortLevels: ['low', 'medium', 'high'] },
      { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', effortLevels: [] },
    ],
  });
  await h.session.setOptions({ model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(h.session.meta.geminiModel, 'gemini-4-neon');
  assert.equal(h.session.meta.geminiEffort, 'xhigh');
  assert.equal(h.session.meta.model, 'opus');
  assert.equal(h.session.meta.effort, 'max');
  // Switching to Carbon drops xhigh (Carbon stops at high).
  await h.session.setOptions({ model: 'gemini-4-carbon' });
  assert.equal(h.session.meta.geminiModel, 'gemini-4-carbon');
  assert.equal(h.session.meta.geminiEffort, undefined);
  // Setting effort back works, then switching to an Orchestrator drops it.
  await h.session.setOptions({ effort: 'medium' });
  assert.equal(h.session.meta.geminiEffort, 'medium');
  await h.session.setOptions({ model: 'gemini-pro-orchestrator' });
  assert.equal(h.session.meta.geminiEffort, undefined);
  // Legacy combined model id from an older client sets both model and effort.
  await h.session.setOptions({ model: 'gemini-4-neon-low' });
  assert.equal(h.session.meta.geminiModel, 'gemini-4-neon');
  assert.equal(h.session.meta.geminiEffort, 'low');
});

test('moving a Claude chat to Gemini tells Gemini the conversation, and records the move', async (t) => {
  const h = harness({ meta: { engine: undefined, sdkSessionId: 'claude-conv', permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'Fix the login bug' });
  append(h.session, { type: 'tool_use', toolUseId: 'a', toolName: 'Read', input: {} });
  append(h.session, { type: 'tool_use', toolUseId: 'b', toolName: 'Edit', input: {} });
  append(h.session, { type: 'assistant_text', text: 'Fixed: the token was compared before trimming.' });
  const before = h.session.eventCount;
  h.session.setEngine('gemini');
  assert.equal(h.session.engine, 'gemini');
  assert.equal(h.session.meta.engineSeen?.claude, before);
  const moved = h.events.at(-1) as Extract<ChatEvent, { type: 'status' }>;
  assert.equal(moved.detail, 'Now on Gemini.');

  h.session.sendMessage('Now add a test');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const prompt = h.received().find((m) => m.method === 'session/prompt');
  const text = ((prompt?.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text) ?? '';
  assert.match(text, /^\[Context from this chat: part of it ran on another assistant \(Claude\)/);
  assert.match(text, /User: Fix the login bug\n\(tools used: Read, Edit\)\nAssistant: Fixed: the token/);
  assert.match(text, /Now add a test$/);
  // The user's message is recorded as they wrote it.
  assert.ok(h.events.some((e) => e.type === 'user_message' && e.text === 'Now add a test'));

  // Back on Claude: its own conversation resumes, told only what Gemini did.
  h.session.setEngine('claude');
  assert.equal((h.events.at(-1) as Extract<ChatEvent, { type: 'status' }>).detail, 'Back on Claude.');
  assert.equal(h.session.meta.engine, undefined);
  const handoff = (h.session as unknown as { takeHandoff(e: string, seq: number): string | null }).takeHandoff('claude', h.session.eventCount);
  assert.ok(handoff);
  assert.match(handoff, /another assistant \(Gemini\)/);
  assert.match(handoff, /User: Now add a test/);
  assert.match(handoff, /Assistant: The directory contains only/);
  assert.doesNotMatch(handoff, /Fix the login bug/);
  // Told once: the next message has nothing new to tell.
  assert.equal((h.session as unknown as { takeHandoff(e: string, seq: number): string | null }).takeHandoff('claude', h.session.eventCount), null);
});

test('a Claude chat that never moved is never handed anything', () => {
  const h = harness({ meta: { engine: undefined, sdkSessionId: 'claude-conv' } });
  append(h.session, { type: 'user_message', text: 'hello' });
  append(h.session, { type: 'assistant_text', text: 'hi' });
  const take = (h.session as unknown as { takeHandoff(e: string, seq: number): string | null }).takeHandoff.bind(h.session);
  assert.equal(take('claude', h.session.eventCount), null);
});

test('moving is refused mid-turn', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  assert.throws(() => h.session.setEngine('claude'), /working/);
  assert.equal(h.session.engine, 'gemini');
});

test('Continue on Gemini: offered when Claude is out of quota and Gemini is signed in', () => {
  const offered = harness({ meta: { engine: undefined }, geminiAvailable: true });
  (offered.session as unknown as { parkForLimit(t: string): void }).parkForLimit("You've hit your limit · resets 5pm");
  const notice = offered.events.at(-1) as Extract<ChatEvent, { type: 'status' }>;
  assert.equal(notice.action, 'gemini');
  offered.session.dispose();

  const notSignedIn = harness({ meta: { engine: undefined }, geminiAvailable: false });
  (notSignedIn.session as unknown as { parkForLimit(t: string): void }).parkForLimit("You've hit your limit · resets 5pm");
  assert.equal((notSignedIn.events.at(-1) as Extract<ChatEvent, { type: 'status' }>).action, undefined);
  notSignedIn.session.dispose();

  const overloaded = harness({ meta: { engine: undefined }, geminiAvailable: true });
  (overloaded.session as unknown as { parkForLimit(t: string, o: object): void }).parkForLimit('overloaded', { overloaded: true });
  assert.equal((overloaded.events.at(-1) as Extract<ChatEvent, { type: 'status' }>).action, undefined);
  overloaded.session.dispose();
});

test('Continue on Gemini carries the parked turn over at once', async (t) => {
  const h = harness({ meta: { engine: undefined, permissionMode: 'bypassPermissions' }, geminiAvailable: true });
  t.after(() => h.session.dispose());
  (h.session as unknown as { parkForLimit(t: string): void }).parkForLimit("You've hit your limit · resets 5pm");
  assert.ok(h.session.retryAt);
  h.session.setEngine('gemini');
  assert.equal(h.session.retryAt, null);
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.ok(h.events.some((e) => e.type === 'user_message' && /continue/i.test(e.text)));
  assert.ok(!h.events.some((e) => e.type === 'status' && /Queued retry cancelled/.test(e.detail ?? '')));
});

test('a daemon restart mid-turn queues a Gemini turn, and the retry runs on Gemini without touching Claude accounts', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  h.session.sendMessage('long job');
  await until('the first words', () => h.deltas.length > 0);
  assert.equal(h.session.parkForRestart(), true);
  await h.session.dispose();

  // The restarted daemon: a new session object for the same chat, its turn restored.
  const again = harness({ meta: { ...h.session.meta, permissionMode: 'bypassPermissions' } });
  t.after(() => again.session.dispose());
  again.session.restorePending();
  (again.session as unknown as { runPendingRetry(): void }).runPendingRetry();
  await until('the result', () => again.events.some((e) => e.type === 'result'));
  assert.ok(!again.logs.includes('beforeRetry'));
  const resume = again.received().find((m) => m.method === 'session/resume');
  assert.equal((resume?.params as { sessionId: string }).sessionId, RECORDED_ID);
});

test('an account switch leaves a Gemini turn alone', () => {
  const h = harness();
  (h.session as unknown as { status: string }).status = 'running';
  assert.equal(h.session.parkForAccountSwitch(Date.now(), 'other', 'limit'), false);
});

// ---------- Gemini out of quota: waited out, as a Claude limit is ------------

test('a Gemini turn refused for quota is kept and retried when the quota comes back', async (t) => {
  const back = Date.now() + 3 * 3_600_000;
  const h = harness({ env: { FAKE_AGY_QUOTA: '1' }, quotaBack: back });
  t.after(() => h.session.dispose());
  h.session.sendMessage('build the thing');
  await until('the wait notice', () => h.events.some((e) => e.type === 'status' && /quota is used up/.test(e.detail ?? '')));
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.match(notice.detail ?? '', /continuing automatically/);
  assert.ok(h.session.retryAt, 'the turn must be parked, not dropped');
  assert.ok(h.session.retryAt! >= back, 'and wait for the reset Antigravity reported');
  assert.ok(!h.events.some((e) => e.type === 'status' && /^Gemini failed/.test(e.detail ?? '')), 'not shown as a plain failure');
  assert.notEqual(h.session.status, 'running');
});

test('without a quota report, the wait named in the error is used', async (t) => {
  const h = harness({ env: { FAKE_AGY_QUOTA: '1' } });
  t.after(() => h.session.dispose());
  const before = Date.now();
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  const wait = h.session.retryAt! - before;
  assert.ok(wait >= 2 * 3_600_000 + 5 * 60_000 && wait < 2 * 3_600_000 + 7 * 60_000, `waited ${wait}ms for "resets in 2h 5m"`);
});

test('the retry runs on Gemini and never touches Claude account rotation', async (t) => {
  const h = harness({ env: { FAKE_AGY_QUOTA: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  const sent = h.received().filter((m) => m.method === 'session/prompt').length;
  (h.session as unknown as { runPendingRetry(): void }).runPendingRetry();
  await until('the retry reached agy', () => h.received().filter((m) => m.method === 'session/prompt').length > sent);
  assert.ok(!h.logs.includes('beforeRetry'));
});

test('going back to Claude is offered only when a Claude account has room', async (t) => {
  const room = harness({ env: { FAKE_AGY_QUOTA: '1' }, claudeHasRoom: true });
  t.after(() => room.session.dispose());
  room.session.sendMessage('go');
  await until('parked', () => room.session.retryAt !== null);
  assert.equal(([...room.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>).action, 'claude');

  const none = harness({ env: { FAKE_AGY_QUOTA: '1' }, claudeHasRoom: false });
  t.after(() => none.session.dispose());
  none.session.sendMessage('go');
  await until('parked', () => none.session.retryAt !== null);
  assert.equal(([...none.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>).action, undefined);
});

test('Continue on Claude carries the parked Gemini turn over', async (t) => {
  const h = harness({ env: { FAKE_AGY_QUOTA: '1' }, claudeHasRoom: true });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  h.session.setEngine('claude');
  assert.equal(h.session.retryAt, null);
  assert.equal(h.session.engine, 'claude');
  assert.ok(h.events.some((e) => e.type === 'status' && /on Claude/.test(e.detail ?? '')));
});

// ---------- Gemini multi-account isolation and automatic rotation ------------

test('geminiCommand receives sessionId and rotates cleanly to another Google account on quota', async (t) => {
  const seenSessions: Array<string | undefined> = [];
  let activeDir = '/g/default';
  const settleAt = Date.now() + 5_000;
  const h = harness({
    claudeHasRoom: true,
    geminiCommand: (sessionId) => {
      seenSessions.push(sessionId);
      const envArgs = [
        `FAKE_AGY_LOG=${path.join(tmpHome, `${sessionId}-${seenSessions.length}.agy.jsonl`)}`,
        ...(activeDir === '/g/default' ? ['FAKE_AGY_QUOTA=1'] : []),
      ];
      return { cmd: 'env', args: [...envArgs, process.execPath, fakeAgy] };
    },
    onGeminiLimited: (_ownResetAt, sessionId) => {
      assert.equal(sessionId, h.session.meta.id);
      activeDir = '/g/work';
      // Simulate daemon tearing down the old Gemini process when moving this chat to the new account
      h.session.disposeGemini();
      return { retryAt: settleAt, switchedTo: 'work', why: 'switched' };
    },
    beforeGeminiRetry: (sessionId) => {
      h.logs.push(`beforeGeminiRetry:${sessionId}`);
      return null;
    },
  });
  t.after(() => h.session.dispose());

  h.session.sendMessage('run on quota');
  await until('switched notice', () =>
    h.events.some((e) => e.type === 'status' && /Switched to Google account/.test(e.detail ?? '')),
  );
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.equal(notice.action, undefined, 'do not offer Claude when another Google account took over');
  assert.equal(h.session.retryAt, settleAt);

  // Trigger retry (which calls beforeGeminiRetry and spawns fakeAgy on the non-quota account)
  (h.session as unknown as { runPendingRetry(): void }).runPendingRetry();
  await until('the turn on the second Google account asks permission', () => permissionOf(h) !== undefined);
  h.session.resolvePermission(permissionOf(h)!.requestId, true);
  await until('completed on second Google account', () => h.events.some((e) => e.type === 'result'));
  assert.ok(h.logs.includes(`beforeGeminiRetry:${h.session.meta.id}`));
  assert.deepEqual(seenSessions, [h.session.meta.id, h.session.meta.id]);
});

test('all Gemini accounts out of quota waits for earliest reset across accounts and offers Claude', async (t) => {
  const earliest = Date.now() + 90_000;
  const h = harness({
    env: { FAKE_AGY_QUOTA: '1' },
    claudeHasRoom: true,
    onGeminiLimited: () => ({ retryAt: earliest, switchedTo: null, why: 'all-limited' }),
  });
  t.after(() => h.session.dispose());

  h.session.sendMessage('blocked everywhere');
  await until('all-limited status', () =>
    h.events.some((e) => e.type === 'status' && /across all Google accounts/.test(e.detail ?? '')),
  );
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.equal(notice.action, 'claude');
  assert.equal(h.session.retryAt, earliest);
});

test('parkForAccountSwitch handles Gemini account switches only when targeting gemini', (t) => {
  const gem = harness();
  t.after(() => gem.session.dispose());
  (gem.session as unknown as { status: string }).status = 'running';

  // Claude account switch leaves Gemini alone; Gemini account switch parks it
  assert.equal(gem.session.parkForAccountSwitch(Date.now() + 5_000, 'other-claude', 'limit', 'claude'), false);
  assert.equal(gem.session.parkForAccountSwitch(Date.now() + 5_000, '/g/work', 'switched', 'gemini'), true);
  assert.ok(gem.session.retryAt);

  // And a Gemini account switch leaves a busy Claude chat alone
  const claude = harness({ meta: { engine: 'claude' } });
  t.after(() => claude.session.dispose());
  (claude.session as unknown as { status: string }).status = 'running';
  assert.equal(claude.session.parkForAccountSwitch(Date.now() + 5_000, '/g/work', 'switched', 'gemini'), false);
});

// ---------- Task board MCP & live subagent/command activity -----------------

test('boardMcpUrl attaches taskboard HTTP MCP and systemPrompt.append on session/new, session/resume, and session/load', async (t) => {
  const urlFor = (id: string) => `http://127.0.0.1:45555/mcp/taskboard/${id}`;

  // session/new
  const fresh = harness({ meta: { permissionMode: 'bypassPermissions' }, boardMcpUrl: urlFor });
  t.after(() => fresh.session.dispose());
  fresh.session.sendMessage('hi');
  await until('new result', () => fresh.events.some((e) => e.type === 'result'));
  const reqNew = fresh.received().find((m) => m.method === 'session/new')?.params as Record<string, unknown>;
  assert.deepEqual(reqNew.mcpServers, [{ type: 'http', name: BOARD_SERVER, url: urlFor(fresh.session.meta.id), headers: [] }]);
  assert.equal((reqNew._meta as { antigravity: { systemPrompt: { append: string } } }).antigravity.systemPrompt.append, BOARD_INSTRUCTIONS);

  // session/resume + session/load fallback
  const load = harness({
    meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'earlier-id' },
    env: { FAKE_AGY_NO_RESUME: '1' },
    boardMcpUrl: urlFor,
  });
  t.after(() => load.session.dispose());
  load.session.sendMessage('carry on');
  await until('load result', () => load.events.some((e) => e.type === 'result'));
  for (const method of ['session/resume', 'session/load']) {
    const p = load.received().find((m) => m.method === method)?.params as Record<string, unknown>;
    assert.deepEqual(p.mcpServers, [{ type: 'http', name: BOARD_SERVER, url: urlFor(load.session.meta.id), headers: [] }]);
    assert.equal((p._meta as { antigravity: { systemPrompt: { append: string } } }).antigravity.systemPrompt.append, BOARD_INSTRUCTIONS);
  }
});

test('Gemini invoke_subagent, swarm, and run_command drive live activity, board placement, and clean completion', async (t) => {
  const scriptFile = path.join(tmpHome, `script-${Date.now()}.json`);
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      hold: true,
      startUpdates: [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'board_1',
          name: 'mcp_taskboard_update',
          status: 'in_progress',
          rawInput: { note: 'Working' },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'board_1',
          name: 'mcp_taskboard_update',
          status: 'completed',
          rawOutput: { content: [{ type: 'text', text: 'Saved.' }] },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub_batch',
          name: 'invoke_subagent',
          status: 'in_progress',
          rawInput: {
            Subagents: [
              { TypeName: 'coder', Prompt: '[task:auth/Build] Implement OAuth handler' },
              { TypeName: 'tester', Prompt: 'Write auth integration checks' },
            ],
          },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'swarm_1',
          name: 'swarm',
          status: 'in_progress',
          rawInput: { Description: '[task:docs/Draft] Sync README notes' },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'cmd_1',
          name: 'run_command',
          status: 'in_progress',
          rawInput: { CommandLine: 'npm test', toolSummary: '[task:auth/Test] Run daemon test suite' },
        },
      ],
      endUpdates: [
        { sessionUpdate: 'tool_call_update', toolCallId: 'sub_batch', status: 'completed', rawOutput: { ok: true } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'swarm_1', status: 'completed', rawOutput: { ok: true } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'cmd_1', status: 'completed', rawOutput: { output: 'all passed' } },
      ],
    }),
  );

  const boards = new Boards((id) => path.join(tmpHome, `${id}.board.json`), { changed() {}, asked() {}, settled() {} });
  const gw = await startGateway({
    port: 0,
    handlers: { open: () => ({}), request: () => null, close: () => {} },
    boardMcp: (id) => ({
      read: () => boards.get(id),
      update: (u) => boards.update(id, u, h.session.eventCount),
      differences: (b) => differences(b, h.session.running),
      assign: (places) => assignWork(bForAssign(), h.session.liveAgents, places),
    }),
  });
  t.after(() => gw.close());

  const h = harness({
    meta: { permissionMode: 'bypassPermissions' },
    env: { FAKE_AGY_SCRIPT: scriptFile },
    boardMcpUrl: (id) => `http://127.0.0.1:${gw.port}/mcp/taskboard/${id}`,
  });
  t.after(() => h.session.dispose());
  const bForAssign = () => boards.get(h.session.meta.id);

  // Create board tasks over the gateway HTTP MCP endpoint before starting work.
  const mcpUrl = `http://127.0.0.1:${gw.port}/mcp/taskboard/${h.session.meta.id}`;
  await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'update',
        arguments: {
          tasks: [
            { id: 'auth', title: 'Auth', status: 'working', stages: ['Build', 'Review', 'Test'] },
            { id: 'docs', title: 'Docs', status: 'working', stages: ['Outline', 'Draft'] },
          ],
        },
      },
    }),
  });

  h.session.sendMessage('start work');
  await until('subagents and command active', () => h.session.running.agents.length === 3 && h.session.running.commands.length === 1);

  assert.deepEqual(h.session.activity, { running: true, agents: 3, background: 1 });
  assert.ok(h.activityCalls > 0);
  assert.equal(h.session.mainWork.lastTool, 'Bash');

  // Verify [task:<id>/<stage>] extraction and taskWork placement.
  const work = taskWork(boards.get(h.session.meta.id), h.session.running);
  assert.deepEqual(work.auth, { agents: 1, commands: 1, main: false, stages: { Build: 1, Test: 1 } });
  assert.deepEqual(work.docs, { agents: 1, commands: 0, main: false, stages: { Draft: 1 } });

  // Untagged subagent (`sub_batch#1`) shows up in differences() and can be placed via HTTP MCP `agents`.
  const placeRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'update',
        arguments: {
          agents: [{ id: 'sub_batch#1', task: 'auth', stage: 'Review' }],
        },
      },
    }),
  });
  const placeJson = (await placeRes.json()) as { result: { content: Array<{ text: string }> } };
  assert.match(placeJson.result.content[0].text, /It matches what is running\./);
  assert.equal(taskWork(boards.get(h.session.meta.id), h.session.running).auth.stages.Review, 1);

  // Task board tool calls were suppressed from chat transcript events; other tools were kept.
  const toolNames = h.events.filter((e) => e.type === 'tool_use').map((e) => (e as Extract<ChatEvent, { type: 'tool_use' }>).toolName);
  assert.deepEqual(toolNames, ['Agent', 'swarm', 'Bash']);

  // Release the held turn and verify all live agents/commands clear cleanly.
  h.session.sendMessage('release');
  await until('turn finished and cleared', () => h.session.status === 'idle' && h.events.some((e) => e.type === 'result'));
  assert.deepEqual(h.session.activity, { running: false, agents: 0, background: 0 });
  assert.deepEqual(h.session.running, { agents: [], commands: [], inTurn: false });
  assert.equal(h.session.mainWork.lastTool, undefined);
  assert.deepEqual(h.agents.at(-1), []);
});

test('Gemini interrupt clears live tool activity without leaving stale agents or commands', async (t) => {
  const scriptFile = path.join(tmpHome, `script-cancel-${Date.now()}.json`);
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      hold: true,
      startUpdates: [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub_1',
          name: 'invoke_subagent',
          status: 'pending',
          rawInput: { Prompt: '[task:fix/Build] Investigate race' },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'cmd_1',
          name: 'run_command',
          status: 'in_progress',
          rawInput: { CommandLine: 'sleep 30' },
        },
      ],
    }),
  );

  const h = harness({ env: { FAKE_AGY_SCRIPT: scriptFile } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('active agent and command', () => h.session.activity.agents === 1 && h.session.activity.background === 1);
  await h.session.interrupt();
  await until('cancelled and cleared', () => h.session.status === 'idle' && h.events.some((e) => e.type === 'result'));
  assert.deepEqual(h.session.activity, { running: false, agents: 0, background: 0 });
  assert.deepEqual(h.session.running, { agents: [], commands: [], inTurn: false });
});

// ---------- Forks, stuck statuses, slash commands, failures -----------------

type Internals = {
  parkForLimit(text: string, opts: { stalled?: boolean }): void;
  consecutiveRetries: number;
  pendingPermissions: Map<string, unknown>;
};
const internals = (s: Session) => s as unknown as Internals;
const textOfPrompt = (m: Record<string, unknown> | undefined) =>
  ((m?.params as { prompt: Array<{ text?: string }> }).prompt ?? []).map((b) => b.text ?? '').join('');

test('a forked Gemini chat branches the original conversation with session/fork', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'agy-orig', geminiForkPending: true } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('carry on');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  const fork = h.received().find((m) => m.method === 'session/fork');
  assert.equal((fork?.params as { sessionId: string }).sessionId, 'agy-orig');
  assert.ok(!h.received().some((m) => m.method === 'session/resume' || m.method === 'session/new'), 'the original is never reopened');
  assert.equal(h.session.meta.geminiSessionId, 'fork-of-agy-orig');
  assert.equal(h.session.meta.geminiForkPending, undefined);
});

test('where agy cannot fork, the fork starts afresh told the chat so far', async (t) => {
  const h = harness({
    meta: { permissionMode: 'bypassPermissions', geminiSessionId: 'agy-orig', geminiForkPending: true },
    env: { FAKE_AGY_NO_FORK: '1' },
  });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'what is the capital of Freedonia' });
  append(h.session, { type: 'assistant_text', text: 'Fredville, by most maps' });
  h.session.sendMessage('and its river?');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.ok(h.received().some((m) => m.method === 'session/new'));
  const text = textOfPrompt(h.received().find((m) => m.method === 'session/prompt'));
  assert.match(text, /^\[Context from this chat: you are continuing it in a new session/);
  assert.match(text, /Fredville, by most maps/);
  assert.match(text, /and its river\?$/);
  assert.equal(h.session.meta.geminiSessionId, RECORDED_ID);
  assert.equal(h.session.meta.geminiForkPending, undefined);
  assert.ok(!h.events.some((e) => e.type === 'status' && e.status === 'error'), 'a fork starting afresh is not an error');
});

test('agy runs with CLAUDE_PERSIST_SESSION, so the folders it works in are traced to this chat', async (t) => {
  const envLog = path.join(tmpHome, `env-${counter}.json`);
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_AGY_ENV_LOG: envLog } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('hi');
  await until('the result', () => h.events.some((e) => e.type === 'result'));
  assert.equal(JSON.parse(fs.readFileSync(envLog, 'utf8')).CLAUDE_PERSIST_SESSION, h.session.meta.id);
});

test('an idle Gemini chat can move folders right after a turn', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('hi');
  await until('idle after the result', () => h.session.status === 'idle' && h.events.some((e) => e.type === 'result'));
  h.session.moveTo(os.tmpdir());
  assert.equal(h.session.meta.cwd, os.tmpdir());
});

test('stopping agy answers the permission it was asking, and tells the clients', async (t) => {
  const h = harness();
  t.after(() => h.session.dispose());
  h.session.sendMessage('Create hello.txt and list the folder');
  await until('the permission prompt', () => !!permissionOf(h));
  const ask = permissionOf(h)!;
  internals(h.session).parkForLimit('', { stalled: true });
  await until('the answer', () => h.events.some((e) => e.type === 'permission_resolved'));
  const resolved = h.events.find((e) => e.type === 'permission_resolved') as Extract<ChatEvent, { type: 'permission_resolved' }>;
  assert.equal(resolved.requestId, ask.requestId);
  assert.equal(resolved.allowed, false);
  assert.equal(internals(h.session).pendingPermissions.size, 0);
});

test('a Gemini turn the stall watchdog parked can be stopped, and moved to Claude', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  await until('the first words', () => h.deltas.length > 0);
  internals(h.session).parkForLimit('', { stalled: true });
  assert.notEqual(h.session.retryAt, null);
  // "Continue on Claude" is not refused as "working": nothing is.
  const moved = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => moved.session.dispose());
  moved.session.sendMessage('long job');
  await until('the first words', () => moved.deltas.length > 0);
  internals(moved.session).parkForLimit('', { stalled: true });
  moved.session.setEngine('claude');
  assert.equal(moved.session.engine, 'claude');

  await h.session.interrupt();
  assert.equal(h.session.retryAt, null);
  assert.equal(h.session.status, 'idle');
});

test('a stalled Gemini turn given up on ends in error, not running', async (t) => {
  const h = harness({ env: { FAKE_AGY_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  await until('the first words', () => h.deltas.length > 0);
  internals(h.session).consecutiveRetries = 99;
  internals(h.session).parkForLimit('', { stalled: true });
  assert.equal(h.session.retryAt, null);
  assert.equal(h.session.status, 'error');
});

test('a Gemini turn restored after a restart is not shown running, and can continue on Claude', async (t) => {
  const h = harness({ env: { FAKE_AGY_QUOTA: '1' } });
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  await h.session.dispose();
  const again = harness({ meta: { ...h.session.meta } });
  t.after(() => again.session.dispose());
  again.session.restorePending();
  assert.notEqual(again.session.retryAt, null);
  assert.notEqual(again.session.status, 'running');
  again.session.setEngine('claude');
  assert.equal(again.session.engine, 'claude');
});

test('/clear on Gemini starts a new Antigravity conversation instead of sending the words', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('hi');
  await until('the first result', () => h.events.some((e) => e.type === 'result'));
  assert.equal(h.session.meta.geminiSessionId, RECORDED_ID);
  h.session.sendMessage('/clear');
  assert.equal(h.session.meta.geminiSessionId, undefined);
  assert.equal(h.session.status, 'idle');
  assert.ok(h.events.some((e) => e.type === 'status' && /new Gemini conversation/.test(e.detail ?? '')));
  h.session.sendMessage('/new');
  h.session.sendMessage('fresh start');
  await until('the second result', () => h.events.filter((e) => e.type === 'result').length === 2);
  const prompts = h.received().filter((m) => m.method === 'session/prompt').map(textOfPrompt);
  assert.deepEqual(prompts, ['hi', 'fresh start']);
  assert.equal(h.received().filter((m) => m.method === 'session/new').length, 2);
  assert.ok(!h.received().some((m) => m.method === 'session/resume'));
});

test('/compact and /plan reach agy as its own commands, with what Gemini missed held for the next message', async (t) => {
  const h = harness({
    meta: { permissionMode: 'bypassPermissions', engine: 'claude', sdkSessionId: 'sdk-1' },
  });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'rename the widget' });
  append(h.session, { type: 'assistant_text', text: 'Renamed it to gizmo' });
  h.session.setEngine('gemini');
  h.session.sendMessage('/compact');
  await until('the first result', () => h.events.some((e) => e.type === 'result'));
  h.session.sendMessage('what did we rename?');
  await until('the second result', () => h.events.filter((e) => e.type === 'result').length === 2);
  const prompts = h.received().filter((m) => m.method === 'session/prompt').map(textOfPrompt);
  assert.equal(prompts[0], '/compact');
  assert.match(prompts[1], /Renamed it to gizmo/);
});

test('Google overloaded: the Gemini turn is retried, not failed, and Anthropic is not blamed', async (t) => {
  const h = harness({ env: { FAKE_AGY_OVERLOAD: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.match(notice.detail ?? '', /Gemini's servers are overloaded/);
  assert.notEqual(h.session.status, 'running');
  assert.ok(!h.logs.includes('beforeRetry'));
});

test('agy that will not start is retried shortly', async (t) => {
  const h = harness({ env: { FAKE_AGY_CRASH: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.match(notice.detail ?? '', /Antigravity \(agy\) could not be started/);
  assert.ok(h.session.retryAt! - Date.now() < 60_000);
});

test('agy not signed in says so plainly, and does not retry', async (t) => {
  const h = harness({ env: { FAKE_AGY_AUTH: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the failure', () => h.session.status === 'error');
  assert.equal(h.session.retryAt, null);
  const notice = [...h.events].reverse().find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }>;
  assert.match(notice.detail ?? '', /not signed in/);
});
