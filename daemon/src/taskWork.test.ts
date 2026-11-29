import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Board, BoardAgent, BoardStatus } from '@claude-persist/shared';
import { LiveAgents } from './liveAgents.js';
import { assignWork, differences, mainTask, placed, stageOf, taskWork, type Running } from './taskWork.js';

const SERVICES = ['Shared base', 'Calendar', 'Contacts', 'Gmail', 'Maps', 'Other services'];
const task = (id: string, status: BoardStatus = 'working', stages = ['Plan', 'Build', 'Live'], more: object = {}) =>
  ({ id, title: id, status, stages, stage: 1, updatedAt: 1, chatSeq: 0, ...more });
const board = (tasks: Board['tasks'], more: Partial<Board> = {}): Board => ({ updatedAt: 1, decisions: [], changes: [], lastChange: 0, tasks, ...more });
const agent = (description: string, on?: string, stage?: string): BoardAgent => ({ id: description, description, startedAt: 0, steps: 0, ...(on ? { task: on } : {}), ...(stage ? { stage } : {}) });
const command = (description: string, on?: string): BoardAgent => ({ ...agent(description, on), kind: 'command' });
const running = (more: Partial<Running> = {}): Running => ({ agents: [], commands: [], inTurn: false, ...more });

test('every stage an agent is on is active, not only the one the task is at', () => {
  // As the owner saw it: at Calendar, an agent on Maps, and no sign of it on Maps.
  const b = board([task('services', 'working', SERVICES)]);
  const agents = [
    agent('Checking the Maps privacy result', 'services'),
    agent('Fixing removed Oura sign-ins that can come back', 'services'),
    agent('Checking Calendar’s final text', 'services'),
    agent('Reviewing the next text', 'services', 'gmail'),
  ];
  assert.deepEqual(taskWork(b, running({ agents })).services, { agents: 4, commands: 0, main: false, stages: { Maps: 1, Calendar: 1, Gmail: 1 } });
  assert.deepEqual(placed(b, running({ agents })).map((a) => a.stage), ['Maps', undefined, 'Calendar', 'Gmail']);
});

test('a stage is only worked out when exactly one fits, as a whole word', () => {
  const t = task('services', 'working', [...SERVICES, 'Live']);
  const on = (text: string, stage?: string) => stageOf(t, agent(text, 'services', stage));
  assert.equal(on('Calendar, then Contacts'), undefined, 'two fit');
  assert.equal(on('Draw the bitmaps'), undefined, 'part of a word');
  assert.equal(on('Correct the live plan'), undefined, 'a word that says nothing');
  assert.equal(on('Check Maps', 'Gmail'), 'Gmail', 'what it was told wins');
  assert.equal(on('Check Maps', 'Nonsense'), 'Maps', 'unless there is no such stage');
});

test('the main agent is on the task it names, and only while it is in a turn', () => {
  const b = board([task('a'), task('b'), task('c', 'done')], { now: 'b' });
  assert.equal(mainTask(b, running({ inTurn: true })), 'b');
  // A command still running, for whichever task, is not the main agent at work.
  assert.equal(mainTask(b, running({ commands: [command('watch', 'b')] })), undefined);
  assert.equal(mainTask(b, running()), undefined);
  assert.equal(mainTask({ ...b, now: 'c' }, running({ inTurn: true })), undefined, 'two could be it: not known');
});

test('with no agents and one task it could be on, it is on that one', () => {
  const b = board([task('a'), task('b', 'waiting'), task('w')]);
  const commands = [command('watch', 'w')];
  assert.equal(mainTask(b, running({ inTurn: true, commands })), 'a');
  assert.equal(mainTask(b, running({ inTurn: true, commands, agents: [agent('x', 'b')] })), undefined, 'with agents it may only be managing them');
});

test('a task with nothing on it is not in the list, whatever its status', () => {
  const work = taskWork(board([task('idle'), task('busy', 'waiting')]), running({ agents: [agent('x', 'busy'), agent('y', 'nowhere')], commands: [command('z', 'busy')] }));
  assert.deepEqual(work, { busy: { agents: 1, commands: 1, main: false, stages: {} } });
  assert.deepEqual(taskWork(null, running({ agents: [agent('x', 'busy')] })), {});
});

test('the main agent is told each way the board and what is running disagree', () => {
  const b = board([task('paused'), task('busy', 'waiting'), task('stuck', 'stuck'), task('far', 'working', undefined, { outside: 'Proofs on ex63' }), task('fine')], { now: 'fine' });
  const said = differences(b, running({ inTurn: true, agents: [agent('one', 'busy', 'Build'), agent('two', 'typo'), agent('three', 'stuck')] }));
  assert.equal(said.length, 6, said.join('\n'));
  assert.match(said[0], /^"paused" is working, but nothing is running on it: .*now: "paused"/);
  assert.match(said[1], /^"busy" is waiting, but 1 agent running on it/);
  assert.match(said[2], /^"stuck" is stuck, but 1 agent/);
  assert.match(said[3], /^agent two \("two"\) is on "typo", which is not on the board/);
  assert.match(said[4], /^agent three \("three"\) is on "stuck", at no known stage: say which of Plan, Build, Live/);
  assert.match(said[5], /without sending them a message/);
  assert.deepEqual(differences(board([task('a')], { now: 'a' }), running({ inTurn: true })), []);
});

test('only so much is said at once', () => {
  const said = differences(board(Array.from({ length: 30 }, (_, i) => task(`t${i}`))), running());
  assert.equal(said.length, 25);
  assert.match(said.at(-1) ?? '', /^and 6 more/);
});

test('the main agent can put agents and commands where they are, all or none', () => {
  const live = new LiveAgents();
  const start = (task_id: string, task_type: string) => live.note({ type: 'system', subtype: 'task_started', task_id, task_type, is_backgrounded: true, description: task_id });
  start('a', 'local_agent');
  start('c', 'local_bash');
  const b = board([task('services', 'working', SERVICES)]);
  const where = () => [...live.list(), ...live.listCommands()].map((w) => [w.id, w.task, w.stage]);
  for (const [places, why] of [
    [[{ id: 'a', task: 'services' }, { id: 'gone', task: 'services' }], /nothing called "gone"/],
    [[{ id: 'a', task: 'nope' }], /no task "nope"/],
    [[{ id: 'a', task: 'services', stage: 'Nope' }], /its stages are Shared base/],
  ] as Array<[Array<{ id: string; task: string; stage?: string }>, RegExp]>) {
    assert.throws(() => assignWork(b, live, places), why);
  }
  assert.deepEqual(where(), [['a', undefined, undefined], ['c', undefined, undefined]]);
  const before = live.ordersGiven;
  assignWork(b, live, [{ id: 'a', task: 'services', stage: 'maps' }, { id: 'c', task: 'services' }]);
  assert.deepEqual(where(), [['a', 'services', 'Maps'], ['c', 'services', undefined]]);
  assert.ok(live.ordersGiven > before, 'so the phone is told');
  assert.deepEqual(taskWork(b, running({ agents: live.list(), commands: live.listCommands() })).services.stages, { Maps: 1 });
});
