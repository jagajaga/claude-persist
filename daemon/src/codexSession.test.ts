// A chat on Codex, driven end to end against a fake `codex app-server`
// (fixtures/fake-codex.mjs) that speaks the app-server's JSON-RPC as
// codex-cli 0.179.0 does. No test here reaches OpenAI.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatEvent, EngineModel, PersistedEvent } from '@claude-persist/shared';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-test-'));
fs.mkdirSync(path.join(tmpHome, '.claude-persist', 'sessions'), { recursive: true });
process.env.HOME = tmpHome;
after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const { DaemonSession } = await import('./session.js');
const { BOARD_INSTRUCTIONS } = await import('./boardMcp.js');
const { CODEX_BYPASS_POLICY } = await import('./codexRunner.js');
type Session = InstanceType<typeof DaemonSession>;

const fakeCodex = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'fake-codex.mjs');
const KNOWN_THREAD = '01a28df6-d5e4-74d2-96c5-a69650c46e1d';

type Msg = Record<string, unknown> & { method?: string; params?: Record<string, unknown>; id?: unknown; result?: unknown };

interface Harness {
  session: Session;
  events: ChatEvent[];
  deltas: string[];
  thinking: string[];
  logs: string[];
  models: EngineModel[][];
  limits: unknown[];
  calls: string[];
  /** What was at work each time the chat's activity changed. */
  running: Array<ReturnType<() => Session['running']>>;
  retitled: number;
  /** Everything the fake app-server received, parsed. */
  received(): Msg[];
}

let counter = 0;

function harness(
  over: {
    meta?: Record<string, unknown>;
    env?: Record<string, string>;
    command?: null;
    codexHome?: string;
    ensureCodex?: () => Promise<void>;
    /** Asked before codexCommand answers; false: answer null, as before an install. */
    installed?: () => boolean;
    boardMcpUrl?: (id: string) => string | undefined;
    codexMcpServers?: Record<string, unknown>;
    codexModels?: EngineModel[];
    claudeHasRoom?: boolean;
    codexAvailable?: boolean;
    geminiAvailable?: boolean;
    onCodexLimited?: (ownResetAt: number, sessionId: string) => { retryAt: number; switchedTo: string | null; why: string };
    onCodexAuthFailure?: (sessionId: string) => { retryAt: number; switchedTo: string | null };
    /** The Claude account the titler may use; absent: none has room. */
    titleConfigDir?: string | null;
    claudeDir?: string;
  } = {},
): Harness {
  const id = `codex-${Date.now()}-${counter++}`;
  const logFile = path.join(tmpHome, `${id}.codex.jsonl`);
  const h: Harness = {
    session: null as unknown as Session,
    events: [],
    deltas: [],
    thinking: [],
    logs: [],
    models: [],
    limits: [],
    calls: [],
    running: [],
    retitled: 0,
    received: () =>
      fs.existsSync(logFile)
        ? fs
            .readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Msg)
        : [],
  };
  const env = { FAKE_CODEX_LOG: logFile, ...over.env };
  const meta = { id, title: 'Session 1', cwd: '/tmp', createdAt: 0, lastActivityAt: 0, engine: 'codex' as const, ...over.meta };
  h.session = new DaemonSession(meta as never, {
    onEvent: (_id: string, e: PersistedEvent) => h.events.push(e.event),
    onDelta: (_id: string, text: string) => h.deltas.push(text),
    onThinkingDelta: (_id: string, text: string) => h.thinking.push(text),
    onMetaChanged() {},
    onRetitled: () => h.retitled++,
    onActivity: () => h.running.push(h.session.running),
    ...('titleConfigDir' in over ? { titleConfigDir: () => over.titleConfigDir } : {}),
    siblingTitles: () => [],
    onModels() {},
    onRateLimit() {},
    onUsage() {},
    onTokens: (_, usage) => h.calls.push(`meter:${usage.inputTokens}:${usage.outputTokens}`),
    rateLimitWindows: () => ({}),
    log: (m: string) => h.logs.push(m),
    onLimited: (at: number) => ({ retryAt: at, switchedTo: null, why: 'all-limited' }),
    onAuthFailure: () => ({ retryAt: 0, switchedTo: null }),
    fetchOpenIncidents: async () => null,
    beforeRetry: () => {
      h.calls.push('beforeRetry');
      return null;
    },
    onAgents() {},
    boardMcpUrl: over.boardMcpUrl,
    geminiAvailable: () => over.geminiAvailable ?? false,
    claudeHasRoom: () => over.claudeHasRoom ?? false,
    // The fake reads its knobs from its environment, fixed when it starts.
    ensureCodex: over.ensureCodex,
    codexCommand: () =>
      over.command === null || over.installed?.() === false
        ? null
        : {
            command: 'env',
            args: [...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, fakeCodex],
            env: { ...process.env, ...(over.codexHome ? { CODEX_HOME: over.codexHome } : {}) },
          },
    codexMcpServers: () => over.codexMcpServers ?? {},
    codexAvailable: () => over.codexAvailable ?? false,
    codexModels: () => over.codexModels ?? [],
    onCodexModels: (models: EngineModel[]) => h.models.push(models),
    onCodexRateLimits: (_id: string, snapshot: unknown) => h.limits.push(snapshot),
    onCodexLimited: over.onCodexLimited,
    onCodexAuthFailure: over.onCodexAuthFailure,
    beforeCodexRetry: () => {
      h.calls.push('beforeCodexRetry');
      return null;
    },
    onCodexTurnFinished: () => h.calls.push('onCodexTurnFinished'),
  });
  return h;
}

async function until(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Ev<T extends ChatEvent['type']> = Extract<ChatEvent, { type: T }>;
const of = <T extends ChatEvent['type']>(h: Harness, type: T): Array<Ev<T>> => h.events.filter((e) => e.type === type) as Array<Ev<T>>;
const pendingAsk = (h: Harness): Ev<'permission_request'> | undefined => {
  const resolved = new Set(of(h, 'permission_resolved').map((e) => e.requestId));
  return of(h, 'permission_request').find((e) => !resolved.has(e.requestId));
};
const request = (h: Harness, method: string): Msg | undefined => h.received().find((m) => m.method === method);
/** Our answers to the server's requests, in order. */
const answers = (h: Harness): unknown[] => h.received().filter((m) => !m.method && m.id !== undefined).map((m) => m.result);
const done = (h: Harness): Promise<void> => until('the result', () => of(h, 'result').length > 0);

function append(session: Session, event: ChatEvent): void {
  (session as unknown as { appendEvent(e: ChatEvent): void }).appendEvent(event);
}

test('a Codex turn becomes the same events a Claude turn makes', async (t) => {
  const h = harness();
  t.after(() => h.session.dispose());
  h.session.sendMessage('Create hello.txt and list the folder');
  assert.equal(h.session.status, 'running');

  await until('the command permission', () => !!pendingAsk(h));
  const cmd = pendingAsk(h)!;
  assert.equal(cmd.toolName, 'Bash');
  assert.equal((cmd.input as Record<string, unknown>).command, "/bin/bash -lc 'ls -la'");
  h.session.resolvePermission(cmd.requestId, true);

  await until('the file permission', () => !!pendingAsk(h));
  const file = pendingAsk(h)!;
  assert.equal(file.toolName, 'Write');
  assert.equal((file.input as Record<string, unknown>).file_path, '/tmp/hello.txt');
  h.session.resolvePermission(file.requestId, true);

  await done(h);
  await until('idle', () => h.session.status === 'idle');
  assert.deepEqual(
    h.events.map((e) => e.type).filter((k) => k !== 'status'),
    [
      'user_message',
      'thinking',
      'tool_use', // Bash
      'permission_request',
      'permission_resolved',
      'tool_result',
      'tool_use', // Write hello.txt
      'tool_use', // Edit notes.md
      'permission_request',
      'permission_resolved',
      'tool_result',
      'tool_result',
      'tool_use', // TodoWrite
      'tool_result',
      'assistant_text',
      'result',
    ],
  );
  const uses = of(h, 'tool_use');
  assert.deepEqual(uses.map((u) => u.toolName), ['Bash', 'Write', 'Edit', 'TodoWrite']);
  const write = uses[1].input as Record<string, unknown>;
  assert.equal(write.content, 'hi\n');
  // Claude's argument names first, Codex's own after.
  assert.deepEqual(Object.keys(uses[2].input as object).slice(0, 3), ['file_path', 'old_string', 'new_string']);
  assert.equal((uses[2].input as Record<string, unknown>).old_string, '# Notes\nold line');
  assert.equal((uses[2].input as Record<string, unknown>).new_string, '# Notes\nnew line');
  const todos = (uses[3].input as { todos: Array<{ status: string }> }).todos;
  assert.deepEqual(todos.map((x) => x.status), ['completed', 'in_progress']);
  const results = of(h, 'tool_result');
  assert.equal(results[0].summary, 'total 0\nhello.txt\n');
  assert.equal(results[1].summary, 'Created /tmp/hello.txt');
  assert.equal(results[2].summary, 'Edited /tmp/notes.md');
  // One assistant_text for the whole message, its chunks streamed as deltas.
  const answer = of(h, 'assistant_text')[0];
  assert.equal(answer.text, 'The folder has hello.txt.');
  assert.equal(h.deltas.join(''), answer.text);
  assert.equal(of(h, 'thinking')[0].text, '**Planning the file** then listing it');
  assert.equal(h.thinking.join(''), '**Planning the file** then listing it');
  const result = of(h, 'result')[0];
  assert.equal(result.summary, answer.text);
  assert.ok(h.calls.includes('meter:1500:360'));
  assert.equal(result.contextTokens, 9860);
  assert.equal(result.contextWindow, 272000);
  assert.equal(result.turnTokens, 4000);
  // Codex's thread is kept to resume, and its name taken with the project tag.
  assert.match(h.session.meta.codexThreadId ?? '', /^01a28df7-/);
  assert.equal(h.session.meta.title, 'tmp|Create And List File');
  assert.equal(h.session.meta.engineSeen?.codex, h.events.findIndex((e) => e.type === 'result') + 1);
  // Both approvals were answered yes, in Codex's words.
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
  // The usage windows and models reached the daemon.
  assert.equal((h.limits.at(-1) as { primary: { usedPercent: number } }).primary.usedPercent, 12);
  await until('the models', () => h.models.length > 0);
  assert.deepEqual(h.models[0], [
    { value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', effortLevels: ['low', 'medium', 'high'] },
  ]);
  assert.ok(h.calls.includes('onCodexTurnFinished'));
  // The handshake, then a thread in the chat's folder, unsandboxed and asking about all but safe reads.
  const methods = h.received().map((m) => m.method).filter((m) => m && m !== 'model/list');
  assert.deepEqual(methods.slice(0, 3), ['initialize', 'initialized', 'thread/start']);
  const start = request(h, 'thread/start')!.params!;
  assert.equal(start.cwd, '/tmp');
  assert.equal(start.approvalPolicy, 'untrusted');
  assert.equal(start.sandbox, 'danger-full-access');
  assert.deepEqual((start.config as Record<string, unknown>).project_doc_fallback_filenames, ['CLAUDE.md']);
  const turn = request(h, 'turn/start')!.params!;
  assert.deepEqual(turn.input, [{ type: 'text', text: 'Create hello.txt and list the folder', text_elements: [] }]);
  assert.equal(turn.approvalPolicy, 'untrusted');
  assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('a command Codex parsed as a read runs without asking; the edit is still asked', async (t) => {
  const h = harness({ env: { FAKE_CODEX_READS: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the file permission', () => !!pendingAsk(h));
  assert.equal(pendingAsk(h)!.toolName, 'Write');
  h.session.resolvePermission(pendingAsk(h)!.requestId, true);
  await done(h);
  assert.equal(of(h, 'permission_request').length, 1);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
});

test('a refused permission declines it, and the card says so', async (t) => {
  const h = harness();
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the command permission', () => !!pendingAsk(h));
  h.session.resolvePermission(pendingAsk(h)!.requestId, false);
  await until('the file permission', () => !!pendingAsk(h));
  h.session.resolvePermission(pendingAsk(h)!.requestId, false);
  await done(h);
  assert.deepEqual(answers(h), [{ decision: 'decline' }, { decision: 'decline' }]);
  const results = of(h, 'tool_result');
  assert.equal(results[0].summary, 'Declined');
  assert.equal(results[0].isError, true);
  assert.equal(results[1].summary, 'Declined');
});

test('acceptEdits allows file changes without asking, and still asks for commands', async (t) => {
  const h = harness({ meta: { permissionMode: 'acceptEdits' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the command permission', () => !!pendingAsk(h));
  assert.equal(pendingAsk(h)!.toolName, 'Bash');
  h.session.resolvePermission(pendingAsk(h)!.requestId, true);
  await done(h);
  assert.equal(of(h, 'permission_request').length, 1);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
});

test('bypass runs unsandboxed with no approvals, and allows anything Codex still asks', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  assert.equal(of(h, 'permission_request').length, 0);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
  const start = request(h, 'thread/start')!.params!;
  assert.deepEqual(start.approvalPolicy, CODEX_BYPASS_POLICY);
  assert.equal(start.sandbox, 'danger-full-access');
  const turn = request(h, 'turn/start')!.params!;
  assert.deepEqual(turn.approvalPolicy, CODEX_BYPASS_POLICY);
  assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('super bypass answers every approval yes', async (t) => {
  const h = harness({ meta: { permissionMode: 'default' } });
  t.after(() => h.session.dispose());
  await h.session.setAutoApprove(true);
  h.session.sendMessage('go');
  await done(h);
  assert.equal(of(h, 'permission_request').length, 0);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
  assert.deepEqual(request(h, 'turn/start')!.params!.approvalPolicy, CODEX_BYPASS_POLICY);
});

test('plan mode refuses commands and file changes without asking, unsandboxed', async (t) => {
  const h = harness({ meta: { permissionMode: 'plan' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  assert.equal(of(h, 'permission_request').length, 0);
  assert.deepEqual(answers(h), [{ decision: 'decline' }, { decision: 'decline' }]);
  const start = request(h, 'thread/start')!.params!;
  assert.equal(start.approvalPolicy, 'untrusted');
  assert.equal(start.sandbox, 'danger-full-access');
  assert.deepEqual(request(h, 'turn/start')!.params!.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('plan mode still runs a command that only reads', async (t) => {
  const h = harness({ meta: { permissionMode: 'plan' }, env: { FAKE_CODEX_READS: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  assert.equal(of(h, 'permission_request').length, 0);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'decline' }]);
});

test('a chat Codex ran before resumes its thread, with the chosen model and effort', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', codexThreadId: KNOWN_THREAD, codexModel: 'gpt-6.2-sol', codexEffort: 'high' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('carry on');
  await done(h);
  const methods = h.received().map((m) => m.method).filter((m) => m && m !== 'model/list');
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'initialized', 'thread/resume', 'turn/start']);
  const resume = request(h, 'thread/resume')!.params!;
  assert.equal(resume.threadId, KNOWN_THREAD);
  assert.equal(resume.excludeTurns, true);
  assert.equal(resume.model, 'gpt-6.2-sol');
  const turn = request(h, 'turn/start')!.params!;
  assert.equal(turn.threadId, KNOWN_THREAD);
  assert.equal(turn.model, 'gpt-6.2-sol');
  assert.equal(turn.effort, 'high');
  assert.equal(h.session.meta.codexThreadId, KNOWN_THREAD);
  assert.equal(h.session.codexActiveModel, 'gpt-6.2-sol');
  // What the reopened thread used before is not this turn's.
  assert.equal(of(h, 'result')[0].turnTokens, undefined);
});

test('a lost Codex thread starts afresh and is told the chat so far', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', codexThreadId: 'gone' }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'What is the plan for the parser?' });
  append(h.session, { type: 'assistant_text', text: 'Rewrite the tokenizer first.' });
  h.session.sendMessage('and then?');
  await done(h);
  const methods = h.received().map((m) => m.method).filter((m) => m && m !== 'model/list');
  assert.deepEqual(methods.slice(0, 5), ['initialize', 'initialized', 'thread/resume', 'thread/start', 'turn/start']);
  assert.notEqual(h.session.meta.codexThreadId, 'gone');
  assert.ok(of(h, 'status').some((e) => /could not be reopened/.test(e.detail ?? '')));
  const text = ((request(h, 'turn/start')!.params!.input as Array<{ text?: string }>)[0].text) ?? '';
  assert.match(text, /^\[Context from this chat: you are continuing it in a new session/);
  assert.match(text, /User: What is the plan for the parser\?/);
  assert.match(text, /Assistant: Rewrite the tokenizer first\./);
  assert.match(text, /and then\?$/);
});

test('a forked Codex chat branches the original thread with thread/fork', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', codexThreadId: KNOWN_THREAD, codexForkPending: true }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('try the other way');
  await done(h);
  const fork = request(h, 'thread/fork')!.params!;
  assert.equal(fork.threadId, KNOWN_THREAD);
  assert.ok(h.session.meta.codexThreadId && h.session.meta.codexThreadId !== KNOWN_THREAD);
  assert.equal(h.session.meta.codexForkPending, undefined);
  assert.equal(request(h, 'turn/start')!.params!.threadId, h.session.meta.codexThreadId);
  assert.ok(!request(h, 'thread/start'));
});

test('where Codex cannot fork, the fork starts afresh told the chat so far', async (t) => {
  const h = harness({
    meta: { permissionMode: 'bypassPermissions', codexThreadId: KNOWN_THREAD, codexForkPending: true },
    env: { FAKE_CODEX_SIMPLE: '1', FAKE_CODEX_FORK_FAIL: '1' },
  });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'Earlier question' });
  append(h.session, { type: 'assistant_text', text: 'Earlier answer' });
  h.session.sendMessage('go on');
  await done(h);
  assert.ok(request(h, 'thread/start'));
  assert.ok(of(h, 'status').some((e) => /could not branch the original conversation/.test(e.detail ?? '')));
  assert.match(((request(h, 'turn/start')!.params!.input as Array<{ text?: string }>)[0].text) ?? '', /User: Earlier question/);
  assert.equal(h.session.meta.codexForkPending, undefined);
});

test('stop interrupts the Codex turn', async (t) => {
  const h = harness({ env: { FAKE_CODEX_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('count to a million');
  await until('the first words', () => h.deltas.length > 0);
  await h.session.interrupt();
  await done(h);
  const interrupt = request(h, 'turn/interrupt')!.params!;
  assert.equal(interrupt.threadId, h.session.meta.codexThreadId);
  assert.match(String(interrupt.turnId), /^01a28df7-/);
  assert.equal(of(h, 'result')[0].summary, 'Stopped');
  await until('idle', () => h.session.status === 'idle');
});

test('a mid-turn message is steered into the live turn', async (t) => {
  const h = harness({ env: { FAKE_CODEX_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  await until('the first words', () => h.deltas.length > 0);
  h.session.sendMessage('also check the tests');
  await until('the steer', () => !!request(h, 'turn/steer'));
  const steer = request(h, 'turn/steer')!.params!;
  assert.deepEqual(steer.input, [{ type: 'text', text: 'also check the tests', text_elements: [] }]);
  assert.match(String(steer.expectedTurnId), /^01a28df7-/);
  assert.equal(h.received().filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(h.session.status, 'running');
  await h.session.interrupt();
  await done(h);
  assert.equal(of(h, 'result').length, 1);
});

test('/clear starts a new Codex thread instead of sending the words', async (t) => {
  const h = harness({ meta: { codexThreadId: KNOWN_THREAD, permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('/clear');
  assert.equal(h.session.meta.codexThreadId, undefined);
  assert.ok(of(h, 'status').some((e) => /Started a new Codex conversation/.test(e.detail ?? '')));
  assert.equal(h.session.status, 'idle');
  h.session.sendMessage('fresh start');
  await done(h);
  assert.ok(request(h, 'thread/start'));
  assert.ok(!request(h, 'thread/resume'));
});

test('/compact compacts the thread through thread/compact/start', async (t) => {
  const h = harness({ meta: { codexThreadId: KNOWN_THREAD, permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('/compact');
  await done(h);
  assert.equal(request(h, 'thread/compact/start')!.params!.threadId, KNOWN_THREAD);
  assert.ok(!request(h, 'turn/start'));
  assert.equal(of(h, 'result')[0].summary, 'Compacted the conversation.');
  await until('idle', () => h.session.status === 'idle');
});

test('images go to Codex as images: the bytes sent, or the upload on disk', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('what is this?', [
    { kind: 'image', name: 'a.png', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
    { kind: 'image', name: 'b.png', mediaType: 'image/png', data: '', path: '/tmp/uploads/b.png' },
    { kind: 'file', path: '/tmp/notes.txt' },
  ]);
  await done(h);
  const input = request(h, 'turn/start')!.params!.input as Array<Record<string, unknown>>;
  assert.equal(input[0].type, 'text');
  assert.match(String(input[0].text), /Attached files \(read them as needed\):\n\/tmp\/notes\.txt$/);
  assert.deepEqual(input.slice(1), [
    { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
    { type: 'localImage', path: '/tmp/uploads/b.png' },
  ]);
});

test('choosing a model and effort on a Codex chat keeps Claude’s choices, and drops an effort the new model lacks', async () => {
  const h = harness({
    meta: { model: 'opus', effort: 'max', codexEffort: 'max' },
    codexModels: [
      { value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', effortLevels: ['low', 'medium', 'high'] },
    ],
  });
  await h.session.setOptions({ model: 'gpt-6.2-sol' });
  assert.equal(h.session.meta.codexModel, 'gpt-6.2-sol');
  assert.equal(h.session.meta.codexEffort, undefined);
  await h.session.setOptions({ effort: 'high' });
  assert.equal(h.session.meta.codexEffort, 'high');
  await h.session.setOptions({ model: 'default', effort: null });
  assert.equal(h.session.meta.codexModel, undefined);
  assert.equal(h.session.meta.codexEffort, undefined);
  assert.equal(h.session.meta.model, 'opus');
  assert.equal(h.session.meta.effort, 'max');
  await h.session.dispose();
});

test('moving a Claude chat to Codex tells Codex the conversation, and Gemini’s part is named as Gemini’s', async (t) => {
  const h = harness({ meta: { engine: undefined, sdkSessionId: 'claude-conv', permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  append(h.session, { type: 'user_message', text: 'Fix the login bug' });
  append(h.session, { type: 'tool_use', toolUseId: 'a', toolName: 'Read', input: {} });
  append(h.session, { type: 'assistant_text', text: 'Fixed: the token was compared before trimming.' });
  const before = h.session.eventCount;
  h.session.setEngine('codex');
  assert.equal(h.session.engine, 'codex');
  assert.equal(h.session.meta.engineSeen?.claude, before);
  assert.equal((h.events.at(-1) as Ev<'status'>).detail, 'Now on Codex.');

  h.session.sendMessage('Now add a test');
  await done(h);
  const text = ((request(h, 'turn/start')!.params!.input as Array<{ text?: string }>)[0].text) ?? '';
  assert.match(text, /^\[Context from this chat: part of it ran on another assistant \(Claude\)/);
  assert.match(text, /User: Fix the login bug\n\(tools used: Read\)\nAssistant: Fixed: the token/);
  assert.match(text, /Now add a test$/);

  // On to Gemini and back: Codex is told only what Gemini did, named as Gemini.
  await until('idle', () => h.session.status === 'idle');
  h.session.setEngine('gemini');
  append(h.session, { type: 'user_message', text: 'Gemini question' });
  append(h.session, { type: 'assistant_text', text: 'Gemini answer' });
  (h.session.meta.engineSeen as Record<string, number>).gemini = h.session.eventCount;
  h.session.setEngine('codex');
  assert.equal((h.events.at(-1) as Ev<'status'>).detail, 'Back on Codex.');
  const take = (h.session as unknown as { takeHandoff(e: string, seq: number): string | null }).takeHandoff.bind(h.session);
  const handoff = take('codex', h.session.eventCount);
  assert.ok(handoff);
  assert.match(handoff, /another assistant \(Gemini\)/);
  assert.match(handoff, /User: Gemini question/);
  assert.doesNotMatch(handoff, /Fix the login bug/);
  // And Claude, back last, is told both, named after the one that ran last.
  h.session.setEngine('claude');
  const toClaude = take('claude', h.session.eventCount);
  assert.ok(toClaude);
  assert.match(toClaude, /User: Now add a test/);
  assert.match(toClaude, /User: Gemini question/);
  assert.match(toClaude, /another assistant \(Codex\)/);
});

test('moving is refused mid-turn on Codex', async (t) => {
  const h = harness({ env: { FAKE_CODEX_HANG: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('long job');
  assert.throws(() => h.session.setEngine('claude'), /working/);
  assert.equal(h.session.engine, 'codex');
});

test('Continue on Codex: offered when Claude is out of quota, Gemini is not signed in and Codex is', () => {
  const h = harness({ meta: { engine: undefined }, codexAvailable: true });
  (h.session as unknown as { parkForLimit(t: string): void }).parkForLimit("You've hit your limit · resets 5pm");
  assert.equal((h.events.at(-1) as Ev<'status'>).action, 'codex');
  void h.session.dispose();
  const both = harness({ meta: { engine: undefined }, codexAvailable: true, geminiAvailable: true });
  (both.session as unknown as { parkForLimit(t: string): void }).parkForLimit("You've hit your limit · resets 5pm");
  assert.equal((both.events.at(-1) as Ev<'status'>).action, 'gemini');
  void both.session.dispose();
});

test('the task board and Claude’s MCP servers reach Codex as thread config', async (t) => {
  const h = harness({
    meta: { permissionMode: 'bypassPermissions' },
    env: { FAKE_CODEX_SIMPLE: '1' },
    boardMcpUrl: (id) => `http://127.0.0.1:9/board/${id}/mcp`,
    codexMcpServers: { hands: { url: 'http://127.0.0.1:7/mcp', http_headers: { Authorization: 'Bearer x' } } },
  });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  const start = request(h, 'thread/start')!.params!;
  const servers = (start.config as { mcp_servers: Record<string, { url: string }> }).mcp_servers;
  assert.equal(servers.taskboard.url, `http://127.0.0.1:9/board/${h.session.meta.id}/mcp`);
  assert.equal(servers.hands.url, 'http://127.0.0.1:7/mcp');
  assert.ok(String(start.developerInstructions).startsWith(BOARD_INSTRUCTIONS));
  assert.match(String(start.developerInstructions), /app_update__build__check_apk/);
  // /mcp lists them, with the state Codex reported.
  const panel = await h.session.mcpPanel();
  assert.equal(panel.engine, 'codex');
  assert.deepEqual(panel.servers.map((r) => [r.name, r.status]).sort(), [['hands', 'configured'], ['taskboard', 'connected']]);
});

test('Codex runs under the chat’s Codex home, sharing the default home’s threads, with CLAUDE_PERSIST_SESSION', async (t) => {
  const envLog = path.join(tmpHome, `env-${Date.now()}.json`);
  const home = path.join(tmpHome, '.codex-accounts', 'work');
  // A thread the account wrote before its storage was shared: moved, not lost.
  const old = path.join(home, 'sessions', '2026', '12', '01', 'rollout-old.jsonl');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, '{}\n');
  fs.writeFileSync(path.join(home, 'auth.json'), '{"own":true}');
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SIMPLE: '1', FAKE_CODEX_ENV_LOG: envLog }, codexHome: home });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  const shared = path.join(tmpHome, '.codex');
  assert.deepEqual(JSON.parse(fs.readFileSync(envLog, 'utf8')), { CODEX_HOME: home, CODEX_SQLITE_HOME: shared, CLAUDE_PERSIST_SESSION: h.session.meta.id });
  for (const dir of ['sessions', 'archived_sessions', 'thread-writer-locks']) {
    assert.ok(fs.lstatSync(path.join(home, dir)).isSymbolicLink(), dir);
    assert.equal(fs.realpathSync(path.join(home, dir)), fs.realpathSync(path.join(shared, dir)));
  }
  assert.equal(fs.readFileSync(path.join(shared, 'sessions', '2026', '12', '01', 'rollout-old.jsonl'), 'utf8'), '{}\n');
  assert.ok(!fs.lstatSync(path.join(home, 'auth.json')).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(shared, 'auth.json')), false);
});

test('a thread the account just left still writes is waited for, then reopened', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions', codexThreadId: KNOWN_THREAD }, env: { FAKE_CODEX_SIMPLE: '1', FAKE_CODEX_WRITER_BUSY: '2' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('carry on');
  await done(h);
  assert.equal(h.received().filter((m) => m.method === 'thread/resume').length, 3);
  assert.equal(h.received().filter((m) => m.method === 'thread/start').length, 0);
  assert.equal(h.session.meta.codexThreadId, KNOWN_THREAD);
});

test('a question Codex asks is put to the person, and the answer goes back', async (t) => {
  const h = harness({ env: { FAKE_CODEX_QUESTION: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('start a project');
  await until('the question', () => of(h, 'question_request').length > 0);
  const q = of(h, 'question_request')[0];
  assert.deepEqual(q.questions, [{ question: 'Which language?', header: 'Language', multiSelect: false, options: [{ label: 'Rust' }, { label: 'Go' }] }]);
  h.session.resolvePermission(q.requestId, true, undefined, { 'Which language?': 'Go' });
  await done(h);
  assert.equal(of(h, 'assistant_text')[0].text, 'You picked Go.');
  assert.deepEqual(answers(h), [{ answers: { q1: { answers: ['Go'] } } }]);
});

test('a Codex turn out of usage is kept and retried when the window resets', async (t) => {
  let asked: number | null = null;
  const h = harness({
    env: { FAKE_CODEX_LIMIT: '1' },
    claudeHasRoom: true,
    onCodexLimited: (ownResetAt) => {
      asked = ownResetAt;
      return { retryAt: ownResetAt, switchedTo: null, why: 'single-account' };
    },
  });
  t.after(() => h.session.dispose());
  const sent = Date.now();
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  assert.ok(asked);
  // The full window's reset (an hour from now), with a little margin.
  assert.ok(asked! > sent + 3600_000 - 5_000 && asked! < sent + 3600_000 + 60_000, String(asked! - sent));
  const notice = of(h, 'status').at(-1)!;
  assert.match(notice.detail ?? '', /Codex's usage limit is reached\. Waiting until/);
  assert.equal(notice.action, 'claude');
  assert.equal(h.session.status, 'idle');
  assert.equal((h.limits.at(-1) as { primary: { usedPercent: number } }).primary.usedPercent, 100);
});

test('a Codex limit with another account free moves there and carries on', async (t) => {
  const h = harness({ env: { FAKE_CODEX_LIMIT: '1' }, onCodexLimited: () => ({ retryAt: Date.now() + 60_000, switchedTo: 'work', why: 'switched' }) });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  assert.match(of(h, 'status').at(-1)!.detail ?? '', /Switched to ChatGPT account "work"/);
});

test('an expired ChatGPT login asks for a sign-in and is not retried', async (t) => {
  let told = 0;
  const h = harness({
    meta: { codexAccount: '/home/x/.codex-accounts/work' },
    env: { FAKE_CODEX_AUTH: '1' },
    onCodexAuthFailure: () => {
      told++;
      return { retryAt: 0, switchedTo: null };
    },
  });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('the sign-in notice', () => of(h, 'status').some((e) => e.action === 'codexSignin'));
  const notice = of(h, 'status').find((e) => e.action === 'codexSignin')!;
  assert.match(notice.detail ?? '', /not signed in/);
  assert.equal(notice.account, '/home/x/.codex-accounts/work');
  assert.equal(told, 1);
  assert.equal(h.session.retryAt, null);
  assert.notEqual(h.session.status, 'running');
});

test('OpenAI overloaded: the Codex turn is retried, not failed, and Anthropic is not blamed', async (t) => {
  const h = harness({ env: { FAKE_CODEX_OVERLOAD: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  assert.match(of(h, 'status').at(-1)!.detail ?? '', /^Codex's servers are overloaded/);
});

test('a Codex that will not start is retried shortly', async (t) => {
  const h = harness({ env: { FAKE_CODEX_CRASH: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  assert.match(of(h, 'status').at(-1)!.detail ?? '', /^Codex could not be started for this turn/);
});

test('without Codex installed the chat says so instead of hanging', () => {
  const h = harness({ command: null });
  h.session.sendMessage('go');
  assert.ok(of(h, 'status').some((e) => /Codex is not installed/.test(e.detail ?? '')));
  assert.equal(h.session.status, 'idle');
  void h.session.dispose();
});

test('the retry of a parked Codex turn asks Codex rotation, never Claude’s', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SIMPLE: '1' } });
  t.after(() => h.session.dispose());
  (h.session as unknown as { pending: unknown }).pending = { text: 'x', retryAt: Date.now(), attempts: 1 };
  (h.session as unknown as { runPendingRetry(): void }).runPendingRetry();
  await done(h);
  assert.ok(h.calls.includes('beforeCodexRetry'));
  assert.ok(!h.calls.includes('beforeRetry'));
});

test('Codex is installed on first use before its app-server starts', async (t) => {
  let installed = false;
  let installs = 0;
  const h = harness({
    meta: { permissionMode: 'bypassPermissions' },
    env: { FAKE_CODEX_SIMPLE: '1' },
    installed: () => installed,
    ensureCodex: async () => {
      installs++;
      await new Promise((r) => setTimeout(r, 30));
      installed = true;
    },
  });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await done(h);
  assert.equal(installs, 1);
  assert.equal(of(h, 'assistant_text')[0].text, 'The folder has hello.txt.');
});

test('an install that fails is retried as a launch that failed', async (t) => {
  const h = harness({
    installed: () => false,
    ensureCodex: async () => {
      throw new Error('npm install failed');
    },
  });
  t.after(() => h.session.dispose());
  h.session.sendMessage('go');
  await until('parked', () => h.session.retryAt !== null);
  assert.match(of(h, 'status').at(-1)!.detail ?? '', /^Codex could not be started for this turn/);
});

test('the real recorded Codex turn plays out as Claude’s cards, its two approvals put to the person', async (t) => {
  const h = harness({ env: { FAKE_CODEX_REPLAY: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('list, write hello.txt, touch a file outside');
  await until('the file permission', () => !!pendingAsk(h));
  const write = pendingAsk(h)!;
  assert.equal(write.toolName, 'Write');
  assert.equal((write.input as Record<string, unknown>).file_path, '/home/user/.cache/cxreal-work/hello.txt');
  assert.equal((write.input as Record<string, unknown>).content, 'hi\n');
  h.session.resolvePermission(write.requestId, true);
  await until('the command permission', () => !!pendingAsk(h));
  const touch = pendingAsk(h)!;
  assert.equal(touch.toolName, 'Bash');
  assert.equal((touch.input as Record<string, unknown>).command, "/bin/bash -lc 'touch /home/user/.cache/cxreal-outside.txt'");
  assert.match(String((touch.input as Record<string, unknown>).reason), /outside the workspace/);
  h.session.resolvePermission(touch.requestId, true);
  await done(h);
  assert.deepEqual(of(h, 'tool_use').map((u) => u.toolName), ['LS', 'Write', 'Bash']);
  const results = of(h, 'tool_result');
  // The sandbox could not start on the recording host: a failed command, shown as one.
  assert.equal(results[0].isError, true);
  assert.match(results[0].summary, /^bwrap: /);
  assert.deepEqual(results.slice(1).map((r) => [r.summary, r.isError]), [
    ['Created /home/user/.cache/cxreal-work/hello.txt', false],
    ['Done', false],
  ]);
  assert.deepEqual(of(h, 'assistant_text').map((a) => a.text), [
    'I’ll list the folder, create `hello.txt`, then request approval for the outside-workspace `touch` command.',
    'Done.',
  ]);
  const result = of(h, 'result')[0];
  assert.equal(result.summary, 'Done.');
  assert.equal(result.contextTokens, 16377);
  assert.equal(result.contextWindow, 258400);
  assert.equal(result.turnTokens, 13585);
  assert.deepEqual(answers(h), [{ decision: 'accept' }, { decision: 'accept' }]);
});

// ---------- parity with Claude chats ------------------------------------------

test('a Codex subagent shows as Claude’s does: its card, its own steps badged, the live list and board', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SUBAGENT: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('use a helper');
  await done(h);
  const tag = 'Run echo sub-ok';
  const shown = h.events
    .filter((e) => e.type !== 'status' && e.type !== 'user_message')
    .map((e) => [e.type, 'toolName' in e ? e.toolName : undefined, 'agent' in e ? e.agent : undefined]);
  assert.deepEqual(shown, [
    ['tool_use', 'Agent', undefined],
    ['tool_result', undefined, undefined],
    // Its thoughts, which came before its spawn call named it, are shown once it did.
    ['thinking', undefined, tag],
    ['tool_use', 'Bash', tag],
    ['tool_result', undefined, tag],
    ['tool_use', 'TaskOutput', undefined],
    ['assistant_text', undefined, tag],
    ['tool_result', undefined, undefined],
    ['assistant_text', undefined, undefined],
    ['result', undefined, undefined],
  ]);
  const spawn = of(h, 'tool_use')[0];
  assert.equal((spawn.input as Record<string, unknown>).description, 'Run echo sub-ok');
  assert.match(of(h, 'tool_result')[0].summary, /^Async agent launched successfully\.\nagentId: 01a28df7-/);
  // Nothing of a subagent streams, as nothing of Claude's does.
  assert.equal(h.deltas.join('').includes('never streamed'), false);
  // Its tokens are its own: the chat's context is the main thread's.
  assert.notEqual(of(h, 'result')[0].contextWindow, 999);
  // While it worked it was in the live list, on its board task, its steps counted; after, gone.
  const live = h.running.flatMap((r) => r.agents);
  assert.ok(live.some((a) => a.task === 'sub' && a.stage === 'Build' && a.description === 'Run echo sub-ok'), JSON.stringify(live));
  assert.ok(live.some((a) => a.steps === 1 && a.lastTool === 'Bash'), JSON.stringify(live));
  assert.deepEqual(h.session.running.agents, []);
  // The phone opens the agent and reads its own steps.
  const id = live[0].id;
  const log = h.session.agentLog(id, -1);
  assert.deepEqual(log.events.map((e) => e.event.type), ['thinking', 'tool_use', 'tool_result', 'assistant_text']);
  assert.equal(log.done, true);
});

test('a Codex subagent still at work after the turn keeps the chat busy until its thread ends', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SUBAGENT: 'late', FAKE_CODEX_LATE_MS: '600' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('start a helper');
  await done(h);
  await until('idle', () => h.session.status === 'idle');
  // The turn is over; the helper is not.
  assert.equal(h.session.running.agents.length, 1);
  assert.equal(h.session.busy, true);
  assert.equal(h.session.activity.agents, 1);
  await until('the helper’s answer', () => of(h, 'assistant_text').some((e) => e.agent && e.text === 'sub-ok'));
  await until('the helper done', () => h.session.running.agents.length === 0);
  assert.equal(h.session.activity.agents, 0);
});

test('an MCP form is put to the person as a question card and its answers go back typed', async (t) => {
  const h = harness({ env: { FAKE_CODEX_ELICIT: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('order a pizza');
  // First Codex asks to run the tool: a card for that tool, as Claude's.
  await until('the tool permission', () => !!pendingAsk(h));
  const ask = pendingAsk(h)!;
  assert.equal(ask.toolName, 'mcp__formy__order_pizza');
  h.session.resolvePermission(ask.requestId, true);
  await until('the form', () => of(h, 'question_request').length > 0);
  const form = of(h, 'question_request')[0];
  assert.deepEqual(
    form.questions.map((q) => [q.question, q.header, q.multiSelect ?? false, q.options.map((o) => o.label)]),
    [
      ['Your pizza order\n\nExtra cheese', 'formy', false, ['Yes', 'No']],
      ['Note (optional)', 'Note', false, ['Skip']],
      ['Size', 'Size', false, ['Small', 'Medium', 'Large']],
      ['Slices', 'Slices', false, []],
      ['Toppings (optional)', 'Toppings', true, ['Ham', 'Olives', 'Skip']],
    ],
  );
  h.session.resolvePermission(form.requestId, true, undefined, {
    'Your pizza order\n\nExtra cheese': 'Yes',
    'Note (optional)': 'Skip',
    Size: 'Medium',
    Slices: '8',
    'Toppings (optional)': 'Ham, Olives',
  });
  await done(h);
  assert.deepEqual(answers(h), [
    { action: 'accept', content: {}, _meta: null },
    { action: 'accept', content: { extraCheese: true, size: 'm', slices: 8, toppings: ['ham', 'olive'] }, _meta: null },
  ]);
});

test('an MCP form dismissed is declined; one left when the turn stops is cancelled', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_ELICIT: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('order a pizza');
  // Bypass runs the tool unasked, and still puts the form to the person.
  await until('the form', () => of(h, 'question_request').length > 0);
  assert.equal(of(h, 'permission_request').length, 0);
  h.session.resolvePermission(of(h, 'question_request')[0].requestId, false);
  await done(h);
  assert.deepEqual(answers(h).at(-1), { action: 'decline', content: null, _meta: null });

  const s = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_ELICIT: '1' } });
  t.after(() => s.session.dispose());
  s.session.sendMessage('order a pizza');
  await until('the form', () => of(s, 'question_request').length > 0);
  await s.session.interrupt();
  await until('the answer', () => answers(s).length === 2);
  assert.deepEqual(answers(s).at(-1), { action: 'cancel', content: null, _meta: null });
  assert.equal(of(s, 'permission_resolved').at(-1)!.allowed, false);
});

test('a form answered with the wrong kind of thing is not sent, and the chat says why', async (t) => {
  const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_ELICIT: '1' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('order a pizza');
  await until('the form', () => of(h, 'question_request').length > 0);
  const form = of(h, 'question_request')[0];
  h.session.resolvePermission(form.requestId, true, undefined, { [form.questions[0].question]: 'Yes', Size: 'Medium', Slices: 'lots' });
  await done(h);
  assert.deepEqual(answers(h).at(-1), { action: 'decline', content: null, _meta: null });
  assert.ok(of(h, 'status').some((e) => /formy's form was not sent: slices needs an answer/.test(e.detail ?? '')));
});

test('a Codex chat is named by Claude’s titler, as a Claude chat is; Codex’s own name only where it cannot run', async (t) => {
  const h = harness({ env: { FAKE_CODEX_SIMPLE: '1' }, meta: { permissionMode: 'bypassPermissions' }, titleConfigDir: null });
  t.after(() => h.session.dispose());
  const asked: Array<Record<string, unknown>> = [];
  (h.session as unknown as { namer: (r: Record<string, unknown>) => Promise<string | null> }).namer = async (r) => {
    asked.push(r);
    return 'Folder listing';
  };
  h.session.sendMessage('list the folder');
  await done(h);
  await until('named', () => h.session.meta.title === 'tmp|Folder listing');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].project, 'tmp');

  // No Claude account with room: Codex's own name stands in, tagged with the project.
  const none = harness({ env: { FAKE_CODEX_SIMPLE: '1' }, meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => none.session.dispose());
  (none.session as unknown as { namer: () => Promise<string | null> }).namer = async () => assert.fail('the titler ran with no account');
  none.session.sendMessage('list the folder');
  await done(none);
  assert.equal(none.session.meta.title, 'tmp|Create And List File');

  // The titler failing on a chat never named: Codex's name rather than none.
  const failed = harness({ env: { FAKE_CODEX_SIMPLE: '1' }, meta: { permissionMode: 'bypassPermissions' }, titleConfigDir: null });
  t.after(() => failed.session.dispose());
  (failed.session as unknown as { namer: () => Promise<string | null> }).namer = async () => null;
  failed.session.sendMessage('list the folder');
  await done(failed);
  await until('named', () => failed.session.meta.title === 'tmp|Create And List File');
});

test('a Codex result says how long the turn took, and asks Codex for readable reasoning', async (t) => {
  const h = harness({ env: { FAKE_CODEX_SIMPLE: '1' }, meta: { permissionMode: 'bypassPermissions' } });
  t.after(() => h.session.dispose());
  h.session.sendMessage('hi');
  await done(h);
  assert.equal(typeof of(h, 'result')[0].durationMs, 'number');
  assert.equal(request(h, 'turn/start')!.params!.summary, 'auto');
});

test('a Claude chat answers an MCP form the same way (the SDK’s onElicitation), and an aborted one is cancelled', async () => {
  const h = harness({ meta: { engine: 'claude' } });
  const schema = { type: 'object', properties: { size: { type: 'string', enum: ['s', 'm'] } }, required: ['size'] };
  const filled = h.session.elicit({ serverName: 'formy', message: 'Pick', mode: 'form', requestedSchema: schema });
  await until('the form', () => of(h, 'question_request').length === 1);
  const card = of(h, 'question_request')[0];
  assert.deepEqual(card.questions[0].options.map((o) => o.label), ['s', 'm']);
  h.session.resolvePermission(card.requestId, true, undefined, { [card.questions[0].question]: 'm' });
  assert.deepEqual(await filled, { action: 'accept', content: { size: 'm' } });

  const abort = new AbortController();
  const stopped = h.session.elicit({ serverName: 'formy', message: 'Pick', mode: 'form', requestedSchema: schema }, abort.signal);
  await until('the second form', () => of(h, 'question_request').length === 2);
  abort.abort();
  assert.deepEqual(await stopped, { action: 'cancel' });

  const page = h.session.elicit({ serverName: 'linear', message: 'Sign in', mode: 'url', url: 'https://example.com/a' });
  await until('the page card', () => of(h, 'question_request').length === 3);
  h.session.resolvePermission(of(h, 'question_request')[2].requestId, false);
  assert.deepEqual(await page, { action: 'decline' });

  const plain = h.session.elicit({ serverName: 'formy', message: 'May I?', mode: 'form', requestedSchema: { type: 'object', properties: {} } });
  await until('the permission', () => !!pendingAsk(h));
  assert.equal(pendingAsk(h)!.toolName, 'mcp__formy');
  h.session.resolvePermission(pendingAsk(h)!.requestId, true);
  assert.deepEqual(await plain, { action: 'accept', content: {} });
});

for (const [path, name, task, stage] of [
  ['/root/loading', 'loading', undefined, undefined],
  ['/root/android_alert__build_apk__check_apk', 'check apk', 'android-alert', 'build apk'],
] as const) {
  test(`Codex v2 shows one parent card and tracks the path ${path} through completion`, async (t) => {
    const h = harness({ meta: { permissionMode: 'bypassPermissions' }, env: { FAKE_CODEX_SUBAGENT: '1', FAKE_CODEX_AGENT_PATH: path } });
    t.after(() => h.session.dispose());
    h.session.sendMessage('use a helper');
    await done(h);
    const tools = of(h, 'tool_use');
    assert.deepEqual(tools.map((e) => e.toolName), ['Agent', 'Bash']);
    assert.equal((tools[0].input as Record<string, unknown>).description, name);
    assert.equal(tools[1].agent, name);
    assert.ok(of(h, 'tool_result')[0].summary.endsWith('agentId: ' + path));
    assert.equal(of(h, 'tool_result').filter((e) => e.toolUseId === tools[0].toolUseId).length, 1);
    const live = h.running.flatMap((r) => r.agents);
    assert.ok(live.some((a) => a.id === path && a.task === task && a.stage === stage && a.steps === 1), JSON.stringify(live));
    const log = h.session.agentLog(path, -1);
    assert.deepEqual(log.events.map((e) => e.event.type), ['thinking', 'tool_use', 'tool_result', 'assistant_text']);
    assert.equal(log.done, true);
    assert.deepEqual(h.session.running.agents, []);
  });
}
