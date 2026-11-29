import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveAgents, taskTag } from './liveAgents.js';

const sys = (subtype: string, task_id: string, more: object = {}) => ({ type: 'system', subtype, task_id, ...more });
const start = (id: string, more: object = {}) =>
  sys('task_started', id, { task_type: 'local_agent', description: `Agent ${id}`, run_id: 'r1', is_backgrounded: true, ...more });

function watching(...msgs: Array<Record<string, unknown>>) {
  const live = new LiveAgents();
  for (const m of msgs) live.note(m, 5);
  return { live, ids: () => live.list().map((a) => a.id), note: (m: Record<string, unknown>) => live.note(m, 9) };
}

test('the task is read from the prompt', () => {
  assert.equal(taskTag('[task:login-fix]\nDo it'), 'login-fix');
  assert.equal(taskTag('[Task: Login-Fix ] do it'), 'login-fix');
  assert.equal(taskTag('no tag, task:login'), undefined);
  assert.equal(taskTag(undefined), undefined);
  assert.equal(taskTag('\n[task:login-fix] go'), 'login-fix');
  assert.equal(taskTag('Resume your helpers:\n- one: [task:search]\n- two: [task:export]'), undefined, 'orders to a manager');
  assert.equal(taskTag('[task:search] and [task:export]'), undefined);
  assert.equal(taskTag('Manage the helpers.\nOne of them is on [task:search].'), undefined);
});

test('an agent shows its task, its steps and the tool it is using', () => {
  const w = watching(start('a', { prompt: '[task:search] go', description: '[task:search] Build the index' }));
  w.note(sys('task_progress', 'a', { run_id: 'r1', usage: { tool_uses: 4 }, last_tool_name: 'Bash' }));
  assert.deepEqual(w.live.list(), [{ id: 'a', task: 'search', description: 'Build the index', startedAt: 5, steps: 4, lastTool: 'Bash' }]);
});

test('shells and background housekeeping are not agents', () => {
  const w = watching(start('sh', { task_type: 'local_bash' }), start('amb', { ambient: true }), start('hid', { skip_transcript: true }));
  assert.deepEqual(w.ids(), []);
});

test('every way an agent ends takes it off the list', () => {
  for (const end of [
    sys('task_notification', 'a', { status: 'completed' }),
    sys('task_updated', 'a', { patch: { status: 'killed' } }),
    sys('task_updated', 'a', { patch: { status: 'failed' } }),
  ]) {
    const w = watching(start('a'), start('b'));
    w.note(end);
    assert.deepEqual(w.ids(), ['b'], JSON.stringify(end));
  }
});

test('the full list ends an agent it once held, but not one it never did', () => {
  const list = (...ids: string[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id })) });
  const w = watching(start('a'), start('b', { is_backgrounded: false }), list('a'));
  w.note(list());
  assert.deepEqual(w.ids(), ['b']);
});

test("the turn's end takes the agents it waited on; a subagent's own does not", () => {
  const w = watching(start('bg'), start('fg', { is_backgrounded: false }), start('moved', { is_backgrounded: false }));
  w.note(sys('task_updated', 'moved', { patch: { is_backgrounded: true } }));
  w.note({ type: 'result', parent_tool_use_id: 'x' });
  assert.deepEqual(w.ids(), ['bg', 'fg', 'moved']);
  w.note({ type: 'result' });
  assert.deepEqual(w.ids(), ['bg', 'moved']);
});

test('a late word about an earlier run does not touch the new one', () => {
  const w = watching(start('a', { run_id: 'r1' }), start('a', { run_id: 'r2' }));
  w.note(sys('task_notification', 'a', { run_id: 'r1' }));
  assert.deepEqual(w.ids(), ['a']);
  w.note(sys('task_notification', 'a', { run_id: 'r2' }));
  assert.deepEqual(w.ids(), []);
});

test('a resumed agent and a helper keep the task without naming it again', () => {
  const w = watching(start('a', { prompt: '[task:search]' }));
  w.live.clear();
  assert.deepEqual(w.ids(), []);
  w.note(start('a', { prompt: 'carry on', run_id: 'r2' }));
  w.note(start('h', { parent_task_id: 'a' }));
  w.note(start('other'));
  assert.deepEqual(w.live.list().map((x) => [x.id, x.task]), [['a', 'search'], ['h', 'search'], ['other', undefined]]);
});
