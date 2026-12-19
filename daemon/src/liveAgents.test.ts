import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveAgents, taskRef, taskTag } from './liveAgents.js';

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
  w.note(start('h', { parent_task_id: 'a', tool_use_id: 'call-h' }));
  w.note(start('other'));
  assert.deepEqual(w.live.list().map((x) => [x.id, x.task]), [['a', 'search'], ['h', 'search'], ['other', undefined]]);
});

// What Claude really sends, as seen with helpers resumed after a restart.

test('the task is found under the lines Claude puts above a message', () => {
  assert.equal(taskTag('Another Claude session sent a message while you were working:\n<agent-message from="a1">\n[task:mac-fixes] Review it'), 'mac-fixes');
  assert.equal(taskTag('The coordinator sent a message while you were working:\n[task:payments]\nGo'), 'payments');
  assert.equal(taskTag('Another Claude session sent a message:\n<agent-message from="a1">\nYour helpers:\n- one: [task:search]'), undefined);
});

test('a resumed agent keeps the call that created it, not the one that resumed it', () => {
  const live = new LiveAgents((id) => (id === 'old' ? 'call-created' : undefined));
  live.note(start('old', { tool_use_id: 'call-resumed', run_id: 'r5' }));
  assert.equal(live.callOf('old'), 'call-created', 'after a restart, from the note Claude keeps');
  live.note(start('new', { tool_use_id: 'call-new' }));
  live.note(start('new', { tool_use_id: 'call-later', run_id: 'r2' }));
  assert.equal(live.callOf('new'), 'call-new', 'and without one, from its first start');
});

test('a new helper is on the task of the agent that made it; a resumed one is not', () => {
  const live = new LiveAgents((id) => (id === 'resumed' ? 'call-created' : undefined));
  live.note(start('manager', { prompt: '[task:search]', tool_use_id: 'call-m' }));
  live.note(start('made', { parent_task_id: 'manager', tool_use_id: 'call-h' }));
  live.note(start('resumed', { parent_task_id: 'manager', tool_use_id: 'call-message' }));
  assert.deepEqual(live.list().map((a) => [a.id, a.task]), [['manager', 'search'], ['made', 'search'], ['resumed', undefined]]);
});

test('a message gives an agent another task while it works, whoever sends it', () => {
  const w = watching(start('a', { prompt: '[task:search]' }));
  const send = (to: string, message: string, parent: string | null) =>
    w.note({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to, message } }] } });
  send('a', '[task:export]\nDo this next', 'call-manager');
  assert.equal(w.live.list()[0].task, 'export');
  send('a', 'Carry on', null);
  send('b', '[task:search] not for a', null);
  assert.equal(w.live.list()[0].task, 'export');
});

const order = (to: string, task: string, summary?: string) => ({ to, message: `[task:${task}]\nDetails`, ...(summary ? { summary } : {}) });

test('a reused agent is shown by what it was last asked to do', () => {
  const w = watching(start('a', { prompt: '[task:search]', description: 'Review backups' }));
  w.live.order(order('a', 'export', 'Check the  export format'));
  assert.deepEqual(w.live.list().map((a) => [a.task, a.description]), [['export', 'Check the export format']]);
  w.live.order({ to: 'a', message: 'Thanks', summary: 'Thanks' });
  assert.equal(w.live.list()[0].description, 'Check the export format', 'a message that gives it no task changes nothing');
  w.live.order(order('a', 'search'));
  assert.deepEqual(w.live.list().map((a) => [a.task, a.description]), [['search', 'Review backups']]);
});

test('work for later does not move an agent from what it is doing', () => {
  const w = watching(start('a'));
  w.live.order(order('a', 'notes', 'Urgent: correct the design'));
  for (const later of ['Afterwards: label clashes', 'After F1: replace the text', 'Then review the plan']) w.live.order(order('a', 'labels', later));
  assert.deepEqual(w.live.list().map((a) => [a.task, a.description]), [['notes', 'Urgent: correct the design']]);
});

test('an agent whose helpers are on several tasks manages them, and is on none', () => {
  const w = watching(start('m', { prompt: '[task:search]' }), start('h1', { parent_task_id: 'm', prompt: '[task:search]' }));
  const taskOfM = () => w.live.list().find((a) => a.id === 'm')?.task;
  assert.equal(taskOfM(), 'search', 'one task between them is simply theirs');
  w.note(start('h2', { parent_task_id: 'm', prompt: '[task:export]' }));
  assert.equal(taskOfM(), undefined);
  w.note(sys('task_notification', 'h2', { status: 'completed' }));
  assert.equal(taskOfM(), 'search');
  assert.equal('parent' in w.live.list()[0], false);
});

test('a tag can name the stage too', () => {
  assert.deepEqual(taskRef('[task:services/Maps] Check it'), { task: 'services', stage: 'Maps' });
  assert.deepEqual(taskRef('[task: services / Other services ]'), { task: 'services', stage: 'Other services' });
  assert.deepEqual(taskRef('[task:services]'), { task: 'services' });
  assert.deepEqual(taskRef('[task:services/Maps] then [task:services/Gmail]'), { task: 'services' }, 'two stages of one task: only the task is sure');
  const w = watching(start('a', { prompt: '[task:services/Maps]' }));
  assert.equal(w.live.list()[0].stage, 'Maps');
  w.live.order({ to: 'a', message: '[task:services]', summary: 'Something else' });
  assert.equal(w.live.list()[0].stage, undefined, 'the stage of its last work does not stay');
});

test("the main agent's background commands are listed with their task until they end; a helper's are its own", () => {
  const command = (id: string, more: object = {}) =>
    sys('task_started', id, { task_type: 'local_bash', is_backgrounded: true, description: '[task:proofs/Checks] Watch the queue', run_id: 'r1', ...more });
  const w = watching(command('c1'), command('c2', { description: 'Build' }), command('h', { parent_task_id: 'helper' }), command('fg', { is_backgrounded: false }));
  assert.deepEqual(w.live.listCommands().map((c) => [c.id, c.kind, c.description, c.task, c.stage]), [
    ['c1', 'command', 'Watch the queue', 'proofs', 'Checks'],
    ['c2', 'command', 'Build', undefined, undefined],
  ]);
  assert.deepEqual(w.ids(), [], 'and none of them is an agent');
  w.note(sys('task_notification', 'c1', { run_id: 'r1' }));
  w.note({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'c2' }] });
  w.note({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.deepEqual(w.live.listCommands(), []);
});

test('a helper reporting to the agent it works for gives it no work', () => {
  const live = new LiveAgents();
  live.note(start('m', { prompt: '[task:search]', description: 'Manager', tool_use_id: 'call-m' }));
  live.note(start('h', { parent_task_id: 'm', tool_use_id: 'call-h' }));
  const send = (from: string, to: string) =>
    live.note({ type: 'assistant', parent_tool_use_id: from, message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to, message: '[task:export]', summary: 'Three hashes' } }] } });
  send('call-h', 'm');
  assert.deepEqual(live.list().map((a) => [a.id, a.description, a.task]), [['m', 'Manager', 'search'], ['h', 'Agent h', 'search']]);
  send('call-m', 'h');
  assert.deepEqual([live.list()[1].description, live.list()[1].task], ['Three hashes', 'export']);
});

test('an agent another engine reports keeps its events under its call, and counts its steps', () => {
  const live = new LiveAgents();
  assert.equal(live.startExternalAgent('agent:t1', { description: '[task:x/Build] Fix it', ref: { task: 'x', stage: 'Build' }, call: 'exec-1' }), true);
  assert.equal(live.callOf('agent:t1'), 'exec-1');
  assert.equal(live.stepExternal('agent:t1', 'Bash'), true);
  assert.equal(live.stepExternal('agent:t1', 'Edit'), true);
  assert.equal(live.stepExternal('nobody', 'Bash'), false);
  const [agent] = live.list();
  assert.deepEqual([agent.steps, agent.lastTool, agent.task, agent.stage, agent.description], [2, 'Edit', 'x', 'Build', 'Fix it']);
  assert.equal(live.endExternal('agent:t1'), true);
  assert.equal(live.isDone('agent:t1'), true);
  // Its log can still be read after it ended.
  assert.equal(live.callOf('agent:t1'), 'exec-1');
});
