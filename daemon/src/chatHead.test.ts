import assert from 'node:assert/strict';
import test from 'node:test';
import type { Board, BoardTask } from '@claude-persist/shared';
import { chatHead } from './chatHead.js';

const task = (id: string, over: Partial<BoardTask> = {}): BoardTask => ({
  id, title: `Task ${id}`, status: 'working', stages: ['Plan', 'Build'], stage: 0, updatedAt: 1, chatSeq: 0, ...over,
});
const board = (over: Partial<Board> = {}): Board => ({ updatedAt: 1, tasks: [], decisions: [], changes: [], lastChange: 0, ...over });

test('the task the main agent is on speaks for a working chat', () => {
  const b = board({ now: 'b', tasks: [task('a'), task('b', { line: 'Running the tests', stage: 1 })] });
  assert.deepEqual(chatHead('s', b, true), { sessionId: 's', line: 'Running the tests', progress: 0.75 });
});

test('with none named, or one that is done, the first task at work speaks, by its title when it has no line', () => {
  const tasks = [task('w', { status: 'waiting' }), task('d', { status: 'done' }), task('a')];
  assert.equal(chatHead('s', board({ tasks }), true)?.line, 'Task a');
  assert.equal(chatHead('s', board({ now: 'd', tasks }), true)?.line, 'Task a');
});

test('a chat at rest says nothing about tasks, and one without a board nothing at all', () => {
  assert.equal(chatHead('s', board({ tasks: [task('a')] }), false), null);
  assert.equal(chatHead('s', null, true), null);
  assert.equal(chatHead('s', board(), true), null);
});

test('the newest question still open is asked, working or not', () => {
  const decisions = [
    { id: '1', title: 'Old?', options: ['a', 'b'], askedAt: 1 },
    { id: '2', title: 'New?', options: ['a', 'b'], askedAt: 3 },
    { id: '3', title: 'Answered?', options: ['a', 'b'], askedAt: 5, answer: 'a' },
  ];
  assert.deepEqual(chatHead('s', board({ decisions }), false), { sessionId: 's', ask: 'New?', askedAt: 3 });
});
