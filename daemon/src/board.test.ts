import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Board } from '@claude-persist/shared';
import { Boards, MAX_CHANGES, MAX_DONE_TASKS, applyUpdate, emptyBoard, type BoardUpdate } from './board.js';

const at = (now: number) => ({ now, chatSeq: now });
/** A board built by applying updates one after another, at times 1, 2, 3… */
const build = (...updates: BoardUpdate[]): Board => updates.reduce((b, u, i) => applyUpdate(b, u, at(i + 1)), emptyBoard());
const kinds = (b: Board) => b.changes.map((c) => `${c.taskId}:${c.kind}`);

const CODE = ['Plan', 'Build', 'Review', 'Test', 'Live'];
const FIRST: BoardUpdate = {
  note: 'Starting',
  tasks: [{ id: 'search', title: 'Search page', status: 'working', stages: CODE }, { id: 'export', title: 'Export', stages: ['Outline', 'Draft', 'Send'] }],
};

test('each task has its own stages; the first filling of a board is not news', () => {
  const b = build(FIRST);
  assert.deepEqual(b.tasks[1], {
    id: 'export', title: 'Export', status: 'waiting', stages: ['Outline', 'Draft', 'Send'], stage: 0, updatedAt: 1, chatSeq: 1,
  });
  assert.deepEqual(b.changes, []);
});

test('an update replaces what it names and leaves the rest; "" clears a text', () => {
  const b = build(FIRST, { tasks: [{ id: 'search', line: 'Index built', stage: 'build', stage_notes: { Plan: 'agreed' } }] });
  const t = b.tasks[0];
  assert.deepEqual([t.title, t.status, t.line, t.stage, t.stageNotes], ['Search page', 'working', 'Index built', 1, { Plan: 'agreed' }]);
  const cleared = applyUpdate(b, { note: '', tasks: [{ id: 'search', line: '', stage_notes: { Plan: '' } }] }, at(9));
  assert.equal(cleared.note, undefined);
  assert.equal(cleared.tasks[0].line, undefined);
  assert.equal(cleared.tasks[0].stageNotes, undefined);
});

test('what counts as a change: not notes or status lines', () => {
  const b = build(
    FIRST,
    { note: 'Later', tasks: [{ id: 'search', line: 'reworded' }] },
    { tasks: [{ id: 'search', stage: 'Build' }] },
    { tasks: [{ id: 'search', status: 'stuck' }] },
    { tasks: [{ id: 'search', status: 'working' }, { id: 'export', status: 'working' }] },
    { tasks: [{ id: 'extra', title: 'Extra', stages: CODE }] },
    { tasks: [{ id: 'search', status: 'done', stage: 'Live' }] },
    { tasks: [{ id: 'search', status: 'working' }] },
    { remove_tasks: ['extra'] },
  );
  assert.deepEqual(kinds(b), [
    'search:stage', 'search:stuck', 'search:restarted', 'export:started', 'extra:added', 'search:done', 'search:restarted', 'extra:removed',
  ]);
  assert.deepEqual([b.changes[0].from, b.changes[0].to], ['Plan', 'Build']);
  assert.deepEqual(b.changes.map((c) => c.n), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(b.lastChange, 8);
});

test('when a task was finished is kept until it is started again', () => {
  const b = build(FIRST, { tasks: [{ id: 'search', status: 'done' }] }, { tasks: [{ id: 'search', line: 'Shipped' }] });
  assert.equal(b.tasks[0].doneAt, 2);
  assert.equal(applyUpdate(b, { tasks: [{ id: 'search', status: 'working' }] }, at(4)).tasks[0].doneAt, undefined);
});

test('one mistake leaves the whole board as it was, and says what is wrong', () => {
  const b = build(FIRST);
  const before = JSON.stringify(b);
  const refused: Array<[BoardUpdate, RegExp]> = [
    [{}, /nothing to update/],
    [{ tasks: [] }, /nothing to update/],
    [{ tasks: [{ id: 'new' }] }, /needs a title/],
    [{ tasks: [{ id: 'new', title: 'New' }] }, /needs its own stages/],
    [{ tasks: [{ id: 'Bad Id', title: 'x' }] }, /lowercase/],
    [{ tasks: [{ id: 'search', title: 'Renamed' }, { id: 'export', stage: 'Nope' }] }, /its stages are Outline/],
    [{ tasks: [{ id: 'search', stages: ['Smoke tests and more', 'Ship'], stage: 'Ship' }] }, /at most 14/],
    [{ tasks: [{ id: 'search', stages: ['One'] }] }, /2 to 6/],
    [{ tasks: [{ id: 'search', stages: ['One', 'one'] }] }, /twice/],
    [{ tasks: [{ id: 'search', stages: ['Draft', 'Send'] }] }, /which one it is at/],
    [{ tasks: [{ id: 'search', stage_notes: { Nope: 'x' } }] }, /no stage "Nope"/],
    [{ remove_tasks: ['ghost'] }, /no task "ghost"/],
    [{ ask: [{ id: 'q', title: 'Which?', options: ['A'] }] }, /2 to 4/],
    [{ ask: [{ id: 'q', title: 'Which?', options: ['A', 'A'] }] }, /different/],
    [{ ask: [1, 2, 3, 4, 5, 6].map((i) => ({ id: `q${i}`, title: 'Which?', options: ['A', 'B'] })) }, /at most 5/],
  ];
  for (const [update, why] of refused) assert.throws(() => applyUpdate(b, update, at(2)), why);
  assert.equal(JSON.stringify(b), before);
});

test('long text is cut to fit, not refused', () => {
  const title = build({ tasks: [{ id: 'a', title: 'x'.repeat(500), stages: CODE }] }).tasks[0].title;
  assert.equal(title.length, 80);
  assert.ok(title.endsWith('…'));
});

test('new stage names keep the stage it is at, and drop notes on stages that went', () => {
  const b = build(FIRST, { tasks: [{ id: 'search', stage: 'Build', stage_notes: { Plan: 'agreed', Build: 'half' } }] });
  const t = applyUpdate(b, { tasks: [{ id: 'search', stages: ['Build', 'Ship'] }] }, at(3)).tasks[0];
  assert.deepEqual([t.stage, t.stageNotes], [0, { Build: 'half' }]);
});

test('finished tasks and changes are kept to a limit, the newest of each', () => {
  let b = build(FIRST);
  for (let i = 0; i < MAX_DONE_TASKS + 5; i++) b = applyUpdate(b, { tasks: [{ id: `t${i}`, title: 't', status: 'done', stages: CODE }] }, at(i + 2));
  for (let i = 0; i < MAX_CHANGES; i++) b = applyUpdate(b, { tasks: [{ id: 'search', stage: i % 2 ? 'Plan' : 'Build' }] }, at(1000 + i));
  const done = b.tasks.filter((t) => t.status === 'done').map((t) => t.id);
  assert.equal(done.length, MAX_DONE_TASKS);
  assert.ok(!done.includes('t4') && done.includes('t5'));
  assert.ok(b.tasks.some((t) => t.id === 'export'), 'open tasks are never dropped');
  assert.equal(b.changes.length, MAX_CHANGES);
  assert.equal(b.changes.at(-1)?.n, b.lastChange);
});

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
  const log: string[] = [];
  let now = 100;
  const fileFor = (id: string) => path.join(dir, `${id}.board.json`);
  const open = () =>
    new Boards(fileFor, {
      changed: (id, b) => log.push(`changed ${id}${b ? '' : ' gone'}`),
      asked: (id, d) => log.push(`asked ${id} ${d.id}`),
      settled: (id, d) => log.push(`settled ${id} ${d}`),
    }, () => ++now);
  return { open, fileFor, log, take: () => log.splice(0) };
}

const ASK = { id: 'colour', title: 'Which colour?', options: ['Red', 'Blue'] };

test('a board survives a restart, readable only by its owner', () => {
  const s = store();
  const saved = s.open().update('c1', FIRST, 7);
  assert.deepEqual(s.open().get('c1'), saved);
  assert.equal(saved.tasks[0].chatSeq, 7);
  assert.equal(fs.statSync(s.fileFor('c1')).mode & 0o777, 0o600);
  assert.equal(s.open().get('other'), null);
});

test('a board that cannot be read is put aside, not written over', () => {
  const s = store();
  fs.writeFileSync(s.fileFor('c1'), '{"half":');
  const boards = s.open();
  assert.equal(boards.get('c1'), null);
  boards.update('c1', FIRST, 1);
  assert.equal(fs.readFileSync(`${s.fileFor('c1')}.unreadable`, 'utf8'), '{"half":');
});

test('a failed write is an error, and the board stays as it was', () => {
  const s = store();
  const boards = s.open();
  boards.update('c1', FIRST, 1);
  s.take();
  fs.mkdirSync(`${s.fileFor('c1')}.tmp`); // nothing can be written there now
  assert.throws(() => boards.update('c1', { note: 'Never saved', ask: [ASK] }, 2));
  assert.equal(boards.get('c1')?.note, 'Starting');
  assert.deepEqual(s.take(), [], 'and nobody is told otherwise');
});

test('an answer in the owner\'s own words settles a decision like one that was offered', () => {
  const s = store();
  const boards = s.open();
  boards.update('c1', { ask: [ASK] }, 1);
  s.take();
  boards.answer('c1', 'colour', ' Green, if there is any ');
  assert.equal(boards.get('c1')?.decisions[0].answer, 'Green, if there is any');
  assert.deepEqual(s.take(), ['changed c1', 'settled c1 colour']);
  boards.update('c2', { ask: [ASK] }, 1);
  boards.answer('c2', 'colour', 'x'.repeat(1000));
  assert.equal(boards.get('c2')?.decisions[0].answer?.length, 301, 'the board keeps the start of a long one');
});

test('a decision is announced once, and the first answer stands', () => {
  const s = store();
  const boards = s.open();
  boards.update('c1', { ask: [ASK] }, 1);
  assert.deepEqual(s.take(), ['changed c1', 'asked c1 colour']);
  boards.update('c1', { note: 'still waiting', ask: [ASK] }, 2);
  assert.deepEqual(s.take(), ['changed c1'], 'the same question again is not a new one');
  boards.answer('c1', 'colour', ' ');
  boards.answer('c1', 'ghost', 'Red');
  boards.answer('nobody', 'colour', 'Red');
  assert.deepEqual(s.take(), [], 'neither an unknown question nor an empty answer');
  boards.answer('c1', 'colour', 'Blue');
  boards.answer('c1', 'colour', 'Red');
  assert.equal(boards.get('c1')?.decisions[0].answer, 'Blue');
  assert.deepEqual(s.take(), ['changed c1', 'settled c1 colour']);
  boards.update('c1', { ask: [ASK] }, 3);
  assert.equal(boards.get('c1')?.decisions[0].answer, 'Blue', 'asked again word for word, it is still answered');
  s.take();
  boards.update('c1', { clear_decisions: ['colour'] }, 4);
  assert.deepEqual(s.take(), ['changed c1'], 'it was settled already');
});

test('another question under the same id, or a cleared one, settles the old one', () => {
  const s = store();
  const boards = s.open();
  boards.update('c1', { ask: [ASK] }, 1);
  s.take();
  boards.update('c1', { ask: [{ ...ASK, title: 'Which shade?' }] }, 2);
  assert.deepEqual(s.take(), ['changed c1', 'settled c1 colour', 'asked c1 colour']);
  boards.update('c1', { clear_decisions: ['colour'] }, 3);
  assert.deepEqual(s.take(), ['changed c1', 'settled c1 colour']);
});

test('a fork takes the tasks but not the questions; deleting takes it all', () => {
  const s = store();
  const boards = s.open();
  boards.update('c1', { ...FIRST, ask: [ASK] }, 1);
  boards.copy('c1', 'c2');
  boards.copy('empty', 'c3');
  assert.equal(boards.get('c2')?.tasks.length, 2);
  assert.deepEqual(boards.get('c2')?.decisions, []);
  assert.equal(fs.existsSync(s.fileFor('c3')), false);
  s.take();
  boards.remove('c1');
  assert.deepEqual(s.take(), ['settled c1 colour', 'changed c1 gone']);
  assert.equal(s.open().get('c1'), null);
  assert.equal(s.open().get('c2')?.tasks.length, 2);
});

test('the task the main agent is on must be open, and is let go when it ends', () => {
  const b = build(FIRST, { now: 'search' });
  assert.equal(b.now, 'search');
  assert.equal(applyUpdate(b, { note: 'x' }, at(3)).now, 'search');
  assert.equal(applyUpdate(b, { now: '' }, at(3)).now, undefined);
  assert.equal(applyUpdate(b, { tasks: [{ id: 'search', status: 'done' }] }, at(3)).now, undefined);
  assert.equal(applyUpdate(b, { remove_tasks: ['search'] }, at(3)).now, undefined);
  assert.throws(() => applyUpdate(b, { now: 'ghost' }, at(3)), /must be an open task/);
});

test('a job Claude cannot see is kept with when it was last checked, until it ends', () => {
  const b = build(FIRST, { tasks: [{ id: 'search', outside: 'Tests on another machine' }] });
  const of = (x: Board) => [x.tasks[0].outside, x.tasks[0].outsideAt];
  assert.deepEqual(of(b), ['Tests on another machine', 2]);
  assert.deepEqual(of(applyUpdate(b, { tasks: [{ id: 'search', line: 'x' }] }, at(9))), ['Tests on another machine', 2], 'another change is not a check');
  assert.deepEqual(of(applyUpdate(b, { tasks: [{ id: 'search', outside: 'Tests on another machine' }] }, at(9))), ['Tests on another machine', 9]);
  assert.deepEqual(of(applyUpdate(b, { tasks: [{ id: 'search', outside: '' }] }, at(9))), [undefined, undefined]);
  assert.equal(applyUpdate(b, { tasks: [{ id: 'search', status: 'done' }] }, at(9)).tasks[0].outside, undefined);
});
