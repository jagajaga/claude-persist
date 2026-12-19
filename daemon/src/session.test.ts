import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatEvent } from '@claude-persist/shared';

// DaemonSession reads its files from paths.ts's `sessionsDir`, which is
// derived from os.homedir() at import time. Point HOME at a scratch
// directory *before* the first import of session.js in this process so
// nothing here ever touches a real ~/.claude-persist.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-session-test-'));
fs.mkdirSync(path.join(tmpHome, '.claude-persist', 'sessions'), { recursive: true });
process.env.HOME = tmpHome;

const { DaemonSession, resumeOptions, modelToRun, autoApprovedLine } = await import('./session.js');

function sessionsDir(): string {
  return path.join(tmpHome, '.claude-persist', 'sessions');
}

const noopCallbacks = {
  onEvent(): void {},
  onDelta(): void {},
  onMetaChanged(): void {},
  onRetitled(): void {},
  siblingTitles: () => [],
  onModels(): void {},
  onRateLimit(): void {},
  onUsage(): void {},
  rateLimitWindows: () => ({}),
  log(): void {},
  onLimited: (at: number) => ({ retryAt: at, switchedTo: null, why: 'all-limited' }),
  onAuthFailure: () => ({ retryAt: 0, switchedTo: null }),
  // Answers for the status page so no test ever reaches the network. null is
  // "could not find out", which is what a session with no opinion should see.
  fetchOpenIncidents: async () => null,
  beforeRetry: () => null,
  onAgents(): void {},
};

function makeSession(
  id: string,
  over: { cwd?: string } = {},
): InstanceType<typeof DaemonSession> {
  const meta = { id, title: id, cwd: over.cwd ?? '/tmp', createdAt: 0, lastActivityAt: 0 };
  return new DaemonSession(meta, noopCallbacks);
}

/** appendEvent is `private` at the type level only — TS erases that at
 * runtime, so tests drive it directly instead of going through sendMessage()
 * (which would spin up a real Agent SDK subprocess). */
function append(session: InstanceType<typeof DaemonSession>, event: ChatEvent): void {
  (session as unknown as { appendEvent(e: ChatEvent): void }).appendEvent(event);
}

test('a brand-new session has eventCount 0 and no events', () => {
  const session = makeSession(`fresh-${Date.now()}`);
  assert.equal(session.eventCount, 0);
  assert.deepEqual(session.eventsSince(0, 400), { events: [], hasEarlier: false });
});

test('eventCount and eventsSince track appended events, seq assigned in order', () => {
  const id = `count-${Date.now()}`;
  const session = makeSession(id);
  for (let i = 0; i < 5; i++) append(session, { type: 'assistant_text', text: `msg ${i}` });

  assert.equal(session.eventCount, 5);
  const { events, hasEarlier } = session.eventsSince(0, 400);
  assert.equal(hasEarlier, false);
  assert.deepEqual(
    events.map((e) => e.seq),
    [0, 1, 2, 3, 4],
  );
});

test('eventsSince caps to the newest `limit` and reports hasEarlier', () => {
  const id = `limit-${Date.now()}`;
  const session = makeSession(id);
  for (let i = 0; i < 10; i++) append(session, { type: 'assistant_text', text: `msg ${i}` });

  const { events, hasEarlier } = session.eventsSince(0, 4);
  assert.equal(hasEarlier, true);
  assert.deepEqual(
    events.map((e) => e.seq),
    [6, 7, 8, 9],
  );
});

test('eventsSince(seq) past the end returns nothing', () => {
  const id = `past-end-${Date.now()}`;
  const session = makeSession(id);
  for (let i = 0; i < 3; i++) append(session, { type: 'assistant_text', text: `msg ${i}` });

  assert.deepEqual(session.eventsSince(100, 400), { events: [], hasEarlier: false });
  assert.deepEqual(session.eventsSince(3, 400), { events: [], hasEarlier: false });
});

test('reconstructing a session from disk preserves eventCount and seq continuity', () => {
  const id = `reload-${Date.now()}`;
  const first = makeSession(id);
  for (let i = 0; i < 7; i++) append(first, { type: 'assistant_text', text: `msg ${i}` });
  assert.equal(first.eventCount, 7);

  // Simulate a daemon restart: a fresh DaemonSession for the same id re-reads
  // the log file from disk instead of resuming any in-memory state.
  const reloaded = makeSession(id);
  assert.equal(reloaded.eventCount, 7);
  append(reloaded, { type: 'assistant_text', text: 'msg 7' });
  assert.equal(reloaded.eventCount, 8);
  const { events } = reloaded.eventsSince(0, 400);
  assert.deepEqual(
    events.map((e) => e.seq),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
});

test('appending past ROTATE_THRESHOLD rotates the active log without losing or renumbering events', () => {
  const id = `rotate-${Date.now()}`;
  const session = makeSession(id);
  const n = 4500; // > 2x ROTATE_THRESHOLD, so more than one rotation happens
  for (let i = 0; i < n; i++) append(session, { type: 'assistant_text', text: `msg ${i}` });

  assert.equal(session.eventCount, n);

  const files = fs.readdirSync(sessionsDir()).filter((f) => f.startsWith(`${id}.jsonl`));
  assert.ok(files.length > 1, `expected rotation to produce more than one file, got: ${files.join(', ')}`);

  // Every archive plus the active file, read back in order, must reproduce
  // exactly the events that were appended, with contiguous seq numbers —
  // rotation must not drop, duplicate, or reorder anything.
  const ordered = files.sort((a, b) => {
    const ga = a === `${id}.jsonl` ? Infinity : Number(a.split('.').pop());
    const gb = b === `${id}.jsonl` ? Infinity : Number(b.split('.').pop());
    return ga - gb;
  });
  let expectedSeq = 0;
  for (const f of ordered) {
    const lines = fs
      .readFileSync(path.join(sessionsDir(), f), 'utf8')
      .split('\n')
      .filter((l) => l.trim());
    for (const l of lines) {
      const parsed = JSON.parse(l) as { seq: number };
      assert.equal(parsed.seq, expectedSeq);
      expectedSeq++;
    }
  }
  assert.equal(expectedSeq, n);

  // A fresh reload after rotation must still see the whole (rotated) history.
  const reloaded = makeSession(id);
  assert.equal(reloaded.eventCount, n);
  const tail = reloaded.eventsSince(0, 50);
  assert.equal(tail.events.length, 50);
  assert.equal(tail.hasEarlier, true);
  assert.deepEqual(
    tail.events.map((e) => e.seq),
    Array.from({ length: 50 }, (_, i) => n - 50 + i),
  );
});

// ---------- history: paging back -------------------------------------------

test('eventsBefore: the newest `limit` before a seq, oldest first', () => {
  const session = makeSession(`before-${Date.now()}`);
  for (let i = 0; i < 10; i++) append(session, { type: 'assistant_text', text: `m${i}` });
  const page = session.eventsBefore(7, 3);
  assert.deepEqual(page.events.map((e) => e.seq), [4, 5, 6]);
  assert.equal(page.hasEarlier, true);
});

test('eventsBefore: the first page says there is nothing earlier', () => {
  const session = makeSession(`before-first-${Date.now()}`);
  for (let i = 0; i < 5; i++) append(session, { type: 'assistant_text', text: `m${i}` });
  assert.deepEqual(session.eventsBefore(3, 100).events.map((e) => e.seq), [0, 1, 2]);
  assert.equal(session.eventsBefore(3, 100).hasEarlier, false);
  assert.deepEqual(session.eventsBefore(0, 100), { events: [], hasEarlier: false });
});

/** A long chat's early history is only on disk, in rotated archives, not in the in-memory tail. */
test('eventsBefore: pages back past the in-memory tail into rotated archives', () => {
  const id = `before-disk-${Date.now()}`;
  const writer = makeSession(id);
  const n = 4500;
  for (let i = 0; i < n; i++) append(writer, { type: 'assistant_text', text: `msg ${i}` });
  const session = makeSession(id); // reloaded: only the newest MAX_TAIL are in memory
  const deep = session.eventsBefore(100, 50);
  assert.deepEqual(deep.events.map((e) => e.seq), Array.from({ length: 50 }, (_, i) => 50 + i));
  assert.equal((deep.events[0].event as { text: string }).text, 'msg 50');
  // Straddling the boundary between disk and memory is still contiguous.
  const edge = session.eventsBefore(n - 990, 20);
  assert.deepEqual(edge.events.map((e) => e.seq), Array.from({ length: 20 }, (_, i) => n - 1010 + i));
});

/**
 * A daemon restart used to kill whatever was mid-turn: shutdown() disposes every
 * session, closing the SDK query, and nothing recorded that work had been in
 * progress. A long agentic turn simply stopped — no result, no error, nothing to
 * resume from. Restarts are routine (upgrades, protocol bumps, crashes), so the
 * turn has to be queued the same way a rate-limited one is.
 */
test('parkForRestart: queues a running turn so it continues after the restart', () => {
  const id = `restart-${Date.now()}`;
  const session = makeSession(id);
  session.status = 'running';

  assert.equal(session.parkForRestart(), true);

  const pendingFile = path.join(sessionsDir(), `${id}.pending.json`);
  assert.equal(fs.existsSync(pendingFile), true, 'the queued turn must survive the process');
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as {
    retryAt: number;
    attempts: number;
  };
  assert.ok(pending.retryAt > Date.now(), 'scheduled for after the daemon is back');
  assert.ok(pending.retryAt < Date.now() + 60_000, 'and soon, not parked for a limit window');
  assert.equal(pending.attempts, 0, 'a restart is not a rate-limit attempt');

  // And the panel is told, rather than the turn vanishing silently.
  const { events } = session.eventsSince(0, 10);
  const notice = events.at(-1)?.event;
  assert.equal(notice?.type, 'status');
  assert.match((notice as { detail?: string }).detail ?? '', /restarted mid-turn/);
});

test('parkForRestart: an idle session has nothing to queue', () => {
  const session = makeSession(`idle-restart-${Date.now()}`);
  assert.equal(session.parkForRestart(), false);
  assert.equal(session.eventCount, 0, 'and says nothing about it');
});

test('parkForRestart: does not overwrite a turn already queued for a limit', () => {
  const id = `already-${Date.now()}`;
  const session = makeSession(id);
  session.status = 'running';
  const pendingFile = path.join(sessionsDir(), `${id}.pending.json`);
  fs.writeFileSync(pendingFile, JSON.stringify({ text: 'limit', retryAt: 4102444800000, attempts: 3 }));
  (session as unknown as { pending: unknown }).pending = { text: 'limit', retryAt: 4102444800000, attempts: 3 };

  assert.equal(session.parkForRestart(), true);
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as { attempts: number };
  assert.equal(pending.attempts, 3, 'the limit-driven schedule wins');
});

/**
 * An account switch disposes the live query and a retry installs a replacement.
 * The disposed query keeps draining, and its trailing messages used to be
 * applied anyway: a final empty `result` arrived 3s after the resumed turn had
 * started and set the session idle, so the panel showed "not working" while work
 * was in fact running. Observed in session ac83b87e at 10:48:01.
 */
test('consume: messages from a replaced query are ignored', async () => {
  const session = makeSession(`stale-query-${Date.now()}`);
  const stale = (async function* () {
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'from the old query' }] } };
    yield { type: 'result', subtype: 'success', result: '' };
  })();

  // A replacement query is already installed, so `stale` is no longer current.
  (session as unknown as { activeQuery: unknown }).activeQuery = { replacement: true };
  session.status = 'running';

  await (session as unknown as { consume(q: AsyncIterable<unknown>): Promise<void> }).consume(stale);

  assert.equal(session.eventCount, 0, 'a replaced query must not append events');
  assert.equal(session.status, 'running', 'nor flip the status of the turn that replaced it');
});

test('consume: messages from the current query are applied as usual', async () => {
  const session = makeSession(`live-query-${Date.now()}`);
  const live = (async function* () {
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } };
  })();
  (session as unknown as { activeQuery: unknown }).activeQuery = live;

  await (session as unknown as { consume(q: AsyncIterable<unknown>): Promise<void> }).consume(live);

  const { events } = session.eventsSince(0, 10);
  assert.ok(
    events.some((e) => e.event.type === 'assistant_text'),
    'the current query still drives the session',
  );
});

// ---------------------------------------------------------------------------
// Subagent attribution
//
// Several subagents write into one transcript at once and their messages
// arrive interleaved, indistinguishable from the main thread's. Every event a
// subagent produces is stamped with which one, so the chat can badge it.
// ---------------------------------------------------------------------------

/** handleSdkMessage is private at the type level only; TS erases that. */
function feed(session: InstanceType<typeof DaemonSession>, msg: Record<string, unknown>): void {
  (session as unknown as { handleSdkMessage(m: Record<string, unknown>): void }).handleSdkMessage(msg);
}

function dispatchAgent(
  session: InstanceType<typeof DaemonSession>,
  id: string,
  description: string,
): void {
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { description } }] },
  });
}

function agentsOf(session: InstanceType<typeof DaemonSession>): Array<string | undefined> {
  return session
    .eventsSince(0, 400)
    .events.map((e) => (e.event as { agent?: string }).agent);
}

test('subagent text is stamped with the agent that wrote it', () => {
  const session = makeSession(`agent-stamp-${Date.now()}`);
  dispatchAgent(session, 'toolu_a', 'Check daemon logs');
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: 'toolu_a',
    message: { content: [{ type: 'text', text: 'the log says the socket was stale' }] },
  });

  const events = session.eventsSince(0, 400).events;
  const text = events.find((e) => e.event.type === 'assistant_text');
  assert.equal((text?.event as { agent?: string }).agent, 'Check daemon logs');
});

test('the main thread is not badged', () => {
  const session = makeSession(`agent-main-${Date.now()}`);
  session.status = 'running'; // mid-turn, as main-thread text always is
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'text', text: 'answering directly' }] },
  });
  assert.deepEqual(agentsOf(session), [undefined]);
});

/** The point of the badge: two agents interleaved stay told apart. */
test('two subagents writing at once keep their own names', () => {
  const session = makeSession(`agent-two-${Date.now()}`);
  dispatchAgent(session, 'toolu_a', 'Audit rotation');
  dispatchAgent(session, 'toolu_b', 'Check daemon logs');
  for (const [parent, text] of [
    ['toolu_a', 'rotation looks right'],
    ['toolu_b', 'the socket was stale'],
    ['toolu_a', 'except the cooldown'],
  ] as const) {
    feed(session, {
      type: 'assistant',
      parent_tool_use_id: parent,
      message: { content: [{ type: 'text', text }] },
    });
  }

  const said = session
    .eventsSince(0, 400)
    .events.filter((e) => e.event.type === 'assistant_text')
    .map((e) => (e.event as { agent?: string }).agent);
  assert.deepEqual(said, ['Audit rotation', 'Check daemon logs', 'Audit rotation']);
});

test("a subagent's tool calls and results are badged too", () => {
  const session = makeSession(`agent-tools-${Date.now()}`);
  dispatchAgent(session, 'toolu_a', 'Check daemon logs');
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: 'toolu_a',
    message: { content: [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: {} }] },
  });
  feed(session, {
    type: 'user',
    parent_tool_use_id: 'toolu_a',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'ok' }] },
  });

  const events = session.eventsSince(0, 400).events;
  const read = events.find(
    (e) => e.event.type === 'tool_use' && (e.event as { toolName: string }).toolName === 'Read',
  );
  const result = events.find((e) => e.event.type === 'tool_result');
  assert.equal((read?.event as { agent?: string }).agent, 'Check daemon logs');
  assert.equal((result?.event as { agent?: string }).agent, 'Check daemon logs');
});

/**
 * Level signals replace the agent map wholesale and key it by SDK task id,
 * while subagent messages carry the tool_use id — the two never join. The
 * dispatch description is remembered separately for exactly this reason.
 */
test('a badge survives the CLI taking over agent tracking', () => {
  const session = makeSession(`agent-level-${Date.now()}`);
  dispatchAgent(session, 'toolu_a', 'Audit rotation');
  feed(session, {
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'task_99', task_type: 'agent', description: 'something else' }],
  });
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: 'toolu_a',
    message: { content: [{ type: 'text', text: 'still me' }] },
  });

  const text = session.eventsSince(0, 400).events.find((e) => e.event.type === 'assistant_text');
  assert.equal((text?.event as { agent?: string }).agent, 'Audit rotation');
});

/**
 * There is one preview line. With several subagents writing at once their
 * deltas arrived interleaved and it became a shuffle of two or three answers.
 */
test('only the main thread streams into the live preview', () => {
  const deltas: string[] = [];
  const meta = { id: `agent-delta-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    onDelta(_id: string, text: string): void {
      deltas.push(text);
    },
  });

  const delta = (parent: string | null, text: string) =>
    feed(session, {
      type: 'stream_event',
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    });
  delta(null, 'main ');
  delta('toolu_a', 'subagent ');
  delta(null, 'thread');

  assert.deepEqual(deltas, ['main ', 'thread']);
});

// ---------------------------------------------------------------------------
// A stalled turn
//
// Observed in blooper2.0-dima, 02:13 to 04:03: five "restart and continue"
// messages, each followed by exactly twenty more minutes of silence, then the
// session gave up and the user restarted it by hand. The retry was being
// pushed into the very query that had stopped answering.
// ---------------------------------------------------------------------------

function stall(session: InstanceType<typeof DaemonSession>): void {
  (session as unknown as { parkForLimit(t: string, o: { stalled?: boolean }): void }).parkForLimit('', {
    stalled: true,
  });
}

test('a stalled turn drops its query, so the retry starts a fresh one', () => {
  const session = makeSession(`stall-dispose-${Date.now()}`);
  session.status = 'running';
  const query = { closed: false, close(): void { this.closed = true; } };
  (session as unknown as { activeQuery: unknown }).activeQuery = query;

  stall(session);

  assert.equal(query.closed, true, 'the stalled query was left installed');
  assert.equal(
    (session as unknown as { activeQuery: unknown }).activeQuery,
    null,
    'sendMessage would reuse it and the retry would go nowhere',
  );
});

// ---------- server overload (529) -------------------------------------------

type Parkable = {
  parkForLimit(text: string, opts: Record<string, unknown>): void;
  consecutiveRetries: number;
  pending: { text: string; retryAt: number; attempts: number } | null;
};

const OVERLOAD_TEXT =
  'API Error: 529 Overloaded. This is a server-side issue, usually temporary — ' +
  'try again in a moment. If it persists, check https://status.claude.com.';

function lastStatus(session: InstanceType<typeof DaemonSession>): string {
  const events = session.eventsSince(0, 400).events;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i].event as { type: string; detail?: string };
    if (e.type === 'status') return e.detail ?? '';
  }
  return '';
}

/**
 * An overload used to end the turn: the work stopped where it was and waited for
 * someone to notice and type "continue". It is transient and server-side, so it
 * queues a retry instead.
 */
test('overload: parks a retry two minutes out rather than ending the turn', () => {
  const session = makeSession(`overload-${Date.now()}`);
  const before = Date.now();
  (session as unknown as Parkable).parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  const pending = (session as unknown as Parkable).pending;
  assert.ok(pending, 'the turn should be queued, not abandoned');
  const wait = pending.retryAt - before;
  assert.ok(wait > 100_000 && wait < 140_000, `expected ~2 minutes, got ${wait}ms`);
});

/** What the queued retry actually says when it fires. */
test('overload: the retry sends "restart and continue"', () => {
  const session = makeSession(`overload-msg-${Date.now()}`);
  const sent: string[] = [];
  (session as unknown as { sendMessage(t: string): void }).sendMessage = (t: string) => {
    sent.push(t);
  };
  (session as unknown as Parkable).parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  (session as unknown as { runPendingRetry(): void }).runPendingRetry();
  assert.deepEqual(sent, ['restart and continue']);
});

/**
 * An overload is server-wide. Rotating would spend a switch that cannot help,
 * and the cooldown it starts is shared with sessions that are genuinely limited.
 */
test('overload: does not rotate accounts or mark the account spent', () => {
  let limitedCalls = 0;
  const meta = { id: `overload-rot-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    onLimited: (at: number) => {
      limitedCalls += 1;
      return { retryAt: at, switchedTo: 'other', why: 'switched' };
    },
  });
  (session as unknown as Parkable).parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  assert.equal(limitedCalls, 0, 'an overload says nothing about this account');
});

test('overload: says whose problem it is, not the quota', () => {
  const session = makeSession(`overload-notice-${Date.now()}`);
  (session as unknown as Parkable).parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  const detail = lastStatus(session);
  assert.match(detail, /overloaded/i);
  assert.doesNotMatch(detail, /rate limit reached/i, 'an overload is not a rate limit');
  assert.match(detail, /restart and continue/, 'it should say the retry is automatic');
  assert.match(detail, /2 minutes/, 'and how long the wait is');
  // A limit resets at an instant worth planning around; an overload does not,
  // and a raw ISO timestamp claims precision about something unpredictable.
  assert.doesNotMatch(detail, /\d{4}-\d{2}-\d{2}T/, 'no machine timestamps in a sentence');
});

/**
 * An overload clears on somebody else's schedule, which can be hours. Twelve of
 * them covers an overnight run -- when nobody is there to type "continue" and
 * this matters most -- and five tries would give up inside the first ten
 * minutes, abandoning the work it exists to protect.
 */
test('overload: keeps trying for twelve hours before giving up', () => {
  const session = makeSession(`overload-budget-${Date.now()}`);
  const park = (session as unknown as Parkable);
  for (let i = 0; i < 360; i++) {
    park.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
    assert.ok(park.pending, `attempt ${i + 1} should still be queued`);
  }
  // One past the leash: it reports rather than re-parking.
  park.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  assert.equal(park.pending, null, 'it should stop rather than loop for ever');
  const detail = lastStatus(session);
  assert.match(detail, /giving up/i);
  assert.match(detail, /12 hours/, 'say the span in hours, not 720 minutes');
  assert.match(detail, /not a rate limit/i, 'the give-up must not send them to their quota');
});

test('overload: a rate limit still gives up after five, not fifteen', () => {
  const session = makeSession(`limit-budget-${Date.now()}`);
  const park = (session as unknown as Parkable);
  for (let i = 0; i < 5; i++) park.parkForLimit('You have hit your session limit', {});
  park.parkForLimit('You have hit your session limit', {});
  assert.equal(park.pending, null, 'the overload leash must not lengthen a limit');
});

// ---------- what the status page changes about a parked overload -----------

const INCIDENT = {
  id: 'inc1',
  name: 'Elevated errors for multiple models',
  impact: 'major',
  startedAt: '2026-09-03T13:26:04.201Z',
};

type Watchable = Parkable & { watchStatusPage(): void; stopStatusWatch(): void };

/** A session whose status page answers whatever the test says, in order. */
function sessionWithStatus(id: string, answers: (typeof INCIDENT[] | null)[]) {
  const meta = { id, title: id, cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const sent: string[] = [];
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    fetchOpenIncidents: async () => answers.shift() ?? null,
  });
  (session as unknown as { sendMessage(t: string): void }).sendMessage = (t: string) => {
    sent.push(t);
  };
  return { session, sent };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

function details(session: InstanceType<typeof DaemonSession>): string[] {
  return session
    .eventsSince(0, 400)
    .events.map((e) => e.event as { type: string; detail?: string })
    .filter((e) => e.type === 'status')
    .map((e) => e.detail ?? '');
}

/**
 * "Overloaded" leaves you guessing whether it is a blip or an outage, and the
 * first instinct is to go and check your own quota. The page knows.
 */
test('status: names the open incident in the panel', async () => {
  const { session } = sessionWithStatus(`status-name-${Date.now()}`, [[INCIDENT]]);
  (session as unknown as Parkable).parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  await settle();
  const said = details(session).join('\n');
  assert.match(said, /Elevated errors for multiple models/);
  assert.match(said, /major/);
  assert.match(said, /13:26 UTC/);
});

test('status: says it once, not every time it asks', async () => {
  const { session } = sessionWithStatus(`status-once-${Date.now()}`, [[INCIDENT], [INCIDENT], [INCIDENT]]);
  const w = session as unknown as Watchable;
  w.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  await settle();
  w.watchStatusPage();
  await settle();
  w.watchStatusPage();
  await settle();
  const named = details(session).filter((d) => /Elevated errors/.test(d));
  assert.equal(named.length, 1, 'the same incident should not be re-announced every minute');
  w.stopStatusWatch();
});

/**
 * The point of asking at all: a three-hour outage ends, and the turn resumes
 * then rather than sitting out the rest of its two minutes.
 */
test('status: resumes the moment the incident is resolved', async () => {
  const { session, sent } = sessionWithStatus(`status-resolve-${Date.now()}`, [[INCIDENT], []]);
  const w = session as unknown as Watchable;
  w.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  await settle();
  assert.deepEqual(sent, [], 'still parked while the incident is open');
  w.watchStatusPage(); // the next minute's ask: nothing open any more
  await settle();
  assert.deepEqual(sent, ['restart and continue'], 'it should not have waited out the interval');
  assert.match(details(session).join('\n'), /resolved/i);
});

/**
 * The distinction the design rests on: an unreachable page is not recovery. A
 * session that resumed on it would restart into an outage still running.
 */
test('status: a page that will not answer changes nothing', async () => {
  const { session, sent } = sessionWithStatus(`status-unknown-${Date.now()}`, [[INCIDENT], null, null]);
  const w = session as unknown as Watchable;
  w.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  await settle();
  w.watchStatusPage();
  await settle();
  assert.deepEqual(sent, [], 'null is "could not find out", not "all clear"');
  assert.ok(w.pending, 'the turn stays parked on its own clock');
  w.stopStatusWatch();
});

/**
 * The common case: a short overload nobody posts. With no incident ever named,
 * an empty page says nothing and must not be read as a recovery to resume on.
 */
test('status: an outage that was never posted just waits its two minutes', async () => {
  const { session, sent } = sessionWithStatus(`status-quiet-${Date.now()}`, [[], []]);
  const w = session as unknown as Watchable;
  w.parkForLimit(OVERLOAD_TEXT, { overloaded: true });
  await settle();
  w.watchStatusPage();
  await settle();
  assert.deepEqual(sent, [], 'nothing was ever open, so nothing resolved');
  assert.ok(w.pending, 'the ordinary retry still stands');
  w.stopStatusWatch();
});

test('status: a rate limit is not an outage and asks nobody', async () => {
  let asked = 0;
  const meta = { id: `status-limit-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    fetchOpenIncidents: async () => {
      asked += 1;
      return null;
    },
  });
  (session as unknown as Parkable).parkForLimit('You have hit your session limit', {});
  await settle();
  assert.equal(asked, 0, 'the status page has nothing to say about your quota');
});

/** A rate limit is different: that query is fine and the account is the problem. */
test('a rate-limited turn keeps its query', () => {
  const session = makeSession(`limit-keeps-${Date.now()}`);
  session.status = 'running';
  const query = { closed: false, close(): void { this.closed = true; } };
  (session as unknown as { activeQuery: unknown }).activeQuery = query;

  (session as unknown as { parkForLimit(t: string, o: Record<string, unknown>): void }).parkForLimit(
    "You've hit your session limit · resets 3:10pm (UTC)",
    {},
  );

  assert.equal(query.closed, false);
});

test('a stall does not report itself as a rate limit', () => {
  const session = makeSession(`stall-words-${Date.now()}`);
  session.status = 'running';
  stall(session);

  const notice = session.eventsSince(0, 10).events.at(-1)?.event as { detail?: string };
  assert.doesNotMatch(notice.detail ?? '', /rate limit/i, 'a stall is not a limit');
  assert.match(notice.detail ?? '', /stopped responding/i);
});

/**
 * Giving up told the user they were "still rate limited" after a stall, which
 * sent them to look at a quota that was never the problem.
 */
test('giving up after stalls says what actually happened', () => {
  const session = makeSession(`stall-giveup-${Date.now()}`);
  session.status = 'running';
  for (let i = 0; i < 7; i++) stall(session);

  const details = session
    .eventsSince(0, 40)
    .events.map((e) => (e.event as { detail?: string }).detail ?? '');
  const giveUp = details.find((d) => /giving up/i.test(d));
  assert.ok(giveUp, 'never gave up');
  assert.match(giveUp, /not a rate limit/i);
});

// ---------------------------------------------------------------------------
// An account switch cuts off every session, not just the one that was refused
//
// Observed on 2026-08-30: sasha hit a spend limit at 19:19 and was parked and
// resumed automatically. Three other sessions were running on the same account
// and were disposed with nothing scheduled -- no error, no retry, no notice.
// They were restarted by hand, twice each, because the first message after a
// dead query returns error_during_execution.
// ---------------------------------------------------------------------------

test('a running turn is queued when the account changes under it', () => {
  const id = `switch-${Date.now()}`;
  const session = makeSession(id);
  session.status = 'running';

  assert.equal(session.parkForAccountSwitch(Date.now() + 5_000, 'serokell', 'rate limit'), true);

  const pendingFile = path.join(sessionsDir(), `${id}.pending.json`);
  assert.equal(fs.existsSync(pendingFile), true, 'nothing would resume this turn');
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as { retryAt: number };
  assert.ok(pending.retryAt > Date.now(), 'queued for the near future');

  const notice = session.eventsSince(0, 10).events.at(-1)?.event as { detail?: string };
  assert.match(notice.detail ?? '', /continue automatically/);
  assert.match(notice.detail ?? '', /serokell/, 'say where it went');
});

/** The reason is passed through: a user picking another account is not a limit. */
test('the notice states why the account changed', () => {
  const session = makeSession(`switch-reason-${Date.now()}`);
  session.status = 'running';
  session.parkForAccountSwitch(Date.now() + 5_000, 'work', 'signed in');

  const notice = session.eventsSince(0, 10).events.at(-1)?.event as { detail?: string };
  assert.match(notice.detail ?? '', /signed in/);
  assert.doesNotMatch(notice.detail ?? '', /rate limit/i);
});

test('an idle session has no turn to carry across', () => {
  const session = makeSession(`switch-idle-${Date.now()}`);
  assert.equal(session.parkForAccountSwitch(Date.now() + 5_000, 'work', 'rate limit'), false);
  assert.equal(session.eventCount, 0, 'and says nothing about it');
});

/** The refused session parked itself already; that schedule must win. */
test('a turn already queued for its own limit is not re-queued', () => {
  const id = `switch-already-${Date.now()}`;
  const session = makeSession(id);
  session.status = 'running';
  const pendingFile = path.join(sessionsDir(), `${id}.pending.json`);
  fs.writeFileSync(pendingFile, JSON.stringify({ text: 'limit', retryAt: 4102444800000, attempts: 3 }));
  (session as unknown as { pending: unknown }).pending = {
    text: 'limit',
    retryAt: 4102444800000,
    attempts: 3,
  };

  assert.equal(session.parkForAccountSwitch(Date.now() + 5_000, 'work', 'rate limit'), true);
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as { attempts: number };
  assert.equal(pending.attempts, 3, 'the limit-driven schedule wins');
});

// ---------------------------------------------------------------------------
// "Working" is not the same question as "status is running"
//
// Observed 2026-08-30 22:09: five sessions were working, three reported idle
// because their subagents were doing the work, and the daemon restart queued
// only the two marked running. The other three were killed with nothing
// scheduled and were restarted by hand. One of them had gone idle at 21:14 and
// produced a result at 21:37 -- twenty-three minutes of work, while idle.
// ---------------------------------------------------------------------------

test('a session with live subagents is busy, whatever its status says', () => {
  const session = makeSession(`busy-agents-${Date.now()}`);
  session.status = 'idle';
  (session as unknown as { agents: Map<string, unknown> }).agents = new Map([
    ['toolu_a', { id: 'toolu_a', description: 'reviewing', lastActivityAt: Date.now() }],
  ]);
  assert.equal(session.busy, true);
});

test('a session the SDK is still talking to is busy', () => {
  const session = makeSession(`busy-sdk-${Date.now()}`);
  session.status = 'idle';
  (session as unknown as { lastSdkActivityAt: number }).lastSdkActivityAt = Date.now();
  assert.equal(session.busy, true);
});

test('a genuinely idle session is not busy', () => {
  const session = makeSession(`busy-not-${Date.now()}`);
  session.status = 'idle';
  (session as unknown as { lastSdkActivityAt: number }).lastSdkActivityAt = Date.now() - 10 * 60_000;
  assert.equal(session.busy, false);
});

/** The whole point: this is what gets queued across a restart. */
test('a restart queues a session whose subagents are working', () => {
  const id = `busy-restart-${Date.now()}`;
  const session = makeSession(id);
  session.status = 'idle';
  (session as unknown as { lastSdkActivityAt: number }).lastSdkActivityAt = Date.now();

  assert.equal(session.parkForRestart(), true, 'this work would be lost silently');
  assert.equal(fs.existsSync(path.join(sessionsDir(), `${id}.pending.json`)), true);
});

test('a restart still leaves a genuinely idle session alone', () => {
  const session = makeSession(`busy-restart-idle-${Date.now()}`);
  session.status = 'idle';
  assert.equal(session.parkForRestart(), false);
});

// ---------------------------------------------------------------------------
// A login that has expired mid-conversation
// ---------------------------------------------------------------------------

function authFailure(
  session: InstanceType<typeof DaemonSession>,
  text = 'Failed to authenticate: OAuth session expired and could not be refreshed',
): void {
  (session as unknown as { handleSdkMessage(m: Record<string, unknown>): void }).handleSdkMessage({
    type: 'result',
    subtype: 'error',
    is_error: true,
    result: text,
  });
}

test('an expired login moves to another account and carries on', () => {
  const meta = { id: `auth-move-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    onAuthFailure: () => ({ retryAt: Date.now() + 5_000, switchedTo: 'serokell' }),
  });
  session.status = 'running';
  authFailure(session);

  const notice = session.eventsSince(0, 20).events.map((e) => e.event as { detail?: string; action?: string });
  const moved = notice.find((n) => /Switched to "serokell"/.test(n.detail ?? ''));
  assert.ok(moved, 'the turn stopped instead of moving on');
  assert.equal(moved.action, undefined, 'nothing to sign in to: it already moved');
  assert.ok(session.retryAt !== null, 'and it must actually be scheduled to continue');
});

/** Only when nowhere is left does it become the user's problem. */
test('with nowhere left to go it asks for a sign-in', () => {
  const session = makeSession(`auth-stuck-${Date.now()}`);
  session.status = 'running';
  authFailure(session);

  const notice = session.eventsSince(0, 20).events.map((e) => e.event as { action?: string });
  assert.ok(notice.some((n) => n.action === 'signin'), 'no way offered to fix it');
});

/** A missing install is not fixed by rotating: no account has it either. */
test('a missing Claude Code does not rotate accounts', () => {
  let asked = false;
  const meta = { id: `auth-nobin-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    onAuthFailure: () => {
      asked = true;
      return { retryAt: 0, switchedTo: null };
    },
  });
  session.status = 'running';
  authFailure(session, 'Native CLI binary for linux-x64 not found');
  assert.equal(asked, false);
});

// ---------------------------------------------------------------------------
// Counting the images a conversation carries
//
// Past twenty images in one request the API applies a stricter per-image limit
// to all of them -- including ones resent from earlier turns -- and rejects
// what exceeds it. The panel shrinks uploads only once that is in reach, so it
// needs the count, and the count cannot be recovered from the event log: that
// log rotates and its tail is capped.
// ---------------------------------------------------------------------------

test('images are counted as they are appended', () => {
  const session = makeSession(`imgcount-${Date.now()}`);
  const meta = (session as unknown as { meta: { imageCount?: number } }).meta;
  assert.equal(meta.imageCount ?? 0, 0);

  append(session, {
    type: 'user_message',
    text: 'one',
    attachments: [{ kind: 'image', label: 'a.png', path: '/tmp/a.png', mediaType: 'image/png' }],
  });
  assert.equal(meta.imageCount, 1);

  append(session, {
    type: 'user_message',
    text: 'two at once',
    attachments: [
      { kind: 'image', label: 'b.png', path: '/tmp/b.png', mediaType: 'image/png' },
      { kind: 'image', label: 'c.png', path: '/tmp/c.png', mediaType: 'image/png' },
    ],
  });
  assert.equal(meta.imageCount, 3, 'every image in one message counts: they share a request');
});

test('messages without images leave the count alone', () => {
  const session = makeSession(`imgcount-text-${Date.now()}`);
  const meta = (session as unknown as { meta: { imageCount?: number } }).meta;
  append(session, { type: 'user_message', text: 'just words' });
  append(session, {
    type: 'user_message',
    text: 'a file, not a picture',
    attachments: [{ kind: 'file', label: 'notes.txt', path: '/tmp/notes.txt' }],
  });
  assert.equal(meta.imageCount ?? 0, 0);
});

// ---------- clearing the conversation ---------------------------------------
//
// `/clear` and `/new` end one conversation and start another in the same tab.
// Claude cannot see a word of what came before, so the name the tab earned now
// describes work that is finished -- and the log above the clear is usually the
// bulk of it, so it is also the wrong thing to name the next one from.
// ---------------------------------------------------------------------------

type Cleared = { meta: { clearedAt?: number; titledAt?: number; titleSetByUser?: boolean } };

test('clearing marks where the new conversation starts and un-names the tab', () => {
  const session = makeSession(`cleared-${Date.now()}`);
  const meta = (session as unknown as Cleared).meta;
  meta.titledAt = 1_700_000_000_000;

  append(session, { type: 'user_message', text: 'the video model receipt is wrong' });
  append(session, { type: 'assistant_text', text: 'fixed it' });
  assert.equal(meta.clearedAt, undefined, 'nothing has been thrown away yet');

  append(session, { type: 'user_message', text: '/clear' });
  assert.equal(meta.clearedAt, 2, 'the clear is where the next name is read from');
  assert.equal(
    meta.titledAt,
    undefined,
    'and the name is owed at the next completed turn, not in five minutes',
  );
});

test('an ordinary message changes neither', () => {
  const session = makeSession(`uncleared-${Date.now()}`);
  const meta = (session as unknown as Cleared).meta;
  meta.titledAt = 1_700_000_000_000;
  append(session, { type: 'user_message', text: '/newsletter copy for the launch' });
  append(session, { type: 'user_message', text: 'and now the queue page' });
  assert.equal(meta.clearedAt, undefined);
  assert.equal(meta.titledAt, 1_700_000_000_000, 'a name that still fits is left alone');
});

/**
 * Only a message from the person clears. An assistant quoting "/clear" back --
 * explaining what it does, say -- is not someone clearing anything.
 */
test('only the person can clear the conversation', () => {
  const session = makeSession(`cleared-who-${Date.now()}`);
  const meta = (session as unknown as Cleared).meta;
  append(session, { type: 'assistant_text', text: '/clear starts a fresh conversation' });
  assert.equal(meta.clearedAt, undefined);
});

/** A second clear moves the mark: the newest conversation is the one to name. */
test('clearing twice names from the last one', () => {
  const session = makeSession(`cleared-twice-${Date.now()}`);
  const meta = (session as unknown as Cleared).meta;
  append(session, { type: 'user_message', text: '/clear' });
  append(session, { type: 'user_message', text: 'the queue page' });
  append(session, { type: 'user_message', text: '/new' });
  assert.equal(meta.clearedAt, 2);
});

// ---------- a session imported from another machine -------------------------

type Runnable = { workingDirectory(): string };

/**
 * One real session arrived from a Mac carrying `/Users/jaga/temp/test-website`
 * and failed every single turn on a Linux container. The SDK blamed the
 * binary's libc, because it checks whether the *binary* exists and never looks
 * at the cwd -- so the one session that could not run was explained by a musl
 * loader the host does not use.
 */
test('cwd: a folder that is not on this machine falls back to home', () => {
  const session = makeSession(`cwd-missing-${Date.now()}`, {
    cwd: '/Users/someone/temp/test-website',
  });
  const where = (session as unknown as Runnable).workingDirectory();
  assert.equal(where, os.homedir(), 'the conversation is still worth continuing');
  const said = session
    .eventsSince(0, 50)
    .events.map((e) => e.event as { detail?: string })
    .map((e) => e.detail ?? '')
    .join('\n');
  assert.match(said, /not on this machine/, 'and it says so, rather than failing every turn');
  assert.match(said, /files are not here/);
});

test('cwd: a folder that is here is left alone, and says nothing', () => {
  const session = makeSession(`cwd-present-${Date.now()}`, { cwd: os.tmpdir() });
  assert.equal((session as unknown as Runnable).workingDirectory(), os.tmpdir());
  const said = session
    .eventsSince(0, 50)
    .events.map((e) => (e.event as { detail?: string }).detail ?? '')
    .join('\n');
  assert.doesNotMatch(said, /not on this machine/);
});

test('cwd: checked once, not on every turn', () => {
  const session = makeSession(`cwd-once-${Date.now()}`, { cwd: '/Users/nobody/x' });
  const r = session as unknown as Runnable;
  r.workingDirectory();
  r.workingDirectory();
  r.workingDirectory();
  const notices = session
    .eventsSince(0, 50)
    .events.map((e) => (e.event as { detail?: string }).detail ?? '')
    .filter((d) => /not on this machine/.test(d));
  assert.equal(notices.length, 1, 'saying it once is telling; saying it every turn is noise');
});

// ---------- the model that is actually answering ----------------------------
//
// The SDK's init message says which model is running. It was read for its
// session id and the rest thrown away, so the daemon never knew -- and the
// panel, with only the stored preference to go on, showed that as fact. Every
// session resumes, and a resumed conversation keeps the model its transcript
// recorded, so the preference and the truth part company routinely.

type Modelled = { meta: { model?: string; activeModel?: string; sdkSessionId?: string } };

/** Drive the SDK message pump directly; `private` is erased at runtime. */
function sdkMessage(session: InstanceType<typeof DaemonSession>, msg: Record<string, unknown>): void {
  (session as unknown as { handleSdkMessage(m: Record<string, unknown>): void }).handleSdkMessage(msg);
}

test('model: the init message is believed about what is running', () => {
  const session = makeSession(`model-init-${Date.now()}`);
  const meta = (session as unknown as Modelled).meta;
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'abc', model: 'claude-opus-5' });
  assert.equal(meta.activeModel, 'claude-opus-5');
  assert.equal(meta.sdkSessionId, 'abc', 'and the session id is still read');
});

/** The preference is not evidence. They are separate facts and stay separate. */
test('model: what is running does not overwrite what was chosen', () => {
  const session = makeSession(`model-pref-${Date.now()}`);
  const meta = (session as unknown as Modelled).meta;
  meta.model = 'default';
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'x', model: 'claude-opus-5' });
  assert.equal(meta.model, 'default', 'the preference is what you asked for');
  assert.equal(meta.activeModel, 'claude-opus-5', 'this is what you got');
});

test('model: an init without one leaves the last known answer alone', () => {
  const session = makeSession(`model-none-${Date.now()}`);
  const meta = (session as unknown as Modelled).meta;
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'x', model: 'claude-opus-5' });
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'x' });
  assert.equal(meta.activeModel, 'claude-opus-5', 'silence is not a correction');
});

test('model: a later init reports the change', () => {
  const session = makeSession(`model-change-${Date.now()}`);
  const meta = (session as unknown as Modelled).meta;
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'x', model: 'claude-opus-5' });
  sdkMessage(session, { type: 'system', subtype: 'init', session_id: 'x', model: 'claude-opus-5-5[1m]' });
  assert.equal(meta.activeModel, 'claude-opus-5-5[1m]');
});

/** Only init says this; a stray model on another message is not an answer. */
test('model: a non-init system message says nothing about the model', () => {
  const session = makeSession(`model-noninit-${Date.now()}`);
  const meta = (session as unknown as Modelled).meta;
  sdkMessage(session, { type: 'system', subtype: 'compact', model: 'claude-haiku-4-5' });
  assert.equal(meta.activeModel, undefined);
});


/** A cleared conversation starts with no names behind it and nothing held. */
test('clearing forgets the old conversation’s names', () => {
  const session = makeSession(`cleared-names-${Date.now()}`);
  const meta = (session as unknown as { meta: { pastTitles?: string[]; pendingTitle?: string } }).meta;
  meta.pastTitles = ['blp|Character sheet'];
  meta.pendingTitle = 'blp|Zombie processes';
  append(session, { type: 'user_message', text: '/clear' });
  assert.equal(meta.pastTitles, undefined, 'the new subject may take a name the old one had');
  assert.equal(meta.pendingTitle, undefined);
});

// ---------- the tab through a real day --------------------------------------

type Namable = {
  meta: { title: string; turns?: number; titledAt?: number; pastTitles?: string[]; pendingTitle?: string };
  namer: (opts: unknown) => Promise<string | null>;
  maybeRetitle(): Promise<void>;
};

/** Ask the session to name itself once, with the namer answering `answer`. */
async function look(s: Namable, answer: string): Promise<string> {
  s.namer = async () => answer;
  s.meta.turns = (s.meta.turns ?? 0) + 1;
  // Due: either never named, or named long enough ago.
  if (s.meta.titledAt !== undefined) s.meta.titledAt = 0;
  await s.maybeRetitle();
  return s.meta.title;
}

/**
 * The worst real session, replayed: the namer alternated between two threads
 * all day, and every alternation became a rename. Now the tab takes its first
 * name and holds it.
 */
test('naming: a session covering two threads stops flipping between them', async () => {
  const s = makeSession(`pingpong-${Date.now()}`, { cwd: '/home/me/blooper2.0' }) as unknown as Namable;
  const answers = [
    'Character sheet', 'Zombie process cleanup', 'Character sheet', 'Runaway processes',
    'Character sheet', 'Zombie process resource leak', 'Character sheet', 'Zombie process cleanup',
  ];
  const titles: string[] = [];
  for (const a of answers) titles.push(await look(s, a));
  const changes = titles.filter((t, i) => i === 0 || t !== titles[i - 1]).length;
  assert.equal(titles[0], 'blp|Character sheet', 'the first name is taken straight away');
  assert.ok(changes <= 2, `the tab changed ${changes} times: ${titles.join(' -> ')}`);
});

/** A subject that really does move, and stays moved, still gets its name. */
test('naming: a change that holds for two looks is taken', async () => {
  const s = makeSession(`sustained-${Date.now()}`, { cwd: '/home/me/blooper2.0' }) as unknown as Namable;
  await look(s, 'Jean landing page');
  assert.equal(await look(s, 'Turnstile captcha'), 'blp|Jean landing page', 'one look is a detour');
  assert.equal(await look(s, 'Turnstile captcha'), 'blp|Turnstile captcha', 'two agreeing looks are a change');
  assert.deepEqual(s.meta.pastTitles, ['blp|Jean landing page'], 'and the old name is remembered');
  assert.equal(s.meta.pendingTitle, undefined, 'with nothing left held');
});

/** Once it has moved on, going back is refused: that is the ping-pong, one level up. */
test('naming: after a real change, the old name is not taken back', async () => {
  const s = makeSession(`noreturn-${Date.now()}`, { cwd: '/home/me/blooper2.0' }) as unknown as Namable;
  await look(s, 'Jean landing page');
  await look(s, 'Turnstile captcha');
  await look(s, 'Turnstile captcha');
  await look(s, 'Jean landing page');
  assert.equal(await look(s, 'Jean landing page'), 'blp|Turnstile captcha');
});

/** The namer answered with the tag it was shown; the tab gets one tag, not two. */
test('naming: a tag in the answer is not doubled on the tab', async () => {
  const s = makeSession(`doubletag-${Date.now()}`, { cwd: '/home/me/blooper2.0' }) as unknown as Namable;
  s.namer = async () => 'Blp|one message one video';
  s.meta.turns = 1;
  await s.maybeRetitle();
  assert.doesNotMatch(s.meta.title, /\|.*\|/, s.meta.title);
});

// ---------- one message, however many times the phone sends it ---------------

/**
 * A phone on a bad network cannot tell a lost message from a lost
 * acknowledgement, so it sends again. The id it gave the message, stored in
 * the transcript, is how the second copy is recognised.
 */
test('send: a retry with the same client id is refused, and nothing is recorded', () => {
  const session = makeSession(`idem-${Date.now()}`);
  append(session, { type: 'user_message', text: 'hello', clientMessageId: 'phone-42' });
  const before = session.eventCount;
  const s = session as unknown as { sendMessage(t: string, a: unknown[], id?: string): boolean };
  assert.equal(s.sendMessage('hello', [], 'phone-42'), false);
  assert.equal(session.eventCount, before, 'no second copy in the transcript');
});

test('send: a different client id is a different message', () => {
  const session = makeSession(`idem-other-${Date.now()}`);
  append(session, { type: 'user_message', text: 'hello', clientMessageId: 'phone-1' });
  const s = session as unknown as { hasClientMessage(id: string): boolean };
  assert.equal(s.hasClientMessage('phone-1'), true);
  assert.equal(s.hasClientMessage('phone-2'), false);
});

/** Only the person's messages count: an assistant line is never a duplicate send. */
test('send: only user messages are matched by client id', () => {
  const session = makeSession(`idem-kind-${Date.now()}`);
  append(session, { type: 'assistant_text', text: 'x', clientMessageId: 'phone-9' } as never);
  const s = session as unknown as { hasClientMessage(id: string): boolean };
  assert.equal(s.hasClientMessage('phone-9'), false);
});

// ---------------------------------------------------------------------------
// A turn nobody asked for still counts as running
// ---------------------------------------------------------------------------

/** Measured after a daemon restart: the resumed CLI's first result is empty, then the real turn runs. */
test('the model talking after a stray result shows the session running again', () => {
  const session = makeSession(`stray-result-${Date.now()}`);
  session.status = 'running';
  feed(session, { type: 'result', subtype: 'success', result: '', duration_ms: 228 });
  assert.equal(session.status, 'idle');
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'ls' } }] },
  });
  assert.equal(session.status, 'running', 'the real turn is under way');
  feed(session, { type: 'result', subtype: 'success', result: 'done' });
  assert.equal(session.status, 'idle', 'and its own result ends it');
});

test('a subagent writing while the main thread is idle does not mark the turn running', () => {
  const session = makeSession(`idle-subagent-${Date.now()}`);
  feed(session, {
    type: 'assistant',
    parent_tool_use_id: 'toolu_bg',
    message: { content: [{ type: 'text', text: 'background work' }] },
  });
  assert.equal(session.status, 'idle');
});

test('an errored session is not quietly relabelled running', () => {
  const session = makeSession(`errored-${Date.now()}`);
  session.status = 'error';
  feed(session, { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'x' }] } });
  assert.equal(session.status, 'error');
});

// ---------- moving a chat to another folder ---------------------------------

test('moveTo: the folder changes and the chat says so', () => {
  const session = makeSession(`move-${Date.now()}`, { cwd: '/tmp' });
  session.moveTo(os.tmpdir() + '/elsewhere');
  assert.equal((session as unknown as { meta: { cwd: string } }).meta.cwd, os.tmpdir() + '/elsewhere');
  const last = session.eventsSince(0, 10).events.at(-1)?.event as { type: string; detail?: string };
  assert.equal(last.type, 'status');
  assert.match(last.detail ?? '', /Working folder changed to .*elsewhere/);
});

test('moveTo: refused while a turn is running, nothing changed', () => {
  const session = makeSession(`move-busy-${Date.now()}`, { cwd: '/tmp' });
  session.status = 'running';
  assert.throws(() => session.moveTo('/srv'), /working/);
  assert.equal((session as unknown as { meta: { cwd: string } }).meta.cwd, '/tmp');
});

// ---------------------------------------------------------------------------
// Thinking: Claude's summary of it streams, and each finished block is kept.
// ---------------------------------------------------------------------------

test('thinking streams from the main thread, and lands as its own event before the answer', () => {
  const thinking: string[] = [];
  const meta = { id: `think-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, {
    ...noopCallbacks,
    onThinkingDelta(_id: string, text: string): void {
      thinking.push(text);
    },
  });
  const delta = (parent: string | null, piece: string) =>
    feed(session, {
      type: 'stream_event',
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: piece } },
    });
  delta(null, 'Counting ');
  delta('toolu_a', 'a subagent thinks ');
  delta(null, 'solutions');
  assert.deepEqual(thinking, ['Counting ', 'solutions']);

  feed(session, {
    type: 'assistant',
    message: {
      content: [
        { type: 'thinking', thinking: 'Counting solutions to a+b+c=10.\n\n', signature: 'x' },
        { type: 'thinking', thinking: '', signature: 'only a signature' },
        { type: 'text', text: '54' },
      ],
    },
  });
  const kinds = session.eventsSince(0, 400).events.map((e) => e.event.type).filter((t) => t === 'thinking' || t === 'assistant_text');
  assert.deepEqual(kinds, ['thinking', 'assistant_text']);
  const kept = session.eventsSince(0, 400).events.find((e) => e.event.type === 'thinking');
  assert.equal((kept?.event as { text: string }).text, 'Counting solutions to a+b+c=10.');
});


test('a fork branches off the original on its first query, then resumes its own conversation', () => {
  assert.deepEqual(resumeOptions({}), {});
  assert.deepEqual(resumeOptions({ sdkSessionId: 'a' }), { resume: 'a' });
  assert.deepEqual(resumeOptions({ sdkSessionId: 'a', forkPending: true }), { resume: 'a', forkSession: true });

  const meta = { id: `fork-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0, sdkSessionId: 'orig', forkPending: true };
  const session = new DaemonSession(meta, noopCallbacks);
  feed(session, { type: 'system', subtype: 'init', session_id: 'branched' });
  assert.equal(session.meta.sdkSessionId, 'branched');
  assert.equal(session.meta.forkPending, undefined);
  assert.deepEqual(resumeOptions(session.meta), { resume: 'branched' });
});

test('a chat with no model chosen runs Opus, not whatever Claude recommends', () => {
  assert.equal(modelToRun(undefined), 'opus');
  assert.equal(modelToRun(null), 'opus');
  assert.equal(modelToRun(''), 'opus');
  assert.equal(modelToRun('default'), 'opus');
  assert.equal(modelToRun('claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(modelToRun('sonnet'), 'sonnet');
});

// ---------------------------------------------------------------------------
// Super bypass: what a chat still asks for in bypass mode is allowed here.
// ---------------------------------------------------------------------------

type CanUse = (tool: string, input: Record<string, unknown>) => Promise<{ behavior: string; updatedInput?: unknown }>;
const canUse = (s: InstanceType<typeof DaemonSession>) => (s as unknown as { canUseTool: CanUse }).canUseTool;
const pendingCount = (s: InstanceType<typeof DaemonSession>) =>
  (s as unknown as { pendingPermissions: Map<string, unknown> }).pendingPermissions.size;

test('super bypass allows what the chat asks, says so, and releases what was already waiting; questions still wait', async () => {
  const session = makeSession(`super-${Date.now()}`);
  session.meta.permissionMode = 'bypassPermissions';
  // Asked before super bypass: waits, as before.
  const waiting = canUse(session)('Bash', { command: 'docker rm -f mg-ab' });
  const question = canUse(session)('AskUserQuestion', { questions: [{ question: 'Which?', header: 'h', options: [] }] });
  assert.equal(pendingCount(session), 2);

  await session.setAutoApprove(true);
  assert.equal((await waiting).behavior, 'allow');
  assert.equal(pendingCount(session), 1, 'the question still waits for an answer');

  const later = await canUse(session)('Bash', { command: 'kill 1234' });
  assert.equal(later.behavior, 'allow');
  const notes = session.eventsSince(0, 400).events.map((e) => e.event).filter((e) => e.type === 'status') as Array<{ detail?: string }>;
  assert.ok(notes.some((n) => n.detail === 'Super bypass allowed: Bash: kill 1234'));
  const requests = session.eventsSince(0, 400).events.filter((e) => e.event.type === 'permission_request');
  assert.equal(requests.length, 1, 'no card, and no notification, for what was allowed automatically');
  void question;
});

test('super bypass turns bypass on with it, and leaving bypass leaves super bypass', async () => {
  const session = makeSession(`super-mode-${Date.now()}`);
  await session.setAutoApprove(true);
  assert.equal(session.meta.permissionMode, 'bypassPermissions');
  assert.equal(session.meta.autoApprove, true);
  await session.setPermissionMode('default');
  assert.equal(session.meta.autoApprove, undefined);
  assert.equal(autoApprovedLine('Bash', { command: 'a\n  b' }), 'Bash: a b');
  assert.equal(autoApprovedLine('WebFetch', {}), 'WebFetch');
});

// ---------------------------------------------------------------------------
// The task board

test('a restart queues a chat whose background command has gone quiet', () => {
  const session = makeSession(`quiet-work-${Date.now()}`);
  sdkMessage(session, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'build', task_type: 'local_bash', description: 'a long build' }] });
  session.status = 'idle';
  const inside = session as unknown as { lastSdkActivityAt: number; agents: Map<string, { lastActivityAt: number }> };
  inside.lastSdkActivityAt -= 10 * 60_000;
  for (const a of inside.agents.values()) a.lastActivityAt -= 10 * 60_000;
  assert.equal(session.busy, false, 'a server left running must not hold an upgrade up for ever');
  assert.equal(session.parkForRestart(), true, 'but a restart kills it, so the chat has to hear');
});

test('a restart leaves a chat alone once its background work has ended', () => {
  const session = makeSession(`quiet-ended-${Date.now()}`);
  sdkMessage(session, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'build' }] });
  sdkMessage(session, { type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  session.status = 'idle';
  (session as unknown as { lastSdkActivityAt: number }).lastSdkActivityAt -= 10 * 60_000;
  assert.equal(session.parkForRestart(), false);
});

test('board calls and their results stay out of the chat; other tools do not', () => {
  const session = makeSession(`board-quiet-${Date.now()}`);
  const use = (id: string, name: string) =>
    sdkMessage(session, { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } });
  const result = (id: string) =>
    sdkMessage(session, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  use('b1', 'mcp__taskboard__update');
  use('x1', 'Read');
  result('b1');
  result('x1');
  const seen = session.eventsSince(0, 50).events.map((e) => e.event.type).filter((t) => t.startsWith('tool_'));
  assert.deepEqual(seen, ['tool_use', 'tool_result']);
});

test('a chat whose process ends has no agents left, whatever the other list says', () => {
  const session = makeSession(`board-agents-${Date.now()}`);
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'a', task_type: 'local_agent', description: 'Look around' });
  assert.equal(session.liveAgents.list().length, 1);
  (session as unknown as { disposeActiveQuery(): void }).disposeActiveQuery();
  assert.deepEqual(session.liveAgents.list(), []);
});

test('what is running: agents and background commands apart, and neither lapses when quiet', () => {
  const session = makeSession(`activity-${Date.now()}`);
  assert.deepEqual(session.activity, { running: false, agents: 0, background: 0 });
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'a', task_type: 'local_agent', description: 'Look around', is_backgrounded: true });
  sdkMessage(session, {
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: ['a', 'not-reported-yet'].map((task_id) => ({ task_id, task_type: 'local_agent' })).concat({ task_id: 'sh', task_type: 'local_bash' }),
  });
  for (const a of (session as unknown as { agents: Map<string, { lastActivityAt: number }> }).agents.values()) a.lastActivityAt -= 10 * 60_000;
  session.status = 'idle';
  assert.deepEqual(session.activity, { running: false, agents: 1, background: 1 });
  sdkMessage(session, { type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.deepEqual(session.activity, { running: false, agents: 0, background: 0 });
});

test('an agent starting or ending says that what is running changed; its steps do not', () => {
  let told = 0;
  const meta = { id: `activity-told-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, { ...noopCallbacks, onActivity: () => told++ });
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'a', task_type: 'local_agent', description: 'x' });
  assert.equal(told, 1);
  sdkMessage(session, { type: 'assistant', parent_tool_use_id: 'p', message: { content: [{ type: 'text', text: 'hm' }] } });
  assert.equal(told, 1);
  sdkMessage(session, { type: 'system', subtype: 'task_notification', task_id: 'a', status: 'completed' });
  assert.equal(told, 2);
});

test("an agent's own events can be read by themselves, and only its own", () => {
  const session = makeSession(`agentlog-${Date.now()}`);
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'a', tool_use_id: 'call-a', task_type: 'local_agent', description: 'Look around', prompt: '[task:search] go' });
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'b', tool_use_id: 'call-b', task_type: 'local_agent', description: 'Other' });
  const say = (parent: string | null, text: string) =>
    sdkMessage(session, { type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'text', text }] } });
  say('call-a', 'a one');
  say('call-b', 'b one');
  say(null, 'main');
  say('call-a', 'a two');
  const log = session.agentLog('a', -1);
  const texts = log.events.map((e) => (e.event as { text?: string }).text);
  assert.deepEqual(texts, ['a one', 'a two']);
  assert.equal(log.done, false);
  assert.deepEqual(session.agentLog('a', log.events[0].seq).events.length, 1, 'only what is new');
  assert.deepEqual(session.running.agents.map((a) => a.task), ['search', undefined]);
  sdkMessage(session, { type: 'system', subtype: 'task_notification', task_id: 'a', status: 'completed' });
  assert.equal(session.agentLog('a', -1).done, true);
  assert.equal(session.agentLog('a', -1).events.length, 2, 'still readable once finished');
  assert.deepEqual(session.agentLog('nobody', -1), { events: [], done: true, hasEarlier: false });
});

test('a resumed agent, made by another agent, still has its name and its own events', () => {
  const id = `resumed-agent-${Date.now()}`;
  const session = makeSession(id);
  const sdk = `conv-${Date.now()}`;
  (session as unknown as Modelled).meta.sdkSessionId = sdk;
  const folder = path.join(tmpHome, '.claude', 'projects', '-tmp', sdk, 'subagents');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude', 'projects', '-tmp', `${sdk}.jsonl`), '');
  fs.writeFileSync(path.join(folder, 'agent-h1.meta.json'), '{"toolUseId":"toolu_created_KTam"}');
  const say = (text: string) =>
    sdkMessage(session, { type: 'assistant', parent_tool_use_id: 'toolu_created_KTam', message: { content: [{ type: 'text', text }] } });
  say('before its start was heard');
  sdkMessage(session, { type: 'system', subtype: 'task_started', task_id: 'h1', tool_use_id: 'toolu_message', task_type: 'local_agent', description: 'Check the index', parent_task_id: 'm', is_backgrounded: true });
  say('after');
  const log = session.agentLog('h1', -1);
  assert.deepEqual(log.events.map((e) => (e.event as { text?: string }).text), ['before its start was heard', 'after']);
  assert.equal((log.events.at(-1)?.event as { agent?: string }).agent, 'Check the index');
});

test('after a server restart a resumed agent is still on its task, with its earlier events', () => {
  const id = `restart-agents-${Date.now()}`;
  const sdk = `conv-r-${Date.now()}`;
  const before = makeSession(id);
  append(before, { type: 'tool_use', toolName: 'SendMessage', input: { to: 'h2', message: '[task:search]\nGo', summary: 'Check the index' } });
  append(before, { type: 'assistant_text', text: 'from before', agent: 'subagent QZ42' });
  append(before, { type: 'assistant_text', text: 'another agent', agent: 'subagent XXXX' });

  const folder = path.join(tmpHome, '.claude', 'projects', '-tmp', sdk, 'subagents');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude', 'projects', '-tmp', `${sdk}.jsonl`), '');
  fs.writeFileSync(path.join(folder, 'agent-h2.meta.json'), '{"toolUseId":"toolu_made_QZ42"}');
  const after = makeSession(id);
  (after as unknown as Modelled).meta.sdkSessionId = sdk;
  sdkMessage(after, { type: 'system', subtype: 'task_started', task_id: 'h2', tool_use_id: 'toolu_resume', task_type: 'local_agent', description: 'Old name' });
  sdkMessage(after, { type: 'assistant', parent_tool_use_id: 'toolu_made_QZ42', message: { content: [{ type: 'text', text: 'since' }] } });
  assert.deepEqual(after.liveAgents.list().map((a) => [a.task, a.description]), [['search', 'Check the index']]);
  assert.deepEqual(after.agentLog('h2', -1).events.map((e) => (e.event as { text?: string }).text), ['from before', 'since']);
});

test('giving an agent other work while it works says that what is running changed', () => {
  let told = 0;
  const meta = { id: `reorder-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const session = new DaemonSession(meta, { ...noopCallbacks, onActivity: () => told++ });
  const send = (message: string) =>
    sdkMessage(session, { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'x', name: 'SendMessage', input: { to: 'a', message } }] } });
  send('[task:search]\nGo');
  assert.equal(told > 0, true);
  const before = told;
  send('Thanks');
  assert.equal(told, before);
});

test('what the main agent itself is doing: its newest tool, never a helper\'s, and nothing once its turn is over', () => {
  const session = makeSession(`main-work-${Date.now()}`);
  const use = (name: string, parent: string | null) =>
    sdkMessage(session, { type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: name, name, input: {} }] } });
  use('Bash', null);
  use('Read', 'helper-call');
  assert.equal(session.mainWork.lastTool, 'Bash');
  assert.equal(session.running.inTurn, true);
  sdkMessage(session, { type: 'result', subtype: 'success', result: 'ok' });
  assert.equal(session.running.inTurn, false);
  assert.equal(session.mainWork.lastTool, undefined);
});

test('a chat runs on the account the server says is its own', () => {
  const meta = { id: `own-account-${Date.now()}`, title: 't', cwd: '/tmp', createdAt: 0, lastActivityAt: 0 };
  const asked: string[] = [];
  const session = new DaemonSession(meta, { ...noopCallbacks, accountFor: (id: string) => (asked.push(id), '/accounts/second') });
  assert.equal(session.account, '/accounts/second');
  assert.deepEqual(asked, [meta.id]);
});

// ---------- /mcp is answered by the daemon, never sent to Claude --------------

test('/mcp typed in a chat is not sent to Claude Code; the chat lists the servers', async () => {
  const session = makeSession(`mcp-${Date.now()}`);
  const pushed: unknown[] = [];
  const fakeQuery = {
    mcpServerStatus: async () => [
      { name: 'acme-docs', status: 'needs-auth', scope: 'user', config: { type: 'http', url: 'https://mcp.example.com/acme' } },
      { name: 'files', status: 'connected', scope: 'user', config: { type: 'stdio', command: 'files-mcp' } },
    ],
  };
  const internals = session as unknown as { activeQuery: unknown; input: { push(x: unknown): void } | null };
  internals.activeQuery = fakeQuery;
  internals.input = { push: (x) => pushed.push(x) };
  assert.equal(session.sendMessage('/mcp'), true);
  for (let i = 0; i < 50 && session.eventCount < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(pushed, [], 'nothing went to Claude Code');
  assert.equal(session.status, 'idle');
  const events = session.eventsSince(0, 10).events.map((e) => e.event);
  assert.equal(events[0].type, 'user_message');
  const last = events[events.length - 1] as { type: string; detail?: string };
  assert.equal(last.type, 'status');
  assert.match(last.detail ?? '', /MCP servers: 1 needs sign-in · 1 connected\. Waiting for sign-in: acme-docs\./);
  internals.activeQuery = null;
  internals.input = null;
});

/**
 * A chat that moved across subjects is named for all of them: the namer is told
 * the names it wore (not the folder placeholder) and an umbrella answer is taken.
 */
test('naming: a chat that covered several subjects gets one name for all of them', async () => {
  const s = makeSession(`umbrella-${Date.now()}`, { cwd: '/home/me/shalyto-aws' }) as unknown as Namable;
  s.meta.title = 'shl|Finance agent';
  s.meta.titledAt = 0;
  s.meta.turns = 5;
  s.meta.pastTitles = ['shalyto-aws-general', 'shl|Redact secrets drift', 'shl|Access roles', 'shl|Website SSL errors'];
  let asked: { past?: string[]; current?: string } = {};
  const umbrella = async (opts: unknown) => {
    asked = opts as typeof asked;
    return 'Infra control';
  };
  s.namer = umbrella;
  await s.maybeRetitle();
  assert.deepEqual(asked.past, ['Redact secrets drift', 'Access roles', 'Website SSL errors'], 'past names, untagged, without the placeholder');
  assert.equal(asked.current, 'Finance agent');
  s.meta.titledAt = 0;
  s.namer = umbrella;
  await s.maybeRetitle();
  assert.equal(s.meta.title, 'shl|Infra control');
});
