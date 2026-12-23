import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatEvent, PersistedEvent } from '@claude-persist/shared';
import { MAX_REPLIES, Talk, Talks } from './talk.js';

/** Events numbered from `from`, each at its own number as its time. */
const events = (list: ChatEvent[], from = 0): PersistedEvent[] => list.map((event, i) => ({ seq: from + i, ts: from + i, event }));
const you = (text: string): ChatEvent => ({ type: 'user_message', text });
const says = (text: string, agent?: string): ChatEvent => ({ type: 'assistant_text', text, ...(agent ? { agent } : {}) });
const end: ChatEvent = { type: 'result', summary: '' };

function read(...list: ChatEvent[]): Talk {
  const talk = new Talk();
  for (const e of events(list)) talk.add(e);
  return talk;
}

test('a reply is the last thing the main agent says in a turn, with what it answers', () => {
  const talk = read(you('How is it going?'), says('Checking…'), says('A helper’s words', 'helper'), says('All done.'), says('Later helper', 'helper'), end);
  assert.deepEqual(talk.replies, [{ seq: 3, at: 3, text: 'All done.', prompts: [{ seq: 0, at: 0, text: 'How is it going?' }] }]);
  assert.deepEqual(talk.asked, []);
});

test('what it says by itself is a reply too, to nothing', () => {
  assert.deepEqual(read(says('The build has finished.'), end).replies.map((r) => [r.text, r.prompts]), [['The build has finished.', []]]);
});

test('nothing is a reply until the turn ends', () => {
  const talk = read(you('Go'), says('Starting'));
  assert.deepEqual(talk.replies, []);
  assert.deepEqual(talk.asked.map((m) => m.text), ['Go']);
});

test('a message sent after the last words still waits', () => {
  const talk = read(you('One'), says('Answer to one'), you('Two'), end);
  assert.deepEqual(talk.replies[0].prompts.map((m) => m.text), ['One']);
  assert.deepEqual(talk.asked.map((m) => m.text), ['Two']);
});

test('a turn that says nothing answers a command, and nothing else', () => {
  assert.deepEqual(read(you('/compact'), end).asked, []);
  assert.deepEqual(read(you('Hello'), end).asked.map((m) => m.text), ['Hello']);
});

test('words from one turn are never taken for the reply of the next', () => {
  assert.equal(read(says('First'), end, you('More'), end).replies.length, 1);
});

test('only the newest replies are kept', () => {
  const talk = read(...Array.from({ length: MAX_REPLIES + 3 }, (_, i) => [says(`r${i}`), end]).flat());
  assert.equal(talk.replies.length, MAX_REPLIES);
  assert.equal(talk.replies.at(-1)?.text, `r${MAX_REPLIES + 2}`);
});

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-'));
  const recent: PersistedEvent[] = [];
  const logs: string[] = [];
  const fileFor = (id: string) => path.join(dir, `${id}.talk.json`);
  return { recent, logs, fileFor, open: () => new Talks(fileFor, () => recent, (m) => logs.push(m)) };
}

test('the first event seen of a chat is still reported, though memory already holds it', () => {
  const s = store();
  s.recent.push(...events([you('Hi'), says('Hello'), end]));
  const change = s.open().add('c', s.recent[2]);
  assert.equal((change as { text: string }).text, 'Hello');
  assert.equal(s.open().get('c').replies.length, 1, 'and only once');
});

test('replies survive a restart, with what happened since and nothing twice', () => {
  const s = store();
  const first = s.open();
  for (const e of events([you('One'), says('Answer one'), end])) first.add('c', e);
  assert.equal(fs.statSync(s.fileFor('c')).mode & 0o777, 0o600);
  // Memory begins before the file ends and goes on after it.
  s.recent.push(...events([says('Answer one'), end, you('Two'), says('Answer two'), end], 1));
  assert.deepEqual(s.open().get('c').replies.map((r) => r.text), ['Answer one', 'Answer two']);
});

test('a file that cannot be read or written does not stop the chat', () => {
  const s = store();
  fs.writeFileSync(s.fileFor('c'), '{"half');
  fs.mkdirSync(`${s.fileFor('c')}.tmp`);
  assert.equal(s.open().add('c', events([you('Hi')])[0]), 'asked');
  assert.equal(s.logs.length, 1);
});

test('deleting a chat takes its replies', () => {
  const s = store();
  const talks = s.open();
  talks.add('c', events([you('Hi')])[0]);
  talks.remove('c');
  assert.equal(fs.existsSync(s.fileFor('c')), false);
  assert.deepEqual(talks.get('c').asked, []);
});

test('Codex publishes every main message during a long turn, once even across restart', () => {
  const s = store();
  const open = () => new Talks(s.fileFor, () => s.recent, assert.fail, () => true);
  const chat = open();
  const [a, b, c, d, e, f] = events([you('status'), says('Building'), says('helper', 'worker'), you('now?'), says('Signing'), end]);
  chat.add('c', a);
  assert.deepEqual(chat.add('c', b), { seq: 1, at: 1, text: 'Building', prompts: [{ seq: 0, at: 0, text: 'status' }] });
  assert.equal(chat.add('c', c), null);
  chat.add('c', d);
  chat.add('c', e);
  assert.equal(open().add('c', f), null);
  assert.deepEqual(open().get('c').replies.map(r => [r.text, r.prompts[0].text]), [['Building', 'status'], ['Signing', 'now?']]);
});

test('recover replies hidden between pending Codex questions by the old end-of-turn filter', () => {
  const s = store();
  const old = s.open();
  s.recent.push(...events([you('status'), says('Building'), you('now?'), says('Signing')]));
  for (const e of s.recent) old.add('c', e);
  const talk = new Talks(s.fileFor, () => s.recent, assert.fail, () => true).get('c');
  assert.deepEqual(talk.replies.map(r => r.text), ['Building', 'Signing']);
  assert.deepEqual(talk.asked, []);
});
